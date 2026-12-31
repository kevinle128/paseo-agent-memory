import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { lstat, mkdir, readdir, readlink, realpath, rename, rm, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { WINDOWS_ENV } from "./hooks-installer";
import {
  agyConfigSkillsDir,
  agentMemoryDir,
  agentMemoryHeldPluginsDir,
  agentMemoryPluginsDir,
  agentMemorySkillsDir,
  claudeDir,
  codexConfigFile,
  codexDir,
  cursorSkillsDir,
  detectManagedTargets,
  findAgyBinary,
  findClaudeBinary,
  findCodexBinary,
  MARKETPLACE_NAME,
  providerMarketplaceDir,
  searchDirs,
  type ManagedTargetId,
  type Paths,
} from "./harness-paths";
import { ownParentInside } from "./own-parent";
import type { CodexRepair, CodexRepairResult } from "../shared/plugins";
import { createClaudeAdapter, createCodexAdapter, repairCodexSource, type ProviderRun, type ProviderTool } from "./provider-marketplace";
import { createHooksList, type HooksList } from "./codex-hooks";
import { isStrictlyInside, loadLocalCatalog, loadPlugin, type LocalPlugin, type LocalSkill } from "./local-tree";
import { folderIsExact, heldIsReady, sameFolder } from "./team-catalog";
import type { ManagedFile, Store } from "./store";
import { createAgyAdapter, createCursorAdapter } from "./tool-adapters";
import type { HubCommandFailure } from "../shared/skill-hub";
import { syncTool, type ToolAdapter, type ToolFailure, type ToolPassResult, type ToolPlugin } from "./tool-flow";
import { createWorkQueue, type WorkQueue } from "./work-queue";

const AGY_TIMEOUT_MS = 60_000;
/** A plugin list is small. Output past this is not one. */
const MAX_STDOUT_BYTES = 4_000_000;
/** The cause of a failed command is at the start of its stderr. Later output is dropped. */
const MAX_STDERR_BYTES = 64_000;

export interface AgyRun {
  argv: ["plugin", "install", string] | ["plugin", "uninstall", string];
  signal: AbortSignal;
}

export type AgyRunner = (run: AgyRun) => Promise<void>;

export interface ProviderCliRun {
  argv: string[];
  signal: AbortSignal;
}

/** Runs `claude` or `codex` and returns its stdout. Rejects on a non-zero exit. */
export type ProviderCliRunner = (run: ProviderCliRun) => Promise<string>;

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
    | "claude_cli_missing"
    | "claude_plugin_command_failed"
    | "codex_cli_missing"
    | "codex_plugin_command_failed"
    | "codex_manifest_missing"
    | "cursor_plugin_copy_failed"
    | "plugin_hooks_off";
  targetId: ManagedTargetId;
  name: string;
  cause?: HubCommandFailure;
}

/** What one tool did for one plugin of the catalog: `done` (it is installed and on), `unsupported` (the tool cannot take it), or `problem`. */
export interface ManagedToolOutcome {
  targetId: ManagedTargetId;
  name: string;
  state: "done" | "unsupported" | "problem";
}

export interface ManagedReport {
  targets: ManagedTargetId[];
  /** One row per active tool and catalog plugin. */
  tools: ManagedToolOutcome[];
  /** Destinations left untouched because they were not our symlink or copy. */
  conflicts: ManagedConflict[];
  limitations: ManagedLimitation[];
  delivered: ManagedDelivery[];
  /** Team items whose destination held a copy we did not install: that copy was removed and the team copy took its place. */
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
  /** Replace the `claude` and `codex` processes. When omitted, the binary is found and spawned directly. */
  runClaude?: ProviderCliRunner;
  runCodex?: ProviderCliRunner;
  findClaude?: typeof findClaudeBinary;
  findCodex?: typeof findCodexBinary;
  /** Replaces the hooks list of `codex app-server`. */
  listCodexHooks?: HooksList;
  /** Shared with the other writers of the Codex config.toml. */
  codexConfigQueue?: WorkQueue;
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
  claudePlugins: [],
  codexPlugins: [],
  catalogItems: [],
};

