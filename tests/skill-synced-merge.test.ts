/**
 * The server side of the manual merge of a synced copy: prepare, preview and push, then the pull with its backup and
 * the way back. The client code runs as it is, against a fake Panel that follows the merged Core contract of
 * `sync/merge` and `versions`, with real folders in a temporary home.
 */
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { syncedRows } from "../client/skill-hub-view";
import { createInventoryApi } from "../server/inventory-api";
import { createSkillSync } from "../server/skill-sync";
import { scanLocatedSkills } from "../server/skill-scanner";
import { createSkillSynced } from "../server/skill-synced";
import { createStore, type CredentialFile } from "../server/store";
import { hashTeamCatalogFiles } from "../server/team-catalog";
import { canonicalOrigin } from "../shared/base-url";

/** While set, a folder that a replace made or put aside cannot be renamed, as on a disk that fails in a swap. */
const failing = vi.hoisted(() => ({ swap: false }));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return {
    ...real,
    rename: async (from: string, to: string) => {
      if (failing.swap && /\.(tmp|old)$/.test(from)) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return real.rename(from, to);
    },
  };
});

const ORIGIN = "https://panel.example";
const KEY = "fake-merge-key";
const MARKER = "server-detail-marker";
const SECRET = `ghp_${"a1".repeat(18)}`;
const OTHER = "machine-mbp-000001";

type Tree = Record<string, string | Buffer>;
interface Version {
  files: Tree;
  hash: string | null;
  summary: string[];
  source: string | null;
  executable?: string[];
}

const skillMd = (body: string) => `---\nname: release-notes\ndescription: Notes of a release.\n---\n\n${body}`;
const PNG = (byte: number) => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, byte]);

/** Version 2 is the last content that both machines had. Version 3 is the other machine's, version 4 this machine's. */
const FIRST: Tree = { "SKILL.md": skillMd("first\n") };
const BASE: Tree = { "SKILL.md": skillMd("build\n\nnote\n\nsend\n"), "templates/notes.md": "## Changes\n", "assets/flow.png": PNG(1) };
const OTHER_TREE: Tree = { "SKILL.md": skillMd("npm build docker\n\nnote\n\nsend\n"), "templates/notes.md": "## What is new\n", "assets/flow.png": PNG(3) };
const MINE: Tree = { "SKILL.md": skillMd("make release\n\nnote\n\nwrite changelog\n"), "templates/notes.md": "## Changes\n", "assets/flow.png": PNG(4), "notes/windows.md": "Use PowerShell 7.\n" };

const bytesOf = (value: string | Buffer) => Buffer.from(value);
const prepared = (files: Tree) => Object.entries(files).map(([path, value]) => ({ path, bytes: bytesOf(value), executable: false }));
const hashOf = (files: Tree) => hashTeamCatalogFiles(prepared(files));

const ok = (data: unknown = {}) => ({ status: 200, json: { code: 0, message: "ok", request_id: "r", data } });
/** A refusal as Core answers it; the Panel may hand it on with HTTP 200. */
const refusal = (code: number, errorCode: string, status = 200) => ({
  status,
  json: { code, message: `${MARKER} ${KEY}`, request_id: "r", data: { error_code: errorCode } },
});
/** `lost`: the connection breaks; `hang`: no answer comes before the call gives up. */
type Reply = { status: number; json?: unknown; text?: string; lost?: boolean; hang?: boolean };

const ROUTES: Record<string, string> = {
  "/api/v1/meta/team/list": "team/list",
  "/api/v1/meta/team-member/list": "team-member/list",
  "/api/v1/skill/sync/list": "sync/list",
  "/api/v1/skill/sync/merge": "sync/merge",
  "/api/v1/skill/sync/send": "sync/send",
  "/api/v1/skill/sync/stop": "sync/stop",
  "/api/v1/skill/get": "get",
  "/api/v1/skill/versions": "versions",
  "/api/v1/skill/files/read": "files/read",
};

interface Folder {
  machine_id: string;
  harness: string;
  root_kind: string;
  relative_path: string;
  folder_hashes: string[];
  synced_version: number | null;
  present: boolean;
  reason: null;
  machine_name: string | null;
}

/** A Panel with one synced copy, `skl-1`, of the person `u-an`. */
function fakePanel(installId: string) {
  const version = (files: Tree, summary = ["Synced from the machine"]): Version => ({ files, hash: hashOf(files), summary, source: "machine_sync" });
  const folder = (over: Partial<Folder>): Folder => ({
    machine_id: installId,
    harness: "claude",
    root_kind: "claude_user",
    relative_path: "release-notes/SKILL.md",
    folder_hashes: [],
    synced_version: null,
    present: true,
    reason: null,
    machine_name: "WIN-07",
    ...over,
  });
  const panel = {
    calls: [] as { route: string; body: Record<string, any> }[],
    members: { "u-an": "member", "u-binh": "admin" } as Record<string, string>,
    /** The person whose key is used. */
    caller: "u-an",
    versions: new Map<number, Version>([
      [1, version(FIRST)],
      [2, version(BASE)],
      [3, version(OTHER_TREE)],
      [4, version(MINE)],
    ]),
    folders: [
      folder({ folder_hashes: [hashOf(BASE), hashOf(MINE)], synced_version: 4 }),
      folder({ machine_id: OTHER, machine_name: "MBP-02", folder_hashes: [hashOf(FIRST), hashOf(BASE), hashOf(OTHER_TREE)], synced_version: 3 }),
    ],
    override: {} as Record<string, (body: Record<string, any>) => Reply | undefined>,
    /** Core gives at most 1000 versions in one page. */
    pageSize: 1000,
    head: () => Math.max(...panel.versions.keys()),
    add: (files: Tree) => {
      const next = panel.head() + 1;
      panel.versions.set(next, version(files));
      return next;
    },
    routes: () => panel.calls.map((call) => call.route),
    bodies: (route: string) => panel.calls.filter((call) => call.route === route).map((call) => call.body),
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      const route = ROUTES[path] ?? path;
      const raw = init?.body instanceof Blob ? await init.body.text() : String(init?.body);
      const body = JSON.parse(raw) as Record<string, any>;
      panel.calls.push({ route, body });
      const reply = panel.override[route]?.(body) ?? answer(route, body);
      if (reply.lost) throw new TypeError("fetch failed");
      if (reply.hang) return new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
      return new Response(reply.text ?? JSON.stringify(reply.json), { status: reply.status });
    }) as typeof fetch,
  };

  function answer(route: string, body: Record<string, any>): Reply {
    if (route === "team/list") return ok({ items: [{ team_id: "T1", name: "Team Một", status: "active" }] });
    if (route === "team-member/list") {
      const items = Object.entries(panel.members).map(([user_id, role]) => ({ user_id, username: user_id, role }));
      return ok({ items: items.slice(body.offset ?? 0, (body.offset ?? 0) + (body.limit ?? 20)) });
    }
    if (route === "sync/list") {
      const copy = { skill_id: "skl-1", name: "release-notes", version: panel.head(), stopped: null, folders: panel.folders };
      return ok({ items: body.owner_user_id === "u-an" ? [copy] : [] });
    }
    if (route === "sync/send") return send(body);
    if (body.skill_id !== "skl-1") return refusal(40_401, "SKILL_SYNC_NOT_FOUND", 404);
    if (route === "versions") {
      const items = [...panel.versions].sort(([left], [right]) => right - left).map(([number, row]) => ({ version: number, created_at_ms: number, folder_hash: row.hash, change_source: row.source, change_summary: row.summary }));
      const offset = body.pagination?.offset ?? 0;
      return ok({ items: items.slice(offset, offset + Math.min(body.pagination?.limit ?? 50, panel.pageSize)), total: items.length });
    }
    if (route === "get" || route === "files/read") {
      const row = panel.versions.get(body.version ?? panel.head());
      if (!row) return refusal(40_401, "SKILL_NOT_FOUND", 404);
      if (route === "get") {
        const manifest = Object.keys(row.files).filter((file) => file !== "SKILL.md").map((file) => ({ path: file, is_executable: row.executable?.includes(file) ?? false }));
        return ok({ version: body.version, content: String(row.files["SKILL.md"]), manifest });
      }
      const file = row.files[body.path];
      return file === undefined ? refusal(40_401, "SKILL_NOT_FOUND", 404) : ok({ path: body.path, content: bytesOf(file).toString("base64"), encoding: "base64" });
    }
    if (route === "sync/merge") return merge(body);
    return { status: 404, json: { code: 404, message: "not found" } };
  }

  /** A used folder, as Core takes it: a hash that a version holds makes no new version and becomes the last one of the folder. */
  function send(body: Record<string, any>): Reply {
    const folder = panel.folders.find((row) => row.machine_id === body.machine_id && row.harness === body.harness && row.root_kind === body.root_kind && row.relative_path === body.relative_path);
    if (!folder || !body.files) return ok({});
    const holding = [...panel.versions].filter(([, row]) => row.hash === body.folder_hash).map(([number]) => number);
    if (holding.length === 0) holding.push(panel.add(Object.fromEntries(body.files.map((file: any) => [file.path, Buffer.from(file.content, file.encoding)]))));
    if (folder.folder_hashes.at(-1) !== body.folder_hash) folder.folder_hashes = [...folder.folder_hashes, body.folder_hash];
    folder.synced_version = Math.max(...holding);
    return ok({ answer: "have", skill_id: "skl-1" });
  }

  /** The checks of `sync/merge` in the order of the contract. */
  function merge(body: Record<string, any>): Reply {
    const keys = ["base_version", "expected_head_version", "files", "folder_hash", "merged_from", "skill_id", "team_id", "user_key"];
    if (Object.keys(body).sort().join() !== keys.join() || body.merged_from.length !== 2) return refusal(40_001, "INVALID_BODY");
    if (panel.caller !== "u-an") return refusal(40_301, "SKILL_SYNC_OWNER_REQUIRED");
    if (body.expected_head_version !== panel.head()) return refusal(40_901, "SKILL_SYNC_HEAD_MOVED");
    const files: Tree = Object.fromEntries(body.files.map((file: any) => [file.path, Buffer.from(file.content, file.encoding)]));
    if (body.folder_hash.toLowerCase() !== hashOf(files)) return refusal(40_001, "SKILL_SYNC_HASH_MISMATCH");
    if (panel.versions.get(panel.head())!.hash === body.folder_hash.toLowerCase()) return ok({ skill_id: "skl-1", version: panel.head() });
    const next = panel.add(files);
    panel.versions.get(next)!.summary = [`Merged v${body.merged_from[0]} and v${body.merged_from[1]} (base v${body.base_version})`];
    return ok({ skill_id: "skl-1", version: next });
  }

  return panel;
}

