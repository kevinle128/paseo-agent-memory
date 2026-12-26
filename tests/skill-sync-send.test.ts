/** When folders are sent, what the answers to a send do, and what is tried again. */
import { chmod, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInventoryApi } from "../server/inventory-api";
import { replaceWithCopy } from "../server/replace-folder";
import { SECRET_PATTERNS } from "../server/skill-secrets";
import { canonicalOrigin } from "../shared/base-url";
import { SCOPE_USER, ok, refusal, syncHarness, type SyncHarness } from "./support/skill-sync-harness";

const HOUR = 3_600_000;

/** A fetch that can hold the sends, so a test sees what runs while one has no answer. */
function gatedFetch() {
  let held: (() => void)[] | null = null;
  let active = 0;
  let most = 0;
  const started: string[] = [];
  const gated = async (url: string | URL | Request, init?: RequestInit) => {
    if (!String(url).endsWith("/skill/sync/send")) return fetch(url, init);
    active += 1;
    most = Math.max(most, active);
    started.push(((await new Response(init?.body).json()) as { relative_path: string }).relative_path);
    try {
      if (held) await new Promise<void>((resolve) => held!.push(resolve));
      return await fetch(url, init);
    } finally {
      active -= 1;
    }
  };
  return {
    fetch: gated as typeof fetch,
    hold() {
      held = [];
    },
    release() {
      const waiting = held ?? [];
      held = null;
      for (const resolve of waiting) resolve();
    },
    most: () => most,
    started,
  };
}

let h: SyncHarness;
let gate: ReturnType<typeof gatedFetch>;
beforeEach(async () => {
  gate = gatedFetch();
  h = await syncHarness({ fetch: gate.fetch });
});
afterEach(() => {
  gate.release();
  return h.close();
});

const paths = () => h.sends().map((body) => body.relative_path);
const many = (count: number, prefix = "s") => Promise.all(Array.from({ length: count }, (_, i) => h.skill(`${prefix}${i}`)));

describe("a folder that a replace could not remove", () => {
  it("is not sent, also when a turn reads its SKILL.md", async () => {
    const own = await h.skill("alpha");
    const next = await h.folder(join(h.tmp, "next"));
    await chmod(own, 0o500);
    await replaceWithCopy(next, own);
    const skills = join(h.home, ".claude", "skills");
    const left = (await readdir(skills)).find((name) => name !== "alpha")!;
    await chmod(join(skills, left), 0o700);
    await h.use(join(skills, left));
    expect(h.sends()).toEqual([]);
    await h.use(own);
    expect(paths()).toEqual(["alpha/SKILL.md"]);
  });
});

describe("a large folder", () => {
  /** Counts turns of the event loop: each one is a chance for another call to the plugin to run. */
  function loopTurns() {
    let turns = 0;
    let running = true;
    const next = () => {
      turns += 1;
      if (running) setImmediate(next);
    };
    setImmediate(next);
    return { now: () => turns, stop: () => void (running = false) };
  }

  it("is read and packed one file at a time, and other calls run between the files", async () => {
    const names = Array.from({ length: 12 }, (_, i) => `part-${String(i).padStart(2, "0")}.txt`);
    const dir = await h.skill("alpha", Object.fromEntries(names.map((name) => [name, "a ".repeat(200_000)])));
    const loop = loopTurns();
    const scanned: number[] = [];
    const packed: number[] = [];
    let wholeFolder = 0;
    const scan = SECRET_PATTERNS[0]!.pattern;
    const test = RegExp.prototype.test;
    vi.spyOn(scan, "test").mockImplementation((text: string) => {
      scanned.push(loop.now());
      return test.call(scan, text);
    });
    const stringify = JSON.stringify;
    vi.spyOn(JSON, "stringify").mockImplementation((...args: Parameters<typeof JSON.stringify>) => {
      const value = args[0] as { files?: unknown; content?: unknown; path?: unknown } | null;
      // Only the plugin packs a request here: the fake server answers without these fields.
      if (value && typeof value === "object" && Array.isArray(value.files)) wholeFolder += 1;
      if (value && typeof value === "object" && typeof value.content === "string") packed.push(loop.now());
      return stringify(...args);
    });
    await h.use(dir);
    loop.stop();
    vi.mocked(JSON.stringify).mockRestore();

    const files = names.length + 1;
    // Once for the hash of the use, once for the send.
    expect(scanned).toHaveLength(files * 2);
    expect(wholeFolder).toBe(0);
    expect(packed).toHaveLength(files);
    for (const turns of [scanned.slice(0, files), scanned.slice(files), packed]) {
      for (let i = 1; i < turns.length; i += 1) expect(turns[i]).toBeGreaterThan(turns[i - 1]!);
    }
    expect((h.sends()[0]?.files as unknown[]).length).toBe(files);
    // The server limits a body by its length, so the request must still state it.
    const headers = h.panel.requests.find((request) => request.route === "sync-send")!.headers;
    expect(Number(headers["content-length"])).toBeGreaterThan(names.length * 400_000);
  });
});

