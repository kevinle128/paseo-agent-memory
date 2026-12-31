import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agyPluginsDir, agentMemoryPluginsDir, agentMemorySkillsDir, cursorLocalPluginsDir, resolvePaths, type Paths } from "../server/harness-paths";
import { installedVersion, loadLocalCatalog, readInstalledVersion } from "../server/local-tree";
import { hookFile, runsScript } from "../server/plugin-hook-files";
import type { ManagedToolPlugin } from "../server/store";
import { createAgyAdapter, createCursorAdapter, type FolderTool } from "../server/tool-adapters";
import { syncTool, type ToolAdapter } from "../server/tool-flow";

const beforeWrite = vi.hoisted(() => ({ run: async (_file: string) => {} }));
vi.mock("../server/harness-files", async (original) => {
  const real = await original<typeof import("../server/harness-files")>();
  return {
    ...real,
    writeAtomic: async (file: string, content: string) => {
      await beforeWrite.run(file);
      return real.writeAtomic(file, content);
    },
  };
});

let tmp = "";
let home = "";
let paths: Paths;

beforeEach(async () => {
  tmp = await realpath(await mkdtemp(join(tmpdir(), "plugin-hook-files-")));
  home = join(tmp, "home");
  paths = resolvePaths({ SHELL: "/bin/zsh" }, home);
  await mkdir(agentMemorySkillsDir(paths), { recursive: true });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  beforeWrite.run = async () => {};
  vi.restoreAllMocks();
  await rm(tmp, { recursive: true, force: true });
});

const exists = (target: string) => lstat(target).then(() => true, () => false);

async function writeAt(dir: string, rel: string, value: unknown): Promise<void> {
  await mkdir(join(dir, rel, ".."), { recursive: true });
  await writeFile(join(dir, rel), typeof value === "string" ? value : JSON.stringify(value));
}

const agyHooks = (name: string, script = "start") => ({
  [name]: {
    SessionStart: [{ type: "command", command: `node "${name}_DIR/hooks/${script}.js" --antigravity`, timeout: 15 }],
    PreInvocation: [{ type: "command", command: `node "${name}_DIR/hooks/prompt.js" --antigravity`, timeout: 15 }],
  },
});
const cursorHooks = (name: string, script = "start") => ({
  version: 1,
  hooks: {
    sessionStart: [{ command: `node "${name}_DIR/hooks/${script}.js"`, timeout: 15 }],
    beforeSubmitPrompt: [{ command: `node "${name}_DIR/hooks/prompt.js"`, timeout: 15 }],
  },
});

/** The shape of pengi: Claude hooks as a list, which Cursor ignores, and templates for the other two tools. */
async function teamPlugin(name = "pengi", files: Record<string, unknown> = {}): Promise<string> {
  const dir = join(agentMemoryPluginsDir(paths), name);
  await rm(dir, { recursive: true, force: true });
  const all: Record<string, unknown> = {
    "plugin.json": { name },
    ".claude-plugin/plugin.json": { name, version: "1.0.0", mcpServers: {}, hooks: ["./hooks/claude.json"] },
    "hooks/agy-hooks.json": agyHooks(name),
    "hooks/cursor-hooks.json": cursorHooks(name),
    "hooks/start.js": "start",
    "hooks/prompt.js": "prompt",
    ...files,
  };
  for (const [rel, value] of Object.entries(all)) if (value !== undefined) await writeAt(dir, rel, value);
  return dir;
}

const rootOf = (tool: FolderTool) => (tool === "agy" ? agyPluginsDir(paths) : cursorLocalPluginsDir(paths));
const copyOf = (tool: FolderTool, name = "pengi") => join(rootOf(tool), name);
const generated = (tool: FolderTool, name = "pengi") => join(copyOf(tool, name), tool === "agy" ? "hooks.json" : ".cursor-plugin/plugin.json");
const memberFile = (tool: FolderTool) => join(home, tool === "agy" ? ".gemini/config/hooks.json" : ".cursor/hooks.json");

