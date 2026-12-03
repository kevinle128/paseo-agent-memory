import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cp, lstat, mkdir, readdir, readlink, realpath, rename, rm, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { WINDOWS_ENV } from "./hooks-installer";
import {
  agyConfigSkillsDir,
  agyPluginsDir,
  agentMemoryDir,
  agentMemoryPluginsDir,
  agentMemorySkillsDir,
  claudeDir,
  codexDir,
  cursorLocalPluginsDir,
  cursorSkillsDir,
  detectManagedTargets,
  findAgyBinary,
  searchDirs,
  type ManagedTargetId,
  type Paths,
} from "./harness-paths";
import { moveToBackup, ownParentInside } from "./backup";
import { hashTree, isStrictlyInside, loadLocalCatalog, type LocalSkill } from "./local-tree";
import { installedTreeMatches, sameFolder } from "./team-catalog";
import type { ManagedFile, Store } from "./store";
import type { WorkQueue } from "./work-queue";

const AGY_TIMEOUT_MS = 60_000;

export interface AgyRun {
  argv: ["plugin", "install", string] | ["plugin", "uninstall", string];
  signal: AbortSignal;
}

export type AgyRunner = (run: AgyRun) => Promise<void>;

export interface ManagedConflict {
  target: string;
  targetId: ManagedTargetId;
  name: string;
  kind: "skill" | "plugin";
  /** The team catalog item: the plugin name for a skill inside a plugin, else `name`. */
  item: string;
}

/** A catalog item that this pass left set up in a tool. */
export interface ManagedDelivery {
  kind: "skill" | "plugin";
  name: string;
  targetId: ManagedTargetId;
}

export interface ManagedLimitation {
  code:
    | "agy_cli_missing"
    | "agy_plugin_command_failed"
    | "codex_plugin_requires_marketplace"
    | "claude_plugin_skills_only"
    | "cursor_plugin_copy_failed";
  targetId: ManagedTargetId;
  name: string;
}

export interface ManagedReport {
  targets: ManagedTargetId[];
  /** Destinations left untouched because they were not our symlink or copy. */
  conflicts: ManagedConflict[];
  limitations: ManagedLimitation[];
  delivered: ManagedDelivery[];
  /** Team items whose destination held a copy we did not install: that copy went to the backups folder. */
  replaced: ManagedDelivery[];
}

export interface ManagedHomeDeps {
  store: Pick<Store, "readManaged" | "writeManaged">;
  paths: Paths;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  detect?: typeof detectManagedTargets;
  /** Replaces the `agy` process. When omitted, the binary is spawned directly. */
  runAgy?: AgyRunner;
  findAgy?: typeof findAgyBinary;
  agyTimeoutMs?: number;
  platform?: NodeJS.Platform;
  /** Passed to binary search. Production leaves this unset so the usual system directories stay. */
  systemDirs?: readonly string[];
  /** Shared with team-catalog sync so the two cannot interleave on disk or `managed.json`. */
  enqueue?: WorkQueue;
  /** Names the backup folders. */
  now?: () => number;
}

interface DesiredLink {
  target: string;
  source: string;
  targetId: ManagedTargetId;
  name: string;
  kind: "skill" | "plugin";
  item: string;
}

const EMPTY_MANAGED: ManagedFile = {
  version: 1,
  symlinks: [],
  agyPlugins: [],
  cursorPlugins: [],
  catalogItems: [],
};

class ManagedCommandError extends Error {
  constructor(readonly code: "timeout" | "aborted" | "exit" | "spawn") {
    super(code);
    this.name = "ManagedCommandError";
  }
}

function skillDir(paths: Paths, target: ManagedTargetId): string | null {
  if (target === "claude") return join(claudeDir(paths), "skills");
  if (target === "codex") return join(codexDir(paths), "skills");
  if (target === "agy") return agyConfigSkillsDir(paths);
  if (target === "cursor") return cursorSkillsDir(paths);
  return null;
}

const KILL_GRACE_MS = 1_000;

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name] ?? env[name.toLowerCase()];
  return typeof direct === "string" && direct.length > 0 ? direct : undefined;
}

/** Child environment for `agy`. Daemon secrets are not copied. Windows receives the installer allowlist. */
export function agyProcessEnv(
  env: NodeJS.ProcessEnv,
  paths: Paths,
  platform: NodeJS.Platform = process.platform,
  systemDirs?: readonly string[],
): NodeJS.ProcessEnv {
  const search = searchDirs(env, paths, {
    platform,
    ...(systemDirs !== undefined ? { systemDirs } : {}),
  });
  const out: NodeJS.ProcessEnv = {
    HOME: paths.home,
    PATH: search.join(platform === "win32" ? ";" : delimiter),
    LANG: env.LANG && env.LANG.length > 0 ? env.LANG : "C.UTF-8",
    TMPDIR: env.TMPDIR && env.TMPDIR.length > 0 ? env.TMPDIR : tmpdir(),
    USER: env.USER && env.USER.length > 0 ? env.USER : "user",
  };
  const xdg = envValue(env, "XDG_CONFIG_HOME");
  if (xdg) out.XDG_CONFIG_HOME = xdg;
  if (platform === "win32") {
    for (const name of WINDOWS_ENV) {
      const value = envValue(env, name);
      if (value) out[name] = value;
    }
  }
  return out;
}

