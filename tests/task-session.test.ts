import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifyMetaResult, type TaskSessionResult } from "../server/inventory-api";
import { createStore, type CredentialFile, type Store, type TaskSessionRecord } from "../server/store";
import { createTaskSessionReporter, repoPath, sessionHarness, type TaskSessionDeps } from "../server/task-session";
import { canonicalOrigin } from "../shared/base-url";
import { ensureDataDir } from "../server/data-dir";

const ORIGIN = "https://panel.example";
const KEY = "pam-test-key-9f3a/SECRET";
const TITLE = "Secret card title";
const URL_TEXT = "https://plane.example.com/vtc/browse/VTC-1";
const SERVER_TEXT = "server-detail-text-xyz";
const T0 = Date.UTC(2026, 11, 14, 3, 0, 0);
const DAY = 24 * 3_600_000;

const credential = (extra: Partial<CredentialFile> = {}): CredentialFile => ({
  version: 1,
  origin: ORIGIN,
  instanceId: "default",
  installId: "11111111-2222-3333-4444-555555555555",
  keyId: "key-1",
  key: KEY,
  expiresAt: "2027-01-01T00:00:00.000Z",
  account: { userId: "u1", username: "an" },
  teams: [],
  deviceName: "laptop",
  savedAt: "2026-12-14T00:00:00.000Z",
  ...extra,
});

const ok: TaskSessionResult = { ok: true };
const fail = (kind: Extract<TaskSessionResult, { ok: false }>["kind"], code?: string): TaskSessionResult => ({ ok: false, kind, ...(code ? { code } : {}) });
const NOT_MAPPED = fail("refused", "plane_workspace_not_mapped");

type Method = "upsertTask" | "bindSession" | "updateSession";
type Reply = TaskSessionResult | (() => Promise<TaskSessionResult>);
interface Call {
  method: Method;
  body: Record<string, unknown>;
}

interface Plane {
  host?: string;
  workspace_slug?: string;
  work_item_id?: string;
  key?: string;
  title?: string;
  url?: string;
}
const agent = (id = "a1", extra: { plane?: Plane | null; background?: boolean; provider?: string; cwd?: string } = {}) => ({
  id,
  workspaceId: null,
  parentAgentId: null,
  provider: extra.provider ?? "claude",
  cwd: extra.cwd ?? "/work/x",
  title: null,
  background: extra.background ?? false,
  metadata: extra.plane === null ? {} : { plane: { host: "https://plane.example.com", workspace_slug: "vtc", project_id: "p1", work_item_id: "w1", key: "VTC-1", title: TITLE, url: URL_TEXT, ...extra.plane } },
});

let dir: string;
let logs: string[];
let calls: Call[];
let script: Record<Method, Reply[]>;
let sticky: Partial<Record<Method, Reply>>;
let settingsOrigin: string | null;
let reporters: ReturnType<typeof createTaskSessionReporter>[];
let listed: Array<{ id: string; status: string; archivedAt: string | null }>;
let listCalls: number;
let listFails: number;
/** Paseo hosts that stream agent updates: `streamed` holds the listeners, `streamOpened` counts the list subscriptions. */
let streaming: boolean;
let streamed: Array<(update: unknown) => void>;
let streamOpened: number;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  dir = join(await mkdtemp(join(tmpdir(), "pam-task-")), "data");
  await ensureDataDir(dir);
  logs = [];
  calls = [];
  script = { upsertTask: [], bindSession: [], updateSession: [] };
  sticky = {};
  settingsOrigin = ORIGIN;
  reporters = [];
  listed = [];
  listCalls = 0;
  listFails = 0;
  streaming = false;
  streamed = [];
  streamOpened = 0;
});
afterEach(async () => {
  for (const reporter of reporters) await reporter.stop();
  vi.useRealTimers();
  await rm(join(dir, ".."), { recursive: true, force: true });
});

const context = () =>
  ({
    paseo: {
      agents: {
        ...(streaming
          ? {
              subscribe: (listener: (update: unknown) => void) => {
                streamed.push(listener);
                return () => void streamed.splice(streamed.indexOf(listener), 1);
              },
            }
          : {}),
        list: async (options?: { subscribe?: object }) => {
          if (options?.subscribe) streamOpened += 1;
          listCalls += 1;
          if (listFails > 0) {
            listFails -= 1;
            throw new Error("list down");
          }
          return { entries: listed.map((entry) => ({ agent: entry })), pageInfo: { nextCursor: null, prevCursor: null, hasMore: false } };
        },
      },
    },
    signal: new AbortController().signal,
  }) as never;

async function respond(method: Method, body: Record<string, unknown>): Promise<TaskSessionResult> {
  calls.push({ method, body });
  const reply = script[method].shift() ?? sticky[method] ?? ok;
  return typeof reply === "function" ? reply() : reply;
}

function make(overrides: Partial<TaskSessionDeps> = {}, store: Pick<Store, "readCredential" | "readTaskSessions" | "writeTaskSessions"> = createStore(dir)) {
  const reporter = createTaskSessionReporter({
    store,
    api: {
      upsertTask: (_o, _i, _k, body) => respond("upsertTask", body as unknown as Record<string, unknown>),
      bindSession: (_o, _i, _k, body) => respond("bindSession", body as unknown as Record<string, unknown>),
      updateSession: (_o, _i, _k, body) => respond("updateSession", body as unknown as Record<string, unknown>),
    },
    readSettingsOrigin: async () => settingsOrigin,
    git: async () => ({ toplevel: "/work/x", remote: "git@git.vtc.vn:vtc/core/x.git" }),
    now: () => Date.now(),
    log: (message) => logs.push(message),
    ...overrides,
  });
  reporters.push(reporter);
  return reporter;
}

