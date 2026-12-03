import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cp, lstat, mkdir, readlink, realpath, rename, rm, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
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
import { isStrictlyInside, loadLocalCatalog, type LocalSkill } from "./local-tree";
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

async function ensureSymlink(target: string, source: string): Promise<"linked" | "conflict"> {
  try {
    await mkdir(dirname(target), { recursive: true });
  } catch {
    return "conflict";
  }
  try {
    const info = await lstat(target);
    if (!info.isSymbolicLink()) return "conflict";
    try {
      if ((await realpath(target)) === source) return "linked";
    } catch {
      return "conflict";
    }
    return "conflict";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "conflict";
  }
  try {
    await symlink(source, target);
    return "linked";
  } catch {
    return "conflict";
  }
}

function pointsInside(candidate: string, rootReal: string): boolean {
  const resolved = resolve(candidate);
  return resolved === rootReal || isStrictlyInside(rootReal, resolved);
}

/** Drop a catalog symlink. A link that does not point into the catalog is the user's and stays. */
async function removeSymlinkInside(target: string, rootReal: string): Promise<void> {
  let info;
  try {
    info = await lstat(target);
  } catch {
    return;
  }
  if (!info.isSymbolicLink()) return;
  try {
    const current = await realpath(target);
    if (!pointsInside(current, rootReal)) return;
  } catch {
    let raw: string;
    try {
      raw = await readlink(target);
    } catch {
      return;
    }
    const resolved = isAbsolute(raw) ? raw : resolve(dirname(target), raw);
    if (!pointsInside(resolved, rootReal)) return;
  }
  await unlink(target);
}

