import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { delimiter, join, win32 } from "node:path";
import type { HarnessId } from "../shared/harness";

/**
 * Where each client keeps its files. `codexHome` and `ompDir` are set only when the daemon environment
 * sets them: the installer must see the same variables, and Codex derives hook trust keys differently
 * when CODEX_HOME is set.
 */
export interface Paths {
  home: string;
  codexHome?: string;
  ompDir?: string;
  shell: string;
}

export function resolvePaths(env: NodeJS.ProcessEnv = process.env, home = homedir()): Paths {
  let shell = env.SHELL;
  if (!shell) {
    try {
      shell = userInfo().shell ?? undefined;
    } catch {
      shell = undefined;
    }
  }
  return {
    home,
    ...(env.CODEX_HOME ? { codexHome: env.CODEX_HOME } : {}),
    ...(env.PI_CODING_AGENT_DIR ? { ompDir: env.PI_CODING_AGENT_DIR } : {}),
    shell: shell || (process.platform === "darwin" ? "/bin/zsh" : "/bin/bash"),
  };
}

export const claudeDir = (p: Paths) => join(p.home, ".claude");
export const claudeSettingsFile = (p: Paths) => join(claudeDir(p), "settings.json");
export const codexDir = (p: Paths) => p.codexHome ?? join(p.home, ".codex");
export const codexConfigFile = (p: Paths) => join(codexDir(p), "config.toml");
export const ompAgentDir = (p: Paths) => p.ompDir ?? join(p.home, ".omp", "agent");
export const agyDataDir = (p: Paths) => join(p.home, ".gemini", "antigravity-cli");
/** The file `agy mcp add` writes; agy reads it for every launch. */
export const agyMcpFile = (p: Paths) => join(p.home, ".gemini", "config", "mcp_config.json");
export const agyUrlFile = (p: Paths) => join(p.home, ".agent-memory", "antigravity.url");
export const agentMemoryDir = (p: Paths) => join(p.home, ".agent-memory");
export const agentMemorySkillsDir = (p: Paths) => join(agentMemoryDir(p), "skills");
export const agentMemoryPluginsDir = (p: Paths) => join(agentMemoryDir(p), "plugins");
/** The team versions that the app keeps for the tools while a member edits a plugin. No catalog is read from here. */
export const agentMemoryHeldPluginsDir = (p: Paths) => join(agentMemoryDir(p), "team-versions", "plugins");
/** The name the Agent-Memory marketplace has in Claude Code and in Codex. It is reserved for Agent-Memory. */
export const MARKETPLACE_NAME = "agent-memory-team";
/** The local marketplace Agent-Memory keeps for Claude Code or Codex. */
export const providerMarketplaceDir = (p: Paths, tool: "claude" | "codex") => join(agentMemoryDir(p), "marketplaces", tool);
export const cursorDir = (p: Paths) => join(p.home, ".cursor");
export const cursorSkillsDir = (p: Paths) => join(cursorDir(p), "skills");
export const cursorLocalPluginsDir = (p: Paths) => join(cursorDir(p), "plugins", "local");
export const agyPluginsDir = (p: Paths) => join(p.home, ".gemini", "config", "plugins");
export const agyConfigSkillsDir = (p: Paths) => join(p.home, ".gemini", "config", "skills");

/**
 * Tools that can receive the local catalog. Cursor stays out of `HarnessId`
 * because hook setup still covers Claude Code, Codex, omp, and Antigravity.
 * Local inventory uses `InventoryHarnessId`, which includes cursor.
 */
export type ManagedTargetId = "claude" | "codex" | "agy" | "cursor";

const MANAGED_TARGET_IDS: readonly ManagedTargetId[] = ["claude", "codex", "agy", "cursor"];

const CLI_NAME: Record<HarnessId, string> = {
  claude: "claude",
  codex: "codex",
  omp: "omp",
  agy: "agy",
};

const POSIX_SYSTEM_DIRS = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
const HOME_BIN_PARTS = [
  [".local", "bin"],
  [".bun", "bin"],
  [".npm-global", "bin"],
  [".claude", "local"],
] as const;

export interface PathSearchOptions {
  /** Replaces the built-in system directories. An empty list keeps the search on PATH and the home bins. */
  systemDirs?: readonly string[];
  platform?: NodeJS.Platform;
}

/**
 * A daemon started from an app often has a short PATH, so the usual install directories are added.
 * Windows does not receive the POSIX directories. `systemDirs: []` leaves those out on every platform.
 */
export function searchDirs(env: NodeJS.ProcessEnv, p: Paths, options: PathSearchOptions = {}): string[] {
  const platform = options.platform ?? process.platform;
  const separator = platform === "win32" ? ";" : delimiter;
  const pathJoin = platform === "win32" ? win32.join : join;
  const fromEnv = (env.PATH ?? "").split(separator).filter(Boolean);
  const homeBins = HOME_BIN_PARTS.map((parts) => pathJoin(p.home, ...parts));
  const system = options.systemDirs ?? (platform === "win32" ? [] : POSIX_SYSTEM_DIRS);
  return [...new Set([...fromEnv, ...homeBins, ...system])];
}

/** Names `base` may have on this platform. Windows follows PATHEXT (`.exe`, `.cmd`, `.bat`, …). */
export function commandNames(base: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  if (platform !== "win32") return [base];
  const extensions = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => (entry.startsWith(".") ? entry : `.${entry}`));
  if (extensions.some((ext) => base.toLowerCase().endsWith(ext.toLowerCase()))) return [base];
  return extensions.map((ext) => `${base}${ext}`);
}