/** The hook file that the app writes for the plugin of `teamPlugin`. */
function expected(tool: FolderTool, name = "pengi", events: ("start" | "prompt")[] = ["start", "prompt"]) {
  const at = tool === "agy" ? "." : "${CURSOR_PLUGIN_ROOT}";
  const agy = { start: "SessionStart", prompt: "PreInvocation" };
  const cursor = { start: "sessionStart", prompt: "beforeSubmitPrompt" };
  if (tool === "agy") return { [name]: Object.fromEntries(events.map((script) => [agy[script], [{ type: "command", command: `node "${at}/hooks/${script}.js" --antigravity`, timeout: 15 }]])) };
  return {
    name,
    version: "1.0.0",
    mcpServers: {},
    hooks: { version: 1, hooks: Object.fromEntries(events.map((script) => [cursor[script], [{ command: `node "${at}/hooks/${script}.js"`, timeout: 15 }]])) },
  };
}
const written = async (tool: FolderTool, name = "pengi") => JSON.parse(await readFile(generated(tool, name), "utf8")) as unknown;

/** The member's own hooks file, with one command at the event of the start script. */
async function memberRuns(tool: FolderTool, command: string): Promise<string> {
  const value =
    tool === "agy"
      ? { mine: { SessionStart: [{ type: "command", command }] } }
      : { version: 1, hooks: { sessionStart: [{ command }] } };
  const text = `${JSON.stringify(value, null, 4)}\n\n`;
  await writeAt(join(memberFile(tool), ".."), basename(memberFile(tool)), text);
  return text;
}

/** One tool with its real adapter, and the records that a pass keeps. */
function world(tool: FolderTool) {
  const installs: string[] = [];
  /** What `agy` adds to a plugin that it converts. */
  const agy = { converts: false };
  const adapter: ToolAdapter =
    tool === "agy"
      ? createAgyAdapter({
          paths,
          available: true,
          run: async (argv) => {
            if (argv[1] === "uninstall") return rm(join(rootOf(tool), argv[2]), { recursive: true, force: true });
            const target = join(rootOf(tool), basename(argv[2]));
            await cp(argv[2], target, { recursive: true });
            if (agy.converts) {
              await writeAt(target, "plugin.json", { name: basename(argv[2]) });
              await writeAt(target, "hooks.json", "made by agy");
            }
          },
        })
      : createCursorAdapter({ paths });
  const install = adapter.install.bind(adapter);
  adapter.install = async (plugin, existing) => {
    installs.push(plugin.name);
    await install(plugin, existing);
  };
  let records: ManagedToolPlugin[] = [];
  const pass = async (options: { force?: boolean; team?: boolean; uninstall?: boolean } = {}) => {
    const catalog = await loadLocalCatalog(agentMemorySkillsDir(paths), agentMemoryPluginsDir(paths));
    const result = await syncTool({
      adapter,
      active: true,
      plugins: options.uninstall ? [] : catalog.plugins.map((plugin) => ({ ...plugin, team: options.team ?? true })),
      records,
      unreadable: catalog.unreadablePlugins,
      force: options.force === true,
    });
    records = result.records;
    return result;
  };
  return { adapter, installs, agy, pass };
}

const TOOLS: FolderTool[] = ["agy", "cursor"];

