/**
 * The server side of a suggestion for a personal skill: the list, the approval that writes SKILL.md, the way back and
 * the rejection. The client code runs as it is, against a fake Panel, with real folders in a temporary home.
 */
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { syncedRows } from "../client/skill-hub-view";
import { createInventoryApi } from "../server/inventory-api";
import { createSkillSync } from "../server/skill-sync";
import { createSkillSynced } from "../server/skill-synced";
import { createStore, type CredentialFile } from "../server/store";
import { hashTeamCatalogFiles } from "../server/team-catalog";
import { ImprovementApply, ImprovementRejectInput, SyncedList, type SyncedItem } from "../shared/skill-synced";
import { SYNC_MAX_FILE_BYTES } from "../shared/skill-sync";

/**
 * Each hook runs once, while set, at one moment of an approval: `backup` just after a folder is copied into the
 * backups, `rename` directly before a file takes the place of SKILL.md, `renamed` directly after it, and `checked`
 * just after the hash of the folder was taken with the new file already written beside it.
 */
const during = vi.hoisted(() => ({
  backup: null as null | (() => Promise<unknown>),
  rename: null as null | (() => Promise<unknown>),
  renamed: null as null | (() => Promise<unknown>),
  checked: null as null | (() => Promise<unknown>),
}));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const run = async (name: keyof typeof during) => {
    const job = during[name];
    during[name] = null;
    await job?.();
  };
  return {
    ...real,
    rename: async (...args: Parameters<typeof real.rename>) => {
      const skill = String(args[1]).endsWith("SKILL.md");
      if (skill) await run("rename");
      await real.rename(...args);
      if (skill) await run("renamed");
    },
    readFile: (async (...args: Parameters<typeof real.readFile>) => {
      const out = await real.readFile(...args);
      const path = String(args[0]);
      if (during.checked && path.endsWith("SKILL.md") && (await real.readdir(dirname(dirname(path)))).some((name) => name.endsWith(".tmp"))) await run("checked");
      return out;
    }) as typeof real.readFile,
    cp: async (...args: Parameters<typeof real.cp>) => {
      await real.cp(...args);
      const edit = during.backup;
      if (edit && String(args[1]).includes("skill-backups")) {
        during.backup = null;
        await edit();
      }
    },
  };
});

const ORIGIN = "https://panel.example";
const KEY = "fake-improve-key";

type Tree = Record<string, string>;

const skillMd = (body: string) => `---\nname: release-notes\ndescription: Notes of a release.\n---\n\n${body}`;
const OLD_TEXT = skillMd("1. Run the tests\n2. Build: npm run build:image\n3. Tag\n");
const NEW_TEXT = skillMd("1. Run the tests\n2. Build: npm run image:build\n3. Tag\n");
const NOTES = "## Changes\n";
const FOLDER_FILES: Tree = { "SKILL.md": OLD_TEXT, "templates/notes.md": NOTES };

const prepared = (files: Tree) => Object.entries(files).map(([path, value]) => ({ path, bytes: Buffer.from(value), executable: false }));
const hashOf = (files: Tree) => hashTeamCatalogFiles(prepared(files));

const ok = (data: unknown = {}) => ({ status: 200, json: { code: 0, message: "ok", request_id: "r", data } });
type Reply = { status: number; json: unknown; lost?: boolean };

const suggestion = (over: Record<string, unknown> = {}) => ({
  proposal_id: "p1",
  skill_id: "skl-1",
  name: "release-notes",
  base_version: 2,
  can_decide: true,
  old_content: OLD_TEXT,
  new_content: NEW_TEXT,
  reason: "Lệnh build cũ không còn nữa.",
  kind: "outdated_command",
  created_at_ms: 1_767_000_000_000,
  numbers: { sessions: 3, uses: 4, judged: 9 },
  uses: [{ at_ms: 1_767_000_000_000, tool: "claude", task: "Release 1.4", goal: "no", follow: "broken", corrected: false, step: "2. Build", problem: "No such command.", note: "Stopped there.", message_id: null }],
  good_uses: [{ at_ms: 1_766_000_000_000, tool: "codex", task: "Release 1.3" }],
  protected_fields: [],
  ...over,
});

interface Folder {
  machine_id: string;
  harness: string;
  root_kind: string;
  relative_path: string;
  folder_hashes: string[];
  synced_version: number | null;
  present: boolean;
  reason: null;
  machine_name: string;
}

