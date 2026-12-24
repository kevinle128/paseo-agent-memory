import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detectPlugins, type DetectPluginsDeps } from "../server/detected-plugins";
import { agyPluginsDir, cursorLocalPluginsDir, MARKETPLACE_NAME, resolvePaths } from "../server/harness-paths";
import { detectCodexPlugins } from "../server/provider-marketplace";
import type { ManagedFile } from "../server/store";
import { findToolPlugin, listToolPlugins } from "../server/tool-adapters";

let tmp = "";
let home = "";

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  tmp = await realpath(await mkdtemp(join(tmpdir(), "detected-plugins-")));
  home = join(tmp, "home");
  await mkdir(home, { recursive: true });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(tmp, { recursive: true, force: true });
});

const paths = () => resolvePaths({ PATH: "" }, home);

async function plugin(root: string, name: string, version?: string): Promise<string> {
  const dir = join(root, name);
  await mkdir(join(dir, ".claude-plugin"), { recursive: true });
  await writeFile(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name, ...(version ? { version } : {}) }));
  return dir;
}

const record = (pluginName: string, installedName?: string) => ({ pluginName, ...(installedName ? { installedName } : {}), contentHash: "a".repeat(64) });
const teamItem = (name: string) => ({ kind: "plugin" as const, name, teamId: "team-a", itemId: `item-${name}`, version: 1, contentHash: "a".repeat(64) });

function managed(extra: Partial<ManagedFile> = {}): ManagedFile {
  return { version: 1, symlinks: [], agyPlugins: [], cursorPlugins: [], claudePlugins: [], codexPlugins: [], catalogItems: [], ...extra };
}

const deps = (extra: Partial<DetectPluginsDeps> = {}): DetectPluginsDeps => ({
  paths: paths(),
  claudePlugins: async () => [],
  codexPlugins: async () => [],
  readManaged: async () => null,
  ...extra,
});

describe("listToolPlugins", () => {
  it("lists the plugin folders of Cursor and Antigravity with their version", async () => {
    await plugin(cursorLocalPluginsDir(paths()), "notes", "1.2.0");
    await plugin(agyPluginsDir(paths()), "release");
    expect((await listToolPlugins(paths(), "cursor")).map(({ slot, version }) => ({ slot, version }))).toEqual([{ slot: "notes", version: "1.2.0" }]);
    expect((await listToolPlugins(paths(), "agy")).map(({ slot, version }) => ({ slot, version }))).toEqual([{ slot: "release", version: "" }]);
  });

  it("gives no rows for a tool without a plugin folder", async () => {
    expect(await listToolPlugins(paths(), "cursor")).toEqual([]);
    expect(await listToolPlugins(paths(), "agy")).toEqual([]);
  });

  it("leaves out a file and an entry that resolves outside the tool's plugin folder", async () => {
    const root = cursorLocalPluginsDir(paths());
    await plugin(root, "kept");
    await writeFile(join(root, "a-file"), "x");
    const outside = await plugin(join(tmp, "elsewhere"), "away");
    await symlink(outside, join(root, "away"));
    await symlink(join(root, "missing"), join(root, "dangling"));
    expect((await listToolPlugins(paths(), "cursor")).map((row) => row.slot)).toEqual(["kept"]);
  });
});

describe("findToolPlugin", () => {
  it("finds only a slot the tool lists, inside its plugin folder", async () => {
    const root = cursorLocalPluginsDir(paths());
    const dir = await plugin(root, "kept");
    await plugin(agyPluginsDir(paths()), "only-agy");
    const outside = await plugin(join(tmp, "elsewhere"), "away");
    await symlink(outside, join(root, "away"));
    await mkdir(join(root, "kept", "skills"), { recursive: true });

    expect(await findToolPlugin(paths(), "cursor", "kept")).toMatchObject({ slot: "kept", dir });
    // Not listed by this tool, a path, a way up, an absolute form, and a link that leaves the folder.
    for (const slot of ["only-agy", "absent", "kept/skills", "kept\\skills", "..", "../../elsewhere/away", outside, "away", ".", ""]) {
      expect(await findToolPlugin(paths(), "cursor", slot), slot).toBeUndefined();
    }
  });
});