async function replaceDirectory(sourceReal: string, targetDir: string): Promise<void> {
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
  if (moved) await rm(backup, { recursive: true, force: true });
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
    const catalog = await loadLocalCatalog(agentMemorySkillsDir(paths), agentMemoryPluginsDir(paths));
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
      const outcome = await ensureSymlink(link.target, link.source);
      if (outcome === "conflict") {
        conflicts.push({ target: link.target, targetId: link.targetId, name: link.name, kind: link.kind, item: link.item });
        continue;
      }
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
      if (retainSource(old.source)) {
        linked.push(old);
        continue;
      }
      await removeSymlinkInside(old.target, memoryReal);
    }

    const cursorPlugins: ManagedFile["cursorPlugins"] = [];
    const cursorRoot = cursorLocalPluginsDir(paths);
    for (const plugin of catalog.plugins) {
      const previousCopy = previous.cursorPlugins.find((item) => item.pluginName === plugin.name);
      if (!targetSet.has("cursor")) {
        if (previousCopy) cursorPlugins.push(previousCopy);
        continue;
      }
      const targetDir = join(cursorRoot, plugin.name);
      const owned = previous.cursorPlugins.find((item) => item.pluginName === plugin.name && item.targetDir === targetDir);
      const exists = await pathExists(targetDir);
      if (exists && !owned) {
        conflicts.push({ target: targetDir, targetId: "cursor", name: plugin.name, kind: "plugin", item: plugin.name });
        continue;
      }
      if (owned && exists && owned.contentHash === plugin.contentHash) {
        cursorPlugins.push(owned);
        deliver("plugin", plugin.name, "cursor");
        continue;
      }
      try {
        await replaceDirectory(plugin.real, targetDir);
        cursorPlugins.push({ pluginName: plugin.name, targetDir, contentHash: plugin.contentHash });
        deliver("plugin", plugin.name, "cursor");
      } catch {
        pushLimitation(limitations, { code: "cursor_plugin_copy_failed", targetId: "cursor", name: plugin.name });
        if (owned && exists) cursorPlugins.push(owned);
      }
    }
    for (const old of previous.cursorPlugins) {
      if (cursorPlugins.some((item) => item.pluginName === old.pluginName && item.targetDir === old.targetDir)) continue;
      if (catalog.unreadablePlugins.has(old.pluginName)) {
        cursorPlugins.push(old);
        continue;
      }
      if (old.targetDir !== join(cursorRoot, old.pluginName)) continue;
      if (await directoryInside(cursorRoot, old.targetDir)) {
        await rm(old.targetDir, { recursive: true, force: true });
      }
    }

    type AgyAction = "keep" | "install" | "conflict" | "missing-cli" | "inactive";
    const agyPlans: { plugin: (typeof catalog.plugins)[number]; action: AgyAction }[] = [];
    const claimedNames = new Set<string>();
    for (const plugin of catalog.plugins) {
      const previousInstall = previous.agyPlugins.find((item) => item.pluginName === plugin.name);
      if (!targetSet.has("agy")) {
        agyPlans.push({ plugin, action: "inactive" });
        if (previousInstall) claimedNames.add(previousInstall.installedName);
        continue;
      }
      if (!agyAvailable) {
        agyPlans.push({ plugin, action: "missing-cli" });
        pushLimitation(limitations, { code: "agy_cli_missing", targetId: "agy", name: plugin.name });
        if (previousInstall) {
          claimedNames.add(previousInstall.installedName);
          // The earlier install stays in Antigravity; only its update is blocked.
          deliver("plugin", plugin.name, "agy");
        }
        continue;
      }
      const dest = join(agyPluginsDir(paths), plugin.installedName);
      const ownsName = previousInstall?.installedName === plugin.installedName;
      // A directory we do not already own, or a name an earlier catalog plugin took, stays untouched.
      if (claimedNames.has(plugin.installedName) || ((await pathExists(dest)) && !ownsName)) {
        agyPlans.push({ plugin, action: "conflict" });
        conflicts.push({ target: dest, targetId: "agy", name: plugin.name, kind: "plugin", item: plugin.name });
        continue;
      }
      claimedNames.add(plugin.installedName);
      const unchanged =
        ownsName && previousInstall !== undefined && previousInstall.contentHash === plugin.contentHash && (await pathExists(dest));
      agyPlans.push({ plugin, action: unchanged ? "keep" : "install" });
    }
    const ownedNames = new Set<string>(claimedNames);
    const agyPlugins: ManagedFile["agyPlugins"] = [];
    const retainedNames = new Set<string>();
    const binary = agyBinary === "injected" ? null : agyBinary;
    if (agyAvailable && targetSet.has("agy")) {
      for (const old of previous.agyPlugins) {
        if (catalog.unreadablePlugins.has(old.pluginName)) continue;
        if (ownedNames.has(old.installedName) || retainedNames.has(old.installedName)) continue;
        try {
          await runAgy(["plugin", "uninstall", old.installedName], binary);
        } catch {
          pushLimitation(limitations, { code: "agy_plugin_command_failed", targetId: "agy", name: old.pluginName });
          agyPlugins.push(old);
          retainedNames.add(old.installedName);
        }
      }
    }
    for (const plan of agyPlans) {
      const previousInstall = previous.agyPlugins.find((item) => item.pluginName === plan.plugin.name);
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
      try {
        await runAgy(["plugin", "install", plan.plugin.real], binary);
        agyPlugins.push({
          pluginName: plan.plugin.name,
          installedName: plan.plugin.installedName,
          contentHash: plan.plugin.contentHash,
        });
        deliver("plugin", plan.plugin.name, "agy");
      } catch {
        pushLimitation(limitations, { code: "agy_plugin_command_failed", targetId: "agy", name: plan.plugin.name });
        if (previousInstall && previousInstall.installedName === plan.plugin.installedName && ownedNames.has(previousInstall.installedName)) {
          agyPlugins.push(previousInstall);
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
    return { targets, conflicts, limitations, delivered: [...delivered.values()] };
  }

  return {
    /** Unqueued body. Callers that already hold `enqueue` use this; `reconcile` takes the queue. */
    reconcileOnce,
    reconcile: () => enqueue(() => reconcileOnce()),
  };
}

export type ManagedHome = ReturnType<typeof createManagedHome>;
