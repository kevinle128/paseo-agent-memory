import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePaths } from "../server/harness-paths";
import { CatalogRequestRefused, InventoryApiError, type TeamCatalogRequestSummary } from "../server/inventory-api";
import { createStore, type CredentialFile, type ManagedFile, type PendingUpload } from "../server/store";
import { createTeamCatalogSync } from "../server/team-catalog";
import { createTeamRequests } from "../server/team-requests";

const SECRET = "pam-test-key-9f3a/SECRET";
const NOW = Date.parse("2026-06-01T00:00:00.000Z");
const ID = "tcreq-AbCdEf123456";
const OTHER_ID = "tcreq-ZzYyXx987654";

let root = "";
let personal = "";
let installedSkill = "";

const credential = (): CredentialFile => ({
  version: 1,
  origin: "https://panel.example",
  instanceId: "inst-1",
  installId: "install-1234",
  keyId: "key-1234",
  key: SECRET,
  expiresAt: "2026-12-01T00:00:00.000Z",
  account: { userId: "u1", username: "ada" },
  teams: [{ name: "game-studio" }],
  deviceName: "laptop",
  savedAt: "2026-01-01T00:00:00.000Z",
});

const request = (extra: Partial<TeamCatalogRequestSummary> = {}): TeamCatalogRequestSummary => ({
  request_id: ID,
  team_id: "team-a",
  name: "pack",
  description: "d",
  file_count: 2,
  total_bytes: 10,
  submitted_by: "u1",
  submitted_at_ms: 1,
  status: "approved",
  result_version: 4,
  ...extra,
});

async function writeSkill(dir: string, extra: Record<string, string> = {}) {
  await mkdir(join(dir, "scripts"), { recursive: true });
  await writeFile(join(dir, "SKILL.md"), "# cocos\n");
  await writeFile(join(dir, "scripts", "build.sh"), "#!/bin/sh\n");
  for (const [path, body] of Object.entries(extra)) await writeFile(join(dir, path), body);
}

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  root = await realpath(await mkdtemp(join(tmpdir(), "team-requests-")));
  personal = join(root, ".claude", "skills", "cocos");
  // The team copy keeps the skill in a folder whose name differs only in case.
  installedSkill = join(root, ".agent-memory", "plugins", "pack", "skills", "Cocos");
  await writeSkill(personal);
  await writeSkill(installedSkill);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await chmod(root, 0o755).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
});

async function fixture(options: {
  pending?: PendingUpload[];
  catalogVersion?: number | null;
  optedIn?: boolean;
  list?: TeamCatalogRequestSummary[] | Error;
}) {
  const store = createStore(join(root, "store"));
  await mkdir(join(root, "store"), { recursive: true });
  await store.writeCredential(credential());
  const file: ManagedFile = {
    version: 1,
    symlinks: [],
    agyPlugins: [],
    cursorPlugins: [],
    claudePlugins: [],
    codexPlugins: [],
    catalogItems:
      options.catalogVersion === null
        ? []
        : [{ kind: "plugin", name: "pack", teamId: "team-a", itemId: "item-pack", version: options.catalogVersion ?? 4, contentHash: "a".repeat(64) }],
    optedIn: options.optedIn === false ? [] : [{ teamId: "team-a", name: "pack", userId: "u1" }],
    pendingUploads: options.pending ?? [{ requestId: ID, userId: "u1", teamId: "team-a", name: "pack", personal: { skillName: "cocos", dir: personal } }],
  };
  await store.writeManaged(file);
  const paths = resolvePaths({ SHELL: "/bin/zsh" }, root);
  const readSettings = async () => ({ origin: "https://panel.example", instanceId: "inst-1" }) as Awaited<ReturnType<Parameters<typeof createTeamRequests>[0]["readSettings"]>>;
  const sync = createTeamCatalogSync({
    store,
    paths,
    readSettings,
    api: { listTeamCatalog: async () => [], getTeamCatalogItem: async () => { throw new Error("not used"); }, getTeamCatalogVersion: async () => { throw new Error("not used"); } },
    now: () => NOW,
  });
  const list = vi.fn(async () => {
    if (options.list instanceof Error) throw options.list;
    return { review: [], mine: options.list ?? [] };
  });
  const act = vi.fn(async () => undefined);
  const svc = createTeamRequests({
    store,
    readSettings,
    api: { listTeamCatalogRequests: list, actOnTeamCatalogRequest: act },
    paths,
    optIn: (item) => sync.changeOptIn(item, true),
    changeUploads: sync.changeUploads,
    now: () => NOW,
  });
  const pass = async () => svc.afterSync(await svc.beforeSync());
  const managed = async () => (await store.readManaged())!;
  return { svc, pass, managed, list, act, store };
}