function fakePanel(installId: string) {
  const folder = (over: Partial<Folder> = {}): Folder => ({
    machine_id: installId,
    harness: "claude",
    root_kind: "claude_user",
    relative_path: "release-notes/SKILL.md",
    folder_hashes: [hashOf(FOLDER_FILES)],
    synced_version: 2,
    present: true,
    reason: null,
    machine_name: "LAPTOP-01",
    ...over,
  });
  const panel = {
    calls: [] as { route: string; body: Record<string, any> }[],
    members: { "u-an": "member", "u-binh": "admin", "u-chi": "member" } as Record<string, string>,
    caller: "u-an",
    /** The hash of the folder of each version of the copy. */
    versions: new Map<number, string>([
      [1, "0".repeat(64)],
      [2, hashOf(FOLDER_FILES)],
    ]),
    /** SKILL.md of each version that a pull reads; the other file is the same in every version. */
    texts: new Map<number, string>([[2, OLD_TEXT]]),
    folder,
    folders: [folder()],
    suggestions: [suggestion()] as Record<string, unknown>[],
    /** While set, the server takes no used folder. */
    offline: false,
    override: {} as Record<string, (body: Record<string, any>) => Reply | undefined>,
    head: () => Math.max(...panel.versions.keys()),
    routes: () => panel.calls.map((call) => call.route),
    bodies: (route: string) => panel.calls.filter((call) => call.route === route).map((call) => call.body),
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      const route = new URL(String(url)).pathname.replace(/^\/api\/v1\/(meta|skill)\//, "");
      const raw = init?.body instanceof Blob ? await init.body.text() : String(init?.body);
      const body = JSON.parse(raw) as Record<string, any>;
      panel.calls.push({ route, body });
      const reply = panel.override[route]?.(body) ?? answer(route, body);
      if (reply.lost) throw new TypeError("fetch failed");
      return new Response(JSON.stringify(reply.json), { status: reply.status });
    }) as typeof fetch,
  };

  function answer(route: string, body: Record<string, any>): Reply {
    if (route === "team/list") return ok({ items: [{ team_id: "T1", name: "Team One", status: "active" }] });
    if (route === "team-member/list") {
      const items = Object.entries(panel.members).map(([user_id, role]) => ({ user_id, username: user_id, role }));
      return ok({ items: items.slice(body.offset ?? 0, (body.offset ?? 0) + (body.limit ?? 20)) });
    }
    if (route === "sync/list") {
      const copy = { skill_id: "skl-1", name: "release-notes", version: panel.head(), stopped: null, folders: panel.folders };
      return ok({ items: body.owner_user_id === "u-an" ? [copy] : [] });
    }
    if (route === "improvements/list") {
      const items = body.owner_user_id === "u-an" ? panel.suggestions : [];
      return ok({ items: items.map((row) => ({ ...row, can_decide: panel.caller === "u-an" })) });
    }
    if (route === "proposals/reject") {
      panel.suggestions = panel.suggestions.filter((row) => row.proposal_id !== body.proposal_id);
      return ok({});
    }
    if (route === "sync/send") return send(body);
    if (route === "get") return ok({ content: panel.texts.get(body.version)!, manifest: [{ path: "templates/notes.md", is_executable: false }] });
    if (route === "files/read") return ok({ content: Buffer.from(NOTES).toString("base64"), encoding: "base64" });
    if (route === "versions") {
      const items = [...panel.versions].reverse().map(([version, folder_hash]) => ({ version, created_at_ms: version, folder_hash }));
      return ok({ items, total: items.length });
    }
    return { status: 404, json: { code: 404, message: "not found" } };
  }

  /** As Core takes a used folder: new content is a new version, and the suggestion with this text is then closed. */
  function send(body: Record<string, any>): Reply {
    if (panel.offline) return { status: 502, json: { code: 50_001, message: "down" } };
    const row = panel.folders.find((item) => item.machine_id === body.machine_id && item.harness === body.harness && item.relative_path === body.relative_path);
    if (!row || !body.files) return ok({});
    let version = [...panel.versions].find(([, hash]) => hash === body.folder_hash)?.[0];
    if (version === undefined) {
      const sent = body.files.find((file: any) => file.path === "SKILL.md");
      const text = Buffer.from(sent.content, sent.encoding).toString("utf8");
      const base = panel.head();
      version = base + 1;
      panel.versions.set(version, body.folder_hash);
      panel.texts.set(version, text);
      panel.suggestions = panel.suggestions.filter((item) => !(item.base_version === base && item.new_content === text));
    }
    if (row.folder_hashes.at(-1) !== body.folder_hash) row.folder_hashes = [...row.folder_hashes, body.folder_hash];
    row.synced_version = version;
    return ok({ answer: "have", skill_id: "skl-1" });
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
const codexPath = () => join(home, ".codex", "skills", "release-notes");
const backupsDir = () => join(dir, "skill-backups");

async function writeTree(root: string, files: Tree) {
  for (const [path, value] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), value);
  }
}
/** Every file with its bytes and mode bits, so that "nothing changed" is checked byte for byte. */
async function readTree(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of await readdir(root, { recursive: true }).catch(() => [])) {
    const path = join(root, name);
    const info = await stat(path);
    if (info.isFile()) out[name.replaceAll("\\", "/")] = `${(info.mode & 0o777).toString(8)} ${(await readFile(path)).toString("base64")}`;
  }
  return out;
}
const backups = async () => (await readdir(backupsDir()).catch(() => [])).sort();