describe("detectPlugins", () => {
  const claude = (name: string, marketplace: string) => ({ key: `${name}@${marketplace}`, name, marketplace, version: "2.0.0", installReal: join(tmp, name), scope: "user" });

  it("gives one row per plugin and tool, with no folder on it", async () => {
    await plugin(cursorLocalPluginsDir(paths()), "notes", "0.1.0");
    await plugin(agyPluginsDir(paths()), "release", "4.0.0");
    await mkdir(join(home, ".claude", "plugins"), { recursive: true });
    await writeFile(join(home, ".claude", "plugins", "known_marketplaces.json"), JSON.stringify({ market: { source: { source: "github", repo: "acme/tools" } } }));
    const result = await detectPlugins(
      deps({
        claudePlugins: async () => [claude("figma", "market"), claude("unknown-source", "gone")],
        codexPlugins: async () => [{ name: "warp", marketplace: "codex-warp", version: "1.0.0", source: { kind: "github", repo: "acme/warp" }, dir: join(tmp, "warp") }],
      }),
    );
    expect(result.plugins).toEqual([
      { tool: "claude", name: "figma", version: "2.0.0", source: { kind: "github", repo: "acme/tools" }, choice: { claudePlugin: "figma@market" } },
      { tool: "claude", name: "unknown-source", version: "2.0.0", source: null, choice: { claudePlugin: "unknown-source@gone" } },
      { tool: "codex", name: "warp", version: "1.0.0", source: { kind: "github", repo: "acme/warp" }, choice: { codexMarketplace: "codex-warp", codexPlugin: "warp" } },
      { tool: "cursor", name: "notes", version: "0.1.0", source: { kind: "local" }, choice: { tool: "cursor", slot: "notes" } },
      { tool: "agy", name: "release", version: "4.0.0", source: { kind: "local" }, choice: { tool: "agy", slot: "release" } },
    ]);
    expect(result.emptyTools).toEqual([]);
    expect(JSON.stringify(result)).not.toContain(tmp);
  });

  it("offers no choice for a plugin installed from the team marketplace, and passes on why a Codex row is off", async () => {
    const result = await detectPlugins(
      deps({
        claudePlugins: async () => [claude("studio", MARKETPLACE_NAME)],
        codexPlugins: async () => [
          { name: "studio", marketplace: MARKETPLACE_NAME, version: "1.0.0", source: { kind: "team" } },
          { name: "warp", marketplace: "codex-warp", version: "1.0.0", source: null, blocked: { reason: "no_folder" } },
        ],
      }),
    );
    expect(result.plugins).toEqual([
      { tool: "claude", name: "studio", version: "2.0.0", source: { kind: "team" } },
      { tool: "codex", name: "studio", version: "1.0.0", source: { kind: "team" } },
      { tool: "codex", name: "warp", version: "1.0.0", source: null, blocked: { reason: "no_folder" } },
    ]);
  });

  it("leaves out the Cursor and Antigravity copies installed from the team, and names a tool that has none left", async () => {
    await plugin(cursorLocalPluginsDir(paths()), "studio");
    await plugin(cursorLocalPluginsDir(paths()), "hand-made");
    await plugin(agyPluginsDir(paths()), "studio-agy");
    const file = managed({
      // A record without a team item is a plugin the member put in ~/.agent-memory: it did not come from the team.
      cursorPlugins: [record("studio"), record("hand-made")],
      agyPlugins: [record("studio", "studio-agy")],
      catalogItems: [teamItem("studio")],
    });
    const result = await detectPlugins(deps({ readManaged: async () => file }));
    expect(result.plugins.map((row) => `${row.tool}:${row.name}`)).toEqual(["cursor:hand-made"]);
    expect(result.emptyTools).toEqual(["agy"]);
  });

  it("names Cursor and Antigravity when they have no plugin folder", async () => {
    expect(await detectPlugins(deps())).toEqual({ plugins: [], emptyTools: ["cursor", "agy"] });
  });

  it("keeps the rows of the other tools when Codex cannot be listed", async () => {
    await plugin(cursorLocalPluginsDir(paths()), "notes");
    const result = await detectPlugins(
      deps({
        codexPlugins: async () => {
          throw new Error(`failed at ${tmp}`);
        },
      }),
    );
    expect(result.plugins.map((row) => row.name)).toEqual(["notes"]);
    expect(vi.mocked(console.error).mock.calls.join("\n")).not.toContain(tmp);
  });

  it("keeps the Codex rows of the other marketplaces when one cannot be listed", async () => {
    const run = async (argv: string[]) => {
      if (argv[1] === "marketplace") return JSON.stringify({ marketplaces: [{ name: "first" }, { name: "second" }, { name: "third" }] });
      const name = argv[argv.indexOf("-m") + 1]!;
      if (name === "second") throw new Error(`failed at ${tmp}`);
      return JSON.stringify({ installed: [{ pluginId: `from-${name}@${name}`, name: `from-${name}`, marketplaceName: name, version: "1.0.0", enabled: true }] });
    };

    const result = await detectPlugins(deps({ codexPlugins: () => detectCodexPlugins(run, home) }));

    expect(result.plugins.map((row) => `${row.tool}:${row.name}`)).toEqual(["codex:from-first", "codex:from-third"]);
  });
});