const exists = (path: string) => stat(path).then(() => true, () => false);

describe("a skill added to a team plugin by a member", () => {
  it("keeps the folder while the request waits, and does not ask again for the same record", async () => {
    const { pass, managed } = await fixture({ list: [request({ status: "pending", result_version: null })] });
    await pass();
    expect(await exists(personal)).toBe(true);
    expect((await managed()).pendingUploads).toHaveLength(1);
  });

  it("deletes the folder only after the request is approved and the approved copy is installed, and then forgets the request", async () => {
    // Approved, but this machine still holds version 3.
    const behind = await fixture({ list: [request()], catalogVersion: 3 });
    await behind.pass();
    expect(await exists(personal)).toBe(true);
    expect((await behind.managed()).pendingUploads).toHaveLength(1);
    await rm(root, { recursive: true, force: true });

    root = await realpath(await mkdtemp(join(tmpdir(), "team-requests-")));
    personal = join(root, ".claude", "skills", "cocos");
    installedSkill = join(root, ".agent-memory", "plugins", "pack", "skills", "Cocos");
    await writeSkill(personal);
    await writeSkill(installedSkill);
    const done = await fixture({ list: [request()], catalogVersion: 4 });
    await done.pass();
    expect(await exists(personal)).toBe(false);
    expect((await done.managed()).pendingUploads).toEqual([]);
    // No backup of the deleted folder.
    expect(await exists(join(root, ".agent-memory", "backups"))).toBe(false);
  });

  it("keeps a folder that was changed since the upload, and forgets the request", async () => {
    await writeFile(join(personal, "SKILL.md"), "# cocos, edited\n");
    const { pass, managed } = await fixture({ list: [request()] });
    await pass();
    expect(await readFile(join(personal, "SKILL.md"), "utf8")).toBe("# cocos, edited\n");
    expect((await managed()).pendingUploads).toEqual([]);
  });

  it("does not keep a folder for the file a file manager adds to every folder", async () => {
    await writeFile(join(personal, ".DS_Store"), "junk");
    const { pass } = await fixture({ list: [request()] });
    await pass();
    expect(await exists(personal)).toBe(false);
  });

  it.each([
    ["only the user's folder", () => personal],
    ["only the team copy", () => installedSkill],
  ])("does not keep a folder for compiled Python files that %s holds", async (_name, side) => {
    const cache = join(side(), "scripts", "__pycache__");
    await mkdir(cache);
    await writeFile(join(cache, "helper.cpython-313.pyc"), "generated");
    await writeFile(join(cache, "notes.md"), "generated");
    await writeFile(join(side(), "loose.pyc"), "generated");
    const { pass } = await fixture({ list: [request()] });
    await pass();
    expect(await exists(personal)).toBe(false);
  });

  it("keeps a folder that has another difference beside compiled Python files", async () => {
    await writeFile(join(personal, "loose.pyc"), "generated");
    await writeFile(join(personal, "pycache.md"), "mine");
    const { pass } = await fixture({ list: [request()] });
    await pass();
    expect(await exists(join(personal, "pycache.md"))).toBe(true);
  });

  it("keeps a folder with a file that was never sent: a secret, or a file the team copy lacks", async () => {
    await writeFile(join(personal, ".env"), `TOKEN=${SECRET}`);
    const secret = await fixture({ list: [request()] });
    await secret.pass();
    expect(await exists(join(personal, ".env"))).toBe(true);
    await rm(join(personal, ".env"));
    await writeFile(join(personal, "extra.md"), "x");
    const extra = await fixture({ list: [request()] });
    await extra.pass();
    expect(await exists(join(personal, "extra.md"))).toBe(true);
  });

  it("keeps the folder when the user took the plugin off this machine meanwhile", async () => {
    const { pass, managed } = await fixture({ list: [request()], optedIn: false });
    await pass();
    expect(await exists(personal)).toBe(true);
    expect((await managed()).pendingUploads).toEqual([]);
  });

  it("keeps the folder when the approved copy does not hold the skill", async () => {
    await rm(installedSkill, { recursive: true, force: true });
    const { pass } = await fixture({ list: [request()] });
    await pass();
    expect(await exists(personal)).toBe(true);
  });

  it("never deletes through a link", async () => {
    await rm(personal, { recursive: true, force: true });
    const real = join(root, "real-skill");
    await writeSkill(real);
    await symlink(real, personal);
    const { pass } = await fixture({ list: [request()] });
    await pass();
    expect(await exists(join(real, "SKILL.md"))).toBe(true);
    expect(await exists(personal)).toBe(true);
  });

  it("forgets a request that was rejected, withdrawn, stale, expired or purged, and keeps the folder", async () => {
    for (const status of ["rejected", "withdrawn", "stale", "expired"] as const) {
      const { pass, managed } = await fixture({ list: [request({ status, result_version: null })] });
      await pass();
      expect((await managed()).pendingUploads, status).toEqual([]);
    }
    const purged = await fixture({ list: [] });
    await purged.pass();
    expect((await purged.managed()).pendingUploads).toEqual([]);
    expect(await exists(personal)).toBe(true);
  });

  it("changes nothing when the list cannot be read, and the pass goes on", async () => {
    for (const error of [new InventoryApiError("network"), new CatalogRequestRefused("server_outdated")]) {
      const { pass, managed } = await fixture({ list: error });
      await expect(pass()).resolves.toBeUndefined();
      expect((await managed()).pendingUploads).toHaveLength(1);
      expect(await exists(personal)).toBe(true);
    }
  });

  it("does not ask the server when this account has nothing waiting, and leaves another account's record alone", async () => {
    const other: PendingUpload = { requestId: OTHER_ID, userId: "u2", teamId: "team-a", name: "pack", personal: { skillName: "cocos", dir: personal } };
    const { pass, managed, list } = await fixture({ pending: [other], list: [request({ request_id: OTHER_ID })] });
    await pass();
    expect(list).not.toHaveBeenCalled();
    expect((await managed()).pendingUploads).toEqual([other]);
    expect(await exists(personal)).toBe(true);
  });

  it("does not let a failure stop the sync it runs beside", async () => {
    const { svc, store } = await fixture({ list: [request()] });
    vi.spyOn(store, "readManaged").mockRejectedValue(new Error("disk"));
    await expect(svc.beforeSync()).resolves.toBeNull();
    await expect(svc.afterSync({ userId: "u1", approved: new Map([[ID, request()]]) })).resolves.toBeUndefined();
  });
});

