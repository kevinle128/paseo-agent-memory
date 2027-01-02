import { createHash } from "node:crypto";
import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import { basename, join, sep } from "node:path";
import { localSkillNameError } from "../shared/inventory";
import { isSwapLeftover } from "./replace-folder";

/** Manifests a local plugin may use. Claude's file is the marketplace-free plugin link. */
export const CODEX_MANIFEST = ".codex-plugin/plugin.json";

export const MANIFEST_FILES = [
  ".claude-plugin/plugin.json",
  CODEX_MANIFEST,
  ".antigravity-plugin/plugin.json",
  ".gemini-plugin/plugin.json",
  ".cursor-plugin/plugin.json",
  "plugin.json",
] as const;

const INSTALLED_NAME_ORDER = [
  ".antigravity-plugin/plugin.json",
  ".gemini-plugin/plugin.json",
  "plugin.json",
  ".claude-plugin/plugin.json",
  ".cursor-plugin/plugin.json",
] as const;

/** Entries a file manager adds to a folder: never part of a package, so they are not a change. */
export const FILE_MANAGER_JUNK = /(^|\/)(\.ds_store|thumbs\.db)$/i;

/** Files that Python writes when a script runs: everything in a `__pycache__` folder, and compiled `.pyc` files. */
export const PYTHON_GENERATED = /(^|\/)__pycache__\/|\.pyc$/i;

export function isStrictlyInside(parentReal: string, targetReal: string): boolean {
  const prefix = parentReal.endsWith(sep) ? parentReal : parentReal + sep;
  return targetReal.startsWith(prefix);
}

export class CatalogUnreadableError extends Error {
  constructor() {
    super("catalog unreadable");
    this.name = "CatalogUnreadableError";
  }
}

export interface LocalSkill {
  name: string;
  real: string;
}

export interface LocalPlugin {
  name: string;
  real: string;
  contentHash: string;
  /** `contentHash` plus the executable bit, see `hashTree`. */
  modeHash: string;
  installedName: string;
  hasClaudeManifest: boolean;
  /** The only manifest is the Codex one: no other tool can install the plugin as a plugin. */
  codexOnly: boolean;
  skills: LocalSkill[];
  /** `.codex-plugin/plugin.json` exists: Codex installs a plugin from a marketplace only with it. */
  hasCodexManifest: boolean;
  /** The plugin has hooks, MCP, commands, agents, or rules, which a link of its skills does not carry to Codex. */
  hasCodexParts: boolean;
  /** The `version` each manifest declares, by manifest path. A manifest without one is not listed. */
  versions?: Partial<Record<string, string>>;
}

export interface LocalCatalog {
  skills: LocalSkill[];
  plugins: LocalPlugin[];
  unreadableSkills: ReadonlySet<string>;
  unreadablePlugins: ReadonlySet<string>;
}

interface ManifestHit {
  rel: string;
  value: unknown;
}

type WalkStop = "ok" | "escape" | "unreadable";

function nameFromManifest(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const name = (value as { name?: unknown }).name;
  if (typeof name !== "string" || localSkillNameError(name)) return null;
  return name;
}

function manifestKeys(value: unknown): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  return Object.keys(value as Record<string, unknown>);
}

async function readManifest(rootReal: string, rel: string): Promise<unknown | undefined> {
  const abs = join(rootReal, rel);
  try {
    if (!(await lstat(abs)).isFile()) return undefined;
    const fileReal = await realpath(abs);
    if (!isStrictlyInside(rootReal, fileReal)) return undefined;
    return JSON.parse(await readFile(abs, "utf8")) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    if (error instanceof SyntaxError) return undefined;
    return undefined;
  }
}

async function readManifests(rootReal: string): Promise<ManifestHit[]> {
  const hits: ManifestHit[] = [];
  for (const rel of MANIFEST_FILES) {
    const value = await readManifest(rootReal, rel);
    if (value !== undefined) hits.push({ rel, value });
  }
  return hits;
}

function versionsOf(manifests: readonly ManifestHit[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const hit of manifests) {
    const version = hit.value && typeof hit.value === "object" && !Array.isArray(hit.value) ? (hit.value as { version?: unknown }).version : undefined;
    if (typeof version === "string" && version.length > 0) out[hit.rel] = version;
  }
  return out;
}