let dir = "";
let home = "";
let panel: ReturnType<typeof fakePanel>;
let store: ReturnType<typeof createStore>;
let installId = "";
let clock = 0;
const logs: string[] = [];

const skillsDir = () => join(home, ".claude", "skills");
const folderPath = () => join(skillsDir(), "release-notes");
const backupsDir = () => join(dir, "skill-backups");

async function writeTree(root: string, files: Tree) {
  for (const [path, value] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), value);
  }
}
/** Every file under a folder with its bytes, so that "nothing changed" is checked byte for byte. */
async function readTree(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const names = await readdir(root, { recursive: true }).catch(() => []);
  for (const name of names) {
    const path = join(root, name);
    if ((await stat(path)).isFile()) out[name.replaceAll("\\", "/")] = (await readFile(path)).toString("base64");
  }
  return out;
}
const encoded = (files: Tree) => Object.fromEntries(Object.entries(files).map(([path, value]) => [path, bytesOf(value).toString("base64")]));
const backups = async () => (await readdir(backupsDir()).catch(() => [])).sort();

const credential = (userId = "u-an"): CredentialFile => ({
  version: 1,
  origin: ORIGIN,
  instanceId: "inst-1",
  installId,
  keyId: "key-1",
  key: KEY,
  expiresAt: "2099-01-01T00:00:00.000Z",
  account: { userId, username: userId },
  teams: [],
  deviceName: "laptop",
  savedAt: "2026-01-01T00:00:00.000Z",
});

beforeEach(async () => {
  logs.length = 0;
  for (const method of ["log", "error", "warn"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(" ")));
  }
  dir = await realpath(await mkdtemp(join(tmpdir(), "skill-merge-")));
  home = join(dir, "home");
  store = createStore(dir);
  installId = await store.loadOrCreateInstallId();
  await store.writeCredential(credential());
  panel = fakePanel(installId);
  clock = Date.UTC(2026, 11, 25, 14, 12);
  await writeTree(folderPath(), MINE);
});
/** Every folder under `root` can be emptied again, so that the temporary folder can be removed. */
async function unlock(root: string) {
  for (const name of await readdir(root, { recursive: true }).catch(() => [])) {
    const path = join(root, name);
    if ((await lstat(path)).isDirectory()) await chmod(path, 0o700);
  }
}
/** A folder that holds a file and cannot be emptied, so that its removal fails. */
async function lock(path: string) {
  await writeTree(path, { kept: "x" });
  await chmod(path, 0o500);
}

afterEach(async () => {
  failing.swap = false;
  vi.restoreAllMocks();
  await chmod(skillsDir(), 0o700).catch(() => undefined);
  await unlock(dir);
  await rm(dir, { recursive: true, force: true });
});

function service(over: { git?: string | null; timeoutMs?: number; reportWaitMs?: number } = {}) {
  const signal = new AbortController().signal;
  const api = createInventoryApi({ signal, fetch: panel.fetch, ...(over.timeoutMs ? { timeoutMs: over.timeoutMs } : {}) });
  const readSettings = async () => ({ origin: ORIGIN, deviceName: "laptop", instanceId: "inst-1" });
  const now = () => (clock += 1000);
  // The real sync of used skills: a pull and a way back report their folder through it.
  const sync = createSkillSync({ store, readSettings, api, paths: { home, shell: "" }, env: {}, systemDirs: [], now, signal });
  return createSkillSynced({
    sync,
    ...(over.reportWaitMs ? { reportWaitMs: over.reportWaitMs } : {}),
    store,
    api,
    readSettings,
    findGit: async () => (over.git === undefined ? "git" : over.git),
    dataDir: dir,
    paths: { home, shell: "" },
    env: {},
    systemDirs: [],
    now,
  });
}

const REF = { teamId: "T1", skillId: "skl-1", mineVersion: 4, otherVersion: 3 };
const prepare = (over: Record<string, unknown> = {}, git?: string | null) => service(git === undefined ? {} : { git }).mergePrepare({ ...REF, ...over }, []) as Promise<any>;
const SKILL_AT = { path: "SKILL.md", index: 0 };
/** Prepare, then the answers of the person: this machine's line in SKILL.md and the other machine's picture. */
async function decided(over: { text?: string; take?: "mine" | "server" } = {}) {
  const made = await prepare();
  expect(made.state).toBe("ok");
  return {
    ...REF,
    baseVersion: made.baseVersion,
    expectedHeadVersion: made.expectedHeadVersion,
    treeHashes: made.treeHashes,
    results: [{ ...SKILL_AT, text: over.text ?? "make release\n" }],
    takes: [{ path: "assets/flow.png", side: over.take ?? ("server" as const) }],
  };
}
const preview = (input: unknown) => service().mergePreview(input as never) as Promise<any>;
const accept = (input: unknown) => service().mergeAccept(input as never) as Promise<any>;

