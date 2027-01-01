import { lstat, readFile, realpath } from "node:fs/promises";
import nativePath, { join, type PlatformPath } from "node:path";
import { agentMemoryPluginsDir, cursorDir, type Paths } from "./harness-paths";
import { isStrictlyInside, type LocalPlugin } from "./local-tree";
import type { FolderTool } from "./tool-adapters";

/** Where a plugin ships the hooks of each tool. `<plugin name>_DIR` in a command stands for the folder of the plugin. */
const TEMPLATE = { agy: "hooks/agy-hooks.json", cursor: "hooks/cursor-hooks.json" } as const;
/** The file of the installed copy that the app writes. */
export const HOOK_FILE = { agy: "hooks.json", cursor: ".cursor-plugin/plugin.json" } as const;
/** The folder of the plugin, as a command names it: Antigravity starts a hook of a plugin there, Cursor puts the path in. */
const PLUGIN_DIR = { agy: ".", cursor: "${CURSOR_PLUGIN_ROOT}" } as const;

/**
 * `theirs`: there is nothing for the app to write, because the tool sets up the hooks itself or the plugin ships none
 * for it. `broken`: the hooks of the plugin cannot be read. `ours` without a text: the member starts each of them already.
 */
export type HookFile = { state: "theirs" } | { state: "broken" } | { state: "ours"; text: string | null };

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);
const present = (root: string, rel: string) => lstat(join(root, rel)).then(() => true, () => false);

/** A JSON file of the plugin: undefined when it is not there, null when it is no regular file inside or no JSON. */
async function readPluginJson(root: string, rel: string): Promise<unknown> {
  const file = join(root, rel);
  try {
    if (!(await lstat(file)).isFile() || !isStrictlyInside(await realpath(root), await realpath(file))) return null;
    return JSON.parse(await readFile(file, "utf8")) as unknown;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : null;
  }
}

/** The manifest that Cursor reads for a plugin without one of its own. */
async function cursorManifest(root: string): Promise<unknown> {
  const claude = await readPluginJson(root, ".claude-plugin/plugin.json");
  return claude === undefined ? readPluginJson(root, "plugin.json") : claude;
}

/** True when the tool sets up the hooks of this plugin without the app. */
async function toolSetsUpHooks(tool: FolderTool, root: string): Promise<boolean> {
  if (tool === "agy") {
    if (await present(root, "hooks.json")) return true;
    // Antigravity converts a plugin that has none of these manifests, and its hooks with it.
    for (const rel of ["plugin.json", ".antigravity-plugin/plugin.json", ".gemini-plugin/plugin.json"]) if (await present(root, rel)) return false;
    return true;
  }
  if (await present(root, ".cursor-plugin/plugin.json")) return true;
  const manifest = await cursorManifest(root);
  // Without any of the manifests that Cursor reads there is none to copy.
  if (manifest === undefined) return true;
  if (!isObject(manifest)) return false;
  const { hooks } = manifest;
  return typeof hooks === "string" || isObject(hooks) || (hooks === undefined && (await present(root, "hooks/hooks.json")));
}

/**
 * Changes each command of a template in place; a hook for which `change` gives null goes. Antigravity keeps its events
 * in named groups, Cursor in `hooks`, and a tool event nests its commands one level down. Returns how many hooks stay,
 * or null when the file has another form.
 */
async function changeHooks(tool: FolderTool, file: unknown, change: (event: string, command: string) => Promise<string | null>): Promise<number | null> {
  if (!isObject(file)) return null;
  let kept = 0;
  const changed = async (event: string, entries: unknown): Promise<unknown[] | null> => {
    if (!Array.isArray(entries)) return null;
    const out: unknown[] = [];
    for (const entry of entries) {
      if (!isObject(entry)) return null;
      if (entry.hooks !== undefined) {
        const nested = await changed(event, entry.hooks);
        if (!nested) return null;
        if (nested.length > 0) out.push({ ...entry, hooks: nested });
        continue;
      }
      const { command } = entry;
      if (command !== undefined && typeof command !== "string") return null;
      const next = command === undefined ? undefined : await change(event, command);
      if (next === null) continue;
      kept++;
      out.push(next === undefined ? entry : { ...entry, command: next });
    }
    return out;
  };
  for (const events of tool === "agy" ? Object.values(file) : [file.hooks]) {
    if (!isObject(events)) return null;
    for (const [event, entries] of Object.entries(events)) {
      // The switch of an Antigravity group, not an event.
      if (tool === "agy" && event === "enabled") continue;
      const out = await changed(event, entries);
      if (!out) return null;
      if (out.length > 0) events[event] = out;
      else delete events[event];
    }
  }
  return kept;
}

