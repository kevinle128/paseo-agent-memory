import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import type { PluginBlock, PluginSource } from "../shared/plugins";
import { gitSource } from "./claude-plugins";
import { MARKETPLACE_NAME } from "./harness-paths";
import { CODEX_MANIFEST, hashTree, installedVersion, isStrictlyInside, readVersions } from "./local-tree";
import { replaceWithCopy } from "./replace-folder";
import type { ToolAdapter, ToolCopy, ToolPlugin } from "./tool-flow";

export type ProviderTool = "claude" | "codex";

/** Runs the tool CLI with these arguments and returns what it printed on stdout. Rejects on a non-zero exit. */
export type ProviderRun = (argv: string[]) => Promise<string>;

export interface ProviderPlugin {
  name: string;
  /** The managed copy under `~/.agent-memory/plugins`, which the marketplace copy is made from. */
  real: string;
  contentHash: string;
  modeHash: string;
}

interface MarketplaceInput {
  tool: ProviderTool;
  root: string;
  /** Intact team plugins this tool installs from the marketplace. */
  eligible: readonly ProviderPlugin[];
  /** True when a folder below `root` is not reached through a link. */
  guard: (target: string) => Promise<boolean>;
  platform: NodeJS.Platform;
}

interface Installed {
  id: string;
  name: string;
  marketplace: string;
  enabled: boolean;
  scope: string;
  version?: string;
}

const ClaudeMarketplace = z.object({ name: z.string(), path: z.string().optional() });
const ClaudePlugin = z.object({ id: z.string(), scope: z.string(), enabled: z.boolean(), version: z.string().optional() });
const CodexMarketplace = z.object({ name: z.string(), root: z.string().optional() });
const CodexPlugin = z.object({
  pluginId: z.string(),
  name: z.string(),
  marketplaceName: z.string(),
  enabled: z.boolean(),
  version: z.string().optional(),
  // Read only for the upload list, and optional there: another Codex version may give another shape.
  source: z.unknown().optional(),
  marketplaceSource: z.unknown().optional(),
});

/** The rows of a list that fit `schema`. A row of another shape (a marketplace or plugin kind this code does not know) is skipped. */
function rows<T>(schema: z.ZodType<T>, value: unknown): T[] {
  if (!Array.isArray(value)) throw new Error("not a list");
  return value.flatMap((row) => {
    const parsed = schema.safeParse(row);
    return parsed.success ? [parsed.data] : [];
  });
}

const field = (value: unknown, name: string): unknown => (value && typeof value === "object" ? (value as Record<string, unknown>)[name] : undefined);

const pluginId = (name: string) => `${name}@${MARKETPLACE_NAME}`;

