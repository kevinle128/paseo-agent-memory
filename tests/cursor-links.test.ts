import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolvePaths } from "../server/harness-paths";
import { sameFolder } from "../server/team-catalog";
import { createCursorAdapter } from "../server/tool-adapters";
import { syncTool, type ToolPlugin } from "../server/tool-flow";

let tmp = "";
afterEach(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true });
  tmp = "";
});

const HASH = "a".repeat(64);
const plugin = (name: string): ToolPlugin => ({
  name,
  real: "/nowhere",
  contentHash: HASH,
  modeHash: HASH,
  installedName: name,
  hasClaudeManifest: true,
  codexOnly: false,
  skills: [],
  hasCodexManifest: false,
  hasCodexParts: false,
  team: true,
});

describe("Cursor slots", () => {
  it("does not remove another plugin's folder when the slot's own entry is a link to it", async () => {
    tmp = await realpath(await mkdtemp(join(tmpdir(), "cursor-links-")));
    const home = join(tmp, "home");
    const paths = resolvePaths({ SHELL: "/bin/zsh" }, home);
    const root = join(home, ".cursor", "plugins", "local");
    await mkdir(join(root, "alpha"), { recursive: true });
    await writeFile(join(root, "alpha", "plugin.json"), "{}");
    await symlink(join(root, "alpha"), join(root, "zeta"));
    const adapter = createCursorAdapter({ paths });
    // The listing returns alpha first, so a match by resolved folder would take alpha for the slot zeta.
    const ordered = { ...adapter, list: async () => (await adapter.list()).sort((left, right) => left.slot.localeCompare(right.slot)) };
    const record = { pluginName: "zeta", installedName: "zeta", contentHash: HASH, treeHash: HASH };

    const result = await syncTool({ adapter: ordered, active: true, plugins: [], records: [record], unreadable: new Set(), force: true });

    expect((await readdir(root)).sort()).toEqual(["alpha", "zeta"]);
    expect((await lstat(join(root, "zeta"))).isSymbolicLink()).toBe(true);
    expect(result.conflicts.get("zeta")).toBe("zeta");
    expect(result.records).toEqual([record]);
  });

  it("does not take a link to another slot for the plugin's own copy when installing", async () => {
    tmp = await realpath(await mkdtemp(join(tmpdir(), "cursor-links-")));
    const home = join(tmp, "home");
    const paths = resolvePaths({ SHELL: "/bin/zsh" }, home);
    const root = join(home, ".cursor", "plugins", "local");
    await mkdir(join(root, "alpha"), { recursive: true });
    await symlink(join(root, "alpha"), join(root, "zeta"));
    const result = await syncTool({ adapter: createCursorAdapter({ paths }), active: true, plugins: [plugin("zeta")], records: [], unreadable: new Set(), force: true });
    expect(result.conflicts.get("zeta")).toBe("zeta");
    expect((await readdir(join(root, "alpha"))).length).toBe(0);
    expect((await lstat(join(root, "zeta"))).isSymbolicLink()).toBe(true);
  });

  it("does not take a link and the folder it points to for one entry", async () => {
    tmp = await realpath(await mkdtemp(join(tmpdir(), "cursor-links-")));
    await mkdir(join(tmp, "alpha"));
    await symlink(join(tmp, "alpha"), join(tmp, "zeta"));
    expect(await sameFolder(join(tmp, "alpha"), join(tmp, "zeta"))).toBe(false);
    expect(await sameFolder(join(tmp, "alpha"), join(tmp, "alpha"))).toBe(true);
  });
});