describe.each(TOOLS)("the hook file of a team plugin in %s", (tool) => {
  it("is written at install and renewed at an update, and the member's own file keeps its bytes until and after uninstall", async () => {
    await teamPlugin();
    const mine = await memberRuns(tool, "echo mine");
    const w = world(tool);
    expect([...(await w.pass()).hooksOff]).toEqual([]);
    expect(await written(tool)).toEqual(expected(tool));
    expect(await readFile(memberFile(tool), "utf8")).toBe(mine);

    await teamPlugin("pengi", { "hooks/agy-hooks.json": agyHooks("pengi", "next"), "hooks/cursor-hooks.json": cursorHooks("pengi", "next"), "hooks/next.js": "next" });
    expect([...(await w.pass()).hooksOff]).toEqual([]);
    expect(await readFile(generated(tool), "utf8")).toContain("hooks/next.js");
    expect(await readFile(memberFile(tool), "utf8")).toBe(mine);

    await w.pass({ uninstall: true });
    expect(await exists(copyOf(tool))).toBe(false);
    expect(await readFile(memberFile(tool), "utf8")).toBe(mine);
  });

  it("is not written for a plugin that is not from the team", async () => {
    await teamPlugin();
    await world(tool).pass({ team: false });
    expect(await exists(copyOf(tool))).toBe(true);
    expect(await exists(generated(tool))).toBe(false);
  });

  it.each([
    ["changed", (copy: string) => writeFile(join(copy, "hooks", "start.js"), "edited")],
    ["missing", (copy: string) => unlink(join(copy, "hooks", "prompt.js"))],
    ["extra", (copy: string) => writeFile(join(copy, "hooks", "start"), "extra")],
    ["linked", async (copy: string) => {
      await unlink(join(copy, "hooks", "prompt.js"));
      await symlink("start.js", join(copy, "hooks", "prompt.js"));
    }],
  ])("is not written into a copy with a %s file", async (_kind, change) => {
    await teamPlugin();
    const w = world(tool);
    await w.pass();
    await unlink(generated(tool));
    await change(copyOf(tool));
    expect([...(await w.pass()).hooksOff]).toEqual(["pengi"]);
    expect(await exists(generated(tool))).toBe(false);
    expect(w.installs).toEqual(["pengi"]);
  });

  it.each([".DS_Store", "hooks/cached.pyc"])("comes by itself for a copy from before that only holds an extra %s", async (junk) => {
    await teamPlugin();
    const w = world(tool);
    await w.pass();
    await unlink(generated(tool));
    await writeFile(join(copyOf(tool), junk), "made by a program");
    expect([...(await w.pass()).hooksOff]).toEqual([]);
    expect(w.installs).toEqual(["pengi", "pengi"]);
    expect(await written(tool)).toEqual(expected(tool));
    expect(await exists(join(copyOf(tool), junk))).toBe(false);
  });

  it("is not written even for a moment into a copy that was edited before the pass", async () => {
    await teamPlugin();
    const w = world(tool);
    await w.pass();
    await unlink(generated(tool));
    await writeFile(join(copyOf(tool), "hooks", "start.js"), "edited");
    const writes: string[] = [];
    beforeWrite.run = async (file) => {
      writes.push(file);
    };
    expect([...(await w.pass()).hooksOff]).toEqual(["pengi"]);
    expect(writes).toEqual([]);
  });

  it("is not taken as written when it is a link to a file outside the copy with the same text", async () => {
    await teamPlugin();
    const w = world(tool);
    await w.pass();
    const outside = join(tmp, "outside.json");
    await writeFile(outside, await readFile(generated(tool), "utf8"));
    await unlink(generated(tool));
    await symlink(outside, generated(tool));
    expect([...(await w.pass()).hooksOff]).toEqual(["pengi"]);
    expect(await readFile(outside, "utf8")).toContain("start.js");
  });

  it("is taken out again when a file of the copy changes while it is written", async () => {
    await teamPlugin();
    const w = world(tool);
    beforeWrite.run = async () => {
      await writeFile(join(copyOf(tool), "hooks", "start.js"), "edited");
    };
    expect([...(await w.pass()).hooksOff]).toEqual(["pengi"]);
    expect(await exists(generated(tool))).toBe(false);
  });

  it("leaves out the hook that the member starts already, and adds it when the member takes their line out", async () => {
    await teamPlugin();
    const w = world(tool);
    await memberRuns(tool, `node "${join(copyOf(tool), "hooks", "start.js")}"`);
    expect([...(await w.pass()).hooksOff]).toEqual([]);
    expect(await written(tool)).toEqual(expected(tool, "pengi", ["prompt"]));

    await memberRuns(tool, "echo other");
    await w.pass();
    expect(await written(tool)).toEqual(expected(tool));

    await memberRuns(tool, `node '${join(agentMemoryPluginsDir(paths), "pengi", "hooks", "start.js")}' --flag`);
    await w.pass();
    expect(await written(tool)).toEqual(expected(tool, "pengi", ["prompt"]));
  });

  it("writes no file when the member starts each hook, and takes out the one it wrote before", async () => {
    await teamPlugin("pengi", {
      "hooks/agy-hooks.json": { pengi: { SessionStart: agyHooks("pengi").pengi!.SessionStart } },
      "hooks/cursor-hooks.json": { version: 1, hooks: { sessionStart: cursorHooks("pengi").hooks.sessionStart } },
    });
    const w = world(tool);
    await w.pass();
    expect(await exists(generated(tool))).toBe(true);
    await memberRuns(tool, `node "${join(copyOf(tool), "hooks", "start.js")}"`);
    expect([...(await w.pass()).hooksOff]).toEqual([]);
    expect(await exists(generated(tool))).toBe(false);
  });

  it("keeps the version that the tool reads, so the next pass installs and writes nothing", async () => {
    await teamPlugin();
    const w = world(tool);
    await w.pass();
    const before = (await stat(generated(tool))).mtimeMs;
    const catalog = await loadLocalCatalog(agentMemorySkillsDir(paths), agentMemoryPluginsDir(paths));
    expect(await readInstalledVersion(copyOf(tool))).toBe(installedVersion(catalog.plugins[0]!.versions!));
    await w.pass({ force: true });
    expect(w.installs).toEqual(["pengi"]);
    expect((await stat(generated(tool))).mtimeMs).toBe(before);
  });

  it("reports a broken template and leaves the plugin installed", async () => {
    for (const broken of ["{", "[]", '{"hooks": 1}', '{"pengi": {"SessionStart": "node x"}}']) {
      await teamPlugin("pengi", { "hooks/agy-hooks.json": broken, "hooks/cursor-hooks.json": broken });
      const result = await world(tool).pass();
      expect([...result.hooksOff], broken).toEqual(["pengi"]);
      expect([...result.installed], broken).toEqual(["pengi"]);
      expect(await exists(generated(tool)), broken).toBe(false);
      await rm(copyOf(tool), { recursive: true });
    }
  });

  it("has nothing to write for a plugin without a template, and takes a plugin name with a dash", async () => {
    await teamPlugin("plain", { "hooks/agy-hooks.json": undefined, "hooks/cursor-hooks.json": undefined });
    await teamPlugin("review-bot");
    expect([...(await world(tool).pass()).hooksOff]).toEqual([]);
    expect(await exists(generated(tool, "plain"))).toBe(false);
    expect(await written(tool, "review-bot")).toEqual(expected(tool, "review-bot"));
  });
});