/** The version an Antigravity or Cursor install shows: the first manifest in the order those tools read them that declares one. */
export function installedVersion(versions: Partial<Record<string, string>>): string | undefined {
  for (const rel of [...INSTALLED_NAME_ORDER, CODEX_MANIFEST]) if (versions[rel]) return versions[rel];
  return undefined;
}

/** The version each manifest of the plugin folder `dir` declares, by manifest path. */
export async function readVersions(dir: string): Promise<Record<string, string>> {
  return versionsOf(await readManifests(await realpath(dir)));
}

/** `installedVersion` of the plugin folder `dir`, read from its own manifests. */
export async function readInstalledVersion(dir: string): Promise<string | undefined> {
  try {
    return installedVersion(await readVersions(dir));
  } catch {
    return undefined;
  }
}

export async function readInstalledName(dir: string): Promise<string> {
  let rootReal = dir;
  try {
    rootReal = await realpath(dir);
  } catch {
    return basename(dir);
  }
  const manifests = await readManifests(rootReal);
  for (const rel of INSTALLED_NAME_ORDER) {
    const hit = manifests.find((item) => item.rel === rel);
    const name = hit ? nameFromManifest(hit.value) : null;
    if (name) return name;
  }
  return basename(dir);
}

async function hashFile(file: string): Promise<string | null> {
  try {
    if (!(await lstat(file)).isFile()) return null;
    return createHash("sha256").update(await readFile(file)).digest("hex");
  } catch {
    return null;
  }
}

export async function listContainedSkills(containerReal: string, skillsDir: string): Promise<LocalSkill[]> {
  let entries;
  try {
    entries = await readdir(skillsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const skills: LocalSkill[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (localSkillNameError(entry.name)) continue;
    const skillPath = join(skillsDir, entry.name);
    try {
      const skillReal = await realpath(skillPath);
      if (!isStrictlyInside(containerReal, skillReal)) continue;
      const skillFile = join(skillPath, "SKILL.md");
      if (!(await lstat(skillFile)).isFile()) continue;
      const fileReal = await realpath(skillFile);
      if (!isStrictlyInside(skillReal, fileReal)) continue;
      skills.push({ name: entry.name, real: skillReal });
    } catch {
      continue;
    }
  }
  skills.sort((left, right) => left.name.localeCompare(right.name));
  return skills;
}

/**
 * True when an Antigravity install directory is this catalog plugin.
 * A copied install matches only when the manifest name and every skill body match,
 * so a neighbouring plugin directory is not treated as the catalog.
 */
export async function installDirMatchesPlugin(installDir: string, pluginReal: string): Promise<boolean> {
  let installReal: string;
  try {
    const info = await lstat(installDir);
    if (!info.isDirectory() && !info.isSymbolicLink()) return false;
    installReal = await realpath(installDir);
  } catch {
    return false;
  }
  if (installReal === pluginReal) return true;
  if ((await readInstalledName(pluginReal)) !== (await readInstalledName(installReal))) return false;
  const sourceSkills = await listContainedSkills(pluginReal, join(pluginReal, "skills"));
  if (sourceSkills.length === 0) return false;
  const copiedSkills = await listContainedSkills(installReal, join(installReal, "skills"));
  // A user plugin that merely contains this catalog's skills is still a different plugin.
  if (copiedSkills.length !== sourceSkills.length) return false;
  for (const skill of sourceSkills) {
    const copied = copiedSkills.find((item) => item.name === skill.name);
    if (!copied) return false;
    const sourceHash = await hashFile(join(skill.real, "SKILL.md"));
    const copiedHash = await hashFile(join(copied.real, "SKILL.md"));
    if (!sourceHash || sourceHash !== copiedHash) return false;
  }
  return true;
}

async function walkTree(
  rootReal: string,
  dir: string,
  rel: string,
  files: { rel: string; abs: string }[],
  seenDirs: Set<string>,
): Promise<WalkStop> {
  let dirReal: string;
  try {
    dirReal = await realpath(dir);
  } catch {
    return "escape";
  }
  if (dirReal !== rootReal && !isStrictlyInside(rootReal, dirReal)) return "escape";
  if (seenDirs.has(dirReal)) return "ok";
  seenDirs.add(dirReal);
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "escape" : "unreadable";
  }
  const ordered = [...entries].sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of ordered) {
    const abs = join(dir, entry.name);
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    let info;
    try {
      info = await lstat(abs);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? "escape" : "unreadable";
    }
    if (info.isSymbolicLink()) {
      let targetReal: string;
      try {
        targetReal = await realpath(abs);
      } catch {
        return "escape";
      }
      if (targetReal !== rootReal && !isStrictlyInside(rootReal, targetReal)) return "escape";
      let targetInfo;
      try {
        targetInfo = await stat(abs);
      } catch {
        return "escape";
      }
      if (targetInfo.isDirectory()) {
        const nested = await walkTree(rootReal, abs, childRel, files, seenDirs);
        if (nested !== "ok") return nested;
      } else if (targetInfo.isFile()) {
        files.push({ rel: childRel, abs });
      }
      continue;
    }
    if (info.isDirectory()) {
      const nested = await walkTree(rootReal, abs, childRel, files, seenDirs);
      if (nested !== "ok") return nested;
      continue;
    }
    if (info.isFile()) files.push({ rel: childRel, abs });
  }
  return "ok";
}