const login = (extra: Partial<CredentialFile> = {}) => createStore(dir).writeCredential(credential(extra));
const saved = async () => (await createStore(dir).readTaskSessions())?.sessions ?? {};
const names = () => calls.map((call) => call.method);

type Reporter = ReturnType<typeof createTaskSessionReporter>;
const before = async (r: Reporter, a = agent(), turnId: string | null = "t1") => {
  await r.turnBefore({ agent: a, turnId } as never, context());
  await r.idle();
};
const after = async (r: Reporter, a = agent(), turnId: string | null = "t1") => {
  await r.turnAfter({ agent: a, turnId, outcome: { kind: "completed" } } as never, context());
  await r.idle();
};
const closed = async (r: Reporter, a = agent()) => {
  await r.closed({ agent: a } as never, context());
  await r.idle();
};
const archive = async (r: Reporter, a = agent(), archivedAt = new Date(T0 + 60_000).toISOString()) => {
  await r.archived({ agent: a, archivedAt } as never, context());
  await r.idle();
};
const tick = async (r: Reporter, ms: number) => {
  await vi.advanceTimersByTimeAsync(ms);
  await r.idle();
};
const updates = () => calls.filter((call) => call.method === "updateSession").map((call) => call.body);

function seedRecord(extra: Partial<TaskSessionRecord> = {}): TaskSessionRecord {
  return {
    scope: { origin: canonicalOrigin(ORIGIN), userId: "u1" },
    taskId: "w1",
    planeHost: "https://plane.example.com",
    workspaceSlug: "vtc",
    key: "VTC-1",
    title: TITLE,
    url: URL_TEXT,
    harness: "Claude Code",
    repo: "vtc/core/x",
    startedAt: T0 - 1_000,
    endedAt: null,
    state: "active",
    turns: 2,
    currentTurnId: "t7",
    boundTaskId: "w1",
    dirty: false,
    generation: 3,
    refused: false,
    refusedCode: null,
    rebinds: 0,
    updatedAt: T0 - 1_000,
    ...extra,
  };
}
const seed = (sessions: Record<string, TaskSessionRecord>) => createStore(dir).writeTaskSessions({ version: 1, sessions });

/** What Paseo streams when the agent changes: the agent snapshot with its status and metadata. */
const emit = async (r: Reporter, a: ReturnType<typeof agent>, status = "running") => {
  for (const listener of [...streamed]) listener({ kind: "upsert", agent: { ...a, status, archivedAt: null } });
  await r.idle();
};

describe("a pane that is linked during a turn", () => {
  it("sends the session when the link appears, before the turn ends, and counts the running turn once", async () => {
    streaming = true;
    await login();
    const r = make();
    await before(r, agent("a1", { plane: null }));
    expect(streamOpened).toBe(1);
    expect(calls).toEqual([]);
    await emit(r, agent());
    expect(names()).toEqual(["upsertTask", "bindSession", "updateSession"]);
    expect(updates().at(-1)).toMatchObject({ state: "active", turns: 1, harness: "Claude Code", repo: "vtc/core/x" });
    await emit(r, agent());
    expect(calls).toHaveLength(3);
    await after(r, agent(), "t1");
    expect(updates().at(-1)).toMatchObject({ state: "idle", turns: 1 });
    await before(r, agent(), "t2");
    expect(updates().at(-1)).toMatchObject({ state: "active", turns: 2 });
  });

  it("ignores updates of a background agent, an unlinked agent, an agent that is not running, and a pane the turn hooks already report", async () => {
    streaming = true;
    await login();
    const r = make();
    await before(r, agent("a1", { plane: null }));
    await emit(r, agent("b1", { background: true }));
    await emit(r, agent("c1", { plane: null }));
    await emit(r, agent("d1"), "idle");
    expect(calls).toEqual([]);
    await before(r, agent("e1"));
    calls.length = 0;
    await emit(r, agent("e1"));
    expect(calls).toEqual([]);
  });

  it("starts a new session when an idle pane is relinked to its task during a turn", async () => {
    streaming = true;
    await login();
    const r = make();
    await before(r, agent(), "t1");
    await after(r, agent(), "t1");
    expect(updates().at(-1)).toMatchObject({ state: "idle", turns: 1 });
    await before(r, agent("a1", { plane: null }), "t2");
    await emit(r, agent());
    expect(updates().at(-1)).toMatchObject({ state: "active", turns: 2 });
    await after(r, agent(), "t2");
    expect(updates().at(-1)).toMatchObject({ state: "idle", turns: 2 });
  });

  it("matches the turn end by its id again after a close ended a turn that was linked midway", async () => {
    streaming = true;
    await login();
    const r = make();
    await before(r, agent("a1", { plane: null }), "t1");
    await emit(r, agent());
    await closed(r);
    expect(updates().at(-1)).toMatchObject({ state: "idle", turns: 1 });
    await before(r, agent(), "t2");
    expect(updates().at(-1)).toMatchObject({ state: "active", turns: 2 });
    const sent = calls.length;
    await after(r, agent(), "t1");
    expect(calls).toHaveLength(sent);
    await after(r, agent(), "t2");
    expect(updates().at(-1)).toMatchObject({ state: "idle", turns: 2 });
  });

  it("sends the session at the turn end with one turn when the host has no update stream", async () => {
    await login();
    const r = make();
    await before(r, agent("a1", { plane: null }));
    vi.setSystemTime(T0 + 30_000);
    await after(r, agent());
    expect(names()).toEqual(["upsertTask", "bindSession", "updateSession"]);
    expect(updates().at(-1)).toMatchObject({ state: "idle", turns: 1, started_at: new Date(T0).toISOString(), ended_at: null });
  });

  it("sends nothing at the turn end for a background agent, an unlinked agent, or without a credential", async () => {
    const r = make();
    await after(r, agent("a1", { plane: null }));
    await after(r, agent("b1", { background: true }));
    await after(r, agent("c1"));
    expect(calls).toEqual([]);
    expect(await saved()).toEqual({});
  });
});