const MERGED: Tree = {
  "SKILL.md": skillMd("make release\n\nnote\n\nwrite changelog\n"),
  "templates/notes.md": "## What is new\n",
  "assets/flow.png": PNG(3),
  "notes/windows.md": "Use PowerShell 7.\n",
};
const reads = () => panel.routes().filter((route) => route === "get" || route === "versions" || route === "files/read");
const writes = () => panel.routes().filter((route) => route === "sync/merge" || route === "sync/send" || route === "sync/stop");

describe("the prepare of a merge", () => {
  it("takes as base the version of the last folder hash that both lines share, and plans the three trees", async () => {
    // Version 5 holds the first content again: a later version with an older hash is not the base.
    panel.versions.set(5, { ...panel.versions.get(1)! });
    panel.folders[1]!.folder_hashes = [hashOf(BASE), hashOf(OTHER_TREE)];
    const made = await prepare();
    expect(made).toMatchObject({ state: "ok", baseVersion: 2, expectedHeadVersion: 5 });
    expect(made.treeHashes).toEqual({ base: hashOf(BASE), mine: hashOf(MINE), other: hashOf(OTHER_TREE) });
    expect(Object.fromEntries(made.files.map((file: any) => [file.path, [file.state, file.binary, file.conflicts.length]]))).toEqual({
      "SKILL.md": ["conflict", false, 1],
      "assets/flow.png": ["conflict", true, 0],
      "notes/windows.md": ["auto", false, 0],
      "templates/notes.md": ["auto", false, 0],
    });
    expect(made.files[0].conflicts[0]).toMatchObject({ mine: "make release\n", server: "npm build docker\n", base: "build\n" });
    expect(new Set(panel.bodies("get").map((body) => body.version))).toEqual(new Set([2, 3, 4]));
    expect(writes()).toEqual([]);
    expect(await readTree(folderPath())).toEqual(encoded(MINE));
  });

  it.each([
    ["the two versions are not the two lines", { mineVersion: 2 }],
    ["the other version is not the line of another folder", { otherVersion: 2 }],
  ])("refuses when %s, so two skills of one name are never merged", async (_name, over) => {
    expect(await prepare(over)).toEqual({ state: "error", code: "head_moved" });
    expect(reads()).toEqual([]);
  });

  it("refuses while the folder of this machine holds a change that is not synced", async () => {
    await writeFile(join(folderPath(), "SKILL.md"), skillMd("changed after the last sync\n"));
    expect(await prepare()).toEqual({ state: "error", code: "unsynced" });
    expect(reads()).toEqual([]);
  });

  it("refuses while the folder of this machine waits to be sent", async () => {
    const scope = { origin: canonicalOrigin(ORIGIN), userId: "u-an" };
    const row = { scope, machineId: installId, harness: "claude", rootKind: "claude_user", relativePath: "release-notes/SKILL.md", teamId: "T1", toSync: true, refusedHash: null, reported: null };
    await store.writeSkillSync({ version: 1, sessions: {}, folders: [row] });
    expect(await prepare()).toEqual({ state: "error", code: "unsynced" });
  });

  it("does not wait for another folder of this machine that is in no open workspace", async () => {
    panel.folders.push({ ...panel.folders[0]!, root_kind: "claude_project", relative_path: "ws-000000000000/release-notes/SKILL.md", folder_hashes: [hashOf(FIRST)], synced_version: 1 });
    expect(await prepare()).toMatchObject({ state: "ok" });
  });

  it("says that git is missing", async () => {
    expect(await prepare({}, null)).toEqual({ state: "error", code: "git_missing" });
  });

  it("does not guess a base that no version holds", async () => {
    panel.versions.get(2)!.hash = null;
    expect(await prepare()).toEqual({ state: "error", code: "read_failed" });
  });
});

describe("the preview of a merge", () => {
  it("shows the merged tree against each side and writes and sends nothing", async () => {
    const input = await decided();
    const shown = await preview(input);
    expect(shown).toMatchObject({ state: "ok", resultVersion: 5, files: 4 });
    expect(shown.bytes).toBe(prepared(MERGED).reduce((sum, file) => sum + file.bytes.length, 0));
    expect(shown.changes.mine.files.map((file: any) => [file.path, file.status])).toEqual([["assets/flow.png", "M"], ["templates/notes.md", "M"]]);
    expect(shown.changes.other.files.map((file: any) => [file.path, file.status])).toEqual([["SKILL.md", "M"], ["notes/windows.md", "A"]]);
    expect(writes()).toEqual([]);
    expect(await readTree(folderPath())).toEqual(encoded(MINE));
  });

  it("stops at a merged file that can hold a secret, and names its path", async () => {
    expect(await preview(await decided({ text: `token ${SECRET}\n` }))).toEqual({ state: "error", code: "secret", paths: ["SKILL.md"] });
    expect(writes()).toEqual([]);
  });

  it.each([
    ["a file of the merged tree is over the size limit of a synced skill", `${"x".repeat(5_000_001)}\n`],
    ["SKILL.md is left with no text", ""],
  ])("stops when %s", async (_name, text) => {
    // With an empty answer for the one conflict, a SKILL.md that is only that conflict holds nothing.
    if (text === "") for (const [version, body] of [[2, "a\n"], [3, "b\n"], [4, "c\n"]] as const) panel.versions.get(version)!.files = { ...panel.versions.get(version)!.files, "SKILL.md": body };
    if (text === "") await writeFile(join(folderPath(), "SKILL.md"), "c\n");
    if (text === "") {
      const hashes = [2, 3, 4].map((version) => (panel.versions.get(version)!.hash = hashOf(panel.versions.get(version)!.files)));
      panel.folders[0]!.folder_hashes = [hashes[0]!, hashes[2]!];
      panel.folders[1]!.folder_hashes = [hashes[0]!, hashes[1]!];
    }
    expect(await preview(await decided({ text }))).toEqual({ state: "error", code: "merge_failed" });
    expect(writes()).toEqual([]);
  });

  it("stops while a conflict has no answer", async () => {
    const input = await decided();
    expect(await preview({ ...input, takes: [] })).toEqual({ state: "error", code: "unresolved" });
  });
});