describe("a plugin sent by a member, new or an update", () => {
  const held: PendingUpload = { requestId: ID, userId: "u1", teamId: "team-a", name: "pack", optIn: true };

  it("is installed here only once the request is approved", async () => {
    const waiting = await fixture({ pending: [held], optedIn: false, list: [request({ status: "pending", result_version: null })] });
    await waiting.pass();
    expect((await waiting.managed()).optedIn).toEqual([]);
    expect((await waiting.managed()).pendingUploads).toEqual([held]);

    const approved = await fixture({ pending: [held], optedIn: false, list: [request()] });
    await approved.pass();
    expect((await approved.managed()).optedIn).toEqual([{ teamId: "team-a", name: "pack", userId: "u1" }]);
    expect((await approved.managed()).pendingUploads).toEqual([]);
    // Nothing to delete: a plain upload never moves the folder it was made from.
    expect(await exists(personal)).toBe(true);
  });

  it("is not installed, and leaves no opt-in, when the request was rejected, withdrawn, stale, expired or purged", async () => {
    for (const status of ["rejected", "withdrawn", "stale", "expired"] as const) {
      const { pass, managed } = await fixture({ pending: [held], optedIn: false, list: [request({ status, result_version: null })] });
      await pass();
      expect((await managed()).optedIn, status).toEqual([]);
      expect((await managed()).pendingUploads, status).toEqual([]);
    }
    const purged = await fixture({ pending: [held], optedIn: false, list: [] });
    await purged.pass();
    expect((await purged.managed()).optedIn).toEqual([]);
    expect((await purged.managed()).pendingUploads).toEqual([]);
  });
});

