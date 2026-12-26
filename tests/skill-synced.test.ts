/** The server side of the screens of the used-skill sync: who can be chosen, what is read, and the admin actions. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInventoryApi } from "../server/inventory-api";
import { createSkillSynced } from "../server/skill-synced";
import { createStore, type CredentialFile, type SkillSyncFile } from "../server/store";
import { canonicalOrigin } from "../shared/base-url";
import { SyncedList, SyncedPeople, SyncedAction, SyncedActionInput, SyncedCompare, SyncedCompareInput } from "../shared/skill-synced";

const ORIGIN = "https://panel.example";
const KEY = "fake-synced-key";
const MARKER = "server-detail-marker";

const ok = (data: unknown = {}) => ({ status: 200, json: { code: 0, message: "ok", request_id: "r", data } });
/** Core refuses with a business code; the Panel may hand it on with any status. */
const refusal = (status: number, code: number, errorCode?: string) => ({
  status,
  json: { code, message: `${MARKER} ${KEY}`, request_id: "r", data: errorCode ? { error_code: errorCode } : {} },
});

interface Member {
  user_id: string;
  username: string;
  role: string;
}
const member = (user_id: string, username: string, role = "member"): Member => ({ user_id, username, role });

const folder = (over: Record<string, unknown> = {}) => ({
  machine_id: "machine-other-1",
  harness: "claude",
  root_kind: "claude_user",
  relative_path: "deploy-notes/SKILL.md",
  folder_hashes: ["h0", "h1"],
  synced_version: 2,
  present: true,
  reason: null,
  ...over,
});
const item = (over: Record<string, unknown> = {}) => ({ skill_id: "skl-1", name: "deploy-notes", version: 2, stopped: null, folders: [folder()], ...over });

type Reply = { status: number; json: unknown };

const ROUTES: Record<string, string> = {
  "/api/v1/meta/team/list": "team/list",
  "/api/v1/meta/team-member/list": "team-member/list",
  "/api/v1/skill/sync/list": "sync/list",
  "/api/v1/skill/sync/stop": "sync/stop",
  "/api/v1/skill/sync/allow": "sync/allow",
  "/api/v1/skill/get": "get",
  "/api/v1/skill/versions": "versions",
  "/api/v1/skill/files/read": "files/read",
};

/** One version of a synced copy as Core keeps it: SKILL.md is the content, and the manifest lists only the other files. */
interface VersionFixture {
  content: string;
  files?: Record<string, string | Buffer>;
  createdAt?: number;
}