describe("a pane that is linked during a turn, on a host with the metadata hook", () => {
  const metadata = async (r: Reporter, a = agent()) => {
    await r.metadataAfter({ agent: a, patch: { plane: {} } } as never, context());
    await r.idle();
  };

  it("sends the session when the link is written during a turn, without opening the update stream", async () => {
    streaming = true;
    await login();
    const r = make();
    r.useMetadataHook();
    await before(r, agent("a1", { plane: null }));
    expect(streamOpened).toBe(0);
    expect(streamed).toEqual([]);
    await metadata(r);
    expect(names()).toEqual(["upsertTask", "bindSession", "updateSession"]);
    expect(updates().at(-1)).toMatchObject({ state: "active", turns: 1 });
    await metadata(r);
    expect(calls).toHaveLength(3);
    await after(r, agent(), "t1");
    expect(updates().at(-1)).toMatchObject({ state: "idle", turns: 1 });
  });

  it("creates nothing for a link written while the pane is idle, and starts the session at the next turn", async () => {
    await login();
    const r = make();
    r.useMetadataHook();
    await metadata(r);
    expect(calls).toEqual([]);
    await before(r, agent(), "t1");
    expect(updates().at(-1)).toMatchObject({ state: "active", turns: 1 });
  });

  it("creates nothing for a link written right after a turn end that is still queued", async () => {
    await login();
    const r = make();
    r.useMetadataHook();
    await before(r, agent("a1", { plane: null }));
    await r.turnAfter({ agent: agent("a1", { plane: null }), turnId: "t1", outcome: { kind: "completed" } } as never, context());
    await metadata(r, { ...agent(), status: "idle" } as never);
    expect(calls).toEqual([]);
  });

  it("starts the session for a link during a turn that began before a plugin reload", async () => {
    await login();
    const r = make();
    r.useMetadataHook();
    await metadata(r, { ...agent(), status: "running" } as never);
    expect(updates().at(-1)).toMatchObject({ state: "active", turns: 1 });
  });

  it("ignores a background agent and an invalid or missing link", async () => {
    await login();
    const r = make();
    r.useMetadataHook();
    await before(r, agent("b1", { plane: null, background: true }));
    await before(r, agent("c1", { plane: null }));
    await before(r, agent("d1", { plane: null }));
    await metadata(r, agent("b1", { background: true }));
    await metadata(r, agent("c1", { plane: null }));
    await metadata(r, agent("d1", { plane: { work_item_id: "" } }));
    expect(calls).toEqual([]);
  });
});

describe("which panes are reported", () => {
  it("ignores an unlinked agent", async () => {
    await login();
    const r = make();
    await before(r, agent("a1", { plane: null }));
    await after(r, agent("a1", { plane: null }));
    expect(calls).toEqual([]);
    expect(await createStore(dir).readTaskSessions()).toBeNull();
  });

  it("ignores a background agent", async () => {
    await login();
    const r = make();
    await before(r, agent("a1", { background: true }));
    expect(calls).toEqual([]);
  });

  it("ignores metadata.plane that misses a field, or whose host is not a URL", async () => {
    await login();
    const r = make();
    await before(r, agent("a1", { plane: { key: "" } }));
    await before(r, agent("a2", { plane: { host: "not a url" } }));
    await before(r, agent("a3", { plane: { host: "plane.example.com:8443" } }));
    expect(calls).toEqual([]);
    expect(logs.some((line) => line.includes("unreadable Plane host"))).toBe(true);
  });

  it("does nothing without a credential", async () => {
    const r = make();
    await before(r);
    expect(calls).toEqual([]);
    expect(await createStore(dir).readTaskSessions()).toBeNull();
  });

  it("does nothing when the credential is for another server than the settings", async () => {
    await login();
    settingsOrigin = "https://other.example";
    const r = make();
    await before(r);
    expect(calls).toEqual([]);
  });

  it("sends nothing for the credential of another user, and a new user starts a new record", async () => {
    await login();
    const r = make();
    await before(r);
    calls.length = 0;
    await login({ account: { userId: "u2", username: "bo" }, keyId: "key-2" });
    await after(r);
    expect(calls).toEqual([]);
    await before(r, agent(), "t2");
    expect(names()).toEqual(["upsertTask", "bindSession", "updateSession"]);
    expect(updates()[0]).toMatchObject({ turns: 1, state: "active" });
  });
});

