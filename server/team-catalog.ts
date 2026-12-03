import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { credentialMatchesOrigin } from "../shared/view";
import { localSkillNameError } from "../shared/inventory";
import { PUBLISH_MAX_FILES } from "../shared/publish";
import { agentMemoryPluginsDir, agentMemorySkillsDir, type Paths } from "./harness-paths";
import { isStrictlyInside, MANIFEST_FILES } from "./local-tree";
import { moveToBackup, ownParentInside } from "./backup";
import type { MachineSettings } from "./login-machine";
import {
  InventoryApiError,
  type InventoryApi,
  type TeamCatalogItemSummary,
  type TeamCatalogPackage,
} from "./inventory-api";
import type { ManagedCatalogItem, ManagedFile, Store } from "./store";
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
  catalogItems: [],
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
  code: "package_rejected" | "download_failed" | "write_failed" | "folder_taken" | "replaced_local_copy" | "name_conflict";
}

export interface CatalogSyncResult {
  /** The account this pull ran for, or null when no session was usable and nothing ran. */
  userId: string | null;
  /** The catalog list failed, so no item was checked. */
  listFailed: boolean;
  issues: CatalogSyncIssue[];
}

export interface TeamCatalogDeps {
  store: Pick<Store, "readManaged" | "writeManaged" | "readCredential">;
  readSettings(): Promise<MachineSettings>;
  api: Pick<InventoryApi, "listTeamCatalog" | "getTeamCatalogItem">;
  paths: Paths;
  now?: () => number;
  /** Shared with managed-home reconcile so the two cannot interleave. */
  enqueue?: WorkQueue;
  /** `win32` ignores the executable bit. Every other platform compares it. */
  platform?: NodeJS.Platform;
}