class ManagedCommandError extends Error {
  /** `stderr` is what the command wrote there, for a caller that reads the cause. */
  constructor(readonly code: "timeout" | "aborted" | "exit" | "spawn", stderr?: string) {
    super(code);
    this.name = "ManagedCommandError";
    // Not enumerable: the text can name a path or an address, and printing the error must not print it.
    if (stderr !== undefined) Object.defineProperty(this, "stderr", { value: stderr });
  }
}

function skillDir(paths: Paths, target: ManagedTargetId): string | null {
  if (target === "claude") return join(claudeDir(paths), "skills");
  if (target === "codex") return join(codexDir(paths), "skills");
  if (target === "agy") return agyConfigSkillsDir(paths);
  if (target === "cursor") return cursorSkillsDir(paths);
  return null;
}

/** What the card says when a tool could not take a plugin. Cursor has no command, so only its copy can fail. */
const TOOL_LIMITATION: Record<ManagedTargetId, Record<ToolFailure, ManagedLimitation["code"]>> = {
  claude: { cli_missing: "claude_cli_missing", command_failed: "claude_plugin_command_failed" },
  codex: { cli_missing: "codex_cli_missing", command_failed: "codex_plugin_command_failed" },
  agy: { cli_missing: "agy_cli_missing", command_failed: "agy_plugin_command_failed" },
  cursor: { cli_missing: "cursor_plugin_copy_failed", command_failed: "cursor_plugin_copy_failed" },
};

const TOOL_RECORDS = { claude: "claudePlugins", codex: "codexPlugins", agy: "agyPlugins", cursor: "cursorPlugins" } as const;
const TOOLS: readonly ManagedTargetId[] = ["claude", "codex", "agy", "cursor"];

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

/** An npm shim names the script it runs as `"%dp0%\path\to\script.js"`, next to the node it runs it with. */
const SHIM_SCRIPT = /"%(?:~dp0|dp0%)\\([^"%\r\n]+\.(?:c|m)?js)"/i;
/** A shim of a native program runs it on a line of its own, `"%dp0%\path\to\program.exe" %*`: a `REM` or `echo` of it runs nothing. */
const SHIM_PROGRAM = /(?:^|\n)[ \t]*"%(?:~dp0|dp0%)\\([^"%\r\n]+\.exe)"[ \t]+%\*[ \t]*\r?(?=\n|$)/i;

/** What a `.cmd` shim runs (node with its script, or a native program), or null when its shape is unknown or a file is not there. */
function shimTarget(shim: string, nodeDirs: readonly string[]): { file: string; args: string[] } | null {
  let text: string;
  try {
    if (statSync(shim).size > 64_000) return null;
    text = readFileSync(shim, "utf8");
  } catch {
    return null;
  }
  const dir = dirname(shim);
  const inShimDir = (relative: string) => join(dir, ...relative.split(/[\\/]/));
  const found = SHIM_SCRIPT.exec(text)?.[1];
  if (!found) {
    const program = SHIM_PROGRAM.exec(text)?.[1];
    return program && existsSync(inShimDir(program)) ? { file: inShimDir(program), args: [] } : null;
  }
  const script = inShimDir(found);
  if (!existsSync(script)) return null;
  const node = [dir, ...nodeDirs].map((folder) => join(folder, "node.exe")).find((candidate) => existsSync(candidate));
  return node ? { file: node, args: [script] } : null;
}

/**
 * A program is spawned directly with its arguments as an array, never through a shell: a shell string would
 * interpret `&`, `|` and `%`. A `.cmd` or `.bat` file cannot be spawned that way (Node refuses it), so a npm shim is
 * replaced by what it runs: the node script it wraps, or the native program. A shim of another shape yields null: the
 * command does not run.
 */