describe("the push of a merge", () => {
  it("makes one sync/merge call with the exact body and writes nothing on this machine", async () => {
    const before = await readTree(folderPath());
    const input = await decided();
    expect(await accept(input)).toEqual({ state: "ok", version: 5 });
    const [body, ...more] = panel.bodies("sync/merge");
    expect(more).toEqual([]);
    expect(body).toEqual({
      user_key: KEY,
      team_id: "T1",
      skill_id: "skl-1",
      expected_head_version: 4,
      merged_from: [4, 3],
      base_version: 2,
      folder_hash: hashOf(MERGED),
      files: expect.any(Array),
    });
    expect(Object.fromEntries(body!.files.map((file: any) => [file.path, Buffer.from(file.content, file.encoding).toString("base64")]))).toEqual(encoded(MERGED));
    expect(writes()).toEqual(["sync/merge"]);
    // Both merged versions and the new head are there.
    expect([...panel.versions.keys()]).toEqual([1, 2, 3, 4, 5]);
    expect(await readTree(folderPath())).toEqual(before);
    expect(await backups()).toEqual([]);
  });

  it("sends nothing when the merged tree can hold a secret", async () => {
    const input = await decided({ text: `token ${SECRET}\n` });
    expect(await accept(input)).toEqual({ state: "error", code: "secret", paths: ["SKILL.md"] });
    expect(writes()).toEqual([]);
  });

  it("says that the copy moved when no newer version holds what was pushed", async () => {
    const input = await decided();
    panel.add(FIRST);
    expect(await accept(input)).toEqual({ state: "error", code: "head_moved" });
    expect(panel.head()).toBe(5);
  });

  it("finds a push that arrived when its answer was lost", async () => {
    const input = await decided();
    panel.override["sync/merge"] = () => {
      panel.add(MERGED);
      panel.add(FIRST);
      return refusal(40_901, "SKILL_SYNC_HEAD_MOVED", 502);
    };
    expect(await accept(input)).toEqual({ state: "ok", version: 5 });
  });

  it("answers the head version when the merged files are those of the head", async () => {
    const made = await prepare();
    const input = {
      ...REF,
      baseVersion: made.baseVersion,
      expectedHeadVersion: made.expectedHeadVersion,
      treeHashes: made.treeHashes,
      results: [{ ...SKILL_AT, text: "make release\n" }],
      takes: [{ path: "assets/flow.png", side: "mine" as const }],
    };
    panel.versions.set(4, { files: MINE, hash: hashOf({ ...MINE, "templates/notes.md": "## What is new\n" }), summary: [], source: "machine_sync" });
    expect(await preview(input)).toMatchObject({ state: "ok", resultVersion: 4 });
    expect(await accept(input)).toEqual({ state: "ok", version: 4 });
  });

  it.each<[string, Reply]>([
    ["the caller is not the owner", refusal(40_301, "SKILL_SYNC_OWNER_REQUIRED")],
    ["an admin removed the copy", refusal(40_301, "SKILL_SYNC_STOPPED")],
    ["the copy is gone", refusal(40_401, "SKILL_SYNC_NOT_FOUND")],
    ["a file name is secret", refusal(40_001, "SKILL_SYNC_SECRET_FILE")],
    ["the hash does not match", refusal(40_001, "SKILL_SYNC_HASH_MISMATCH")],
    // The code of the body decides, not the status that the Panel gives it.
    ["a refusal comes with a server status", refusal(40_301, "SKILL_SYNC_STOPPED", 502)],
    ["the HTTP layer refuses the body", { status: 413, text: `<html>${MARKER} too large</html>` }],
  ])("says that the server could not be used when %s, and changes nothing here", async (_name, reply) => {
    const input = await decided();
    panel.override["sync/merge"] = () => reply;
    expect(await accept(input)).toEqual({ state: "error", code: "read_failed" });
    expect(panel.bodies("sync/merge")).toHaveLength(1);
    expect(await readTree(folderPath())).toEqual(encoded(MINE));
    expect(logs.join("\n")).not.toContain(MARKER);
  });
});

describe("a push whose answer does not come", () => {
  const push = async (reply: Reply, written: boolean, versions?: Reply) => {
    const input = await decided();
    if (versions) panel.override["versions"] = () => versions;
    panel.override["sync/merge"] = () => {
      if (written) panel.add(MERGED);
      return reply;
    };
    return service({ timeoutMs: 300 }).mergeAccept(input as never);
  };

  it.each<[string, Reply]>([
    ["the connection is lost", { status: 0, lost: true }],
    ["the call times out", { status: 0, hang: true }],
    ["a gateway answers with no answer of Core", { status: 504, text: `<html>${MARKER}</html>` }],
    ["the server fails", refusal(50_001, "INTERNAL", 502)],
  ])("finds the version of a push that arrived when %s", async (_name, reply) => {
    expect(await push(reply, true)).toEqual({ state: "ok", version: 5 });
    expect(panel.bodies("sync/merge")).toHaveLength(1);
    expect(await readTree(folderPath())).toEqual(encoded(MINE));
  });

  it.each<[string, Reply]>([
    ["the connection is lost", { status: 0, lost: true }],
    ["the call times out", { status: 0, hang: true }],
    ["the server fails", refusal(50_001, "INTERNAL", 502)],
  ])("says that it cannot tell, when %s and no version holds what was pushed", async (_name, reply) => {
    expect(await push(reply, false)).toEqual({ state: "error", code: "unknown" });
    expect(await readTree(folderPath())).toEqual(encoded(MINE));
  });

  it.each<[string, Reply]>([
    ["the connection is lost", { status: 0, lost: true }],
    ["the call times out", { status: 0, hang: true }],
  ])("says that it cannot tell, when %s and the versions cannot be read", async (_name, reply) => {
    expect(await push(reply, true, refusal(50_001, "INTERNAL", 502))).toEqual({ state: "error", code: "unknown" });
    expect(await readTree(folderPath())).toEqual(encoded(MINE));
    expect(logs.join("\n")).not.toContain(MARKER);
  });
});

const FOLDER = { harness: "claude", rootKind: "claude_user", relativePath: "release-notes/SKILL.md" };
const PULL = { teamId: "T1", skillId: "skl-1", folder: FOLDER };
const pull = () => service().pull(PULL, []) as Promise<any>;
const restore = (pulledHash: string) => service().restore({ ...PULL, pulledHash }, []) as Promise<any>;
const inBackup = (name: string) => readTree(join(backupsDir(), name, "synced-claude_user", "release-notes"));