/** Windows joins `C:\dir\agy.CMD`. A POSIX path keeps the host separator so a simulated win32 search can see it. */
function joinCandidate(platform: NodeJS.Platform, dir: string, name: string): string {
  const windowsDir = process.platform === "win32" || /^[A-Za-z]:[\\/]/.test(dir) || dir.includes("\\");
  return platform === "win32" && windowsDir ? win32.join(dir, name) : join(dir, name);
}

async function isExecutableFile(file: string): Promise<boolean> {
  try {
    if (!(await stat(file)).isFile()) return false;
    await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(dir: string): Promise<boolean> {
  try {
    return (await stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * A client counts as installed when its CLI is an executable in a search directory, or its own config
 * directory exists (the desktop app, or a CLI outside the search path, still leaves the directory).
 */
export async function detectHarnesses(
  p: Paths,
  env: NodeJS.ProcessEnv = process.env,
  options: PathSearchOptions = {},
): Promise<HarnessId[]> {
  const platform = options.platform ?? process.platform;
  const dirs = searchDirs(env, p, options);
  const configDir: Record<HarnessId, string> = {
    claude: claudeDir(p),
    codex: codexDir(p),
    omp: ompAgentDir(p),
    agy: agyDataDir(p),
  };
  const found: HarnessId[] = [];
  for (const id of Object.keys(CLI_NAME) as HarnessId[]) {
    let installed = await isDirectory(configDir[id]);
    if (!installed && (await findNamedExecutable(dirs, CLI_NAME[id], env, platform))) installed = true;
    if (installed) found.push(id);
  }
  return found;
}

async function findNamedExecutable(
  dirs: readonly string[],
  base: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<string | null> {
  for (const dir of dirs) {
    for (const name of commandNames(base, env, platform)) {
      const candidate = joinCandidate(platform, dir, name);
      if (await isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

async function installedTarget(
  configDir: string,
  bins: readonly string[],
  dirs: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<boolean> {
  if (await isDirectory(configDir)) return true;
  for (const name of bins) {
    if (await findNamedExecutable(dirs, name, env, platform)) return true;
  }
  return false;
}

/**
 * Claude, Codex, Antigravity, and Cursor. Antigravity still ignores a bare
 * `~/.gemini/config` directory; only its own data directory or the `agy` binary counts.
 * Tests pass their own `detect` so a binary installed on the machine is not required.
 */
export async function detectManagedTargets(
  p: Paths,
  env: NodeJS.ProcessEnv = process.env,
  options: PathSearchOptions = {},
): Promise<ManagedTargetId[]> {
  const platform = options.platform ?? process.platform;
  const dirs = searchDirs(env, p, options);
  const present: Record<ManagedTargetId, boolean> = {
    claude: await installedTarget(claudeDir(p), ["claude"], dirs, env, platform),
    codex: await installedTarget(codexDir(p), ["codex"], dirs, env, platform),
    agy: await installedTarget(agyDataDir(p), ["agy"], dirs, env, platform),
    cursor: await installedTarget(cursorDir(p), ["cursor", "cursor-agent"], dirs, env, platform),
  };
  return MANAGED_TARGET_IDS.filter((id) => present[id]);
}

/** An environment value by name, ignoring case: Windows spells `ProgramFiles(x86)` and `PROGRAMFILES(X86)` alike. */
export function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === wanted && typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

/** The folders Git for Windows installs into: Program Files, Program Files (x86), and the per-user `%LOCALAPPDATA%\Programs\Git`. */
export function gitForWindowsRoots(env: NodeJS.ProcessEnv): string[] {
  const roots = [
    envValue(env, "ProgramW6432"),
    envValue(env, "ProgramFiles") ?? "C:\\Program Files",
    "C:\\Program Files",
    envValue(env, "ProgramFiles(x86)") ?? "C:\\Program Files (x86)",
    "C:\\Program Files (x86)",
  ]
    .filter((root): root is string => Boolean(root))
    .map((root) => win32.normalize(win32.join(root, "Git")));
  const localAppData = envValue(env, "LOCALAPPDATA");
  if (localAppData) roots.push(win32.normalize(win32.join(localAppData, "Programs", "Git")));
  return [...new Set(roots)];
}

/**
 * First executable of `name` on the managed search path, or null when only data directories exist.
 * On Windows `git` also comes from the Git for Windows folders (`cmd`, then `bin`), as the installer may leave PATH alone.
 */
export async function findCliBinary(
  name: "agy" | "claude" | "codex" | "git" | "paseo",
  env: NodeJS.ProcessEnv,
  p: Paths,
  options: PathSearchOptions = {},
): Promise<string | null> {
  const platform = options.platform ?? process.platform;
  const dirs = searchDirs(env, p, options);
  if (name === "git" && platform === "win32") {
    dirs.push(...gitForWindowsRoots(env).flatMap((root) => [win32.join(root, "cmd"), win32.join(root, "bin")]));
    // Only git.exe: execFile runs no shell, so a git.cmd or git.bat wrapper would fail every diff and merge.
    return findNamedExecutable([...new Set(dirs)], name, { ...env, PATHEXT: ".EXE" }, platform);
  }
  return findNamedExecutable([...new Set(dirs)], name, env, platform);
}

export const findAgyBinary = (env: NodeJS.ProcessEnv, p: Paths, options: PathSearchOptions = {}) => findCliBinary("agy", env, p, options);
export const findClaudeBinary = (env: NodeJS.ProcessEnv, p: Paths, options: PathSearchOptions = {}) => findCliBinary("claude", env, p, options);
export const findCodexBinary = (env: NodeJS.ProcessEnv, p: Paths, options: PathSearchOptions = {}) => findCliBinary("codex", env, p, options);