/**
 * `hash` covers paths and bytes. `modeHash` also covers the executable bit (POSIX only; win32 keeps no such
 * bit, so there it equals the bit-less case). A stored record without `modeHash` was written before the bit
 * counted, and is compared by `hash` alone. A file whose path `leftOut` names does not count; its folder is walked
 * all the same, so a link that leaves the tree is refused there too.
 */
export async function hashTree(
  rootReal: string,
  platform: NodeJS.Platform = process.platform,
  leftOut?: (rel: string) => boolean,
): Promise<{ ok: true; hash: string; modeHash: string } | { ok: false; reason: "escape" | "unreadable" }> {
  const walkedFiles: { rel: string; abs: string }[] = [];
  const walked = await walkTree(rootReal, rootReal, "", walkedFiles, new Set());
  if (walked !== "ok") return { ok: false, reason: walked };
  const files = leftOut ? walkedFiles.filter((file) => !leftOut(file.rel)) : walkedFiles;
  files.sort((left, right) => (left.rel < right.rel ? -1 : left.rel > right.rel ? 1 : 0));
  const hash = createHash("sha256");
  const modeHash = createHash("sha256");
  for (const file of files) {
    try {
      const bytes = await readFile(file.abs);
      const executable = platform !== "win32" && ((await stat(file.abs)).mode & 0o111) !== 0;
      for (const target of [hash, modeHash]) {
        target.update(file.rel);
        target.update("\0");
        target.update(bytes);
        target.update("\0");
      }
      modeHash.update(executable ? "x" : "-");
    } catch (error) {
      return { ok: false, reason: (error as NodeJS.ErrnoException).code === "ENOENT" ? "escape" : "unreadable" };
    }
  }
  return { ok: true, hash: hash.digest("hex"), modeHash: modeHash.digest("hex") };
}

/**
 * How the folder `copy` differs from the team plugin. Null: it holds exactly the team content, apart from `generated`,
 * the one file that the app writes itself. `generated_files`: only files that programs write make the difference.
 * That answer chooses what to do next and is never a reason to trust the copy. The caller checks that no part of the
 * way to `copy` is a link.
 */
export async function copyDifference(
  copy: string,
  plugin: { real: string; contentHash: string; modeHash: string },
  platform: NodeJS.Platform,
  generated?: string,
): Promise<"generated_files" | "copy_differs" | null> {
  let copyReal: string;
  try {
    if (!(await lstat(copy)).isDirectory()) return "copy_differs";
    copyReal = await realpath(copy);
  } catch {
    return "copy_differs";
  }
  const complete = await hashTree(copyReal, platform, (rel) => rel === generated);
  if (!complete.ok) return "copy_differs";
  if (complete.hash === plugin.contentHash && complete.modeHash === plugin.modeHash) return null;
  const machineMade = (rel: string) => rel === generated || PYTHON_GENERATED.test(rel) || FILE_MANAGER_JUNK.test(rel);
  const held = await hashTree(copyReal, platform, machineMade);
  const team = await hashTree(plugin.real, platform, machineMade);
  return held.ok && team.ok && held.modeHash === team.modeHash ? "generated_files" : "copy_differs";
}

function hasCodexParts(names: ReadonlySet<string>, manifests: readonly ManifestHit[]): boolean {
  const keys = new Set(manifests.flatMap((hit) => manifestKeys(hit.value)));
  return (
    ["hooks", "commands", "agents", "rules", ".mcp.json", "mcp.json"].some((name) => names.has(name)) ||
    ["hooks", "mcpServers", "commands", "agents", "rules"].some((key) => keys.has(key))
  );
}