describe("the pull of a newer version", () => {
  beforeEach(() => {
    panel.add(MERGED);
  });

  it("backs the folder up and replaces it with the head of the copy", async () => {
    const done = await pull();
    expect(done).toEqual({ state: "ok", version: 5, backup: expect.stringMatching(/^skill-backups\/release-notes-2026-12-25T/), pulledHash: hashOf(MERGED) });
    expect(await readTree(folderPath())).toEqual(encoded(MERGED));
    expect(await inBackup(done.backup.split("/")[1])).toEqual(encoded(MINE));
    expect(await readdir(skillsDir())).toEqual(["release-notes"]);
    expect(writes()).toEqual(["sync/send"]);
  });

  it("keeps the executable bit, so the folder is the version that the server holds", async () => {
    const files = { ...MERGED, "scripts/run.sh": "echo run\n" };
    const hash = hashTeamCatalogFiles(prepared(files).map((file) => ({ ...file, executable: file.path === "scripts/run.sh" })));
    panel.versions.set(5, { files, hash, summary: [], source: "machine_sync", executable: ["scripts/run.sh"] });
    expect(await pull()).toMatchObject({ state: "ok", pulledHash: hash });
    expect((await stat(join(folderPath(), "scripts", "run.sh"))).mode & 0o111).not.toBe(0);
  });

  const refused = { state: "error", code: "write_failed" };

  it.each<[string, () => string, () => string]>([
    ["the folder is a link out of the skills", folderPath, () => join(dir, "away")],
    // The scan of skills lists these two, so only the guard keeps the target from being written.
    ["the folder is a link into the own skills store of the plugin", folderPath, () => join(home, ".agent-memory", "skills", "release-notes")],
    ["the folder is a link to another folder of its own root", folderPath, () => join(skillsDir(), "kept-release-notes")],
    ["a folder above it is a link", skillsDir, () => join(dir, "away")],
  ])("replaces nothing when %s", async (_name, linked, target) => {
    await mkdir(dirname(target()), { recursive: true });
    await rename(linked(), target());
    await symlink(target(), linked(), "junction");
    const before = await readTree(target());
    expect(await pull()).toEqual(refused);
    expect(await restore(hashOf(MINE))).toEqual(refused);
    expect(await readTree(target())).toEqual(before);
    expect(await backups()).toEqual([]);
    expect((await listedCopy()).folders[0].linked).toBe(true);
  });

  it("gives the list when an open workspace is gone", async () => {
    const [own] = (await listedCopy([join(dir, "gone-workspace")])).folders;
    expect(own).toMatchObject({ synced_version: 4 });
    expect(own).not.toHaveProperty("linked");
  });

  it("does not mark a plain folder as a link", async () => {
    const [own, other] = (await listedCopy()).folders;
    expect(own).not.toHaveProperty("linked");
    expect(other).not.toHaveProperty("linked");
  });

  it("replaces nothing when a skill folder of a project is a link", async () => {
    const work = join(dir, "work");
    const own = join(work, ".claude", "skills", "release-notes");
    await writeTree(own, MINE);
    const found = await scanLocatedSkills({ paths: { home, shell: "" }, env: {}, systemDirs: [], workspaces: [work] });
    const relativePath = found.find((row) => row.skill.root_kind === "claude_project")!.skill.relative_path;
    panel.folders.push({ ...panel.folders[0]!, root_kind: "claude_project", relative_path: relativePath });
    const away = join(dir, "away");
    await rename(own, away);
    await symlink(away, own, "junction");
    const input = { ...PULL, folder: { harness: "claude", rootKind: "claude_project", relativePath } };
    expect(await service().pull(input, [work])).toEqual(refused);
    expect(await readTree(away)).toEqual(encoded(MINE));
    expect((await listedCopy([work])).folders.at(-1).linked).toBe(true);
  });

  it("acts on the named folder only, not on another folder of the copy on this machine", async () => {
    const codex = join(home, ".codex", "skills", "release-notes");
    await writeTree(codex, MINE);
    panel.folders.push({ ...panel.folders[0]!, harness: "codex", root_kind: "codex_user" });
    const done = await pull();
    expect(done.state).toBe("ok");
    expect(await readTree(codex)).toEqual(encoded(MINE));
    expect(await restore(done.pulledHash)).toEqual({ state: "ok" });
    expect(await readTree(codex)).toEqual(encoded(MINE));
  });

  it("keeps the last 3 backups of the folder and no backup that it did not make", async () => {
    // A backup of a teammate copy of the same name lives beside the pull backups.
    const foreign = join(backupsDir(), "release-notes-2020-01-01T00-00-00-000Z", "claude_user", "release-notes");
    await writeTree(foreign, FIRST);
    const made: string[] = [];
    // The server's view of the folder before a pull, to which each round goes back.
    const before = { ...panel.folders[0]! };
    for (let round = 0; round < 4; round++) {
      panel.folders[0] = { ...before };
      const done = await pull();
      made.push(done.backup.split("/")[1]);
      await rm(folderPath(), { recursive: true, force: true });
      await writeTree(folderPath(), MINE);
    }
    expect(await backups()).toEqual(["release-notes-2020-01-01T00-00-00-000Z", ...made.slice(1)]);
    expect(await readTree(foreign)).toEqual(encoded(FIRST));
  });

  it("writes nothing into a folder that changed since its last synced version", async () => {
    await writeFile(join(folderPath(), "SKILL.md"), skillMd("local work\n"));
    const before = await readTree(folderPath());
    expect(await pull()).toEqual({ state: "error", code: "changed", n: 4 });
    expect(await readTree(folderPath())).toEqual(before);
    expect(await backups()).toEqual([]);
    expect(reads()).toEqual(["versions"]);
    expect(writes()).toEqual([]);
  });

  it("restores the folder when the replace fails after the backup", async () => {
    await chmod(skillsDir(), 0o500);
    expect(await pull()).toEqual({ state: "error", code: "write_failed" });
    await chmod(skillsDir(), 0o700);
    expect(await readTree(folderPath())).toEqual(encoded(MINE));
    expect(await readdir(skillsDir())).toEqual(["release-notes"]);
  });

  it.each(["../outside.md", "/etc/outside.md", "a/../../outside.md", "a\\..\\outside.md"])("refuses the server path %s", async (path) => {
    panel.versions.get(5)!.files = { ...MERGED, [path]: "x" };
    expect(await pull()).toEqual({ state: "error", code: "read_failed" });
    expect(await readTree(folderPath())).toEqual(encoded(MINE));
  });

  it("changes nothing when a file of the version cannot be read", async () => {
    panel.override["files/read"] = () => refusal(50_001, "INTERNAL", 502);
    expect(await pull()).toEqual({ state: "error", code: "read_failed" });
    expect(await readTree(folderPath())).toEqual(encoded(MINE));
  });
});

describe("the way back", () => {
  let pulled: any;
  beforeEach(async () => {
    panel.add(MERGED);
    pulled = await pull();
  });

  it("backs the present folder up first, then brings the backup back", async () => {
    expect(await restore(pulled.pulledHash)).toEqual({ state: "ok" });
    expect(await readTree(folderPath())).toEqual(encoded(MINE));
    const [first, second] = await backups();
    expect(await inBackup(first!)).toEqual(encoded(MINE));
    expect(await inBackup(second!)).toEqual(encoded(MERGED));
    expect(writes()).toEqual(["sync/send", "sync/send"]);
  });

  it.each<[string, () => string]>([
    ["into the own skills store of the plugin", () => join(home, ".agent-memory", "skills", "release-notes")],
    ["to another folder of its own root", () => join(skillsDir(), "kept-release-notes")],
    ["out of the skills", () => join(dir, "away")],
  ])("writes nothing when the folder became a link %s after the pull", async (_name, target) => {
    await mkdir(dirname(target()), { recursive: true });
    await rename(folderPath(), target());
    await symlink(target(), folderPath(), "junction");
    const before = await backups();
    expect(await restore(pulled.pulledHash)).toEqual({ state: "error", code: "write_failed" });
    expect(await readTree(target())).toEqual(encoded(MERGED));
    expect(await backups()).toEqual(before);
  });

  it("writes nothing when the folder changed since the pull", async () => {
    await writeFile(join(folderPath(), "SKILL.md"), skillMd("edited after the pull\n"));
    const before = await readTree(folderPath());
    expect(await restore(pulled.pulledHash)).toEqual({ state: "error", code: "changed" });
    expect(await readTree(folderPath())).toEqual(before);
    expect(await backups()).toHaveLength(1);
  });

  it("puts the present folder back when the replace fails, and keeps the new backup", async () => {
    await chmod(skillsDir(), 0o500);
    expect(await restore(pulled.pulledHash)).toEqual({ state: "error", code: "write_failed" });
    await chmod(skillsDir(), 0o700);
    expect(await readTree(folderPath())).toEqual(encoded(MERGED));
    expect(await backups()).toHaveLength(2);
  });
});

describe("after the folder is swapped, a cleanup that fails", () => {
  /** Backups older than any that the calls make; the oldest cannot be removed. */
  const seed = async (count: number) => {
    for (let index = 0; index < count; index++) await writeTree(join(backupsDir(), `release-notes-2020-01-0${index + 1}T00-00-00-000Z`, "synced-claude_user", "release-notes"), FIRST);
    await chmod(join(backupsDir(), "release-notes-2020-01-01T00-00-00-000Z", "synced-claude_user", "release-notes"), 0o500);
  };
  beforeEach(() => {
    panel.add(MERGED);
  });

  it("still answers that the pull is done when the oldest backup cannot be removed", async () => {
    await seed(3);
    const done = await pull();
    expect(done).toMatchObject({ state: "ok", version: 5, pulledHash: hashOf(MERGED) });
    expect(await readTree(folderPath())).toEqual(encoded(MERGED));
    expect(await inBackup(done.backup.split("/")[1])).toEqual(encoded(MINE));
    expect(await backups()).toHaveLength(4);
  });

  it("still answers that the pull is done when the folder put aside cannot be removed", async () => {
    await lock(join(folderPath(), "node_modules"));
    const done = await pull();
    expect(done).toMatchObject({ state: "ok", version: 5, pulledHash: hashOf(MERGED) });
    expect(await readTree(folderPath())).toEqual(encoded({ ...MERGED, "node_modules/kept": "x" }));
    expect(await inBackup(done.backup.split("/")[1])).toEqual(encoded({ ...MINE, "node_modules/kept": "x" }));
  });

  it("still answers that the way back is done when the oldest backup cannot be removed", async () => {
    const pulled = await pull();
    await seed(2);
    expect(await restore(pulled.pulledHash)).toEqual({ state: "ok" });
    expect(await readTree(folderPath())).toEqual(encoded(MINE));
    expect(await backups()).toHaveLength(4);
  });

  it("still answers that the way back is done when the folder put aside cannot be removed", async () => {
    const pulled = await pull();
    await lock(join(folderPath(), "node_modules"));
    expect(await restore(pulled.pulledHash)).toEqual({ state: "ok" });
    expect(await readTree(folderPath())).toEqual(encoded({ ...MINE, "node_modules/kept": "x" }));
    expect(await backups()).toHaveLength(2);
  });
});