describe("a plugin whose hooks the tool sets up itself", () => {
  const noFile = async (files: Record<string, unknown>, tool: FolderTool) => {
    await teamPlugin("pengi", files);
    const w = world(tool);
    const result = await w.pass();
    expect([...result.hooksOff]).toEqual([]);
    const team = join(agentMemoryPluginsDir(paths), "pengi", tool === "agy" ? "hooks.json" : ".cursor-plugin/plugin.json");
    expect(await readFile(generated(tool), "utf8").catch(() => null)).toBe(await readFile(team, "utf8").catch(() => null));
    await rm(copyOf(tool), { recursive: true, force: true });
  };

  it("gets no file in Cursor for hooks as a path or an object, the default hooks file, or a manifest of its own", async () => {
    const manifest = (hooks: unknown) => ({ name: "pengi", version: "1.0.0", ...(hooks === undefined ? {} : { hooks }) });
    await noFile({ ".claude-plugin/plugin.json": manifest("./hooks/claude.json") }, "cursor");
    await noFile({ ".claude-plugin/plugin.json": manifest({ sessionStart: [] }) }, "cursor");
    await noFile({ ".claude-plugin/plugin.json": manifest(undefined), "hooks/hooks.json": { hooks: {} } }, "cursor");
    await noFile({ ".claude-plugin/plugin.json": undefined, "plugin.json": manifest("./hooks/x.json") }, "cursor");
    await noFile({ ".cursor-plugin/plugin.json": { name: "pengi", version: "1.0.0" } }, "cursor");
  });

  it("gets a file in Cursor when the manifest has no hooks and there is no default hooks file", async () => {
    await teamPlugin("pengi", { ".claude-plugin/plugin.json": { name: "pengi", version: "1.0.0", mcpServers: {} } });
    await world("cursor").pass();
    expect(await written("cursor")).toEqual(expected("cursor"));
  });

  it("gets no file in Antigravity with a root hooks.json", async () => {
    await noFile({ "hooks.json": { own: {} } }, "agy");
  });

  it("is left as Antigravity converted it, without a comparison or a second install", async () => {
    await teamPlugin("pengi", { "plugin.json": undefined });
    const w = world("agy");
    w.agy.converts = true;
    expect([...(await w.pass()).hooksOff]).toEqual([]);
    expect([...(await w.pass({ force: true })).hooksOff]).toEqual([]);
    expect(w.installs).toEqual(["pengi"]);
    expect(await readFile(generated("agy"), "utf8")).toBe("made by agy");
  });
});