/** A Panel that answers with the documented shapes of the Core routes. */
function fakePanel() {
  const calls: { route: string; body: Record<string, unknown> }[] = [];
  const panel = {
    calls,
    teams: [
      { team_id: "T1", name: "Team Một", status: "active" },
      { team_id: "T2", name: "Team Hai", status: "active" },
      { team_id: "T3", name: "Team cũ", status: "archived" },
    ],
    members: {
      T1: [member("u-an", "An", "admin"), member("u-binh", "Bình")],
      T2: [member("u-an", "An"), member("u-chi", "Chi", "admin")],
    } as Record<string, Member[]>,
    /** Keyed by `<team>:<owner>`. */
    items: {} as Record<string, unknown[]>,
    override: {} as Record<string, (body: Record<string, unknown>) => Reply>,
    /** Copies by skill id, each with its versions. A copy in `closed` answers as Core answers a copy that the key may not read. */
    copies: {} as Record<string, Record<number, VersionFixture>>,
    closed: new Set<string>(),
    routes: () => calls.map((call) => call.route),
    bodies: (route: string) => calls.filter((call) => call.route === route).map((call) => call.body),
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      // The full path, so that a wrong prefix is not taken for the route.
      const path = new URL(String(url)).pathname;
      const route = ROUTES[path] ?? path;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push({ route, body });
      const answer = (): Reply => {
        if (panel.override[route]) return panel.override[route]!(body);
        if (route === "team/list") return ok({ items: panel.teams });
        if (route === "team-member/list") {
          // Core pages this list: 20 rows by default, at most 100.
          const all = (panel.members[body.team_id as string] ?? []).map((row) => ({ id: `m-${row.user_id}`, team_id: body.team_id, status: "active", joined_at: "2026-01-01", ...row }));
          const offset = (body.offset as number | undefined) ?? 0;
          const limit = (body.limit as number | undefined) ?? 20;
          return ok({ items: all.slice(offset, offset + limit), limit, offset });
        }
        if (route === "sync/list") return ok({ items: panel.items[`${body.team_id}:${body.owner_user_id}`] ?? [] });
        if (route === "sync/stop") return ok({});
        if (route === "sync/allow") return ok({ folders: 1 });
        if (route === "get" || route === "versions" || route === "files/read") return core(route, body);
        return { status: 404, json: { code: 404, message: "not found" } };
      };
      const reply = answer();
      return new Response(JSON.stringify(reply.json), { status: reply.status, headers: { "content-type": "application/json" } });
    }) as typeof fetch,
  };
  /** The read routes of a skill with the shapes of Core `94f2e21`. */
  function core(route: string, body: Record<string, unknown>): Reply {
    const skillId = String(body.skill_id);
    const versions = panel.closed.has(skillId) ? undefined : panel.copies[skillId];
    const missing = refusal(404, 40_401);
    if (!versions) return missing;
    const numbers = Object.keys(versions).map(Number).sort((left, right) => right - left);
    const summary = (version: number) => ({ skill_id: skillId, name: "deploy-notes", version, created_at_ms: versions[version]!.createdAt ?? version });
    if (route === "versions") {
      // Newest first, 50 rows by default: version 1 is on the last page.
      const page = (body.pagination ?? {}) as { limit?: number; offset?: number };
      const offset = page.offset ?? 0;
      return ok({ items: numbers.slice(offset, offset + (page.limit ?? 50)).map(summary), total: numbers.length });
    }
    const version = (body.version as number | undefined) ?? numbers[0]!;
    const row = versions[version];
    if (!row) return missing;
    const files = Object.entries(row.files ?? {}).map(([path, value]) => ({ path, bytes: Buffer.from(value) }));
    if (route === "get") {
      const manifest = files.map((file) => ({ path: file.path, size_bytes: file.bytes.length, mime_type: "text/plain", is_executable: false }));
      return ok({
        ...summary(version),
        ...(body.include_content === false ? {} : { content: row.content }),
        ...(body.include_manifest === false ? {} : { manifest }),
      });
    }
    const file = files.find((item) => item.path === body.path);
    if (!file) return missing;
    const encoding = body.encoding === "base64" ? "base64" : "utf-8";
    return ok({ path: file.path, content: file.bytes.toString(encoding), encoding, size_bytes: file.bytes.length, mime_type: "text/plain", version });
  }
  return panel;
}

let dir = "";
let panel: ReturnType<typeof fakePanel>;
let store: ReturnType<typeof createStore>;
let installId = "";
const logs: string[] = [];

const credential = (): CredentialFile => ({
  version: 1,
  origin: ORIGIN,
  instanceId: "inst-1",
  installId,
  keyId: "key-1",
  key: KEY,
  expiresAt: "2099-01-01T00:00:00.000Z",
  account: { userId: "u-an", username: "An" },
  teams: [],
  deviceName: "laptop",
  savedAt: "2026-01-01T00:00:00.000Z",
});

