import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inboxMessages } from "../client/skill-hub-view";
import { resolvePaths } from "../server/harness-paths";
import {
  CatalogRequestRefused,
  createInventoryApi,
  InventoryApiError,
  type CatalogChangesInput,
  type CatalogRequestInput,
  type TeamCatalogFile,
  type TeamCatalogItemSummary,
  type TeamCatalogVersion,
} from "../server/inventory-api";
import { createStore, type CredentialFile, type ManagedFile } from "../server/store";
import { createTeamCatalogSync, hashDiskTree, hashTeamCatalogFiles, type PreparedCatalogFile } from "../server/team-catalog";
import { createTeamChanges, type TeamChangesDeps } from "../server/team-changes";
import { createWorkQueue } from "../server/work-queue";
import { GIT } from "./support/git-binary";

// One step of a replace can fail or change the folder, so each order of events is fixed. Empty: the real calls.
type Fs = typeof import("node:fs/promises");
const fsHooks = vi.hoisted(() => ({}) as { cp?: (real: Fs, ...args: Parameters<Fs["cp"]>) => Promise<void>; rename?: (real: Fs, from: string, to: string) => Promise<void>; rm?: (real: Fs, path: string, options?: object) => Promise<void> });
vi.mock("node:fs/promises", async (original) => {
  const real = await original<Fs>();
  return {
    ...real,
    cp: (...args: Parameters<Fs["cp"]>) => (fsHooks.cp ? fsHooks.cp(real, ...args) : real.cp(...args)),
    rename: (from: string, to: string) => (fsHooks.rename ? fsHooks.rename(real, from, to) : real.rename(from, to)),
    rm: (path: string, options?: object) => (fsHooks.rm ? fsHooks.rm(real, path, options) : real.rm(path, options)),
  };
});

const NOW = Date.parse("2026-06-01T00:00:00.000Z");

let root = "";
let calls: string[] = [];

const file = (path: string, text: string, executable = false): PreparedCatalogFile => ({ path, bytes: Buffer.from(text), executable });
const V1 = [file("plugin.json", "{}"), file("skills/a/SKILL.md", "one\ntwo\n")];
const V2 = [file("plugin.json", "{}"), file("skills/a/SKILL.md", "one\ntwo\nthree\n")];

const wire = (files: readonly PreparedCatalogFile[]): TeamCatalogFile[] =>
  files.map((item) => ({ path: item.path, content: item.bytes.toString("base64"), encoding: "base64", size_bytes: item.bytes.length, is_executable: item.executable }));

const summary = (files: readonly PreparedCatalogFile[], version: number): TeamCatalogItemSummary => ({
  item_id: "item-pack",
  team_id: "team-a",
  kind: "plugin",
  name: "pack",
  description: "d",
  version,
  content_hash: hashTeamCatalogFiles(files),
  file_count: files.length,
  total_bytes: files.reduce((sum, item) => sum + item.bytes.length, 0),
  updated_by: "ann",
  created_at_ms: 1,
  updated_at_ms: 1,
});

const credential = (): CredentialFile => ({
  version: 1,
  origin: "https://panel.example",
  instanceId: "inst-1",
  installId: "install-1234",
  keyId: "key-1234",
  key: "pam-test-key-9f3a/SECRET",
  expiresAt: "2026-12-01T00:00:00.000Z",
  account: { userId: "u1", username: "ada" },
  teams: [{ name: "game-studio" }],
  deviceName: "laptop",
  savedAt: "2026-01-01T00:00:00.000Z",
});