describe("act", () => {
  const ok = async () => {
    const f = await fixture({});
    return f;
  };

  it("sends approve, reject with its reason, and withdraw to Core", async () => {
    const { svc, act } = await ok();
    expect(await svc.act({ action: "approve", requestId: ID })).toEqual({ state: "ok" });
    expect(await svc.act({ action: "reject", requestId: ID, reason: "too big" })).toEqual({ state: "ok" });
    expect(await svc.act({ action: "withdraw", requestId: ID })).toEqual({ state: "ok" });
    expect(act.mock.calls.map((call) => (call as unknown as [string, string, string, unknown])[3])).toEqual([
      { action: "approve", requestId: ID },
      { action: "reject", requestId: ID, reason: "too big" },
      { action: "withdraw", requestId: ID },
    ]);
  });

  it("bounds the reason and the id before anything is sent", async () => {
    const { svc, act } = await ok();
    expect(await svc.act({ action: "reject", requestId: ID, reason: "x".repeat(1000) })).toEqual({ state: "ok" });
    expect(await svc.act({ action: "reject", requestId: ID, reason: "x".repeat(1001) })).toEqual({ state: "error", code: "bad_response" });
    expect(await svc.act({ action: "approve", requestId: "../other" })).toEqual({ state: "error", code: "bad_response" });
    expect(await svc.act({ action: "delete", requestId: ID })).toEqual({ state: "error", code: "bad_response" });
    expect(act).toHaveBeenCalledTimes(1);
  });

  it("names why Core refused", async () => {
    const { svc, act } = await ok();
    const cases: [Error, string][] = [
      [new CatalogRequestRefused("request_stale"), "request_stale"],
      [new CatalogRequestRefused("request_not_pending"), "request_not_pending"],
      [new CatalogRequestRefused("request_forbidden"), "request_forbidden"],
      [new CatalogRequestRefused("member_required"), "member_required"],
      [new CatalogRequestRefused("server_outdated"), "server_outdated"],
      [new CatalogRequestRefused("rejected"), "rejected"],
      [new InventoryApiError("network"), "network"],
      [new Error("boom"), "bad_response"],
    ];
    for (const [error, code] of cases) {
      act.mockRejectedValueOnce(error);
      expect(await svc.act({ action: "approve", requestId: ID })).toEqual({ state: "error", code });
    }
  });

  it("is signed out without a session", async () => {
    const f = await fixture({});
    await f.store.deleteCredential();
    expect(await f.svc.act({ action: "approve", requestId: ID })).toEqual({ state: "error", code: "signed_out" });
    expect(f.act).not.toHaveBeenCalled();
  });
});