beforeEach(async () => {
  logs.length = 0;
  for (const method of ["log", "error", "warn"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(" ")));
  }
  dir = await mkdtemp(join(tmpdir(), "skill-synced-"));
  store = createStore(dir);
  installId = await store.loadOrCreateInstallId();
  await store.writeCredential(credential());
  panel = fakePanel();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

function service(over: { git?: string | null; codexHome?: string } = {}) {
  const api = createInventoryApi({ signal: new AbortController().signal, fetch: panel.fetch });
  return createSkillSynced({
    store,
    api,
    sync: { afterUse: async () => undefined, idle: async () => undefined },
    readSettings: async () => ({ origin: ORIGIN, deviceName: "laptop", instanceId: "inst-1" }),
    findGit: async () => (over.git === undefined ? "git" : over.git),
    dataDir: dir,
    paths: { home: join(dir, "home"), shell: "", ...(over.codexHome ? { codexHome: over.codexHome } : {}) },
  });
}

const people = async () => SyncedPeople.parse(await service().people());
const list = async (ownerUserId: string) => SyncedList.parse(await service().list({ ownerUserId }, []));
const connected = async (ownerUserId: string) => {
  const result = await list(ownerUserId);
  if (result.state !== "connected") throw new Error(`list is ${result.state}`);
  return result;
};

describe("the people that can be chosen", () => {
  it("gives an admin the active members of the team, and no members of a team where the caller is not admin", async () => {
    const result = await people();
    expect(result).toEqual({
      state: "connected",
      self: { userId: "u-an", username: "An" },
      teams: [
        { teamId: "T1", name: "Team Một", isAdmin: true, members: [{ userId: "u-an", username: "An" }, { userId: "u-binh", username: "Bình" }] },
        { teamId: "T2", name: "Team Hai", isAdmin: false, members: [] },
      ],
    });
  });

  it.each(["member", "reviewer", "service"])("does not take the role %s as admin", async (role) => {
    panel.teams = panel.teams.slice(0, 1);
    panel.members.T1 = [member("u-an", "An", role), member("u-binh", "Bình", "admin")];
    const result = await people();
    expect(result).toMatchObject({ teams: [{ teamId: "T1", isAdmin: false, members: [] }] });
  });

  it("leaves a team whose member read fails out of the admin options and keeps the others", async () => {
    panel.members.T2 = [member("u-an", "An", "admin"), member("u-chi", "Chi")];
    panel.override["team-member/list"] = (body) =>
      body.team_id === "T1" ? refusal(502, 50_001) : ok({ items: [{ status: "active", ...member("u-an", "An", "admin") }], total: 1 });
    const result = await people();
    expect(result).toMatchObject({ teams: [{ teamId: "T1", isAdmin: false, members: [], failed: true }, { teamId: "T2", isAdmin: true }] });
    if (result.state !== "connected") throw new Error(result.state);
    expect(result.teams[1]).not.toHaveProperty("failed");
  });

  it("reads every page of a large team, also when the caller is not in the first one", async () => {
    panel.teams = panel.teams.slice(0, 1);
    panel.members.T1 = [...Array.from({ length: 130 }, (_, i) => member(`u-${i}`, `P${i}`)), member("u-an", "An", "admin")];
    const result = await people();
    if (result.state !== "connected") throw new Error(result.state);
    expect(result.teams[0]).toMatchObject({ isAdmin: true });
    expect(result.teams[0]!.members).toHaveLength(131);
  });

  it("says that the list failed when the teams cannot be read", async () => {
    panel.override["team/list"] = () => refusal(502, 50_001);
    expect(await people()).toEqual({ state: "failed", self: { userId: "u-an", username: "An" } });
  });

  it("calls nothing when the person is signed out", async () => {
    await store.deleteCredential();
    expect(await people()).toEqual({ state: "signed_out" });
    expect(await list("u-an")).toEqual({ state: "signed_out" });
    expect(panel.calls).toEqual([]);
  });
});

describe("the synced skills of one person", () => {
  it("asks Core once for each active team of the caller, with the team and the person", async () => {
    panel.items["T1:u-an"] = [item()];
    const result = await connected("u-an");
    expect(panel.bodies("sync/list")).toEqual([
      { user_key: KEY, team_id: "T1", owner_user_id: "u-an" },
      { user_key: KEY, team_id: "T2", owner_user_id: "u-an" },
    ]);
    expect(result.machineId).toBe(installId);
    expect(result.teams).toEqual([
      { teamId: "T1", name: "Team Một", isAdmin: true, items: [item()] },
      { teamId: "T2", name: "Team Hai", isAdmin: false, items: [] },
    ]);
  });

  it("reads another person only in the teams where the caller is admin and the person is a member", async () => {
    panel.items["T1:u-binh"] = [item()];
    const result = await connected("u-binh");
    expect(panel.bodies("sync/list")).toEqual([{ user_key: KEY, team_id: "T1", owner_user_id: "u-binh" }]);
    expect(result.teams.map((team) => team.teamId)).toEqual(["T1"]);
  });

  it("refuses a person of a team where the caller is not admin, without a synced-skill call", async () => {
    expect(await list("u-chi")).toEqual({ state: "refused" });
    expect(panel.routes()).not.toContain("sync/list");
  });

  it.each([200, 403])("tells a refusal of Core apart from an outage, with HTTP %s", async (status) => {
    panel.override["sync/list"] = (body) =>
      body.team_id === "T1" ? refusal(status, 40_301, "SKILL_SYNC_READ_REFUSED") : refusal(502, 50_001);
    const result = await connected("u-an");
    expect(result.teams.map((team) => team.error)).toEqual(["refused", "unavailable"]);
  });

  it("leaves out only the shared copy of a marketplace plugin, and keeps every other copy", async () => {
    const plugin = (root_kind: string) => folder({ root_kind, relative_path: "p/skills/pdf/SKILL.md" });
    panel.items["T1:u-an"] = [
      item({ skill_id: "shared", folders: [plugin("claude_plugin"), plugin("claude_plugin")] }),
      item({ skill_id: "third-party", folders: [plugin("codex_third_party")] }),
      item({ skill_id: "removed", name: null, version: null, stopped: { by: "u-an", at_ms: 1 }, folders: [] }),
      item({ skill_id: "mixed", folders: [plugin("claude_plugin"), folder()] }),
    ];
    const result = await connected("u-an");
    expect(result.teams[0]!.items?.map((row) => row.skill_id)).toEqual(["third-party", "removed", "mixed"]);
  });

  it.each([
    ["no data", undefined],
    ["no items", {}],
  ])("reports a list, and a member list, with %s as unreadable", async (_case, data) => {
    const reply = () => ({ status: 200, json: { code: 0, message: "ok", request_id: "r", ...(data === undefined ? {} : { data }) } });
    panel.override["sync/list"] = reply;
    expect((await connected("u-an")).teams.map((team) => team.error)).toEqual(["unavailable", "unavailable"]);
    panel.override["team-member/list"] = reply;
    expect(await people()).toMatchObject({ teams: [{ teamId: "T1", isAdmin: false, failed: true }, { teamId: "T2", isAdmin: false, failed: true }] });
  });

  it("leaves out an item that it cannot read and keeps the others", async () => {
    panel.items["T1:u-an"] = [{ skill_id: 7 }, item(), item({ skill_id: "skl-2", folders: [folder({ reason: { code: "brand_new", path: null } })] })];
    const result = await connected("u-an");
    expect(result.teams[0]!.items?.map((row) => row.skill_id)).toEqual(["skl-1"]);
  });

  it("takes the machine name and the version time when Core sends them, and works without them", async () => {
    panel.items["T1:u-an"] = [item({ folders: [folder({ machine_name: "MBP-02", synced_at_ms: 1000 }), folder({ machine_id: "m2", machine_name: null, synced_at_ms: null }), folder({ machine_id: "m3" })] })];
    const result = await connected("u-an");
    expect(result.teams[0]!.items![0]!.folders.map((row) => [row.machine_name, row.synced_at_ms])).toEqual([["MBP-02", 1000], [null, null], [undefined, undefined]]);
  });

  it("returns the marks of this machine for this account only, and only for the own list", async () => {
    const scope = { origin: canonicalOrigin(ORIGIN), userId: "u-an" };
    const record = (over: Partial<SkillSyncFile["folders"][number]>): SkillSyncFile["folders"][number] => ({
      scope, machineId: installId, harness: "claude", rootKind: "claude_user", relativePath: "a/SKILL.md", teamId: "T1",
      toSync: false, refusedHash: null, reported: null, ...over,
    });
    await store.writeSkillSync({
      version: 1,
      sessions: {},
      folders: [
        record({ toSync: true }),
        record({ relativePath: "b/SKILL.md", stopped: true }),
        record({ relativePath: "c/SKILL.md", stopped: true, scope: { ...scope, userId: "u-binh" } }),
        record({ relativePath: "d/SKILL.md", toSync: true, machineId: "another-install" }),
        record({ relativePath: "e/SKILL.md", refusedHash: "x" }),
      ],
    });
    const own = await connected("u-an");
    expect(own.toSync).toEqual([{ teamId: "T1", harness: "claude", rootKind: "claude_user", relativePath: "a/SKILL.md" }]);
    expect(own.stopped).toEqual([{ teamId: "T1", harness: "claude", rootKind: "claude_user", relativePath: "b/SKILL.md" }]);
    const other = await connected("u-binh");
    expect([other.toSync, other.stopped]).toEqual([[], []]);
  });

  it("keeps the local marks when the teams cannot be read", async () => {
    panel.override["team/list"] = () => refusal(502, 50_001);
    await store.writeSkillSync({
      version: 1,
      sessions: {},
      folders: [{ scope: { origin: canonicalOrigin(ORIGIN), userId: "u-an" }, machineId: installId, harness: "claude", rootKind: "claude_user", relativePath: "b/SKILL.md", teamId: "T1", toSync: false, refusedHash: null, reported: null, stopped: true }],
    });
    const result = await connected("u-an");
    expect(result.failed).toBe(true);
    expect(result.stopped).toHaveLength(1);
  });
});

describe("the admin actions", () => {
  const act = async (name: "stop" | "allow", teamId = "T1") => SyncedAction.parse(await service()[name]({ teamId, skillId: "skl-1" }));

  it.each(["stop", "allow"] as const)("%s: calls Core with the team and the skill", async (name) => {
    expect(await act(name)).toEqual({ ok: true });
    expect(panel.bodies(`sync/${name}`)).toEqual([{ user_key: KEY, team_id: "T1", skill_id: "skl-1" }]);
  });

  it.each(["stop", "allow"] as const)("%s: refuses a team where the caller is not admin, without the Core action", async (name) => {
    expect(await act(name, "T2")).toEqual({ ok: false, reason: "not_admin" });
    expect(panel.routes()).not.toContain(`sync/${name}`);
  });

  it.each([
    ["SKILL_SYNC_ADMIN_REQUIRED", 40_301, "not_admin"],
    ["SKILL_SYNC_SHARED_COPY", 40_001, "shared_copy"],
    ["SKILL_SYNC_NOT_FOUND", 40_401, "not_found"],
    ["SKILL_SYNC_NOT_A_COPY", 40_001, "not_a_copy"],
    [undefined, 50_001, "failed"],
  ])("maps %s to a typed refusal, with HTTP 200 or not", async (errorCode, code, reason) => {
    for (const status of [200, 502]) {
      panel.override["sync/stop"] = () => refusal(status, code, errorCode);
      panel.override["sync/allow"] = () => refusal(status, code, errorCode);
      expect(await act("stop")).toEqual({ ok: false, reason });
      expect(await act("allow")).toEqual({ ok: false, reason });
    }
  });

  it.each([
    ["stop", "no data", undefined],
    ["stop", "data that is not an object", null],
    ["stop", "a list as data", []],
    ["allow", "no data", undefined],
    ["allow", "no folders", {}],
    ["allow", "folders that are not a number", { folders: "1" }],
  ] as const)("%s: does not take a success with %s as done", async (name, _case, data) => {
    panel.override[`sync/${name}`] = () => ({ status: 200, json: { code: 0, message: "ok", request_id: "r", ...(data === undefined ? {} : { data }) } });
    expect(await act(name)).toEqual({ ok: false, reason: "failed" });
    expect(logs).toContain(`sync/${name} failed (bad_response)`);
  });

  it("takes a skill id only as long as the server takes it", () => {
    expect(SyncedActionInput.safeParse({ teamId: "T1", skillId: "s".repeat(64) }).success).toBe(true);
    expect(SyncedActionInput.safeParse({ teamId: "T1", skillId: "s".repeat(65) }).success).toBe(false);
  });

  it("does not report not-admin when the member list cannot be read", async () => {
    panel.override["team-member/list"] = () => refusal(502, 50_001);
    expect(await act("stop")).toEqual({ ok: false, reason: "failed" });
    expect(panel.routes()).not.toContain("sync/stop");
  });
});

describe("nothing of the server text or the key leaves the server side", () => {
  it.each([
    ["a refusal", refusal(200, 40_301, "SKILL_SYNC_READ_REFUSED")],
    ["a 5xx", refusal(500, 50_001)],
  ])("with %s on every route", async (_name, reply) => {
    const results: unknown[] = [];
    results.push(await service().people());
    for (const route of ["team-member/list", "sync/list", "sync/stop", "sync/allow"]) panel.override[route] = () => reply;
    results.push(await service().people(), await service().list({ ownerUserId: "u-an" }, []), await service().stop({ teamId: "T1", skillId: "skl-1" }), await service().allow({ teamId: "T1", skillId: "skl-1" }));
    delete panel.override["team-member/list"];
    results.push(await service().list({ ownerUserId: "u-an" }, []), await service().stop({ teamId: "T1", skillId: "skl-1" }), await service().allow({ teamId: "T1", skillId: "skl-1" }));
    panel.override["team/list"] = () => reply;
    results.push(await service().people(), await service().list({ ownerUserId: "u-an" }, []));
    const text = `${JSON.stringify(results)}\n${logs.join("\n")}`;
    expect(text).not.toContain(MARKER);
    expect(text).not.toContain(KEY);
  });

  it("drops a copy whose text holds the key", async () => {
    panel.items["T1:u-an"] = [item({ name: `x-${KEY}` }), item({ skill_id: "skl-2" })];
    const result = await connected("u-an");
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(result.teams[0]!.items?.map((row) => row.skill_id)).toEqual(["skl-2"]);
  });
});

const SKILL_MD = (command: string) => `---\nname: deploy-notes\n---\n1. Run ${command}\n`;
const CONTENT = "release-line-only-in-the-files";

/** Two copies of one name with no shared content, both of the person who is signed in. */
function twoCopies() {
  panel.items["T1:u-an"] = [
    item({ skill_id: "skl-a", folders: [folder({ machine_id: "machine-mbp", folder_hashes: ["a1"] })] }),
    item({ skill_id: "skl-b", version: 1, folders: [folder({ machine_id: "machine-win", harness: "codex", root_kind: "codex_user", folder_hashes: ["b1"], synced_version: 1 })] }),
  ];
  panel.copies["skl-a"] = {
    1: { content: SKILL_MD("make old"), createdAt: 100 },
    2: { content: SKILL_MD(`build ${CONTENT}`), files: { "scripts/push.sh": `docker push ${CONTENT}\n`, "examples/run.sh": "./push.sh\n", "same.txt": "same\n" }, createdAt: 200 },
  };
  panel.copies["skl-b"] = {
    1: { content: SKILL_MD("make release"), files: { "scripts/push.sh": "podman push\n", "notes/windows.md": "Use PowerShell 7.\n", "same.txt": "same\n" }, createdAt: 900 },
  };
}

const compare = async (input: unknown, over: Parameters<typeof service>[0] = {}) =>
  SyncedCompare.parse(await service(over).compare(SyncedCompareInput.parse(input)));
const PAIR = { teamId: "T1", left: { skillId: "skl-a", version: 2 }, right: { skillId: "skl-b", version: 1 } };
const contentReads = () => panel.calls.filter((call) => ["get", "versions", "files/read"].includes(call.route));
const changed = (result: ReturnType<typeof SyncedCompare.parse>) => {
  if (result.state !== "ok") throw new Error(result.code);
  return result.changes.files.map((file) => [file.status, file.path]);
};

describe("the compare of two synced versions", () => {
  it("reads both heads of two copies: SKILL.md from the version content, every other file as base64", async () => {
    twoCopies();
    const result = await compare(PAIR);
    expect(changed(result)).toEqual([
      ["M", "SKILL.md"],
      ["D", "examples/run.sh"],
      ["A", "notes/windows.md"],
      ["M", "scripts/push.sh"],
    ]);
    if (result.state !== "ok") throw new Error(result.code);
    const lines = result.changes.files[0]!.hunks.flatMap((hunk) => hunk.lines);
    expect(lines).toContainEqual(expect.objectContaining({ kind: "del", text: `1. Run build ${CONTENT}` }));
    expect(lines).toContainEqual(expect.objectContaining({ kind: "add", text: "1. Run make release" }));
    // Copy files are not plugin files, so no file belongs to a skill folder of a plugin.
    expect(result.changes.files.map((file) => file.skill)).toEqual([null, null, null, null]);
    expect(panel.bodies("get")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ team_id: "T1", skill_id: "skl-a", version: 2 }),
        expect.objectContaining({ team_id: "T1", skill_id: "skl-b", version: 1 }),
      ]),
    );
    const files = panel.bodies("files/read");
    expect(files.map((body) => `${body.skill_id}:${body.version}:${body.path}:${body.encoding}`).sort()).toEqual([
      "skl-a:2:examples/run.sh:base64",
      "skl-a:2:same.txt:base64",
      "skl-a:2:scripts/push.sh:base64",
      "skl-b:1:notes/windows.md:base64",
      "skl-b:1:same.txt:base64",
      "skl-b:1:scripts/push.sh:base64",
    ]);
  });

  it("reads one copy at two versions", async () => {
    twoCopies();
    const result = await compare({ teamId: "T1", left: { skillId: "skl-a", version: 1 }, right: { skillId: "skl-a", version: 2 } });
    expect(changed(result)).toEqual([
      ["M", "SKILL.md"],
      ["A", "examples/run.sh"],
      ["A", "same.txt"],
      ["A", "scripts/push.sh"],
    ]);
  });

  it.each([
    ["a copy of another person", { teamId: "T1", left: { skillId: "skl-a", version: 2 }, right: { skillId: "skl-binh", version: 1 } }],
    ["a team where the caller has no copy", { ...PAIR, teamId: "T2" }],
  ])("refuses %s and reads nothing of any copy", async (_name, input) => {
    twoCopies();
    // Core would let the admin of T1 read a copy of another owner, so the plugin has to refuse by itself.
    panel.items["T1:u-binh"] = [item({ skill_id: "skl-binh" })];
    panel.copies["skl-binh"] = { 1: { content: SKILL_MD(CONTENT) } };
    expect(await compare(input)).toEqual({ state: "error", code: "not_owner" });
    expect(contentReads()).toEqual([]);
    expect(panel.bodies("sync/list").every((body) => body.owner_user_id === "u-an")).toBe(true);
  });

  it("says that git is missing", async () => {
    twoCopies();
    expect(await compare(PAIR, { git: null })).toEqual({ state: "error", code: "git_missing" });
  });

  it("says that the diff failed when git does not run", async () => {
    twoCopies();
    expect(await compare(PAIR, { git: process.execPath })).toEqual({ state: "error", code: "diff_failed" });
  });

  it.each([
    ["a closed copy", () => panel.closed.add("skl-b")],
    ["a removed version", () => delete panel.copies["skl-b"]![1]],
    ["an outage of a file read", () => (panel.override["files/read"] = () => refusal(500, 50_001))],
    ["a refusal with HTTP 200", () => (panel.override.get = () => refusal(200, 40_401))],
    ["a version with no content", () => (panel.override.get = () => ok({ manifest: [] }))],
    ["a list that cannot be read", () => (panel.override["sync/list"] = () => refusal(502, 50_001))],
  ])("gives the read failure for %s", async (_name, break_) => {
    twoCopies();
    break_();
    expect(await compare(PAIR)).toEqual({ state: "error", code: "read_failed" });
  });

  it("reads nothing when the person is signed out", async () => {
    await store.deleteCredential();
    expect(await compare(PAIR)).toEqual({ state: "error", code: "read_failed" });
    expect(panel.calls).toEqual([]);
  });

  it("logs no key, file content or server text, on success, refusal and outage", async () => {
    twoCopies();
    const results = [await compare(PAIR), await compare(PAIR, { git: null }), await compare(PAIR, { git: process.execPath })];
    for (const reply of [refusal(200, 40_401), refusal(500, 50_001)]) {
      for (const route of ["files/read", "get", "sync/list"]) {
        panel.override[route] = () => reply;
        results.push(await compare(PAIR));
      }
      panel.override = {};
    }
    results.push(await compare({ ...PAIR, teamId: "T2" }));
    const log = logs.join("\n");
    for (const text of [KEY, MARKER, CONTENT, "make release"]) expect(log).not.toContain(text);
    const refused = JSON.stringify(results.slice(1));
    for (const text of [KEY, MARKER, CONTENT, "make release"]) expect(refused).not.toContain(text);
  });

  it("gives no content that holds the login key", async () => {
    twoCopies();
    panel.copies["skl-b"]![1]!.content = SKILL_MD(`echo ${KEY}`);
    expect(await compare(PAIR)).toEqual({ state: "error", code: "read_failed" });
  });
});