export function agySpawnPlan(
  binary: string,
  argv: readonly string[],
  platform: NodeJS.Platform,
  nodeDirs: readonly string[] = [],
): { file: string; args: string[]; shell: false } | null {
  if ([binary, ...argv].some((part) => /[\0\r\n]/.test(part))) return null;
  if (platform === "win32" && /\.(cmd|bat)$/i.test(binary)) {
    const wrapped = shimTarget(binary, nodeDirs);
    return wrapped ? { file: wrapped.file, args: [...wrapped.args, ...argv], shell: false } : null;
  }
  return { file: binary, args: [...argv], shell: false };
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

/** Runs a tool CLI with the minimal environment. Resolves with stdout, which is kept only when `capture` is set. A failed exit carries stderr only when `keepStderr` is set. */
function spawnCli(
  binary: string,
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  paths: Paths,
  signal: AbortSignal,
  timeoutMs: number,
  platform: NodeJS.Platform,
  systemDirs?: readonly string[],
  extraEnv: NodeJS.ProcessEnv = {},
  capture = false,
  keepStderr = false,
): Promise<string> {
  if (signal.aborted) return Promise.reject(new ManagedCommandError("aborted"));
  const plan = agySpawnPlan(binary, argv, platform, searchDirs(env, paths, { platform, ...(systemDirs !== undefined ? { systemDirs } : {}) }));
  if (!plan) return Promise.reject(new ManagedCommandError("spawn"));
  return new Promise((resolve, reject) => {
    const child = spawn(plan.file, plan.args, {
      env: { ...agyProcessEnv(env, paths, platform, systemDirs), ...extraEnv },
      shell: false,
      stdio: ["ignore", capture ? "pipe" : "ignore", keepStderr ? "pipe" : "ignore"],
      windowsHide: true,
      detached: platform !== "win32",
    });
    let settled = false;
    let failure: ManagedCommandError | null = null;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const chunks: Buffer[] = [];
    let size = 0;
    const errors: Buffer[] = [];
    let errorSize = 0;
    const finish = (error?: ManagedCommandError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve(Buffer.concat(chunks).toString("utf8"));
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
    child.stdout?.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_STDOUT_BYTES) {
        failure ??= new ManagedCommandError("exit");
        signalChild(child, "SIGTERM", platform);
      } else chunks.push(chunk);
    });
    // Read to the end, so that a command that writes much is not blocked.
    child.stderr?.on("data", (chunk: Buffer) => {
      if (errorSize < MAX_STDERR_BYTES) errors.push(chunk);
      errorSize += chunk.length;
    });
    child.on("error", () => finish(failure ?? new ManagedCommandError("spawn")));
    child.on("close", (code) => {
      if (failure) finish(failure);
      else finish(code === 0 ? undefined : new ManagedCommandError("exit", keepStderr ? Buffer.concat(errors).toString("utf8") : undefined));
    });
  });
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
 * Link `target` to `source`. Without `override`, anything else at `target` is a conflict. With it, a
 * stale link into the catalog is ours and is replaced, and anything else there is removed first. Nothing is
 * removed through a linked tool folder.
 */