async function isRegularFileInside(root: string, file: string): Promise<boolean> {
  try {
    return (await lstat(file)).isFile() && isStrictlyInside(root, await realpath(file));
  } catch {
    return false;
  }
}

async function loadSkill(rootReal: string, name: string, skillPath: string): Promise<LocalSkill | "unreadable" | null> {
  if (localSkillNameError(name)) return null;
  let skillReal: string;
  try {
    const info = await lstat(skillPath);
    if (!info.isDirectory() && !info.isSymbolicLink()) return null;
    skillReal = await realpath(skillPath);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : "unreadable";
  }
  if (!isStrictlyInside(rootReal, skillReal)) return null;
  const hashed = await hashTree(skillReal);
  if (!hashed.ok) return hashed.reason === "unreadable" ? "unreadable" : null;
  try {
    const skillFile = join(skillPath, "SKILL.md");
    if (!(await lstat(skillFile)).isFile()) return null;
    if (!isStrictlyInside(skillReal, await realpath(skillFile))) return null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : "unreadable";
  }
  return { name, real: skillReal };
}

export async function loadPlugin(rootReal: string, name: string, pluginPath: string, platform: NodeJS.Platform): Promise<LocalPlugin | "unreadable" | null> {
  if (localSkillNameError(name)) return null;
  let pluginReal: string;
  try {
    const info = await lstat(pluginPath);
    if (!info.isDirectory() && !info.isSymbolicLink()) return null;
    pluginReal = await realpath(pluginPath);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : "unreadable";
  }
  if (!isStrictlyInside(rootReal, pluginReal)) return null;
  const hashed = await hashTree(pluginReal, platform);
  if (!hashed.ok) return hashed.reason === "unreadable" ? "unreadable" : null;
  const manifests = await readManifests(pluginReal);
  if (manifests.length === 0) return null;
  let names: Set<string>;
  try {
    names = new Set(await readdir(pluginReal));
  } catch {
    return "unreadable";
  }
  const hasClaudeManifest = manifests.some((hit) => hit.rel === ".claude-plugin/plugin.json");
  return {
    name,
    real: pluginReal,
    contentHash: hashed.hash,
    modeHash: hashed.modeHash,
    installedName: (await readInstalledName(pluginReal)) || name,
    hasClaudeManifest,
    codexOnly: manifests.every((hit) => hit.rel === CODEX_MANIFEST),
    skills: await listContainedSkills(pluginReal, join(pluginReal, "skills")),
    hasCodexManifest: await isRegularFileInside(pluginReal, join(pluginReal, ".codex-plugin", "plugin.json")),
    hasCodexParts: hasCodexParts(names, manifests),
    versions: versionsOf(manifests),
  };
}

async function readRoot(dir: string): Promise<{ real: string; entries: { name: string; path: string }[] }> {
  let real: string;
  try {
    real = await realpath(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { real: dir, entries: [] };
    throw new CatalogUnreadableError();
  }
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return {
      real,
      entries: entries.map((entry) => ({ name: entry.name, path: join(dir, entry.name) })),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { real, entries: [] };
    throw new CatalogUnreadableError();
  }
}

export async function loadLocalCatalog(skillsDir: string, pluginsDir: string, platform: NodeJS.Platform = process.platform): Promise<LocalCatalog> {
  const skillsRoot = await readRoot(skillsDir);
  const pluginsRoot = await readRoot(pluginsDir);
  const skills: LocalSkill[] = [];
  const plugins: LocalPlugin[] = [];
  const unreadableSkills = new Set<string>();
  const unreadablePlugins = new Set<string>();
  for (const entry of skillsRoot.entries) {
    const loaded = await loadSkill(skillsRoot.real, entry.name, entry.path);
    if (loaded === "unreadable") unreadableSkills.add(entry.name);
    else if (loaded) skills.push(loaded);
  }
  for (const entry of pluginsRoot.entries) {
    if (isSwapLeftover(entry.name)) continue;
    const loaded = await loadPlugin(pluginsRoot.real, entry.name, entry.path, platform);
    if (loaded === "unreadable") unreadablePlugins.add(entry.name);
    else if (loaded) plugins.push(loaded);
  }
  skills.sort((left, right) => left.name.localeCompare(right.name));
  plugins.sort((left, right) => left.name.localeCompare(right.name));
  return { skills, plugins, unreadableSkills, unreadablePlugins };
}