describe("states", () => {
  it("sends task, bind and the first snapshot in order at the first linked turn", async () => {
    await login();
    const r = make();
    await before(r);
    expect(names()).toEqual(["upsertTask", "bindSession", "updateSession"]);
    expect(calls[0]!.body).toEqual({
      task_id: "w1",
      plane_host: "https://plane.example.com",
      workspace_slug: "vtc",
      source_type: "plane",
      source_key: "VTC-1",
      source_url: URL_TEXT,
      title: TITLE,
    });
    expect(calls[1]!.body).toEqual({ session_id: "a1", task_id: "w1" });
    expect(calls[2]!.body).toEqual({
      session_id: "a1",
      state: "active",
      harness: "Claude Code",
      repo: "vtc/core/x",
      turns: 1,
      started_at: new Date(T0).toISOString(),
      ended_at: null,
    });
  });

  it("goes idle at the turn end, then active with two turns and no second upsert or bind", async () => {
    await login();
    const r = make();
    await before(r);
    await after(r);
    expect(updates().at(-1)).toMatchObject({ state: "idle", turns: 1 });
    await before(r, agent(), "t2");
    expect(updates().at(-1)).toMatchObject({ state: "active", turns: 2 });
    expect(names().filter((name) => name === "upsertTask")).toHaveLength(1);
    expect(names().filter((name) => name === "bindSession")).toHaveLength(1);
  });

  it("ignores the end of an older turn after the next turn started", async () => {
    await login();
    const r = make();
    await before(r, agent(), "t1");
    await before(r, agent(), "t2");
    calls.length = 0;
    await after(r, agent(), "t1");
    expect(calls).toEqual([]);
    expect((await saved()).a1!.state).toBe("active");
  });

  it("matches a null turn id on both sides, and ignores a null end for a known turn", async () => {
    await login();
    const r = make();
    await before(r, agent(), null);
    await after(r, agent(), null);
    expect((await saved()).a1!.state).toBe("idle");
    await before(r, agent(), "t5");
    await after(r, agent(), null);
    expect((await saved()).a1!.state).toBe("active");
  });

  it("goes idle when the runtime closes during a turn, and sends nothing for a close while idle", async () => {
    await login();
    const r = make();
    await before(r);
    await closed(r);
    expect(updates().at(-1)).toMatchObject({ state: "idle" });
    calls.length = 0;
    await closed(r);
    expect(calls).toEqual([]);
  });

  it("completes at the archive with the archive time", async () => {
    await login();
    const r = make();
    await before(r);
    const at = new Date(T0 + 90_000).toISOString();
    await archive(r, agent(), at);
    expect(updates().at(-1)).toMatchObject({ state: "completed", ended_at: at, turns: 1 });
  });

  it("stays completed when the cancelled turn end and the close arrive after the archive", async () => {
    await login();
    const r = make();
    await before(r);
    await archive(r);
    calls.length = 0;
    await after(r);
    await closed(r);
    expect(calls).toEqual([]);
    expect((await saved()).a1!.state).toBe("completed");
  });

  it("becomes active again after an unarchive and keeps its start and turns", async () => {
    await login();
    const r = make();
    await before(r);
    await archive(r);
    calls.length = 0;
    vi.setSystemTime(T0 + 3_600_000);
    await before(r, agent(), "t2");
    expect(names()).toEqual(["updateSession"]);
    expect(updates()[0]).toMatchObject({ state: "active", turns: 2, ended_at: null, started_at: new Date(T0).toISOString() });
  });

  it("maps the provider to the harness label and the remote to a repository path", async () => {
    await login();
    const r = make({ git: async () => ({ toplevel: "/w", remote: null }) });
    await before(r, agent("a1", { provider: "slp-claude-x" }));
    expect(updates()[0]).toMatchObject({ harness: "Claude Code", repo: null });
  });
});