const credential = (userId: string, expiresAt = "2099-01-01T00:00:00.000Z"): CredentialFile => ({
  version: 1,
  origin: ORIGIN,
  instanceId: "inst-1",
  installId,
  keyId: "key-1",
  key: KEY,
  expiresAt,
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
  dir = await realpath(await mkdtemp(join(tmpdir(), "skill-improve-")));
  home = join(dir, "home");
  store = createStore(dir);
  installId = await store.loadOrCreateInstallId();
  await store.writeCredential(credential("u-an"));
  panel = fakePanel(installId);
  clock = Date.UTC(2026, 11, 31, 8, 0);
  await writeTree(folderPath(), FOLDER_FILES);
});

async function unlock(root: string) {
  for (const name of await readdir(root, { recursive: true }).catch(() => [])) {
    const path = join(root, name);
    const info = await lstat(path);
    if (info.isDirectory()) await chmod(path, 0o700);
    else if (info.isFile()) await chmod(path, 0o600);
  }
}

afterEach(async () => {
  during.backup = during.rename = during.renamed = during.checked = null;
  vi.restoreAllMocks();
  await unlock(dir);
  await rm(dir, { recursive: true, force: true });
});

function service(over: { git?: string | null } = {}) {
  const signal = new AbortController().signal;
  const api = createInventoryApi({ signal, fetch: panel.fetch });
  const readSettings = async () => ({ origin: ORIGIN, deviceName: "laptop", instanceId: "inst-1" });
  const now = () => (clock += 1000);
  // The real sync of used skills: an approval and a way back report their folder through it.
  const sync = createSkillSync({ store, readSettings, api, paths: { home, shell: "" }, env: {}, systemDirs: [], now, signal });
  return createSkillSynced({
    sync,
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

const INPUT = { teamId: "T1", skillId: "skl-1", proposalId: "p1" };
const FOLDER = { harness: "claude", rootKind: "claude_user", relativePath: "release-notes/SKILL.md" };
const CODEX = { harness: "codex", rootKind: "codex_user", relativePath: "release-notes/SKILL.md" };
const approve = () => service().applyImprovement(INPUT, []);
const written = (result: ImprovementApply) => {
  if (result.state !== "ok") throw new Error(result.code);
  return result.folders;
};
const restore = (folder: typeof FOLDER, pulledHash: string) => service().restore({ teamId: "T1", skillId: "skl-1", folder, pulledHash }, []);
const listed = async (owner = "u-an", over: { git?: string | null } = {}) => {
  const result = SyncedList.parse(await service(over).list({ ownerUserId: owner }, []));
  if (result.state !== "connected") throw new Error(result.state);
  return result.teams[0]!;
};

describe("the list of suggestions", () => {
  it("comes with the synced copies, with the change as a diff and no file text", async () => {
    const [found] = (await listed()).improvements!;
    expect(found).toMatchObject({ proposal_id: "p1", base_version: 2, can_decide: true, numbers: { sessions: 3, uses: 4, judged: 9 } });
    expect(found!.uses[0]).toMatchObject({ goal: "no", follow: "broken", corrected: false, step: "2. Build" });
    expect(found!.changes!.totals).toMatchObject({ files: 1, added: 1, removed: 1 });
    expect(found!.changes!.files[0]).toMatchObject({ path: "SKILL.md", status: "M" });
    expect(found).not.toHaveProperty("old_content");
    expect(found).not.toHaveProperty("new_content");
    expect(panel.bodies("improvements/list")).toEqual([{ user_key: KEY, team_id: "T1", owner_user_id: "u-an" }]);
  });

  it("says that the diff cannot be drawn without git", async () => {
    const [found] = (await listed("u-an", { git: null })).improvements!;
    expect(found).toMatchObject({ diff_error: "git_missing" });
    expect(found!.changes).toBeUndefined();
  });

  it.each<[string, Reply]>([
    ["an older Core", { status: 404, json: { code: 404, message: "not found" } }],
    ["an older Panel", { status: 404, json: { error: "UNKNOWN_SKILL_ACTION" } }],
    ["an older Core behind the Panel", { status: 502, json: { code: 404, message: "not found" } }],
  ])("shows no suggestion and no error with %s", async (_name, reply) => {
    panel.override["improvements/list"] = () => reply;
    const team = await listed();
    expect(team.improvements).toBeUndefined();
    expect(team.items).toHaveLength(1);
    expect(logs.join("\n")).not.toContain("improvements");
  });

  it("leaves out a suggestion that holds the login key, and one that this build cannot read", async () => {
    panel.suggestions = [suggestion({ reason: `use ${KEY}` }), suggestion({ proposal_id: "p2", numbers: null }), suggestion({ proposal_id: "p3" })];
    expect((await listed()).improvements!.map((row) => row.proposal_id)).toEqual(["p3"]);
  });

  it("is read by an admin of the team for another person, who cannot decide", async () => {
    panel.caller = "u-binh";
    await store.writeCredential(credential("u-binh"));
    expect((await listed("u-an")).improvements![0]).toMatchObject({ proposal_id: "p1", can_decide: false });
    expect(await approve()).toEqual({ state: "error", code: "not_owner" });
    expect(await readTree(folderPath())).toMatchObject({ "SKILL.md": expect.stringContaining(Buffer.from(OLD_TEXT).toString("base64")) });
  });

  it("is not read for another member, and not when signed out", async () => {
    await store.writeCredential(credential("u-chi"));
    expect(await service().list({ ownerUserId: "u-an" }, [])).toEqual({ state: "refused" });
    await store.writeCredential(credential("u-an", "2020-01-01T00:00:00.000Z"));
    expect(await service().list({ ownerUserId: "u-an" }, [])).toEqual({ state: "signed_out" });
    expect(panel.routes()).not.toContain("improvements/list");
  });
});

describe("Duyệt", () => {
  it("backs the folder up, writes only SKILL.md, sends the new version, and undo gives the first folder back", async () => {
    await writeFile(join(folderPath(), ".env"), "LOCAL=1\n");
    await writeFile(join(folderPath(), "run.sh"), "echo\n");
    await chmod(join(folderPath(), "run.sh"), 0o755);
    await chmod(join(folderPath(), "SKILL.md"), 0o640);
    await chmod(folderPath(), 0o750);
    const hash = hashTeamCatalogFiles([...prepared(FOLDER_FILES), { path: "run.sh", bytes: Buffer.from("echo\n"), executable: true }].sort((a, b) => a.path.localeCompare(b.path)));
    panel.folders = [panel.folder({ folder_hashes: [hash] })];
    const before = await readTree(folderPath());

    const result = await approve();

    expect(result).toEqual({ state: "ok", folders: [{ folder: FOLDER, result: "written", pulledHash: expect.any(String) }], version: 3 });
    const after = await readTree(folderPath());
    expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
    expect(after["SKILL.md"]).toBe(`640 ${Buffer.from(NEW_TEXT).toString("base64")}`);
    expect({ ...after, "SKILL.md": before["SKILL.md"] }).toEqual(before);
    expect((await stat(folderPath())).mode & 0o777).toBe(0o750);
    expect(await readdir(skillsDir())).toEqual(["release-notes"]);
    const [backup] = await backups();
    expect(await readTree(join(backupsDir(), backup!, "synced-claude_user", "release-notes"))).toEqual(before);
    expect(panel.suggestions).toEqual([]);

    expect(await restore(FOLDER, written(result)[0]!.pulledHash!)).toEqual({ state: "ok" });
    expect(await readTree(folderPath())).toEqual(before);
  });

  it("writes exactly the bytes that the server suggested, with Windows line ends and no last line end", async () => {
    const text = NEW_TEXT.trimEnd().replaceAll("\n", "\r\n");
    panel.suggestions = [suggestion({ new_content: text })];
    await approve();
    expect((await readFile(join(folderPath(), "SKILL.md"))).equals(Buffer.from(text, "utf8"))).toBe(true);
  });

  /** Nothing is written: the folder is byte for byte as it was, and the answer names why. */
  async function refused(code: string, root = folderPath()) {
    const before = await readTree(root);
    expect(written(await approve())).toEqual([{ folder: FOLDER, result: code }]);
    expect(await readTree(root)).toEqual(before);
    expect(panel.routes()).not.toContain("sync/send");
  }

  /** The two files that a person can edit: the one that was judged, and another one of the folder. */
  const EDITED = [["SKILL.md"], ["templates/notes.md"]];

  it.each(EDITED)("writes nothing into a folder whose %s is not the one that was judged", async (name) => {
    await writeFile(join(folderPath(), ...name.split("/")), "local work\n");
    await refused("changed");
    expect(await backups()).toEqual([]);
  });

  it.each(EDITED)("writes nothing when %s changes between the check and the exchange", async (name) => {
    const path = join(folderPath(), ...name.split("/"));
    during.backup = () => writeFile(path, "edited meanwhile\n");
    expect(written(await approve())).toEqual([{ folder: FOLDER, result: "changed" }]);
    expect(await readFile(path, "utf8")).toBe("edited meanwhile\n");
    expect(await readFile(join(folderPath(), "SKILL.md"), "utf8")).not.toBe(NEW_TEXT);
    expect(await readdir(skillsDir())).toEqual(["release-notes"]);
    expect(panel.routes()).not.toContain("sync/send");
  });

  it("makes the backup before it writes", async () => {
    let atBackup = "";
    during.backup = async () => void (atBackup = await readFile(join(folderPath(), "SKILL.md"), "utf8"));
    expect(written(await approve())[0]!.result).toBe("written");
    expect(atBackup).toBe(OLD_TEXT);
    const [backup] = await backups();
    expect(await readFile(join(backupsDir(), backup!, "synced-claude_user", "release-notes", "SKILL.md"), "utf8")).toBe(OLD_TEXT);
  });

  it("writes nothing over a SKILL.md that is not the text of the suggestion, whatever the hash of the folder says", async () => {
    panel.suggestions = [suggestion({ old_content: skillMd("another text\n") })];
    await refused("changed");
    expect(await backups()).toEqual([]);
  });

  it("writes nothing through a folder that is a link", async () => {
    const away = join(dir, "away");
    await rename(folderPath(), away);
    await symlink(away, folderPath(), "junction");
    await refused("link", away);
    expect(await backups()).toEqual([]);
  });

  it.skipIf(process.platform === "win32").each([
    ["out of the skill folder", () => join(dir, "away.md")],
    ["inside the skill folder", () => join(folderPath(), "templates", "body.md")],
  ])("writes nothing through a SKILL.md that is a link %s", async (_name, target) => {
    await rename(join(folderPath(), "SKILL.md"), target());
    await symlink(target(), join(folderPath(), "SKILL.md"));
    // The scan of skills does not list every such folder; either way nothing is written.
    expect(["link", "missing"]).toContain(written(await approve())[0]!.result);
    expect(await readFile(target(), "utf8")).toBe(OLD_TEXT);
    expect((await lstat(join(folderPath(), "SKILL.md"))).isSymbolicLink()).toBe(true);
    expect(await backups()).toEqual([]);
  });

  it("writes nothing when the folder is missing", async () => {
    await rm(folderPath(), { recursive: true });
    expect(written(await approve())).toEqual([{ folder: FOLDER, result: "missing" }]);
    expect(await lstat(folderPath()).catch(() => null)).toBeNull();
  });

  // Root can write anything, and Windows has no such bits.
  const bits = process.platform !== "win32" && process.getuid?.() !== 0;

  it.skipIf(!bits).each([
    ["folder", folderPath, 0o500],
    ["SKILL.md", () => join(folderPath(), "SKILL.md"), 0o400],
  ])("writes nothing when the %s is read-only", async (_name, path, mode) => {
    await chmod(path(), mode);
    await refused("read_only");
    expect(await backups()).toEqual([]);
  });

  it.skipIf(!bits)("says that the write failed, and keeps the folder, when the exchange fails", async () => {
    await chmod(skillsDir(), 0o500);
    await refused("write_failed");
  });

  it("writes nothing on a second press, and reports the folder again", async () => {
    panel.offline = true;
    const first = await approve();
    expect(first).toMatchObject({ state: "ok", version: null, folders: [{ result: "written" }] });
    const after = await readTree(folderPath());
    const kept = await backups();

    panel.offline = false;
    expect(await approve()).toEqual({ state: "ok", folders: [{ folder: FOLDER, result: "already" }], version: 3 });
    expect(await readTree(folderPath())).toEqual(after);
    expect(await backups()).toEqual(kept);

    // The suggestion is closed now.
    expect(await approve()).toEqual({ state: "error", code: "gone" });
    expect(await readTree(folderPath())).toEqual(after);
  });

  it("writes the folders of Claude Code and of Codex of this machine", async () => {
    await writeTree(codexPath(), FOLDER_FILES);
    panel.folders = [panel.folder(), panel.folder({ harness: "codex", root_kind: "codex_user" })];
    const result = await approve();
    expect(written(result)).toEqual([
      { folder: FOLDER, result: "written", pulledHash: expect.any(String) },
      { folder: CODEX, result: "written", pulledHash: expect.any(String) },
    ]);
    expect(result).toMatchObject({ version: 3 });
    expect(await readFile(join(codexPath(), "SKILL.md"), "utf8")).toBe(NEW_TEXT);
    for (const row of written(result)) expect(await restore(row.folder, row.pulledHash!)).toEqual({ state: "ok" });
    expect(await readFile(join(folderPath(), "SKILL.md"), "utf8")).toBe(OLD_TEXT);
    expect(await readFile(join(codexPath(), "SKILL.md"), "utf8")).toBe(OLD_TEXT);
  });

  it("writes one folder and not the one that changed", async () => {
    await writeTree(codexPath(), { ...FOLDER_FILES, "templates/notes.md": "own notes\n" });
    panel.folders = [panel.folder(), panel.folder({ harness: "codex", root_kind: "codex_user" })];
    expect(written(await approve()).map((row) => row.result)).toEqual(["written", "changed"]);
    expect(await readFile(join(codexPath(), "SKILL.md"), "utf8")).toBe(OLD_TEXT);
  });

  it("writes a project skill, and leaves no backup or temporary folder in the project", async () => {
    const work = join(dir, "work");
    const inside = join(work, ".claude", "skills", "release-notes");
    await writeTree(inside, FOLDER_FILES);
    const found = await service().list({ ownerUserId: "u-an" }, [work]);
    expect(found.state).toBe("connected");
    const { scanLocatedSkills } = await import("../server/skill-scanner");
    const located = await scanLocatedSkills({ paths: { home, shell: "" }, workspaces: [work], env: {}, systemDirs: [] });
    const project = located.find(({ skill }) => skill.root_kind === "claude_project")!.skill;
    panel.folders = [panel.folder({ root_kind: "claude_project", relative_path: project.relative_path })];
    expect(written(await service().applyImprovement(INPUT, [work]))[0]!.result).toBe("written");
    expect(await readFile(join(inside, "SKILL.md"), "utf8")).toBe(NEW_TEXT);
    expect(await readdir(join(work, ".claude", "skills"))).toEqual(["release-notes"]);
  });

  it("writes nothing when no folder of this machine has the version of the suggestion", async () => {
    panel.folders = [panel.folder({ machine_id: "machine-other-1", machine_name: "DESK-02" }), panel.folder({ synced_version: 1 })];
    expect(await approve()).toEqual({ state: "error", code: "not_here" });
    expect(await readFile(join(folderPath(), "SKILL.md"), "utf8")).toBe(OLD_TEXT);
  });

  it.each<[string, () => void, string]>([
    ["the suggestion is gone", () => (panel.suggestions = []), "gone"],
    ["the suggestion is for another version", () => (panel.suggestions = [suggestion({ base_version: 1 })]), "gone"],
    ["the suggestions cannot be read", () => (panel.override["improvements/list"] = () => ({ status: 0, json: {}, lost: true })), "read_failed"],
  ])("writes nothing when %s", async (_name, arrange, code) => {
    arrange();
    expect(await approve()).toEqual({ state: "error", code });
    expect(await readFile(join(folderPath(), "SKILL.md"), "utf8")).toBe(OLD_TEXT);
  });
});

describe("the write of SKILL.md", () => {
  /** Built at run time, so that no key form stands in the source. */
  const token = ["gh", "p_", "a1".repeat(18)].join("");
  const scanned = async () => {
    const { scanLocatedSkills } = await import("../server/skill-scanner");
    const found = await scanLocatedSkills({ paths: { home, shell: "" }, workspaces: [], env: {}, systemDirs: [] });
    return found.filter(({ skill }) => skill.root_kind === "claude_user").map(({ skill }) => skill.name);
  };

  it("keeps the old SKILL.md and leaves nothing behind when the rename fails", async () => {
    const before = await readTree(folderPath());
    during.rename = async () => {
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    };
    expect(written(await approve())).toEqual([{ folder: FOLDER, result: "write_failed" }]);
    expect(await readTree(folderPath())).toEqual(before);
    expect(await readdir(skillsDir())).toEqual(["release-notes"]);
    expect(await scanned()).toEqual(["release-notes"]);
  });

  it("still has the whole skill when the process stops at the rename", async () => {
    const before = await readTree(folderPath());
    let reached = false;
    during.rename = () => {
      reached = true;
      return new Promise(() => undefined);
    };
    void approve();
    await vi.waitFor(() => expect(reached).toBe(true), { timeout: 8000 });
    expect(await readTree(folderPath())).toEqual(before);
    expect(await scanned()).toEqual(["release-notes"]);
  });

  it("keeps an edit of another file made at the last moment, and then offers no way back", async () => {
    const notes = join(folderPath(), "templates", "notes.md");
    during.rename = () => writeFile(notes, "edited meanwhile\n");
    const result = await approve();
    expect(written(result)).toEqual([{ folder: FOLDER, result: "written" }]);
    expect(await readFile(notes, "utf8")).toBe("edited meanwhile\n");
    expect(await readFile(join(folderPath(), "SKILL.md"), "utf8")).toBe(NEW_TEXT);
    // The folder is still sent, with the hash that it has now.
    expect(panel.bodies("sync/send")).toHaveLength(1);
    expect(result).toMatchObject({ version: 3 });
  });

  it("writes nothing when SKILL.md changes after the hash of the folder was checked", async () => {
    const skill = join(folderPath(), "SKILL.md");
    during.checked = () => writeFile(skill, "edited meanwhile\n");
    expect(written(await approve())).toEqual([{ folder: FOLDER, result: "changed" }]);
    expect(await readFile(skill, "utf8")).toBe("edited meanwhile\n");
    expect(await readdir(skillsDir())).toEqual(["release-notes"]);
    expect(panel.routes()).not.toContain("sync/send");
  });

  it.each([
    ["holds something like a key", () => `${NEW_TEXT}token: ${token}\n`],
    ["is over the size limit of a file", () => `${NEW_TEXT}${"x".repeat(SYNC_MAX_FILE_BYTES)}`],
  ])("writes nothing in any folder, and keeps no backup, when the new text %s", async (_name, text) => {
    await writeTree(codexPath(), FOLDER_FILES);
    panel.folders = [panel.folder(), panel.folder({ harness: "codex", root_kind: "codex_user" })];
    panel.suggestions = [suggestion({ new_content: text() })];
    const before = await readTree(folderPath());
    expect(await approve()).toEqual({ state: "error", code: "not_sendable" });
    expect(await readTree(folderPath())).toEqual(before);
    expect(await readTree(codexPath())).toEqual(before);
    expect(await backups()).toEqual([]);
    expect(panel.routes()).not.toContain("sync/send");
  });

  it("says that it cannot tell, when the hash cannot be read after the write", async () => {
    during.renamed = () => writeFile(join(folderPath(), "templates", "notes.md"), `token: ${token}\n`);
    expect(await approve()).toEqual({ state: "ok", folders: [{ folder: FOLDER, result: "unknown" }], version: null });
    expect(await readFile(join(folderPath(), "SKILL.md"), "utf8")).toBe(NEW_TEXT);
    expect(panel.routes()).not.toContain("sync/send");
  });

  it("leaves nothing beside a project skill when the write fails", async () => {
    const work = join(dir, "work");
    const inside = join(work, ".claude", "skills", "release-notes");
    await writeTree(inside, FOLDER_FILES);
    const { scanLocatedSkills } = await import("../server/skill-scanner");
    const located = await scanLocatedSkills({ paths: { home, shell: "" }, workspaces: [work], env: {}, systemDirs: [] });
    const project = located.find(({ skill }) => skill.root_kind === "claude_project")!.skill;
    panel.folders = [panel.folder({ root_kind: "claude_project", relative_path: project.relative_path })];
    during.rename = async () => {
      throw new Error("busy");
    };
    expect(written(await service().applyImprovement(INPUT, [work]))[0]!.result).toBe("write_failed");
    expect(await readdir(join(work, ".claude", "skills"))).toEqual(["release-notes"]);
    expect(await readFile(join(inside, "SKILL.md"), "utf8")).toBe(OLD_TEXT);
  });

  it.skipIf(process.platform === "win32")("keeps the mode bits of SKILL.md, whatever the mask of the process is", async () => {
    const skill = join(folderPath(), "SKILL.md");
    await chmod(skill, 0o666);
    written(await approve());
    expect((await stat(skill)).mode & 0o777).toBe(0o666);
    expect(await readdir(skillsDir())).toEqual(["release-notes"]);
  });
});

/** What the row of the copy under "Quản lý Skill" says, and the pull that it offers. */
const rowsOf = (items: readonly SyncedItem[]) => syncedRows(items, { machineId: installId, isAdmin: false, toSync: [], label: (machine) => machine.id });
const row = async () => rowsOf((await listed()).items!)[0]!;

describe("the row after the way back", () => {
  const behind = { server: { kind: "version", n: 3 }, state: { kind: "old", n: 2 }, pull: { version: 3, current: 2, folder: FOLDER } };
  const equal = { server: { kind: "version", n: 3 }, state: { kind: "same" }, pull: null };
  const pull = async () => service().pull({ teamId: "T1", skillId: "skl-1", folder: (await row()).pull!.folder }, []);
  const text = () => readFile(join(folderPath(), "SKILL.md"), "utf8");

  it("offers the newer version again after the way back of an approval, and takes it only on the press", async () => {
    const [done] = written(await approve());
    await restore(FOLDER, done!.pulledHash!);
    expect(await row()).toMatchObject(behind);
    // Reading the list takes nothing.
    expect(await text()).toBe(OLD_TEXT);
    const kept = await backups();

    expect(await pull()).toMatchObject({ state: "ok", version: 3, backup: expect.any(String) });

    expect(await text()).toBe(NEW_TEXT);
    expect((await backups()).length).toBe(kept.length + 1);
    expect(await row()).toMatchObject(equal);
  });

  it("does the same after the way back of a pull", async () => {
    panel.suggestions = [];
    panel.versions.set(3, hashOf({ ...FOLDER_FILES, "SKILL.md": NEW_TEXT }));
    panel.texts.set(3, NEW_TEXT);
    // The head came from a merge, so no folder of this machine held it before.
    const first = await service().pull({ teamId: "T1", skillId: "skl-1", folder: FOLDER }, []);
    if (first.state !== "ok") throw new Error(first.code);
    expect(await restore(FOLDER, first.pulledHash)).toEqual({ state: "ok" });
    expect(await row()).toMatchObject(behind);
    expect(await pull()).toMatchObject({ state: "ok", version: 3 });
    expect(await row()).toMatchObject(equal);
  });

  const copy = (version: number, hashes: string[], synced: number): SyncedItem[] => [
    { skill_id: "skl-1", name: "release-notes", version, stopped: null, folders: [panel.folder({ folder_hashes: hashes, synced_version: synced })] },
  ];

  it.each<[string, number, string[], number, string]>([
    ["a text that the folder never had before is not called old", 4, ["h2", "h3", "hand"], 3, "same"],
    ["a folder that holds the head is equal to it", 3, ["h2", "h3"], 3, "same"],
    ["a folder whose content is also that of the head is equal to it", 4, ["h2", "h3", "h2"], 4, "same"],
    ["a folder that had its content before a newer one is behind", 3, ["h2", "h3", "h2"], 2, "old"],
  ])("%s", (_name, version, hashes, synced, state) => {
    const [found] = rowsOf(copy(version, hashes, synced));
    expect(found!.state.kind).toBe(state);
    expect(found!.pull !== null).toBe(state === "old");
  });

  it("keeps two folders that another machine changed as diverged", () => {
    const items: SyncedItem[] = [
      {
        skill_id: "skl-1",
        name: "release-notes",
        version: 3,
        stopped: null,
        folders: [panel.folder({ folder_hashes: ["h1", "mine"], synced_version: 2 }), panel.folder({ machine_id: "machine-other-1", folder_hashes: ["h1", "theirs"], synced_version: 3 })],
      },
    ];
    expect(rowsOf(items).map((found) => found.state.kind)).toEqual(["diverged", "diverged"]);
  });
});

describe("Từ chối", () => {
  it("sends the reason without its outer spaces", async () => {
    const input = ImprovementRejectInput.parse({ ...INPUT, reason: "  only on the dev branch \n" });
    expect(await service().rejectImprovement(input)).toEqual({ ok: true });
    expect(panel.bodies("proposals/reject")).toEqual([{ user_key: KEY, proposal_id: "p1", team_id: "T1", user_id: "u-an", reason: "only on the dev branch" }]);
    expect((await listed()).improvements).toBeUndefined();
  });

  it("takes no empty reason", () => {
    expect(ImprovementRejectInput.safeParse({ ...INPUT, reason: " \n " }).success).toBe(false);
  });

  it("says that it failed when the server refuses", async () => {
    panel.override["proposals/reject"] = () => ({ status: 502, json: { code: 40_301, message: "no" } });
    expect(await service().rejectImprovement({ ...INPUT, reason: "no" })).toEqual({ ok: false });
  });

  it("sends nothing for a copy that is not on the own list", async () => {
    await store.writeCredential(credential("u-binh"));
    expect(await service().rejectImprovement({ ...INPUT, reason: "no" })).toEqual({ ok: false });
    expect(panel.routes()).not.toContain("proposals/reject");
  });
});
