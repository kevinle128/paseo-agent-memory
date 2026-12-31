import { lstat, mkdir, readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeAtomic } from "./harness-files";
import { agyPluginsDir, cursorLocalPluginsDir, type Paths } from "./harness-paths";
import { ownParentInside } from "./own-parent";
import { replaceWithCopy } from "./replace-folder";
import { copyDifference, installedVersion, isStrictlyInside, readInstalledVersion } from "./local-tree";
import { HOOK_FILE, hookFile } from "./plugin-hook-files";
import { sameFolder } from "./team-catalog";
import type { HooksOffReason, ToolAdapter, ToolCopy, ToolPlugin } from "./tool-flow";

export type FolderTool = "cursor" | "agy";

/** One plugin in the plugin folder of Cursor or Antigravity. `dir` stays on the daemon host. */
export interface ToolFolderPlugin {
  slot: string;
  /** Empty when no manifest names one. */
  version: string;
  dir: string;
}

async function entriesOf(root: string): Promise<ToolCopy[]> {
  try {
    const names = (await readdir(root)).filter((name) => !name.startsWith("."));
    return await Promise.all(
      names.map(async (name) => {
        const version = await readInstalledVersion(join(root, name));
        return { slot: name, name, ...(version ? { version } : {}) };
      }),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function exists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch {
    return false;
  }
}

/** True when `entry` is a link that resolves to a folder inside `root`: that folder is another entry, not this one. */
async function linksToOtherSlot(root: string, entry: string): Promise<boolean> {
  try {
    if (!(await lstat(entry)).isSymbolicLink()) return false;
    return isStrictlyInside(await realpath(root), await realpath(entry));
  } catch {
    // A link that points nowhere is removed as a link.
    return false;
  }
}

/**
 * The plugin folders a tool holds, as its adapter lists them. An entry that is not a folder, or that resolves
 * outside the tool's plugin folder, is not one: an upload reads only inside that folder.
 */
export async function listToolPlugins(paths: Paths, tool: FolderTool): Promise<ToolFolderPlugin[]> {
  const root = tool === "cursor" ? cursorLocalPluginsDir(paths) : agyPluginsDir(paths);
  const found: ToolFolderPlugin[] = [];
  for (const { slot, version } of await entriesOf(root)) {
    try {
      const dir = await realpath(join(root, slot));
      if (!isStrictlyInside(await realpath(root), dir) || !(await stat(dir)).isDirectory()) continue;
      found.push({ slot, version: version ?? "", dir });
    } catch {
      // A link that points nowhere holds no plugin.
    }
  }
  return found.sort((a, b) => a.slot.localeCompare(b.slot));
}

/** The listed plugin with exactly this slot. A path or a way up names no listed entry. */
export async function findToolPlugin(paths: Paths, tool: FolderTool, slot: string): Promise<ToolFolderPlugin | undefined> {
  return (await listToolPlugins(paths, tool)).find((row) => row.slot === slot);
}

const isLink = (target: string) => lstat(target).then((info) => info.isSymbolicLink(), () => false);

/**
 * Writes into the copy of one plugin the hook file that the tool loads from there, or says why not. A file is written
 * only into a copy that holds the team content, and it goes again when the copy does not hold it after the write.
 */
async function writeHookFile(tool: FolderTool, adapter: Pick<ToolAdapter, "slot" | "guard">, plugin: ToolPlugin, paths: Paths, platform: NodeJS.Platform): Promise<HooksOffReason | null> {
  const root = tool === "cursor" ? cursorLocalPluginsDir(paths) : agyPluginsDir(paths);
  const slot = adapter.slot(plugin);
  const copy = join(root, slot);
  const name = HOOK_FILE[tool];
  const target = join(copy, name);
  const file = await hookFile(tool, plugin, copy, paths);
  if (file.state === "theirs") return null;
  if (file.state === "broken") return "failed";
  const held = await readFile(target, "utf8").catch(() => null);
  // Without a text there is to be no file: the one that an earlier pass wrote goes.
  if (held === null && file.text === null) return null;
  // No part of the way to the file is a link, so nothing is written or removed through one, and a file that is
  // read through a link is not taken as the one written here, even when its text matches now.
  if (!(await adapter.guard(slot)) || !(await ownParentInside(target, root, true, paths)) || (await isLink(target))) return "copy_differs";
  if (held === file.text) return null;
  if (file.text === null) {
    await rm(target, { force: true });
    return null;
  }
  const difference = () => copyDifference(copy, plugin, platform, name);
  const before = await difference();
  if (before) return before;
  await writeAtomic(target, file.text);
  const after = await difference();
  if (after) await rm(target, { force: true });
  return after;
}

/**
 * The hook files of the plugins of a tool that keeps each plugin as a folder. The tool replaces the whole folder at an
 * install, so a file is written again after each one, and it goes with the folder at an uninstall.
 */
async function writeHookFiles(tool: FolderTool, adapter: Pick<ToolAdapter, "slot" | "guard">, plugins: readonly ToolPlugin[], paths: Paths, platform: NodeJS.Platform): Promise<Map<string, HooksOffReason>> {
  const off = new Map<string, HooksOffReason>();
  for (const plugin of plugins) {
    const reason = await writeHookFile(tool, adapter, plugin, paths, platform);
    if (reason) off.set(plugin.name, reason);
  }
  return off;
}

export interface AgyAdapterDeps {
  paths: Paths;
  platform?: NodeJS.Platform;
  /** False when the `agy` command was not found. */
  available: boolean;
  /** Runs `agy plugin install <folder>` or `agy plugin uninstall <name>`. */
  run(argv: ["plugin", "install", string] | ["plugin", "uninstall", string]): Promise<void>;
}

/** Antigravity installs a plugin by copying its folder into `~/.gemini/config/plugins` under the name in its manifest. */
export function createAgyAdapter(deps: AgyAdapterDeps): ToolAdapter {
  const root = agyPluginsDir(deps.paths);
  const adapter: ToolAdapter = {
    id: "agy",
    // A plugin that has only a Codex manifest is not an Antigravity plugin.
    supports: (plugin) => !plugin.codexOnly,
    open: async () => (deps.available ? "ready" : "cli_missing"),
    list: () => entriesOf(root),
    expectedVersion: (plugin) => installedVersion(plugin.versions ?? {}),
    slot: (plugin) => plugin.installedName,
    sameSlot: (left, right) => sameFolder(join(root, left), join(root, right)),
    // A parent that does not exist yet is fine: the tool creates its own folder.
    guard: async (slot) => dirname(join(root, slot)) === root && (await ownParentInside(join(root, slot), root, true, deps.paths)),
    async install(plugin, existing) {
      // An installed copy is uninstalled first, so a file edited there, or dropped from the plugin, does not stay.
      if (existing) await deps.run(["plugin", "uninstall", plugin.installedName]).catch(() => undefined);
      await deps.run(["plugin", "install", plugin.real]);
    },
    async remove(copy) {
      // The tool's own step. A copy that the command does not know, but that is already gone, is removed.
      try {
        await deps.run(["plugin", "uninstall", copy.slot]);
      } catch (error) {
        if (await exists(join(root, copy.slot))) throw error;
      }
    },
    where: (slot) => join(root, slot),
    turnOnHooks: (plugins) => writeHookFiles("agy", adapter, plugins, deps.paths, deps.platform ?? process.platform),
  };
  return adapter;
}

export interface CursorAdapterDeps {
  paths: Paths;
  platform?: NodeJS.Platform;
}

/** Cursor rejects a plugin link that leaves `~/.cursor/plugins/local`, so a plugin is a copy of its folder. */
export function createCursorAdapter(deps: CursorAdapterDeps): ToolAdapter {
  const root = cursorLocalPluginsDir(deps.paths);
  const adapter: ToolAdapter = {
    id: "cursor",
    supports: (plugin) => !plugin.codexOnly,
    async open() {
      await mkdir(root, { recursive: true }).catch(() => undefined);
      return "ready";
    },
    list: () => entriesOf(root),
    expectedVersion: (plugin) => installedVersion(plugin.versions ?? {}),
    slot: (plugin) => plugin.name,
    sameSlot: (left, right) => sameFolder(join(root, left), join(root, right)),
    // The entry of another slot, reached through a link here, is not this slot's to replace or remove.
    guard: async (slot) => (await ownParentInside(join(root, slot), root, false, deps.paths)) && !(await linksToOtherSlot(root, join(root, slot))),
    install: (plugin) => replaceWithCopy(plugin.real, join(root, plugin.name)),
    replacesInPlace: true,
    // A link is removed as a link: its target is not touched.
    remove: (copy) => rm(join(root, copy.slot), { recursive: true, force: true }),
    where: (slot) => join(root, slot),
    turnOnHooks: (plugins) => writeHookFiles("cursor", adapter, plugins, deps.paths, deps.platform ?? process.platform),
  };
  return adapter;
}