describe("start and order", () => {
  it("queues events until the file is loaded, then handles them in order", async () => {
    await login();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const base = createStore(dir);
    const r = make({}, { ...base, readTaskSessions: async () => (await gate, base.readTaskSessions()) });
    await r.turnBefore({ agent: agent(), turnId: "t1" } as never, context());
    await r.turnAfter({ agent: agent(), turnId: "t1", outcome: { kind: "completed" } } as never, context());
    await vi.advanceTimersByTimeAsync(100);
    expect(calls).toEqual([]);
    release();
    await r.idle();
    // Both events were handled in order before the first send, so one snapshot carries the end state.
    expect(updates()).toHaveLength(1);
    expect(updates()[0]).toMatchObject({ state: "idle", turns: 1 });
  });

  it("logs one line when the load throws and still handles events with an empty map", async () => {
    await login();
    const base = createStore(dir);
    const r = make({}, { ...base, readTaskSessions: async () => { throw new Error("disk"); } });
    await before(r);
    expect(logs.filter((line) => line.includes("load failed"))).toHaveLength(1);
    expect(names()).toEqual(["upsertTask", "bindSession", "updateSession"]);
  });

  it("keeps a final idle with one turn when the turn end arrives while the start waits on git", async () => {
    await login();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const r = make({ git: async () => (await gate, { toplevel: "/w", remote: "git@h:o/r.git" }) });
    await r.turnBefore({ agent: agent(), turnId: "t1" } as never, context());
    await r.turnAfter({ agent: agent(), turnId: "t1", outcome: { kind: "completed" } } as never, context());
    release();
    await r.idle();
    expect(updates().at(-1)).toMatchObject({ state: "idle", turns: 1, repo: "o/r" });
  });

  it("writes both records when two agents change at the same time", async () => {
    await login();
    const r = make();
    await r.turnBefore({ agent: agent("a1"), turnId: "t1" } as never, context());
    await r.turnBefore({ agent: agent("a2", { plane: { work_item_id: "w2" } }), turnId: "t1" } as never, context());
    await r.idle();
    expect(Object.keys(await saved()).sort()).toEqual(["a1", "a2"]);
  });

  it("resolves a handler even when the store throws, with one log line", async () => {
    const base = createStore(dir);
    const r = make({}, { ...base, readCredential: async () => { throw new Error("disk"); } });
    await expect(r.turnBefore({ agent: agent(), turnId: "t1" } as never, context())).resolves.toBeUndefined();
    await r.idle();
    expect(logs).toEqual(["task sessions event failed"]);
  });

  it("logs and goes on when the file cannot be written", async () => {
    await login();
    const base = createStore(dir);
    const r = make({}, { ...base, writeTaskSessions: async () => { throw new Error("disk full"); } });
    await before(r);
    expect(names()).toEqual(["upsertTask", "bindSession", "updateSession"]);
    expect(logs.some((line) => line.includes("write failed"))).toBe(true);
  });
});

describe("a stopped reporter", () => {
  it("does not overwrite the file of its replacement when a blocked git lookup ends late", async () => {
    await login();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const old = make({ git: async () => (await gate, { toplevel: "/w", remote: "git@h:o/old.git" }) });
    await old.turnBefore({ agent: agent("a-old"), turnId: "t1" } as never, context());
    await vi.advanceTimersByTimeAsync(20);
    await old.stop();
    const fresh = make();
    await before(fresh, agent("a-new", { plane: { work_item_id: "w2" } }));
    release();
    await old.idle();
    expect(Object.keys(await saved())).toEqual(["a-new"]);
  });
});

describe("saved records before Paseo is asked", () => {
  it("sends nothing from the sweep before the first hook, or after a failed lookup, and sends after a good one", async () => {
    await login();
    await seed({ a1: seedRecord({ state: "active", dirty: true }) });
    listed = [{ id: "a1", status: "closed", archivedAt: new Date(T0 - 5_000).toISOString() }];
    const r = make();
    await r.start();
    await tick(r, 60_000);
    expect(calls).toEqual([]);
    listFails = 1;
    await after(r, agent("other", { plane: null }), "t1");
    await tick(r, 60_000);
    expect(calls).toEqual([]);
    await after(r, agent("other", { plane: null }), "t1");
    expect(updates()).toEqual([expect.objectContaining({ session_id: "a1", state: "completed" })]);
  });
});

describe("reconcile with Paseo", () => {
  it("keeps a turn active after a reload when Paseo lists the agent running, and a later end of that turn sends idle", async () => {
    await login();
    await seed({ a1: seedRecord({ state: "active", currentTurnId: "t7" }) });
    listed = [{ id: "a1", status: "running", archivedAt: null }];
    const r = make();
    await after(r, agent(), "t7");
    expect(listCalls).toBe(1);
    expect(updates()).toHaveLength(1);
    expect(updates()[0]).toMatchObject({ state: "idle" });
  });

  it("completes a pane that was archived while the reporter was down", async () => {
    await login();
    await seed({ a1: seedRecord({ state: "idle", currentTurnId: "t7" }) });
    const at = new Date(T0 - 5_000).toISOString();
    listed = [{ id: "a1", status: "closed", archivedAt: at }];
    const r = make();
    await after(r, agent("other", { plane: null }), "t1");
    expect(updates()).toEqual([expect.objectContaining({ session_id: "a1", state: "completed", ended_at: at })]);
  });

  it("ends a saved active session whose agent is not listed (deleted)", async () => {
    await login();
    await seed({ a1: seedRecord({ state: "active" }) });
    const r = make();
    await after(r, agent("other", { plane: null }), "t1");
    expect(updates()).toEqual([expect.objectContaining({ session_id: "a1", state: "idle" })]);
  });

  it("ends a saved active session whose agent is listed but not running", async () => {
    await login();
    await seed({ a1: seedRecord({ state: "active" }) });
    listed = [{ id: "a1", status: "idle", archivedAt: null }];
    const r = make();
    await after(r, agent("other", { plane: null }), "t1");
    expect(updates()).toEqual([expect.objectContaining({ state: "idle" })]);
  });

  it("logs one line when the list fails and tries again before the next event", async () => {
    await login();
    await seed({ a1: seedRecord({ state: "active" }) });
    listFails = 1;
    const r = make();
    await after(r, agent("other", { plane: null }), "t1");
    expect(logs.filter((line) => line.includes("reconcile failed"))).toHaveLength(1);
    expect(updates()).toEqual([]);
    await after(r, agent("other", { plane: null }), "t1");
    expect(listCalls).toBe(2);
    expect(updates()).toEqual([expect.objectContaining({ state: "idle" })]);
    await after(r, agent("other", { plane: null }), "t1");
    expect(listCalls).toBe(2);
  });
});