describe("a swap that fails with the old folder kept away", () => {
  beforeEach(() => {
    panel.add(MERGED);
  });

  it("does not say that nothing was lost, when a pull leaves the folder missing", async () => {
    failing.swap = true;
    expect(await pull()).toEqual({ state: "error", code: "unknown" });
    expect(await readTree(folderPath())).toEqual({});
    expect(await inBackup((await backups())[0]!)).toEqual(encoded(MINE));
  });

  it("does not say that nothing was lost, when a way back leaves the folder missing", async () => {
    const pulled = await pull();
    failing.swap = true;
    expect(await restore(pulled.pulledHash)).toEqual({ state: "error", code: "unknown" });
    expect(await readTree(folderPath())).toEqual({});
    expect(await backups()).toHaveLength(2);
  });
});

/** Files that a sync leaves out: a dotenv file, a key and an installed package. */
const UNSENT: Tree = { ".env": "UNSENT_TOKEN=keep-me\n", "certs/unsent-name.pem": "unsent-pem-body\n", "node_modules/pkg/index.js": "module.exports = 1;\n", ".git-credentials": "unsent-login-line\n" };

describe("the files that a sync never sends", () => {
  beforeEach(async () => {
    panel.add(MERGED);
    await writeTree(folderPath(), UNSENT);
  });

  it("stay in the folder through a pull, a link as a link, and do not count in its hash", async () => {
    await symlink("SKILL.md", join(folderPath(), "latest"));
    const done = await pull();
    expect(done).toMatchObject({ state: "ok", pulledHash: hashOf(MERGED) });
    expect(await readTree(folderPath())).toEqual(encoded({ ...MERGED, ...UNSENT, latest: MERGED["SKILL.md"]! }));
    expect((await lstat(join(folderPath(), "latest"))).isSymbolicLink()).toBe(true);
  });

  it.each<[string, Tree, () => Promise<unknown>]>([
    ["is a file of the new version", { "certs/unsent-name.pem": "from the version\n" }, async () => undefined],
    ["holds a file of the new version", { "node_modules/pkg/other.js": "from the version\n" }, async () => undefined],
    ["lies inside a file of the new version", { "node_modules/pkg": "a file where the folder has a folder\n" }, async () => undefined],
    ["differs from a file of the new version by the case of its letters only", { "Certs/Unsent-Name.PEM": "from the version\n" }, async () => undefined],
    ["is a link at a path of the new version", { "docs/latest.md": "from the version\n" }, async () => {
      await mkdir(join(folderPath(), "docs"), { recursive: true });
      await symlink("../SKILL.md", join(folderPath(), "docs", "latest.md"));
    }],
  ])("refuse the pull, with no write, when a path that is never sent %s", async (_name, extra, arrange) => {
    await arrange();
    const files = { ...MERGED, ...extra };
    panel.versions.get(5)!.files = files;
    panel.versions.get(5)!.hash = hashOf(files);
    const before = await readTree(folderPath());
    expect(await pull()).toEqual({ state: "error", code: "write_failed" });
    expect(await readTree(folderPath())).toEqual(before);
    expect(await backups()).toEqual([]);
    expect(panel.bodies("sync/send")).toEqual([]);
  });

  it("stay through a way back as they are now, where the backup holds another one", async () => {
    await writeTree(folderPath(), { ".DS_Store": "finder\n" });
    const pulled = await pull();
    await writeTree(folderPath(), { ".env": "edited after the pull\n", ".env.local": "added after the pull\n" });
    expect(await restore(pulled.pulledHash)).toEqual({ state: "ok" });
    expect(await readTree(folderPath())).toEqual(encoded({ ...MINE, ...UNSENT, ".DS_Store": "finder\n", ".env": "edited after the pull\n", ".env.local": "added after the pull\n" }));
  });

  it("stay through a way back with the links inside a package as they are now", async () => {
    const bin = join(folderPath(), "node_modules", ".bin");
    await mkdir(bin, { recursive: true });
    await symlink("../pkg/index.js", join(bin, "run"));
    await symlink("../pkg/gone.js", join(bin, "dangling"));
    const pulled = await pull();
    await rm(join(bin, "run"));
    await symlink("../pkg/other.js", join(bin, "run"));
    expect(await restore(pulled.pulledHash)).toEqual({ state: "ok" });
    expect(await readlink(join(bin, "run"))).toBe("../pkg/other.js");
    expect(await readlink(join(bin, "dangling"))).toBe("../pkg/gone.js");
  });

  it.each<[string, string, () => Promise<unknown>]>([
    ["is at the path of a file of the backup", "docs/old.md", () => symlink("../SKILL.md", join(folderPath(), "docs", "old.md"))],
    ["lies inside a file of the backup", "docs/old.md", () => writeTree(folderPath(), { "docs/old.md/.env": "never sent\n" })],
    ["holds a file of the backup", "vendor/lib.js", () => symlink("docs", join(folderPath(), "vendor"))],
  ])("refuse the way back, with no write, when a path that is never sent %s", async (_name, only, arrange) => {
    // Version 4, and the folder that holds it, have one file that the newest version does not have.
    const before = { ...MINE, [only]: "only before the pull\n" };
    panel.versions.set(4, { ...panel.versions.get(4)!, files: before, hash: hashOf(before) });
    panel.folders[0]!.folder_hashes = [hashOf(BASE), hashOf(before)];
    await writeTree(folderPath(), before);
    const pulled = await pull();
    // The newest version has no such file, so the pull removed it with its folder empty.
    await rm(join(folderPath(), only.split("/")[0]!), { recursive: true, force: true });
    await mkdir(join(folderPath(), "docs"), { recursive: true });
    await arrange();
    const kept = await readTree(folderPath());
    const made = await backups();
    const sent = panel.bodies("sync/send").length;
    expect(await restore(pulled.pulledHash)).toEqual({ state: "error", code: "write_failed" });
    expect(await readTree(folderPath())).toEqual(kept);
    expect(await backups()).toEqual(made);
    expect(panel.bodies("sync/send")).toHaveLength(sent);
  });

  it("stay, with the whole old folder, when the pull fails before the swap, and no log names them", async () => {
    await chmod(skillsDir(), 0o500);
    expect(await pull()).toEqual({ state: "error", code: "write_failed" });
    await chmod(skillsDir(), 0o700);
    expect(await readTree(folderPath())).toEqual(encoded({ ...MINE, ...UNSENT }));
    const done = await pull();
    await restore(done.pulledHash);
    for (const hidden of ["unsent-name", "UNSENT_TOKEN", "unsent-pem-body", "module.exports"]) expect(logs.join("\n")).not.toContain(hidden);
  });
});

