import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePaths } from "../server/harness-paths";
import {
  CatalogRequestRefused,
  InventoryApiError,
  type CatalogRequestInput,
  type TeamCatalogFile,
  type TeamCatalogItemSummary,
  type TeamCatalogVersion,
} from "../server/inventory-api";
import { createStore, type CredentialFile, type ManagedFile } from "../server/store";
import { hashDiskTree, hashTeamCatalogFiles, type PreparedCatalogFile } from "../server/team-catalog";
import { createTeamChanges } from "../server/team-changes";
import { createWorkQueue } from "../server/work-queue";

const NOW = Date.parse("2026-06-01T00:00:00.000Z");
const GIT = execFileSync("which", ["git"]).toString().trim();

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
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

interface Options {
  catalog?: { files: PreparedCatalogFile[]; version: number } | null;
  versions?: Record<number, PreparedCatalogFile[]>;
  history?: TeamCatalogVersion[];
  submit?: (input: CatalogRequestInput) => Promise<{ requestId: string; fileCount: number }>;
  signedIn?: boolean;
}

async function fixture(options: Options = {}) {
  const store = createStore(join(root, "store"));
  await mkdir(join(root, "store"), { recursive: true });
  if (options.signedIn !== false) await store.writeCredential(credential());
  const paths = resolvePaths({ SHELL: "/bin/zsh" }, root);
  const dest = join(root, ".agent-memory", "plugins", "pack");
  await writeTree(dest, V1);
  const managed: ManagedFile = {
    version: 1,
    symlinks: [],
    agyPlugins: [],
    cursorPlugins: [],
    claudePlugins: [],
    codexPlugins: [],
    catalogItems: [
      { kind: "plugin", name: "pack", teamId: "team-a", itemId: "item-pack", version: 1, contentHash: hashTeamCatalogFiles(V1), diskHash: hashDiskTree(V1), executables: [] },
    ],
    optedIn: [{ teamId: "team-a", name: "pack", userId: "u1" }],
  };
  await store.writeManaged(managed);
  const catalog = options.catalog === undefined ? { files: V1, version: 1 } : options.catalog;
  const versions = options.versions ?? { 1: V1 };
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
  const reconcile = vi.fn(async () => {
    calls.push("reconcile");
  });
  const enqueue = createWorkQueue();
  const svc = createTeamChanges({
    store,
    readSettings: async () => ({ origin: "https://panel.example", instanceId: "inst-1" }) as never,
    api,
    paths,
    dataDir: join(root, "data"),
    findGit: async () => GIT,
    enqueue,
    reconcile,
    now: () => NOW,
  });
  return { svc, api, reconcile, dest, store };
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
