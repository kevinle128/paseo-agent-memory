/** The server side of the screens of the used-skill sync: who can be chosen, what is read, and the admin actions. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInventoryApi } from "../server/inventory-api";
import { createSkillSynced } from "../server/skill-synced";
import { createStore, type CredentialFile, type SkillSyncFile } from "../server/store";
import { canonicalOrigin } from "../shared/base-url";
import { SyncedList, SyncedPeople, SyncedAction, SyncedActionInput } from "../shared/skill-synced";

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
};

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
        return { status: 404, json: { code: 404, message: "not found" } };
      };
      const reply = answer();
      return new Response(JSON.stringify(reply.json), { status: reply.status, headers: { "content-type": "application/json" } });
    }) as typeof fetch,
  };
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

function service() {
  const api = createInventoryApi({ signal: new AbortController().signal, fetch: panel.fetch });
  return createSkillSynced({ store, api, readSettings: async () => ({ origin: ORIGIN, deviceName: "laptop", instanceId: "inst-1" }) });
}

const people = async () => SyncedPeople.parse(await service().people());
const list = async (ownerUserId: string) => SyncedList.parse(await service().list({ ownerUserId }));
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
    results.push(await service().people(), await service().list({ ownerUserId: "u-an" }), await service().stop({ teamId: "T1", skillId: "skl-1" }), await service().allow({ teamId: "T1", skillId: "skl-1" }));
    delete panel.override["team-member/list"];
    results.push(await service().list({ ownerUserId: "u-an" }), await service().stop({ teamId: "T1", skillId: "skl-1" }), await service().allow({ teamId: "T1", skillId: "skl-1" }));
    panel.override["team/list"] = () => reply;
    results.push(await service().people(), await service().list({ ownerUserId: "u-an" }));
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