async function ensureSymlink(
  target: string,
  source: string,
  override?: { catalogReal: string; paths: Paths },
): Promise<"linked" | "replaced" | "conflict"> {
  try {
    await mkdir(dirname(target), { recursive: true });
  } catch {
    return "conflict";
  }
  let aside: string | null = null;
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
    if (!(await ownParentInside(target, undefined, false, override.paths))) return "conflict";
    if (await isCatalogLink(target, override.catalogReal)) {
      try {
        await unlink(target);
      } catch {
        return "conflict";
      }
    } else {
      // Moved beside it first, and deleted only once the link stands. A link moves as a link: its target is not touched.
      aside = join(dirname(target), `.${randomBytes(6).toString("hex")}.old`);
      try {
        await rename(target, aside);
      } catch {
        return "conflict";
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "conflict";
  }
  try {
    await symlink(source, target);
  } catch {
    // The entry that was moved aside goes back, so the tool is not left without it.
    if (aside && !(await lstat(target).then(() => true, () => false))) await rename(aside, target).catch(() => undefined);
    return "conflict";
  }
  if (!aside) return "linked";
  await rm(aside, { recursive: true, force: true }).catch(() => undefined);
  return "replaced";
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
 * Publishes `~/.agent-memory/skills` and `~/.agent-memory/plugins` to the tools installed on this machine. One
 * reconcile runs at a time. Plugins reach every tool through the same steps (`syncTool`); a tool only supplies
 * how to list, install and remove (`ToolAdapter`).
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
  const codexConfig = deps.codexConfigQueue ?? createWorkQueue();

  /** The runner for `claude` or `codex`, or null when its binary is not on the search path. */
  async function providerRunner(tool: ProviderTool): Promise<ProviderRun | null> {
    const injected = tool === "claude" ? deps.runClaude : deps.runCodex;
    if (injected) {
      return async (argv) => {
        if (signal.aborted) throw new ManagedCommandError("aborted");
        return injected({ argv, signal });
      };
    }
    const find = tool === "claude" ? (deps.findClaude ?? findClaudeBinary) : (deps.findCodex ?? findCodexBinary);
    const binary = await find(env, deps.paths, searchOptions);
    if (!binary) return null;
    // Codex reads its home from this variable, so the child must see the folder this plugin writes to.
    const extra = tool === "codex" ? { CODEX_HOME: codexDir(deps.paths) } : {};
    return (argv) => spawnCli(binary, argv, env, deps.paths, signal, timeoutMs, platform, deps.systemDirs, extra, true, tool === "codex");
  }

  /** Asks Codex for the hooks it loads, from the home folder that this plugin writes to. */
  async function listCodexHooks(): ReturnType<HooksList> {
    if (deps.listCodexHooks) return deps.listCodexHooks();
    if (signal.aborted) return "no_answer";
    return createHooksList({
      codexBinary: () => (deps.findCodex ?? findCodexBinary)(env, deps.paths, searchOptions),
      env: { ...agyProcessEnv(env, deps.paths, platform, deps.systemDirs), CODEX_HOME: codexDir(deps.paths) },
      cwd: deps.paths.home,
      platform,
    })();
  }

  /** True when the folder in which the tool's own commands write plugin state is not reached through a link. */
  function stateGuard(tool: ProviderTool): Promise<boolean> {
    return ownParentInside(join(tool === "claude" ? claudeDir(deps.paths) : codexDir(deps.paths), "plugins", "probe"), undefined, true, deps.paths);
  }

  /** The repair of a broken Codex source that the member confirmed. It takes the queue: a sync writes there too. */
  function repairSource(action: CodexRepair, name: string): Promise<CodexRepairResult> {
    return enqueue(async () => {
      const run = await providerRunner("codex");
      if (!run || !(await stateGuard("codex"))) return { ok: false, code: "failed" };
      const { paths } = deps;
      return repairCodexSource(run, { codexHome: codexDir(paths), home: paths.home, root: providerMarketplaceDir(paths, "codex") }, action, name);
    });
  }

  async function adapterFor(tool: ManagedTargetId): Promise<ToolAdapter> {
    const paths = deps.paths;
    if (tool === "cursor") return createCursorAdapter({ paths, platform });
    if (tool === "agy") {
      const binary = deps.runAgy ? null : await findAgy(env, paths, searchOptions);
      return createAgyAdapter({
        paths,
        platform,
        available: deps.runAgy !== undefined || binary !== null,
        run: async (argv) => {
          if (signal.aborted) throw new ManagedCommandError("aborted");
          if (deps.runAgy) return deps.runAgy({ argv, signal });
          if (!binary) throw new ManagedCommandError("spawn");
          await spawnCli(binary, argv, env, paths, signal, timeoutMs, platform, deps.systemDirs);
        },
      });
    }
    const root = providerMarketplaceDir(paths, tool);
    const marketplace = {
      stateGuard: () => stateGuard(tool),
      run: await providerRunner(tool),
      root,
      guard: (target: string) => ownParentInside(target, root, true, paths),
      platform,
    };
    return tool === "claude"
      ? createClaudeAdapter({
          ...marketplace,
          stateFiles: ["settings.json", join("plugins", "installed_plugins.json"), join("plugins", "known_marketplaces.json")].map((name) => join(claudeDir(paths), name)),
        })
      : createCodexAdapter({
          ...marketplace,
          codexHome: codexDir(paths),
          home: paths.home,
          stateFiles: [codexConfigFile(paths)],
          codexHooks: {
            list: listCodexHooks,
            queue: codexConfig,
            guard: (target) => ownParentInside(target, join(codexDir(paths), "plugins", "cache", MARKETPLACE_NAME), false, paths),
          },
        });
  }

  async function reconcileOnce(options: { force?: boolean } = {}): Promise<ManagedReport> {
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

    const tools: ManagedToolOutcome[] = [];
    const delivered = new Map<string, ManagedDelivery>();
    const deliver = (kind: ManagedDelivery["kind"], name: string, targetId: ManagedTargetId) =>
      delivered.set(`${kind}\0${name}\0${targetId}`, { kind, name, targetId });
    const replaced: ManagedDelivery[] = [];
    // Only an item the team catalog installed, whose folder is still that install, may take a destination from a copy
    // that Agent-Memory did not install. An entry the user put in ~/.agent-memory by hand, or a team folder edited
    // since, leaves the tool alone.
    const teamItems = new Set<string>();
    for (const item of previous.catalogItems) if (await folderIsExact(paths, item, platform)) teamItems.add(`${item.kind}\0${item.name}`);

    // A recorded plugin whose folder is not that version: no tool gets the folder. The team version that the sync holds
    // takes its place, and without one what the tools hold stays.
    const unreadable = new Set(catalog.unreadablePlugins);
    let ownPlugins = catalog.plugins;
    const heldPlugins: LocalPlugin[] = [];
    for (const record of previous.catalogItems) {
      if (record.kind !== "plugin" || teamItems.has(`plugin\0${record.name}`)) continue;
      const folder = join(agentMemoryPluginsDir(paths), record.name);
      const isRecord = async (name: string) => name === record.name || (await sameFolder(join(agentMemoryPluginsDir(paths), name), folder));
      const others: LocalPlugin[] = [];
      for (const plugin of ownPlugins) if (!(await isRecord(plugin.name))) others.push(plugin);
      ownPlugins = others;
      for (const name of unreadable) if (await isRecord(name)) unreadable.delete(name);
      const root = agentMemoryHeldPluginsDir(paths);
      const copy = (await heldIsReady(paths, record, platform)) ? await loadPlugin(await realpath(root), record.name, join(root, record.name), platform) : null;
      if (copy && copy !== "unreadable") {
        heldPlugins.push(copy);
        teamItems.add(`plugin\0${record.name}`);
      } else {
        unreadable.add(record.name);
      }
    }
    const fromTeam = (kind: ManagedDelivery["kind"], item: string) => teamItems.has(`${kind}\0${item}`);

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

    // Every tool goes through the same steps. A failure stays with its tool.
    // In the order of the catalog, which the marketplace files follow.
    const plugins: ToolPlugin[] = [...ownPlugins, ...heldPlugins]
      .sort((left, right) => left.name.localeCompare(right.name))
      .map((plugin) => ({ ...plugin, team: fromTeam("plugin", plugin.name) }));
    const adapters = new Map<ManagedTargetId, ToolAdapter>();
    const passes = new Map<ManagedTargetId, ToolPassResult>();
    const fingerprints: NonNullable<ManagedFile["providerFingerprints"]> = {};
    for (const tool of TOOLS) {
      const adapter = await adapterFor(tool);
      adapters.set(tool, adapter);
      const known = tool === "claude" || tool === "codex" ? previous.providerFingerprints?.[tool] : undefined;
      const pass = await syncTool({
        adapter,
        active: targetSet.has(tool),
        plugins,
        records: previous[TOOL_RECORDS[tool]],
        unreadable,
        sameName: (left, right) => sameFolder(join(agentMemoryPluginsDir(paths), left), join(agentMemoryPluginsDir(paths), right)),
        ...(known ? { fingerprint: known } : {}),
        force: options.force === true,
      });
      passes.set(tool, pass);
      // A tool that is not on this machine keeps what it measured last.
      const measured = pass.fingerprint ?? (targetSet.has(tool) ? undefined : known);
      if ((tool === "claude" || tool === "codex") && measured) fingerprints[tool] = measured;
      if (!targetSet.has(tool)) continue;
      for (const plugin of plugins) {
        const done = pass.installed.has(plugin.name) && !pass.failed.has(plugin.name) && !pass.conflicts.has(plugin.name);
        tools.push({ targetId: tool, name: plugin.name, state: pass.unsupported.has(plugin.name) ? "unsupported" : done ? "done" : "problem" });
      }
      for (const name of pass.installed) deliver("plugin", name, tool);
      for (const name of pass.replaced) replaced.push({ kind: "plugin", name, targetId: tool });
      for (const [name, slot] of pass.conflicts) conflicts.push({ target: adapter.where(slot), targetId: tool, name, kind: "plugin", item: name });
      for (const [name, reason] of pass.failed) {
        const cause = pass.causes.get(name);
        pushLimitation(limitations, { code: TOOL_LIMITATION[tool][reason], targetId: tool, name, ...(cause ? { cause } : {}) });
      }
      for (const [name, code] of pass.unsupported) if (code) pushLimitation(limitations, { code, targetId: tool, name });
      // A plugin whose command failed here is reported by that: one message for one cause. One with a conflict never
      // reaches the hook step.
      for (const name of pass.hooksOff) if (!pass.failed.has(name)) pushLimitation(limitations, { code: "plugin_hooks_off", targetId: tool, name });
    }

    for (const targetId of targets) {
      for (const skill of catalog.skills) addSkillLink(targetId, skill, "skill", skill.name);
    }
    // A tool that cannot take a plugin in full (its command is missing, or the plugin does not fit it) gets the skills
    // linked instead. A failed command does not: the plugin may still be there, and a link would load it twice.
    for (const plugin of plugins) {
      for (const targetId of targets) {
        const adapter = adapters.get(targetId)!;
        const pass = passes.get(targetId)!;
        if (!adapter.fallbackLinks || pass.installed.has(plugin.name)) continue;
        if (!pass.unsupported.has(plugin.name) && pass.failed.get(plugin.name) !== "cli_missing") continue;
        const root = skillDir(paths, targetId);
        if (!root) continue;
        for (const item of adapter.fallbackLinks(plugin)) {
          rememberLink(
            desired,
            taken,
            { target: join(root, item.name), source: item.source, targetId, name: item.name, kind: "plugin", item: plugin.name },
            conflicts,
          );
        }
      }
    }

    const linked: ManagedFile["symlinks"] = [];
    for (const link of desired) {
      const override = fromTeam(link.kind, link.item) ? { catalogReal: memoryReal, paths } : undefined;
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
      for (const name of unreadable) {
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

    // Re-read so a team-catalog write that landed during this pass is not dropped. Fields this pass does not own
    // (the catalog items and the opt-in list, present or absent) pass through as they are.
    const latest = (await deps.store.readManaged()) ?? previous;
    const { providerFingerprints: _stale, ...rest } = latest;
    await deps.store.writeManaged({
      ...rest,
      version: 1,
      symlinks: linked,
      claudePlugins: passes.get("claude")!.records,
      codexPlugins: passes.get("codex")!.records,
      agyPlugins: passes.get("agy")!.records,
      cursorPlugins: passes.get("cursor")!.records,
      ...(fingerprints.claude || fingerprints.codex ? { providerFingerprints: fingerprints } : {}),
    });
    conflicts.sort((left, right) => left.target.localeCompare(right.target) || left.name.localeCompare(right.name));
    limitations.sort((left, right) => left.code.localeCompare(right.code) || left.name.localeCompare(right.name));
    return { targets, tools, conflicts, limitations, delivered: [...delivered.values()], replaced };
  }

  return {
    /** Unqueued body. Callers that already hold `enqueue` use this; `reconcile` takes the queue. */
    reconcileOnce,
    reconcile: (options?: { force?: boolean }) => enqueue(() => reconcileOnce(options)),
    /** The `codex` command as a pass runs it, for reads outside a pass. Null when it was not found. */
    codexRunner: () => providerRunner("codex"),
    repairCodexSource: repairSource,
  };
}

export type ManagedHome = ReturnType<typeof createManagedHome>;