describe("sending", () => {
  it("drops the result of an old bind for a task that was relinked", async () => {
    await login();
    let release!: () => void;
    script.bindSession.push(() => new Promise<TaskSessionResult>((resolve) => (release = () => resolve(ok))));
    const r = make();
    await r.turnBefore({ agent: agent(), turnId: "t1" } as never, context());
    await vi.waitFor(() => expect(names()).toContain("bindSession"));
    await r.turnBefore({ agent: agent("a1", { plane: { work_item_id: "w2", key: "VTC-2" } }), turnId: "t2" } as never, context());
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    await vi.advanceTimersByTimeAsync(50);
    release();
    await r.idle();
    const upserts = calls.filter((call) => call.method === "upsertTask").map((call) => call.body.task_id);
    const binds = calls.filter((call) => call.method === "bindSession").map((call) => call.body.task_id);
    expect(upserts).toEqual(["w1", "w2"]);
    expect(binds).toEqual(["w1", "w2"]);
    const record = (await saved()).a1!;
    expect(record.taskId).toBe("w2");
    expect(record.boundTaskId).toBe("w2");
    expect(updates().every((body) => body.turns === 1)).toBe(true);
  });

  it("keeps the newer snapshot dirty when an older update is refused, and sends it", async () => {
    await login();
    let release!: () => void;
    script.updateSession.push(() => new Promise<TaskSessionResult>((resolve) => (release = () => resolve(fail("refused", "invalid_state")))));
    const r = make();
    await r.turnBefore({ agent: agent(), turnId: "t1" } as never, context());
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    await r.turnAfter({ agent: agent(), turnId: "t1", outcome: { kind: "completed" } } as never, context());
    await vi.advanceTimersByTimeAsync(50);
    release();
    await r.idle();
    expect(updates().map((body) => body.state)).toEqual(["active", "idle"]);
    expect((await saved()).a1!.dirty).toBe(false);
    expect(logs.some((line) => line.includes("invalid_state"))).toBe(true);
  });

  it("sends nothing when the credential moved to another Panel server during a retry", async () => {
    await login();
    sticky.updateSession = fail("network");
    const r = make();
    await r.start();
    await before(r);
    const count = calls.length;
    const record = (await saved()).a1;
    await login({ origin: "https://other.example", keyId: "key-9" });
    settingsOrigin = "https://other.example";
    await vi.advanceTimersByTimeAsync(2_000);
    await r.idle();
    expect(calls).toHaveLength(count);
    expect((await saved()).a1).toEqual(record);
  });

  it("retries a network error at 1 s, 5 s and 25 s, then the sweep sends it", async () => {
    await login();
    script.updateSession.push(fail("network"), fail("network"), fail("network"), fail("network"));
    const r = make();
    await r.start();
    await before(r);
    expect(updates()).toHaveLength(1);
    await tick(r, 1_000);
    expect(updates()).toHaveLength(2);
    await tick(r, 5_000);
    expect(updates()).toHaveLength(3);
    await tick(r, 25_000);
    expect(updates()).toHaveLength(4);
    await tick(r, 28_999);
    expect(updates()).toHaveLength(4);
    await tick(r, 1);
    expect(updates()).toHaveLength(5);
    expect((await saved()).a1!.dirty).toBe(false);
  });

  it("does not retry on a timer when the server has no routes yet, logs once, and the sweep sends later", async () => {
    await login();
    script.upsertTask.push(fail("server_outdated"), fail("server_outdated"));
    const r = make();
    await r.start();
    await before(r);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await r.idle();
    expect(names()).toEqual(["upsertTask", "upsertTask"]);
    expect(logs.filter((line) => line.includes("no task session routes"))).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    await r.idle();
    expect(names().slice(2)).toEqual(["upsertTask", "bindSession", "updateSession"]);
  });

  it("rebinds once when the session is missing, then refuses for good", async () => {
    await login();
    script.updateSession.push(fail("missing_session", "session_not_found"), fail("missing_session", "session_not_found"));
    const r = make();
    await r.start();
    await before(r);
    expect(names()).toEqual(["upsertTask", "bindSession", "updateSession", "upsertTask", "bindSession", "updateSession"]);
    expect((await saved()).a1).toMatchObject({ refused: true, refusedCode: "session_not_found" });
    await tick(r, 120_000);
    await before(r, agent(), "t2");
    await tick(r, 120_000);
    expect(calls).toHaveLength(6);
  });

  it("recovers from a missing session after one rebind", async () => {
    await login();
    script.updateSession.push(fail("missing_session", "session_not_found"));
    const r = make();
    await before(r);
    expect(names()).toEqual(["upsertTask", "bindSession", "updateSession", "upsertTask", "bindSession", "updateSession"]);
    expect((await saved()).a1).toMatchObject({ dirty: false, boundTaskId: "w1", rebinds: 0, refused: false });
  });

  it("upserts and binds again when the task is missing on bind, then refuses on the second miss", async () => {
    await login();
    script.bindSession.push(fail("missing_task", "task_not_found"), fail("missing_task", "task_not_found"));
    const r = make();
    await r.start();
    await before(r);
    expect(names()).toEqual(["upsertTask", "bindSession", "upsertTask", "bindSession"]);
    expect((await saved()).a1).toMatchObject({ refused: true, refusedCode: "task_not_found" });
    await tick(r, 200_000);
    expect(calls).toHaveLength(4);
  });

  it("stops before the next request when the account changed between two requests", async () => {
    await login();
    let release!: () => void;
    script.upsertTask.push(() => new Promise<TaskSessionResult>((resolve) => (release = () => resolve(ok))));
    const r = make();
    await r.turnBefore({ agent: agent(), turnId: "t1" } as never, context());
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    await login({ account: { userId: "u2", username: "bo" }, keyId: "key-2" });
    release();
    await r.idle();
    expect(names()).toEqual(["upsertTask"]);
  });

  it("does not let the answer for an old record change the record that replaced it (task A, B, then A again)", async () => {
    await login();
    let release!: () => void;
    script.upsertTask.push(() => new Promise<TaskSessionResult>((resolve) => (release = () => resolve(fail("refused", "task_team_mismatch")))));
    const r = make();
    await r.turnBefore({ agent: agent(), turnId: "t1" } as never, context());
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    await r.turnBefore({ agent: agent("a1", { plane: { work_item_id: "w2", key: "VTC-2" } }), turnId: "t2" } as never, context());
    await r.turnBefore({ agent: agent(), turnId: "t3" } as never, context());
    await vi.advanceTimersByTimeAsync(50);
    release();
    await r.idle();
    expect((await saved()).a1).toMatchObject({ taskId: "w1", refused: false, boundTaskId: "w1", dirty: false });
    expect(names().filter((name) => name === "updateSession").length).toBeGreaterThan(0);
  });

  it("pauses on a refused sign-in until a login with another key id", async () => {
    await login();
    script.upsertTask.push(fail("auth_failed"));
    const r = make();
    await r.start();
    await before(r);
    await vi.advanceTimersByTimeAsync(180_000);
    await r.idle();
    expect(calls).toHaveLength(1);
    await login({ keyId: "key-2" });
    await vi.advanceTimersByTimeAsync(60_000);
    await r.idle();
    expect(names()).toEqual(["upsertTask", "upsertTask", "bindSession", "updateSession"]);
  });

  it.each(["plane_workspace_not_mapped", "task_team_mismatch"])("stops for a pane when the upsert is refused with %s, and logs only the code and the workspace", async (code) => {
    await login();
    script.upsertTask.push(fail("refused", code));
    const r = make();
    await r.start();
    await before(r);
    await after(r);
    await tick(r, 200_000);
    expect(names()).toEqual(["upsertTask"]);
    expect((await saved()).a1).toMatchObject({ refused: true, refusedCode: code });
    const lines = logs.filter((line) => line.includes(code));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("vtc");
  });

  it("tries the upsert again at the next session start after the workspace is mapped", async () => {
    await login();
    script.upsertTask.push(NOT_MAPPED);
    const r = make();
    await before(r);
    await after(r);
    expect(names()).toEqual(["upsertTask"]);
    await before(r, agent(), "t2");
    expect(names()).toEqual(["upsertTask", "upsertTask", "bindSession", "updateSession"]);
    expect(updates().at(-1)).toMatchObject({ state: "active", turns: 2 });
    expect((await saved()).a1).toMatchObject({ refused: false, refusedCode: null });
  });

  it("tries the upsert again once after an archive and unarchive", async () => {
    await login();
    script.upsertTask.push(NOT_MAPPED);
    const r = make();
    await before(r);
    await archive(r);
    await before(r, agent(), "t2");
    expect(names()).toEqual(["upsertTask", "upsertTask", "bindSession", "updateSession"]);
  });

  it("tries the upsert again at the first turn after a plugin restart", async () => {
    await login();
    script.upsertTask.push(NOT_MAPPED);
    const first = make();
    await before(first);
    first.stop();
    const second = make();
    await before(second, agent(), "t2");
    expect(names()).toEqual(["upsertTask", "upsertTask", "bindSession", "updateSession"]);
  });

  it("refuses again when the workspace is still unmapped, with one more upsert and no timer sends", async () => {
    await login();
    script.upsertTask.push(NOT_MAPPED, NOT_MAPPED);
    const r = make();
    await r.start();
    await before(r);
    await after(r);
    await before(r, agent(), "t2");
    expect(names()).toEqual(["upsertTask", "upsertTask"]);
    await vi.advanceTimersByTimeAsync(300_000);
    await r.idle();
    expect(names()).toEqual(["upsertTask", "upsertTask"]);
    expect((await saved()).a1!.refused).toBe(true);
  });

  it("does not try again at a turn start while the pane is still active", async () => {
    await login();
    script.upsertTask.push(NOT_MAPPED);
    const r = make();
    await before(r);
    await before(r, agent(), "t2");
    expect(names()).toEqual(["upsertTask"]);
  });

  it("never tries a team mismatch again", async () => {
    await login();
    script.upsertTask.push(fail("refused", "task_team_mismatch"));
    const r = make();
    await before(r);
    await after(r);
    await before(r, agent(), "t2");
    expect(names()).toEqual(["upsertTask"]);
  });

  it("keeps updating a bound pane after the workspace mapping is removed", async () => {
    await login();
    sticky.upsertTask = NOT_MAPPED;
    script.upsertTask.push(ok);
    const r = make();
    await before(r);
    await after(r);
    await before(r, agent(), "t2");
    expect(names().filter((name) => name === "upsertTask")).toHaveLength(1);
    expect(updates().map((body) => body.state)).toEqual(["active", "idle", "active"]);
  });

  it("starts a new record when the pane is linked to another task", async () => {
    await login();
    const r = make();
    await before(r);
    await after(r);
    calls.length = 0;
    await before(r, agent("a1", { plane: { work_item_id: "w2", key: "VTC-2" } }), "t2");
    expect(names()).toEqual(["upsertTask", "bindSession", "updateSession"]);
    expect(updates()[0]).toMatchObject({ turns: 1, started_at: new Date(Date.now()).toISOString() });
  });
});