/** The row of this machine as the screen would draw it from the list. */
async function ownRow() {
  const result = (await service().list({ ownerUserId: "u-an" }, [])) as any;
  return syncedRows(result.teams[0].items, { machineId: installId, isAdmin: false, toSync: result.toSync, label: (machine) => machine.id }).find(
    (row) => row.machine?.own,
  )!;
}
const sends = () => panel.bodies("sync/send");

describe("the report of a folder after a pull and a way back", () => {
  // The head is the merge of both lines, as after a push.
  beforeEach(() => {
    panel.versions.get(panel.add(MERGED))!.summary = ["Merged v4 and v3 (base v2)"];
  });

  it("is sent once after a pull, so that the list shows the folder at the head with no new version", async () => {
    expect(await pull()).toMatchObject({ state: "ok" });
    expect(sends()).toHaveLength(1);
    expect(sends()[0]).toMatchObject({ user_key: KEY, team_id: "T1", machine_id: installId, harness: "claude", root_kind: "claude_user", relative_path: "release-notes/SKILL.md", folder_hash: hashOf(MERGED) });
    expect(await ownRow()).toMatchObject({ state: { kind: "same" }, server: { n: 5 }, pull: null });
    expect([...panel.versions.keys()]).toEqual([1, 2, 3, 4, 5]);
  });

  it("changes no answer when it fails, and a second press writes nothing, reports again and answers success", async () => {
    panel.override["sync/send"] = () => refusal(50_001, "INTERNAL", 502);
    const first = await pull();
    expect(first).toMatchObject({ state: "ok", version: 5 });
    expect((await ownRow()).pull).not.toBeNull();
    delete panel.override["sync/send"];
    const before = await readTree(folderPath());
    expect(await pull()).toEqual({ state: "ok", version: 5, pulledHash: hashOf(MERGED) });
    expect(await readTree(folderPath())).toEqual(before);
    expect(await backups()).toHaveLength(1);
    expect(sends()).toHaveLength(2);
    expect(await ownRow()).toMatchObject({ state: { kind: "same" } });
  });

  it.each([
    ["the server knows the folder at the head", async () => void (await pull())],
    ["only the folder holds it", async () => {
      await rm(folderPath(), { recursive: true, force: true });
      await writeTree(folderPath(), MERGED);
    }],
  ])("writes nothing into a folder that already holds the head, when %s", async (_name, arrive) => {
    await arrive();
    const kept = await backups();
    const sent = sends().length;
    expect(await pull()).toEqual({ state: "ok", version: 5, pulledHash: hashOf(MERGED) });
    expect(await readTree(folderPath())).toEqual(encoded(MERGED));
    expect(await backups()).toEqual(kept);
    expect(sends()).toHaveLength(sent + 1);
  });

  it("is sent once after a way back, and the list shows the earlier version, not the head", async () => {
    const pulled = await pull();
    expect(await restore(pulled.pulledHash)).toEqual({ state: "ok" });
    expect(sends()).toHaveLength(2);
    expect(sends()[1]).toMatchObject({ folder_hash: hashOf(MINE) });
    expect(await ownRow()).toMatchObject({ state: { kind: "old", n: 4 }, server: { n: 5 } });
    expect(panel.head()).toBe(5);
    expect([...panel.versions.keys()]).toEqual([1, 2, 3, 4, 5]);
  });

  it("does not hold the answer for a send that gets no answer, so that the screen still gets the success", async () => {
    panel.override["sync/send"] = () => ({ status: 0, hang: true });
    const synced = service({ timeoutMs: 1500, reportWaitMs: 100 });
    const started = Date.now();
    expect(await synced.pull(PULL, [])).toMatchObject({ state: "ok", version: 5 });
    expect(Date.now() - started).toBeLessThan(1000);
    // The send ends on its own time.
    await new Promise((resolve) => setTimeout(resolve, 1600));
  });

  it("changes no answer of a way back when it fails", async () => {
    const pulled = await pull();
    panel.override["sync/send"] = () => ({ status: 0, lost: true });
    expect(await restore(pulled.pulledHash)).toEqual({ state: "ok" });
    expect(await readTree(folderPath())).toEqual(encoded(MINE));
  });
});

/** The row of the other machine, as that machine would draw it from the list. */
async function otherRow() {
  const result = (await service().list({ ownerUserId: "u-an" }, [])) as any;
  return syncedRows(result.teams[0].items, { machineId: OTHER, isAdmin: false, toSync: [], label: (machine) => machine.id }).find((row) => row.machine?.own)!;
}
/** The next use of the skill on this machine, which sends the folder through the real sync. */
async function use() {
  const signal = new AbortController().signal;
  const api = createInventoryApi({ signal, fetch: panel.fetch });
  const readSettings = async () => ({ origin: ORIGIN, deviceName: "laptop", instanceId: "inst-1" });
  const sync = createSkillSync({ store, readSettings, api, paths: { home, shell: "" }, env: {}, systemDirs: [], now: () => (clock += 1000), signal });
  const scope = { origin: canonicalOrigin(ORIGIN), userId: "u-an" };
  await sync.afterUse({ send: [{ scope, machineId: installId, harness: "claude", rootKind: "claude_user", relativePath: "release-notes/SKILL.md", teamId: "T1" }] }, []);
  await sync.idle();
}
async function editAndUse() {
  await writeFile(join(folderPath(), "SKILL.md"), skillMd("an edit on top of the content here\n"));
  await use();
}

describe("the other machine, after the head is no longer the merge", () => {
  beforeEach(() => {
    panel.versions.get(panel.add(MERGED))!.summary = ["Merged v4 and v3 (base v2)"];
  });
  const diverged = { state: { kind: "diverged" }, pull: null };

  it("shows two changed machines after an honest edit on top of the merge", async () => {
    await pull();
    await editAndUse();
    expect(panel.head()).toBe(6);
    expect(await otherRow()).toMatchObject(diverged);
  });

  it.each([["arrives", false], ["does not arrive", true]])("shows two changed machines after a way back and an edit, when the report of the way back %s", async (_name, lost) => {
    const pulled = await pull();
    if (lost) panel.override["sync/send"] = () => refusal(50_001, "INTERNAL", 502);
    await restore(pulled.pulledHash);
    delete panel.override["sync/send"];
    await editAndUse();
    expect(panel.head()).toBe(6);
    expect(await otherRow()).toMatchObject(diverged);
  });

  it("shows two changed machines after a revert by hand and an edit", async () => {
    await pull();
    await rm(folderPath(), { recursive: true, force: true });
    await writeTree(folderPath(), MINE);
    await use();
    // The old content makes no version: the head is still the merge.
    expect(panel.head()).toBe(5);
    await editAndUse();
    expect(panel.head()).toBe(6);
    expect(await otherRow()).toMatchObject(diverged);
  });

  // The known limit: the history of this machine holds the content of the other one, and nothing tells that it went back.
  it("still offers the newest version to a machine that took the merge, after another one went back and edited", async () => {
    const pulled = await pull();
    panel.folders[1]!.folder_hashes.push(hashOf(MERGED));
    panel.folders[1]!.synced_version = 5;
    await restore(pulled.pulledHash);
    await editAndUse();
    expect(await otherRow()).toMatchObject({ state: { kind: "old", n: 5 }, server: { n: 6 }, pull: { version: 6 } });
  });
});

