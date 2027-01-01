import { createHash } from "node:crypto";
import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import { join, posix, resolve, sep } from "node:path";
import {
  LocalInventoryItem,
  localSkillNameError,
  relativeSkillPathError,
  type InventoryHarnessId,
  type InventorySource,
} from "../shared/inventory";
import {
  agentMemoryHeldPluginsDir,
  agentMemoryPluginsDir,
  agentMemorySkillsDir,
  agyDataDir,
  agyPluginsDir,
  codexDir,
  cursorLocalPluginsDir,
  cursorSkillsDir,
  detectHarnesses,
  detectManagedTargets,
  MARKETPLACE_NAME,
  ompAgentDir,
  type Paths,
} from "./harness-paths";
import { listClaudePlugins } from "./claude-plugins";
import { installDirMatchesPlugin, listContainedSkills, readInstalledName } from "./local-tree";
import { isReplaceLeftover, isSwapLeftover } from "./replace-folder";

/** One skill folder the walker accepted. The payload builder checks it again. */
export interface ScannedSkill {
  harness: InventoryHarnessId;
  source: InventorySource;
  name: string;
  root_kind: string;
  relative_path: string;
  content_hash: string;
}

/** A scanned skill plus the file the walker opened. `fileReal` is not sent to the Panel. */
export interface LocatedSkill {
  skill: ScannedSkill;
  fileReal: string;
  openedFile: string;
}

/**
 * A folder of `<plugin>/skills/<skill>` trees. Production passes none: the plugins Claude Code installed
 * come from its own installed_plugins.json (see scanClaudePlugins), so no plugin cache is guessed.
 */
export interface ThirdPartyRoot {
  dir: string;
  harness: InventoryHarnessId;
  rootKind?: string;
}

export interface ScanArgs {
  paths: Paths;
  env?: NodeJS.ProcessEnv;
  workspaces?: readonly string[];
  thirdPartyRoots?: readonly ThirdPartyRoot[];
  detect?: typeof detectHarnesses;
  /** When set, replaces the built-in system directories used to detect harness CLIs. */
  systemDirs?: readonly string[];
}

interface RootSpec {
  harness: InventoryHarnessId;
  source: "user" | "project";
  rootKind: string;
  dir: string;
  /** Set for project roots so two workspaces can share a skill folder name. */
  pathPrefix?: string;
}

/** The folders where the tools read the user's own skills. */
export function userSkillDirs(paths: Paths): { rootKind: string; dir: string }[] {
  return userRoots(paths);
}

function userRoots(paths: Paths): RootSpec[] {
  return [
    { harness: "claude", source: "user", rootKind: "claude_user", dir: join(paths.home, ".claude", "skills") },
    { harness: "codex", source: "user", rootKind: "codex_agents_user", dir: join(paths.home, ".agents", "skills") },
    { harness: "codex", source: "user", rootKind: "codex_user", dir: join(codexDir(paths), "skills") },
    { harness: "omp", source: "user", rootKind: "omp_user", dir: join(ompAgentDir(paths), "skills") },
    { harness: "agy", source: "user", rootKind: "agy_config_user", dir: join(paths.home, ".gemini", "config", "skills") },
    { harness: "agy", source: "user", rootKind: "agy_cli_user", dir: join(agyDataDir(paths), "skills") },
    { harness: "agy", source: "user", rootKind: "agy_gemini_user", dir: join(paths.home, ".gemini", "skills") },
    { harness: "cursor", source: "user", rootKind: "cursor_user", dir: cursorSkillsDir(paths) },
  ];
}

/**
 * Hash of the canonical workspace. The workspace path, home directory, and
 * username are not copied into the skill's relative path.
 */
function projectPathPrefix(canonicalWorkspace: string): string {
  const digest = createHash("sha256").update(canonicalWorkspace).digest("hex").slice(0, 12);
  return `ws-${digest}`;
}

function projectRoots(workspace: string, canonicalWorkspace: string): RootSpec[] {
  const pathPrefix = projectPathPrefix(canonicalWorkspace);
  return [
    { harness: "claude", source: "project", rootKind: "claude_project", dir: join(workspace, ".claude", "skills"), pathPrefix },
    { harness: "codex", source: "project", rootKind: "codex_project", dir: join(workspace, ".agents", "skills"), pathPrefix },
    { harness: "cursor", source: "project", rootKind: "cursor_project", dir: join(workspace, ".cursor", "skills"), pathPrefix },
  ];
}