/** Each command of the member's own hooks file, by event. A file that is missing or cannot be parsed holds none. */
async function memberCommands(tool: FolderTool, paths: Paths): Promise<Map<string, string[]>> {
  const file = tool === "agy" ? join(paths.home, ".gemini", "config", "hooks.json") : join(cursorDir(paths), "hooks.json");
  const found = new Map<string, string[]>();
  let parsed: unknown;
  try {
    parsed = JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, ""));
  } catch {
    return found;
  }
  const commands = (value: unknown): string[] => {
    if (Array.isArray(value)) return value.flatMap(commands);
    if (!isObject(value)) return [];
    return [...(typeof value.command === "string" ? [value.command] : []), ...commands(value.hooks)];
  };
  if (!isObject(parsed)) return found;
  for (const events of tool === "agy" ? Object.values(parsed) : [parsed.hooks]) {
    if (!isObject(events)) continue;
    for (const [event, entries] of Object.entries(events)) found.set(event, [...(found.get(event) ?? []), ...commands(entries)]);
  }
  return found;
}

/** The quoted and the bare words of a command. */
const wordsOf = (command: string) => [...command.matchAll(/"([^"]*)"|'([^']*)'|([^\s"']+)/g)].map((match) => match[1] ?? match[2] ?? match[3]!);

/**
 * True when `command` names the file at `script` of one of the plugin folders `roots`, as an absolute path or below
 * `~/`. `realpath` settles `..`, links, drive letters and letter case. A path that is not there runs nothing.
 */
export async function runsScript(
  command: string,
  script: string,
  roots: readonly string[],
  home: string,
  io: { path: PlatformPath; realpath: (file: string) => Promise<string> } = { path: nativePath, realpath },
): Promise<boolean> {
  const real = (file: string) => io.realpath(file).catch(() => null);
  for (const word of wordsOf(command)) {
    const file = word.startsWith("~/") ? io.path.join(home, word.slice(2)) : word;
    if (!io.path.isAbsolute(file)) continue;
    const named = await real(file);
    if (named === null) continue;
    for (const root of roots) {
      const rootReal = await real(root);
      if (rootReal !== null && named.startsWith(rootReal + io.path.sep) && named === (await real(io.path.join(rootReal, script)))) return true;
    }
  }
  return false;
}

/**
 * The hook file of `tool` for the copy at `copy`, made from the team plugin. A hook that the member's own hooks file
 * already runs, at the same event, from this copy, from the team plugin or from its folder in the catalog, is left
 * out: it would run twice.
 */
export async function hookFile(tool: FolderTool, plugin: Pick<LocalPlugin, "name" | "real">, copy: string, paths: Paths): Promise<HookFile> {
  if (await toolSetsUpHooks(tool, plugin.real)) return { state: "theirs" };
  const template = await readPluginJson(plugin.real, TEMPLATE[tool]);
  if (template === undefined) return { state: "theirs" };
  const member = await memberCommands(tool, paths);
  const folder = `${plugin.name}_DIR`;
  // While the member edits the plugin, the team plugin is a held copy, and a hook of the member still names the folder.
  const roots = [copy, plugin.real, join(agentMemoryPluginsDir(paths), plugin.name)];
  const kept = await changeHooks(tool, template, async (event, command) => {
    const script = wordsOf(command).find((word) => word.startsWith(`${folder}/`))?.slice(folder.length + 1);
    for (const own of script === undefined ? [] : (member.get(event) ?? [])) {
      if (await runsScript(own, script!, roots, paths.home)) return null;
    }
    return command.replaceAll(folder, PLUGIN_DIR[tool]);
  });
  if (kept === null) return { state: "broken" };
  if (kept === 0) return { state: "ours", text: null };
  if (tool === "agy") return { state: "ours", text: `${JSON.stringify(template, null, 2)}\n` };
  const manifest = await cursorManifest(plugin.real);
  if (!isObject(manifest)) return { state: "broken" };
  return { state: "ours", text: `${JSON.stringify({ ...manifest, hooks: template }, null, 2)}\n` };
}
