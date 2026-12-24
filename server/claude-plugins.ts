import { open, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { localSkillNameError } from "../shared/inventory";
import type { InstalledPlugin, PluginSource } from "../shared/plugins";
import { CLAUDE_PLUGIN_KEY } from "../shared/publish";
import type { Paths } from "./harness-paths";
import { isStrictlyInside, listContainedSkills } from "./local-tree";
import { measurePublishFolder, type PublishMeasure } from "./publish-local";

/** A plugin Claude Code installed. `installReal` stays on the daemon host and is never sent anywhere. */
export interface ClaudePlugin {
  key: string;
  name: string;
  marketplace: string;
  version: string;
  installReal: string;
  scope: string;
}

// A larger file is not a plugin list Claude Code wrote.
const MAX_LIST_BYTES = 4_000_000;
const MAX_DESCRIPTION = 200;
const FRONT_MATTER_BYTES = 8_192;

// `user` first: it names the copy Claude Code uses everywhere on this machine.
const SCOPE_ORDER = ["user", "local", "project"];

const Entry = z.object({
  scope: z.string(),
  installPath: z.string().min(1),
  version: z.string().optional(),
  projectPath: z.string().optional(),
});
const InstalledFile = z.object({ plugins: z.record(z.string(), z.array(z.unknown())) });
const MarketplaceFile = z.record(z.string(), z.unknown());

async function canonical(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

// A scan runs on every turn that reads a skill, so one broken file must not fill the log.
const loggedFailures = new Set<string>();

/** Forget which failures were logged. Tests call this so each case starts clean. */
export function resetClaudePluginLog(): void {
  loggedFailures.clear();
}

/** The JSON of one of Claude Code's plugin files. */
async function readListFile(file: string): Promise<unknown> {
  // stat follows a link: the list may be a link to a regular file, but never to a folder or a device.
  const info = await stat(file);
  if (!info.isFile() || info.size > MAX_LIST_BYTES) throw new Error("not a plugin list");
  return JSON.parse(await readFile(file, "utf8"));
}

async function readInstalledFile(file: string): Promise<z.infer<typeof InstalledFile> | null> {
  try {
    const parsed = InstalledFile.safeParse(await readListFile(file));
    if (!parsed.success) throw new Error("not a plugin list");
    return parsed.data;
  } catch (error) {
    // A missing file only means Claude Code has no plugins here. Any other failure is logged once, by kind.
    const kind = `${error instanceof Error ? error.name : "unknown"}:${(error as NodeJS.ErrnoException).code ?? ""}`;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !loggedFailures.has(kind)) {
      loggedFailures.add(kind);
      console.error("claude plugins list unreadable");
    }
    return null;
  }
}

const GITHUB_ADDRESS = /^(?:(?:https?|ssh|git):\/\/(?:[^/]*@)?github\.com(?::\d+)?\/|(?:[^/@]*@)?github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i;

/**
 * The source of a git marketplace address. Only the owner and the repository are taken from a GitHub
 * address, and nothing from any other one, so a login part never leaves this function.
 */
export function gitSource(address: string, marketplace: string): PluginSource {
  const match = GITHUB_ADDRESS.exec(address);
  return match ? { kind: "github", repo: `${match[1]}/${match[2]}` } : { kind: "marketplace", name: marketplace };
}

const Marketplace = z.object({ source: z.object({ source: z.string(), repo: z.string().optional(), url: z.string().optional() }) });

function marketplaceSource(name: string, { source, repo, url }: z.infer<typeof Marketplace>["source"]): PluginSource | null {
  if (source === "github") return repo && /^[\w.-]+\/[\w.-]+$/.test(repo) ? { kind: "github", repo } : null;
  if (source === "git") return url ? gitSource(url, name) : null;
  if (source === "url") return { kind: "marketplace", name };
  return source === "directory" || source === "file" ? { kind: "local" } : null;
}

/** The source of each marketplace Claude Code added. A marketplace whose source cannot be read is left out. */
export async function readMarketplaceSources(paths: Paths): Promise<Map<string, PluginSource>> {
  const found = new Map<string, PluginSource>();
  let listed: z.infer<typeof MarketplaceFile>;
  try {
    listed = MarketplaceFile.parse(await readListFile(join(paths.home, ".claude", "plugins", "known_marketplaces.json")));
  } catch {
    return found;
  }
  for (const [name, raw] of Object.entries(listed)) {
    const parsed = Marketplace.safeParse(raw);
    const source = parsed.success ? marketplaceSource(name, parsed.data.source) : null;
    if (source) found.set(name, source);
  }
  return found;
}

/**
 * The plugins Claude Code installed, read from `~/.claude/plugins/installed_plugins.json`. An entry is
 * kept only when its install folder resolves strictly inside `~/.claude/plugins`, so a hand-edited
 * list cannot point the scanner or an upload at another folder. A plugin with several scope entries
 * is listed once, from the first scope in user, local, project order. A project entry counts only
 * when its project is one of `workspaces`.
 */
export async function listClaudePlugins(args: { paths: Paths; workspaces?: readonly string[] }): Promise<ClaudePlugin[]> {
  const pluginsDir = join(args.paths.home, ".claude", "plugins");
  let rootReal: string;
  try {
    rootReal = await realpath(pluginsDir);
  } catch {
    return [];
  }
  const file = await readInstalledFile(join(pluginsDir, "installed_plugins.json"));
  if (!file) return [];
  const workspaces = new Set(await Promise.all((args.workspaces ?? []).filter((dir) => dir).map(canonical)));

  const found: ClaudePlugin[] = [];
  const names = new Set<string>();
  const folders = new Set<string>();
  for (const key of Object.keys(file.plugins).sort()) {
    // The same key rule as a publish request: a plugin that fails it could be listed but never published.
    if (!CLAUDE_PLUGIN_KEY.test(key)) continue;
    const [name = "", marketplace = ""] = key.split("@");
    // Two marketplaces with one plugin name would share every inventory path, so the first one wins.
    if (localSkillNameError(name) || names.has(name)) continue;
    const entries = file.plugins[key]!.flatMap((raw) => {
      const parsed = Entry.safeParse(raw);
      return parsed.success ? [parsed.data] : [];
    });
    entries.sort((a, b) => SCOPE_ORDER.indexOf(a.scope) - SCOPE_ORDER.indexOf(b.scope));
    for (const entry of entries) {
      if (!SCOPE_ORDER.includes(entry.scope) || !isAbsolute(entry.installPath)) continue;
      if (entry.scope === "project" && !(entry.projectPath && workspaces.has(await canonical(entry.projectPath)))) continue;
      let installReal: string;
      try {
        installReal = await realpath(entry.installPath);
        if (!isStrictlyInside(rootReal, installReal) || !(await stat(installReal)).isDirectory()) continue;
      } catch {
        continue;
      }
      // Two keys can name one folder. The first key in sorted order owns it, so no skill is listed twice.
      if (folders.has(installReal)) break;
      folders.add(installReal);
      names.add(name);
      found.push({ key, name, marketplace, version: entry.version ?? "", installReal, scope: entry.scope });
      break;
    }
  }
  return found;
}

/** `description:` of a SKILL.md front matter on one line: control characters removed, cut to 200 characters. */
export function descriptionFromSkillText(text: string): string {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match) return "";
  const lines = match[1]!.split(/\r?\n/);
  const at = lines.findIndex((line) => /^description\s*:/.test(line));
  if (at < 0) return "";
  let value = lines[at]!.replace(/^description\s*:\s*/, "").trim();
  // A block scalar (`>` or `|`) keeps its text on the indented lines below the key.
  if (/^[>|][+-]?$/.test(value)) {
    const block: string[] = [];
    for (const line of lines.slice(at + 1)) {
      if (line.trim() !== "" && !/^\s/.test(line)) break;
      block.push(line.trim());
    }
    value = block.filter(Boolean).join(" ");
  } else if (/^(".*"|'.*')$/.test(value)) {
    value = value.slice(1, -1);
  }
  return value.replace(/[\p{C}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, MAX_DESCRIPTION);
}

async function readDescription(skillFile: string): Promise<string> {
  try {
    const handle = await open(skillFile, "r");
    try {
      const buffer = Buffer.alloc(FRONT_MATTER_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, FRONT_MATTER_BYTES, 0);
      return descriptionFromSkillText(buffer.subarray(0, bytesRead).toString("utf8"));
    } finally {
      await handle.close();
    }
  } catch {
    return "";
  }
}

/** Run `fn` over `items` with at most `limit` calls at once, keeping the order of the results. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const at = next++;
      results[at] = await fn(items[at]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

const MEASURE_CONCURRENCY = 4;

/**
 * What the My skills screen shows for each installed plugin. No path leaves it. Walking a plugin is
 * the slow part, so a measurement is kept while the plugin folder (and its modified time), its version and Claude Code's
 * plugin list stay as they were, and only a walk that succeeded is kept; a new install or update rewrites the list and so measures again.
 */
export function createPluginDescriber(deps: { measure?: (dir: string) => Promise<PublishMeasure> } = {}) {
  const measure = deps.measure ?? measurePublishFolder;
  let cache = new Map<string, PublishMeasure>();

  return async function describe(paths: Paths, plugins: readonly ClaudePlugin[]): Promise<InstalledPlugin[]> {
    let listStamp = 0;
    try {
      listStamp = (await stat(join(paths.home, ".claude", "plugins", "installed_plugins.json"))).mtimeMs;
    } catch {
      listStamp = 0;
    }
    // Files changed inside an install folder (an update in place) move the folder's own time.
    const folderStamp = async (dir: string) => {
      try {
        return (await stat(dir)).mtimeMs;
      } catch {
        return 0;
      }
    };
    // Only the plugins listed now stay cached, so a removed plugin does not hold memory.
    const kept = new Map<string, PublishMeasure>();
    const described = await mapLimit(plugins, MEASURE_CONCURRENCY, async (plugin) => {
      const skills = await listContainedSkills(plugin.installReal, join(plugin.installReal, "skills"));
      const key = `${plugin.installReal}\0${plugin.version}\0${listStamp}\0${await folderStamp(plugin.installReal)}`;
      const measured = cache.get(key) ?? (await measure(plugin.installReal));
      // A failed walk (a folder being replaced, no permission) is shown now and measured again next time.
      if (measured.complete) kept.set(key, measured);
      return {
        key: plugin.key,
        name: plugin.name,
        version: plugin.version,
        skillCount: skills.length,
        hasManifest: measured.hasManifest,
        sizeBytes: measured.sizeBytes,
        fileCount: measured.fileCount,
        tooLarge: measured.tooLarge,
        skills: await Promise.all(
          skills.map(async (skill) => ({ name: skill.name, description: await readDescription(join(skill.real, "SKILL.md")) })),
        ),
      };
    });
    cache = kept;
    return described;
  };
}