async function realOrResolved(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

async function isSameDirectory(left: string | undefined, right: string): Promise<boolean> {
  return left !== undefined && (await realOrResolved(left)) === (await realOrResolved(right));
}

async function readIfExists(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function manifest(tool: ProviderTool, plugins: readonly ProviderPlugin[]): { file: string; text: string } {
  if (tool === "claude") {
    return {
      file: join(".claude-plugin", "marketplace.json"),
      text: JSON.stringify(
        {
          name: MARKETPLACE_NAME,
          owner: { name: "Agent-Memory" },
          description: "Team plugins that Agent-Memory installs. Do not edit: Agent-Memory rewrites this file.",
          plugins: plugins.map((plugin) => ({ name: plugin.name, source: `./plugins/${plugin.name}` })),
        },
        null,
        2,
      ),
    };
  }
  return {
    file: join(".agents", "plugins", "marketplace.json"),
    text: JSON.stringify(
      {
        name: MARKETPLACE_NAME,
        interface: { displayName: "Agent-Memory team" },
        plugins: plugins.map((plugin) => ({
          name: plugin.name,
          source: { source: "local", path: `./plugins/${plugin.name}` },
          policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
        })),
      },
      null,
      2,
    ),
  };
}

/** True when `dest` is a real folder (not a link) whose files are the plugin's files. */
async function copyIsCurrent(dest: string, plugin: ProviderPlugin, platform: NodeJS.Platform): Promise<boolean> {
  try {
    if (!(await lstat(dest)).isDirectory()) return false;
    const hashed = await hashTree(await realpath(dest), platform);
    return hashed.ok && hashed.hash === plugin.contentHash && hashed.modeHash === plugin.modeHash;
  } catch {
    return false;
  }
}

/**
 * Makes the marketplace folder list exactly `eligible`: one folder per plugin, a copy of the managed plugin,
 * and the manifest the tool reads. A link would not do: Claude Code refuses the paths inside a plugin that
 * resolve outside the marketplace folder, which would drop the hooks. The folder is owned by Agent-Memory,
 * so an entry that is not wanted is removed.
 */
async function writeMarketplace(input: MarketplaceInput): Promise<void> {
  const { root, tool, eligible } = input;
  const pluginsDir = join(root, "plugins");
  // Every folder this function writes in or removes from is checked first: none may be reached through a link.
  const guarded = async (target: string) => {
    if (!(await input.guard(target))) throw new Error("marketplace folder is reached through a link");
  };
  const { file, text } = manifest(tool, eligible);
  const target = join(root, file);
  await guarded(join(pluginsDir, "probe"));
  await guarded(target);
  await mkdir(pluginsDir, { recursive: true });
  for (const plugin of eligible) {
    const dest = join(pluginsDir, plugin.name);
    await guarded(dest);
    if (!(await copyIsCurrent(dest, plugin, input.platform))) await replaceWithCopy(plugin.real, dest);
  }
  const wanted = new Set(eligible.map((plugin) => plugin.name));
  for (const entry of await readdir(pluginsDir)) {
    if (!wanted.has(entry)) await rm(join(pluginsDir, entry), { recursive: true, force: true });
  }
  if ((await readIfExists(target)) === `${text}\n`) return;
  await mkdir(dirname(target), { recursive: true });
  const temp = `${target}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(temp, `${text}\n`);
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

function splitId(id: string): { name: string; marketplace: string } {
  const at = id.lastIndexOf("@");
  return at === -1 ? { name: id, marketplace: "" } : { name: id.slice(0, at), marketplace: id.slice(at + 1) };
}

/** The marketplace is registered with the tool once. A registration that points elsewhere is replaced. */
async function register(input: Pick<MarketplaceInput, "tool" | "root">, run: ProviderRun): Promise<void> {
  const { tool, root } = input;
  if (tool === "claude") {
    const listed = rows(ClaudeMarketplace, JSON.parse(await run(["plugin", "marketplace", "list", "--json"])));
    const ours = listed.find((entry) => entry.name === MARKETPLACE_NAME);
    // `add` also points an existing registration at the new folder.
    if (!(await isSameDirectory(ours?.path, root))) await run(["plugin", "marketplace", "add", "--json", root]);
    return;
  }
  const listed = await codexMarketplaces(run);
  const ours = listed.find((entry) => entry.name === MARKETPLACE_NAME);
  if (ours && (await isSameDirectory(ours.root, root))) return;
  // Codex refuses to add a name that is registered from another folder.
  if (ours) await run(["plugin", "marketplace", "remove", "--json", MARKETPLACE_NAME]);
  await run(["plugin", "marketplace", "add", "--json", root]);
}

async function codexMarketplaces(run: ProviderRun): Promise<z.infer<typeof CodexMarketplace>[]> {
  return rows(CodexMarketplace, field(JSON.parse(await run(["plugin", "marketplace", "list", "--json"])), "marketplaces"));
}

/**
 * What `codex plugin list` gives as installed, for the named marketplaces or for every configured one. A list that
 * fails throws. Only for a caller that passes `onSkipped`, a marketplace other than ours that cannot be listed is left
 * out, and `onSkipped` says so.
 */
async function codexInstalled(run: ProviderRun, marketplaces?: readonly string[], onSkipped?: () => void): Promise<z.infer<typeof CodexPlugin>[]> {
  // An unfiltered `codex plugin list` also asks OpenAI for its remote marketplace and can wait without end.
  // Each configured marketplace is listed from disk, so a plugin of the remote marketplace is not seen.
  const names = marketplaces ?? (await codexMarketplaces(run)).map((row) => row.name);
  const installed: unknown[] = [];
  for (const name of names) {
    try {
      const listed = field(JSON.parse(await run(["plugin", "list", "--json", "-m", name])), "installed");
      if (!Array.isArray(listed)) throw new Error("not a list");
      installed.push(...listed);
    } catch (error) {
      // Only our own list is needed to keep the team copy current. The name and the error stay out of the log.
      if (name === MARKETPLACE_NAME || !onSkipped) throw error;
      onSkipped();
      console.error("codex plugin list of another marketplace failed");
    }
  }
  return rows(CodexPlugin, installed);
}

/** One installed Codex plugin, as the upload list needs it. */
export interface CodexDetected {
  name: string;
  marketplace: string;
  version: string;
  source: PluginSource | null;
  /** The folder an upload reads. It stays on the daemon host. Absent when the plugin cannot be uploaded. */
  dir?: string;
  blocked?: PluginBlock;
}

function codexSource(value: unknown, marketplace: string): PluginSource | null {
  const type = field(value, "sourceType");
  const address = field(value, "source");
  if (type === "local") return { kind: "local" };
  return type === "git" && typeof address === "string" ? gitSource(address, marketplace) : null;
}

/**
 * Whether `dir` is the folder `inner` or a folder above it, by device and inode. A folder can have a second name
 * that `realpath` keeps, such as a volume alias, so the two paths alone do not always show this.
 */
async function isSameFolderOrAbove(dir: string, inner: string): Promise<boolean> {
  const taken = await stat(dir, { bigint: true });
  // Some file systems give no inode number and report 0: the number then does not identify a folder.
  if (taken.ino === 0n) return false;
  for (let at = inner; ; at = dirname(at)) {
    const other = await stat(at, { bigint: true }).catch(() => null);
    if (other && other.dev === taken.dev && other.ino === taken.ino) return true;
    if (at === dirname(at)) return false;
  }
}

/**
 * The folder Codex names for this plugin, or why it cannot be uploaded. It must be the folder of its marketplace
 * or inside it, so that a marketplace entry cannot name another folder of this machine, and it is never the home
 * folder or a folder above it. It is the marketplace copy, which can be newer than the installed one, so its
 * version must be the installed version: the files sent are then the version the member runs.
 */
async function codexFolder(source: unknown, installedVersionText: string, marketplaceRoot: string | undefined, home: string): Promise<{ dir: string } | { blocked: PluginBlock }> {
  const path = field(source, "path");
  if (typeof path !== "string" || !isAbsolute(path)) return { blocked: { reason: "no_folder" } };
  let dir: string;
  let versions: Record<string, string>;
  try {
    dir = await realpath(path);
    // Nothing in the folder is read before it is known to belong to the marketplace folder.
    const root = marketplaceRoot && isAbsolute(marketplaceRoot) ? await realpath(marketplaceRoot).catch(() => null) : null;
    if (!root || (dir !== root && !isStrictlyInside(root, dir))) return { blocked: { reason: "outside_marketplace" } };
    // The home folder, or a folder above it, holds far more than a plugin: it is never taken.
    const person = await realpath(home).catch(() => home);
    if (dir === person || isStrictlyInside(dir, person) || (await isSameFolderOrAbove(dir, person))) return { blocked: { reason: "outside_marketplace" } };
    if (!(await stat(dir)).isDirectory()) return { blocked: { reason: "folder_missing" } };
    versions = await readVersions(dir);
  } catch {
    return { blocked: { reason: "folder_missing" } };
  }
  const found = versions[CODEX_MANIFEST] ?? installedVersion(versions) ?? "";
  return found === installedVersionText
    ? { dir }
    : { blocked: { reason: "version_differs", marketplaceVersion: found, installedVersion: installedVersionText } };
}

/**
 * The installed Codex plugins with their source and folder. With `marketplace`, only that one is asked: a
 * preview and a publish resolve a row again and take the folder from the new answer.
 */
export async function detectCodexPlugins(run: ProviderRun, home: string, marketplace?: string): Promise<CodexDetected[]> {
  const out: CodexDetected[] = [];
  const listed = await codexMarketplaces(run);
  const roots = new Map(listed.map((row) => [row.name, row.root]));
  for (const row of await codexInstalled(run, marketplace === undefined ? listed.map((entry) => entry.name) : [marketplace])) {
    const base = { name: row.name, marketplace: row.marketplaceName, version: row.version ?? "" };
    // A plugin of the Agent-Memory marketplace came from the team.
    if (row.marketplaceName === MARKETPLACE_NAME) out.push({ ...base, source: { kind: "team" } });
    else out.push({ ...base, source: codexSource(row.marketplaceSource, row.marketplaceName), ...(await codexFolder(row.source, base.version, roots.get(row.marketplaceName), home)) });
  }
  return out;
}

/** `incomplete`: a marketplace other than ours could not be listed, so a plugin of it may be missing from `rows`. */
async function listInstalled(tool: ProviderTool, run: ProviderRun): Promise<{ rows: Installed[]; incomplete: boolean }> {
  if (tool === "claude") {
    const out = JSON.parse(await run(["plugin", "list", "--json"])) as unknown;
    const listed = rows(ClaudePlugin, out).map((row) => ({ id: row.id, ...splitId(row.id), enabled: row.enabled, scope: row.scope, ...(row.version ? { version: row.version } : {}) }));
    return { rows: listed, incomplete: false };
  }
  let incomplete = false;
  const found = (await codexInstalled(run, undefined, () => (incomplete = true))).map((row) => ({
    id: row.pluginId,
    name: row.name,
    marketplace: row.marketplaceName,
    enabled: row.enabled,
    scope: "user",
    ...(row.version ? { version: row.version } : {}),
  }));
  return { rows: found, incomplete };
}

export interface MarketplaceAdapterDeps {
  /** Null when the command was not found. */
  run: ProviderRun | null;
  root: string;
  guard: (target: string) => Promise<boolean>;
  platform: NodeJS.Platform;
  /** The files the tool keeps its plugin state in. A change made by hand moves one of them. */
  stateFiles: readonly string[];
  /** True when the folders the tool keeps its plugin state in are real folders, not reached through a link. */
  stateGuard: () => Promise<boolean>;
}

async function stateStamp(files: readonly string[]): Promise<string> {
  const seen: string[] = [];
  for (const file of files) {
    const info = await stat(file).catch(() => null);
    seen.push(info ? `${info.mtimeMs}:${info.size}` : "-");
  }
  return seen.join("|");
}

/**
 * Claude Code and Codex take a plugin from a marketplace that Agent-Memory writes and registers once. The decisions
 * come from what the tool lists, not from exit codes. A same-name plugin of another marketplace is listed as foreign.
 * A plugin that Claude Code synthesises from a folder in ~/.claude/skills is the link of an earlier pull, not a copy.
 */
function createMarketplaceAdapter(tool: ProviderTool, deps: MarketplaceAdapterDeps): ToolAdapter {
  const run = deps.run;
  const need = () => {
    if (!run) throw new Error("command missing");
    return run;
  };
  let incomplete = false;
  return {
    id: tool,
    // Only a team plugin goes through the marketplace: a plugin of ~/.agent-memory that the user wrote is not published to the tool.
    supports: (plugin) => plugin.team && (tool === "claude" ? plugin.hasClaudeManifest || plugin.skills.length > 0 : plugin.hasCodexManifest),
    ...(tool === "codex"
      ? { unsupportedCode: (plugin: ToolPlugin) => (plugin.hasCodexParts && !plugin.hasCodexManifest ? ("codex_manifest_missing" as const) : null) }
      : {}),
    async open(wanted) {
      if (!run) return "cli_missing";
      // The commands below write the tool's own folders: they do not run when those lie behind a link.
      if (!(await deps.stateGuard())) throw new Error("tool folder is reached through a link");
      await writeMarketplace({ tool, root: deps.root, eligible: wanted, guard: deps.guard, platform: deps.platform });
      await register({ tool, root: deps.root }, run);
      return "ready";
    },
    async list() {
      const out: ToolCopy[] = [];
      const listed = await listInstalled(tool, need());
      incomplete = listed.incomplete;
      for (const row of listed.rows) {
        if (row.scope !== "user") continue; // A copy in another scope is not the user-scope install, so the install is made.
        const version = row.version ? { version: row.version } : {};
        if (row.marketplace === MARKETPLACE_NAME) out.push({ slot: row.id, name: row.name, ours: true, ...(row.enabled ? {} : { disabled: true }), ...version });
        // A copy that is switched off is still an install of the plugin: it would run next to the team copy once it is switched on.
        else if (row.marketplace !== "skills-dir") out.push({ slot: row.id, name: row.name, foreign: true });
      }
      return out;
    },
    ...(tool === "codex" ? { listIncomplete: () => incomplete } : {}),
    expectedVersion: (plugin) => plugin.versions?.[tool === "claude" ? ".claude-plugin/plugin.json" : CODEX_MANIFEST],
    slot: (plugin) => pluginId(plugin.name),
    sameSlot: async (left, right) => left === right,
    guard: async () => true,
    async install(plugin, existing) {
      const id = pluginId(plugin.name);
      // Claude Code loads a folder marketplace in place, so `update` only refreshes the version it shows.
      // Codex copies the plugin again when it is added again.
      if (tool === "claude") await need()(existing ? ["plugin", "update", "--json", "-s", "user", id] : ["plugin", "install", "--json", "-s", "user", id]);
      else await need()(["plugin", "add", "--json", id]);
    },
    // Codex has no enable command: adding the plugin again turns it on.
    async enable(copy) {
      if (tool === "claude") await need()(["plugin", "enable", "-s", "user", copy.slot]);
      else await need()(["plugin", "add", "--json", copy.slot]);
    },
    async remove(copy) {
      // Claude Code deletes the plugin's data folder on uninstall unless told to keep it. Codex keeps its data folder.
      if (tool === "claude") await need()(["plugin", "uninstall", "--json", "-s", "user", "--keep-data", copy.slot]);
      else await need()(["plugin", "remove", "--json", copy.slot]);
    },
    where: (slot) => slot,
    stamp: () => stateStamp(deps.stateFiles),
    // The skills stand in for a plugin the tool cannot install: Claude Code takes the whole folder when it has a manifest.
    fallbackLinks: (plugin) =>
      tool === "claude" && plugin.hasClaudeManifest ? [{ name: plugin.name, source: plugin.real }] : plugin.skills.map((skill) => ({ name: skill.name, source: skill.real })),
  };
}

export const createClaudeAdapter = (deps: MarketplaceAdapterDeps) => createMarketplaceAdapter("claude", deps);
export const createCodexAdapter = (deps: MarketplaceAdapterDeps) => createMarketplaceAdapter("codex", deps);
