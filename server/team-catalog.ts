import { createHash, randomBytes, type Hash } from "node:crypto";
import { chmod, lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { skillOfPath } from "../shared/team-changes";
import { credentialMatchesOrigin } from "../shared/view";
import { localSkillNameError } from "../shared/inventory";
import { PUBLISH_MAX_FILES } from "../shared/publish";
import { agentMemoryHeldPluginsDir, agentMemoryPluginsDir, agentMemorySkillsDir, type Paths } from "./harness-paths";
import { isStrictlyInside, MANIFEST_FILES } from "./local-tree";
import { readLocalTeamTree } from "./team-local";
import { ownParentInside } from "./own-parent";
import type { MachineSettings } from "./login-machine";
import {
  InventoryApiError,
  type InventoryApi,
  type TeamCatalogItemSummary,
  type TeamCatalogPackage,
} from "./inventory-api";
import { adoptOptIns, optedInOf, type ManagedCatalogItem, type ManagedFile, type OptedInPlugin, type PendingUpload, type Store } from "./store";
import type { WorkQueue } from "./work-queue";
import { createWorkQueue } from "./work-queue";

const MAX_FILES = PUBLISH_MAX_FILES;
const MAX_BYTES = 50_000_000;
const HIDDEN = /[\p{C}]/u;

const EMPTY_MANAGED: ManagedFile = {
  version: 1,
  symlinks: [],
  agyPlugins: [],
  cursorPlugins: [],
  claudePlugins: [],
  codexPlugins: [],
  catalogItems: [],
  optedIn: [],
};

export interface PreparedCatalogFile {
  path: string;
  bytes: Buffer;
  executable: boolean;
}

export interface CatalogSyncIssue {
  kind: "skill" | "plugin";
  name: string;
  teamId: string;
  code: "package_rejected" | "download_failed" | "write_failed" | "folder_taken" | "replaced_local_copy" | "name_conflict" | "removal_held";
  /** With `removal_held`: the skills of the recorded version that the server version no longer has, sorted. */
  removedSkills?: string[];
}

export interface CatalogSyncResult {
  /** The account this pull ran for, or null when no session was usable and nothing ran. */
  userId: string | null;
  /** The catalog list failed, so no item was checked. */
  listFailed: boolean;
  issues: CatalogSyncIssue[];
  /** Of the list this pass acted on. Left out when signed out or when the list failed. */
  stamp?: string;
  /** The edited plugins that the server has a newer version of. Left out when there is none. */
  overtaken?: OvertakenPlugin[];
}

/** A plugin whose folder the member edited, as recorded after the sync, and the newer server row. */
export interface OvertakenPlugin {
  record: ManagedCatalogItem;
  item: TeamCatalogItemSummary;
}

/** `name_taken`: another team's plugin of this name is installed, or asked for, on this machine. */
export type OptInChange =
  | { ok: true }
  | { ok: false; reason: "signed_out" | "not_in_catalog" | "catalog_unavailable" }
  | { ok: false; reason: "name_taken"; teamId: string };

export interface TeamCatalogDeps {
  store: Pick<Store, "readManaged" | "writeManaged" | "readCredential">;
  readSettings(): Promise<MachineSettings>;
  api: Pick<InventoryApi, "listTeamCatalog" | "getTeamCatalogItem" | "getTeamCatalogVersion">;
  paths: Paths;
  now?: () => number;
  /** Shared with managed-home reconcile so the two cannot interleave. */
  enqueue?: WorkQueue;
  /** `win32` ignores the executable bit. Every other platform compares it. */
  platform?: NodeJS.Platform;
}

/** Adds one file to the team catalog hash. The caller adds the files in code-unit order of their paths. */
export function addCatalogFile(hash: Hash, file: PreparedCatalogFile): void {
  hash.update(file.path, "utf8");
  hash.update("\0", "utf8");
  hash.update(file.executable ? "1" : "0", "utf8");
  hash.update("\0", "utf8");
  hash.update(file.bytes);
  hash.update("\0", "utf8");
}

/** Byte-for-byte team catalog hash. Paths are already in code-unit order. */
export function hashTeamCatalogFiles(files: readonly PreparedCatalogFile[]): string {
  const ordered = [...files].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const hash = createHash("sha256");
  for (const file of ordered) addCatalogFile(hash, file);
  return hash.digest("hex");
}

/**
 * What turns the version `base` into the package `full`: the files that are new or have other bytes or another
 * executable bit, and the paths of `base` that `full` does not have.
 */
export function teamCatalogChanges(
  base: ReadonlyMap<string, Pick<PreparedCatalogFile, "bytes" | "executable">>,
  full: readonly PreparedCatalogFile[],
): { files: PreparedCatalogFile[]; deleted: string[] } {
  const files = full.filter((file) => {
    const old = base.get(file.path);
    return !old || old.executable !== file.executable || !old.bytes.equals(file.bytes);
  });
  const kept = new Set(full.map((file) => file.path));
  return { files, deleted: [...base.keys()].filter((path) => !kept.has(path)) };
}

/** Content identity without the executable bit, so win32 can skip a byte-identical tree. */
export function hashDiskTree(files: readonly { path: string; bytes: Buffer }[]): string {
  const ordered = [...files].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const hash = createHash("sha256");
  for (const file of ordered) {
    hash.update(file.path, "utf8");
    hash.update("\0", "utf8");
    hash.update(file.bytes);
    hash.update("\0", "utf8");
  }
  return hash.digest("hex");
}

export function catalogPathError(value: string): string | null {
  if (value.length < 1 || value.length > 512) return "length";
  if (value.startsWith("/") || value.startsWith("~") || value.startsWith("//") || /^[A-Za-z]:/.test(value)) {
    return "absolute";
  }
  if (value.includes("\\") || value.includes("\0") || value.includes("%") || value.includes("\uFF0E")) return "character";
  if (HIDDEN.test(value)) return "control";
  const parts = value.split("/");
  if (parts.some((part) => part.length === 0 || part === "." || part === "..")) return "segment";
  return null;
}

/**
 * True when two entries of the package, a file or a folder on the way to one, differ only by case. They are
 * one entry on a disk that does not tell the cases apart, so such a package cannot be installed as it is.
 */
export function hasCaseCollision(paths: Iterable<string>): boolean {
  const seen = new Map<string, string>();
  for (const path of paths) {
    const parts = path.split("/");
    for (let end = 1; end <= parts.length; end++) {
      const exact = parts.slice(0, end).join("/");
      const folded = exact.toLowerCase();
      const known = seen.get(folded);
      if (known === undefined) seen.set(folded, exact);
      else if (known !== exact) return true;
    }
  }
  return false;
}

/**
 * The path inside the skill folder `skills/<skillName>` of a package path, or null when the path is not in it.
 * The folder name is matched case-folded, so `skills/Pack` is the folder of a skill named `pack`.
 */
export function skillFolderRel(path: string, skillName: string): string | null {
  const parts = path.split("/");
  if (parts.length < 2 || parts[0] !== "skills" || parts[1].toLowerCase() !== skillName.toLowerCase()) return null;
  return parts.slice(2).join("/");
}

function decodeBase64(content: string): Buffer | null {
  if (content.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(content)) return null;
  const bytes = Buffer.from(content, "base64");
  const round = bytes.toString("base64").replace(/=+$/, "");
  if (round !== content.replace(/=+$/, "")) return null;
  return bytes;
}

function manifestOk(files: readonly PreparedCatalogFile[]): boolean {
  for (const rel of MANIFEST_FILES) {
    const file = files.find((item) => item.path === rel);
    if (!file) continue;
    try {
      const parsed = JSON.parse(file.bytes.toString("utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return true;
    } catch {
      continue;
    }
  }
  return false;
}

/** Fail closed. `null` means the package must not touch disk. */
export function verifyTeamPackage(
  summary: TeamCatalogItemSummary,
  pack: TeamCatalogPackage,
): PreparedCatalogFile[] | null {
  if (pack.files.length > MAX_FILES) return null;
  if (pack.item.kind !== summary.kind || pack.item.name !== summary.name || pack.item.team_id !== summary.team_id) {
    return null;
  }
  const seen = new Set<string>();
  let declared = 0;
  const prepared: PreparedCatalogFile[] = [];
  for (const file of pack.files) {
    if (catalogPathError(file.path)) return null;
    if (seen.has(file.path)) return null;
    seen.add(file.path);
    if (!Number.isFinite(file.size_bytes) || file.size_bytes < 0 || !Number.isInteger(file.size_bytes)) return null;
    declared += file.size_bytes;
    if (declared > MAX_BYTES) return null;
    const bytes = decodeBase64(file.content);
    if (!bytes || bytes.length !== file.size_bytes) return null;
    prepared.push({ path: file.path, bytes, executable: file.is_executable });
  }
  if (hasCaseCollision(seen)) return null;
  const actual = prepared.reduce((sum, file) => sum + file.bytes.length, 0);
  if (actual > MAX_BYTES) return null;
  const digest = hashTeamCatalogFiles(prepared);
  if (digest !== summary.content_hash.toLowerCase() || digest !== pack.item.content_hash.toLowerCase()) return null;
  if (summary.item_id !== pack.item.item_id || summary.version !== pack.item.version) return null;
  if (summary.file_count !== prepared.length || pack.item.file_count !== prepared.length) return null;
  if (summary.total_bytes !== actual || pack.item.total_bytes !== actual) return null;
  if (summary.kind === "skill") {
    const skillFile = prepared.find((file) => file.path === "SKILL.md");
    if (!skillFile || skillFile.bytes.length === 0) return null;
  }
  if (summary.kind === "plugin" && !manifestOk(prepared)) return null;
  return prepared;
}

/**
 * One item per kind and case-folded name: `Pack` and `pack` are one slot, because they are one folder on a
 * case-insensitive disk, and a plugin has one name in every tool, so two teams cannot both install `pack`.
 * The team whose copy is installed (`held`, by slot) keeps the slot; else the newest item wins, then the smaller
 * team id, then the name. Every other item of the slot is returned in `conflicts`.
 */
function selectWinners(
  items: readonly TeamCatalogItemSummary[],
  held: ReadonlyMap<string, string>,
): { winners: TeamCatalogItemSummary[]; conflicts: TeamCatalogItemSummary[] } {
  const groups = new Map<string, TeamCatalogItemSummary[]>();
  for (const item of items) {
    const key = slotKey(item.kind, item.name);
    const list = groups.get(key) ?? [];
    list.push(item);
    groups.set(key, list);
  }
  const winners: TeamCatalogItemSummary[] = [];
  const conflicts: TeamCatalogItemSummary[] = [];
  for (const [key, group] of groups) {
    const holder = held.get(key);
    group.sort((left, right) => {
      const leftHolds = left.team_id === holder;
      if (leftHolds !== (right.team_id === holder)) return leftHolds ? -1 : 1;
      if (left.updated_at_ms !== right.updated_at_ms) return right.updated_at_ms - left.updated_at_ms;
      if (left.team_id !== right.team_id) return left.team_id < right.team_id ? -1 : 1;
      return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
    });
    winners.push(group[0]);
    conflicts.push(...group.slice(1).filter((item) => item.name !== group[0].name || item.team_id !== group[0].team_id));
  }
  return { winners, conflicts };
}

/** Names that differ only in case share a folder on some disks, so records and folders are matched by this key. */
function slotKey(kind: "skill" | "plugin", name: string): string {
  return `${kind}\0${name.toLowerCase()}`;
}

export function catalogRoot(paths: Paths, kind: "skill" | "plugin"): string {
  return kind === "skill" ? agentMemorySkillsDir(paths) : agentMemoryPluginsDir(paths);
}

export function catalogDest(paths: Paths, kind: "skill" | "plugin", name: string): string | null {
  if (localSkillNameError(name)) return null;
  return join(catalogRoot(paths, kind), name);
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch {
    return false;
  }
}

async function strictlyInside(parent: string, target: string): Promise<boolean> {
  try {
    const parentReal = await realpath(parent);
    const targetReal = await realpath(target);
    return isStrictlyInside(parentReal, targetReal);
  } catch {
    return false;
  }
}

/** Write `files` under `temp`; refuses a file that would land outside it. */
export async function writeTree(temp: string, files: readonly PreparedCatalogFile[]): Promise<void> {
  await mkdir(temp, { recursive: true });
  const tempReal = await realpath(temp);
  for (const file of files) {
    const parts = file.path.split("/");
    let dir = temp;
    for (const part of parts.slice(0, -1)) {
      dir = join(dir, part);
      await mkdir(dir, { recursive: true });
      const dirReal = await realpath(dir);
      if (dirReal !== tempReal && !isStrictlyInside(tempReal, dirReal)) throw new Error("escape");
    }
    const target = join(dir, parts[parts.length - 1]);
    await writeFile(target, file.bytes, { flag: "wx" });
    await chmod(target, file.executable ? 0o755 : 0o644);
    const info = await lstat(target);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("symlink");
    const fileReal = await realpath(target);
    if (!isStrictlyInside(tempReal, fileReal)) throw new Error("escape");
  }
}

/**
 * What happened to the tree that was at the destination when the new one took its place. `removed`: it was the
 * recorded install. `replaced_local`: it was a folder Agent-Memory did not install. `changed`: the recorded install
 * was edited meanwhile, so it stays. `kept`: it could not be removed and stays. `refused`: nothing changed.
 */
export type OldTree = "none" | "removed" | "replaced_local" | "changed" | "kept" | "refused";

/** How long a save that removed a file first gets to write it again. */
const LATE_SAVE_MS = 1_000;

export interface SwapOptions {
  /** What happens to the new tree after the old one went back and took its changes. Left out: it is removed. */
  keepNew?(path: string): Promise<void>;
  wait?(ms: number): Promise<unknown>;
}

const absent = (error: unknown): undefined => {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  return undefined;
};

/** True when `path` in `root` is a link, or `root` or a folder on the way to it is a link or is no folder. */
async function reachedThroughLink(root: string, path: string): Promise<boolean> {
  const parts = ["", ...path.split("/")];
  let at = root;
  for (const [index, part] of parts.entries()) {
    at = join(at, part);
    const info = await lstat(at).catch(absent);
    if (!info) return false;
    if (info.isSymbolicLink() || (index < parts.length - 1 && !info.isDirectory())) return true;
  }
  return false;
}

const changeTime = async (path: string) => (await lstat(path, { bigint: true })).ctimeNs;

/** The time of the disk of `path`, which is not always the time of the clock. Zero when it cannot be read. */
async function diskTime(path: string): Promise<bigint> {
  try {
    await writeFile(path, "");
    return await changeTime(path);
  } catch {
    return 0n;
  } finally {
    await rm(path, { force: true }).catch(() => undefined);
  }
}

/**
 * Moves what was changed in the tree `from`, which the app wrote as `written` at the time `since`, into the tree `to`
 * that took its place again. The newest save of a file wins, and a file that was deleted in `from` is deleted in `to`.
 * False: something could not be moved or read, so `from` must be kept.
 */
async function takeOver(
  from: string,
  to: string,
  written: readonly PreparedCatalogFile[],
  since: bigint,
  wait: (ms: number) => Promise<unknown>,
): Promise<boolean> {
  const wrote = new Map(written.map((file) => [file.path, file.bytes]));
  const moved = new Set<string>();
  let whole = true;
  const keep = () => {
    whole = false;
  };
  /** The files of `written` that are not in `from`, after every change that is there moved over. */
  const move = async (): Promise<string[]> => {
    const seen = new Set<string>();
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await readdir(join(from, dir), { withFileTypes: true })) {
        const path = dir ? `${dir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          await walk(path).catch(keep);
          continue;
        }
        seen.add(path);
        try {
          const source = join(from, path);
          const bytes = wrote.get(path);
          if (bytes && entry.isFile() && bytes.equals(await readFile(source))) continue;
          // Nothing is written or deleted through a link: what is behind it belongs to somebody else.
          if (await reachedThroughLink(to, path)) {
            keep();
            continue;
          }
          const target = join(to, path);
          const there = await changeTime(target).catch(absent);
          // Saved in the folder that went back, after the change in the other one: that save stays.
          if (there !== undefined && there >= since && there > (await changeTime(source))) continue;
          await mkdir(dirname(target), { recursive: true });
          await rename(source, target);
          moved.add(path);
        } catch {
          keep();
        }
      }
    };
    await walk("").catch(keep);
    return [...wrote.keys()].filter((path) => !seen.has(path) && !moved.has(path));
  };
  let missing = await move();
  if (missing.length > 0) {
    // An editor can remove a file and write it again under the same name.
    await wait(LATE_SAVE_MS);
    missing = await move();
  }
  for (const path of missing) {
    try {
      // Only a file that is not there was deleted. Every other failure of the read says nothing.
      if ((await reachedThroughLink(from, path)) || (await reachedThroughLink(to, path))) {
        keep();
        continue;
      }
      if ((await lstat(join(from, path)).catch(absent)) !== undefined) continue;
      const target = join(to, path);
      const there = await changeTime(target).catch(absent);
      if (there !== undefined && there < since) await rm(target);
    } catch {
      keep();
    }
  }
  return whole;
}

/**
 * Write the new tree next to `dest`, move whatever is at `dest` aside, and put the new tree in place.
 * `settleOld` decides about the old tree only after it was moved aside, so a change made to it during
 * the download is still seen. If the new tree cannot be put in place, the old one goes back, or, when
 * something else took `dest` meanwhile, it is settled too.
 * `guard` says that `dest` is still reached through its own, unlinked catalog folder. It runs right before
 * the staging and again right before the swap, because the download in between can take long enough for the
 * folder to be replaced by a link; when it fails nothing is changed and the result is `refused`.
 * When the old tree goes back, what was saved in the new one meanwhile goes with it, and the new tree stays
 * when that cannot be done.
 */
export async function installTree(
  dest: string,
  files: readonly PreparedCatalogFile[],
  settleOld: (aside: string) => Promise<OldTree>,
  guard: () => Promise<boolean>,
  { keepNew, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }: SwapOptions = {},
): Promise<OldTree> {
  const parent = dirname(dest);
  if (!(await guard())) return "refused";
  await mkdir(parent, { recursive: true });
  const temp = join(parent, `.tmp-${randomBytes(6).toString("hex")}`);
  try {
    await writeTree(temp, files);
  } catch (error) {
    await rm(temp, { recursive: true, force: true });
    throw error;
  }
  if (!(await guard())) {
    await rm(temp, { recursive: true, force: true });
    return "refused";
  }
  const aside = `${temp}.old`;
  let hadOld = false;
  try {
    await rename(dest, aside);
    hadOld = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      await rm(temp, { recursive: true, force: true });
      throw error;
    }
  }
  try {
    await rename(temp, dest);
  } catch (error) {
    await rm(temp, { recursive: true, force: true });
    if (hadOld) await rename(aside, dest).catch(() => settleOld(aside));
    throw error;
  }
  if (!hadOld) return "none";
  // A file of the old tree that changes from here on was saved after the swap.
  const since = await diskTime(`${temp}.mark`);
  const outcome = await settleOld(aside);
  if (outcome === "kept" || outcome === "changed") {
    // The old tree could not be removed, or was edited meanwhile, so it goes back.
    const newer = `${temp}.new`;
    try {
      await rename(dest, newer);
      await rename(aside, dest);
      if (!(await takeOver(newer, dest, files, since, wait))) console.error("team catalog kept the new folder: what was saved in it could not move back");
      else if (keepNew) await keepNew(newer);
      else await rm(newer, { recursive: true, force: true });
    } catch {
      console.error("team catalog could not put a replaced folder back");
    }
  }
  return outcome;
}

export function ownedRecord(
  item: TeamCatalogItemSummary,
  diskHash: string,
  executables?: readonly string[],
  updatedFrom?: number,
  backup?: string,
): ManagedCatalogItem {
  return {
    kind: item.kind,
    name: item.name,
    teamId: item.team_id,
    itemId: item.item_id,
    version: item.version,
    contentHash: item.content_hash.toLowerCase(),
    diskHash,
    ...(executables ? { executables: [...executables] } : {}),
    ...(updatedFrom !== undefined ? { updatedFrom } : {}),
    ...(backup !== undefined ? { backup } : {}),
  };
}

/** Same disk entry, so two names that differ in case on a case-insensitive disk are one folder. A link and its target are two entries. */
export async function sameFolder(left: string, right: string): Promise<boolean> {
  try {
    const [a, b] = await Promise.all([lstat(left), lstat(right)]);
    if (a.ino !== 0 && a.ino === b.ino && a.dev === b.dev) return true;
    // A link is its own entry, not the entry it points to.
    if (a.isSymbolicLink() || b.isSymbolicLink()) return false;
    // Some file systems report no usable inode, so the resolved path decides.
    return (await realpath(left)) === (await realpath(right));
  } catch {
    return false;
  }
}

export async function collectInstalledTree(dest: string, platform: NodeJS.Platform): Promise<PreparedCatalogFile[] | null> {
  let destReal: string;
  try {
    const info = await lstat(dest);
    if (info.isSymbolicLink() || !info.isDirectory()) return null;
    destReal = await realpath(dest);
  } catch {
    return null;
  }
  const files: PreparedCatalogFile[] = [];
  const walk = async (dir: string): Promise<boolean> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    // writeTree only creates directories that contain a file, so an empty one is damage.
    if (entries.length === 0) return false;
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      let info;
      try {
        info = await lstat(abs);
      } catch {
        return false;
      }
      if (info.isSymbolicLink()) return false;
      if (info.isDirectory()) {
        if (!(await walk(abs))) return false;
        continue;
      }
      if (!info.isFile()) return false;
      let fileReal: string;
      try {
        fileReal = await realpath(abs);
      } catch {
        return false;
      }
      if (!isStrictlyInside(destReal, fileReal)) return false;
      const path = relative(dest, abs).split(sep).join("/");
      if (catalogPathError(path)) return false;
      try {
        files.push({
          path,
          bytes: await readFile(abs),
          executable: platform !== "win32" && (info.mode & 0o111) !== 0,
        });
      } catch {
        return false;
      }
    }
    return true;
  };
  if (!(await walk(dest))) return null;
  return files;
}

/** True when dest is still the installed tree: contained files, no symlink, stored hash, and a real skill or plugin. */
export async function installedTreeMatches(
  dest: string,
  kind: "skill" | "plugin",
  stored: { diskHash: string; contentHash: string },
  platform: NodeJS.Platform,
): Promise<boolean> {
  const files = await collectInstalledTree(dest, platform);
  if (!files) return false;
  // POSIX compares the executable bit through the catalog hash. win32 does not keep 0o111.
  const intact = platform === "win32" ? hashDiskTree(files) === stored.diskHash : hashTeamCatalogFiles(files) === stored.contentHash;
  if (!intact) return false;
  if (kind === "skill") {
    const skillFile = files.find((file) => file.path === "SKILL.md");
    return !!skillFile && skillFile.bytes.length > 0;
  }
  return manifestOk(files);
}

/** True when the folder of the record is the version that it records, under the recorded spelling. */
export async function folderIsExact(paths: Paths, record: ManagedCatalogItem, platform: NodeJS.Platform): Promise<boolean> {
  const root = catalogRoot(paths, record.kind);
  // On a disk that does not tell `Pack` from `pack` apart, a `pack` folder is not the team's `Pack`, and a local
  // plugin matched only by a folded name never gets the team rights.
  return (
    record.diskHash !== undefined &&
    (await readdir(root).catch((): string[] => [])).includes(record.name) &&
    installedTreeMatches(join(root, record.name), record.kind, { diskHash: record.diskHash, contentHash: record.contentHash }, platform)
  );
}

/** True when the held folder of the record is there, reached through no link, and equal to what the record says of it. */
export async function heldIsReady(paths: Paths, record: ManagedCatalogItem, platform: NodeJS.Platform): Promise<boolean> {
  if (!record.held || localSkillNameError(record.name)) return false;
  const root = agentMemoryHeldPluginsDir(paths);
  const dest = join(root, record.name);
  return (await ownParentInside(dest, root, false, paths)) && installedTreeMatches(dest, record.kind, record.held, platform);
}

/** A new record of the version that is held keeps the held copy. */
export function keepHeld(prior: ManagedCatalogItem | undefined, next: ManagedCatalogItem): ManagedCatalogItem {
  const held = prior?.held;
  return held && prior.itemId === next.itemId && held.version === next.version && held.contentHash === next.contentHash ? { ...next, held } : next;
}

const withoutHeld = ({ held: _held, ...record }: ManagedCatalogItem): ManagedCatalogItem => record;

const executablesOf = (files: readonly PreparedCatalogFile[]) => files.filter((file) => file.executable).map((file) => file.path).sort();

/**
 * What a pass would act on: the account, the plugins it asked for and their server rows. Equal stamps mean that a
 * pass has nothing new to do. `asked` holds `teamId\0name` keys.
 */
function stampOf(userId: string, asked: ReadonlySet<string>, listed: readonly TeamCatalogItemSummary[]): string {
  const rows = listed
    .filter((item) => item.kind === "plugin" && asked.has(`${item.team_id}\0${item.name}`))
    .map((item) => JSON.stringify([item.team_id, item.name, item.item_id, item.version, item.content_hash.toLowerCase()]))
    .sort();
  return createHash("sha256").update(JSON.stringify([userId, [...asked].sort(), rows])).digest("hex");
}

/**
 * Syncs the signed-in user's team catalog into `~/.agent-memory`: the plugins this member asked for (Install, or
 * an upload), each at the server version. Other catalog items are listed by the hub but never downloaded.
 * A list failure leaves the previous directories of the signed-in account in place; another account's are removed.
 */
export function createTeamCatalogSync(deps: TeamCatalogDeps) {
  const now = deps.now ?? Date.now;
  const enqueue = deps.enqueue ?? createWorkQueue();
  const platform = deps.platform ?? process.platform;

  async function session(): Promise<{ origin: string; instanceId: string; key: string; userId: string } | null> {
    const settings = await deps.readSettings();
    const credential = await deps.store.readCredential();
    if (!credential || !settings.origin) return null;
    if (!credentialMatchesOrigin(settings.origin, credential.origin)) return null;
    const expiresAt = Date.parse(credential.expiresAt);
    if (!(expiresAt > now())) return null;
    return { origin: settings.origin, instanceId: settings.instanceId, key: credential.key, userId: credential.account.userId };
  }

  /**
   * The last answer of `removedSkills` per item id. A version never changes, so the same two versions give the same
   * names, and a sync that runs again does not read both packages again. One entry per item, in memory only.
   */
  const removedCache = new Map<string, { recorded: number; server: number; skills: string[] }>();

  /**
   * The skills that the recorded version of a plugin has and the server version does not. Only file lists are read:
   * nothing is written. Empty when a read fails; a failure is not kept, so the next sync reads again.
   */
  async function removedSkills(
    current: { origin: string; instanceId: string; key: string },
    item: TeamCatalogItemSummary,
    recorded: number,
    live: () => Promise<TeamCatalogPackage>,
  ): Promise<string[]> {
    const known = removedCache.get(item.item_id);
    if (known && known.recorded === recorded && known.server === item.version) return known.skills;
    const { origin, instanceId, key } = current;
    const skillsOf = (files: readonly { path: string }[]) => new Set(files.flatMap((file) => skillOfPath(file.path) ?? []));
    try {
      const next = skillsOf((await live()).files);
      const before = skillsOf((await deps.api.getTeamCatalogVersion(origin, instanceId, key, { teamId: item.team_id, name: item.name, version: recorded })).files);
      const skills = [...before].filter((skill) => !next.has(skill)).sort();
      removedCache.set(item.item_id, { recorded, server: item.version, skills });
      return skills;
    } catch (error) {
      console.error(`team catalog removed skills read failed (${error instanceof InventoryApiError ? error.kind : error instanceof Error ? error.name : "unknown"})`);
      return [];
    }
  }

  /**
   * Puts the newest team version next to an edited folder, for the tools, and returns the record that says so. The
   * folder of the member is not touched. After a failure the copy that was held before stays.
   */
  async function holdTeamVersion(
    prior: ManagedCatalogItem,
    item: TeamCatalogItemSummary,
    live: () => Promise<TeamCatalogPackage>,
    issue: (code: CatalogSyncIssue["code"]) => void,
  ): Promise<ManagedCatalogItem> {
    // The name now belongs to another plugin than the recorded one, so nothing is held for this record.
    if (item.item_id !== prior.itemId) return withoutHeld(prior);
    const contentHash = item.content_hash.toLowerCase();
    if (prior.held?.version === item.version && prior.held.contentHash === contentHash && (await heldIsReady(deps.paths, prior, platform))) return prior;
    let pack: TeamCatalogPackage;
    try {
      pack = await live();
    } catch (error) {
      issue("download_failed");
      console.error(`team catalog get failed (${error instanceof InventoryApiError ? error.kind : error instanceof Error ? error.name : "unknown"})`);
      return prior;
    }
    const files = verifyTeamPackage(item, pack);
    if (!files) {
      issue("package_rejected");
      console.error("team catalog package rejected");
      return prior;
    }
    const root = agentMemoryHeldPluginsDir(deps.paths);
    const dest = join(root, prior.name);
    const drop = (aside: string): Promise<OldTree> =>
      rm(aside, { recursive: true, force: true }).then(
        () => "removed",
        () => "kept",
      );
    try {
      const old = await installTree(dest, files, drop, () => ownParentInside(dest, root, true, deps.paths));
      if (old === "kept" || old === "refused") {
        issue("write_failed");
        return prior;
      }
    } catch (error) {
      issue("write_failed");
      console.error(`team catalog write failed (${error instanceof Error ? error.name : "unknown"})`);
      return prior;
    }
    return { ...prior, held: { version: item.version, contentHash, diskHash: hashDiskTree(files), executables: executablesOf(files) } };
  }

  /**
   * An entry of the held folders stays only while a record names it, it is what that record says, and the folder of
   * the member is not exact. Returns the records, without `held` where no entry stayed.
   */
  async function dropHeld(records: readonly ManagedCatalogItem[]): Promise<ManagedCatalogItem[]> {
    const root = agentMemoryHeldPluginsDir(deps.paths);
    const used = new Set<ManagedCatalogItem>();
    for (const entry of await readdir(root).catch((): string[] => [])) {
      const record = records.find((row) => row.kind === "plugin" && row.name === entry);
      if (record && (await heldIsReady(deps.paths, record, platform)) && !(await folderIsExact(deps.paths, record, platform))) {
        used.add(record);
        continue;
      }
      const dest = join(root, entry);
      // Nothing is removed through a linked folder.
      if (!(await ownParentInside(dest, root, false, deps.paths))) continue;
      await rm(dest, { recursive: true, force: true }).catch(() => console.error("team catalog kept a held folder in place"));
    }
    return records.map((row) => (row.held && !used.has(row) ? withoutHeld(row) : row));
  }

  /** Returns why an item was not installed or updated. */
  async function syncOnce(): Promise<CatalogSyncResult> {
    const issues: CatalogSyncIssue[] = [];
    const current = await session();
    if (!current) return { userId: null, listFailed: false, issues };
    let listed: TeamCatalogItemSummary[] = [];
    let listFailed = false;
    try {
      listed = await deps.api.listTeamCatalog(current.origin, current.instanceId, current.key);
    } catch (error) {
      const name = error instanceof InventoryApiError ? error.kind : error instanceof Error ? error.name : "unknown";
      console.error(`team catalog list failed (${name})`);
      listFailed = true;
    }
    const previous = (await deps.store.readManaged()) ?? EMPTY_MANAGED;
    // The team catalog holds plugins only, and only the plugins this member asked for are installed. Any other item,
    // a skill item installed earlier included, is no winner, so the cleanup below removes its folder.
    const asked = new Set(optedInOf(previous, current.userId).map((item) => `${item.teamId}\0${item.name}`));
    // Without a list nothing is installed or updated. A copy this account did not ask for is another account's: removing it needs no list.
    if (listFailed && previous.catalogItems.every((row) => asked.has(`${row.teamId}\0${row.name}`))) {
      // An edit can be closed with no server, and then its held copy goes.
      const records = await dropHeld(previous.catalogItems);
      if (records.some((row, at) => row !== previous.catalogItems[at])) await deps.store.writeManaged({ ...previous, catalogItems: records });
      return { userId: current.userId, listFailed: true, issues };
    }
    const held = new Map(previous.catalogItems.map((row) => [slotKey(row.kind, row.name), row.teamId] as const));
    const { winners, conflicts } = selectWinners(listed.filter((item) => item.kind === "plugin" && asked.has(`${item.team_id}\0${item.name}`)), held);
    for (const item of conflicts) issues.push({ kind: item.kind, name: item.name, teamId: item.team_id, code: "name_conflict" });
    const next: ManagedCatalogItem[] = [];
    const overtaken: OvertakenPlugin[] = [];
    // Records a winner took over; the cleanup below does not treat them as removed items.
    const consumed = new Set<ManagedCatalogItem>();
    const winnerDests = winners.flatMap((item) => catalogDest(deps.paths, item.kind, item.name) ?? []);
    /**
     * A tree moved aside is deleted, unless it is the recorded install with an edit that was made while the new
     * version was downloaded. It is checked first, so a folder Agent-Memory did not install is reported.
     */
    const settle =
      (record: ManagedCatalogItem | undefined) =>
      async (aside: string): Promise<OldTree> => {
        if (record) {
          const local = await readLocalTeamTree(aside, record, platform);
          if (!local || local.changed) return "changed";
        }
        try {
          await rm(aside, { recursive: true, force: true });
        } catch {
          console.error("team catalog kept a replaced folder in place");
          return "kept";
        }
        // A recorded tree that is still unchanged (file-manager junk aside) is the install, not a foreign folder.
        return record ? "removed" : "replaced_local";
      };

    /**
     * Remove the folder of a record that no longer belongs to the catalog, edited or not.
     * False when the folder must stay, so the record stays too. `keep` lists folders of current items:
     * a folder that is one of them (same disk entry under another spelling) is theirs and is not touched.
     */
    const retire = async (old: ManagedCatalogItem, keep: readonly string[]): Promise<boolean> => {
      const dest = catalogDest(deps.paths, old.kind, old.name);
      if (!dest) return false;
      if (!(await pathExists(dest))) return true;
      const root = catalogRoot(deps.paths, old.kind);
      if (!(await ownParentInside(dest, root, false, deps.paths)) || !(await strictlyInside(root, dest))) return false;
      for (const other of keep) if (await sameFolder(dest, other)) return true;
      try {
        await rm(dest, { recursive: true, force: true });
        return true;
      } catch {
        return false;
      }
    };

    for (const item of winners) {
      // The record of this exact name first, else one that differs only in case.
      const prior =
        previous.catalogItems.find((entry) => entry.kind === item.kind && entry.name === item.name) ??
        previous.catalogItems.find((entry) => slotKey(entry.kind, entry.name) === slotKey(item.kind, item.name));
      if (prior) consumed.add(prior);
      const dest = catalogDest(deps.paths, item.kind, item.name);
      const issue = (code: CatalogSyncIssue["code"]) =>
        issues.push({ kind: item.kind, name: item.name, teamId: item.team_id, code });
      if (!dest) {
        if (prior) next.push(prior);
        issue("package_rejected");
        console.error("team catalog package rejected");
        continue;
      }
      const root = catalogRoot(deps.paths, item.kind);
      await mkdir(root, { recursive: true });
      // Nothing is written, replaced or removed through a linked catalog folder.
      if (!(await ownParentInside(dest, root, false, deps.paths))) {
        if (prior) next.push(prior);
        issue("folder_taken");
        continue;
      }
      const exists = await pathExists(dest);
      const hash = item.content_hash.toLowerCase();
      // The version that an unchanged copy had before this sync replaces it, for the "updated" line of the hub.
      let updatedFrom: number | undefined;
      // The saved copy that the member's last replace made belongs to one version.
      const backup = prior?.version === item.version ? prior.backup : undefined;
      if (prior && exists) {
        const local = await readLocalTeamTree(dest, prior, platform);
        if (!local) {
          // A folder that cannot be read is left as it is: it may hold work that sync would delete.
          next.push(prior);
          issue("folder_taken");
          continue;
        }
        // The version that the copy had before, for the "updated" line of the hub.
        const from = item.version > prior.version ? prior.version : item.version === prior.version ? prior.updatedFrom : undefined;
        if (local.changed) {
          // A copy that equals the server version is taken over without a write; any other edit stays, whatever the server has.
          const equal = local.unsendable.length === 0 && local.hash === hash;
          // One read of the server package serves both uses of it below.
          let read: Promise<TeamCatalogPackage> | undefined;
          const live = () =>
            (read ??= deps.api.getTeamCatalogItem(current.origin, current.instanceId, current.key, { teamId: item.team_id, kind: item.kind, name: item.name }));
          const record = equal ? keepHeld(prior, ownedRecord(item, hashDiskTree(local.files), executablesOf(local.files), from, backup)) : await holdTeamVersion(prior, item, live, issue);
          next.push(record);
          if (!equal && prior.itemId === item.item_id && item.version > prior.version) overtaken.push({ record, item });
          // An edited folder keeps the skills that a newer version removed, so the member is told which ones.
          if (!equal && prior.itemId === item.item_id && item.version > prior.version) {
            const removed = await removedSkills(current, item, prior.version, live);
            if (removed.length > 0) issues.push({ kind: item.kind, name: item.name, teamId: item.team_id, code: "removal_held", removedSkills: removed });
          }
          continue;
        }
        if (
          prior.diskHash &&
          prior.contentHash === hash &&
          (await strictlyInside(catalogRoot(deps.paths, item.kind), dest)) &&
          // A new spelling of the name reinstalls, so the folder takes it and the record keeps matching it.
          prior.name === item.name &&
          // A record without the executable paths is renewed by a download, so win32 gets them recorded.
          (prior.executables !== undefined || platform !== "win32") &&
          (await installedTreeMatches(dest, item.kind, { diskHash: prior.diskHash, contentHash: prior.contentHash }, platform))
        ) {
          next.push(keepHeld(prior, ownedRecord(item, prior.diskHash, prior.executables, prior.updatedFrom, backup)));
          continue;
        }
        updatedFrom = from;
      }
      // The record stays while its folder is there, edited or not: sync must never take an edited folder for one it did
      // not install, and a record gives no team rights to a folder that differs from it (managed-home checks the folder).
      const keepPrior = async () => {
        const priorDest = prior && catalogDest(deps.paths, prior.kind, prior.name);
        if (prior && priorDest && (await pathExists(priorDest))) next.push(prior);
      };
      let pack: TeamCatalogPackage;
      try {
        pack = await deps.api.getTeamCatalogItem(current.origin, current.instanceId, current.key, {
          teamId: item.team_id,
          kind: item.kind,
          name: item.name,
        });
      } catch (error) {
        await keepPrior();
        issue("download_failed");
        const name = error instanceof InventoryApiError ? error.kind : error instanceof Error ? error.name : "unknown";
        console.error(`team catalog get failed (${name})`);
        continue;
      }
      const files = verifyTeamPackage(item, pack);
      if (!files) {
        await keepPrior();
        issue("package_rejected");
        console.error("team catalog package rejected");
        continue;
      }
      try {
        const old = await installTree(dest, files, settle(prior), () => ownParentInside(dest, root, false, deps.paths));
        if (old === "changed") {
          await keepPrior();
          continue;
        }
        if (old === "kept" || old === "refused") {
          await keepPrior();
          issue("folder_taken");
          continue;
        }
        next.push(keepHeld(prior, ownedRecord(item, hashDiskTree(files), executablesOf(files), updatedFrom, backup)));
        if (old === "replaced_local") issue("replaced_local_copy");
        // The record was written for another spelling of this name: its own folder goes, unless it is this one.
        if (prior && prior.name !== item.name && !(await retire(prior, [dest]))) next.push(prior);
      } catch (error) {
        await keepPrior();
        issue("write_failed");
        console.error(`team catalog write failed (${error instanceof Error ? error.name : "unknown"})`);
      }
    }

    for (const old of previous.catalogItems) {
      if (consumed.has(old)) continue;
      // A failed list keeps what this account asked for, as it was.
      if (listFailed && asked.has(`${old.teamId}\0${old.name}`)) {
        next.push(old);
        continue;
      }
      if (!(await retire(old, winnerDests))) next.push(old);
    }

    const records = await dropHeld(next);
    const latest = (await deps.store.readManaged()) ?? previous;
    // The opt-in list is written here too, so a file from an older build keeps what it installed, for this account.
    await deps.store.writeManaged({ ...latest, catalogItems: records, optedIn: adoptOptIns(latest, current.userId) });
    return {
      userId: current.userId,
      listFailed,
      issues,
      ...(listFailed ? {} : { stamp: stampOf(current.userId, asked, listed) }),
      ...(overtaken.length > 0 ? { overtaken } : {}),
    };
  }

  /** The stamp of the catalog as it is now, from one list request. Null: signed out, or the list failed. Writes nothing. */
  async function catalogStamp(): Promise<string | null> {
    const current = await session();
    if (!current) return null;
    let listed: TeamCatalogItemSummary[];
    try {
      listed = await deps.api.listTeamCatalog(current.origin, current.instanceId, current.key);
    } catch (error) {
      console.error(`team catalog check failed (${error instanceof InventoryApiError ? error.kind : error instanceof Error ? error.name : "unknown"})`);
      return null;
    }
    const file = (await deps.store.readManaged()) ?? EMPTY_MANAGED;
    return stampOf(current.userId, new Set(optedInOf(file, current.userId).map((item) => `${item.teamId}\0${item.name}`)), listed);
  }

  /**
   * Unqueued body of `optIn`, for a caller that holds `enqueue` and syncs next. Opt-ins belong to the signed-in
   * account. A plugin name is one slot in every tool, so a name another team already holds here is refused.
   * `inCatalogOnly`: a request from the member must name a plugin of the signed-in account's current catalog.
   */
  async function changeOptIn(item: OptedInPlugin, on: boolean, inCatalogOnly = false): Promise<OptInChange> {
    const current = await session();
    if (!current) return { ok: false, reason: "signed_out" };
    if (on && inCatalogOnly) {
      let listed: TeamCatalogItemSummary[];
      try {
        listed = await deps.api.listTeamCatalog(current.origin, current.instanceId, current.key);
      } catch (error) {
        console.error(`team catalog list failed (${error instanceof InventoryApiError ? error.kind : error instanceof Error ? error.name : "unknown"})`);
        return { ok: false, reason: "catalog_unavailable" };
      }
      if (!listed.some((row) => row.kind === "plugin" && row.team_id === item.teamId && row.name === item.name)) return { ok: false, reason: "not_in_catalog" };
    }
    const file = (await deps.store.readManaged()) ?? EMPTY_MANAGED;
    const all = adoptOptIns(file, current.userId);
    const same = (entry: OptedInPlugin) => entry.userId === current.userId && entry.teamId === item.teamId && entry.name === item.name;
    if (on) {
      const key = slotKey("plugin", item.name);
      const holder =
        file.catalogItems.find((row) => slotKey(row.kind, row.name) === key && row.teamId !== item.teamId) ??
        all.find((entry) => entry.userId === current.userId && slotKey("plugin", entry.name) === key && entry.teamId !== item.teamId);
      if (holder) return { ok: false, reason: "name_taken", teamId: holder.teamId };
    }
    const rest = all.filter((entry) => !same(entry));
    await deps.store.writeManaged({ ...file, optedIn: on ? [...rest, { ...item, userId: current.userId }] : rest });
    return { ok: true };
  }

  /** Unqueued read-modify-write of the pending upload records: `change` returns the records that stay. */
  async function changeUploads(change: (rows: readonly PendingUpload[]) => PendingUpload[]): Promise<void> {
    const file = (await deps.store.readManaged()) ?? EMPTY_MANAGED;
    await deps.store.writeManaged({ ...file, pendingUploads: change(file.pendingUploads ?? []) });
  }

  return {
    /** Unqueued body. Callers that already hold `enqueue` use this; `sync` takes the queue. */
    syncOnce,
    catalogStamp,
    changeUploads,
    /** A member's request is waiting: remember what to do on this machine when it is decided. */
    trackUpload: (upload: PendingUpload) =>
      enqueue(() => changeUploads((rows) => [...rows.filter((row) => row.requestId !== upload.requestId), upload])),
    changeOptIn,
    /** The member asked for this plugin on this machine. The next sync installs it. */
    optIn: (item: OptedInPlugin) => enqueue(() => changeOptIn(item, true)),
    sync: () =>
      enqueue(() => syncOnce()).then(
        () => undefined,
        (error: unknown) => {
          console.error(`team catalog sync failed (${error instanceof Error ? error.name : "unknown"})`);
        },
      ),
  };
}

export type TeamCatalogSync = ReturnType<typeof createTeamCatalogSync>;