/**
 * `.exe` is spawned directly. `.cmd` and `.bat` go through `cmd.exe /d /s /c` with every
 * argument quoted, because Node refuses `shell: false` for those extensions (EINVAL) and a
 * shell string would interpret `&`, `|`, and `%`.
 */
export function agySpawnPlan(
  binary: string,
  argv: readonly string[],
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): { file: string; args: string[]; shell: false; verbatim: boolean } | null {
  if ([binary, ...argv].some((part) => /[\0\r\n]/.test(part))) return null;
  if (platform === "win32" && /\.(cmd|bat)$/i.test(binary)) {
    const quoted = [binary, ...argv].map(quoteCmdArgument);
    if (quoted.some((part) => part === null)) return null;
    return {
      file: envValue(env, "ComSpec") ?? envValue(env, "COMSPEC") ?? "cmd.exe",
      args: ["/d", "/s", "/c", quoted.join(" ")],
      shell: false,
      verbatim: true,
    };
  }
  return { file: binary, args: [...argv], shell: false, verbatim: false };
}

function quoteCmdArgument(value: string): string | null {
  if (/[\0\r\n]/.test(value)) return null;
  return `"${value.replace(/[%!^"&|<>()]/g, (char) => `^${char}`)}"`;
}

function signalChild(child: ChildProcess, signalName: NodeJS.Signals, platform: NodeJS.Platform): void {
  if (!child.pid) return;
  try {
    if (platform !== "win32") process.kill(-child.pid, signalName);
    else child.kill(signalName);
  } catch {
    try {
      child.kill(signalName);
    } catch {
      // The process has already exited.
    }
  }
}

function spawnAgy(
  binary: string,
  argv: AgyRun["argv"],
  env: NodeJS.ProcessEnv,
  paths: Paths,
  signal: AbortSignal,
  timeoutMs: number,
  platform: NodeJS.Platform,
  systemDirs?: readonly string[],
): Promise<void> {
  if (signal.aborted) return Promise.reject(new ManagedCommandError("aborted"));
  const plan = agySpawnPlan(binary, argv, platform, env);
  if (!plan) return Promise.reject(new ManagedCommandError("spawn"));
  return new Promise((resolve, reject) => {
    const child = spawn(plan.file, plan.args, {
      env: agyProcessEnv(env, paths, platform, systemDirs),
      shell: false,
      stdio: "ignore",
      windowsHide: true,
      detached: platform !== "win32",
      windowsVerbatimArguments: plan.verbatim,
    });
    let settled = false;
    let failure: ManagedCommandError | null = null;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: ManagedCommandError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve();
    };
    const stop = (reason: "timeout" | "aborted") => {
      if (failure || settled) return;
      failure = new ManagedCommandError(reason);
      signalChild(child, "SIGTERM", platform);
      killTimer = setTimeout(() => signalChild(child, "SIGKILL", platform), KILL_GRACE_MS);
    };
    const onAbort = () => stop("aborted");
    const timer = setTimeout(() => stop("timeout"), timeoutMs);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    child.on("error", () => finish(failure ?? new ManagedCommandError("spawn")));
    child.on("close", (code) => {
      if (failure) finish(failure);
      else finish(code === 0 ? undefined : new ManagedCommandError("exit"));
    });
  });
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * True when both paths are one disk entry. Compared by the link's own inode, not by where it points:
 * two different links to one source are two entries. Shortcut: a file system with no inode numbers reports false.
 */
async function isSameLinkEntry(left: string, right: string): Promise<boolean> {
  try {
    const [a, b] = await Promise.all([lstat(left), lstat(right)]);
    return a.ino !== 0 && a.ino === b.ino && a.dev === b.dev;
  } catch {
    return false;
  }
}

/**
 * True when `dir` is a real folder whose tree is the recorded install. A record from before the executable bit
 * counted holds the bytes-only hash, and is compared by that.
 */
async function treeIsRecorded(dir: string, expected: { contentHash: string; treeHash?: string }, platform: NodeJS.Platform): Promise<boolean> {
  try {
    const info = await lstat(dir);
    if (!info.isDirectory() || info.isSymbolicLink()) return false;
    // hashTree wants the resolved path: a respelled name on a case-insensitive disk is not the on-disk spelling.
    const hashed = await hashTree(await realpath(dir), platform);
    return hashed.ok && (expected.treeHash ? hashed.modeHash === expected.treeHash : hashed.hash === expected.contentHash);
  } catch {
    return false;
  }
}