describe("the fields that the plugin adds to the own list", () => {
  const items = async (over: Parameters<typeof service>[0] = {}, owner = "u-an") => {
    const result = SyncedList.parse(await service(over).list({ ownerUserId: owner }, []));
    if (result.state !== "connected") throw new Error(result.state);
    return result.teams[0]!.items!;
  };

  it("adds the time of version 1 to both copies of one name, with one versions read for each", async () => {
    twoCopies();
    // Version 1 is past the first page of the server.
    for (let version = 3; version <= 60; version += 1) panel.copies["skl-a"]![version] = { content: "x", createdAt: version };
    panel.items["T1:u-an"]!.push(item({ skill_id: "skl-other", name: "other-notes" }));
    expect((await items()).map((row) => row.first_at_ms)).toEqual([100, 900, undefined]);
    expect(panel.bodies("versions").map((body) => [body.team_id, body.skill_id])).toEqual([["T1", "skl-a"], ["T1", "skl-b"]]);
    expect(panel.routes()).not.toContain("get");
    expect(panel.routes()).not.toContain("files/read");
  });

  it("leaves the time out when the versions cannot be read, and keeps the list", async () => {
    twoCopies();
    panel.closed.add("skl-b");
    const rows = await items();
    expect(rows.map((row) => row.first_at_ms)).toEqual([100, undefined]);
    expect(rows).toHaveLength(2);
  });

  it("adds nothing and reads no versions when an admin removed one of the two copies", async () => {
    twoCopies();
    panel.items["T1:u-an"]![1] = item({ skill_id: "skl-b", stopped: { by: "u-admin", at_ms: 1 }, folders: [folder({ folder_hashes: ["b1"] })] });
    expect((await items()).map((row) => [row.first_at_ms, row.folders[0]!.skill_dir])).toEqual([[undefined, undefined], [undefined, undefined]]);
    expect(panel.routes()).not.toContain("versions");
  });

  it("reads no versions when one of the two copies is on no machine", async () => {
    twoCopies();
    panel.items["T1:u-an"]![1] = item({ skill_id: "skl-b", folders: [folder({ folder_hashes: ["b1"], present: false })] });
    await items();
    expect(panel.routes()).not.toContain("versions");
  });

  const folders = () => [
    folder({ machine_id: installId, harness: "codex", root_kind: "codex_user" }),
    folder({ machine_id: "machine-win", harness: "codex", root_kind: "codex_user" }),
    folder({ machine_id: installId }),
    folder({ machine_id: installId, harness: "codex", root_kind: "codex_project", relative_path: "ws-0123/deploy-notes/SKILL.md" }),
    folder({ machine_id: installId, root_kind: "claude_plugin", relative_path: "p/skills/deploy-notes/SKILL.md" }),
    folder({ machine_id: installId, harness: "codex", root_kind: "codex_third_party", relative_path: "p/skills/deploy-notes/SKILL.md" }),
  ];

  /** A second skill of the same name, so that the first one is half of a pair. */
  const namesake = () => item({ skill_id: "skl-2", folders: [folder({ folder_hashes: ["z9"] })] });

  it("gives the folder of a user skill: the real one of this machine, the default one of another machine", async () => {
    panel.items["T1:u-an"] = [item({ folders: folders() }), namesake()];
    expect((await items())[0]!.folders.map((row) => row.skill_dir)).toEqual([
      join("~", ".codex", "skills", "deploy-notes"),
      "~/.codex/skills/deploy-notes",
      join("~", ".claude", "skills", "deploy-notes"),
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("gives no folder for a skill that is not half of a pair", async () => {
    panel.items["T1:u-an"] = [item({ folders: folders() })];
    expect((await items())[0]!.folders.map((row) => row.skill_dir)).toEqual(Array(6).fill(undefined));
  });

  it("does not give the folder override of this machine to another machine", async () => {
    panel.items["T1:u-an"] = [item({ folders: folders().slice(0, 2) }), namesake()];
    const codexHome = join(dir, "elsewhere", "codex");
    expect((await items({ codexHome }))[0]!.folders.map((row) => row.skill_dir)).toEqual([
      join(codexHome, "skills", "deploy-notes"),
      "~/.codex/skills/deploy-notes",
    ]);
  });

  it("adds nothing to the list of another person", async () => {
    twoCopies();
    panel.items["T1:u-binh"] = panel.items["T1:u-an"]!;
    const rows = await items({}, "u-binh");
    expect(rows.map((row) => [row.first_at_ms, row.folders[0]!.skill_dir])).toEqual([[undefined, undefined], [undefined, undefined]]);
    expect(panel.routes()).not.toContain("versions");
  });
});