describe("a hook that the host cancels", () => {
  it("still records the use and sends the folder", async () => {
    const host = new AbortController();
    const dir = await h.skill("alpha");
    await h.turn([dir], { signal: host.signal, onTimeline: () => host.abort() });
    await h.sync.idle();
    expect(host.signal.aborted).toBe(true);
    expect(h.lastEvents()).toHaveLength(1);
    expect(h.sends()).toHaveLength(1);
  });

  it("still marks the folders when the server gives no answer", async () => {
    const host = new AbortController();
    h.panel.queue("usage-record", refusal(50_001));
    await h.turn([await h.skill("alpha")], { signal: host.signal, onTimeline: () => host.abort() });
    await h.report();
    expect(h.sends()).toHaveLength(1);
  });
});

describe("sending", () => {
  it("does not delay the turn", async () => {
    gate.hold();
    await h.turn([await h.skill("alpha")]);
    await vi.waitFor(() => expect(gate.started).toEqual(["alpha/SKILL.md"]));
    expect(h.sends()).toEqual([]);
  });

  it("runs one send at a time, also across turns", async () => {
    gate.hold();
    await h.turn([await h.skill("alpha")]);
    await h.turn([await h.skill("beta")], { id: "agent-2" });
    await vi.waitFor(() => expect(gate.started).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(gate.started).toHaveLength(1);
    gate.release();
    await h.sync.idle();
    expect(gate.most()).toBe(1);
    expect(paths()).toEqual(["alpha/SKILL.md", "beta/SKILL.md"]);
  });

  it("sends at most 3 folders for one turn; the others wait for the next report", async () => {
    await h.use(await many(5));
    expect(h.sends()).toHaveLength(3);
    await h.report();
    expect(h.sends()).toHaveLength(5);
    expect(new Set(paths()).size).toBe(5);
    await h.report();
    expect(h.sends()).toHaveLength(5);
  });

  it("sends at most 20 folders in one hour", async () => {
    const dirs = await many(23);
    for (let i = 0; i < 8; i += 1) await h.use(dirs.slice(i * 3, i * 3 + 3));
    expect(h.sends()).toHaveLength(20);
    h.clock.now += HOUR - 1;
    await h.report();
    expect(h.sends()).toHaveLength(20);
    h.clock.now += 1;
    await h.report();
    expect(h.sends()).toHaveLength(23);
  });
});

describe("two uses of one folder in a turn", () => {
  it("ask for one send, also when that send fails", async () => {
    h.panel.queue("sync-send", refusal(50_001));
    const dir = await h.skill("alpha");
    await h.use([dir, dir]);
    expect(h.sends()).toHaveLength(1);
  });
});

describe("the answers to a send", () => {
  it.each([["have"], ["stopped"]])("%s: the folder is done, and the local folder is unchanged", async (answer) => {
    h.panel.queue("sync-send", { body: ok({ answer, skill_id: "skl-1" }) });
    const dir = await h.skill("alpha", { "a.md": "a" });
    const before = await h.snapshot(dir);
    await h.use(dir);
    await h.report();
    expect(h.sends()).toHaveLength(1);
    expect(await h.snapshot(dir)).toEqual(before);
  });

  it.each([
    ["413 from the Panel body limit", refusal(413)],
    ["41301 from Core", refusal(41_301)],
    ["40001 for a secret file", refusal(40_001, "SKILL_SYNC_SECRET_FILE")],
    ["40001 for a hash mismatch", refusal(40_001, "SKILL_SYNC_HASH_MISMATCH")],
    ["40001 for an invalid package", refusal(40_001)],
    ["40001 with a code that is not known", refusal(40_001, "SKILL_SYNC_SOMETHING_NEW")],
  ])("%s: the folder is not sent again until its content changes", async (_name, response) => {
    h.panel.queue("sync-send", response);
    const dir = await h.skill("alpha");
    await h.use(dir);
    expect(h.sends()).toHaveLength(1);
    await h.report();
    await h.use(dir);
    await h.report();
    expect(h.sends()).toHaveLength(1);
    h.restart();
    await h.use(dir);
    expect(h.sends()).toHaveLength(1);
    await writeFile(join(dir, "SKILL.md"), "# changed\n");
    await h.use(dir);
    expect(h.sends()).toHaveLength(2);
  });

  it.each([
    ["a 5xx", refusal(50_001)],
    ["a store without sync", refusal(50_301)],
    ["an unknown route", refusal(404)],
    ["a lost connection", { raw: "<html>", status: 502 }],
    ["an older answer shape", { body: ok({}) }],
  ])("%s: the folder waits and goes at the next report", async (_name, response) => {
    h.panel.queue("sync-send", response);
    await h.use(await h.skill("alpha"));
    await h.report();
    expect(h.sends()).toHaveLength(2);
    await h.report();
    expect(h.sends()).toHaveLength(2);
  });

  it("40001 to the reason of a folder that cannot be sent: the same reason is not sent again", async () => {
    h.panel.queue("sync-send", refusal(40_001));
    const dir = await h.skill("alpha", { "data.bin": Buffer.alloc(5_000_001, "a") });
    await h.use(dir);
    await h.report();
    await h.use(dir);
    expect(h.sends()).toHaveLength(1);
  });

  it("40301 member required: nothing more for that folder until the next use", async () => {
    h.panel.queue("sync-send", refusal(40_301, "SKILL_SYNC_MEMBER_REQUIRED"));
    const dir = await h.skill("alpha");
    await h.use(dir);
    await h.report();
    expect(h.sends()).toHaveLength(1);
    await h.use(dir);
    expect(h.sends()).toHaveLength(2);
  });

  it("an admin removed the copy: a use and a send send nothing more, and the local folder stays", async () => {
    const dir = await h.skill("alpha", { "a.md": "a" });
    const before = await h.snapshot(dir);
    // The first use leaves a waiting folder; then the server holds a stop record for it.
    h.panel.queue("sync-send", refusal(50_001));
    await h.use(dir);
    h.answers.of = () => "stopped";
    await h.use(dir);
    await h.report();
    expect(h.sends()).toHaveLength(1);
    expect(await h.snapshot(dir)).toEqual(before);

    const other = await h.skill("beta");
    h.answers.of = () => "need";
    h.panel.queue("sync-send", refusal(50_001), { body: ok({ answer: "stopped", skill_id: "skl-2" }) });
    await h.use(other);
    await h.report();
    await h.report();
    expect(paths().filter((path) => path === "beta/SKILL.md")).toHaveLength(2);
    expect(await h.snapshot(dir)).toEqual(before);
  });
});

describe("what is tried again", () => {
  const waiting = async (dir: string) => {
    h.panel.queue("sync-send", refusal(50_001));
    await h.use(dir);
    expect(h.sends()).toHaveLength(1);
  };

  it("goes at the next use of that skill", async () => {
    const dir = await h.skill("alpha");
    await waiting(dir);
    await h.use(dir);
    expect(h.sends()).toHaveLength(2);
  });

  it("goes at the next report, also after a restart of the plugin", async () => {
    await waiting(await h.skill("alpha"));
    h.restart();
    await h.report();
    expect(h.sends()).toHaveLength(2);
  });

  it("does not go when another skill is used", async () => {
    await waiting(await h.skill("alpha"));
    h.answers.of = () => "have";
    await h.use(await h.skill("beta"));
    expect(h.sends()).toHaveLength(1);
  });

  it("keeps a project skill that a report cannot find, because the report does not list its project", async () => {
    const dir = await h.folder(join(h.workspace, ".claude", "skills", "deploy"));
    await waiting(dir);
    await h.report([]);
    expect(h.sends()).toHaveLength(1);
    await h.report([h.workspace]);
    expect(h.sends()).toHaveLength(2);
    expect(h.sends()[1]).toHaveProperty("files");
  });
});

describe("with no network", () => {
  let offline = false;
  beforeEach(async () => {
    await h.close();
    h = await syncHarness({
      fetch: (async (url: string, init: RequestInit) => {
        if (offline) throw new TypeError("fetch failed");
        return fetch(url, init);
      }) as unknown as typeof fetch,
    });
    await h.sync.noteBinding("agent-1", { origin: canonicalOrigin(h.panel.origin), userId: SCOPE_USER }, "T1");
  });

  it("a use and a report send nothing, and the folder goes when the network is back", async () => {
    offline = true;
    const dir = await h.skill("alpha");
    const before = await h.snapshot(dir);
    await h.use(dir);
    await h.report();
    expect(h.sends()).toEqual([]);
    offline = false;
    await h.report();
    expect(h.sends()).toHaveLength(1);
    expect(await h.snapshot(dir)).toEqual(before);
  });
});

describe("with no network, for a pane that is not bound", () => {
  it("knows no team, so nothing waits and the folder goes only at the next use", async () => {
    let offline = false;
    await h.close();
    h = await syncHarness({
      fetch: (async (url: string, init: RequestInit) => {
        if (offline) throw new TypeError("fetch failed");
        return fetch(url, init);
      }) as unknown as typeof fetch,
    });
    const dir = await h.skill("alpha");
    offline = true;
    await h.use(dir);
    offline = false;
    await h.report();
    expect(h.sends()).toEqual([]);
    await h.use(dir);
    expect(h.sends()).toHaveLength(1);
  });
});

describe("an account change", () => {
  it("never sends a folder of the old account, and drops it", async () => {
    h.panel.queue("sync-send", refusal(50_001));
    await h.use(await h.skill("alpha"));
    await h.store.writeCredential({ ...h.credential, account: { userId: "u2", username: "binh" } });
    await h.report();
    await h.store.writeCredential(h.credential);
    await h.report();
    expect(h.sends()).toHaveLength(1);
  });

  it("does not send a folder when the account changes between the use and the send", async () => {
    gate.hold();
    await h.turn([await h.skill("alpha")]);
    await h.turn([await h.skill("beta")], { id: "agent-2" });
    await vi.waitFor(() => expect(gate.started).toEqual(["alpha/SKILL.md"]));
    await h.store.writeCredential({ ...h.credential, account: { userId: "u2", username: "binh" } });
    gate.release();
    await h.sync.idle();
    expect(paths()).toEqual(["alpha/SKILL.md"]);
  });
});

describe("a change during a send", () => {
  it("reports a folder that is gone before its send as not found", async () => {
    gate.hold();
    await h.turn([await h.skill("alpha")]);
    const gone = await h.skill("beta");
    await h.turn([gone], { id: "agent-2" });
    await vi.waitFor(() => expect(gate.started).toHaveLength(1));
    await rm(gone, { recursive: true });
    gate.release();
    await h.sync.idle();
    expect(h.sends()[1]).toMatchObject({ relative_path: "beta/SKILL.md", reason: "not_found" });
    expect(h.sends()[1]).not.toHaveProperty("files");
  });

  it("is sent after the send that runs, although that send succeeds", async () => {
    gate.hold();
    const dir = await h.skill("alpha");
    await h.turn([dir]);
    await vi.waitFor(() => expect(gate.started).toHaveLength(1));
    await writeFile(join(dir, "SKILL.md"), "# changed\n");
    await h.turn([dir]);
    gate.release();
    await h.sync.idle();
    expect(h.sends().map((body) => (body.files as { content: string }[])[0]!.content)).toEqual(["# alpha\n", "# changed\n"]);
  });
});

describe("time limits", () => {
  /** A server that takes the sync send and never answers it. Every other request is answered at once. */
  function silentSends() {
    const signals: AbortSignal[] = [];
    let arrived: () => void = () => {};
    const sending = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const respond = (data: unknown) => new Response(JSON.stringify(ok(data)), { status: 200 });
    const impl = (async (url: string, init: RequestInit) => {
      if (url.endsWith("/usage/record")) return respond({ answers: ["need"] });
      if (url.endsWith("/team/list")) return respond({ items: [{ team_id: "T1", name: "T1" }] });
      if (url.endsWith("/user-session-default/get")) return respond({});
      signals.push(init.signal!);
      arrived();
      return new Promise<Response>((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
    }) as unknown as typeof fetch;
    return { impl, signals, sending };
  }

  afterEach(() => vi.useRealTimers());

  it("cuts a sync send that has no answer after 240 s, keeps the folder, and leaves no timer", async () => {
    const server = silentSends();
    await h.close();
    h = await syncHarness({ fetch: server.impl });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    await h.turn([await h.skill("alpha")]);
    await server.sending;
    await vi.advanceTimersByTimeAsync(239_999);
    expect(server.signals[0]!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(server.signals[0]!.aborted).toBe(true);
    await h.sync.idle();
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
    h.sync.afterReport([]);
    await vi.waitFor(() => expect(server.signals).toHaveLength(2));
  });

  it("keeps the publish request at 60 s", async () => {
    vi.useFakeTimers();
    const server = silentSends();
    const api = createInventoryApi({ fetch: server.impl, signal: new AbortController().signal });
    const sent = api.submitTeamCatalogRequest("https://panel.example", "default", "k", { teamId: "T1", name: "p", files: [], baseVersion: 0 });
    const outcome = expect(sent).rejects.toThrow("inventory api network");
    await vi.advanceTimersByTimeAsync(59_999);
    expect(server.signals[0]!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await outcome;
  });
});

describe("what the log holds", () => {
  it("names the kind of failure only: no file content, secret text, server text or key", async () => {
    const token = `ghp_${"z9Y8".repeat(9)}`;
    await h.skill("secretive", { "a.md": token });
    const responses = [refusal(50_001), refusal(40_001, "SKILL_SYNC_HASH_MISMATCH"), refusal(413, undefined, "BODY_TOO_LARGE (max 16 bytes)")];
    // One folder for each answer: a refused folder is not sent again.
    for (const [index, response] of responses.entries()) {
      h.panel.queue("sync-send", response);
      await h.use(await h.skill(`plain-${index}`, { "a.md": "content-marker-9f3a" }));
    }
    const plain = await h.skill("alpha", { "a.md": "content-marker-9f3a" });
    await h.use(join(h.home, ".claude", "skills", "secretive"));
    h.panel.queue("usage-record", refusal(50_001));
    await h.use(plain);
    const all = h.logs.join("\n");
    expect(all).toContain("sync/send failed");
    for (const hidden of ["content-marker-9f3a", token, "server-detail-text", "BODY_TOO_LARGE", "fake-sync-key", h.home]) expect(all).not.toContain(hidden);
  });
});

describe("a folder that the server stopped", () => {
  const stopped = async () => (await h.store.readSkillSync())?.folders.map((folder) => [folder.relativePath, folder.stopped === true]).filter(([, on]) => on).map(([path]) => path) ?? [];

  it.each(["have", "need"] as const)("is marked when a use answers stopped, and cleared when a later use answers %s", async (later) => {
    const dir = await h.skill("alpha", { "a.md": "a" });
    const before = await h.snapshot(dir);
    h.answers.of = () => "stopped";
    await h.use(dir);
    expect(await stopped()).toEqual(["alpha/SKILL.md"]);
    expect(h.sends()).toEqual([]);
    expect(await h.snapshot(dir)).toEqual(before);
    h.answers.of = () => later;
    await h.use(dir);
    expect(await stopped()).toEqual([]);
  });

  it("is marked when a send answers stopped", async () => {
    h.panel.queue("sync-send", { body: ok({ answer: "stopped", skill_id: "skl-2" }) });
    await h.use(await h.skill("beta"));
    expect(await stopped()).toEqual(["beta/SKILL.md"]);
  });

  it("is cleared when a later send answers have, also with no answer to the use", async () => {
    h.answers.of = () => "stopped";
    const dir = await h.skill("beta");
    await h.use(dir);
    // The use record fails, so the folder waits with no answer and keeps its mark until the send.
    h.panel.queue("usage-record", refusal(50_001));
    await h.use(dir);
    expect(await stopped()).toEqual(["beta/SKILL.md"]);
    await h.report();
    expect(h.sends()).toHaveLength(1);
    expect(await stopped()).toEqual([]);
  });

  it("is also marked for a folder that cannot be sent", async () => {
    h.panel.queue("sync-send", refusal(50_001));
    h.answers.of = () => "stopped";
    await h.use(await h.skill("alpha", { "data.bin": Buffer.alloc(5_000_001, "a") }));
    expect(await stopped()).toEqual(["alpha/SKILL.md"]);
  });

  it("stays marked over a restart and is not sent by a report", async () => {
    h.answers.of = () => "stopped";
    await h.use(await h.skill("alpha"));
    h.restart();
    await h.report();
    expect(await stopped()).toEqual(["alpha/SKILL.md"]);
    expect(h.sends()).toEqual([]);
  });

  it("is absent from a record file of an earlier version, which still reads", async () => {
    await h.store.writeSkillSync({
      version: 1,
      sessions: {},
      folders: [{ scope: { origin: canonicalOrigin(h.panel.origin), userId: SCOPE_USER }, machineId: "m", harness: "claude", rootKind: "claude_user", relativePath: "old/SKILL.md", teamId: "T1", toSync: true, refusedHash: null, reported: null }],
    });
    expect((await h.store.readSkillSync())?.folders).toHaveLength(1);
    expect(await stopped()).toEqual([]);
  });
});