/**
 * Link `target` to `source`. Without `override`, anything else at `target` is a conflict. With it, a
 * stale link into the catalog is ours and is replaced, and anything else is handed to `override`
 * (the backup move) first.
 */
async function ensureSymlink(
  target: string,
  source: string,
  override?: { catalogReal: string; paths: Paths; moveAside: (target: string) => Promise<string | null> },
): Promise<"linked" | "replaced" | "conflict"> {
  try {
    await mkdir(dirname(target), { recursive: true });
  } catch {
    return "conflict";
  }
  let replaced = false;
  let backup: string | null = null;
  try {
    const info = await lstat(target);
    if (info.isSymbolicLink()) {
      try {
        if ((await realpath(target)) === source) return "linked";
      } catch {
        // A dangling link is handled like any other entry below.
      }
    }
    if (!override) return "conflict";
    // Nothing is replaced through a linked tool folder: it may be a repository the user works in.
    if (!(await ownParentInside(target, undefined, false, override.paths))) return "conflict";
    if (await isCatalogLink(target, override.catalogReal)) {
      try {
        await unlink(target);
      } catch {
        return "conflict";
      }
    } else {
      backup = await override.moveAside(target);
      if (!backup) return "conflict";
      replaced = true;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "conflict";
  }
  try {
    await symlink(source, target);
    return replaced ? "replaced" : "linked";
  } catch {
    if (backup && !(await pathExists(target))) await rename(backup, target).catch(() => undefined);
    return "conflict";
  }
}

function pointsInside(candidate: string, rootReal: string): boolean {
  const resolved = resolve(candidate);
  return resolved === rootReal || isStrictlyInside(rootReal, resolved);
}

/** True for a symlink into the catalog, also when its target is gone. */
async function isCatalogLink(target: string, rootReal: string): Promise<boolean> {
  try {
    if (!(await lstat(target)).isSymbolicLink()) return false;
  } catch {
    return false;
  }
  try {
    return pointsInside(await realpath(target), rootReal);
  } catch {
    let raw: string;
    try {
      raw = await readlink(target);
    } catch {
      return false;
    }
    const resolved = isAbsolute(raw) ? raw : resolve(dirname(target), raw);
    // The target is gone, but its folder may still exist: compare by that folder's real path, as rootReal is real.
    try {
      return pointsInside(join(await realpath(dirname(resolved)), basename(resolved)), rootReal);
    } catch {
      return pointsInside(resolved, rootReal);
    }
  }
}

/** Drop a catalog symlink. A link that does not point into the catalog is the user's and stays. */
async function removeSymlinkInside(target: string, rootReal: string): Promise<void> {
  if (await isCatalogLink(target, rootReal)) await unlink(target);
}


/**
 * Replace `targetDir` with a copy of `sourceReal`. The old folder is moved aside first and `settleOld` decides
 * about it there: it returns true once the folder was verified and removed, or kept in the backups. It is never
 * deleted otherwise: when `settleOld` returns false the old folder goes back and the call throws.
 */
async function replaceDirectory(sourceReal: string, targetDir: string, settleOld: (aside: string) => Promise<boolean>): Promise<void> {
  const parent = dirname(targetDir);
  await mkdir(parent, { recursive: true });
  const token = randomBytes(6).toString("hex");
  const temp = join(parent, `.${token}.tmp`);
  const backup = join(parent, `.${token}.bak`);
  await cp(sourceReal, temp, { recursive: true, dereference: true });
  let moved = false;
  try {
    await rename(targetDir, backup);
    moved = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      await rm(temp, { recursive: true, force: true });
      throw error;
    }
  }
  try {
    await rename(temp, targetDir);
  } catch (error) {
    await rm(temp, { recursive: true, force: true });
    if (moved) await rename(backup, targetDir).catch(() => undefined);
    throw error;
  }
  if (!moved || (await settleOld(backup))) return;
  try {
    await rename(targetDir, `${temp}.new`);
    await rename(backup, targetDir);
    await rm(`${temp}.new`, { recursive: true, force: true });
  } catch {
    console.error("cursor plugin could not put a replaced folder back");
  }
  throw new Error("old folder kept");
}

async function directoryInside(parent: string, target: string): Promise<boolean> {
  try {
    const parentReal = await realpath(parent);
    const targetReal = await realpath(target);
    return targetReal === parentReal || isStrictlyInside(parentReal, targetReal);
  } catch {
    return false;
  }
}

function pushLimitation(list: ManagedLimitation[], item: ManagedLimitation): void {
  if (list.some((entry) => entry.code === item.code && entry.targetId === item.targetId && entry.name === item.name)) return;
  list.push(item);
}