describe("prune and logs", () => {
  it("removes old records only when Paseo no longer has the pane", async () => {
    await login();
    await seed({
      gone: seedRecord({ state: "completed", endedAt: T0 - 8 * DAY }),
      restorable: seedRecord({ state: "completed", endedAt: T0 - 8 * DAY }),
      dirty: seedRecord({ state: "completed", endedAt: T0 - 8 * DAY, dirty: true }),
      unbound: seedRecord({ state: "completed", endedAt: T0 - 8 * DAY, boundTaskId: null }),
      recent: seedRecord({ state: "completed", endedAt: T0 - DAY }),
      refusedGone: seedRecord({ refused: true, refusedCode: "task_team_mismatch", updatedAt: T0 - 31 * DAY }),
      refusedPresent: seedRecord({ refused: true, refusedCode: "task_team_mismatch", updatedAt: T0 - 31 * DAY }),
      refusedNew: seedRecord({ refused: true, refusedCode: "task_team_mismatch", updatedAt: T0 - 2 * DAY }),
    });
    const archivedAt = new Date(T0 - 8 * DAY).toISOString();
    listed = [
      { id: "restorable", status: "closed", archivedAt },
      { id: "refusedPresent", status: "idle", archivedAt: null },
    ];
    const r = make();
    await after(r, agent("other", { plane: null }), "t1");
    expect(Object.keys(await saved()).sort()).toEqual(["dirty", "recent", "refusedNew", "refusedPresent", "restorable", "unbound"]);
  });

  it("keeps the start and turns of an archived pane that is restored after a restart", async () => {
    await login();
    await seed({ a1: seedRecord({ state: "completed", endedAt: T0 - 8 * DAY, turns: 4, startedAt: T0 - 9 * DAY }) });
    listed = [{ id: "a1", status: "closed", archivedAt: new Date(T0 - 8 * DAY).toISOString() }];
    const r = make();
    await before(r, agent(), "t9");
    expect(updates().at(-1)).toMatchObject({ state: "active", turns: 5, started_at: new Date(T0 - 9 * DAY).toISOString(), ended_at: null });
  });

  it("never logs the key, the title, the URL or a server message", async () => {
    await login();
    script.upsertTask.push(
      classifyMetaResult(409, { code: 409, message: `plane_workspace_not_mapped: ${SERVER_TEXT}` }),
      ok,
      () => Promise.reject(new Error(SERVER_TEXT)),
    );
    script.updateSession.push(classifyMetaResult(409, { code: 409, message: `bad_state: ${SERVER_TEXT}` }));
    const r = make({
      git: async () => {
        throw new Error(SERVER_TEXT);
      },
    });
    await r.start();
    await before(r);
    await before(r, agent("a2", { plane: { work_item_id: "w2" } }));
    await before(r, agent("a3", { plane: { work_item_id: "w3" } }));
    await tick(r, 120_000);
    const text = logs.join("\n");
    expect(text).toContain("a1 not reported, workspace vtc (plane_workspace_not_mapped)");
    expect(text).toContain("update refused for a2 (bad_state)");
    expect(text).toContain("task sessions send failed");
    expect(text).not.toContain(KEY);
    expect(text).not.toContain(TITLE);
    expect(text).not.toContain(URL_TEXT);
    expect(text).not.toContain(SERVER_TEXT);
  });
});

describe("helpers", () => {
  it.each([
    ["git@git.vtc.vn:vtc/core/x.git", "vtc/core/x"],
    ["https://user:pw@git.vtc.vn/vtc/core/x.git", "vtc/core/x"],
    ["https://github.com/kevinle128/paseo-agent-memory", "kevinle128/paseo-agent-memory"],
    ["ssh://git@host:2222/team/repo.git/", "team/repo"],
    ["https://host/team/repo.git?token=abc#frag", "team/repo"],
    ["https://user:pw@host/team/repo?x=1", "team/repo"],
    ["git@host:team/repo.git?token=abc", "team/repo"],
    ["", null],
    [null, null],
  ])("repoPath %s", (remote, expected) => {
    expect(repoPath(remote)).toBe(expected);
  });

  it.each([
    ["claude", "Claude Code"],
    ["codex", "Codex"],
    ["cursor", "Cursor"],
    ["antigravity", "Antigravity"],
    ["omp", "omp"],
    ["slp-claude-x", "Claude Code"],
    ["mystery", "mystery"],
  ])("sessionHarness %s", (provider, expected) => {
    expect(sessionHarness(provider)).toBe(expected);
  });
});
