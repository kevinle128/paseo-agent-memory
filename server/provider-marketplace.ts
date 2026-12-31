import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import nativePath, { dirname, isAbsolute, join, resolve, type PlatformPath } from "node:path";
import { z } from "zod";
import type { CodexRepair, CodexRepairResult, CodexSourceProblem, CodexUnavailable, PluginBlock, PluginSource } from "../shared/plugins";
import { gitSource } from "./claude-plugins";
import { codexUnavailableFrom, describeCodexSource, repairFailure, type BrokenCodexSource, type ConfiguredCodexSource } from "./codex-source-problems";
import { changeCodexConfig, dropTrust, headerName, setTrust, splitSections, unescapeToml, type HooksList, type HooksListAnswer } from "./codex-hooks";
import { MARKETPLACE_NAME } from "./harness-paths";
import { CODEX_MANIFEST, copyDifference, hashTree, installedVersion, isStrictlyInside, MANIFEST_FILES, PYTHON_GENERATED, readVersions } from "./local-tree";
import { replaceWithCopy } from "./replace-folder";
import { sameFolder } from "./team-catalog";
import type { HooksOffReason, ToolAdapter, ToolCopy, ToolPlugin } from "./tool-flow";
import type { WorkQueue } from "./work-queue";

export type ProviderTool = "claude" | "codex";

/** Runs the tool CLI with these arguments and returns what it printed on stdout. Rejects on a non-zero exit. */
export type ProviderRun = (argv: string[]) => Promise<string>;

export interface ProviderPlugin {
  name: string;
  /** The folder under `~/.agent-memory` that the marketplace copy is made from: the plugin, or the held team version. */
  real: string;
  contentHash: string;
  modeHash: string;
}