function rememberLink(desired: DesiredLink[], seen: Set<string>, link: DesiredLink, conflicts: ManagedConflict[]): void {
  if (seen.has(link.target)) {
    conflicts.push({ target: link.target, targetId: link.targetId, name: link.name, kind: link.kind, item: link.item });
    return;
  }
  seen.add(link.target);
  desired.push(link);
}

/**
 * Publishes `~/.agent-memory/skills` and `~/.agent-memory/plugins` to the tools
 * installed on this machine. One reconcile runs at a time.
 *
 * shortcut: Codex `plugin add` requires a marketplace, so only child skills are linked.
 * shortcut: Cursor rejects a plugin symlink that leaves `~/.cursor/plugins/local`, so the directory is copied.
 */
export function createManagedHome(deps: ManagedHomeDeps) {
  const env = deps.env ?? process.env;
  const signal = deps.signal ?? new AbortController().signal;
  const detect = deps.detect ?? detectManagedTargets;
  const findAgy = deps.findAgy ?? findAgyBinary;
  const timeoutMs = deps.agyTimeoutMs ?? AGY_TIMEOUT_MS;
  const platform = deps.platform ?? process.platform;
  const now = deps.now ?? Date.now;
  const searchOptions = {
    platform,
    ...(deps.systemDirs !== undefined ? { systemDirs: deps.systemDirs } : {}),
  };
  let tail: Promise<void> = Promise.resolve();

  function localEnqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = tail.then(fn, fn);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  const enqueue = deps.enqueue ?? localEnqueue;

  async function runAgy(argv: AgyRun["argv"], binary: string | null): Promise<void> {
    if (signal.aborted) throw new ManagedCommandError("aborted");
    if (deps.runAgy) {
      await deps.runAgy({ argv, signal });
      return;
    }
    if (!binary) throw new ManagedCommandError("spawn");
    await spawnAgy(binary, argv, env, deps.paths, signal, timeoutMs, platform, deps.systemDirs);
  }

  async function reconcileOnce(): Promise<ManagedReport> {
    if (signal.aborted) throw new ManagedCommandError("aborted");
    const paths = deps.paths;
    await mkdir(agentMemorySkillsDir(paths), { recursive: true });
    await mkdir(agentMemoryPluginsDir(paths), { recursive: true });
    const catalog = await loadLocalCatalog(agentMemorySkillsDir(paths), agentMemoryPluginsDir(paths), platform);
    const targets = await detect(paths, env, searchOptions);
    const targetSet = new Set(targets);
    const previous = (await deps.store.readManaged()) ?? EMPTY_MANAGED;
    const memoryReal = await realpath(agentMemoryDir(paths));
    const conflicts: ManagedConflict[] = [];
    const limitations: ManagedLimitation[] = [];
    const desired: DesiredLink[] = [];
    const taken = new Set<string>();
    const agyBinary = deps.runAgy ? "injected" : await findAgy(env, paths, searchOptions);
    const agyAvailable = agyBinary !== null;

    const delivered = new Map<string, ManagedDelivery>();
    const deliver = (kind: ManagedDelivery["kind"], name: string, targetId: ManagedTargetId) =>
      delivered.set(`${kind}\0${name}\0${targetId}`, { kind, name, targetId });
    const replaced: ManagedDelivery[] = [];
    // Only an item the team catalog installed, whose folder is still that install, takes over a destination.
    // An entry the user put in ~/.agent-memory by hand, or a team folder edited since, leaves the tool folder alone.
    const teamItems = new Set<string>();
    const onDisk = new Map<string, Set<string>>();
    for (const item of previous.catalogItems) {
      const root = item.kind === "skill" ? agentMemorySkillsDir(paths) : agentMemoryPluginsDir(paths);
      if (!onDisk.has(root)) onDisk.set(root, new Set(await readdir(root).catch(() => [])));
      // The folder must carry the recorded spelling: on a disk that does not tell `Pack` from `pack` apart, a
      // `pack` folder is not the team's `Pack`, and a local plugin matched only by a folded name never gets the rights.
      if (!onDisk.get(root)!.has(item.name)) continue;
      const intact =
        item.diskHash !== undefined &&
        (await installedTreeMatches(join(root, item.name), item.kind, { diskHash: item.diskHash, contentHash: item.contentHash }, platform));
      if (intact) teamItems.add(`${item.kind}\0${item.name}`);
    }
    const fromTeam = (kind: ManagedDelivery["kind"], item: string) => teamItems.has(`${kind}\0${item}`);
    const moveAside = (targetId: ManagedTargetId, target: string, root: string) => moveToBackup(paths, targetId, target, now, root);
    const cursorRoot = cursorLocalPluginsDir(paths);
    /**
     * A Cursor copy moved aside: deleted only when its tree is the recorded install, else kept in the backups.
     * Returns false when it could not be removed or backed up. `note.backedUp` tells which one happened.
     */
    const settleCursorCopy = (name: string, expected: { contentHash: string; treeHash?: string } | undefined, note: { backedUp: boolean }) => async (aside: string): Promise<boolean> => {
      if (expected && (await treeIsRecorded(aside, expected, platform))) {
        try {
          await rm(aside, { recursive: true, force: true });
          return true;
        } catch {
          // A tree that cannot be removed is not proven to be ours: it goes to the backups below.
        }
      }
      if ((await moveToBackup(paths, "cursor", aside, now, cursorRoot, name)) === null) return false;
      note.backedUp = true;
      return true;
    };
    /** Antigravity folders are never touched through a linked parent. A parent that does not exist yet is fine. */
    const agyGuard = async (installedName: string) => {
      const root = agyPluginsDir(paths);
      const dest = join(root, installedName);
      return dirname(dest) === root && (await ownParentInside(dest, root, true, paths));
    };
    const agyConflict = (installedName: string, name: string): ManagedConflict => ({
      target: join(agyPluginsDir(paths), installedName),
      targetId: "agy",
      name,
      kind: "plugin",
      item: name,
    });

    const addSkillLink = (targetId: ManagedTargetId, skill: LocalSkill, kind: DesiredLink["kind"], item: string) => {
      const root = skillDir(paths, targetId);
      if (!root) return;
      rememberLink(
        desired,
        taken,
        { target: join(root, skill.name), source: skill.real, targetId, name: skill.name, kind, item },
        conflicts,
      );
    };

    for (const targetId of targets) {
      for (const skill of catalog.skills) addSkillLink(targetId, skill, "skill", skill.name);
    }

    for (const plugin of catalog.plugins) {
      if (targetSet.has("claude")) {
        if (plugin.hasClaudeManifest) {
          const root = skillDir(paths, "claude");
          if (root) {
            rememberLink(
              desired,
              taken,
              {
                target: join(root, plugin.name),
                source: plugin.real,
                targetId: "claude",
                name: plugin.name,
                kind: "plugin",
                item: plugin.name,
              },
              conflicts,
            );
          }
        } else {
          for (const skill of plugin.skills) addSkillLink("claude", skill, "plugin", plugin.name);
          if (plugin.claudeSkillsOnly) {
            pushLimitation(limitations, { code: "claude_plugin_skills_only", targetId: "claude", name: plugin.name });
          }
        }
      }
      if (targetSet.has("codex")) {
        for (const skill of plugin.skills) addSkillLink("codex", skill, "plugin", plugin.name);
        if (plugin.codexNeedsMarketplace) {
          pushLimitation(limitations, {
            code: "codex_plugin_requires_marketplace",
            targetId: "codex",
            name: plugin.name,
          });
        }
      }
    }

    const linked: ManagedFile["symlinks"] = [];
    for (const link of desired) {
      const override = fromTeam(link.kind, link.item)
        ? { catalogReal: memoryReal, paths, moveAside: (target: string) => moveAside(link.targetId, target, dirname(link.target)) }
        : undefined;
      const outcome = await ensureSymlink(link.target, link.source, override);
      if (outcome === "conflict") {
        conflicts.push({ target: link.target, targetId: link.targetId, name: link.name, kind: link.kind, item: link.item });
        continue;
      }
      if (outcome === "replaced") replaced.push({ kind: link.kind, name: link.item, targetId: link.targetId });
      linked.push({ target: link.target, source: link.source });
      deliver(link.kind, link.item, link.targetId);
    }
    const desiredTargets = new Set(desired.map((link) => link.target));
    const keptTargets = new Set(linked.map((link) => link.target));
    const retainSource = (source: string) => {
      for (const name of catalog.unreadablePlugins) {
        const marker = `${sep}plugins${sep}${name}`;
        if (source.endsWith(marker) || source.includes(`${marker}${sep}`)) return true;
      }
      for (const name of catalog.unreadableSkills) {
        if (source.endsWith(`${sep}skills${sep}${name}`)) return true;
      }
      return false;
    };
    for (const old of previous.symlinks) {
      if (keptTargets.has(old.target) || desiredTargets.has(old.target)) continue;
      // On a case-insensitive disk the old spelling is the very entry a link of this pass already holds.
      let sameEntry = false;
      for (const item of linked) sameEntry ||= await isSameLinkEntry(item.target, old.target);
      if (sameEntry) continue;
      if (retainSource(old.source)) {
        linked.push(old);
        continue;
      }
      // A link inside a linked tool folder is left there and remembered, so it is not removed through the link.
      if (!(await ownParentInside(old.target, undefined, false, paths))) {
        linked.push(old);
        continue;
      }
      await removeSymlinkInside(old.target, memoryReal);
    }

    const cursorPlugins: ManagedFile["cursorPlugins"] = [];
    for (const plugin of catalog.plugins) {
      const previousCopy = previous.cursorPlugins.find((item) => item.pluginName === plugin.name);
      if (!targetSet.has("cursor")) {
        if (previousCopy) cursorPlugins.push(previousCopy);
        continue;
      }
      const targetDir = join(cursorRoot, plugin.name);
      const exists = await pathExists(targetDir);
      let owned = previous.cursorPlugins.find((item) => item.pluginName === plugin.name && item.targetDir === targetDir);
      // The record of another spelling of this name is ours only when its folder is this very entry.
      if (!owned && exists) {
        for (const item of previous.cursorPlugins) {
          if (item.pluginName.toLowerCase() !== plugin.name.toLowerCase() || item.targetDir === targetDir) continue;
          if (catalog.plugins.some((other) => other.name === item.pluginName)) continue;
          if (await sameFolder(item.targetDir, targetDir)) {
            owned = item;
            break;
          }
        }
      }
      const conflict = () => conflicts.push({ target: targetDir, targetId: "cursor", name: plugin.name, kind: "plugin", item: plugin.name });
      if (
        owned &&
        exists &&
        owned.pluginName === plugin.name &&
        owned.targetDir === targetDir &&
        owned.contentHash === plugin.contentHash &&
        owned.treeHash === plugin.modeHash
      ) {
        cursorPlugins.push(owned);
        deliver("plugin", plugin.name, "cursor");
        continue;
      }
      // Our own copy is replaced in place too, so the same rule applies: never through a linked folder.
      await mkdir(cursorRoot, { recursive: true }).catch(() => undefined);
      if (!(await ownParentInside(targetDir, cursorRoot, false, paths))) {
        if (owned && exists) cursorPlugins.push(owned);
        conflict();
        continue;
      }
      let backup: string | null = null;
      if (exists && !owned) {
        backup = fromTeam("plugin", plugin.name) ? await moveAside("cursor", targetDir, cursorRoot) : null;
        if (!backup) {
          conflict();
          continue;
        }
      }
      // Our own earlier copy is replaced only after its tree matched the record; an edited one goes to the backups.
      const note = { backedUp: false };
      try {
        await replaceDirectory(plugin.real, targetDir, settleCursorCopy(plugin.name, owned, note));
        cursorPlugins.push({ pluginName: plugin.name, targetDir, contentHash: plugin.contentHash, treeHash: plugin.modeHash });
        deliver("plugin", plugin.name, "cursor");
        if (backup || note.backedUp) replaced.push({ kind: "plugin", name: plugin.name, targetId: "cursor" });
      } catch {
        pushLimitation(limitations, { code: "cursor_plugin_copy_failed", targetId: "cursor", name: plugin.name });
        if (owned && exists) cursorPlugins.push(owned);
        // The user's copy goes back, so Cursor is not left without the plugin.
        if (backup && !(await pathExists(targetDir))) await rename(backup, targetDir).catch(() => undefined);
      }
    }
    for (const old of previous.cursorPlugins) {
      if (cursorPlugins.some((item) => item.pluginName === old.pluginName && item.targetDir === old.targetDir)) continue;
      // A record of another spelling whose folder is a current copy: that folder is not removed or backed up.
      let current = false;
      for (const item of cursorPlugins) current ||= await sameFolder(item.targetDir, old.targetDir);
      if (current) continue;
      if (catalog.unreadablePlugins.has(old.pluginName)) {
        cursorPlugins.push(old);
        continue;
      }
      if (old.targetDir !== join(cursorRoot, old.pluginName)) continue;
      if ((await ownParentInside(old.targetDir, cursorRoot, false, paths)) && (await directoryInside(cursorRoot, old.targetDir))) {
        // Moved aside first, so the check sees the tree that is removed. A tree that is not the recorded
        // install goes to the backups, and when that fails it goes back and the record stays for the next pass.
        const aside = join(cursorRoot, `.${randomBytes(6).toString("hex")}.bak`);
        try {
          await rename(old.targetDir, aside);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") cursorPlugins.push(old);
          continue;
        }
        if (!(await settleCursorCopy(old.pluginName, old, { backedUp: false })(aside))) {
          await rename(aside, old.targetDir).catch(() => undefined);
          cursorPlugins.push(old);
        }
      }
    }

    // `override`: a folder we did not install was moved aside; agy forgets that plugin before the install.
    type AgyAction = "keep" | "install" | "override" | "conflict" | "missing-cli" | "inactive";
    const agyPlans: { plugin: (typeof catalog.plugins)[number]; action: AgyAction; backup?: string; previousInstall: ManagedFile["agyPlugins"][number] | undefined }[] = [];
    const claimedNames = new Set<string>();
    // The record of this plugin, or of another spelling of its name whose folder is this very entry.
    const priorAgy = async (plugin: (typeof catalog.plugins)[number]) => {
      const exact = previous.agyPlugins.find((item) => item.pluginName === plugin.name);
      if (exact) return exact;
      const dest = join(agyPluginsDir(paths), plugin.installedName);
      for (const item of previous.agyPlugins) {
        if (item.pluginName.toLowerCase() !== plugin.name.toLowerCase() || catalog.plugins.some((other) => other.name === item.pluginName)) continue;
        if (await sameFolder(join(agyPluginsDir(paths), item.installedName), dest)) return item;
      }
      return undefined;
    };
    for (const plugin of catalog.plugins) {
      const previousInstall = await priorAgy(plugin);
      if (!targetSet.has("agy")) {
        agyPlans.push({ plugin, previousInstall, action: "inactive" });
        if (previousInstall) claimedNames.add(previousInstall.installedName);
        continue;
      }
      if (!agyAvailable) {
        agyPlans.push({ plugin, previousInstall, action: "missing-cli" });
        pushLimitation(limitations, { code: "agy_cli_missing", targetId: "agy", name: plugin.name });
        if (previousInstall) {
          claimedNames.add(previousInstall.installedName);
          // The earlier install stays in Antigravity; only its update is blocked.
          deliver("plugin", plugin.name, "agy");
        }
        continue;
      }
      const dest = join(agyPluginsDir(paths), plugin.installedName);
      const ownsName =
        previousInstall !== undefined &&
        (previousInstall.installedName === plugin.installedName || (await sameFolder(join(agyPluginsDir(paths), previousInstall.installedName), dest)));
      // A name an earlier catalog plugin took stays with it. A directory we do not own is moved aside for
      // a team plugin, and stays untouched for anything else.
      const foreign = !ownsName && (await pathExists(dest));
      const backup =
        foreign && !claimedNames.has(plugin.installedName) && fromTeam("plugin", plugin.name)
          ? await moveAside("agy", dest, agyPluginsDir(paths))
          : null;
      if (claimedNames.has(plugin.installedName) || (foreign && !backup)) {
        agyPlans.push({ plugin, previousInstall, action: "conflict" });
        conflicts.push({ target: dest, targetId: "agy", name: plugin.name, kind: "plugin", item: plugin.name });
        continue;
      }
      claimedNames.add(plugin.installedName);
      if (backup) {
        agyPlans.push({ plugin, previousInstall, action: "override", backup });
        continue;
      }
      const unchanged =
        ownsName &&
        previousInstall !== undefined &&
        previousInstall.pluginName === plugin.name &&
        previousInstall.installedName === plugin.installedName &&
        previousInstall.contentHash === plugin.contentHash &&
        previousInstall.treeHash === plugin.modeHash &&
        (await pathExists(dest));
      agyPlans.push({ plugin, previousInstall, action: unchanged ? "keep" : "install" });
    }
    const ownedNames = new Set<string>(claimedNames);
    const agyPlugins: ManagedFile["agyPlugins"] = [];
    const retainedNames = new Set<string>();
    const binary = agyBinary === "injected" ? null : agyBinary;
    if (agyAvailable && targetSet.has("agy")) {
      for (const old of previous.agyPlugins) {
        if (catalog.unreadablePlugins.has(old.pluginName)) continue;
        if (ownedNames.has(old.installedName) || retainedNames.has(old.installedName)) continue;
        // Another spelling of a name this pass installs or keeps: the same folder, so it is not uninstalled.
        let sameEntry = false;
        for (const name of ownedNames) {
          if (name.toLowerCase() === old.installedName.toLowerCase()) sameEntry ||= await sameFolder(join(agyPluginsDir(paths), name), join(agyPluginsDir(paths), old.installedName));
        }
        if (sameEntry) continue;
        if (!(await agyGuard(old.installedName))) {
          conflicts.push(agyConflict(old.installedName, old.pluginName));
          agyPlugins.push(old);
          retainedNames.add(old.installedName);
          continue;
        }
        const dest = join(agyPluginsDir(paths), old.installedName);
        const existed = await pathExists(dest);
        let saved: string | null = null;
        if (existed && !(await treeIsRecorded(dest, old, platform))) {
          saved = await moveAside("agy", dest, agyPluginsDir(paths));
          if (!saved) {
            conflicts.push(agyConflict(old.installedName, old.pluginName));
            agyPlugins.push(old);
            retainedNames.add(old.installedName);
            continue;
          }
        }
        if (saved || !existed) {
          // The moved or missing folder may still be registered in agy under this name; a failure here means it was not.
          await runAgy(["plugin", "uninstall", old.installedName], binary).catch(() => undefined);
        } else {
          try {
            await runAgy(["plugin", "uninstall", old.installedName], binary);
          } catch {
            pushLimitation(limitations, { code: "agy_plugin_command_failed", targetId: "agy", name: old.pluginName });
            agyPlugins.push(old);
            retainedNames.add(old.installedName);
          }
        }
      }
    }
    for (const plan of agyPlans) {
      const { previousInstall } = plan;
      if (plan.action === "inactive" || plan.action === "missing-cli") {
        if (previousInstall) agyPlugins.push(previousInstall);
        continue;
      }
      if (plan.action === "conflict") continue;
      if (plan.action === "keep" && previousInstall) {
        agyPlugins.push(previousInstall);
        deliver("plugin", plan.plugin.name, "agy");
        continue;
      }
      const keepRecord = () => {
        if (previousInstall && previousInstall.installedName === plan.plugin.installedName && ownedNames.has(previousInstall.installedName)) {
          agyPlugins.push(previousInstall);
        }
      };
      if (!(await agyGuard(plan.plugin.installedName))) {
        // agy is not run through a linked folder. A user copy moved aside for this plugin stays in the backups.
        conflicts.push(agyConflict(plan.plugin.installedName, plan.plugin.name));
        keepRecord();
        continue;
      }
      if (plan.action === "install" && previousInstall) {
        // Our own earlier copy is replaced only when its tree is the recorded install; an edited one goes to the backups.
        const dest = join(agyPluginsDir(paths), plan.plugin.installedName);
        if ((await pathExists(dest)) && !(await treeIsRecorded(dest, previousInstall, platform))) {
          const saved = await moveAside("agy", dest, agyPluginsDir(paths));
          if (!saved) {
            conflicts.push(agyConflict(plan.plugin.installedName, plan.plugin.name));
            keepRecord();
            continue;
          }
          plan.action = "override";
          plan.backup = saved;
        }
      }
      if (plan.action === "override") {
        // The moved folder may still be registered in agy under this name; a failure here means it was not.
        await runAgy(["plugin", "uninstall", plan.plugin.installedName], binary).catch(() => undefined);
      }
      try {
        await runAgy(["plugin", "install", plan.plugin.real], binary);
        agyPlugins.push({
          pluginName: plan.plugin.name,
          installedName: plan.plugin.installedName,
          contentHash: plan.plugin.contentHash,
          treeHash: plan.plugin.modeHash,
        });
        deliver("plugin", plan.plugin.name, "agy");
        if (plan.action === "override") replaced.push({ kind: "plugin", name: plan.plugin.name, targetId: "agy" });
      } catch {
        pushLimitation(limitations, { code: "agy_plugin_command_failed", targetId: "agy", name: plan.plugin.name });
        keepRecord();
        // The user's copy goes back, so Antigravity is not left without the plugin. Whatever a failed install
        // left at the destination is not the user's (their copy was moved away) and goes first.
        if (plan.backup) {
          const dest = join(agyPluginsDir(paths), plan.plugin.installedName);
          if ((await pathExists(dest)) && (await agyGuard(plan.plugin.installedName))) {
            await rm(dest, { recursive: true, force: true }).catch(() => undefined);
          }
          if (!(await pathExists(dest)) && (await agyGuard(plan.plugin.installedName))) {
            await rename(plan.backup, dest).catch(() => console.error("antigravity plugin copy could not be put back"));
          }
        }
      }
    }
    if (!agyAvailable || !targetSet.has("agy")) {
      for (const old of previous.agyPlugins) {
        if (agyPlugins.some((item) => item.pluginName === old.pluginName)) continue;
        agyPlugins.push(old);
        if (!agyAvailable && !catalog.unreadablePlugins.has(old.pluginName)) {
          pushLimitation(limitations, { code: "agy_cli_missing", targetId: "agy", name: old.pluginName });
        }
      }
    }
    for (const old of previous.agyPlugins) {
      if (!catalog.unreadablePlugins.has(old.pluginName)) continue;
      if (agyPlugins.some((item) => item.pluginName === old.pluginName)) continue;
      agyPlugins.push(old);
    }

    // Re-read so a team-catalog write that landed during this pass is not dropped.
    const latest = (await deps.store.readManaged()) ?? previous;
    await deps.store.writeManaged({
      version: 1,
      symlinks: linked,
      agyPlugins,
      cursorPlugins,
      catalogItems: latest.catalogItems,
    });
    conflicts.sort((left, right) => left.target.localeCompare(right.target) || left.name.localeCompare(right.name));
    limitations.sort((left, right) => left.code.localeCompare(right.code) || left.name.localeCompare(right.name));
    return { targets, conflicts, limitations, delivered: [...delivered.values()], replaced };
  }

  return {
    /** Unqueued body. Callers that already hold `enqueue` use this; `reconcile` takes the queue. */
    reconcileOnce,
    reconcile: () => enqueue(() => reconcileOnce()),
  };
}

export type ManagedHome = ReturnType<typeof createManagedHome>;