describe("a broken template in one tool", () => {
  it("does not touch the other tool", async () => {
    await teamPlugin("pengi", { "hooks/agy-hooks.json": "{" });
    expect([...(await world("agy").pass()).hooksOff]).toEqual(["pengi"]);
    expect([...(await world("cursor").pass()).hooksOff]).toEqual([]);
    expect(await written("cursor")).toEqual(expected("cursor"));
  });

  it("is also a template that is a link to outside the plugin", async () => {
    const dir = await teamPlugin();
    await writeAt(tmp, "outside.json", agyHooks("pengi"));
    await unlink(join(dir, "hooks", "agy-hooks.json"));
    await symlink(join(tmp, "outside.json"), join(dir, "hooks", "agy-hooks.json"));
    expect(await hookFile("agy", { name: "pengi", real: dir }, copyOf("agy"), paths)).toEqual({ state: "broken" });
  });
});

describe("whether a command of the member runs a script of the plugin", () => {
  async function folders() {
    const copy = join(home, "plugins", "pengi");
    const team = join(home, "team", "pengi");
    for (const root of [copy, team, `${copy}-old`, join(home, "plugins", "other")]) {
      await writeAt(root, "hooks/start.js", "start");
      await writeAt(root, "hooks/prompt.js", "prompt");
    }
    await symlink(join(copy, "hooks", "start.js"), join(home, "link.js"));
    return { copy, team, roots: [copy, team] };
  }
  const runs = (command: string, roots: string[]) => runsScript(command, "hooks/start.js", roots, home);

  it("is so for the script itself, a link to it, a path below the home folder and the team copy", async () => {
    const { copy, team, roots } = await folders();
    for (const command of [
      `node "${copy}/hooks/start.js"`,
      `node ${copy}/hooks/start.js --flag`,
      `node '${join(home, "link.js")}'`,
      `node ~/plugins/pengi/hooks/start.js`,
      `node "${copy}/hooks/../hooks/start.js"`,
      `node "${team}/hooks/start.js"`,
    ]) expect(await runs(command, roots), command).toBe(true);
  });

  it("is not so for a sibling folder, a way out of the folder, a path that is gone, another script or a relative path", async () => {
    const { copy, roots } = await folders();
    for (const command of [
      `node "${copy}-old/hooks/start.js"`,
      `node "${copy}/../other/hooks/start.js"`,
      `node "${copy}/hooks/gone.js"`,
      `node "${copy}/hooks/prompt.js"`,
      "node ./hooks/start.js",
      "echo hooks/start.js",
    ]) expect(await runs(command, roots), command).toBe(false);
  });

  it("is so for another letter case on a disk that ignores it", async () => {
    const { copy, roots } = await folders();
    const other = `${copy}/HOOKS/Start.js`;
    if (!(await exists(other))) return;
    expect(await runs(`node "${other}"`, roots)).toBe(true);
  });

  it("settles backslashes and the letter case of a Windows drive", async () => {
    const files = ["C:\\Users\\an\\.cursor\\plugins\\local\\pengi\\hooks\\start.js"];
    const io = {
      path: win32,
      // As Windows does it: the one spelling of a file that is there.
      realpath: async (file: string) => {
        const found = [...files, "C:\\Users\\an\\.cursor\\plugins\\local\\pengi"].find((known) => known.toLowerCase() === win32.normalize(file).toLowerCase());
        if (!found) throw new Error("ENOENT");
        return found;
      },
    };
    const root = "C:\\Users\\an\\.cursor\\plugins\\local\\pengi";
    for (const command of [`node "c:\\users\\an\\.cursor\\plugins\\local\\pengi\\hooks\\start.js"`, `node "C:/Users/an/.cursor/plugins/local/pengi/hooks/start.js"`, "node ~/.cursor/plugins/local/pengi/hooks/start.js"]) {
      expect(await runsScript(command, "hooks/start.js", [root], "C:\\Users\\an", io), command).toBe(true);
    }
    expect(await runsScript(`node "D:\\pengi\\hooks\\start.js"`, "hooks/start.js", [root], "C:\\Users\\an", io)).toBe(false);
  });
});
