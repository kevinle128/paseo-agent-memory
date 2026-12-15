import { lstat, mkdir, readdir, realpath, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { agyPluginsDir, cursorLocalPluginsDir, type Paths } from "./harness-paths";
import { ownParentInside } from "./own-parent";
import { replaceWithCopy } from "./replace-folder";
import { installedVersion, isStrictlyInside, readInstalledVersion } from "./local-tree";
import { sameFolder } from "./team-catalog";
import type { ToolAdapter, ToolCopy } from "./tool-flow";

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

export interface AgyAdapterDeps {
  paths: Paths;
  /** False when the `agy` command was not found. */
  available: boolean;
  /** Runs `agy plugin install <folder>` or `agy plugin uninstall <name>`. */
  run(argv: ["plugin", "install", string] | ["plugin", "uninstall", string]): Promise<void>;
}

/** Antigravity installs a plugin by copying its folder into `~/.gemini/config/plugins` under the name in its manifest. */
export function createAgyAdapter(deps: AgyAdapterDeps): ToolAdapter {
  const root = agyPluginsDir(deps.paths);
  return {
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
  };
}

export interface CursorAdapterDeps {
  paths: Paths;
}

/** Cursor rejects a plugin link that leaves `~/.cursor/plugins/local`, so a plugin is a copy of its folder. */
export function createCursorAdapter(deps: CursorAdapterDeps): ToolAdapter {
  const root = cursorLocalPluginsDir(deps.paths);
  return {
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
  };
}