/**
 * Where the folder of a skill of a user or project root is, by its names: one path for each open root that fits, none
 * for another kind of root. The scan leaves some linked folders out, so this does not ask the scan.
 */
export async function skillEntryPaths(
  paths: Paths,
  workspaces: readonly string[],
  skill: { harness: string; rootKind: string; relativePath: string },
): Promise<string[]> {
  const roots = userRoots(paths);
  for (const workspace of workspaces) {
    if (workspace) roots.push(...projectRoots(workspace, await canonicalWorkspace(workspace)));
  }
  return roots.flatMap((root) => {
    const prefix = root.pathPrefix ? `${root.pathPrefix}/` : "";
    if (root.harness !== skill.harness || root.rootKind !== skill.rootKind || !skill.relativePath.startsWith(prefix)) return [];
    return [join(root.dir, ...posix.dirname(skill.relativePath.slice(prefix.length)).split("/"))];
  });
}

async function pathIdentities(input: string): Promise<Set<string>> {
  const ids = new Set<string>();
  if (!input) return ids;
  ids.add(input);
  const resolved = resolve(input);
  ids.add(resolved);
  for (const candidate of [input, resolved]) {
    try {
      ids.add(await realpath(candidate));
    } catch {
      // Missing paths still compare by the raw and resolved spellings.
    }
  }
  return ids;
}

function sharesIdentity(left: Set<string>, right: Set<string>): boolean {
  for (const value of left) {
    if (right.has(value)) return true;
  }
  return false;
}

async function canonicalWorkspace(workspace: string): Promise<string> {
  const resolved = resolve(workspace);
  try {
    return await realpath(resolved);
  } catch {
    return resolved;
  }
}

