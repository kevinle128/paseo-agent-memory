import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { credentialMatchesOrigin } from "../shared/view";
import { localSkillNameError } from "../shared/inventory";
import { PUBLISH_MAX_FILES } from "../shared/publish";
import { agentMemoryPluginsDir, agentMemorySkillsDir, type Paths } from "./harness-paths";
import { isStrictlyInside, MANIFEST_FILES } from "./local-tree";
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
  code: "package_rejected" | "download_failed" | "write_failed" | "folder_taken";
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

function selectWinners(items: readonly TeamCatalogItemSummary[]): TeamCatalogItemSummary[] {
  const groups = new Map<string, TeamCatalogItemSummary[]>();
  for (const item of items) {
    const key = `${item.kind}\0${item.name}`;
    const list = groups.get(key) ?? [];
    list.push(item);
    groups.set(key, list);
  }
  const winners: TeamCatalogItemSummary[] = [];
  for (const group of groups.values()) {
    group.sort((left, right) => {
      if (left.updated_at_ms !== right.updated_at_ms) return right.updated_at_ms - left.updated_at_ms;
      return left.team_id < right.team_id ? -1 : left.team_id > right.team_id ? 1 : 0;
    });
    winners.push(group[0]);
  }
  return winners;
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

async function swapTree(temp: string, dest: string): Promise<void> {
  const backup = `${temp}.bak`;
  let moved = false;
  try {
    const info = await lstat(dest);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("refused");
    await rename(dest, backup);
    moved = true;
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
    if (moved) await rename(backup, dest).catch(() => undefined);
    throw error;
  }
  if (moved) await rm(backup, { recursive: true, force: true });
}

async function installTree(dest: string, files: readonly PreparedCatalogFile[]): Promise<void> {
  const parent = dirname(dest);
  await mkdir(parent, { recursive: true });
  const temp = join(parent, `.tmp-${randomBytes(6).toString("hex")}`);
  try {
    await writeTree(temp, files);
    await swapTree(temp, dest);
  } catch (error) {
    await rm(temp, { recursive: true, force: true });
    throw error;
  }
}

function ownedRecord(item: TeamCatalogItemSummary, diskHash: string): ManagedCatalogItem {
  return {
    kind: item.kind,
    name: item.name,
    teamId: item.team_id,
    itemId: item.item_id,
    version: item.version,
    contentHash: item.content_hash.toLowerCase(),
    diskHash,
  };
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
async function installedTreeMatches(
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
    const winners = selectWinners(listed);
    const winnerKeys = new Set(winners.map((item) => `${item.kind}\0${item.name}`));
    const previous = (await deps.store.readManaged()) ?? EMPTY_MANAGED;
    const next: ManagedCatalogItem[] = [];

    for (const item of winners) {
      const prior = previous.catalogItems.find((entry) => entry.kind === item.kind && entry.name === item.name);
      const dest = catalogDest(deps.paths, item.kind, item.name);
      const issue = (code: CatalogSyncIssue["code"]) =>
        issues.push({ kind: item.kind, name: item.name, teamId: item.team_id, code });
      if (!dest) {
        if (prior) next.push(prior);
        issue("package_rejected");
        console.error("team catalog package rejected");
        continue;
      }
      const exists = await pathExists(dest);
      if (exists && !prior) {
        issue("folder_taken");
        continue;
      }
      const hash = item.content_hash.toLowerCase();
      if (
        prior?.diskHash &&
        prior.contentHash === hash &&
        exists &&
        (await strictlyInside(catalogRoot(deps.paths, item.kind), dest)) &&
        (await installedTreeMatches(dest, item.kind, { diskHash: prior.diskHash, contentHash: prior.contentHash }, platform))
      ) {
        next.push(ownedRecord(item, prior.diskHash));
        continue;
      }
      // A record without its folder would show a version that is not on disk; without it, the next pull downloads again.
      const keepPrior = () => {
        if (prior && exists) next.push(prior);
      };
      let pack: TeamCatalogPackage;
      try {
        pack = await deps.api.getTeamCatalogItem(current.origin, current.instanceId, current.key, {
          teamId: item.team_id,
          kind: item.kind,
          name: item.name,
        });
      } catch (error) {
        keepPrior();
        issue("download_failed");
        const name = error instanceof InventoryApiError ? error.kind : error instanceof Error ? error.name : "unknown";
        console.error(`team catalog get failed (${name})`);
        continue;
      }
      const files = verifyTeamPackage(item, pack);
      if (!files) {
        keepPrior();
        issue("package_rejected");
        console.error("team catalog package rejected");
        continue;
      }
      try {
        await installTree(dest, files);
        next.push(ownedRecord(item, hashDiskTree(files)));
      } catch (error) {
        keepPrior();
        issue("write_failed");
        console.error(`team catalog write failed (${error instanceof Error ? error.name : "unknown"})`);
      }
    }

    for (const old of previous.catalogItems) {
      if (winnerKeys.has(`${old.kind}\0${old.name}`)) continue;
      const dest = catalogDest(deps.paths, old.kind, old.name);
      if (!dest) {
        next.push(old);
        continue;
      }
      if (!(await pathExists(dest))) continue;
      if (!(await strictlyInside(catalogRoot(deps.paths, old.kind), dest))) {
        next.push(old);
        continue;
      }
      await rm(dest, { recursive: true, force: true });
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