interface MarketplaceInput {
  tool: ProviderTool;
  root: string;
  /** Intact team plugins this tool installs from the marketplace. */
  eligible: readonly ProviderPlugin[];
  /** Plugins that the pass may not touch: their folder stays as it is, and so does their entry in the list. */
  kept: readonly string[];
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
// `marketplaceSource` is read only to tell the kind of a source that cannot be listed.
const CodexMarketplace = z.object({ name: z.string(), root: z.string().optional(), marketplaceSource: z.unknown().optional() });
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

const manifestFile = (tool: ProviderTool) => join(tool === "claude" ? ".claude-plugin" : join(".agents", "plugins"), "marketplace.json");

function manifestText(tool: ProviderTool, names: readonly string[]): string {
  if (tool === "claude") {
    return JSON.stringify(
      {
        name: MARKETPLACE_NAME,
        owner: { name: "Agent-Memory" },
        description: "Team plugins that Agent-Memory installs. Do not edit: Agent-Memory rewrites this file.",
        plugins: names.map((name) => ({ name, source: `./plugins/${name}` })),
      },
      null,
      2,
    );
  }
  return JSON.stringify(
    {
      name: MARKETPLACE_NAME,
      interface: { displayName: "Agent-Memory team" },
      plugins: names.map((name) => ({
        name,
        source: { source: "local", path: `./plugins/${name}` },
        policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
      })),
    },
    null,
    2,
  );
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

/** True when `entry` is the folder of one of `names` under `dir`, in the same or another spelling. */
async function isFolderOf(dir: string, entry: string, names: readonly string[]): Promise<boolean> {
  if (names.includes(entry)) return true;
  for (const name of names) if (await sameFolder(join(dir, entry), join(dir, name))) return true;
  return false;
}

/**
 * Makes the marketplace folder list `eligible`: one folder per plugin, a copy of the managed plugin, and the
 * manifest the tool reads. A link would not do: Claude Code refuses the paths inside a plugin that resolve
 * outside the marketplace folder, which would drop the hooks. The folder is owned by Agent-Memory, so an entry
 * that is neither wanted nor kept is removed. A kept folder is listed as it is. Returns the listed names.
 */
async function writeMarketplace(input: MarketplaceInput): Promise<string[]> {
  const { root, tool, eligible } = input;
  const pluginsDir = join(root, "plugins");
  // Every folder this function writes in or removes from is checked first: none may be reached through a link.
  const guarded = async (target: string) => {
    if (!(await input.guard(target))) throw new Error("marketplace folder is reached through a link");
  };
  const target = join(root, manifestFile(tool));
  await guarded(join(pluginsDir, "probe"));
  await guarded(target);
  await mkdir(pluginsDir, { recursive: true });
  for (const plugin of eligible) {
    const dest = join(pluginsDir, plugin.name);
    await guarded(dest);
    if (!(await copyIsCurrent(dest, plugin, input.platform))) await replaceWithCopy(plugin.real, dest);
  }
  const wanted = eligible.map((plugin) => plugin.name);
  const listed = [...wanted];
  for (const entry of await readdir(pluginsDir)) {
    if (await isFolderOf(pluginsDir, entry, wanted)) continue;
    const dest = join(pluginsDir, entry);
    if (!(await isFolderOf(pluginsDir, entry, input.kept))) await rm(dest, { recursive: true, force: true });
    // The tool follows what the list names, so a link there is not named.
    else if ((await lstat(dest)).isDirectory()) listed.push(entry);
  }
  // In the order of the catalog, so a plugin that goes from wanted to kept leaves the same bytes.
  listed.sort((left, right) => left.localeCompare(right));
  const text = manifestText(tool, listed);
  if ((await readIfExists(target)) === `${text}\n`) return listed;
  await mkdir(dirname(target), { recursive: true });
  const temp = `${target}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(temp, `${text}\n`);
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
  return listed;
}

function splitId(id: string): { name: string; marketplace: string } {
  const at = id.lastIndexOf("@");
  return at === -1 ? { name: id, marketplace: "" } : { name: id.slice(0, at), marketplace: id.slice(at + 1) };
}

/** The marketplace is registered with the tool once. A registration that points elsewhere is replaced. */
async function register(input: Pick<MarketplaceInput, "tool" | "root">, run: ProviderRun, folders: CodexFolders): Promise<void> {
  const { tool, root } = input;
  if (tool === "claude") {
    const listed = rows(ClaudeMarketplace, JSON.parse(await run(["plugin", "marketplace", "list", "--json"])));
    const ours = listed.find((entry) => entry.name === MARKETPLACE_NAME);
    // `add` also points an existing registration at the new folder.
    if (!(await isSameDirectory(ours?.path, root))) await run(["plugin", "marketplace", "add", "--json", root]);
    return;
  }
  const { listed } = await teamMarketplaces(run, folders);
  const ours = listed.find((entry) => entry.name === MARKETPLACE_NAME);
  if (ours && (await isSameDirectory(ours.root, root))) return;
  // Codex refuses to add a name that is registered from another folder.
  if (ours) await run(["plugin", "marketplace", "remove", "--json", MARKETPLACE_NAME]);
  await run(["plugin", "marketplace", "add", "--json", root]);
}

interface CodexSources {
  listed: z.infer<typeof CodexMarketplace>[];
  /** Empty when Codex listed the marketplaces itself. */
  broken: BrokenCodexSource[];
  /** What `marketplace list` failed with, when `listed` comes from config.toml. */
  failure?: unknown;
}

/** `marketplace list` says "failed to load marketplace(s)" and `plugin list` "... configured marketplace snapshot(s)". */
const BROKEN_HEAD = /failed to load (?:configured )?marketplace/;
const BROKEN_LINE = /^- `(.*?)` at (.*?): (.*)$/;
/** The table of one marketplace: one key after `marketplaces.`, bare or in quotes. A longer key is a sub-table. */
const MARKETPLACE_TABLE = /^marketplaces\s*\.\s*(?:([A-Za-z0-9_-]+)|"((?:[^"\\]|\\.)*)"|'([^']*)')$/;
const TOML_STRING = /^(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*(?:#.*)?$/;
const PLUGIN_TABLE = /^plugins\s*\.\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')$/;

function brokenSources(failure: unknown): BrokenCodexSource[] {
  const stderr = field(failure, "stderr");
  if (typeof stderr !== "string" || !BROKEN_HEAD.test(stderr)) return [];
  return stderr.split("\n").flatMap((line) => {
    const match = BROKEN_LINE.exec(line.trimEnd());
    return match ? [{ name: match[1]!, path: match[2]!, reason: match[3]! }] : [];
  });
}

/** The `[marketplaces.*]` tables of config.toml. Only `source_type` and `source` are read. */
function configuredSources(text: string): Map<string, ConfiguredCodexSource> {
  const found = new Map<string, ConfiguredCodexSource>();
  for (const section of splitSections(text)) {
    const key = MARKETPLACE_TABLE.exec(headerName(section));
    if (!key) continue;
    const name = key[1] ?? (key[2] !== undefined ? unescapeToml(key[2]) : key[3]!);
    const values = new Map<string, string>();
    let unreadable = false;
    for (const line of section.lines) {
      const assigned = /^\s*(source_type|source)\s*=\s*(.*?)\s*$/.exec(line);
      // The first value counts: the lines under a header that is not recognized follow those of this table.
      if (!assigned || values.has(assigned[1]!)) continue;
      const quoted = TOML_STRING.exec(assigned[2]!);
      if (!quoted) {
        unreadable = true;
        break;
      }
      values.set(assigned[1]!, quoted[1] !== undefined ? unescapeToml(quoted[1]) : quoted[2]!);
    }
    found.set(name, { type: values.get("source_type"), source: values.get("source"), unreadable });
  }
  return found;
}

/** The marketplaces of config.toml without the ones in `skip`. Empty when one of the others cannot be read. */
function configuredMarketplaces(tables: ReadonlyMap<string, ConfiguredCodexSource>, codexHome: string, skip: ReadonlySet<string>): z.infer<typeof CodexMarketplace>[] {
  const found: z.infer<typeof CodexMarketplace>[] = [];
  for (const [name, { type, source, unreadable }] of tables) {
    if (skip.has(name)) continue;
    if (unreadable) return [];
    // Codex keeps its own clone of a git marketplace here.
    const root = type === "git" ? join(codexHome, ".tmp", "marketplaces", name) : type === "local" ? source : undefined;
    if (root !== undefined) found.push({ name, root });
  }
  return found;
}

/** The names of the plugins installed from `marketplace`: only the names of the `[plugins.*]` tables are read. */
function installedNames(text: string, marketplace: string): string[] {
  return splitSections(text)
    .flatMap((section) => {
      const key = PLUGIN_TABLE.exec(headerName(section));
      if (!key) return [];
      const id = splitId(key[1] !== undefined ? unescapeToml(key[1]) : key[2]!);
      return id.marketplace === marketplace ? [id.name] : [];
    })
    .sort();
}

/** config.toml as text, empty when it cannot be read. The read error and the text stay out of the log. */
const readConfig = (codexHome: string) => readFile(join(codexHome, "config.toml"), "utf8").catch(() => "");

/**
 * The marketplace file of the home folder. Codex lists it, with the home folder as its root, and config.toml has no
 * table for it. Null when it is missing, cannot be read or names none, or when Codex reports it as broken.
 */
async function homeMarketplace(home: string, broken: readonly BrokenCodexSource[]): Promise<z.infer<typeof CodexMarketplace> | null> {
  const file = join(home, ".agents", "plugins", "marketplace.json");
  try {
    const name = field(JSON.parse(await readFile(file, "utf8")), "name");
    // Codex can report the file by its path as given, or with links resolved.
    const paths = [file, await realpath(file)];
    if (typeof name !== "string" || broken.some((source) => source.name === name || paths.includes(source.path))) return null;
    return { name, root: home };
  } catch {
    // The text of the file and the error stay out of the log: both can quote it.
    return null;
  }
}

/** Where marketplaces are read from when the command cannot list them. */
interface CodexFolders {
  codexHome?: string;
  /** The home folder of the person. */
  home?: string;
}

/**
 * The configured marketplaces. One that Codex cannot load makes `marketplace list` fail for all of them. The others
 * are then read from config.toml in `codexHome` and from the marketplace file in `home`, and there can be none.
 * A failure that names no broken marketplace is thrown.
 */
async function codexMarketplaces(run: ProviderRun, { codexHome, home }: CodexFolders): Promise<CodexSources> {
  try {
    return { listed: rows(CodexMarketplace, field(JSON.parse(await run(["plugin", "marketplace", "list", "--json"])), "marketplaces")), broken: [] };
  } catch (failure) {
    const broken = brokenSources(failure);
    if (!codexHome || broken.length === 0) throw failure;
    const configured = configuredMarketplaces(configuredSources(await readConfig(codexHome)), codexHome, new Set(broken.map((source) => source.name)));
    const own = home ? await homeMarketplace(home, broken) : null;
    // A name is asked once: two rows of one marketplace would list each plugin twice.
    const listed = own && !configured.some((row) => row.name === own.name) ? [own, ...configured] : configured;
    return { listed, broken, failure };
  }
}

/** The marketplaces for the team sync, which does not act on a list that it could not read: one without our own. */
async function teamMarketplaces(run: ProviderRun, folders: CodexFolders): Promise<CodexSources> {
  const sources = await codexMarketplaces(run, folders);
  if (sources.broken.length > 0 && !sources.listed.some((row) => row.name === MARKETPLACE_NAME)) throw sources.failure;
  return sources;
}

/**
 * What `codex plugin list` gives as installed for the named marketplaces. A list that fails throws. For a caller
 * that passes `onFailed`, the marketplace is left out instead, unless `onFailed` throws.
 */
async function codexInstalled(run: ProviderRun, names: readonly string[], onFailed?: (marketplace: string, error: unknown) => void): Promise<z.infer<typeof CodexPlugin>[]> {
  // An unfiltered `codex plugin list` also asks OpenAI for its remote marketplace and can wait without end.
  // Each configured marketplace is listed from disk, so a plugin of the remote marketplace is not seen.
  const installed: unknown[] = [];
  for (const name of names) {
    try {
      const listed = field(JSON.parse(await run(["plugin", "list", "--json", "-m", name])), "installed");
      if (!Array.isArray(listed)) throw new Error("not a list");
      installed.push(...listed);
    } catch (error) {
      if (!onFailed) throw error;
      onFailed(name, error);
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

/** A name that can be an argument of a command: it cannot be read as an option or as a path. */
const SAFE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

/** The home folder as given and with its links resolved: Codex can name a path in either form. */
const homeForms = async (home: string): Promise<string[]> => [home, await realOrResolved(home)];

/** The line of `name` in what `plugin list` failed with. Codex names the marketplace file of the home folder by its path. */
function failureOf(name: string, root: string | undefined, error: unknown, homes: readonly string[]): BrokenCodexSource {
  const files = root !== undefined && homes.includes(root) ? homes.map((home) => join(home, ".agents", "plugins", "marketplace.json")) : [];
  const line = brokenSources(error).find((source) => source.name === name || files.includes(source.path));
  return { name, path: line?.path ?? "", reason: line?.reason ?? "" };
}

/**
 * A source as the list of Codex gives it, for a list that worked: no file is read then. A configured marketplace is
 * listed with the type of its address, and the marketplace file of the home folder with that folder as its root.
 */
function fromList(source: BrokenCodexSource, row: CodexSources["listed"][number] | undefined, homes: readonly string[]) {
  const type = field(row?.marketplaceSource, "sourceType");
  const root = row?.root;
  const configured = root !== undefined && (type === "local" || type === "git") ? { type, source: root, unreadable: false } : undefined;
  const isHomeSource = row !== undefined && row.marketplaceSource === undefined && root !== undefined && homes.includes(root);
  // When the list does not say what the source is, the reason is shown as unknown.
  const known = configured !== undefined || isHomeSource || source.name === MARKETPLACE_NAME;
  // The place is the one that the failure names; without one, the folder that the list gave.
  return { source: { name: source.name, path: source.path || (root ?? ""), reason: known ? source.reason : "" }, configured, isHomeSource, plugins: [], copy: root };
}

/**
 * The broken sources as the upload form shows them. config.toml is read for their kind and installed plugins only
 * when `marketplace list` failed.
 */
async function describeSources(failed: readonly BrokenCodexSource[], { listed, failure }: CodexSources, { codexHome, home }: Required<CodexFolders>): Promise<CodexSourceProblem[]> {
  const homes = await homeForms(home);
  const text = failure === undefined ? null : await readConfig(codexHome);
  const tables = configuredSources(text ?? "");
  return failed.map((source) => {
    const row = listed.find((entry) => entry.name === source.name);
    const facts =
      text === null
        ? fromList(source, row, homes)
        : {
            source,
            configured: tables.get(source.name),
            // A marketplace whose root is the home folder, and that config.toml does not name, is the home file.
            isHomeSource: !tables.has(source.name) && row?.root !== undefined && homes.includes(row.root),
            plugins: installedNames(text, source.name),
          };
    const problem = describeCodexSource(facts.source, { ...facts, homes, codexHome });
    // A repair takes the name as an argument, so nothing is offered for a name that cannot be one.
    if (problem.actions.length === 0 || SAFE_NAME.test(source.name)) return problem;
    const { folder: _folder, plugins: _plugins, ...shown } = problem;
    return { ...shown, actions: [] };
  });
}

/** What could not be listed, for the upload form. */
export interface CodexProblems {
  sources: CodexSourceProblem[];
  unavailable?: CodexUnavailable;
}

/**
 * The installed Codex plugins with their source and folder. A marketplace that cannot be listed is left out, so
 * that it does not hide the others, and is given to `report`. With `marketplace`, only that one is asked and its
 * failure throws: a preview and a publish resolve a row again and take the folder from the new answer.
 */
export async function detectCodexPlugins(run: ProviderRun, home: string, marketplace?: string, codexHome?: string, report?: (problems: CodexProblems) => void): Promise<CodexDetected[]> {
  const out: CodexDetected[] = [];
  const settings = codexHome ?? join(home, ".codex");
  let sources: CodexSources;
  try {
    sources = await codexMarketplaces(run, { codexHome, home });
  } catch (error) {
    report?.({ sources: [], unavailable: codexUnavailableFrom(error, settings, await homeForms(home)) });
    throw error;
  }
  const { listed, broken } = sources;
  const roots = new Map(listed.map((row) => [row.name, row.root]));
  const failed = new Map(broken.map((source) => [source.name, source]));
  // The name and the error stay out of the log.
  const leaveOut = () => console.error("codex plugin list of a marketplace failed");
  const homes = await homeForms(home);
  const skip = (name: string, error: unknown) => {
    leaveOut();
    failed.set(name, failureOf(name, roots.get(name), error, homes));
  };
  if (marketplace === undefined && broken.length > 0) leaveOut();
  const installed =
    marketplace === undefined
      ? await codexInstalled(run, listed.map((entry) => entry.name), skip)
      : await codexInstalled(run, [marketplace]);
  if (report && failed.size > 0) {
    const none = listed.every((row) => failed.has(row.name));
    report({
      sources: await describeSources([...failed.values()], sources, { codexHome: settings, home }),
      ...(none ? { unavailable: { reason: "sources" as const } } : {}),
    });
  }
  for (const row of installed) {
    const base = { name: row.name, marketplace: row.marketplaceName, version: row.version ?? "" };
    // A plugin of the Agent-Memory marketplace came from the team.
    if (row.marketplaceName === MARKETPLACE_NAME) out.push({ ...base, source: { kind: "team" } });
    else out.push({ ...base, source: codexSource(row.marketplaceSource, row.marketplaceName), ...(await codexFolder(row.source, base.version, roots.get(row.marketplaceName), home)) });
  }
  return out;
}

/** Whether Codex has our marketplace. config.toml is read only when `marketplace list` failed. */
async function teamRegistered({ listed, failure }: CodexSources, codexHome: string): Promise<boolean> {
  if (failure === undefined) return listed.some((row) => row.name === MARKETPLACE_NAME);
  return configuredSources(await readConfig(codexHome)).has(MARKETPLACE_NAME);
}

/**
 * Runs the repair of one broken source. The list is read again first: the command runs only when the form would
 * offer this action for the source now. The team source can also be added when it is not registered at all.
 */
export async function repairCodexSource(run: ProviderRun, folders: Required<CodexFolders> & { root: string }, action: CodexRepair, name: string): Promise<CodexRepairResult> {
  const refused = { ok: false, code: "refused" } as const;
  if (!SAFE_NAME.test(name)) return refused;
  // Set when a command was started: a failure before that changed nothing.
  let started = false;
  // Set while our marketplace is not registered.
  let absent = false;
  try {
    const sources = await codexMarketplaces(run, folders);
    absent = action === "register" && name === MARKETPLACE_NAME && !(await teamRegistered(sources, folders.codexHome));
    if (!absent) {
      let source = sources.broken.find((entry) => entry.name === name);
      const row = sources.listed.find((entry) => entry.name === name);
      if (!source && row) {
        const homes = await homeForms(folders.home);
        await codexInstalled(run, [name], (_, error) => {
          source = failureOf(name, row.root, error, homes);
        });
      }
      if (!source || !(await describeSources([source], sources, folders))[0]!.actions.includes(action)) return refused;
    }
    started = true;
    if (action !== "register") await run(["plugin", "marketplace", action, "--json", name]);
    else {
      // The two commands of `register`, which cannot be called here: it lists first, and the team source is broken.
      if (!absent) await run(["plugin", "marketplace", "remove", "--json", name]);
      absent = true;
      await run(["plugin", "marketplace", "add", "--json", folders.root]);
    }
    return { ok: true };
  } catch (error) {
    // The name and the error stay out of the log.
    console.error("codex marketplace repair failed");
    if (started && action === "register") {
      // The list is read again. When it cannot be, what the commands did says whether the source is still there.
      const registered = await codexMarketplaces(run, folders).then((again) => teamRegistered(again, folders.codexHome), () => !absent);
      if (!registered) return { ok: false, code: "unregistered" };
    }
    return { ok: false, code: action === "upgrade" ? repairFailure(error) : "failed" };
  }
}

/** `incomplete`: a marketplace other than ours could not be listed, so a plugin of it may be missing from `rows`. */
async function listInstalled(tool: ProviderTool, run: ProviderRun, folders: CodexFolders): Promise<{ rows: Installed[]; incomplete: boolean }> {
  if (tool === "claude") {
    const out = JSON.parse(await run(["plugin", "list", "--json"])) as unknown;
    const listed = rows(ClaudePlugin, out).map((row) => ({ id: row.id, ...splitId(row.id), enabled: row.enabled, scope: row.scope, ...(row.version ? { version: row.version } : {}) }));
    return { rows: listed, incomplete: false };
  }
  let incomplete = false;
  // The name and the error stay out of the log.
  const leftOut = () => {
    incomplete = true;
    console.error("codex plugin list of another marketplace failed");
  };
  const { listed, broken } = await teamMarketplaces(run, folders);
  if (broken.length > 0) leftOut();
  const skipOther = (marketplace: string, error: unknown) => {
    // Only our own list is needed to keep the team copy current.
    if (marketplace === MARKETPLACE_NAME) throw error;
    leftOut();
  };
  const found = (await codexInstalled(run, listed.map((entry) => entry.name), skipOther)).map((row) => ({
    id: row.pluginId,
    name: row.name,
    marketplace: row.marketplaceName,
    enabled: row.enabled,
    scope: "user",
    ...(row.version ? { version: row.version } : {}),
  }));
  return { rows: found, incomplete };
}

/** What the Codex adapter needs to trust the hooks of its team plugins. */
export interface CodexHooksDeps {
  /** Every hook that Codex loads. */
  list: HooksList;
  /** Held for each read-change-write of config.toml that the app makes. */
  queue: WorkQueue;
  /** True when a folder of the team plugin cache is not reached through a link. */
  guard: (target: string) => Promise<boolean>;
}

type CodexTrust = CodexHooksDeps & { codexHome: string; platform: NodeJS.Platform };
type Listed = Exclude<HooksListAnswer, string>;

/** Where Codex keeps its copies of the plugins of our marketplace: `<name>/<version>`. */
const teamCache = (codexHome: string) => join(codexHome, "plugins", "cache", MARKETPLACE_NAME);

/** The hooks of one plugin that the person did not switch off. */
const hooksOf = (answer: Listed, id: string) => answer.hooks.filter((hook) => hook.pluginId === id && hook.enabled !== false);
const allTrusted = (hooks: Listed["hooks"]) => hooks.every((hook) => hook.status === "trusted");

/** The first folder below `pluginDir` on the way to `file`, or null when the file is not in such a folder. */
export function versionFolder(pluginDir: string, file: string, path: PlatformPath = nativePath): string | null {
  const inside = path.relative(pluginDir, file);
  const parts = inside.split(path.sep);
  return parts.length > 1 && parts[0] !== ".." && !path.isAbsolute(inside) ? parts[0]! : null;
}

/** The installed copy that holds every hook file that Codex names for the plugin, or null when they name no one copy. */
async function installedCopy(codexHome: string, name: string, hooks: Listed["hooks"]): Promise<string | null> {
  const pluginDir = join(teamCache(codexHome), name);
  try {
    const base = await realpath(pluginDir);
    const found = new Set<string | null>();
    for (const hook of hooks) found.add(hook.sourcePath ? versionFolder(base, await realpath(hook.sourcePath)) : null);
    const [version] = found;
    return found.size === 1 && version ? join(pluginDir, version) : null;
  } catch {
    return null;
  }
}

/**
 * False only for a plugin with nothing hook-like: no manifest has a `hooks` key, and no entry at the root is named
 * `hooks` or `hooks.json`. This is wider than the two places that Codex reads. What cannot be read counts as hook-like.
 */
async function hookLike(root: string): Promise<boolean> {
  try {
    if ((await readdir(root)).some((name) => /^hooks(\.json)?$/i.test(name))) return true;
    for (const rel of MANIFEST_FILES) {
      const text = await readIfExists(join(root, rel));
      if (text !== null && field(JSON.parse(text), "hooks") !== undefined) return true;
    }
    return false;
  } catch {
    return true;
  }
}

/** Writes the trust of the hooks that `answer` lists for `id`, then asks Codex whether it runs them. If not, it is taken back. */
async function writeTrust(list: HooksList, config: string, id: string, answer: Listed): Promise<HooksOffReason | null> {
  const values = new Map(hooksOf(answer, id).map((hook) => [hook.key, hook.hash]));
  const written = await changeCodexConfig(config, (text) => [...values].reduce((out, [key, hash]) => setTrust(out, key, hash), text));
  const check = await list().catch(() => "no_answer" as const);
  if (typeof check !== "string") {
    const newError = check.errors > answer.errors || (check.errorMessages ?? []).some((message) => !(answer.errorMessages ?? []).includes(message));
    const hooks = hooksOf(check, id);
    if (!newError && hooks.length === values.size && hooks.every((hook) => hook.status === "trusted" && hook.hash === values.get(hook.key))) return null;
  }
  // The former text goes back only over our own write: what another program wrote since stays.
  await changeCodexConfig(config, (text) => (text === written.after ? written.before : dropTrust(text, (key, value) => values.get(key)?.split("/").includes(value) === true)));
  return "failed";
}

/**
 * Trusts the hooks of one team plugin, or says why not. A trust value names the exact content that Codex will run, so
 * it is written only for a copy that holds the team content both before and after Codex is asked for the hashes. A
 * copy that changes later gets no hook run, because the value no longer fits it.
 */
async function trustPlugin(trust: CodexTrust, plugin: ToolPlugin, first: Listed): Promise<HooksOffReason | null> {
  const id = pluginId(plugin.name);
  const listed = hooksOf(first, id);
  if (allTrusted(listed)) return null;
  const copy = await installedCopy(trust.codexHome, plugin.name, listed);
  const difference = async () => (copy !== null && (await trust.guard(join(copy, "probe"))) ? copyDifference(copy, plugin, trust.platform) : "copy_differs");
  const before = await difference();
  if (before) return before;
  const second = await trust.list();
  if (typeof second === "string") return "failed";
  const after = await difference();
  if (after) return after;
  const hooks = hooksOf(second, id);
  if (hooks.length > 0 && allTrusted(hooks)) return null;
  // The hashes count only for the copy that was compared.
  if ((await installedCopy(trust.codexHome, plugin.name, hooks)) !== copy) return "copy_differs";
  return trust.queue(() => writeTrust(trust.list, join(trust.codexHome, "config.toml"), id, second));
}

/**
 * What each installed team copy holds. Codex stops a hook for a change of any file except a Python cache file, and
 * config.toml does not move then.
 */
async function copiesStamp(cache: string, platform: NodeJS.Platform): Promise<string> {
  const names = (dir: string) => readdir(dir).then((entries) => entries.sort(), () => [] as string[]);
  const seen: string[] = [];
  for (const name of await names(cache)) {
    for (const version of await names(join(cache, name))) {
      const hashed = await realpath(join(cache, name, version))
        .then((dir) => hashTree(dir, platform, (rel) => PYTHON_GENERATED.test(rel)))
        .catch(() => null);
      seen.push(`${name}/${version}:${hashed?.ok ? hashed.modeHash : (hashed?.reason ?? "gone")}`);
    }
  }
  return seen.join("|");
}

export interface MarketplaceAdapterDeps {
  /** Null when the command was not found. */
  run: ProviderRun | null;
  /** Codex only: its home folder. config.toml is read there when the command cannot list the marketplaces. */
  codexHome?: string;
  /** Codex only: the home folder of the person, whose marketplace file is read in the same case. */
  home?: string;
  root: string;
  guard: (target: string) => Promise<boolean>;
  platform: NodeJS.Platform;
  /** The files the tool keeps its plugin state in. A change made by hand moves one of them. */
  stateFiles: readonly string[];
  /** True when the folders the tool keeps its plugin state in are real folders, not reached through a link. */
  stateGuard: () => Promise<boolean>;
  /** Codex only: left out, the hooks of a plugin are not trusted. */
  codexHooks?: CodexHooksDeps;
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
  /** The plugins that `open` named in the marketplace file. */
  let written = new Set<string>();
  const codexHome = tool === "codex" ? deps.codexHome : undefined;
  const trust: CodexTrust | undefined = codexHome && deps.codexHooks ? { ...deps.codexHooks, codexHome, platform: deps.platform } : undefined;
  return {
    id: tool,
    // Only a team plugin goes through the marketplace: a plugin of ~/.agent-memory that the user wrote is not published to the tool.
    supports: (plugin) => plugin.team && (tool === "claude" ? plugin.hasClaudeManifest || plugin.skills.length > 0 : plugin.hasCodexManifest),
    ...(tool === "codex"
      ? { unsupportedCode: (plugin: ToolPlugin) => (plugin.hasCodexParts && !plugin.hasCodexManifest ? ("codex_manifest_missing" as const) : null) }
      : {}),
    async open(wanted, kept) {
      if (!run) return "cli_missing";
      // The commands below write the tool's own folders: they do not run when those lie behind a link.
      if (!(await deps.stateGuard())) throw new Error("tool folder is reached through a link");
      written = new Set(await writeMarketplace({ tool, root: deps.root, eligible: wanted, kept, guard: deps.guard, platform: deps.platform }));
      await register({ tool, root: deps.root }, run, deps);
      return "ready";
    },
    async list() {
      const out: ToolCopy[] = [];
      const listed = await listInstalled(tool, need(), deps);
      incomplete = listed.incomplete;
      for (const row of listed.rows) {
        if (row.scope !== "user") continue; // A copy in another scope is not the user-scope install, so the install is made.
        const version = row.version ? { version: row.version } : {};
        if (row.marketplace === MARKETPLACE_NAME) out.push({ slot: row.id, name: row.name, ours: true, ...(row.enabled ? {} : { disabled: true }), ...version });
        // A copy that is switched off is still an install of the plugin: it would run next to the team copy once it is switched on.
        else if (row.marketplace !== "skills-dir") out.push({ slot: row.id, name: row.name, foreign: true });
      }
      if (codexHome) {
        // Codex leaves out an installed plugin that the marketplace file does not name, as an uninstalled one is not.
        // Its table is still there, so it is listed from that and can be removed. A wanted plugin is never added here:
        // one that Codex leaves out has lost its copy and is installed again. A file that cannot be read fails the list.
        for (const name of installedNames((await readIfExists(join(codexHome, "config.toml"))) ?? "", MARKETPLACE_NAME)) {
          const slot = pluginId(name);
          if (!written.has(name) && !out.some((copy) => copy.slot === slot)) out.push({ slot, name, ours: true });
        }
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
      // The trust goes first: when it cannot, the remove fails and is tried again. A hook switched off stays off.
      if (trust && splitId(copy.slot).marketplace === MARKETPLACE_NAME) {
        const prefix = `${copy.slot}:`;
        await trust.queue(() => changeCodexConfig(join(trust.codexHome, "config.toml"), (text) => dropTrust(text, (key) => key.startsWith(prefix))));
      }
      // Claude Code deletes the plugin's data folder on uninstall unless told to keep it. Codex keeps its data folder.
      if (tool === "claude") await need()(["plugin", "uninstall", "--json", "-s", "user", "--keep-data", copy.slot]);
      else await need()(["plugin", "remove", "--json", copy.slot]);
    },
    causeOf(error) {
      if (tool === "codex") {
        const unavailable = codexUnavailableFrom(error, deps.codexHome ?? "", []);
        // The file name only: the card shows no folder.
        if (unavailable.reason === "settings") {
          const { place, line } = unavailable;
          return { reason: "settings", file: place.split(/[\\/]/).pop()!, ...(line !== undefined ? { line } : {}) };
        }
      }
      const code = (error as { code?: unknown } | null | undefined)?.code;
      return code === "spawn" || code === "timeout" ? { reason: code } : undefined;
    },
    where: (slot) => slot,
    stamp: codexHome
      ? async () => `${await stateStamp(deps.stateFiles)}|${await copiesStamp(teamCache(codexHome), deps.platform)}`
      : () => stateStamp(deps.stateFiles),
    ...(trust
      ? {
          async turnOnHooks(plugins: readonly ToolPlugin[]) {
            const off = new Map<string, HooksOffReason>();
            // Codex is not asked about a plugin without hooks: its missing answer would call the hooks of that one off.
            const hooked: ToolPlugin[] = [];
            for (const plugin of plugins) if (await hookLike(plugin.real)) hooked.push(plugin);
            if (hooked.length === 0) return off;
            const first = await trust.list();
            for (const plugin of hooked) {
              const reason = typeof first === "string" ? "failed" : await trustPlugin(trust, plugin, first);
              if (reason) off.set(plugin.name, reason);
            }
            return off;
          },
        }
      : {}),
    // The skills stand in for a plugin the tool cannot install: Claude Code takes the whole folder when it has a manifest.
    fallbackLinks: (plugin) =>
      tool === "claude" && plugin.hasClaudeManifest ? [{ name: plugin.name, source: plugin.real }] : plugin.skills.map((skill) => ({ name: skill.name, source: skill.real })),
  };
}

export const createClaudeAdapter = (deps: MarketplaceAdapterDeps) => createMarketplaceAdapter("claude", deps);
export const createCodexAdapter = (deps: MarketplaceAdapterDeps) => createMarketplaceAdapter("codex", deps);