describe("only the owner", () => {
  const everyCall = async () => {
    const synced = service();
    const merge = { ...REF, baseVersion: 2, expectedHeadVersion: 4, treeHashes: { base: hashOf(BASE), mine: hashOf(MINE), other: hashOf(OTHER_TREE) }, results: [], takes: [] };
    return [
      await synced.mergePrepare(REF, []),
      await synced.mergePreview(merge),
      await synced.mergeAccept(merge),
      await synced.pull(PULL, []),
      await synced.restore({ ...PULL, pulledHash: hashOf(MINE) }, []),
    ];
  };

  it.each(["admin", "member"])("refuses a team %s who is not the owner, with no read of the copy, no write and no send", async (role) => {
    panel.add(MERGED);
    panel.members["u-binh"] = role;
    panel.caller = "u-binh";
    await store.writeCredential(credential("u-binh"));
    expect(await everyCall()).toEqual(Array(5).fill({ state: "error", code: "not_owner" }));
    // The one read is the caller's own list, which does not hold the copy.
    expect(new Set(panel.bodies("sync/list").map((body) => body.owner_user_id))).toEqual(new Set(["u-binh"]));
    expect(reads()).toEqual([]);
    expect(writes()).toEqual([]);
    expect(await readTree(folderPath())).toEqual(encoded(MINE));
    expect(await backups()).toEqual([]);
  });
});

describe("the logs of the merge, the pull and the way back", () => {
  it("hold no file content, key, secret or server text, also on refusals and outages", async () => {
    const input = await decided();
    await preview(input);
    await accept(await decided({ text: `token ${SECRET}\n` }));
    panel.override["sync/merge"] = () => refusal(40_001, "SKILL_SYNC_HASH_MISMATCH");
    await accept(input);
    panel.add(MERGED);
    panel.override["files/read"] = () => ({ status: 502, text: `${MARKER} ${SECRET}` });
    await pull();
    panel.override["versions"] = () => refusal(50_001, "INTERNAL", 502);
    await prepare();
    panel.override = {};
    await chmod(skillsDir(), 0o500);
    await pull();
    await chmod(skillsDir(), 0o700);
    const done = await pull();
    await restore(done.pulledHash);
    expect(logs.length).toBeGreaterThan(0);
    for (const secretText of [KEY, SECRET, MARKER, "make release", "npm build docker", "PowerShell", home]) expect(logs.join("\n")).not.toContain(secretText);
  });
});

const merged = (summary: string, source: string | null = "machine_sync"): Version => ({ files: MERGED, hash: hashOf(MERGED), summary: [summary], source });
const listedCopy = async (workspaces: readonly string[] = []) => {
  const result = (await service().list({ ownerUserId: "u-an" }, workspaces)) as any;
  return result.teams[0].items[0];
};

describe("the merges that the own list carries", () => {
  it.each(["Merged v4 and v3 (base v2)", "Merged v4 and v3"])("takes the two versions from the summary %s of a version that a sync or a merge made", async (summary) => {
    panel.versions.set(5, merged(summary));
    expect((await listedCopy()).merges).toEqual([{ version: 5, from: [4, 3] }]);
  });

  it.each<[string, string, string | null]>([
    ["is another text", "Merged v4 with v3", "machine_sync"],
    ["holds more than the merge", "Merged v4 and v3 (base v2) by hand", "machine_sync"],
    ["comes from another source", "Merged v4 and v3", "manual"],
    ["has no source", "Merged v4 and v3", null],
  ])("takes no merge from a version whose summary %s", async (_name, summary, source) => {
    panel.versions.set(5, merged(summary, source));
    expect(await listedCopy()).not.toHaveProperty("merges");
  });

  it("takes no merge when the versions cannot be read", async () => {
    panel.versions.set(5, merged("Merged v4 and v3"));
    panel.override["versions"] = () => refusal(50_001, "INTERNAL", 502);
    expect(await listedCopy()).not.toHaveProperty("merges");
  });

  it("reads every page down to the lowest version of a folder", async () => {
    panel.pageSize = 2;
    panel.versions.set(5, merged("Merged v4 and v3"));
    for (const number of [6, 7, 8]) panel.versions.set(number, merged(`Merged v${number - 1} and v1`));
    expect((await listedCopy()).merges.map((merge: any) => merge.version)).toEqual([5, 6, 7, 8]);
    expect(panel.bodies("versions").map((body) => body.pagination.offset)).toEqual([0, 2, 4]);
  });

  const later = (number: number): Tree => ({ ...MERGED, "SKILL.md": skillMd(`later ${number}\n`) });
  /** This machine takes version 5, then sends a change for each version up to `head`. */
  function tookThenSent(head: number) {
    const own = panel.folders[0]!;
    own.folder_hashes = [...own.folder_hashes, hashOf(MERGED)];
    for (let number = 6; number <= head; number++) {
      panel.versions.set(number, { files: later(number), hash: hashOf(later(number)), summary: [], source: "machine_sync" });
      own.folder_hashes.push(hashOf(later(number)));
      own.synced_version = number;
    }
  }
  /** This machine sends a change without version 5, so version 6 lacks what the other machine changed. */
  function sentWithoutTaking() {
    const own = panel.folders[0]!;
    panel.versions.set(6, { files: later(6), hash: hashOf(later(6)), summary: [], source: "machine_sync" });
    own.folder_hashes = [...own.folder_hashes, hashOf(later(6))];
    own.synced_version = 6;
  }

  it("does not count a merge that the head no longer holds, and merges the line that was left behind", async () => {
    panel.versions.set(5, merged("Merged v4 and v3 (base v2)"));
    sentWithoutTaking();
    expect(await listedCopy()).not.toHaveProperty("merges");
    await writeTree(folderPath(), later(6));
    expect(await prepare({ mineVersion: 6, otherVersion: 3 })).toMatchObject({ state: "ok", baseVersion: 2, expectedHeadVersion: 6 });
  });

  it("does not count a merge whose taker changed the folder before the server saw it there", async () => {
    panel.versions.set(5, merged("Merged v4 and v3 (base v2)"));
    // The report of the pull does not arrive.
    panel.override["sync/send"] = () => refusal(50_001, "INTERNAL", 502);
    expect(await service().pull(PULL, [])).toMatchObject({ state: "ok", version: 5 });
    // The next sync sends the changed content only, so the server never sees that the folder had 5.
    sentWithoutTaking();
    expect(await listedCopy()).not.toHaveProperty("merges");
  });

  it("counts the merges that the head reaches through merges only", async () => {
    panel.versions.set(5, merged("Merged v4 and v3"));
    panel.versions.set(6, merged("Merged v5 and v1"));
    expect((await listedCopy()).merges).toEqual([{ version: 5, from: [4, 3] }, { version: 6, from: [5, 1] }]);
  });

  it("counts no merge below a version that is no merge", async () => {
    panel.versions.set(5, merged("Merged v4 and v3"));
    tookThenSent(6);
    panel.versions.set(7, merged("Merged v6 and v1"));
    expect((await listedCopy()).merges).toEqual([{ version: 7, from: [6, 1] }]);
  });

  it("says when the head was made, for the row of a folder that is behind", async () => {
    panel.versions.set(5, merged("Merged v4 and v3"));
    // The fake server gives the version number as its time.
    expect(await listedCopy()).toMatchObject({ head_at_ms: 5 });
    panel.override["versions"] = () => refusal(50_001, "INTERNAL", 502);
    expect(await listedCopy()).not.toHaveProperty("head_at_ms");
  });

  it("reads no versions of a copy that no folder is behind", async () => {
    panel.folders.pop();
    await listedCopy();
    expect(panel.routes()).not.toContain("versions");
  });

  it("does not merge again two versions that a later version already merged", async () => {
    panel.versions.set(5, merged("Merged v4 and v3 (base v2)"));
    expect(await prepare()).toEqual({ state: "error", code: "head_moved" });
    expect(panel.routes()).not.toContain("get");
  });
});