async function isDirectory(dir: string): Promise<boolean> {
  try {
    return (await stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

function isStrictlyInside(parentReal: string, targetReal: string): boolean {
  const prefix = parentReal.endsWith(sep) ? parentReal : parentReal + sep;
  return targetReal.startsWith(prefix);
}

/**
 * Hash `SKILL.md` only when the skill directory and the file both resolve
 * inside the root. A symlink whose target leaves the root is skipped unread.
 */
async function hashContainedSkill(
  rootReal: string,
  skillDir: string,
  skillFile: string,
  containers: readonly string[] = [],
): Promise<{ hash: string; fileReal: string } | null> {
  let skillReal: string;
  let fileReal: string;
  try {
    skillReal = await realpath(skillDir);
    fileReal = await realpath(skillFile);
  } catch {
    return null;
  }
  // A symlink published from ~/.agent-memory is still that user's skill. Anything else that
  // leaves the root, including a linked SKILL.md, stays unread.
  const allowed = (real: string) =>
    isStrictlyInside(rootReal, real) || containers.some((container) => isStrictlyInside(container, real));
  if (!allowed(skillReal) || !allowed(fileReal)) return null;
  if (!isStrictlyInside(skillReal, fileReal)) return null;
  try {
    const fileStat = await lstat(fileReal);
    if (!fileStat.isFile()) return null;
    const bytes = await readFile(fileReal);
    return { hash: createHash("sha256").update(bytes).digest("hex"), fileReal };
  } catch {
    return null;
  }
}

async function memoryContainers(paths: Paths): Promise<string[]> {
  const found: string[] = [];
  try {
    found.push(await realpath(agentMemorySkillsDir(paths)));
  } catch {
    // The catalog directory is optional.
  }
  return found;
}

async function scanFlatRoot(
  root: RootSpec,
  containers: readonly string[],
  push: (item: LocatedSkill) => void,
): Promise<void> {
  if (!(await isDirectory(root.dir))) return;
  let rootReal: string;
  try {
    rootReal = await realpath(root.dir);
  } catch {
    return;
  }
  let entries;
  try {
    entries = await readdir(root.dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (localSkillNameError(entry.name) || isReplaceLeftover(entry.name)) continue;
    const relativePath = root.pathPrefix ? `${root.pathPrefix}/${entry.name}/SKILL.md` : `${entry.name}/SKILL.md`;
    if (relativeSkillPathError(relativePath)) continue;
    const skillDir = join(root.dir, entry.name);
    let dirStat;
    try {
      dirStat = await stat(skillDir);
    } catch {
      continue;
    }
    if (!dirStat.isDirectory()) continue;
    const openedFile = join(skillDir, "SKILL.md");
    const hashed = await hashContainedSkill(
      rootReal,
      skillDir,
      openedFile,
      root.source === "user" ? containers : [],
    );
    if (!hashed) continue;
    push({
      skill: {
        harness: root.harness,
        source: root.source,
        name: entry.name,
        root_kind: root.rootKind,
        relative_path: relativePath,
        content_hash: hashed.hash,
      },
      fileReal: hashed.fileReal,
      openedFile,
    });
  }
}

/**
 * Emit the skills of one plugin folder as `third_party_plugin` rows. A skill folder or `SKILL.md` that
 * resolves outside `rootReal` is skipped unread, and a plugin or skill name that fails the name rule
 * is skipped.
 */
async function scanPluginSkills(
  rootReal: string,
  pluginDir: string,
  pluginName: string,
  harness: InventoryHarnessId,
  rootKind: string,
  push: (item: LocatedSkill) => void,
): Promise<void> {
  if (localSkillNameError(pluginName)) return;
  const skillsDir = join(pluginDir, "skills");
  if (!(await isDirectory(skillsDir))) return;
  let skills;
  try {
    skills = await readdir(skillsDir, { withFileTypes: true });
  } catch {
    return;
  }
  // readdir order is not stable across file systems, and the 2000-item cut keeps the first rows.
  skills.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  for (const skill of skills) {
    if (!skill.isDirectory() && !skill.isSymbolicLink()) continue;
    if (localSkillNameError(skill.name)) continue;
    const relativePath = `${pluginName}/skills/${skill.name}/SKILL.md`;
    if (relativeSkillPathError(relativePath)) continue;
    const skillDir = join(skillsDir, skill.name);
    let dirStat;
    try {
      dirStat = await stat(skillDir);
    } catch {
      continue;
    }
    if (!dirStat.isDirectory()) continue;
    const openedFile = join(skillDir, "SKILL.md");
    const hashed = await hashContainedSkill(rootReal, skillDir, openedFile);
    if (!hashed) continue;
    push({
      skill: {
        harness,
        source: "third_party_plugin",
        name: skill.name,
        root_kind: rootKind,
        relative_path: relativePath,
        content_hash: hashed.hash,
      },
      fileReal: hashed.fileReal,
      openedFile,
    });
  }
}

async function scanThirdParty(root: ThirdPartyRoot, push: (item: LocatedSkill) => void): Promise<void> {
  if (!(await isDirectory(root.dir))) return;
  let rootReal: string;
  try {
    rootReal = await realpath(root.dir);
  } catch {
    return;
  }
  let plugins;
  try {
    plugins = await readdir(root.dir, { withFileTypes: true });
  } catch {
    return;
  }
  const rootKind = root.rootKind ?? `${root.harness}_third_party`;
  for (const plugin of plugins) {
    if (!plugin.isDirectory() && !plugin.isSymbolicLink()) continue;
    await scanPluginSkills(rootReal, join(root.dir, plugin.name), plugin.name, root.harness, rootKind, push);
  }
}

/** Root kind of the skills of plugins Claude Code installed. */
export const CLAUDE_PLUGIN_ROOT_KIND = "claude_plugin";

/** Each plugin is its own root, so a skill folder linked out of its install folder is not read. */
async function scanClaudePlugins(
  paths: Paths,
  workspaces: readonly string[],
  push: (item: LocatedSkill) => void,
): Promise<void> {
  for (const plugin of await listClaudePlugins({ paths, workspaces })) {
    await scanPluginSkills(plugin.installReal, plugin.installReal, plugin.name, "claude", CLAUDE_PLUGIN_ROOT_KIND, push);
  }
}

/**
 * Walk the skill folders this plugin can set up. `paths.home` is used only
 * to choose directories and to skip a workspace that is the home directory.
 * It is not copied into the returned items.
 */
export async function scanLocatedSkills(args: ScanArgs): Promise<LocatedSkill[]> {
  const env = args.env ?? process.env;
  const detect = args.detect ?? detectHarnesses;
  const search = args.systemDirs !== undefined ? { systemDirs: args.systemDirs } : undefined;
  let installed: string[] = [];
  try {
    installed = await detect(args.paths, env, search);
  } catch {
    installed = [];
  }
  let cursorInstalled = false;
  try {
    cursorInstalled = (await detectManagedTargets(args.paths, env, search)).includes("cursor");
  } catch {
    cursorInstalled = false;
  }
  const installedSet = new Set(installed);
  const located: LocatedSkill[] = [];
  const seen = new Set<string>();
  const push = (item: LocatedSkill) => {
    const key = `${item.skill.harness}\0${item.skill.root_kind}\0${item.skill.relative_path}`;
    if (seen.has(key)) return;
    seen.add(key);
    located.push(item);
  };

  const containers = await memoryContainers(args.paths);
  const user = userRoots(args.paths);
  const admitted = (root: RootSpec) =>
    installedSet.has(root.harness) || (root.harness === "cursor" && cursorInstalled);
  const ordered = [...user.filter((root) => admitted(root)), ...user.filter((root) => !admitted(root))];
  for (const root of ordered) {
    // An installed client contributes its roots. A listed root is still walked
    // when the directory exists and the client was not detected. Cursor counts
    // as installed when detectManagedTargets finds it or ~/.cursor/skills exists.
    if (!admitted(root) && !(await isDirectory(root.dir))) continue;
    await scanFlatRoot(root, containers, push);
  }

  const homeIds = await pathIdentities(args.paths.home);
  const seenWorkspaces = new Set<string>();
  for (const workspace of args.workspaces ?? []) {
    if (!workspace) continue;
    if (sharesIdentity(await pathIdentities(workspace), homeIds)) continue;
    const canonical = await canonicalWorkspace(workspace);
    if (seenWorkspaces.has(canonical)) continue;
    seenWorkspaces.add(canonical);
    for (const root of projectRoots(workspace, canonical)) await scanFlatRoot(root, containers, push);
  }
  await scanAgentMemoryPlugins(args.paths, push);
  for (const root of args.thirdPartyRoots ?? []) await scanThirdParty(root, push);
  // Last, so Core's inventory limit drops these before the user's own skills (see buildReplacePayload).
  await scanClaudePlugins(args.paths, args.workspaces ?? [], push);
  return located;
}

export async function scanLocalSkills(args: ScanArgs): Promise<ScannedSkill[]> {
  return (await scanLocatedSkills(args)).map((item) => item.skill);
}

async function pointsAt(link: string, expectedReal: string): Promise<boolean> {
  try {
    if (!(await lstat(link)).isSymbolicLink()) return false;
    return (await realpath(link)) === expectedReal;
  } catch {
    return false;
  }
}

/** The most recently changed folder inside `dir`, or null. Codex keeps one folder per plugin version. */
async function newestChild(dir: string): Promise<string | null> {
  let best: { path: string; at: number } | null = null;
  try {
    for (const name of await readdir(dir)) {
      const path = join(dir, name);
      const info = await lstat(path);
      if (info.isDirectory() && (best === null || info.mtimeMs > best.at)) best = { path, at: info.mtimeMs };
    }
  } catch {
    return null;
  }
  return best?.path ?? null;
}

/**
 * Plugin skills are reported only when this catalog published them.
 * Claude: `~/.claude/skills/<plugin>` is a symlink to the catalog plugin, or `~/.claude/skills/<skill>`
 *   is a symlink to a child skill when the plugin has no Claude manifest.
 * Codex: `$CODEX_HOME/skills/<skill>` is a symlink to a child skill, or the plugin is in Codex's own plugin cache.
 * Antigravity: `~/.gemini/config/plugins/<installedName>` matches that plugin.
 * Cursor: `~/.cursor/plugins/local/<plugin>` matches that plugin.
 * Other plugin directories are not walked.
 */
async function scanAgentMemoryPlugins(paths: Paths, push: (item: LocatedSkill) => void): Promise<void> {
  const pluginsDir = agentMemoryPluginsDir(paths);
  let pluginsRoot: string;
  try {
    pluginsRoot = await realpath(pluginsDir);
  } catch {
    return;
  }
  let entries;
  try {
    entries = await readdir(pluginsDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (localSkillNameError(entry.name) || isSwapLeftover(entry.name)) continue;
    const pluginPath = join(pluginsDir, entry.name);
    let pluginReal: string;
    try {
      pluginReal = await realpath(pluginPath);
    } catch {
      continue;
    }
    if (!isStrictlyInside(pluginsRoot, pluginReal)) continue;
    const skills = await listContainedSkills(pluginReal, join(pluginReal, "skills"));
    const emitSkill = async (harness: InventoryHarnessId, skill: { name: string; real: string }, openedFile: string) => {
      const relativePath = `${entry.name}/skills/${skill.name}/SKILL.md`;
      if (relativeSkillPathError(relativePath)) return;
      const catalogFile = join(skill.real, "SKILL.md");
      const hashed = await hashContainedSkill(pluginsRoot, skill.real, catalogFile);
      if (!hashed) return;
      let fileReal = hashed.fileReal;
      try {
        fileReal = await realpath(openedFile);
      } catch {
        fileReal = hashed.fileReal;
      }
      push({
        skill: {
          harness,
          source: "third_party_plugin",
          name: skill.name,
          root_kind: `${harness}_third_party`,
          relative_path: relativePath,
          content_hash: hashed.hash,
        },
        fileReal,
        openedFile,
      });
    };
    const emit = async (harness: InventoryHarnessId, publishRoot: string) => {
      for (const skill of skills) {
        await emitSkill(harness, skill, join(publishRoot, "skills", skill.name, "SKILL.md"));
      }
    };
    // While the member edits a team plugin, the tools get the team version that the app keeps for them.
    const held = await realpath(join(agentMemoryHeldPluginsDir(paths), entry.name)).catch(() => null);
    const emitLinkedSkills = async (harness: InventoryHarnessId, skillsRoot: string) => {
      for (const skill of skills) {
        const link = join(skillsRoot, skill.name);
        const heldSkill = held ? await realpath(join(held, "skills", skill.name)).catch(() => null) : null;
        if ((await pointsAt(link, skill.real)) || (heldSkill !== null && (await pointsAt(link, heldSkill)))) {
          await emitSkill(harness, skill, join(link, "SKILL.md"));
        }
      }
    };
    /** A copy of another version of the plugin than the folder: only the skills that it has. */
    const emitCopied = async (harness: InventoryHarnessId, root: string) => {
      for (const skill of skills) {
        const opened = join(root, "skills", skill.name, "SKILL.md");
        if (await lstat(opened).then((info) => info.isFile(), () => false)) await emitSkill(harness, skill, opened);
      }
    };
    const claudeSkills = join(paths.home, ".claude", "skills");
    const claudePlugin = join(claudeSkills, entry.name);
    if (await pointsAt(claudePlugin, pluginReal)) {
      await emit("claude", claudePlugin);
    } else if (held && (await pointsAt(claudePlugin, held))) {
      await emitCopied("claude", claudePlugin);
    } else {
      await emitLinkedSkills("claude", claudeSkills);
    }
    await emitLinkedSkills("codex", join(codexDir(paths), "skills"));
    // A plugin installed in Codex through the Agent-Memory marketplace lives in Codex's own cache, not behind a link.
    const codexInstalled = await newestChild(join(codexDir(paths), "plugins", "cache", MARKETPLACE_NAME, entry.name));
    if (codexInstalled) await emitCopied("codex", codexInstalled);
    const agyCopy = join(agyPluginsDir(paths), await readInstalledName(pluginReal));
    if (await installDirMatchesPlugin(agyCopy, pluginReal)) {
      await emit("agy", agyCopy);
    } else if (held) {
      // Under the name of the held manifest, as the tool has it: the member can have changed the other one.
      const copy = join(agyPluginsDir(paths), (await readInstalledName(held)) || entry.name);
      if (await installDirMatchesPlugin(copy, held)) await emitCopied("agy", copy);
    }
    const cursorCopy = join(cursorLocalPluginsDir(paths), entry.name);
    if (await installDirMatchesPlugin(cursorCopy, pluginReal)) {
      await emit("cursor", cursorCopy);
    } else if (held && (await installDirMatchesPlugin(cursorCopy, held))) {
      await emitCopied("cursor", cursorCopy);
    }
  }
}

/** Core refuses a replace with more items than this, which would drop the whole inventory. */
const INVENTORY_MAX_ITEMS = 2000;

/**
 * The replace body. This function does not read the home directory or the
 * environment. Items that fail the folder allowlist or the item schema are dropped, and the list is
 * cut at Core's limit so the items scanned last (plugin skills) are the ones left out.
 */
export function buildReplacePayload(args: {
  userKey: string;
  machineId: string;
  items: readonly ScannedSkill[];
}): { user_key: string; machine_id: string; items: LocalInventoryItem[] } {
  return { user_key: args.userKey, machine_id: args.machineId, items: acceptedItems(args.items).slice(0, INVENTORY_MAX_ITEMS) };
}

function acceptedItems(scanned: readonly ScannedSkill[]): LocalInventoryItem[] {
  const items: LocalInventoryItem[] = [];
  for (const item of scanned) {
    if (localSkillNameError(item.name) || relativeSkillPathError(item.relative_path)) continue;
    const parsed = LocalInventoryItem.safeParse(item);
    if (parsed.success) items.push(parsed.data);
  }
  return items;
}

/** How many valid items the replace body leaves out because of Core's limit. */
export function omittedFromReplace(items: readonly ScannedSkill[]): number {
  return Math.max(0, acceptedItems(items).length - INVENTORY_MAX_ITEMS);
}