/** Byte-for-byte team catalog hash. Paths are already in code-unit order. */
export function hashTeamCatalogFiles(files: readonly PreparedCatalogFile[]): string {
  const ordered = [...files].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const hash = createHash("sha256");
  for (const file of ordered) {
    hash.update(file.path, "utf8");
    hash.update("\0", "utf8");
    hash.update(file.executable ? "1" : "0", "utf8");
    hash.update("\0", "utf8");
    hash.update(file.bytes);
    hash.update("\0", "utf8");
  }
  return hash.digest("hex");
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
 * case-insensitive disk. The newest item wins, then the smaller team id, then the name. An item that lost its
 * slot to a differently written name is returned in `conflicts`; the same name from another team is not.
 */
function selectWinners(items: readonly TeamCatalogItemSummary[]): { winners: TeamCatalogItemSummary[]; conflicts: TeamCatalogItemSummary[] } {
  const groups = new Map<string, TeamCatalogItemSummary[]>();
  for (const item of items) {
    const key = slotKey(item.kind, item.name);
    const list = groups.get(key) ?? [];
    list.push(item);
    groups.set(key, list);
  }
  const winners: TeamCatalogItemSummary[] = [];
  const conflicts: TeamCatalogItemSummary[] = [];
  for (const group of groups.values()) {
    group.sort((left, right) => {
      if (left.updated_at_ms !== right.updated_at_ms) return right.updated_at_ms - left.updated_at_ms;
      if (left.team_id !== right.team_id) return left.team_id < right.team_id ? -1 : 1;
      return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
    });
    winners.push(group[0]);
    conflicts.push(...group.slice(1).filter((item) => item.name !== group[0].name));
  }
  return { winners, conflicts };
}

/** Names that differ only in case share a folder on some disks, so records and folders are matched by this key. */
function slotKey(kind: "skill" | "plugin", name: string): string {
  return `${kind}\0${name.toLowerCase()}`;
}

function catalogRoot(paths: Paths, kind: "skill" | "plugin"): string {
  return kind === "skill" ? agentMemorySkillsDir(paths) : agentMemoryPluginsDir(paths);
}

function catalogDest(paths: Paths, kind: "skill" | "plugin", name: string): string | null {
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

async function writeTree(temp: string, files: readonly PreparedCatalogFile[]): Promise<void> {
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

/** What happened to the tree that was at the destination when the new one took its place. `refused`: nothing changed. */
type OldTree = "none" | "removed" | "backed_up" | "kept" | "refused";

/**
 * Write the new tree next to `dest`, move whatever is at `dest` aside, and put the new tree in place.
 * `settleOld` decides about the old tree only after it was moved aside, so a change made to it during
 * the download is still seen. If the new tree cannot be put in place, the old one goes back, or, when
 * something else took `dest` meanwhile, it is settled too.
 * `guard` says that `dest` is still reached through its own, unlinked catalog folder. It runs right before
 * the staging and again right before the swap, because the download in between can take long enough for the
 * folder to be replaced by a link; when it fails nothing is changed and the result is `refused`.
 */
async function installTree(
  dest: string,
  files: readonly PreparedCatalogFile[],
  settleOld: (aside: string) => Promise<OldTree>,
  guard: () => Promise<boolean>,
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
  const outcome = await settleOld(aside);
  if (outcome === "kept") {
    // The old tree could not be removed or backed up, so it goes back and the new one is dropped.
    try {
      await rename(dest, `${temp}.new`);
      await rename(aside, dest);
      await rm(`${temp}.new`, { recursive: true, force: true });
    } catch {
      console.error("team catalog could not put a replaced folder back");
    }
  }
  return outcome;
}

function ownedRecord(item: TeamCatalogItemSummary, diskHash: string, executables?: readonly string[]): ManagedCatalogItem {
  return {
    kind: item.kind,
    name: item.name,
    teamId: item.team_id,
    itemId: item.item_id,
    version: item.version,
    contentHash: item.content_hash.toLowerCase(),
    diskHash,
    ...(executables ? { executables: [...executables] } : {}),
  };
}

/** Same disk entry, so two names that differ in case on a case-insensitive disk are one folder. */
export async function sameFolder(left: string, right: string): Promise<boolean> {
  try {
    const [a, b] = await Promise.all([lstat(left), lstat(right)]);
    if (a.ino !== 0 && a.ino === b.ino && a.dev === b.dev) return true;
    // Some file systems report no usable inode, so the resolved path decides.
    return (await realpath(left)) === (await realpath(right));
  } catch {
    return false;
  }
}

async function collectInstalledTree(dest: string, platform: NodeJS.Platform): Promise<PreparedCatalogFile[] | null> {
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

/**
 * Pulls the signed-in user's team catalog into `~/.agent-memory`.
 * A list failure leaves the previous directories in place.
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

  /** Returns why an item was not installed or updated. */
  async function syncOnce(): Promise<CatalogSyncResult> {
    const issues: CatalogSyncIssue[] = [];
    const current = await session();
    if (!current) return { userId: null, listFailed: false, issues };
    let listed: TeamCatalogItemSummary[];
    try {
      listed = await deps.api.listTeamCatalog(current.origin, current.instanceId, current.key);
    } catch (error) {
      const name = error instanceof InventoryApiError ? error.kind : error instanceof Error ? error.name : "unknown";
      console.error(`team catalog list failed (${name})`);
      return { userId: current.userId, listFailed: true, issues };
    }
    // The team catalog holds plugins only. A skill item installed earlier is no winner, so the cleanup below removes it.
    const { winners, conflicts } = selectWinners(listed.filter((item) => item.kind === "plugin"));
    for (const item of conflicts) issues.push({ kind: item.kind, name: item.name, teamId: item.team_id, code: "name_conflict" });
    const previous = (await deps.store.readManaged()) ?? EMPTY_MANAGED;
    const next: ManagedCatalogItem[] = [];
    // Records a winner took over; the cleanup below does not treat them as removed items.
    const consumed = new Set<ManagedCatalogItem>();
    const winnerDests = winners.flatMap((item) => catalogDest(deps.paths, item.kind, item.name) ?? []);
    // Only the tree this sync installed, unchanged since, may be replaced or removed without a backup.
    const intactCopy = async (dest: string, kind: "skill" | "plugin", record: ManagedCatalogItem | undefined) =>
      !!record?.diskHash &&
      (await strictlyInside(catalogRoot(deps.paths, kind), dest)) &&
      (await installedTreeMatches(dest, kind, { diskHash: record.diskHash, contentHash: record.contentHash }, platform));
    /** A tree moved aside: removed when it is still the recorded install, else kept in the backups. */
    const settle =
      (kind: "skill" | "plugin", name: string, record: ManagedCatalogItem | undefined) =>
      async (aside: string): Promise<OldTree> => {
        if (record?.diskHash && (await installedTreeMatches(aside, kind, { diskHash: record.diskHash, contentHash: record.contentHash }, platform))) {
          await rm(aside, { recursive: true, force: true });
          return "removed";
        }
        if (await moveToBackup(deps.paths, "agent-memory", aside, now, catalogRoot(deps.paths, kind), name)) return "backed_up";
        console.error("team catalog kept a replaced folder in place");
        return "kept";
      };

    /**
     * Remove the folder of a record that no longer belongs to the catalog. An edited tree goes to the backups.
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
      // Moved aside first, so the check sees the tree that is removed. An edited tree goes to the backups,
      // and when that fails it goes back and the record stays for the next pull.
      const aside = join(root, `.tmp-${randomBytes(6).toString("hex")}.old`);
      try {
        await rename(dest, aside);
      } catch {
        return false;
      }
      if ((await settle(old.kind, old.name, old)(aside)) === "kept") {
        await rename(aside, dest).catch(() => undefined);
        return false;
      }
      return true;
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
      if (
        prior?.diskHash &&
        prior.contentHash === hash &&
        exists &&
        (await strictlyInside(catalogRoot(deps.paths, item.kind), dest)) &&
        // A new spelling of the name reinstalls, so the folder takes it and the record keeps matching it.
        prior.name === item.name &&
        // A record without the executable paths is renewed by a download, so win32 gets them recorded.
        (prior.executables !== undefined || platform !== "win32") &&
        (await installedTreeMatches(dest, item.kind, { diskHash: prior.diskHash, contentHash: prior.contentHash }, platform))
      ) {
        next.push(ownedRecord(item, prior.diskHash, prior.executables));
        continue;
      }
      // The record stays only while its folder is still that install. A record for an edited or missing folder
      // would claim a version that is not on disk, and would let a tool copy be replaced by it.
      const keepPrior = async () => {
        const priorDest = prior && catalogDest(deps.paths, prior.kind, prior.name);
        if (prior && priorDest && (await intactCopy(priorDest, item.kind, prior))) next.push(prior);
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
        const old = await installTree(dest, files, settle(item.kind, item.name, prior), () => ownParentInside(dest, root, false, deps.paths));
        if (old === "kept" || old === "refused") {
          await keepPrior();
          issue("folder_taken");
          continue;
        }
        next.push(
          ownedRecord(
            item,
            hashDiskTree(files),
            files.filter((file) => file.executable).map((file) => file.path).sort(),
          ),
        );
        if (old === "backed_up") issue("replaced_local_copy");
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
      if (!(await retire(old, winnerDests))) next.push(old);
    }

    const latest = (await deps.store.readManaged()) ?? previous;
    await deps.store.writeManaged({
      version: 1,
      symlinks: latest.symlinks,
      agyPlugins: latest.agyPlugins,
      cursorPlugins: latest.cursorPlugins,
      catalogItems: next,
    });
    return { userId: current.userId, listFailed: false, issues };
  }

  return {
    /** Unqueued body. Callers that already hold `enqueue` use this; `sync` takes the queue. */
    syncOnce,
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