async function writeTree(dir: string, files: readonly PreparedCatalogFile[]) {
  for (const item of files) {
    await mkdir(join(dir, item.path, ".."), { recursive: true });
    await writeFile(join(dir, item.path), item.bytes);
  }
}

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  root = await realpath(await mkdtemp(join(tmpdir(), "team-changes-")));
  calls = [];
});
afterEach(async () => {
  delete fsHooks.cp;
  delete fsHooks.rename;
  delete fsHooks.rm;
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

interface Options {
  catalog?: { files: PreparedCatalogFile[]; version: number } | null;
  versions?: Record<number, PreparedCatalogFile[]>;
  history?: TeamCatalogVersion[];
  submit?: (input: CatalogRequestInput) => Promise<{ requestId: string; fileCount: number }>;
  /** Left out: the server has no changes action, so a send carries the full package. */
  submitChanges?: (input: CatalogChangesInput) => Promise<{ requestId: string; fileCount: number }>;
  /** A real client over a fake `fetch`, in place of the fake calls below. */
  client?: TeamChangesDeps["api"];
  signedIn?: boolean;
  /** The files the copy on disk and its install record start as; V1 when left out. */
  installed?: PreparedCatalogFile[];
  now?: () => number;
}

async function fixture(options: Options = {}) {
  const store = createStore(join(root, "store"));
  await mkdir(join(root, "store"), { recursive: true });
  if (options.signedIn !== false) await store.writeCredential(credential());
  const paths = resolvePaths({ SHELL: "/bin/zsh" }, root);
  const dest = join(root, ".agent-memory", "plugins", "pack");
  const installed = options.installed ?? V1;
  await writeTree(dest, installed);
  const managed: ManagedFile = {
    version: 1,
    symlinks: [],
    agyPlugins: [],
    cursorPlugins: [],
    claudePlugins: [],
    codexPlugins: [],
    catalogItems: [
      { kind: "plugin", name: "pack", teamId: "team-a", itemId: "item-pack", version: 1, contentHash: hashTeamCatalogFiles(installed), diskHash: hashDiskTree(installed), executables: [] },
    ],
    optedIn: [{ teamId: "team-a", name: "pack", userId: "u1" }],
  };
  await store.writeManaged(managed);
  const catalog = options.catalog === undefined ? { files: V1, version: 1 } : options.catalog;
  const versions = options.versions ?? { 1: installed };
  let seq = 0;
  const submit =
    options.submit ??
    (async (input: CatalogRequestInput) => {
      calls.push(`submit:${input.baseVersion}:${input.note ?? ""}:${input.files.length}`);
      return { requestId: `tcreq-${String(++seq).padStart(12, "0")}`, fileCount: input.files.length };
    });
  const api = {
    listTeamCatalog: vi.fn(async () => (catalog ? [summary(catalog.files, catalog.version)] : [])),
    getTeamCatalogItem: vi.fn(async () => ({ item: summary(catalog!.files, catalog!.version), files: wire(catalog!.files) })),
    getTeamCatalogVersion: vi.fn(async (_o: string, _i: string, _k: string, input: { version: number }) => {
      calls.push(`version:${input.version}`);
      const files = versions[input.version];
      if (!files) throw new InventoryApiError("bad_response", "not_found");
      return { version: {} as never, files: wire(files) };
    }),
    listTeamCatalogVersions: vi.fn(async () => options.history ?? []),
    getTeamCatalogRequest: vi.fn(async (): Promise<{ request: never; files: TeamCatalogFile[] }> => ({ request: {} as never, files: [] })),
    submitTeamCatalogRequest: vi.fn((_origin: string, _instance: string, _key: string, input: CatalogRequestInput) => submit(input)),
  };
  const submitChanges =
    options.submitChanges ??
    (async () => {
      throw new CatalogRequestRefused("server_outdated");
    });
  Object.assign(api, {
    submitTeamCatalogChanges: vi.fn((_origin: string, _instance: string, _key: string, input: CatalogChangesInput) => submitChanges(input)),
  });
  const reconcile = vi.fn(async () => {
    calls.push("reconcile");
  });
  const enqueue = createWorkQueue();
  const svc = createTeamChanges({
    store,
    readSettings: async () => ({ origin: "https://panel.example", instanceId: "inst-1" }) as never,
    api: options.client ?? (api as typeof api & Pick<TeamChangesDeps["api"], "submitTeamCatalogChanges">),
    paths,
    dataDir: join(root, "data"),
    findGit: async () => GIT,
    enqueue,
    reconcile,
    now: options.now ?? (() => NOW),
  });
  return {
    svc,
    api: api as typeof api & { submitTeamCatalogChanges: ReturnType<typeof vi.fn<TeamChangesDeps["api"]["submitTeamCatalogChanges"]>> },
    reconcile,
    dest,
    store,
  };
}

describe("team changes: look", () => {
  it("compares the copy with the version it started from, and reads that version once", async () => {
    const { svc, dest, api } = await fixture();
    await writeFile(join(dest, "skills", "a", "SKILL.md"), "one\nTWO\n");
    await writeFile(join(dest, "skills", "b.md"), "new\n");
    const first = await svc.changes({ source: "local", teamId: "team-a", name: "pack" });
    if (first.state !== "ok") throw new Error(first.code);
    expect(first.changes.baseVersion).toBe(1);
    expect(first.changes.files.map((item) => [item.path, item.status])).toEqual([
      ["skills/a/SKILL.md", "M"],
      ["skills/b.md", "A"],
    ]);
    expect(first.treeHash).toMatch(/^[0-9a-f]{64}$/);
    await svc.changes({ source: "local", teamId: "team-a", name: "pack" });
    expect(api.getTeamCatalogVersion).toHaveBeenCalledTimes(1);
  });

  it("does not give a package fetched for one account to another account", async () => {
    const { svc, api, store } = await fixture();
    await svc.changes({ source: "local", teamId: "team-a", name: "pack" });
    await store.writeCredential({ ...credential(), key: "pam-other-key-0000/OTHER" });
    await svc.changes({ source: "local", teamId: "team-a", name: "pack" });
    expect(api.getTeamCatalogVersion).toHaveBeenCalledTimes(2);
  });

  it("falls back to the live copy when the history starts later, and to nothing when that is another version", async () => {
    const live = await fixture({ versions: {} });
    await writeFile(join(live.dest, "skills", "a", "SKILL.md"), "edited\n");
    const result = await live.svc.changes({ source: "local", teamId: "team-a", name: "pack" });
    expect(result).toMatchObject({ state: "ok", changes: { baseVersion: 1, files: [{ path: "skills/a/SKILL.md", status: "M" }] } });

    const moved = await fixture({ versions: {}, catalog: { files: V2, version: 2 } });
    const empty = await moved.svc.changes({ source: "local", teamId: "team-a", name: "pack" });
    expect(empty).toMatchObject({ state: "ok", changes: { baseVersion: null } });
    if (empty.state === "ok") expect(empty.changes.files.every((item) => item.status === "A")).toBe(true);
  });

  it("answers an error code for a signed-out account and for a plugin that is not installed", async () => {
    expect(await (await fixture({ signedIn: false })).svc.changes({ source: "local", teamId: "team-a", name: "pack" })).toEqual({ state: "error", code: "signed_out" });
    expect(await (await fixture()).svc.changes({ source: "local", teamId: "team-a", name: "other" })).toEqual({ state: "error", code: "not_installed" });
  });

  it("shows the staged files of a pending request against its base version, and an error for one that is closed", async () => {
    const { svc, api } = await fixture({ versions: { 1: V1 } });
    api.getTeamCatalogRequest.mockResolvedValueOnce({ request: { team_id: "team-a", name: "pack", base_version: 1, status: "pending" } as never, files: wire(V2) });
    const open = await svc.changes({ source: "request", requestId: "tcreq-000000000001" });
    expect(open).toMatchObject({ state: "ok", changes: { baseVersion: 1, files: [{ path: "skills/a/SKILL.md", status: "M", added: 1, removed: 0 }] } });
    api.getTeamCatalogRequest.mockResolvedValueOnce({ request: { team_id: "team-a", name: "pack", base_version: 1, status: "approved" } as never, files: [] });
    expect(await svc.changes({ source: "request", requestId: "tcreq-000000000001" })).toEqual({ state: "error", code: "request_not_pending" });
  });
});

const V3 = [file("plugin.json", "{}"), file("skills/a/SKILL.md", "one\nTWO\nthree\n"), file("skills/b/SKILL.md", "b\n")];

describe("team changes: version", () => {
  it("compares version 3 with version 2, each package read once", async () => {
    const { svc, api } = await fixture({ versions: { 1: V1, 2: V2, 3: V3 } });
    const result = await svc.changes({ source: "version", teamId: "team-a", name: "pack", version: 3 });
    if (result.state !== "ok") throw new Error(result.code);
    expect(result.changes.baseVersion).toBe(2);
    expect(result.changes.files.map((item) => [item.path, item.status])).toEqual([
      ["skills/a/SKILL.md", "M"],
      ["skills/b/SKILL.md", "A"],
    ]);
    await svc.changes({ source: "version", teamId: "team-a", name: "pack", version: 3 });
    expect(api.getTeamCatalogVersion).toHaveBeenCalledTimes(2);
    expect(calls).toEqual(["version:3", "version:2"]);
  });

  it("shows version 1 against an empty old side, and the oldest kept version the same way", async () => {
    const first = await (await fixture({ versions: { 1: V1 } })).svc.changes({ source: "version", teamId: "team-a", name: "pack", version: 1 });
    expect(first).toMatchObject({ state: "ok", changes: { baseVersion: null } });
    if (first.state === "ok") expect(first.changes.files.every((item) => item.status === "A")).toBe(true);
    const oldest = await (await fixture({ versions: { 2: V2, 3: V3 }, catalog: { files: V3, version: 3 } })).svc.changes({ source: "version", teamId: "team-a", name: "pack", version: 2 });
    expect(oldest).toMatchObject({ state: "ok", changes: { baseVersion: null } });
  });

  it("answers an error for a version that is not kept, and for a signed-out account", async () => {
    expect(await (await fixture({ signedIn: false })).svc.changes({ source: "version", teamId: "team-a", name: "pack", version: 1 })).toEqual({ state: "error", code: "signed_out" });
    expect(await (await fixture({ versions: { 1: V1 } })).svc.changes({ source: "version", teamId: "team-a", name: "pack", version: 7 })).toEqual({ state: "error", code: "bad_response" });
  });
});

const row = (version: number, patch: Partial<TeamCatalogVersion> = {}): TeamCatalogVersion => ({
  version,
  content_hash: "a".repeat(64),
  file_count: 5,
  total_bytes: 10,
  description: "d",
  note: `note ${version}`,
  updated_by: "ann",
  approved_by: "bob",
  request_id: null,
  changes: [{ path: "skills/a/SKILL.md", change: "modified" }],
  created_at_ms: version * 1000,
  ...patch,
});

describe("team changes: history", () => {
  const input = { teamId: "team-a", name: "pack" };

  it("lists the versions newest first with the files, skills, first upload and baseline marked", async () => {
    const { svc } = await fixture({
      history: [
        row(1, { changes: [{ path: "plugin.json", change: "added" }, { path: "skills/a/SKILL.md", change: "added" }] }),
        row(3, { changes: [{ path: "skills/b/x.md", change: "added" }, { path: "skills/a/SKILL.md", change: "deleted" }, { path: "README.md", change: "modified" }] }),
        row(2, { changes: null, approved_by: null, file_count: 9 }),
      ],
    });
    const result = await svc.history(input);
    if (result.state !== "ok") throw new Error(result.code);
    expect(result.versions.map((item) => item.version)).toEqual([3, 2, 1]);
    expect(result.versions[0]).toMatchObject({ fileCount: 3, skills: ["a", "b"], baseline: false, first: false, approvedBy: "bob", note: "note 3", atMs: 3000, updatedBy: "ann" });
    expect(result.versions[1]).toMatchObject({ fileCount: 9, skills: [], baseline: true, first: false, approvedBy: "" });
    expect(result.versions[2]).toMatchObject({ fileCount: 2, skills: ["a"], baseline: false, first: true });
  });

  it("drops skill names that hold the key or are not valid skill names", async () => {
    const { svc, store } = await fixture({
      history: [
        row(2, {
          changes: [
            { path: "skills/keykey1234/x.md", change: "added" },
            { path: "skills/bad name!/x.md", change: "added" },
            { path: "skills/good/x.md", change: "added" },
          ],
        }),
      ],
    });
    await store.writeCredential({ ...credential(), key: "keykey1234" });
    const result = await svc.history(input);
    if (result.state !== "ok") throw new Error(result.code);
    expect(result.versions[0]!.skills).toEqual(["good"]);
  });

  it("drops text that holds the key and strips control characters", async () => {
    const { svc } = await fixture({ history: [row(2, { note: "use pam-test-key-9f3a/SECRET here", updated_by: "a\u0007nn" })] });
    const result = await svc.history(input);
    if (result.state !== "ok") throw new Error(result.code);
    expect(result.versions[0]).toMatchObject({ note: "", updatedBy: "ann" });
  });

  it("answers an error code when the server refuses, and for a signed-out account", async () => {
    expect(await (await fixture({ signedIn: false })).svc.history(input)).toEqual({ state: "error", code: "signed_out" });
    const { svc, api } = await fixture();
    api.listTeamCatalogVersions.mockRejectedValueOnce(new InventoryApiError("server_unavailable"));
    expect(await svc.history(input)).toEqual({ state: "error", code: "server_unavailable" });
    expect(await svc.history({ teamId: "" })).toEqual({ state: "error", code: "bad_response" });
  });
});

describe("team changes: send", () => {
  const input = { teamId: "team-a", name: "pack", note: " why " };
  const CACHED = "skills/a/__pycache__/helper.cpython-313.pyc";

  it("leaves compiled Python files out of the difference and of the request", async () => {
    const { svc, dest, api } = await fixture();
    await writeTree(dest, [file(CACHED, "generated"), file("skills/a/SKILL.md", "mine\n")]);
    const looked = await svc.changes({ source: "local", teamId: "team-a", name: "pack" });
    if (looked.state !== "ok") throw new Error(looked.code);
    expect(looked.changes.files.map((item) => item.path)).toEqual(["skills/a/SKILL.md"]);
    expect((await svc.send(input)).state).toBe("ok");
    expect(api.submitTeamCatalogRequest.mock.calls[0]![3].files.map((item) => item.path).sort()).toEqual(["plugin.json", "skills/a/SKILL.md"]);
  });

  it("deletes the compiled Python files that the base version holds", async () => {
    const bodies: CatalogChangesInput[] = [];
    const { svc, dest } = await fixture({
      installed: [...V1, file(CACHED, "packed")],
      catalog: { files: [...V1, file(CACHED, "packed")], version: 1 },
      submitChanges: async (body) => (bodies.push(body), { requestId: "tcreq-000000000001", fileCount: 2 }),
    });
    await writeFile(join(dest, "skills", "a", "SKILL.md"), "mine\n");
    expect((await svc.send(input)).state).toBe("ok");
    expect(bodies[0]!.deleted).toEqual([CACHED]);
    expect(bodies[0]!.files.map((item) => item.path)).toEqual(["skills/a/SKILL.md"]);
  });

  it("solves a copy of a version with compiled Python files by one discard to a version without them", async () => {
    const { svc, dest, store } = await fixture({ installed: [...V1, file(CACHED, "packed")], catalog: { files: V2, version: 2 } });
    await writeFile(join(dest, CACHED), "generated");
    const looked = await svc.changes({ source: "local", teamId: "team-a", name: "pack" });
    if (looked.state !== "ok") throw new Error(looked.code);
    // The copy counts as changed, so the card must have a name to show.
    expect(looked.changes.files.map((item) => [item.path, item.status])).toEqual([[CACHED, "D"]]);
    expect(await svc.discard({ teamId: "team-a", name: "pack", treeHash: looked.treeHash })).toEqual({ state: "ok" });
    await expect(readFile(join(dest, CACHED))).rejects.toThrow();
    expect((await store.readManaged())!.catalogItems[0]).toMatchObject({ version: 2, contentHash: hashTeamCatalogFiles(V2) });
    // The copy saved before the replace is the whole folder.
    const saved = await readdir(join(root, "data", "skill-backups"), { recursive: true });
    expect(saved.some((path) => path.endsWith("helper.cpython-313.pyc"))).toBe(true);
  });

  it("refuses a copy with no changes, and a file a request cannot carry", async () => {
    const { svc, dest } = await fixture();
    expect(await svc.send(input)).toEqual({ state: "error", code: "no_changes" });
    await writeFile(join(dest, [".", "env"].join("")), "KEY=1");
    expect(await svc.send(input)).toEqual({ state: "error", code: "unsendable_files", paths: [[".", "env"].join("")] });
  });

  it("refuses when the catalog is ahead of the copy, and says which version", async () => {
    const { svc, dest } = await fixture({ catalog: { files: V2, version: 2 } });
    await writeFile(join(dest, "skills", "a", "SKILL.md"), "mine\n");
    expect(await svc.send(input)).toEqual({ state: "error", code: "server_moved", serverVersion: 2 });
    expect(calls).toEqual([]);
  });

  it("answers server_moved when Core calls the request stale", async () => {
    const { svc, dest } = await fixture({
      submit: async () => {
        throw new CatalogRequestRefused("request_stale");
      },
    });
    await writeFile(join(dest, "skills", "a", "SKILL.md"), "mine\n");
    expect(await svc.send(input)).toEqual({ state: "error", code: "server_moved" });
  });

  it("sends the files with the record's version as base and the trimmed note, and a second send gets a new id", async () => {
    const { svc, dest, api } = await fixture();
    await writeFile(join(dest, "skills", "a", "SKILL.md"), "mine\n");
    const first = await svc.send(input);
    expect(first).toMatchObject({ state: "ok", baseVersion: 1, fileCount: 2 });
    const sent = api.submitTeamCatalogRequest.mock.calls[0]![3];
    expect(sent).toMatchObject({ teamId: "team-a", name: "pack", baseVersion: 1, note: "why" });
    expect(sent.description).toBeUndefined();
    expect(Buffer.from(sent.files.find((item) => item.path === "skills/a/SKILL.md")!.content, "base64").toString()).toBe("mine\n");
    const second = await svc.send(input);
    expect(second.state === "ok" && first.state === "ok" && second.requestId !== first.requestId).toBe(true);
  });

  it("maps a refusal of Core the way the request calls do", async () => {
    const { svc, dest } = await fixture({
      submit: async () => {
        throw new CatalogRequestRefused("member_required");
      },
    });
    await writeFile(join(dest, "skills", "a", "SKILL.md"), "mine\n");
    expect(await svc.send(input)).toEqual({ state: "error", code: "member_required" });
  });
});

/** 20 files: the manifest and 19 skills. */
const BASE20 = [file("plugin.json", "{}"), ...Array.from({ length: 19 }, (_, i) => file(`skills/s${String(i).padStart(2, "0")}/SKILL.md`, `skill ${i}\n`))];
const PACK = { teamId: "team-a", name: "pack", note: " why " };

const unwire = (files: CatalogRequestInput["files"]): PreparedCatalogFile[] =>
  files.map((item) => ({ path: item.path, bytes: Buffer.from(item.content, "base64"), executable: item.is_executable }));

/** What the server builds: the base without the deleted and the replaced paths, plus the sent files. */
function applyChanges(base: readonly PreparedCatalogFile[], input: Pick<CatalogChangesInput, "files" | "deleted">): PreparedCatalogFile[] {
  const dropped = new Set([...input.deleted, ...input.files.map((item) => item.path)]);
  return [...base.filter((item) => !dropped.has(item.path)), ...unwire(input.files)];
}

const sentAll = async () => ({ requestId: "tcreq-000000000001", fileCount: 20 });

/** The Panel routes of a send, over a fake `fetch`. The server keeps no version history, like the oldest one that takes requests. */
function panel(base: PreparedCatalogFile[], changesAnswer: () => Response | Promise<Response>, fullAnswer?: (init: RequestInit) => Promise<Response>) {
  const fullBodies: { files: CatalogRequestInput["files"] }[] = [];
  const changeBodies: Record<string, unknown>[] = [];
  const routes: string[] = [];
  const ok = (data: unknown) => new Response(JSON.stringify({ code: 0, data }));
  const impl = (async (url: string, init: RequestInit) => {
    const route = url.slice(url.indexOf("/skill/") + "/skill/".length);
    routes.push(route);
    if (route === "team-catalog/list") return ok({ items: [summary(base, 1)] });
    if (route === "team-catalog/get") return ok({ item: summary(base, 1), files: wire(base) });
    if (route === "team-catalog/history/get") return new Response(JSON.stringify({ code: 404, message: "UNKNOWN_SKILL_ACTION", data: null }), { status: 404 });
    if (route === "team-catalog/request/submit-changes") {
      changeBodies.push(JSON.parse(init.body as string));
      // Like `fetch`, the call rejects when its signal aborts, so a route timer ends an answer that never comes.
      return Promise.race([
        changesAnswer(),
        new Promise<never>((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted")))),
      ]);
    }
    const body = JSON.parse(init.body as string);
    fullBodies.push(body);
    if (fullAnswer) return fullAnswer(init);
    return ok({ request: { request_id: "tcreq-000000000002", file_count: body.files.length } });
  }) as unknown as typeof fetch;
  const client = (timeoutMs?: number) => createInventoryApi({ fetch: impl, signal: new AbortController().signal, ...(timeoutMs ? { timeoutMs } : {}) });
  return { client, fullBodies, changeBodies, routes };
}

const answer = (body: unknown, status: number) => () => new Response(JSON.stringify(body), { status });
const oldServer = answer({ code: 404, message: "UNKNOWN_SKILL_ACTION", data: null }, 404);
const never = () => new Promise<Response>(() => {});

async function changedCopy(options: Options = {}) {
  const fx = await fixture({ installed: BASE20, catalog: { files: BASE20, version: 1 }, ...options });
  await writeFile(join(fx.dest, "skills", "s00", "SKILL.md"), "mine\n");
  await writeFile(join(fx.dest, "skills", "s01", "SKILL.md"), "mine too\n");
  await mkdir(join(fx.dest, "skills", "new"), { recursive: true });
  await writeFile(join(fx.dest, "skills", "new", "SKILL.md"), "new\n");
  await rm(join(fx.dest, "skills", "s18"), { recursive: true });
  return fx;
}

/** The files `changedCopy` leaves on disk. */
const MINE20 = [
  ...BASE20.filter((item) => !["skills/s00/SKILL.md", "skills/s01/SKILL.md", "skills/s18/SKILL.md"].includes(item.path)),
  file("skills/s00/SKILL.md", "mine\n"),
  file("skills/s01/SKILL.md", "mine too\n"),
  file("skills/new/SKILL.md", "new\n"),
];

describe("team changes: send only the changed files", () => {
  it("sends the changed and added files, the deleted paths and the hash of the full copy", async () => {
    const { svc, api } = await changedCopy({ submitChanges: sentAll });
    expect(await svc.send(PACK)).toEqual({ state: "ok", requestId: "tcreq-000000000001", baseVersion: 1, fileCount: 20 });
    expect(api.submitTeamCatalogRequest).not.toHaveBeenCalled();
    const sent = api.submitTeamCatalogChanges.mock.calls[0]![3];
    expect(sent).toMatchObject({ teamId: "team-a", name: "pack", baseVersion: 1, note: "why", contentHash: hashTeamCatalogFiles(MINE20) });
    expect(sent.files.map((item) => item.path).sort()).toEqual(["skills/new/SKILL.md", "skills/s00/SKILL.md", "skills/s01/SKILL.md"]);
    expect(sent.deleted).toEqual(["skills/s18/SKILL.md"]);
    expect(hashTeamCatalogFiles(applyChanges(BASE20, sent))).toBe(sent.contentHash);
  });

  it("puts both lists in the body, also when one is empty: the server requires them", async () => {
    const server = panel(V1, answer({ code: 0, data: { request: { request_id: "tcreq-000000000001", file_count: 2 } } }, 200));
    const { svc, dest } = await fixture({ client: server.client() });
    await writeFile(join(dest, "skills", "a", "SKILL.md"), "mine\n");
    expect((await svc.send(PACK)).state).toBe("ok");
    expect(server.changeBodies[0]).toMatchObject({ deleted: [], files: [{ path: "skills/a/SKILL.md" }] });
  });

  it.skipIf(process.platform === "win32")("sends a file when only its executable bit changed", async () => {
    const { svc, dest, api } = await fixture({ submitChanges: sentAll });
    await chmod(join(dest, "plugin.json"), 0o755);
    expect((await svc.send(PACK)).state).toBe("ok");
    const sent = api.submitTeamCatalogChanges.mock.calls[0]![3];
    expect(sent.files).toEqual([{ path: "plugin.json", content: Buffer.from("{}").toString("base64"), encoding: "base64", is_executable: true }]);
    expect(sent.deleted).toEqual([]);
  });

  it("deletes a base path that the read of the copy leaves out, so the built package has the same hash", async () => {
    const junk = ".DS_Store";
    const base = [...V1, file(junk, "finder")];
    const { svc, dest, api } = await fixture({ installed: base, catalog: { files: base, version: 1 }, submitChanges: sentAll });
    await writeFile(join(dest, "skills", "a", "SKILL.md"), "mine\n");
    expect((await svc.send(PACK)).state).toBe("ok");
    const sent = api.submitTeamCatalogChanges.mock.calls[0]![3];
    expect(sent.deleted).toEqual([junk]);
    expect(hashTeamCatalogFiles(applyChanges(base, sent))).toBe(sent.contentHash);
  });

  it("sends the full package, and only that, to a server without the changes action", async () => {
    const server = panel(BASE20, oldServer);
    const { svc } = await changedCopy({ client: server.client() });
    expect(await svc.send(PACK)).toEqual({ state: "ok", requestId: "tcreq-000000000002", baseVersion: 1, fileCount: 20 });
    expect(server.routes.filter((route) => route.startsWith("team-catalog/request/"))).toEqual(["team-catalog/request/submit-changes", "team-catalog/request/submit"]);
    expect(server.fullBodies).toHaveLength(1);
    expect(hashTeamCatalogFiles(unwire(server.fullBodies[0]!.files))).toBe(hashTeamCatalogFiles(MINE20));
  });

  it.each([
    ["the Panel cannot reach the Core action", answer({ code: 502, message: "KERNEL_UNAVAILABLE" }, 502), "server_unavailable"],
    ["the request is stale", answer({ code: 40_901, message: "m", data: { error_code: "TEAM_CATALOG_REQUEST_STALE", current_version: 2 } }, 502), "server_moved"],
    ["the server rejects the changes", answer({ code: 40_001, message: "m" }, 502), "rejected"],
    ["the changes are too large", answer({ code: 41_301, message: "m" }, 413), "rejected"],
    ["the network fails", () => Promise.reject(new TypeError("fetch failed")), "network"],
  ])("sends no full package when %s", async (_case, changesAnswer, code) => {
    const server = panel(BASE20, changesAnswer as () => Response);
    const { svc } = await changedCopy({ client: server.client() });
    expect(await svc.send(PACK)).toEqual({ state: "error", code });
    expect(server.fullBodies).toEqual([]);
  });

  it("answers timed_out when the changes send takes too long, and sends no full package", async () => {
    const server = panel(BASE20, never);
    const { svc } = await changedCopy({ client: server.client(200) });
    expect(await svc.send(PACK)).toEqual({ state: "error", code: "timed_out" });
    expect(server.fullBodies).toEqual([]);
  });

  it("answers timed_out when the full send to an older server takes too long", async () => {
    const server = panel(BASE20, oldServer, (init) => new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted")))));
    const { svc } = await changedCopy({ client: server.client(200) });
    expect(await svc.send(PACK)).toEqual({ state: "error", code: "timed_out" });
  });

  it("keeps the network code for a timeout of a call that sends nothing", async () => {
    const { svc, api } = await fixture();
    api.listTeamCatalogVersions.mockRejectedValueOnce(new InventoryApiError("network", "timeout"));
    expect(await svc.history({ teamId: "team-a", name: "pack" })).toEqual({ state: "error", code: "network" });
  });

  it("takes the base that a look at the changes already read", async () => {
    const { svc, dest, api } = await fixture({ submitChanges: sentAll });
    await writeFile(join(dest, "skills", "a", "SKILL.md"), "mine\n");
    await svc.changes({ source: "local", teamId: "team-a", name: "pack" });
    expect((await svc.send(PACK)).state).toBe("ok");
    expect(api.getTeamCatalogItem).not.toHaveBeenCalled();
    expect(api.getTeamCatalogVersion).toHaveBeenCalledTimes(1);
  });

  it("reads the live package when the base it holds does not match the live hash", async () => {
    const { svc, dest, api } = await fixture({ submitChanges: sentAll });
    await writeFile(join(dest, "skills", "a", "SKILL.md"), "mine\n");
    api.getTeamCatalogVersion.mockResolvedValueOnce({ version: {} as never, files: wire(V2) });
    await svc.changes({ source: "local", teamId: "team-a", name: "pack" });
    expect((await svc.send(PACK)).state).toBe("ok");
    expect(api.getTeamCatalogItem).toHaveBeenCalledTimes(1);
    expect(api.submitTeamCatalogChanges.mock.calls[0]![3].deleted).toEqual([]);
  });

  it("sends nothing when the live package does not match the live hash", async () => {
    const { svc, dest, api } = await fixture({ submitChanges: sentAll });
    await writeFile(join(dest, "skills", "a", "SKILL.md"), "mine\n");
    api.getTeamCatalogItem.mockResolvedValueOnce({ item: summary(V1, 1), files: wire(V2) });
    expect(await svc.send(PACK)).toEqual({ state: "error", code: "bad_response" });
    expect(api.submitTeamCatalogChanges).not.toHaveBeenCalled();
    expect(api.submitTeamCatalogRequest).not.toHaveBeenCalled();
  });

  it("finds a secret file in a folder with no other change before any send", async () => {
    const { svc, dest, api } = await fixture({ installed: BASE20, catalog: { files: BASE20, version: 1 }, submitChanges: sentAll });
    await writeFile(join(dest, "skills", "s00", "SKILL.md"), "mine\n");
    const secret = `skills/s05/${[".", "env"].join("")}`;
    await writeFile(join(dest, secret), "KEY=1");
    expect(await svc.send(PACK)).toEqual({ state: "error", code: "unsendable_files", paths: [secret] });
    expect(api.submitTeamCatalogChanges).not.toHaveBeenCalled();
    expect(api.submitTeamCatalogRequest).not.toHaveBeenCalled();
  });

  it("shows only the changed paths of a changes send in the review and in the compare", async () => {
    const catalog = { files: BASE20, version: 1 };
    const versions: Record<number, PreparedCatalogFile[]> = { 1: BASE20 };
    let built: PreparedCatalogFile[] = [];
    const { svc, dest, api } = await changedCopy({
      catalog,
      versions,
      submitChanges: async (input) => {
        built = applyChanges(BASE20, input);
        return { requestId: "tcreq-000000000001", fileCount: built.length };
      },
    });
    const changed = [
      ["skills/new/SKILL.md", "A"],
      ["skills/s00/SKILL.md", "M"],
      ["skills/s01/SKILL.md", "M"],
      ["skills/s18/SKILL.md", "D"],
    ];
    expect((await svc.send(PACK)).state).toBe("ok");
    expect(built).toHaveLength(20);
    api.getTeamCatalogRequest.mockResolvedValueOnce({ request: { team_id: "team-a", name: "pack", base_version: 1, status: "pending" } as never, files: wire(built) });
    const review = await svc.changes({ source: "request", requestId: "tcreq-000000000001" });
    if (review.state !== "ok") throw new Error(review.code);
    expect(review.changes.files.map((item) => [item.path, item.status])).toEqual(changed);

    // The request is approved, and the copy of a member who is still at version 1 is compared with the new version.
    versions[2] = built;
    catalog.files = built;
    catalog.version = 2;
    await rm(dest, { recursive: true });
    await writeTree(dest, BASE20);
    const compare = await svc.changes({ source: "compare", teamId: "team-a", name: "pack" });
    if (compare.state !== "ok") throw new Error(compare.code);
    expect(compare.changes.files.map((item) => [item.path, item.status])).toEqual(changed);
  });
});

describe("team changes: discard", () => {
  it("refuses when the folder changed after the member looked", async () => {
    const { svc, dest } = await fixture({ catalog: { files: V2, version: 2 } });
    await writeFile(join(dest, "skills", "a", "SKILL.md"), "first\n");
    const looked = await svc.changes({ source: "local", teamId: "team-a", name: "pack" });
    if (looked.state !== "ok") throw new Error(looked.code);
    await writeFile(join(dest, "skills", "a", "SKILL.md"), "second\n");
    expect(await svc.discard({ teamId: "team-a", name: "pack", treeHash: looked.treeHash })).toEqual({ state: "error", code: "changed_again" });
    expect(await readFile(join(dest, "skills", "a", "SKILL.md"), "utf8")).toBe("second\n");
    expect(calls).not.toContain("reconcile");
  });

  it("refuses a folder that holds files a request cannot carry, and keeps them", async () => {
    const { svc, dest } = await fixture({ catalog: { files: V2, version: 2 } });
    await writeFile(join(dest, "skills", "a", "SKILL.md"), "mine\n");
    const looked = await svc.changes({ source: "local", teamId: "team-a", name: "pack" });
    if (looked.state !== "ok") throw new Error(looked.code);
    const secret = [".", "env"].join("");
    await writeFile(join(dest, secret), "KEY=1");
    expect(await svc.discard({ teamId: "team-a", name: "pack", treeHash: looked.treeHash })).toEqual({
      state: "error",
      code: "unsendable_files",
      paths: [secret],
    });
    expect(await readFile(join(dest, secret), "utf8")).toBe("KEY=1");
    expect(calls).not.toContain("reconcile");
  });

  it("writes the server version, records it, and reconciles after the queued part", async () => {
    const { svc, dest, store, reconcile } = await fixture({ catalog: { files: V2, version: 2 } });
    await writeFile(join(dest, "skills", "a", "SKILL.md"), "mine\n");
    await writeFile(join(dest, "skills", "extra.md"), "mine\n");
    const looked = await svc.changes({ source: "local", teamId: "team-a", name: "pack" });
    if (looked.state !== "ok") throw new Error(looked.code);
    expect(await svc.discard({ teamId: "team-a", name: "pack", treeHash: looked.treeHash })).toEqual({ state: "ok" });
    expect(await readFile(join(dest, "skills", "a", "SKILL.md"), "utf8")).toBe("one\ntwo\nthree\n");
    await expect(readFile(join(dest, "skills", "extra.md"))).rejects.toThrow();
    const record = (await store.readManaged())!.catalogItems[0]!;
    expect(record).toMatchObject({ version: 2, contentHash: hashTeamCatalogFiles(V2) });
    expect(record.updatedFrom).toBeUndefined();
    expect(reconcile).toHaveBeenCalledTimes(1);
  });

  it("keeps the folder when a package fails its check", async () => {
    const { svc, dest, api, reconcile } = await fixture({ catalog: { files: V2, version: 2 } });
    api.getTeamCatalogItem.mockResolvedValueOnce({ item: summary(V2, 2), files: wire(V1) });
    await writeFile(join(dest, "skills", "a", "SKILL.md"), "mine\n");
    const looked = await svc.changes({ source: "local", teamId: "team-a", name: "pack" });
    if (looked.state !== "ok") throw new Error(looked.code);
    expect(await svc.discard({ teamId: "team-a", name: "pack", treeHash: looked.treeHash })).toEqual({ state: "error", code: "bad_response" });
    expect(await readFile(join(dest, "skills", "a", "SKILL.md"), "utf8")).toBe("mine\n");
    expect(reconcile).not.toHaveBeenCalled();
  });
});

const lines = (...texts: string[]) => `${texts.join("\n")}\n`;
const BASE_FILES = [
  file("plugin.json", "{}"),
  file("skills/a/SKILL.md", lines("a1", "a2", "a3", "a4", "a5")),
  file("skills/b/SKILL.md", lines("b1", "b2")),
  file("skills/c/SKILL.md", lines("c1", "c2")),
];
const SERVER_FILES = [
  file("plugin.json", "{}"),
  file("skills/a/SKILL.md", lines("a1", "S2", "a3", "a4", "a5")),
  file("skills/b/SKILL.md", lines("b1", "b2")),
  file("skills/c/SKILL.md", lines("c1", "c2")),
  file("skills/d/SKILL.md", lines("d1")),
];
const mergeFixture = (extra: Options = {}) =>
  fixture({ installed: BASE_FILES, versions: { 1: BASE_FILES, 2: SERVER_FILES }, catalog: { files: SERVER_FILES, version: 2 }, ...extra });
const edit = (dest: string, path: string, content: string) => writeFile(join(dest, path), content);

async function prepared(svc: Awaited<ReturnType<typeof fixture>>["svc"]) {
  const result = await svc.mergePrepare({ teamId: "team-a", name: "pack" });
  if (result.state !== "ok") throw new Error(result.code);
  return result;
}

describe("team changes: compare", () => {
  it("shows my copy against the server version with who changed each file", async () => {
    const { svc, dest } = await mergeFixture();
    await edit(dest, "skills/a/SKILL.md", lines("a1", "M2", "a3", "a4", "a5"));
    await edit(dest, "skills/b/SKILL.md", lines("b1", "mine"));
    const result = await svc.changes({ source: "compare", teamId: "team-a", name: "pack" });
    if (result.state !== "ok") throw new Error(result.code);
    expect(result.changes.baseVersion).toBe(2);
    expect(result.treeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.changes.files.map((item) => [item.path, item.status, item.side])).toEqual([
      ["skills/a/SKILL.md", "M", "both"],
      ["skills/b/SKILL.md", "M", "mine"],
      ["skills/d/SKILL.md", "A", "server"],
    ]);
  });
});

describe("team changes: merge", () => {
  const mine = lines("a1", "M2", "a3", "a4", "a5");

  it("lists the files that merge on their own and the conflict with both texts", async () => {
    const { svc, dest } = await mergeFixture();
    await edit(dest, "skills/a/SKILL.md", mine);
    await edit(dest, "skills/b/SKILL.md", lines("b1", "mine"));
    const result = await prepared(svc);
    expect(result).toMatchObject({ baseVersion: 1, serverVersion: 2 });
    expect(result.files.map((item) => [item.path, item.side, item.state])).toEqual([
      ["skills/a/SKILL.md", "both", "conflict"],
      ["skills/b/SKILL.md", "mine", "auto"],
      ["skills/d/SKILL.md", "server", "auto"],
    ]);
    expect(result.files[0]!.conflicts).toEqual([{ index: 0, line: 2, mine: "M2\n", server: "S2\n", base: "a2\n" }]);
  });

  /** The diff of the fixture when the conflict holds both texts: line 2 keeps my text, line 3 is the server's. */
  const bothTexts = {
    baseVersion: null,
    totals: { files: 2, skills: 2, added: 2, removed: 0 },
    files: [
      {
        path: "skills/a/SKILL.md",
        skill: "a",
        status: "M",
        added: 1,
        removed: 0,
        binary: false,
        hunks: [
          {
            oldStart: 1,
            oldLines: 5,
            newStart: 1,
            newLines: 6,
            lines: [
              { kind: "context", oldNo: 1, newNo: 1, text: "a1" },
              { kind: "context", oldNo: 2, newNo: 2, text: "M2" },
              { kind: "add", newNo: 3, text: "S2" },
              { kind: "context", oldNo: 3, newNo: 4, text: "a3" },
              { kind: "context", oldNo: 4, newNo: 5, text: "a4" },
              { kind: "context", oldNo: 5, newNo: 6, text: "a5" },
            ],
          },
        ],
      },
      {
        path: "skills/d/SKILL.md",
        skill: "d",
        status: "A",
        added: 1,
        removed: 0,
        binary: false,
        hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: [{ kind: "add", newNo: 1, text: "d1" }] }],
      },
    ],
  };

  it("answers the diff from my copy to the merged tree, with no row for a file that keeps my copy", async () => {
    const { svc, dest } = await mergeFixture();
    await edit(dest, "skills/a/SKILL.md", mine);
    await edit(dest, "skills/b/SKILL.md", lines("b1", "mine"));
    expect((await prepared(svc)).changes).toEqual(bothTexts);
  });

  it("gives a conflict of a whole file no row and no count", async () => {
    const { svc, dest } = await mergeFixture();
    await rm(join(dest, "skills/a/SKILL.md"));
    const result = await prepared(svc);
    expect(result.files[0]).toMatchObject({ path: "skills/a/SKILL.md", state: "conflict", conflicts: [] });
    expect(result.changes.files.map((item) => item.path)).toEqual(["skills/d/SKILL.md"]);
    expect(result.changes.totals).toEqual({ files: 1, skills: 1, added: 1, removed: 0 });
  });

  it("merges against an empty base when the version the copy started from is not kept", async () => {
    const { svc, dest } = await mergeFixture({ versions: {} });
    await edit(dest, "skills/a/SKILL.md", mine);
    const result = await prepared(svc);
    expect(result.baseVersion).toBeNull();
    expect(result.files[0]).toMatchObject({ path: "skills/a/SKILL.md", state: "conflict" });
    expect(result.files[0]!.conflicts).toHaveLength(1);
  });

  it("refuses to merge a folder that holds files a request cannot carry", async () => {
    const { svc, dest } = await mergeFixture();
    await edit(dest, "skills/a/SKILL.md", mine);
    await edit(dest, [".", "env"].join(""), "KEY=1");
    expect(await svc.mergePrepare({ teamId: "team-a", name: "pack" })).toEqual({ state: "error", code: "unsendable_files", paths: [[".", "env"].join("")] });
  });

  const accept = async (ctx: Awaited<ReturnType<typeof fixture>>, patch: Record<string, unknown> = {}) => {
    const result = await prepared(ctx.svc);
    return ctx.svc.mergeAccept({
      teamId: "team-a",
      name: "pack",
      treeHash: result.treeHash,
      serverVersion: result.serverVersion,
      results: [{ path: "skills/a/SKILL.md", index: 0, text: "M2\nS2" }],
      takes: [],
      ...patch,
    });
  };

  it("writes the merge, records the server version as the base, and reconciles after the queued part", async () => {
    const ctx = await mergeFixture();
    await edit(ctx.dest, "skills/a/SKILL.md", mine);
    await edit(ctx.dest, "skills/b/SKILL.md", lines("b1", "mine"));
    expect(await accept(ctx)).toEqual({ state: "ok" });
    expect(await readFile(join(ctx.dest, "skills/a/SKILL.md"), "utf8")).toBe(lines("a1", "M2", "S2", "a3", "a4", "a5"));
    expect(await readFile(join(ctx.dest, "skills/b/SKILL.md"), "utf8")).toBe(lines("b1", "mine"));
    expect(await readFile(join(ctx.dest, "skills/d/SKILL.md"), "utf8")).toBe(lines("d1"));
    const record = (await ctx.store.readManaged())!.catalogItems[0]!;
    expect(record).toMatchObject({ version: 2, contentHash: hashTeamCatalogFiles(SERVER_FILES) });
    expect(record.updatedFrom).toBeUndefined();
    expect(ctx.reconcile).toHaveBeenCalledTimes(1);
    // The copy is changed against version 2, so a new request can be built on it.
    const sent = await ctx.svc.send({ teamId: "team-a", name: "pack", note: "" });
    expect(sent).toMatchObject({ state: "ok", baseVersion: 2 });
  });

  it("leaves the copy equal to the server version when the answer takes the server text", async () => {
    const ctx = await mergeFixture();
    await edit(ctx.dest, "skills/a/SKILL.md", mine);
    expect(await accept(ctx, { results: [{ path: "skills/a/SKILL.md", index: 0, text: "S2\n" }] })).toEqual({ state: "ok" });
    expect(await ctx.svc.send({ teamId: "team-a", name: "pack", note: "" })).toEqual({ state: "error", code: "no_changes" });
  });

  it("refuses when the folder changed after the member looked, and when the server moved on", async () => {
    const ctx = await mergeFixture();
    await edit(ctx.dest, "skills/a/SKILL.md", mine);
    const looked = await prepared(ctx.svc);
    await edit(ctx.dest, "skills/b/SKILL.md", "later\n");
    const input = { teamId: "team-a", name: "pack", treeHash: looked.treeHash, serverVersion: 2, results: [{ path: "skills/a/SKILL.md", index: 0, text: "x" }], takes: [] };
    expect(await ctx.svc.mergeAccept(input)).toEqual({ state: "error", code: "changed_again" });
    const fresh = await prepared(ctx.svc);
    expect(await ctx.svc.mergeAccept({ ...input, treeHash: fresh.treeHash, serverVersion: 1 })).toEqual({ state: "error", code: "server_moved" });
    expect(await readFile(join(ctx.dest, "skills/b/SKILL.md"), "utf8")).toBe("later\n");
    expect(ctx.reconcile).not.toHaveBeenCalled();
  });

  it("refuses an answer that is missing, and one for a conflict that does not exist", async () => {
    const ctx = await mergeFixture();
    await edit(ctx.dest, "skills/a/SKILL.md", mine);
    expect(await accept(ctx, { results: [] })).toEqual({ state: "error", code: "unresolved" });
    expect(await accept(ctx, { results: [{ path: "skills/a/SKILL.md", index: 4, text: "x" }] })).toEqual({ state: "error", code: "bad_response" });
    expect(await readFile(join(ctx.dest, "skills/a/SKILL.md"), "utf8")).toBe(mine);
  });

  it("refuses a result that is not a plugin any more", async () => {
    const json = (first: string) => file("plugin.json", `{\n"a": "${first}",\n"b": 2,\n"c": 3,\n"d": 4\n}\n`);
    const ctx = await fixture({ installed: [json("base")], versions: { 1: [json("base")], 2: [json("server")] }, catalog: { files: [json("server")], version: 2 } });
    await edit(ctx.dest, "plugin.json", json("mine").bytes.toString());
    expect(await accept(ctx, { results: [{ path: "plugin.json", index: 0, text: "not json" }] })).toEqual({ state: "error", code: "not_a_plugin" });
    expect(await readFile(join(ctx.dest, "plugin.json"), "utf8")).toBe(json("mine").bytes.toString());
  });

  it("refuses a result the folder could not send, and keeps the folder", async () => {
    const ctx = await mergeFixture();
    await edit(ctx.dest, "skills/a/SKILL.md", mine);
    const result = await accept(ctx, { results: [{ path: "skills/a/SKILL.md", index: 0, text: "x".repeat(500_001) }] });
    expect(result).toEqual({ state: "error", code: "too_large", paths: ["skills/a/SKILL.md"] });
    expect(await readFile(join(ctx.dest, "skills/a/SKILL.md"), "utf8")).toBe(mine);
    expect(ctx.reconcile).not.toHaveBeenCalled();
  });

  it("keeps the folder and the files it holds that a request cannot carry", async () => {
    const ctx = await mergeFixture();
    await edit(ctx.dest, "skills/a/SKILL.md", mine);
    const looked = await prepared(ctx.svc);
    const secret = [".", "env"].join("");
    await edit(ctx.dest, secret, "KEY=1");
    expect(await ctx.svc.mergeAccept({ teamId: "team-a", name: "pack", treeHash: looked.treeHash, serverVersion: 2, results: [{ path: "skills/a/SKILL.md", index: 0, text: "x" }], takes: [] })).toEqual({
      state: "error",
      code: "unsendable_files",
      paths: [secret],
    });
    expect(await readFile(join(ctx.dest, secret), "utf8")).toBe("KEY=1");
  });

  it("keeps an edit made while the merge was written", async () => {
    const ctx = await mergeFixture();
    await edit(ctx.dest, "skills/a/SKILL.md", mine);
    const looked = await prepared(ctx.svc);
    ctx.api.getTeamCatalogItem.mockImplementationOnce(async () => {
      await edit(ctx.dest, "skills/b/SKILL.md", "agent edit\n");
      return { item: summary(SERVER_FILES, 2), files: wire(SERVER_FILES) };
    });
    const result = await ctx.svc.mergeAccept({ teamId: "team-a", name: "pack", treeHash: looked.treeHash, serverVersion: 2, results: [{ path: "skills/a/SKILL.md", index: 0, text: "x" }], takes: [] });
    expect(result).toEqual({ state: "error", code: "changed_again" });
    expect(await readFile(join(ctx.dest, "skills/b/SKILL.md"), "utf8")).toBe("agent edit\n");
    expect(await readFile(join(ctx.dest, "skills/a/SKILL.md"), "utf8")).toBe(mine);
    expect((await ctx.store.readManaged())!.catalogItems[0]!.version).toBe(1);
  });
});

describe("team changes: a skill the admin removed while the copy is held", () => {
  const WITH_B = [file("plugin.json", "{}"), file("skills/a/SKILL.md", "a\n"), file("skills/b/SKILL.md", "b\n")];
  const WITHOUT_B = WITH_B.slice(0, 2);
  const removal = { kind: "plugin" as const, name: "pack", teamId: "team-a", code: "removal_held" as const, removedSkills: ["b"] };

  /** Version 1 with `a` and `b`, edited by the member, while the server has version 2 without `b`. */
  async function held() {
    const ctx = await fixture({ installed: WITH_B, versions: { 1: WITH_B, 2: WITHOUT_B }, catalog: { files: WITHOUT_B, version: 2 } });
    await edit(ctx.dest, "skills/a/SKILL.md", "a, mine\n");
    const catalog = createTeamCatalogSync({
      store: ctx.store,
      paths: resolvePaths({ SHELL: "/bin/zsh" }, root),
      api: ctx.api,
      readSettings: async () => ({ origin: "https://panel.example", instanceId: "inst-1" }) as never,
      now: () => NOW,
    });
    return { ...ctx, sync: async () => (await catalog.syncOnce()).issues };
  }
  const merge = async (ctx: Awaited<ReturnType<typeof held>>, takes: { path: string; side: "mine" | "server" }[] = []) => {
    const plan = await prepared(ctx.svc);
    const accepted = await ctx.svc.mergeAccept({ teamId: "team-a", name: "pack", treeHash: plan.treeHash, serverVersion: plan.serverVersion, results: [], takes });
    expect(accepted).toEqual({ state: "ok" });
    expect((await ctx.store.readManaged())!.catalogItems[0]!.version).toBe(2);
    return plan.files.find((entry) => entry.path === "skills/b/SKILL.md")!.state;
  };

  it("refuses a send from the held copy, and the notice stays", async () => {
    const ctx = await held();
    expect(await ctx.sync()).toEqual([removal]);
    expect(await ctx.svc.send({ teamId: "team-a", name: "pack", note: "" })).toEqual({ state: "error", code: "server_moved", serverVersion: 2 });
    const issues = await ctx.sync();
    expect(issues).toEqual([removal]);
    expect(inboxMessages("action", undefined, { listFailed: false, delivered: [], issues })).toHaveLength(1);
  });

  it("merges the removal of an unchanged skill on its own, and then has nothing to report", async () => {
    const ctx = await held();
    expect(await ctx.sync()).toEqual([removal]);

    expect(await merge(ctx)).toBe("auto");

    await expect(readFile(join(ctx.dest, "skills/b/SKILL.md"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await ctx.sync()).toEqual([]);
  });

  it("asks about a removed skill the member changed, and a kept one is an added file of the next request", async () => {
    const ctx = await held();
    await edit(ctx.dest, "skills/b/SKILL.md", "b, mine\n");
    expect(await ctx.sync()).toEqual([removal]);

    expect(await merge(ctx, [{ path: "skills/b/SKILL.md", side: "mine" }])).toBe("conflict");

    expect(await ctx.sync()).toEqual([]);
    const next = await ctx.svc.changes({ source: "local", teamId: "team-a", name: "pack" });
    expect(next.state === "ok" && next.changes.files.find((entry) => entry.path === "skills/b/SKILL.md")?.status).toBe("A");
  });
});

describe("team changes: merge preview", () => {
  const mine = lines("a1", "M2", "a3", "a4", "a5");
  type Ctx = Awaited<ReturnType<typeof fixture>>;

  async function readTree(dir: string) {
    const found: Record<string, string> = {};
    for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
      if (entry.isDirectory()) continue;
      const path = join(entry.parentPath, entry.name);
      found[path.slice(dir.length + 1)] = await readFile(path, "utf8");
    }
    return found;
  }
  /** Everything an accept can change. */
  const state = async (ctx: Ctx) => ({
    files: await readTree(ctx.dest),
    managed: await ctx.store.readManaged(),
    reconciles: ctx.reconcile.mock.calls.length,
    writes: ctx.api.submitTeamCatalogRequest.mock.calls.length,
  });
  const inputFor = async (ctx: Ctx, patch: Record<string, unknown> = {}) => {
    const looked = await prepared(ctx.svc);
    return {
      teamId: "team-a",
      name: "pack",
      treeHash: looked.treeHash,
      serverVersion: looked.serverVersion,
      results: [{ path: "skills/a/SKILL.md", index: 0, text: "M2\nS2\n" }],
      takes: [],
      ...patch,
    };
  };

  it("answers the diff of the settled merge and writes and sends nothing", async () => {
    const ctx = await mergeFixture();
    await edit(ctx.dest, "skills/a/SKILL.md", mine);
    await edit(ctx.dest, "skills/b/SKILL.md", lines("b1", "mine"));
    const looked = await prepared(ctx.svc);
    const before = await state(ctx);
    const input = await inputFor(ctx);
    // The start texts give the same diff as the one the merge view shows.
    expect(await ctx.svc.mergePreview(input)).toEqual({ state: "ok", changes: looked.changes });
    const edited = await ctx.svc.mergePreview({ ...input, results: [{ path: "skills/a/SKILL.md", index: 0, text: "S2\n" }] });
    if (edited.state !== "ok") throw new Error(edited.code);
    expect(edited.changes.files[0]!.hunks[0]!.lines.filter((line) => line.kind !== "context")).toEqual([
      { kind: "del", oldNo: 2, text: "M2" },
      { kind: "add", newNo: 2, text: "S2" },
    ]);
    expect(await state(ctx)).toEqual(before);
    expect((await prepared(ctx.svc)).treeHash).toBe(looked.treeHash);
  });

  it("leaves the accept that follows with the same tree", async () => {
    const ctx = await mergeFixture();
    await edit(ctx.dest, "skills/a/SKILL.md", mine);
    const input = await inputFor(ctx);
    expect(await ctx.svc.mergePreview(input)).toMatchObject({ state: "ok" });
    expect(await ctx.svc.mergeAccept(input)).toEqual({ state: "ok" });
    expect(await readTree(ctx.dest)).toEqual(Object.fromEntries(SERVER_FILES.map((item) => [item.path, item.path === "skills/a/SKILL.md" ? lines("a1", "M2", "S2", "a3", "a4", "a5") : item.bytes.toString()])));
  });

  const secret = [".", "env"].join("");
  const answer = (text: string, index = 0) => [{ path: "skills/a/SKILL.md", index, text }];
  const refusals: { name: string; refusal: Record<string, unknown>; patch?: Record<string, unknown>; after?: (ctx: Ctx) => Promise<unknown> }[] = [
    { name: "a folder that changed after the member looked", refusal: { code: "changed_again" }, after: (ctx) => edit(ctx.dest, "skills/b/SKILL.md", "later\n") },
    { name: "a server that moved on", refusal: { code: "server_moved" }, patch: { serverVersion: 1 } },
    { name: "a missing answer", refusal: { code: "unresolved" }, patch: { results: [] } },
    { name: "an answer for no conflict", refusal: { code: "bad_response" }, patch: { results: answer("x", 4) } },
    { name: "a file a request cannot carry", refusal: { code: "unsendable_files", paths: [secret] }, after: (ctx) => edit(ctx.dest, secret, "KEY=1") },
    { name: "a result that is too large", refusal: { code: "too_large", paths: ["skills/a/SKILL.md"] }, patch: { results: answer("x".repeat(500_001)) } },
  ];
  it.each(refusals)("refuses $name the way accept does, and changes nothing", async ({ refusal, patch, after }) => {
    const ctx = await mergeFixture();
    await edit(ctx.dest, "skills/a/SKILL.md", mine);
    const input = await inputFor(ctx, patch);
    await after?.(ctx);
    const before = await state(ctx);
    const expected = { state: "error", ...refusal };
    expect(await ctx.svc.mergePreview(input)).toEqual(expected);
    expect(await state(ctx)).toEqual(before);
    expect(await ctx.svc.mergeAccept(input)).toEqual(expected);
  });

  it("refuses a result that is not a plugin any more the way accept does", async () => {
    const json = (first: string) => file("plugin.json", `{\n"a": "${first}",\n"b": 2,\n"c": 3,\n"d": 4\n}\n`);
    const ctx = await fixture({ installed: [json("base")], versions: { 1: [json("base")], 2: [json("server")] }, catalog: { files: [json("server")], version: 2 } });
    await edit(ctx.dest, "plugin.json", json("mine").bytes.toString());
    const input = await inputFor(ctx, { results: [{ path: "plugin.json", index: 0, text: "not json" }] });
    const before = await state(ctx);
    expect(await ctx.svc.mergePreview(input)).toEqual({ state: "error", code: "not_a_plugin" });
    expect(await state(ctx)).toEqual(before);
    expect(await ctx.svc.mergeAccept(input)).toEqual({ state: "error", code: "not_a_plugin" });
  });
});

describe("team changes: use the server version", () => {
  it("keeps an edit made while the folder was being replaced", async () => {
    const ctx = await mergeFixture();
    await edit(ctx.dest, "skills/a/SKILL.md", lines("a1", "M2", "a3", "a4", "a5"));
    const looked = await ctx.svc.changes({ source: "compare", teamId: "team-a", name: "pack" });
    if (looked.state !== "ok") throw new Error(looked.code);
    ctx.api.getTeamCatalogItem.mockImplementationOnce(async () => {
      await edit(ctx.dest, "skills/b/SKILL.md", "agent edit\n");
      return { item: summary(SERVER_FILES, 2), files: wire(SERVER_FILES) };
    });
    expect(await ctx.svc.discard({ teamId: "team-a", name: "pack", treeHash: looked.treeHash })).toEqual({ state: "error", code: "changed_again" });
    expect(await readFile(join(ctx.dest, "skills/b/SKILL.md"), "utf8")).toBe("agent edit\n");
    expect(ctx.reconcile).not.toHaveBeenCalled();
  });

  it("writes version 2 with the hash of the compare view", async () => {
    const ctx = await mergeFixture();
    await edit(ctx.dest, "skills/a/SKILL.md", lines("a1", "M2", "a3", "a4", "a5"));
    const looked = await ctx.svc.changes({ source: "compare", teamId: "team-a", name: "pack" });
    if (looked.state !== "ok") throw new Error(looked.code);
    expect(await ctx.svc.discard({ teamId: "team-a", name: "pack", treeHash: looked.treeHash })).toEqual({ state: "ok" });
    expect(await readFile(join(ctx.dest, "skills/a/SKILL.md"), "utf8")).toBe(lines("a1", "S2", "a3", "a4", "a5"));
    expect((await ctx.store.readManaged())!.catalogItems[0]!.version).toBe(2);
  });
});

describe("team changes: the old copy is saved before it is replaced", () => {
  const MINE = "mine\n";
  const SKILL = ["skills", "a", "SKILL.md"] as const;
  const secret = [".", "env"].join("");
  const STAMP = "2026-06-01T00-00-00-000Z";
  const backups = () => join(root, "data", "skill-backups");
  const kept = () => join(backups(), `pack-${STAMP}`);
  const savedCopy = () => join(kept(), "team-plugin", "pack");
  const BACKUP = `~/data/skill-backups/pack-${STAMP}`;

  /** A changed copy (an edit and an added script) while the server has version 2, and the look that names it. */
  async function changed(extra: Options = {}) {
    const ctx = await fixture({ catalog: { files: V2, version: 2 }, ...extra });
    await writeFile(join(ctx.dest, ...SKILL), MINE);
    await writeFile(join(ctx.dest, "run.sh"), "#!/bin/sh\n");
    await chmod(join(ctx.dest, "run.sh"), 0o755);
    const looked = await ctx.svc.changes({ source: "local", teamId: "team-a", name: "pack" });
    if (looked.state !== "ok") throw new Error(looked.code);
    const before = (await ctx.store.readManaged())!;
    const use = (more: { serverVersion?: number } = {}) => ctx.svc.discard({ teamId: "team-a", name: "pack", treeHash: looked.treeHash!, ...more });
    return { ...ctx, looked, before, use };
  }

  const skill = (folder: string) => readFile(join(folder, ...SKILL), "utf8");
  const entries = (folder: string) => readdir(folder).catch(() => [] as string[]);
  const nothingSaved = async () => expect(await entries(backups())).toEqual([]);
  const asideFolders = async (dest: string) => (await entries(dirname(dest))).filter((name) => name.endsWith(".old"));

  async function oldBytes(folder: string) {
    expect(await skill(folder)).toBe(MINE);
    expect(await readFile(join(folder, "plugin.json"), "utf8")).toBe("{}");
    expect(await readFile(join(folder, "run.sh"), "utf8")).toBe("#!/bin/sh\n");
    expect((await stat(join(folder, "run.sh"))).mode & 0o111).toBe(0o111);
  }

  async function untouched(ctx: Awaited<ReturnType<typeof changed>>) {
    await oldBytes(ctx.dest);
    expect(await ctx.store.readManaged()).toEqual(ctx.before);
    expect(ctx.reconcile).not.toHaveBeenCalled();
  }

  it.each([["names the version", { serverVersion: 2 }], ["names no version", {}]])("saves the old files and then installs the server version, when the call %s", async (_label, more) => {
    const ctx = await changed();
    expect(await ctx.use(more)).toEqual({ state: "ok" });
    await oldBytes(savedCopy());
    expect(await skill(ctx.dest)).toBe("one\ntwo\nthree\n");
    expect((await ctx.store.readManaged())!.catalogItems[0]).toMatchObject({ version: 2, backup: BACKUP });
    expect(ctx.reconcile).toHaveBeenCalledTimes(1);
  });

  it("replaces nothing when the copy cannot be saved", async () => {
    const ctx = await changed();
    await writeFile(backups(), "a file, not a folder");
    expect(await ctx.use()).toEqual({ state: "error", code: "write_failed" });
    await untouched(ctx);
  });

  it("saves nothing for an edit made after the look and before the call", async () => {
    const ctx = await changed();
    await writeFile(join(ctx.dest, ...SKILL), "later\n");
    expect(await ctx.use()).toEqual({ state: "error", code: "changed_again" });
    expect(await skill(ctx.dest)).toBe("later\n");
    await nothingSaved();
  });

  it("keeps an edit made during the download and leaves no saved copy", async () => {
    const ctx = await changed();
    ctx.api.getTeamCatalogItem.mockImplementationOnce(async () => {
      await writeFile(join(ctx.dest, ...SKILL), "during\n");
      return { item: summary(V2, 2), files: wire(V2) };
    });
    expect(await ctx.use()).toEqual({ state: "error", code: "changed_again" });
    expect(await skill(ctx.dest)).toBe("during\n");
    await nothingSaved();
  });

  it("keeps an edit made after the save and before the swap", async () => {
    const ctx = await changed();
    fsHooks.rename = async (real, from, to) => {
      if (from === ctx.dest && to.endsWith(".old")) await real.writeFile(join(ctx.dest, ...SKILL), "late\n");
      return real.rename(from, to);
    };
    expect(await ctx.use()).toEqual({ state: "error", code: "changed_again" });
    expect(await skill(ctx.dest)).toBe("late\n");
    expect(await ctx.store.readManaged()).toEqual(ctx.before);
    await nothingSaved();
  });

  it("refuses when the server moved from the version the call names", async () => {
    const ctx = await changed();
    expect(await ctx.use({ serverVersion: 1 })).toEqual({ state: "error", code: "server_moved" });
    await untouched(ctx);
    await nothingSaved();
  });

  it("saves nothing for a folder that holds a file a request cannot carry", async () => {
    const ctx = await changed();
    await writeFile(join(ctx.dest, secret), "KEY=1");
    expect(await ctx.use()).toEqual({ state: "error", code: "unsendable_files", paths: [secret] });
    await untouched(ctx);
    await nothingSaved();
  });

  it("replaces nothing and keeps no saved copy when such a file appears before the save", async () => {
    const ctx = await changed();
    fsHooks.cp = async (real, from, to, options) => {
      if (from === ctx.dest) await real.writeFile(join(ctx.dest, secret), "KEY=1");
      return real.cp(from, to, options);
    };
    expect(await ctx.use()).toEqual({ state: "error", code: "unsendable_files", paths: [secret] });
    await untouched(ctx);
    await nothingSaved();
  });

  it("names no saved copy when the folder of its time holds only the backup of something else", async () => {
    const ctx = await changed();
    await writeTree(join(kept(), "synced-claude-user"), [file("SKILL.md", "other")]);
    fsHooks.cp = async (real, from, to, options) => {
      if (from === ctx.dest) await real.writeFile(join(ctx.dest, secret), "KEY=1");
      return real.cp(from, to, options);
    };
    expect(await ctx.use()).toEqual({ state: "error", code: "unsendable_files", paths: [secret] });
    expect(await readFile(join(kept(), "synced-claude-user", "SKILL.md"), "utf8")).toBe("other");
  });

  it("names the paths a request cannot carry in the local read", async () => {
    const ctx = await fixture();
    await writeFile(join(ctx.dest, secret), "KEY=1");
    expect(await ctx.svc.changes({ source: "local", teamId: "team-a", name: "pack" })).toMatchObject({ state: "ok", unsendable: [secret], changes: { files: [] } });
  });

  it("reports the saved copy when the record cannot be written after the swap", async () => {
    const ctx = await changed();
    vi.spyOn(ctx.store, "writeManaged").mockRejectedValueOnce(new Error("disk full"));
    expect(await ctx.use()).toEqual({ state: "error", code: "write_failed", backup: BACKUP });
    expect(await skill(ctx.dest)).toBe("one\ntwo\nthree\n");
    expect(await ctx.store.readManaged()).toEqual(ctx.before);
    await oldBytes(savedCopy());
    expect(ctx.reconcile).not.toHaveBeenCalled();
    await createTeamCatalogSync({
      store: ctx.store,
      paths: resolvePaths({ SHELL: "/bin/zsh" }, root),
      api: ctx.api,
      readSettings: async () => ({ origin: "https://panel.example", instanceId: "inst-1" }) as never,
      now: () => NOW,
    }).syncOnce();
    expect((await ctx.store.readManaged())!.catalogItems[0]!.version).toBe(2);
  });

  it("keeps an edit that arrives while the copy is saved", async () => {
    const ctx = await changed();
    fsHooks.cp = async (real, from, to, options) => {
      if (from === ctx.dest) await real.writeFile(join(ctx.dest, ...SKILL), "while copying\n");
      return real.cp(from, to, options);
    };
    expect(await ctx.use()).toEqual({ state: "error", code: "changed_again" });
    expect(await skill(ctx.dest)).toBe("while copying\n");
    expect(await ctx.store.readManaged()).toEqual(ctx.before);
    await nothingSaved();
  });

  it("keeps the folder and leaves no saved copy when the swap fails", async () => {
    const ctx = await changed();
    let refused = false;
    fsHooks.rename = async (real, from, to) => {
      if (!refused && to === ctx.dest && !from.endsWith(".old")) {
        refused = true;
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      }
      return real.rename(from, to);
    };
    expect(await ctx.use()).toEqual({ state: "error", code: "write_failed" });
    await untouched(ctx);
    await nothingSaved();
  });

  it("keeps the saved copy when removing the old folder stops half way", async () => {
    const ctx = await changed();
    fsHooks.rm = async (real, path, options) => {
      if (path.endsWith(".old") && dirname(path) === dirname(ctx.dest)) {
        await real.rm(join(path, ...SKILL));
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      }
      return real.rm(path, options);
    };
    expect(await ctx.use()).toEqual({ state: "error", code: "write_failed", backup: BACKUP });
    await oldBytes(savedCopy());
    expect(await ctx.store.readManaged()).toEqual(ctx.before);
    expect(ctx.reconcile).not.toHaveBeenCalled();
  });

  it("keeps the saved copy when the swap fails and the old folder cannot go back", async () => {
    const ctx = await changed();
    fsHooks.rename = async (real, from, to) => {
      if (to === ctx.dest) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return real.rename(from, to);
    };
    expect(await ctx.use()).toEqual({ state: "error", code: "write_failed", backup: BACKUP });
    await oldBytes(savedCopy());
    expect(await ctx.store.readManaged()).toEqual(ctx.before);
    expect(ctx.reconcile).not.toHaveBeenCalled();
  });

  // The member edits after the save, and the edited folder cannot take its place again.
  const stuck: [string, (dest: string, from: string, to: string) => boolean, boolean][] = [
    ["the new folder cannot be moved away", (dest, from, to) => from === dest && to.endsWith(".new"), true],
    ["the old folder cannot take the empty place", (dest, from, to) => to === dest && from.endsWith(".old"), false],
    ["the swap itself fails", (dest, _from, to) => to === dest, false],
  ];
  it.each(stuck)("moves the edit next to the saved copy when %s", async (_label, fails, serverVersionStays) => {
    const ctx = await changed();
    fsHooks.rename = async (real, from, to) => {
      if (from === ctx.dest && to.endsWith(".old")) await real.writeFile(join(ctx.dest, ...SKILL), "late\n");
      if (fails(ctx.dest, from, to)) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return real.rename(from, to);
    };
    expect(await ctx.use()).toEqual({ state: "error", code: "write_failed", backup: BACKUP });
    await oldBytes(savedCopy());
    expect(await skill(join(kept(), "team-plugin-edited", "pack"))).toBe("late\n");
    expect(await asideFolders(ctx.dest)).toEqual([]);
    expect(await skill(ctx.dest).catch(() => null)).toBe(serverVersionStays ? "one\ntwo\nthree\n" : null);
    expect(await ctx.store.readManaged()).toEqual(ctx.before);
    expect(ctx.reconcile).not.toHaveBeenCalled();
  });

  it("keeps the saved copy when the folder that was moved aside cannot be read", async () => {
    const ctx = await changed();
    fsHooks.rename = async (real, from, to) => {
      await real.rename(from, to);
      if (from === ctx.dest && to.endsWith(".old")) await real.chmod(join(to, "plugin.json"), 0);
    };
    expect(await ctx.use()).toEqual({ state: "error", code: "changed_again", backup: BACKUP });
    await chmod(join(ctx.dest, "plugin.json"), 0o644);
    await oldBytes(ctx.dest);
    await oldBytes(savedCopy());
    expect(await ctx.store.readManaged()).toEqual(ctx.before);
    expect(ctx.reconcile).not.toHaveBeenCalled();
  });

  it("leaves the edited folder where it is when it cannot be moved", async () => {
    const ctx = await changed();
    fsHooks.rename = async (real, from, to) => {
      if (from === ctx.dest && to.endsWith(".old")) await real.writeFile(join(ctx.dest, ...SKILL), "late\n");
      if (to === ctx.dest || from.endsWith(".old")) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return real.rename(from, to);
    };
    fsHooks.cp = async (real, from, to, options) => {
      if (String(from).endsWith(".old")) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return real.cp(from, to, options);
    };
    expect(await ctx.use()).toEqual({ state: "error", code: "write_failed", backup: BACKUP });
    const [aside] = await asideFolders(ctx.dest);
    expect(await skill(join(dirname(ctx.dest), aside!))).toBe("late\n");
    await oldBytes(savedCopy());
  });

  it("keeps the three newest saved copies of the plugin, and no other copy is touched", async () => {
    let clock = NOW;
    const ctx = await fixture({ catalog: { files: V2, version: 2 }, versions: { 1: V1, 2: V2 }, now: () => (clock += 1000) });
    const others = ["pack-two-2020/team-plugin/pack-two", "pack-2021/synced-claude-user/skills/pack", "pack-2022/claude-user/pack"];
    for (const other of others) await writeTree(join(backups(), other), [file("SKILL.md", other)]);
    const replace = async (text: string) => {
      await writeFile(join(ctx.dest, ...SKILL), text);
      const looked = await ctx.svc.changes({ source: "local", teamId: "team-a", name: "pack" });
      if (looked.state !== "ok") throw new Error(looked.code);
      expect(await ctx.svc.discard({ teamId: "team-a", name: "pack", treeHash: looked.treeHash! })).toEqual({ state: "ok" });
    };
    const own = async () => (await entries(backups())).filter((name) => /^pack-2026/.test(name)).sort();
    for (const n of [1, 2, 3]) await replace(`${n}\n`);
    const first = (await own())[0]!;
    await replace("4\n");
    for (const other of others) expect(await readFile(join(backups(), other, "SKILL.md"), "utf8")).toBe(other);
    expect(await own()).toHaveLength(3);
    expect(await own()).not.toContain(first);

    fsHooks.rm = async (real, path, options) => {
      if (dirname(path) === backups()) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return real.rm(path, options);
    };
    await replace("5\n");
    expect(await own()).toHaveLength(4);
  });

  it("keeps the path in the record for the same version and drops it with the next version", async () => {
    const ctx = await changed();
    expect(await ctx.use()).toEqual({ state: "ok" });
    let live = { files: V2, version: 2 };
    ctx.api.listTeamCatalog.mockImplementation(async () => [summary(live.files, live.version)]);
    ctx.api.getTeamCatalogItem.mockImplementation(async () => ({ item: summary(live.files, live.version), files: wire(live.files) }));
    const sync = () =>
      createTeamCatalogSync({
        store: ctx.store,
        paths: resolvePaths({ SHELL: "/bin/zsh" }, root),
        api: ctx.api,
        readSettings: async () => ({ origin: "https://panel.example", instanceId: "inst-1" }) as never,
        now: () => NOW,
      }).syncOnce();
    const record = async () => (await ctx.store.readManaged())!.catalogItems[0]!;
    await sync();
    expect(await record()).toMatchObject({ version: 2, backup: BACKUP });
    await writeFile(join(ctx.dest, ...SKILL), "edited again\n");
    await sync();
    expect(await record()).toMatchObject({ version: 2, backup: BACKUP });
    await writeFile(join(ctx.dest, ...SKILL), "one\ntwo\nthree\n");
    await sync();
    expect(await record()).toMatchObject({ version: 2, backup: BACKUP });
    live = { files: [V2[0]!, file("skills/a/SKILL.md", "four\n")], version: 3 };
    await sync();
    expect((await record()).version).toBe(3);
    expect((await record()).backup).toBeUndefined();
  });
});
