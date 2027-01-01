import { appendFile, chmod, cp, lstat, mkdir, mkdtemp, readFile, readlink, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createManagedHome, type ManagedHomeDeps, type ProviderCliRunner } from "../server/managed-home";
import { detectCodexPlugins, versionFolder } from "../server/provider-marketplace";
import { agentMemoryPluginsDir, agentMemorySkillsDir, MARKETPLACE_NAME, providerMarketplaceDir, resolvePaths } from "../server/harness-paths";
import { codexHookCommand, settleCodexHooks, type HooksList, type HooksListAnswer } from "../server/codex-hooks";
import { loadLocalCatalog } from "../server/local-tree";
import { ownParentInside } from "../server/own-parent";
import type { ManagedToolPlugin } from "../server/store";
import { syncTool } from "../server/tool-flow";
import { createWorkQueue } from "../server/work-queue";
import { createCodexAdapter } from "../server/provider-marketplace";
import { createStore } from "../server/store";
import { fakeClaude, fakeCodex } from "./fake-tools";
import { sealTree } from "./seal-tree";

let tmp = "";

afterEach(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true });
  tmp = "";
});

async function writeJson(dir: string, rel: string, value: unknown): Promise<void> {
  await mkdir(join(dir, rel, ".."), { recursive: true });
  await writeFile(join(dir, rel), JSON.stringify(value));
}

async function fixture(options: { claude?: ReturnType<typeof fakeClaude>; codex?: ReturnType<typeof fakeCodex>; codexFor?: (configFile: string) => ReturnType<typeof fakeCodex>; seedConfig?: string } = {}) {
  tmp = await realpath(await mkdtemp(join(tmpdir(), "provider-marketplace-")));
  const home = join(tmp, "home");
  const codexHome = join(home, "codex-home");
  const storeDir = join(tmp, "store");
  await mkdir(storeDir, { recursive: true });
  await mkdir(codexHome, { recursive: true });
  const paths = resolvePaths({ SHELL: "/bin/zsh", CODEX_HOME: codexHome }, home);
  const store = createStore(storeDir);
  const configFile = join(codexHome, "config.toml");
  if (options.seedConfig) await writeFile(configFile, options.seedConfig);
  const codexFake = options.codexFor?.(configFile) ?? options.codex;
  const homeApi = (extra: Partial<ManagedHomeDeps> = {}) =>
    createManagedHome({
      store,
      paths,
      env: { PATH: join(tmp, "no-such-bin") },
      systemDirs: [],
      detect: async () => ["claude", "codex"],
      ...(options.claude ? { runClaude: options.claude.run } : {}),
      ...(codexFake ? { runCodex: codexFake.run, listCodexHooks: codexFake.listHooks } : {}),
      ...extra,
    });
  return { home, codexHome, configFile, paths, store, storeDir, homeApi, reconcile: () => homeApi().reconcile() };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** A team plugin with both manifests and one skill. */
async function teamPlugin(f: Fixture, name: string, body = "body-1", codexManifest = true): Promise<string> {
  const dir = join(f.home, ".agent-memory", "plugins", name);
  await mkdir(join(dir, "skills", "child"), { recursive: true });
  await writeFile(join(dir, "skills", "child", "SKILL.md"), body);
  await writeJson(dir, ".claude-plugin/plugin.json", { name, version: "1.0.0" });
  if (codexManifest) await writeJson(dir, ".codex-plugin/plugin.json", { name, version: "1.0.0" });
  return dir;
}

/** Marks the listed plugin folders as an intact team install, as a pull does. */
async function ownByTeam(f: Fixture, ...names: string[]): Promise<void> {
  const previous = await f.store.readManaged();
  const catalogItems = [];
  for (const name of names) {
    catalogItems.push({
      kind: "plugin" as const,
      name,
      teamId: "team-a",
      itemId: `item-${name}`,
      version: 1,
      ...(await sealTree(join(f.home, ".agent-memory", "plugins", name))),
    });
  }
  await f.store.writeManaged({
    version: 1,
    symlinks: previous?.symlinks ?? [],
    agyPlugins: [],
    cursorPlugins: [],
    claudePlugins: previous?.claudePlugins ?? [],
    codexPlugins: previous?.codexPlugins ?? [],
    catalogItems,
  });
}

const exists = (target: string) => lstat(target).then(() => true, () => false);
const ID = `pengi@${MARKETPLACE_NAME}`;

describe("provider marketplaces", () => {
  it("registers the marketplace once, installs the plugin and links nothing", async () => {
    const claude = fakeClaude();
    const codex = fakeCodex();
    const f = await fixture({ claude, codex });
    const dir = await teamPlugin(f, "pengi");
    await ownByTeam(f, "pengi");
    const claudeRoot = join(f.home, ".agent-memory", "marketplaces", "claude");
    const codexRoot = join(f.home, ".agent-memory", "marketplaces", "codex");

    const report = await f.reconcile();

    expect(report.limitations).toEqual([]);
    expect(report.delivered).toEqual(
      expect.arrayContaining([
        { kind: "plugin", name: "pengi", targetId: "claude" },
        { kind: "plugin", name: "pengi", targetId: "codex" },
      ]),
    );
    expect(claude.plugins).toEqual([{ id: ID, scope: "user", enabled: true }]);
    expect([...codex.installed]).toEqual([ID]);
    expect(claude.marketplaces.get(MARKETPLACE_NAME)).toBe(claudeRoot);
    expect(codex.marketplaces.get(MARKETPLACE_NAME)).toBe(codexRoot);
    // The marketplace lists the team plugin and holds a copy of it, not a link.
    for (const root of [claudeRoot, codexRoot]) {
      expect((await lstat(join(root, "plugins", "pengi"))).isSymbolicLink()).toBe(false);
      expect(await readFile(join(root, "plugins", "pengi", "skills", "child", "SKILL.md"), "utf8")).toBe("body-1");
      expect(await readdir(join(root, "plugins"))).toEqual(["pengi"]);
    }
    expect(dir).toBeTruthy();
    expect(JSON.parse(await readFile(join(claudeRoot, ".claude-plugin", "marketplace.json"), "utf8"))).toMatchObject({
      name: MARKETPLACE_NAME,
      plugins: [{ name: "pengi", source: "./plugins/pengi" }],
    });
    expect(JSON.parse(await readFile(join(codexRoot, ".agents", "plugins", "marketplace.json"), "utf8"))).toMatchObject({
      name: MARKETPLACE_NAME,
      plugins: [{ name: "pengi", source: { source: "local", path: "./plugins/pengi" } }],
    });
    // No skill link into either tool, so the plugin is not loaded twice.
    expect(await exists(join(f.home, ".claude", "skills"))).toBe(false);
    expect(await exists(join(f.codexHome, "skills"))).toBe(false);
    const saved = await f.store.readManaged();
    expect(saved?.claudePlugins.map((row) => row.pluginName)).toEqual(["pengi"]);
    expect(saved?.codexPlugins.map((row) => row.pluginName)).toEqual(["pengi"]);

    // A pull finds everything in place and runs only the two list commands per tool.
    claude.calls.length = 0;
    codex.calls.length = 0;
    await f.homeApi().reconcileOnce({ force: true });
    expect(claude.calls.map((argv) => argv.slice(1, 3).join(" "))).toEqual(["marketplace list", "list --json"]);
    // Codex lists each configured marketplace on its own: an unfiltered list also waits on the remote one.
    expect(codex.calls.map((argv) => argv.slice(1).join(" "))).toEqual(["marketplace list --json", "marketplace list --json", `list --json -m ${MARKETPLACE_NAME}`]);
  });

  it("runs no command when nothing changed, and runs the sync when something did or a pull asks", async () => {
    const claude = fakeClaude();
    const codex = fakeCodex();
    const f = await fixture({ claude, codex });
    const dir = await teamPlugin(f, "pengi");
    await ownByTeam(f, "pengi");
    // The fakes do not write the tool's files, so the test touches them the way the real CLIs do.
    const state = [join(f.home, ".claude", "settings.json"), join(f.configFile)];
    const touch = async (text: string) => {
      for (const file of state) {
        await mkdir(join(file, ".."), { recursive: true });
        await writeFile(file, text);
      }
    };
    const calls = () => claude.calls.length + codex.calls.length;
    await touch("a");
    await f.reconcile();
    // The first pass wrote the files after the commands ran, as the CLIs do.
    await touch("ab");
    await f.reconcile();
    await f.reconcile();
    const settled = calls();

    const idle = await f.reconcile();
    expect(calls()).toBe(settled);
    expect(idle.delivered).toEqual(
      expect.arrayContaining([
        { kind: "plugin", name: "pengi", targetId: "claude" },
        { kind: "plugin", name: "pengi", targetId: "codex" },
      ]),
    );
    expect(await exists(join(f.home, ".claude", "skills", "pengi"))).toBe(false);

    // A pull never trusts the fingerprint.
    await f.homeApi().reconcileOnce({ force: true });
    expect(calls()).toBeGreaterThan(settled);

    // A changed state file means the user changed something by hand.
    await f.reconcile();
    const quiet = calls();
    await touch("changed by hand");
    await f.reconcile();
    expect(calls()).toBeGreaterThan(quiet);

    // A changed plugin runs the sync too.
    await f.reconcile();
    const calm = calls();
    await writeFile(join(dir, "skills", "child", "SKILL.md"), "body-2");
    await ownByTeam(f, "pengi");
    await f.reconcile();
    expect(calls()).toBeGreaterThan(calm);
    expect(claude.calls).toContainEqual(["plugin", "update", "--json", "-s", "user", ID]);
  });

  it("repairs on a pull a plugin the user removed by hand, and retries after a failed pass", async () => {
    const claude = fakeClaude();
    const f = await fixture({ claude });
    await teamPlugin(f, "pengi");
    await ownByTeam(f, "pengi");
    await f.reconcile();
    claude.plugins.length = 0;
    await f.homeApi().reconcileOnce({ force: true });
    expect(claude.plugins.map((row) => row.id)).toEqual([ID]);

    claude.plugins.length = 0;
    claude.fail.when = (argv) => argv[1] === "install";
    await f.homeApi().reconcileOnce({ force: true });
    claude.fail.when = null;
    // The failed pass left no fingerprint, so an ordinary pass installs again.
    await f.reconcile();
    expect(claude.plugins.map((row) => row.id)).toEqual([ID]);
  });

  it("registers the marketplace again when the user removed it", async () => {
    const claude = fakeClaude();
    const codex = fakeCodex();
    const f = await fixture({ claude, codex });
    await teamPlugin(f, "pengi");
    await ownByTeam(f, "pengi");
    await f.reconcile();
    claude.marketplaces.clear();
    codex.marketplaces.clear();
    claude.calls.length = 0;
    codex.calls.length = 0;
    await f.homeApi().reconcileOnce({ force: true });
    expect(claude.calls.some((argv) => argv[2] === "add")).toBe(true);
    expect(codex.calls.some((argv) => argv[2] === "add")).toBe(true);
    expect(claude.marketplaces.has(MARKETPLACE_NAME)).toBe(true);
    expect(codex.marketplaces.has(MARKETPLACE_NAME)).toBe(true);
  });

  it("replaces a Codex registration that points at another folder", async () => {
    const codex = fakeCodex();
    const f = await fixture({ codex });
    await teamPlugin(f, "pengi");
    await ownByTeam(f, "pengi");
    codex.marketplaces.set(MARKETPLACE_NAME, "/elsewhere");
    await f.reconcile();
    expect(codex.marketplaces.get(MARKETPLACE_NAME)).toBe(join(f.home, ".agent-memory", "marketplaces", "codex"));
    expect(codex.calls.filter((argv) => argv[1] === "marketplace" && (argv[2] === "remove" || argv[2] === "add")).map((argv) => argv[2])).toEqual(["remove", "add"]);
  });

  it("updates a changed plugin and leaves an unchanged one alone", async () => {
    const claude = fakeClaude();
    const codex = fakeCodex();
    const f = await fixture({ claude, codex });
    const dir = await teamPlugin(f, "pengi");
    await ownByTeam(f, "pengi");
    await f.reconcile();
    const before = (await f.store.readManaged())?.claudePlugins[0]?.contentHash;
    claude.calls.length = 0;
    codex.calls.length = 0;

    await writeFile(join(dir, "skills", "child", "SKILL.md"), "body-2");
    await ownByTeam(f, "pengi");
    await f.reconcile();

    expect(claude.calls).toContainEqual(["plugin", "update", "--json", "-s", "user", ID]);
    expect(codex.calls).toContainEqual(["plugin", "add", "--json", ID]);
    const after = await f.store.readManaged();
    expect(after?.claudePlugins[0]?.contentHash).not.toBe(before);
    expect(after?.codexPlugins[0]?.contentHash).toBe(after?.claudePlugins[0]?.contentHash);
    expect(claude.calls.filter((argv) => argv[1] === "install")).toHaveLength(0);
    // Claude Code loads the plugin from the marketplace folder, so that copy carries the new files.
    for (const tool of ["claude", "codex"]) {
      expect(await readFile(join(f.home, ".agent-memory", "marketplaces", tool, "plugins", "pengi", "skills", "child", "SKILL.md"), "utf8")).toBe("body-2");
    }
    expect(await readdir(join(f.home, ".agent-memory", "marketplaces", "claude", "plugins"))).toEqual(["pengi"]);
  });

  it("installs again a plugin that the user uninstalled", async () => {
    const claude = fakeClaude();
    const f = await fixture({ claude });
    await teamPlugin(f, "pengi");
    await ownByTeam(f, "pengi");
    await f.reconcile();
    claude.plugins.length = 0;
    await f.homeApi().reconcileOnce({ force: true });
    expect(claude.plugins.map((row) => row.id)).toEqual([ID]);
  });

  it("uninstalls a plugin that left the catalog and removes its marketplace entry", async () => {
    const claude = fakeClaude();
    let codex!: ReturnType<typeof fakeCodex>;
    // With its config file the fake keeps the plugin table there, which is how a removed plugin is still found.
    const f = await fixture({ claude, codexFor: (configFile) => (codex = fakeCodex(configFile)) });
    const dir = await teamPlugin(f, "pengi");
    await ownByTeam(f, "pengi");
    await f.reconcile();

    // The sync takes the folder and its record together.
    await rm(dir, { recursive: true });
    await f.store.writeManaged({ ...(await f.store.readManaged())!, catalogItems: [] });
    await f.reconcile();

    expect(claude.plugins).toEqual([]);
    expect([...codex.installed]).toEqual([]);
    // Claude Code deletes the plugin's data folder unless it is told to keep it.
    expect(claude.calls).toContainEqual(["plugin", "uninstall", "--json", "-s", "user", "--keep-data", ID]);
    expect(await readdir(join(f.home, ".agent-memory", "marketplaces", "claude", "plugins"))).toEqual([]);
    expect(JSON.parse(await readFile(join(f.home, ".agent-memory", "marketplaces", "claude", ".claude-plugin", "marketplace.json"), "utf8")).plugins).toEqual([]);
    const saved = await f.store.readManaged();
    expect(saved?.claudePlugins).toEqual([]);
    expect(saved?.codexPlugins).toEqual([]);
  });

  it("keeps the install while the plugin folder is edited, and does not uninstall it", async () => {
    const claude = fakeClaude();
    const f = await fixture({ claude });
    const dir = await teamPlugin(f, "pengi");
    await ownByTeam(f, "pengi");
    await f.reconcile();
    // The folder no longer matches the pull record, so it is not a team install now.
    await writeFile(join(dir, "skills", "child", "SKILL.md"), "edited by the user");
    const report = await f.reconcile();
    expect(claude.verbs("uninstall")).toHaveLength(0);
    expect(report.delivered).toContainEqual({ kind: "plugin", name: "pengi", targetId: "claude" });
    expect(await exists(join(f.home, ".claude", "skills", "pengi"))).toBe(false);
    expect((await f.store.readManaged())?.claudePlugins.map((row) => row.pluginName)).toEqual(["pengi"]);
  });

    it("removes a same-name plugin of another marketplace, and restores nothing after the team plugin leaves", async () => {
    const claude = fakeClaude([
      { id: "pengi@pengi", scope: "user", enabled: true },
      { id: "pengi@off", scope: "user", enabled: false },
      { id: "pengi@skills-dir", scope: "user", enabled: true },
      { id: "pengi@project-market", scope: "project", enabled: true },
      { id: "other@pengi", scope: "user", enabled: true },
    ]);
    const config = '[plugins."pengi@pengi-local"]\nenabled = true\n\n[plugins."pengi@pengi-off"]\nenabled = false\n';
    const f = await fixture({ claude, seedConfig: config });
    const codex = fakeCodex(f.configFile, [
      { id: "pengi@pengi-local", name: "pengi", marketplace: "pengi-local" },
      { id: "pengi@pengi-off", name: "pengi", marketplace: "pengi-off" },
    ]);
    const f2 = { reconcile: () => f.homeApi({ runCodex: codex.run }).reconcile() };
    const dir = await teamPlugin(f, "pengi");
    await ownByTeam(f, "pengi");

    const report = await f2.reconcile();

    const ids = () => claude.plugins.map((row) => `${row.id}/${row.scope}`).sort();
    // Gone: every copy of the plugin from another marketplace, a disabled one included. Left alone: a link of an
    // earlier pull, a copy in another scope, another plugin.
    expect(ids()).toEqual(["other@pengi/user", "pengi@project-market/project", "pengi@skills-dir/user", `${ID}/user`].sort());
    expect(claude.calls).toContainEqual(["plugin", "uninstall", "--json", "-s", "user", "--keep-data", "pengi@off"]);
    // Claude Code deletes the plugin's data folder unless it is told to keep it.
    expect(claude.calls).toContainEqual(["plugin", "uninstall", "--json", "-s", "user", "--keep-data", "pengi@pengi"]);
    expect(claude.verbs("disable", "enable")).toHaveLength(0);
    expect(codex.others).toEqual([]);
    expect([...codex.installed]).toEqual([ID]);
    expect(report.replaced).toEqual(expect.arrayContaining([{ kind: "plugin", name: "pengi", targetId: "claude" }, { kind: "plugin", name: "pengi", targetId: "codex" }]));
    // The app does not edit the config file of Codex: nothing is disabled any more. The one new table is Codex's own, of the install.
    expect(await readFile(f.configFile, "utf8")).toBe(`${config}\n[plugins."${ID}"]\nenabled = true\n`);

    // A later pass finds nothing to remove.
    claude.calls.length = 0;
    await f2.reconcile();
    expect(claude.verbs("uninstall")).toHaveLength(0);

    // Removing the team plugin removes the team copy only. The user's removed copy does not come back.
    await rm(dir, { recursive: true });
    await f.store.writeManaged({ ...(await f.store.readManaged())!, catalogItems: [] });
    await f2.reconcile();
    expect(ids()).toEqual(["other@pengi/user", "pengi@project-market/project", "pengi@skills-dir/user"].sort());
    expect(claude.verbs("enable")).toHaveLength(0);
    expect(codex.others).toEqual([]);
    const after = await f.store.readManaged();
    expect(after?.claudePlugins).toEqual([]);
    expect(after?.codexPlugins).toEqual([]);
  });

    it("installs into Codex without the remote marketplace, and leaves a same-name plugin of it alone", async () => {
    const f = await fixture();
    const codex = fakeCodex(f.configFile, [{ id: "pengi@openai-curated-remote", name: "pengi", marketplace: "openai-curated-remote", remote: true }]);
    await teamPlugin(f, "pengi");
    await ownByTeam(f, "pengi");

    const report = await f.homeApi({ runCodex: codex.run }).reconcile();

    expect(report.limitations.filter((row) => row.targetId === "codex")).toEqual([]);
    expect([...codex.installed]).toEqual([ID]);
    expect(codex.others.map((row) => row.id)).toEqual(["pengi@openai-curated-remote"]);
    expect(codex.calls.some((argv) => argv[1] === "list" && !argv.includes("-m"))).toBe(false);
  });

    it("does not install on top of a same-name plugin it could not remove, and reports the tool", async () => {
    const claude = fakeClaude([{ id: "pengi@pengi", scope: "user", enabled: true }]);
    claude.fail.when = (argv) => argv[1] === "uninstall";
    const f = await fixture({ claude });
    await teamPlugin(f, "pengi");
    await ownByTeam(f, "pengi");
    const report = await f.reconcile();
    expect(report.limitations).toContainEqual({ code: "claude_plugin_command_failed", targetId: "claude", name: "pengi" });
    expect(claude.verbs("install")).toHaveLength(0);
    expect(claude.plugins.map((row) => row.id)).toEqual(["pengi@pengi"]);
    // No skill link either: Claude Code would load the team plugin next to the copy that stayed.
    expect(await exists(join(f.home, ".claude", "skills", "pengi"))).toBe(false);
    expect((await f.store.readManaged())?.claudePlugins).toEqual([]);
    expect(report.replaced.some((row) => row.targetId === "claude")).toBe(false);

    // The next pass, with the command working, removes the copy and installs the team plugin.
    claude.fail.when = null;
    await f.homeApi().reconcileOnce({ force: true });
    expect(claude.plugins.map((row) => row.id)).toEqual([ID]);
  });

  it("updates Claude Code and Codex when the version they run differs from the team plugin, and leaves a matching version alone", async () => {
    const claude = fakeClaude();
    const codex = fakeCodex();
    const f = await fixture({ claude, codex });
    await teamPlugin(f, "pengi");
    await ownByTeam(f, "pengi");
    await f.reconcile();
    claude.calls.length = 0;
    codex.calls.length = 0;
    await f.homeApi().reconcileOnce({ force: true });
    expect(claude.verbs("install", "update")).toHaveLength(0);
    expect(codex.calls.filter((argv) => argv[1] === "add")).toHaveLength(0);

    // The tools now run an older version than the team plugin declares (1.0.0).
    claude.plugins.find((row) => row.id === ID)!.version = "0.9.0";
    codex.versions.set(ID, "0.9.0");
    const report = await f.homeApi().reconcileOnce({ force: true });
    expect(claude.calls).toContainEqual(["plugin", "update", "--json", "-s", "user", ID]);
    expect(codex.calls).toContainEqual(["plugin", "add", "--json", ID]);
    expect(report.limitations).toEqual([]);
    expect(claude.plugins.find((row) => row.id === ID)?.version).toBe("1.0.0");
    expect(codex.versions.has(ID)).toBe(false);
  });

  it("finds an older version on a normal pass once the tool has written its own state, and runs no command while that state is unchanged", async () => {
    const claude = fakeClaude();
    const codex = fakeCodex();
    const f = await fixture({ claude, codex });
    await teamPlugin(f, "pengi");
    await ownByTeam(f, "pengi");
    await f.reconcile();
    claude.calls.length = 0;
    codex.calls.length = 0;
    await f.reconcile();
    expect(claude.calls).toEqual([]);
    expect(codex.calls).toEqual([]);

    // An update or install by the tool rewrites its state files, which is what moves the fingerprint.
    claude.plugins.find((row) => row.id === ID)!.version = "0.9.0";
    codex.versions.set(ID, "0.9.0");
    await mkdir(join(f.home, ".claude", "plugins"), { recursive: true });
    await writeFile(join(f.home, ".claude", "plugins", "installed_plugins.json"), "{}");
    await writeFile(f.configFile, "# rewritten by the tool\n");
    await f.reconcile();
    expect(claude.calls).toContainEqual(["plugin", "update", "--json", "-s", "user", ID]);
    expect(codex.calls).toContainEqual(["plugin", "add", "--json", ID]);
  });

  it("still updates the team copy in Claude Code and Codex when a same-name plugin of another marketplace cannot be removed", async () => {
    const claude = fakeClaude();
    const f = await fixture({ claude });
    const codex = fakeCodex(f.configFile);
    const home = (extra: Partial<ManagedHomeDeps> = {}) => f.homeApi({ runCodex: codex.run, ...extra });
    const dir = await teamPlugin(f, "pengi");
    await ownByTeam(f, "pengi");
    await home().reconcile();
    // The user adds the same plugin from a local marketplace, and a new version of the team plugin arrives.
    claude.plugins.push({ id: "pengi@pengi-local", scope: "user", enabled: true });
    codex.others.push({ id: "pengi@pengi-local", name: "pengi", marketplace: "pengi-local" });
    await writeFile(join(dir, "skills", "child", "SKILL.md"), "body-2");
    await writeJson(dir, ".claude-plugin/plugin.json", { name: "pengi", version: "2.0.0" });
    await writeJson(dir, ".codex-plugin/plugin.json", { name: "pengi", version: "2.0.0" });
    await ownByTeam(f, "pengi");
    claude.fail.when = (argv) => argv[1] === "uninstall";
    codex.fail.when = (argv) => argv[1] === "remove";

    const report = await home().reconcile();

    expect(report.limitations).toEqual(
      expect.arrayContaining([
        { code: "claude_plugin_command_failed", targetId: "claude", name: "pengi" },
        { code: "codex_plugin_command_failed", targetId: "codex", name: "pengi" },
      ]),
    );
    // The team copy is on the new version although the other copy stayed.
    expect(claude.calls).toContainEqual(["plugin", "update", "--json", "-s", "user", ID]);
    expect(codex.calls.filter((argv) => argv[1] === "add").length).toBeGreaterThan(1);
    expect(report.replaced.some((row) => row.targetId === "claude" || row.targetId === "codex")).toBe(false);

    // The next pass, with the commands working, removes the other copy.
    claude.fail.when = null;
    codex.fail.when = null;
    const later = await home().reconcileOnce({ force: true });
    expect(claude.plugins.map((row) => row.id)).toEqual([ID]);
    expect(codex.others).toEqual([]);
    expect(later.limitations).toEqual([]);
  });

  it("skips list rows of a kind it does not know instead of failing the list", async () => {
    const claude = fakeClaude();
    const f = await fixture({ claude });
    await teamPlugin(f, "pengi");
    await ownByTeam(f, "pengi");
    const plain = claude.run;
    const odd: ProviderCliRunner = async (run) => {
      const out = await plain(run);
      if (run.argv[1] === "list") return JSON.stringify([...(JSON.parse(out) as unknown[]), { id: 7 }, "text", { id: "x@y", scope: "user" }]);
      if (run.argv[1] === "marketplace" && run.argv[2] === "list") return JSON.stringify([...(JSON.parse(out) as unknown[]), { source: "git" }]);
      return out;
    };
    const report = await f.homeApi({ runClaude: odd }).reconcile();
    expect(report.limitations.filter((item) => item.targetId === "claude")).toEqual([]);
    expect(claude.plugins.map((row) => row.id)).toEqual([ID]);
  });

    it("falls back to skill links and names the cause when the claude and codex commands are missing", async () => {
    const f = await fixture();
    const dir = await teamPlugin(f, "pengi");
    await ownByTeam(f, "pengi");

    const report = await f.reconcile();

    expect(report.limitations).toEqual(
      expect.arrayContaining([
        { code: "claude_cli_missing", targetId: "claude", name: "pengi" },
        { code: "codex_cli_missing", targetId: "codex", name: "pengi" },
      ]),
    );
    expect(await readlink(join(f.home, ".claude", "skills", "pengi"))).toBe(await realpath(dir));
    expect(await readlink(join(f.codexHome, "skills", "child"))).toBe(await realpath(join(dir, "skills", "child")));
    expect(report.delivered).toEqual(
      expect.arrayContaining([
        { kind: "plugin", name: "pengi", targetId: "claude" },
        { kind: "plugin", name: "pengi", targetId: "codex" },
      ]),
    );
    expect(await exists(join(f.home, ".agent-memory", "marketplaces"))).toBe(false);
  });

  it("links no skills when a command fails, because the plugin may still be there, and names the cause", async () => {
    const claude = fakeClaude();
    const codex = fakeCodex();
    claude.fail.when = (argv) => argv[1] === "install";
    codex.fail.when = (argv) => argv[1] === "add";
    const f = await fixture({ claude, codex });
    const dir = await teamPlugin(f, "pengi");
    await ownByTeam(f, "pengi");

    const report = await f.reconcile();

    expect(report.limitations).toEqual(
      expect.arrayContaining([
        { code: "claude_plugin_command_failed", targetId: "claude", name: "pengi" },
        { code: "codex_plugin_command_failed", targetId: "codex", name: "pengi" },
      ]),
    );
    // The fallback is for a tool that cannot install the plugin at all: a link here could load it twice.
    expect(await exists(join(f.home, ".claude", "skills", "pengi"))).toBe(false);
    expect(await exists(join(f.codexHome, "skills", "child"))).toBe(false);
    expect(dir).toBeTruthy();
    expect((await f.store.readManaged())?.claudePlugins).toEqual([]);

    // When the commands work again the plugin is installed.
    claude.fail.when = null;
    codex.fail.when = null;
    const healed = await f.reconcile();
    expect(healed.limitations).toEqual([]);
    expect(claude.plugins.map((row) => row.id)).toEqual([ID]);
  });

  it("removes the links of an earlier pull once the full install works, and keeps plain skill links", async () => {
    const f = await fixture();
    await teamPlugin(f, "pengi");
    await ownByTeam(f, "pengi");
    await mkdir(join(f.home, ".agent-memory", "skills", "plain"), { recursive: true });
    await writeFile(join(f.home, ".agent-memory", "skills", "plain", "SKILL.md"), "plain");
    await f.reconcile();
    expect(await exists(join(f.home, ".claude", "skills", "pengi"))).toBe(true);

    const claude = fakeClaude();
    const codex = fakeCodex();
    await f.homeApi({ runClaude: claude.run, runCodex: codex.run }).reconcile();

    expect(await exists(join(f.home, ".claude", "skills", "pengi"))).toBe(false);
    expect(await exists(join(f.codexHome, "skills", "child"))).toBe(false);
    expect(await exists(join(f.home, ".claude", "skills", "plain"))).toBe(true);
    expect(await exists(join(f.codexHome, "skills", "plain"))).toBe(true);
  });

  it("keeps an install when only its update fails, and does not link the skills as well", async () => {
    const claude = fakeClaude();
    const f = await fixture({ claude });
    const dir = await teamPlugin(f, "pengi");
    await ownByTeam(f, "pengi");
    await f.reconcile();
    const recorded = (await f.store.readManaged())?.claudePlugins[0]?.contentHash;
    await writeFile(join(dir, "skills", "child", "SKILL.md"), "body-2");
    await ownByTeam(f, "pengi");
    claude.fail.when = (argv) => argv[1] === "update";

    const report = await f.reconcile();

    expect(report.limitations).toContainEqual({ code: "claude_plugin_command_failed", targetId: "claude", name: "pengi" });
    expect(report.delivered).toContainEqual({ kind: "plugin", name: "pengi", targetId: "claude" });
    expect(await exists(join(f.home, ".claude", "skills", "pengi"))).toBe(false);
    // The record keeps the old hash, so the next pass tries the update again.
    expect((await f.store.readManaged())?.claudePlugins[0]?.contentHash).toBe(recorded);
  });

  it("links the skills of a plugin that has no Codex manifest and says why", async () => {
    const claude = fakeClaude();
    const codex = fakeCodex();
    const f = await fixture({ claude, codex });
    const dir = await teamPlugin(f, "pengi", "body-1", false);
    await writeJson(dir, "hooks/hooks.json", { hooks: {} });
    await ownByTeam(f, "pengi");

    const report = await f.reconcile();

    expect(report.limitations).toEqual([{ code: "codex_manifest_missing", targetId: "codex", name: "pengi" }]);
    expect(claude.plugins.map((row) => row.id)).toEqual([ID]);
    expect([...codex.installed]).toEqual([]);
    expect(await readlink(join(f.codexHome, "skills", "child"))).toBe(await realpath(join(dir, "skills", "child")));
  });

  it("does not install a plugin the team catalog did not install", async () => {
    const claude = fakeClaude();
    const f = await fixture({ claude });
    await teamPlugin(f, "pengi");
    await f.reconcile();
    expect(claude.calls).toEqual([]);
    expect(await exists(join(f.home, ".agent-memory", "marketplaces"))).toBe(false);
  });

  it("does nothing for a tool that is not installed", async () => {
    const claude = fakeClaude();
    const f = await fixture({ claude });
    await teamPlugin(f, "pengi");
    await ownByTeam(f, "pengi");
    const report = await f.homeApi({ detect: async () => ["cursor"] }).reconcile();
    expect(claude.calls).toEqual([]);
    expect(report.limitations).toEqual([]);
  });

  it("loads a managed.json written before the provider records existed", async () => {
    const claude = fakeClaude();
    const f = await fixture({ claude });
    await teamPlugin(f, "pengi");
    await ownByTeam(f, "pengi");
    const saved = await f.store.readManaged();
    await writeFile(
      join(f.storeDir, "managed.json"),
      JSON.stringify({ version: 1, symlinks: [], agyPlugins: [], cursorPlugins: [], catalogItems: saved?.catalogItems }),
      { mode: 0o600 },
    );
    await f.reconcile();
    expect(claude.plugins.map((row) => row.id)).toEqual([ID]);
  });

  it("does not run a command when the marketplace folder is reached through a link", async () => {
    const claude = fakeClaude();
    const f = await fixture({ claude });
    await teamPlugin(f, "pengi");
    await ownByTeam(f, "pengi");
    const outside = join(tmp, "outside");
    await mkdir(outside, { recursive: true });
    await mkdir(join(f.home, ".agent-memory"), { recursive: true });
    await symlink(outside, join(f.home, ".agent-memory", "marketplaces"));

    const report = await f.reconcile();

    expect(claude.calls).toEqual([]);
    expect(await readdir(outside)).toEqual([]);
    expect(report.limitations).toContainEqual({ code: "claude_plugin_command_failed", targetId: "claude", name: "pengi" });
  });
});

describe.skipIf(process.platform === "win32")("the claude and codex processes", () => {
  it("run with a minimal environment, an absolute binary, CODEX_HOME and no shell", async () => {
    const f = await fixture();
    await teamPlugin(f, "pengi");
    // A plugin with hooks, so that Codex is asked which ones it loads.
    await writeJson(join(f.home, ".agent-memory", "plugins", "pengi"), "hooks/hooks.json", { hooks: {} });
    await ownByTeam(f, "pengi");
    const bin = join(tmp, "bin");
    const log = join(tmp, "calls.log");
    await mkdir(bin, { recursive: true });
    // Prints an empty marketplace and plugin list, and records the arguments and the variables it saw.
    const script = (tool: string) =>
      [
        "#!/bin/sh",
        `echo "${tool}|$HOME|$CODEX_HOME|$SECRET_TOKEN|$*" >> '${log}'`,
        'case "$*" in',
        '  "plugin marketplace list --json") echo \'{"marketplaces":[]}\' ;;',
        `  "plugin list --json") ${tool === "claude" ? "echo '[]'" : 'echo \'{"installed":[],"available":[]}\''} ;;`,
        `  "app-server") echo '{"id":2,"result":{"data":[{"errors":[],"hooks":[]}]}}'; /bin/sleep 1 ;;`,
        '  *) echo "{}" ;;',
        "esac",
      ].join("\n");
    for (const tool of ["claude", "codex"]) {
      await writeFile(join(bin, tool), script(tool));
      await chmod(join(bin, tool), 0o755);
    }
    // The claude list is a JSON array, not an object.
    await writeFile(join(bin, "claude"), script("claude").replace('{"marketplaces":[]}', "[]"));

    const original = process.env.SECRET_TOKEN;
    process.env.SECRET_TOKEN = "must-not-reach-the-child";
    try {
      const report = await createManagedHome({
        store: f.store,
        paths: f.paths,
        env: { PATH: bin, SECRET_TOKEN: "must-not-reach-the-child" },
        systemDirs: [],
        detect: async () => ["claude", "codex"],
        runAgy: async () => undefined,
      }).reconcile();
      expect(report.limitations).toEqual([]);
    } finally {
      if (original === undefined) delete process.env.SECRET_TOKEN;
      else process.env.SECRET_TOKEN = original;
    }

    const lines = (await readFile(log, "utf8")).trim().split("\n");
    expect(lines.every((line) => !line.includes("must-not-reach-the-child"))).toBe(true);
    const codexLines = lines.filter((line) => line.startsWith("codex|"));
    const claudeLines = lines.filter((line) => line.startsWith("claude|"));
    expect(codexLines.length).toBeGreaterThan(0);
    // Codex always receives the folder this plugin writes to, even when the daemon set no CODEX_HOME.
    for (const line of codexLines) expect(line.split("|").slice(0, 3)).toEqual(["codex", f.home, f.codexHome]);
    for (const line of claudeLines) expect(line.split("|")[1]).toBe(f.home);
    expect(codexLines.map((line) => line.split("|")[4])).toEqual([
      "plugin marketplace list --json",
      `plugin marketplace add --json ${join(f.home, ".agent-memory", "marketplaces", "codex")}`,
      "plugin marketplace list --json",
      `plugin add --json ${ID}`,
      // Codex is asked which hooks it loads, with the same environment as the commands above.
      "app-server",
    ]);
  });

  it("installs the plugin on the next pass after a pass that could not run the claude shim", async () => {
    const f = await fixture();
    await teamPlugin(f, "pengi");
    await ownByTeam(f, "pengi");
    const npm = join(tmp, "npm");
    const exe = join(npm, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
    const log = join(tmp, "calls.log");
    await mkdir(join(exe, ".."), { recursive: true });
    const shim = join(npm, "claude.cmd");
    await writeFile(
      shim,
      '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n',
    );
    // As on Windows, the shim is what the search finds; the native program it names is what runs.
    const home = f.homeApi({ platform: "win32", detect: async () => ["claude"], findClaude: async () => shim });

    const first = await home.reconcile();

    expect(first.limitations).toContainEqual(expect.objectContaining({ code: "claude_plugin_command_failed", targetId: "claude" }));
    expect(await exists(log)).toBe(false);

    await writeFile(
      exe,
      [
        "#!/bin/sh",
        `echo "$*" >> '${log}'`,
        'case "$*" in',
        '  "plugin marketplace list --json"|"plugin list --json") echo "[]" ;;',
        '  *) echo "{}" ;;',
        "esac",
      ].join("\n"),
    );
    await chmod(exe, 0o755);

    const second = await home.reconcile();

    const calls = (await readFile(log, "utf8")).trim().split("\n");
    expect(calls).toContain(`plugin marketplace add --json ${join(f.home, ".agent-memory", "marketplaces", "claude")}`);
    expect(calls.some((line) => line.startsWith("plugin install") && line.includes(ID))).toBe(true);
    expect(second.limitations.map((row) => row.code)).not.toContain("claude_plugin_command_failed");
  });

  describe("links in the folders the flow writes", () => {
    const codexOf = (f: Fixture) => join(f.home, ".agent-memory", "marketplaces", "codex");
    const claudeOf = (f: Fixture) => join(f.home, ".agent-memory", "marketplaces", "claude");

    it("writes no marketplace manifest through a linked .claude-plugin or .agents folder, and reports the tool", async () => {
      const claude = fakeClaude();
      const codex = fakeCodex();
      const f = await fixture({ claude, codex });
      await teamPlugin(f, "pengi");
      await ownByTeam(f, "pengi");
      const repo = join(tmp, "repo");
      await mkdir(join(repo, "plugins"), { recursive: true });
      await mkdir(claudeOf(f), { recursive: true });
      await mkdir(codexOf(f), { recursive: true });
      await symlink(repo, join(claudeOf(f), ".claude-plugin"));
      await symlink(repo, join(codexOf(f), ".agents"));

      const report = await f.reconcile();

      expect(await exists(join(repo, "marketplace.json"))).toBe(false);
      expect(await exists(join(repo, "plugins", "marketplace.json"))).toBe(false);
      expect(claude.calls).toEqual([]);
      expect(codex.calls).toEqual([]);
      expect(report.limitations).toEqual(
        expect.arrayContaining([
          { code: "claude_plugin_command_failed", targetId: "claude", name: "pengi" },
          { code: "codex_plugin_command_failed", targetId: "codex", name: "pengi" },
        ]),
      );
      expect(report.tools.filter((row) => row.state === "problem").map((row) => row.targetId).sort()).toEqual(["claude", "codex"]);
    });

    it("runs no provider command when a folder the tool keeps its plugin state in is reached through a link", async () => {
      const claude = fakeClaude();
      const codex = fakeCodex();
      const f = await fixture({ claude, codex });
      await teamPlugin(f, "pengi");
      await ownByTeam(f, "pengi");
      const elsewhere = join(tmp, "elsewhere");
      await mkdir(elsewhere, { recursive: true });
      await mkdir(join(f.home, ".claude"), { recursive: true });
      await symlink(elsewhere, join(f.home, ".claude", "plugins"));
      await symlink(elsewhere, join(f.codexHome, "plugins"));

      const report = await f.reconcile();

      expect(claude.calls).toEqual([]);
      expect(codex.calls).toEqual([]);
      expect(await readdir(elsewhere)).toEqual([]);
      expect(report.tools.filter((row) => row.state === "problem").map((row) => row.targetId).sort()).toEqual(["claude", "codex"]);
    });
  });

  describe("a copy that is off or in another scope", () => {
    it("turns on a disabled Claude Code copy and installs at user scope when only a project copy exists", async () => {
      const off = fakeClaude([{ id: ID, scope: "user", enabled: false }]);
      const f = await fixture({ claude: off });
      await teamPlugin(f, "pengi");
      await ownByTeam(f, "pengi");
      const report = await f.reconcile();
      expect(off.plugins).toEqual([{ id: ID, scope: "user", enabled: true }]);
      expect(off.verbs("enable")).toHaveLength(1);
      expect(report.tools).toContainEqual({ targetId: "claude", name: "pengi", state: "done" });

      const project = fakeClaude([{ id: ID, scope: "project", enabled: true }]);
      const g = await fixture({ claude: project });
      await teamPlugin(g, "pengi");
      await ownByTeam(g, "pengi");
      await g.reconcile();
      expect(project.plugins).toEqual([
        { id: ID, scope: "project", enabled: true },
        { id: ID, scope: "user", enabled: true },
      ]);
    });

    it("turns on a disabled Codex copy by adding it again", async () => {
      let codex!: ReturnType<typeof fakeCodex>;
      const f = await fixture({
        codexFor: (configFile) => (codex = fakeCodex(configFile)),
        seedConfig: `[plugins."${ID}"]\nenabled = false\n`,
      });
      codex.installed.add(ID);
      await teamPlugin(f, "pengi");
      await ownByTeam(f, "pengi");
      const report = await f.reconcile();
      expect(await readFile(f.configFile, "utf8")).toContain("enabled = true");
      expect(codex.calls.filter((argv) => argv[1] === "add").length).toBeGreaterThan(0);
      expect(report.tools).toContainEqual({ targetId: "codex", name: "pengi", state: "done" });
    });
  });

  it("installs a plugin that has only a Codex manifest in Codex, and says the other tools cannot take it", async () => {
    const claude = fakeClaude();
    const codex = fakeCodex();
    const f = await fixture({ claude, codex });
    const dir = join(f.home, ".agent-memory", "plugins", "native");
    await writeJson(dir, ".codex-plugin/plugin.json", { name: "native", version: "1.0.0" });
    await ownByTeam(f, "native");
    const report = await f.homeApi({ detect: async () => ["claude", "codex", "cursor"] }).reconcile();
    expect([...codex.installed]).toEqual([`native@${MARKETPLACE_NAME}`]);
    expect(claude.plugins).toEqual([]);
    expect(await exists(join(f.home, ".cursor", "plugins", "local", "native"))).toBe(false);
    expect(report.tools).toEqual(
      expect.arrayContaining([
        { targetId: "codex", name: "native", state: "done" },
        { targetId: "claude", name: "native", state: "unsupported" },
        { targetId: "cursor", name: "native", state: "unsupported" },
      ]),
    );
  });
});

describe("detectCodexPlugins", () => {
  const HOME = "/no-such-home";

  /** A stand-in for the two list commands, with the fields `codex plugin list` gives for a marketplace plugin. */
  function codexList(marketplaces: Record<string, Record<string, unknown>[]>, roots: Record<string, string | undefined> = {}) {
    const calls: string[][] = [];
    const run = async (argv: string[]) => {
      calls.push(argv);
      // Without its own entry in `roots`, a marketplace is the folder that holds every plugin folder of the test.
      const rootOf = (name: string) => (name in roots ? roots[name] : tmp);
      if (argv[1] === "marketplace") return JSON.stringify({ marketplaces: Object.keys(marketplaces).map((name) => ({ name, root: rootOf(name) })) });
      const only = argv[argv.indexOf("-m") + 1]!;
      return JSON.stringify({ installed: marketplaces[only] ?? [] });
    };
    return { run, calls };
  }

  const entry = (name: string, extra: Record<string, unknown> = {}, marketplace = "warp-market") => ({
    pluginId: `${name}@${marketplace}`,
    name,
    marketplaceName: marketplace,
    version: "1.0.0",
    installed: true,
    enabled: true,
    ...extra,
  });

  const git = (source: string) => ({ marketplaceSource: { sourceType: "git", source } });

  async function folder(name: string, version: string | null = "1.0.0"): Promise<string> {
    tmp ||= await realpath(await mkdtemp(join(tmpdir(), "codex-detect-")));
    const dir = join(tmp, name);
    await writeJson(dir, ".codex-plugin/plugin.json", { name, ...(version ? { version } : {}) });
    return dir;
  }

  const local = (path: string) => ({ source: { source: "local", path } });

  it("lists a plugin with its version and source, ready to upload when its folder is there", async () => {
    const dir = await folder("warp");
    const codex = codexList({ "warp-market": [entry("warp", { ...local(dir), ...git("https://github.com/acme/warp.git") })] });
    expect(await detectCodexPlugins(codex.run, HOME)).toEqual([
      { name: "warp", marketplace: "warp-market", version: "1.0.0", source: { kind: "github", repo: "acme/warp" }, dir },
    ]);
  });

  it("asks only the named marketplace again when a row is resolved", async () => {
    const dir = await folder("warp");
    const codex = codexList({ "warp-market": [entry("warp", local(dir))], other: [] });
    expect((await detectCodexPlugins(codex.run, HOME, "warp-market")).map((row) => row.dir)).toEqual([dir]);
    // The marketplace list gives the folder the plugin must be in.
    expect(codex.calls).toEqual([["plugin", "marketplace", "list", "--json"], ["plugin", "list", "--json", "-m", "warp-market"]]);
  });

  it("says why a row cannot be chosen: no folder, or a folder that is gone", async () => {
    const dir = await folder("warp");
    const codex = codexList({
      "warp-market": [
        entry("no-source"),
        entry("no-path", { source: { source: "git" } }),
        entry("relative", local("plugins/relative")),
        entry("gone", local(join(dir, "nothing-here"))),
        entry("a-file", local(join(dir, ".codex-plugin", "plugin.json"))),
      ],
    });
    expect((await detectCodexPlugins(codex.run, HOME)).map(({ name, dir: found, blocked }) => ({ name, found, blocked }))).toEqual([
      { name: "no-source", found: undefined, blocked: { reason: "no_folder" } },
      { name: "no-path", found: undefined, blocked: { reason: "no_folder" } },
      { name: "relative", found: undefined, blocked: { reason: "no_folder" } },
      { name: "gone", found: undefined, blocked: { reason: "folder_missing" } },
      { name: "a-file", found: undefined, blocked: { reason: "folder_missing" } },
    ]);
  });

  it("turns a row off when the folder holds another version than the installed one", async () => {
    const newer = await folder("newer", "1.1.0");
    const unnamed = await folder("unnamed", null);
    const codex = codexList({ "warp-market": [entry("newer", local(newer)), entry("unnamed", local(unnamed))] });
    expect((await detectCodexPlugins(codex.run, HOME)).map(({ name, dir, blocked }) => ({ name, dir, blocked }))).toEqual([
      { name: "newer", dir: undefined, blocked: { reason: "version_differs", marketplaceVersion: "1.1.0", installedVersion: "1.0.0" } },
      { name: "unnamed", dir: undefined, blocked: { reason: "version_differs", marketplaceVersion: "", installedVersion: "1.0.0" } },
    ]);
  });

  it("compares the version of the Codex manifest, not the one of another tool in the same folder", async () => {
    const dir = await folder("both", "1.0.0");
    await writeJson(dir, ".claude-plugin/plugin.json", { name: "both", version: "9.9.9" });
    const codex = codexList({ "warp-market": [entry("both", local(dir))] });
    expect((await detectCodexPlugins(codex.run, HOME))[0]).toMatchObject({ dir });
  });

  const reads = [
    ["the whole list", undefined],
    ["one marketplace again", "warp-market"],
  ] as const;
  const outcome = (found: Awaited<ReturnType<typeof detectCodexPlugins>>) => found.map(({ name, dir, blocked }) => ({ name, dir, reason: blocked?.reason }));

  it.each(reads)("takes only the marketplace folder or a folder inside it, reading %s", async (_, only) => {
    const inside = await folder("market/plugins/inside");
    // Another version: the folder outside must not even be read for its version.
    const outside = await folder("outside", "2.0.0");
    // A repository can be one plugin and its own marketplace.
    const market = await folder("market");
    await symlink(outside, join(market, "plugins", "link"));
    const codex = codexList(
      {
        "warp-market": [
          entry("inside", local(inside)),
          entry("outside", local(outside)),
          entry("link", local(join(market, "plugins", "link"))),
          entry("way-up", local(`${market}/../outside`)),
          entry("the-root", local(market)),
        ],
      },
      { "warp-market": market },
    );
    expect(outcome(await detectCodexPlugins(codex.run, HOME, only))).toEqual([
      { name: "inside", dir: inside, reason: undefined },
      { name: "outside", dir: undefined, reason: "outside_marketplace" },
      { name: "link", dir: undefined, reason: "outside_marketplace" },
      { name: "way-up", dir: undefined, reason: "outside_marketplace" },
      { name: "the-root", dir: market, reason: undefined },
    ]);
  });

  it.each(reads)("never takes the home folder or a folder above it, reading %s", async (_, only) => {
    // Invented folders only: the home folder of the test is injected.
    const above = await folder("above");
    const home = await folder("above/home");
    const plugin = await folder("above/home/tools/warp");
    await symlink(home, join(home, "tools", "back"));
    await symlink(home, join(tmp, "home-link"));
    const roots = { "at-home": home, "above-home": above, "at-top": "/" };
    const codex = codexList(
      {
        "at-home": [entry("the-home", local(home), "at-home"), entry("link-home", local(join(home, "tools", "back")), "at-home"), entry("under-home", local(plugin), "at-home")],
        "above-home": [entry("the-root-above", local(above), "above-home"), entry("home-inside", local(home), "above-home")],
        "at-top": [entry("the-top", local("/"), "at-top")],
      },
      roots,
    );
    // The home folder may itself be given through a link.
    for (const given of [home, join(tmp, "home-link")]) {
      const found: ReturnType<typeof outcome> = [];
      for (const name of only ? Object.keys(roots) : [undefined]) found.push(...outcome(await detectCodexPlugins(codex.run, given, name)));
      expect(found).toEqual([
        { name: "the-home", dir: undefined, reason: "outside_marketplace" },
        { name: "link-home", dir: undefined, reason: "outside_marketplace" },
        { name: "under-home", dir: plugin, reason: undefined },
        { name: "the-root-above", dir: undefined, reason: "outside_marketplace" },
        { name: "home-inside", dir: undefined, reason: "outside_marketplace" },
        { name: "the-top", dir: undefined, reason: "outside_marketplace" },
      ]);
    }
  });

  it.each(reads)("takes no folder when Codex gives no usable marketplace folder, reading %s", async (_, only) => {
    const dir = await folder("warp");
    for (const root of [undefined, "", "relative/market", join(tmp, "no-such-market")]) {
      const codex = codexList({ "warp-market": [entry("warp", local(dir))] }, { "warp-market": root });
      expect(outcome(await detectCodexPlugins(codex.run, HOME, only)), String(root)).toEqual([{ name: "warp", dir: undefined, reason: "outside_marketplace" }]);
    }
  });

  it("takes no folder for a marketplace that the marketplace list does not name", async () => {
    const dir = await folder("warp");
    const run = async (argv: string[]) =>
      argv[1] === "marketplace" ? JSON.stringify({ marketplaces: [] }) : JSON.stringify({ installed: [entry("warp", local(dir))] });
    expect(outcome(await detectCodexPlugins(run, HOME, "warp-market"))).toEqual([{ name: "warp", dir: undefined, reason: "outside_marketplace" }]);
  });

  it("never keeps a login part of a marketplace address, and shows an unknown source as nothing", async () => {
    const codex = codexList({
      "warp-market": [
        entry("hub", git("https://someone:t0ken-value@github.com/acme/warp.git")),
        entry("other", git("https://someone:t0ken-value@git.example.com/acme/warp.git")),
        entry("folder", { marketplaceSource: { sourceType: "local", source: "/srv/market" } }),
        entry("nothing"),
      ],
    });
    const rows = await detectCodexPlugins(codex.run, HOME);
    expect(rows.map((row) => row.source)).toEqual([{ kind: "github", repo: "acme/warp" }, { kind: "marketplace", name: "warp-market" }, { kind: "local" }, null]);
    expect(JSON.stringify(rows)).not.toMatch(/t0ken|someone|srv/);
  });

  it("keeps a team plugin as ours, with no folder to upload", async () => {
    const dir = await folder("studio");
    const codex = codexList({ [MARKETPLACE_NAME]: [entry("studio", local(dir), MARKETPLACE_NAME)] });
    expect(await detectCodexPlugins(codex.run, HOME)).toEqual([{ name: "studio", marketplace: MARKETPLACE_NAME, version: "1.0.0", source: { kind: "team" } }]);
  });
});

describe("a Codex marketplace that cannot be listed, next to the team marketplace", () => {
  const LOG = "codex plugin list of another marketplace failed";
  /** How the list of the other marketplace fails: the command is refused, or its answer cannot be read. */
  const BROKEN = { "is refused": null, "is not JSON": "oops", "is not a list": '{"installed":1}' };
  type Kind = keyof typeof BROKEN;

  const listsOf = (argv: readonly string[], marketplace: string) => argv[1] === "list" && argv[argv.indexOf("-m") + 1] === marketplace;

  async function world(others: Parameters<typeof fakeCodex>[1] = []) {
    let codex!: ReturnType<typeof fakeCodex>;
    let broken: Kind | null = null;
    const claude = fakeClaude();
    const f = await fixture({
      claude,
      codexFor: (configFile) => (codex = fakeCodex(configFile, others, join(configFile, "..", "plugins", "cache"))),
    });
    codex.marketplaces.set("other", join(tmp, "other"));
    const run: ProviderCliRunner = async (input) => {
      const answer = await codex.run(input);
      if (!broken || !listsOf(input.argv, "other")) return answer;
      const text = BROKEN[broken];
      if (text === null) throw new Error("codex failed");
      return text;
    };
    await teamPlugin(f, "pengi");
    await ownByTeam(f, "pengi");
    const reconcile = () => f.homeApi({ runCodex: run }).reconcile();
    const added = () => codex.calls.filter((argv) => argv[1] === "add");
    const copy = () => readFile(join(f.codexHome, "plugins", "cache", MARKETPLACE_NAME, "pengi", "1.0.0", "skills", "child", "SKILL.md"), "utf8");
    return { f, claude, codex, reconcile, added, copy, breaks: (kind: Kind | null) => (broken = kind) };
  }

  const codexLimitations = (report: { limitations: { targetId?: string }[] }) => report.limitations.filter((row) => row.targetId === "codex");

  afterEach(() => vi.restoreAllMocks());

  it.each(Object.keys(BROKEN) as Kind[])("still updates its own copy when the other list %s", async (kind) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const w = await world();
    await w.reconcile();
    w.codex.calls.length = 0;
    w.breaks(kind);
    await teamPlugin(w.f, "pengi", "body-2");
    await ownByTeam(w.f, "pengi");

    const report = await w.reconcile();

    expect(w.added()).toEqual([["plugin", "add", "--json", ID]]);
    expect(await w.copy()).toBe("body-2");
    expect(codexLimitations(report)).toEqual([]);
    expect((await w.f.store.readManaged())?.providerFingerprints?.codex).toBeTruthy();
    expect(w.claude.calls).toContainEqual(["plugin", "update", "--json", "-s", "user", ID]);
    expect(log.mock.calls.filter(([line]) => line === LOG)).toHaveLength(1);
  });

  it("makes no first install and removes no visible copy until the other marketplace lists again", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const w = await world([{ id: "pengi@mine", name: "pengi", marketplace: "mine" }]);
    w.breaks("is refused");

    const report = await w.reconcile();

    expect(w.added()).toEqual([]);
    expect(w.codex.calls.filter((argv) => argv[1] === "remove")).toEqual([]);
    expect(codexLimitations(report)).toEqual([{ code: "codex_plugin_command_failed", targetId: "codex", name: "pengi" }]);
    // The hold comes from the other list: the pass itself did not fail on it.
    expect(log.mock.calls.filter(([line]) => line === LOG)).toHaveLength(1);

    w.breaks(null);
    await w.reconcile();

    expect([...w.codex.installed]).toEqual([ID]);
    expect(w.codex.others).toEqual([]);
  });

  it("fails the whole Codex pass when the list of the team marketplace fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const w = await world();
    await w.reconcile();
    w.codex.calls.length = 0;
    w.codex.fail.when = (argv) => listsOf(argv, MARKETPLACE_NAME);
    await teamPlugin(w.f, "pengi", "body-2");
    await ownByTeam(w.f, "pengi");

    const report = await w.reconcile();

    expect(w.added()).toEqual([]);
    expect(codexLimitations(report)).toEqual([{ code: "codex_plugin_command_failed", targetId: "codex", name: "pengi" }]);
  });

  /** Three marketplaces with one plugin each. The list of `broken` fails in the given way. */
  const threeSources = (names: readonly string[], broken: string, kind: Kind) => async (argv: string[]) => {
    if (argv[1] === "marketplace") return JSON.stringify({ marketplaces: names.map((name) => ({ name })) });
    const name = argv[argv.indexOf("-m") + 1]!;
    if (name !== broken) return JSON.stringify({ installed: [{ pluginId: `from-${name}@${name}`, name: `from-${name}`, marketplaceName: name, version: "1.0.0", enabled: true }] });
    const text = BROKEN[kind];
    if (text === null) throw new Error("codex failed at /private/place");
    return text;
  };

  it.each(Object.keys(BROKEN) as Kind[])("keeps the plugins of the other marketplaces in the upload list when the list of one %s", async (kind) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    const found = await detectCodexPlugins(threeSources(["first", "second", "third"], "second", kind), "/no-such-home");

    expect(found.map((row) => row.name)).toEqual(["from-first", "from-third"]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls.join("\n")).not.toMatch(/second|private|codex failed/);
  });

  it.each(Object.keys(BROKEN) as Kind[])("treats the team marketplace like the others in the upload list when its list %s", async (kind) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    const found = await detectCodexPlugins(threeSources(["first", MARKETPLACE_NAME, "third"], MARKETPLACE_NAME, kind), "/no-such-home");

    expect(found.map((row) => row.name)).toEqual(["from-first", "from-third"]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls.join("\n")).not.toContain(MARKETPLACE_NAME);
  });

  it("fails when the one marketplace asked for again cannot be listed", async () => {
    await expect(detectCodexPlugins(threeSources(["first", "second"], "second", "is refused"), "/no-such-home", "second")).rejects.toThrow("codex failed");
  });

  it("fails the list of the team sync, not only holds it, when the team marketplace cannot be listed", async () => {
    const codex = fakeCodex();
    codex.marketplaces.set(MARKETPLACE_NAME, "/team");
    const adapter = createCodexAdapter({
      run: (argv) => (listsOf(argv, MARKETPLACE_NAME) ? Promise.reject(new Error("refused")) : codex.run({ argv } as Parameters<ProviderCliRunner>[0])),
      root: "/unused",
      guard: async () => true,
      platform: process.platform,
      stateFiles: [],
      stateGuard: async () => true,
    });

    await expect(adapter.list()).rejects.toThrow("refused");
  });

  it("forgets the incomplete list once a later list is complete", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const codex = fakeCodex();
    codex.marketplaces.set("other", "/other");
    let broken = true;
    const adapter = createCodexAdapter({
      run: (argv) => (broken && listsOf(argv, "other") ? Promise.reject(new Error("refused")) : codex.run({ argv } as Parameters<ProviderCliRunner>[0])),
      root: "/unused",
      guard: async () => true,
      platform: process.platform,
      stateFiles: [],
      stateGuard: async () => true,
    });

    await adapter.list();
    expect(adapter.listIncomplete?.()).toBe(true);
    broken = false;
    await adapter.list();
    expect(adapter.listIncomplete?.()).toBe(false);
  });
});

describe("a Codex marketplace that makes `marketplace list` fail", () => {
  // The stderr of codex-cli 0.179.0. `plugin list` words the first line differently from `marketplace list`.
  const HEADS = ["Error: failed to load marketplace(s):", "Error: failed to load configured marketplace snapshot(s):"];
  const gone = (name: string, root: string) => `- \`${name}\` at ${root}: marketplace root does not contain a supported manifest`;
  const refused = (lines: string[], head = HEADS[0]!) => Object.assign(new Error("codex failed"), { stderr: `${head}\n${lines.join("\n")}\n` });
  const BOOTSTRAP = Object.assign(new Error("codex failed"), {
    stderr: "Error: failed to load bootstrap configuration\n\nCaused by:\n    unknown variant `bogus`, expected `git` or `local`\n    in `marketplaces.first.source_type`\n",
  });
  const table = (key: string, type: string, source: string) => `[marketplaces.${key}]\nsource_type = "${type}"\nsource = "${source}"\n`;

  /** `marketplace list` fails with `failure`; each marketplace named to `plugin list` answers with its own rows. */
  function cli(failure: Error, plugins: Record<string, unknown[]> = {}) {
    const asked: string[] = [];
    const run = async (argv: string[]) => {
      if (argv[1] === "marketplace") throw failure;
      const name = argv[argv.indexOf("-m") + 1]!;
      asked.push(name);
      return JSON.stringify({ installed: plugins[name] ?? [] });
    };
    return { run, asked };
  }

  const row = (marketplace: string, path?: string) => ({
    pluginId: `from-${marketplace}@${marketplace}`,
    name: `from-${marketplace}`,
    marketplaceName: marketplace,
    version: "1.0.0",
    enabled: true,
    ...(path ? { source: { source: "local", path } } : {}),
  });

  /** A temporary CODEX_HOME with this config.toml. */
  async function codexHomeWith(config: (root: string) => string) {
    tmp = await realpath(await mkdtemp(join(tmpdir(), "codex-config-")));
    const codexHome = join(tmp, "codex-home");
    await mkdir(codexHome, { recursive: true });
    await writeFile(join(codexHome, "config.toml"), config(tmp));
    return codexHome;
  }

  const logged = () => vi.mocked(console.error).mock.calls.join("\n");

  beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
  afterEach(() => vi.restoreAllMocks());

  it.each(HEADS)("lists the local and git marketplaces of config.toml with their roots after '%s'", async (head) => {
    const codexHome = await codexHomeWith((root) =>
      [table("near", "local", join(root, "near")), table("far", "git", "https://example.com/far.git"), table("dead", "local", join(root, "dead"))].join("\n"),
    );
    const near = join(tmp, "near", "plugins", "a");
    const far = join(codexHome, ".tmp", "marketplaces", "far", "plugins", "b");
    const outside = join(tmp, "elsewhere");
    for (const dir of [near, far, outside]) await writeJson(dir, ".codex-plugin/plugin.json", { name: "x", version: "1.0.0" });
    const codex = cli(refused([gone("dead", join(tmp, "dead"))], head), { near: [row("near", near)], far: [row("far", far), { ...row("far", outside), name: "stray" }] });

    const found = await detectCodexPlugins(codex.run, "/no-such-home", undefined, codexHome);

    expect(codex.asked).toEqual(["near", "far"]);
    expect(found.map(({ name, dir, blocked }) => ({ name, dir, reason: blocked?.reason }))).toEqual([
      { name: "from-near", dir: near, reason: undefined },
      { name: "from-far", dir: far, reason: undefined },
      { name: "stray", dir: undefined, reason: "outside_marketplace" },
    ]);
    expect(logged()).not.toMatch(/near|far|dead|example|config-/);
  });

  it("reads a name with quotes or dots from its table key, and no other table", async () => {
    const codexHome = await codexHomeWith(() =>
      [
        table('"dot.ted"', "local", "/srv/a"),
        table("'lit.eral'", "local", "/srv/b"),
        table('"quo\\"ted"', "local", "/srv/c") + 'last_updated = "2026-01-01T00:00:00Z"\n',
        "[marketplaces.plain] # a comment\nsource_type = 'local'\nsource = '/srv/d' # here too\n",
        table("plain.sub", "local", "/srv/e"),
        table("dead", "local", "/srv/f"),
        '[mcp_servers.other]\nsource_type = "local"\nsource = "/srv/g"\n',
      ].join("\n"),
    );
    const codex = cli(refused([gone("dead", "/srv/f")]));

    await detectCodexPlugins(codex.run, "/no-such-home", undefined, codexHome);

    expect(codex.asked).toEqual(["dot.ted", "lit.eral", 'quo"ted', "plain"]);
  });

  it("leaves out every broken source, also one whose table has no source, before it judges the file", async () => {
    const codexHome = await codexHomeWith(() => ['[marketplaces.one]\nsource_type = "local"\n', table("two", "local", "/srv/two"), table("good", "local", "/srv/good")].join("\n"));
    const codex = cli(
      refused([
        "- `one` at <invalid source>: configured local marketplace source is missing or empty",
        "- `two` at /srv/two/.agents/plugins/marketplace.json: invalid marketplace file `/srv/two/.agents/plugins/marketplace.json`: expected value at line 1 column 1",
      ]),
    );

    await detectCodexPlugins(codex.run, "/no-such-home", undefined, codexHome);

    expect(codex.asked).toEqual(["good"]);
  });

  // A table that can be read stands first: one value that cannot be read makes the whole file unusable.
  const readable = table("fine", "local", "/srv/fine");

  it.each([
    ["has no marketplace table", '[mcp_servers.x]\nsource = "s3cret-value"\n'],
    ["has a value of several lines", `${readable}[marketplaces.good]\nsource_type = "local"\nsource = """\ns3cret-value"""\n`],
    ["has a value that is not a string", `${readable}[marketplaces.good]\nsource_type = "local"\nsource = ["s3cret-value"]\n`],
  ])("asks no marketplace, stops the team sync and logs no file text when config.toml %s", async (_, config) => {
    const codexHome = await codexHomeWith(() => config);
    const failure = refused([gone("dead", "/srv/dead")]);
    const codex = cli(failure);
    const adapter = createCodexAdapter({ run: codex.run, codexHome, root: "/unused", guard: async () => true, platform: process.platform, stateFiles: [], stateGuard: async () => true });

    expect(await detectCodexPlugins(codex.run, "/no-such-home", undefined, codexHome)).toEqual([]);
    await expect(adapter.list()).rejects.toBe(failure);
    expect(codex.asked).toEqual([]);
    expect(logged()).not.toContain("s3cret");
  });

  it.each([
    ["Codex cannot load its own configuration", BOOTSTRAP],
    ["the failure names no broken marketplace", refused([])],
    ["the command failed without a message", new Error("codex failed")],
  ])("does not use config.toml when %s", async (_, failure) => {
    const codexHome = await codexHomeWith(() => table("good", "local", "/srv/good"));
    const codex = cli(failure);

    await expect(detectCodexPlugins(codex.run, "/no-such-home", undefined, codexHome)).rejects.toBe(failure);
    expect(codex.asked).toEqual([]);
  });

  describe("next to a marketplace file in the home folder", () => {
    const DEAD = gone("dead", "/srv/dead");
    const CONFIG = [table("dead", "local", "/srv/dead"), table("good", "local", "/srv/good")].join("\n");

    /** A temporary HOME whose marketplace file `put` creates, beside a config.toml. */
    async function homeWith(put: (file: string) => Promise<unknown>, config = CONFIG) {
      const codexHome = await codexHomeWith(() => config);
      const home = join(tmp, "home");
      const file = join(home, ".agents", "plugins", "marketplace.json");
      await mkdir(join(file, ".."), { recursive: true });
      await put(file);
      return { home, codexHome, file };
    }
    const text = (content: string) => (file: string) => writeFile(file, content);
    const NAMED = text('{"name":"MH","plugins":[],"note":"s3cret-value"}');
    const adapterFor = (run: ReturnType<typeof cli>["run"], home: string, codexHome: string) =>
      createCodexAdapter({ run, home, codexHome, root: "/unused", guard: async () => true, platform: process.platform, stateFiles: [], stateGuard: async () => true });

    it("lists its plugins next to the configured ones, with the home folder as their root", async () => {
      const { home, codexHome } = await homeWith(NAMED);
      const sub = join(home, "ph-folder");
      for (const dir of [sub, home]) await writeJson(dir, ".codex-plugin/plugin.json", { name: "x", version: "1.0.0" });
      const codex = cli(refused([DEAD]), { MH: [row("MH", sub), { ...row("MH", home), name: "whole" }] });

      const found = await detectCodexPlugins(codex.run, home, undefined, codexHome);

      expect(codex.asked).toEqual(["MH", "good"]);
      expect(found.map(({ name, source, dir, blocked }) => ({ name, source, dir, reason: blocked?.reason }))).toEqual([
        { name: "from-MH", source: null, dir: sub, reason: undefined },
        { name: "whole", source: null, dir: undefined, reason: "outside_marketplace" },
      ]);
      // A preview or a publish asks this one marketplace again.
      expect((await detectCodexPlugins(codex.run, home, "MH", codexHome))[0]).toMatchObject({ dir: sub });
      expect(logged()).not.toContain("s3cret");
    });

    it.each([
      ["config.toml holds only the broken one", table("dead", "local", "/srv/dead")],
      ["config.toml cannot be used", '[marketplaces.good]\nsource_type = "local"\nsource = ["/srv/good"]\n'],
    ])("lists it also when %s", async (_, config) => {
      const { home, codexHome } = await homeWith(NAMED, config);
      const codex = cli(refused([DEAD]));

      await detectCodexPlugins(codex.run, home, undefined, codexHome);

      expect(codex.asked).toEqual(["MH"]);
    });

    it.each([
      ["is missing", async () => {}],
      ["cannot be read", (file: string) => mkdir(file)],
      ["is not JSON", text("s3cret-value {")],
      ["has no string name", text('{"name":["s3cret-value"]}')],
      ["has the name of a broken source", text('{"name":"dead","note":"s3cret-value"}')],
    ])("leaves it out when the file %s", async (_, put) => {
      const { home, codexHome } = await homeWith(put);
      const codex = cli(refused([DEAD]));

      await detectCodexPlugins(codex.run, home, undefined, codexHome);

      expect(codex.asked).toEqual(["good"]);
      // The one line of the broken source: nothing is said about the home file.
      expect(logged()).toBe("codex plugin list of a marketplace failed");
    });

    it.each([
      ["as the home folder is given", false],
      ["resolved, when the home folder is given through a link", true],
    ])("leaves it out when Codex reports the file as broken by its path, %s", async (_, linked) => {
      const { home, codexHome, file } = await homeWith(NAMED);
      if (linked) await symlink(home, join(tmp, "home-link"));
      // Codex words a broken home file with its path in the place of the name.
      const codex = cli(refused([DEAD, `- \`${file}\` at ${file}: invalid marketplace file \`${file}\`: missing field \`plugins\` at line 1 column 13`]));

      await detectCodexPlugins(codex.run, linked ? join(tmp, "home-link") : home, undefined, codexHome);

      expect(codex.asked).toEqual(["good"]);
    });

    it("asks a name once when config.toml holds it too", async () => {
      const { home, codexHome } = await homeWith(text('{"name":"good"}'));
      const codex = cli(refused([DEAD]));

      await detectCodexPlugins(codex.run, home, undefined, codexHome);

      expect(codex.asked).toEqual(["good"]);
    });

    it("does not read it when Codex lists the marketplaces itself", async () => {
      const { home, codexHome } = await homeWith(NAMED);
      const run = vi.fn(async () => JSON.stringify({ marketplaces: [], installed: [] }));

      await detectCodexPlugins(run, home, undefined, codexHome);

      expect(run.mock.calls).toHaveLength(1);
    });

    it("counts the team sync's list as incomplete when the file cannot be used", async () => {
      const { home, codexHome } = await homeWith(text("s3cret-value {"), [table(MARKETPLACE_NAME, "local", "/srv/team"), table("dead", "local", "/srv/dead")].join("\n"));
      const adapter = adapterFor(cli(refused([DEAD])).run, home, codexHome);

      await adapter.list();

      expect(adapter.listIncomplete?.()).toBe(true);
      expect(logged()).not.toContain("s3cret");
    });
  });

  describe("in the team sync", () => {
    const LOG = "codex plugin list of another marketplace failed";

    it("lists the marketplace of the home folder, so that a second copy from it is removed", async () => {
      const w = await world();
      await mkdir(join(w.f.home, ".agents", "plugins"), { recursive: true });
      await writeFile(join(w.f.home, ".agents", "plugins", "marketplace.json"), '{"name":"MH"}');
      w.codex.others.push({ id: "pengi@MH", name: "pengi", marketplace: "MH" });
      w.breaks("dead");

      await w.reconcile();

      expect(w.codex.calls).toContainEqual(["plugin", "list", "--json", "-m", "MH"]);
      expect(w.writes()).toContainEqual(["plugin", "remove", "--json", "pengi@MH"]);
    });

    it("counts the list as incomplete while a marketplace cannot be loaded", async () => {
      const codexHome = await codexHomeWith(() => table(MARKETPLACE_NAME, "local", "/srv/team"));
      const adapter = createCodexAdapter({
        run: cli(refused([gone("dead", "/srv/dead")])).run,
        codexHome,
        root: "/unused",
        guard: async () => true,
        platform: process.platform,
        stateFiles: [],
        stateGuard: async () => true,
      });

      await adapter.list();

      expect(adapter.listIncomplete?.()).toBe(true);
    });

    /** A team plugin that is installed, then a config.toml with the team marketplace and another one. */
    async function world() {
      let codex!: ReturnType<typeof fakeCodex>;
      let broken: string[] | null = null;
      const f = await fixture({ codexFor: (configFile) => (codex = fakeCodex(configFile, [], join(configFile, "..", "plugins", "cache"))) });
      const run: ProviderCliRunner = async (input) => {
        if (broken && input.argv[1] === "marketplace" && input.argv[2] === "list") throw refused(broken.map((name) => gone(name, `/srv/${name}`)));
        return codex.run(input);
      };
      await teamPlugin(f, "pengi");
      await ownByTeam(f, "pengi");
      const reconcile = () => f.homeApi({ runCodex: run, detect: async () => ["codex"] }).reconcile();
      await reconcile();
      const teamTable = table(MARKETPLACE_NAME, "local", codex.marketplaces.get(MARKETPLACE_NAME)!);
      const config = async (...tables: string[]) => writeFile(f.configFile, tables.join("\n"));
      await config(teamTable, table("dead", "local", "/srv/dead"));
      codex.calls.length = 0;
      await teamPlugin(f, "pengi", "body-2");
      await ownByTeam(f, "pengi");
      const writes = () => codex.calls.filter((argv) => argv.includes("add") || argv.includes("remove"));
      return { f, codex, reconcile, writes, config, teamTable, breaks: (...names: string[]) => (broken = names) };
    }

    const limitations = (report: { limitations: { code: string }[] }) => report.limitations.map((entry) => entry.code);

    it("still updates the team copy while another marketplace cannot be loaded", async () => {
      const w = await world();
      w.breaks("dead");

      const report = await w.reconcile();

      expect(w.writes()).toEqual([["plugin", "add", "--json", ID]]);
      expect(limitations(report)).toEqual([]);
      expect(logged().split("\n")).toContain(LOG);
      expect(logged()).not.toMatch(/dead|srv/);
    });

    it.each([
      ["is one of the broken ones", [MARKETPLACE_NAME], true],
      ["is not in config.toml", ["dead"], false],
    ])("writes nothing when the team marketplace %s", async (_, names, listed) => {
      const w = await world();
      await w.config(...(listed ? [w.teamTable] : []), table("good", "local", "/srv/good"));
      w.breaks(...names);

      const report = await w.reconcile();

      expect(w.writes()).toEqual([]);
      expect(limitations(report)).toEqual(["codex_plugin_command_failed"]);
    });
  });
});

describe("trust of the hooks of a team plugin in Codex", () => {
  const hooksJson = (script: string) => ({
    hooks: {
      SessionStart: [{ hooks: [{ type: "command", command: `node ./hooks/${script}` }] }],
      UserPromptSubmit: [{ hooks: [{ type: "command", command: `node ./hooks/${script} prompt` }] }],
    },
  });

  async function putPlugin(f: Fixture, body: string, version = "1.0.0") {
    const dir = join(f.home, ".agent-memory", "plugins", "pengi");
    await writeJson(dir, ".codex-plugin/plugin.json", { name: "pengi", version });
    await writeJson(dir, "hooks/hooks.json", hooksJson("start.js"));
    await writeFile(join(dir, "hooks", "start.js"), body);
    return dir;
  }

  /** The Codex adapter, wired as `server/managed-home.ts` wires it, with a team plugin that has two hooks. */
  async function world(seed = 'model = "x"\n') {
    const f = await fixture({ seedConfig: seed });
    const cache = join(f.codexHome, "plugins", "cache");
    const codex = fakeCodex(f.configFile, [], cache);
    await putPlugin(f, "run-1");
    const root = providerMarketplaceDir(f.paths, "codex");
    const lists = { count: 0, before: new Map<number, () => Promise<unknown>>(), answer: new Map<number, (real: Exclude<HooksListAnswer, string>) => HooksListAnswer>() };
    const list: HooksList = async () => {
      const call = ++lists.count;
      await lists.before.get(call)?.();
      const real = (await codex.listHooks()) as Exclude<HooksListAnswer, string>;
      return lists.answer.get(call)?.(real) ?? real;
    };
    const adapter = createCodexAdapter({
      run: (argv) => codex.run({ argv, signal: new AbortController().signal }),
      codexHome: f.codexHome,
      home: f.home,
      root,
      guard: (target) => ownParentInside(target, root, true, f.paths),
      platform: process.platform,
      stateFiles: [f.configFile],
      stateGuard: async () => true,
      codexHooks: { list, queue: createWorkQueue(), guard: (target) => ownParentInside(target, join(cache, MARKETPLACE_NAME), false, f.paths) },
    });
    const state: { records: ManagedToolPlugin[]; fingerprint?: string } = { records: [] };
    const pass = async (options: { force?: boolean; uninstall?: boolean } = {}) => {
      const catalog = await loadLocalCatalog(agentMemorySkillsDir(f.paths), agentMemoryPluginsDir(f.paths));
      const result = await syncTool({
        adapter,
        active: true,
        plugins: options.uninstall ? [] : catalog.plugins.map((plugin) => ({ ...plugin, team: true })),
        records: state.records,
        unreadable: catalog.unreadablePlugins,
        ...(state.fingerprint ? { fingerprint: state.fingerprint } : {}),
        force: options.force === true,
      });
      state.records = result.records;
      state.fingerprint = result.fingerprint;
      return result;
    };
    const copy = (version = "1.0.0") => join(cache, MARKETPLACE_NAME, "pengi", version);
    const config = () => readFile(f.configFile, "utf8");
    const statuses = async () => ((await codex.listHooks()) as Exclude<HooksListAnswer, string>).hooks.map((hook) => hook.status);
    const adds = () => codex.calls.filter((argv) => argv[1] === "add").length;
    const edit = () => writeFile(join(copy(), "hooks", "start.js"), "edited");
    return { f, codex, cache, adapter, lists, state, pass, copy, config, statuses, adds, edit };
  }

  const count = (text: string, part: string) => text.split(part).length - 1;
  const TRUSTED = ["trusted", "trusted"];
  const TABLE = '\n[plugins."pengi@agent-memory-team"]\nenabled = true\n';
  /** config.toml after the install, when no trust was written. */
  const ADDED = `model = "x"\n${TABLE}`;

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("writes both values for each hook at install, so Codex trusts them", async () => {
    const w = await world();
    const result = await w.pass();
    expect([...result.hooksOff]).toEqual([]);
    expect(await w.statuses()).toEqual(TRUSTED);
    expect(count(await w.config(), "trusted_hash = ")).toBe(2);
    expect(count(await w.config(), "trusted_content_hash = ")).toBe(2);
  });

  it("is wired into the team sync", async () => {
    const f = await fixture({ seedConfig: 'model = "x"\n' });
    const codex = fakeCodex(f.configFile, [], join(f.codexHome, "plugins", "cache"));
    await putPlugin(f, "run-1");
    await ownByTeam(f, "pengi");
    await f.homeApi({ runCodex: codex.run, listCodexHooks: codex.listHooks, detect: async () => ["codex"] }).reconcile();
    expect(count(await readFile(f.configFile, "utf8"), "trusted_content_hash = ")).toBe(2);
  });

  it("keeps every other table and line byte for byte, after trust and after uninstall", async () => {
    const seed = [
      "# mine",
      'model = "x"',
      "",
      '[plugins."pengi@pengi-local"]',
      "enabled = true",
      "",
      '[hooks.state."pengi@pengi-local:hooks/hooks.json:session_start:0:0"]',
      'trusted_hash = "sha256:theirs"',
      'trusted_content_hash = "sha256:theirs2"',
      "",
      '[hooks.state."/home/x/.codex/hooks.json:session_start:0:0"]',
      'trusted_hash = "sha256:own"',
      "",
    ].join("\n");
    const w = await world(seed);
    await w.pass();
    const trusted = await w.config();
    expect(trusted.startsWith(seed)).toBe(true);
    expect(trusted).not.toBe(seed);
    await w.pass({ uninstall: true });
    expect(await w.config()).toBe(seed);
  });

  it("writes nothing for a copy that differs, and nothing for a copy behind a link", async () => {
    const changed = await world();
    await changed.pass();
    await writeFile(changed.f.configFile, 'model = "x"\n');
    await changed.edit();
    expect([...(await changed.pass()).hooksOff]).toEqual(["pengi"]);
    expect(await changed.config()).toBe('model = "x"\n');

    for (const linked of ["pengi/1.0.0", "pengi"]) {
      const w = await world();
      await w.pass();
      await writeFile(w.f.configFile, 'model = "x"\n');
      const at = join(w.cache, MARKETPLACE_NAME, ...linked.split("/"));
      const outside = join(tmp, "outside");
      await rename(at, outside);
      await symlink(outside, at);
      expect([...(await w.pass()).hooksOff]).toEqual(["pengi"]);
      expect(await w.config()).toBe('model = "x"\n');
    }
  });

  it.each([
    ["before the first list", 1],
    ["between the first comparison and the second", 2],
    ["after the write", 3],
  ])("leaves no trust for a copy that changes %s", async (_when, call) => {
    const w = await world();
    w.lists.before.set(call, w.edit);
    const result = await w.pass();
    expect([...result.hooksOff]).toEqual(["pengi"]);
    expect(await w.config()).toBe(ADDED);
    expect(result.fingerprint).toBeUndefined();
  });

  it("keeps what another program wrote between the write and the check, when the trust holds and when it does not", async () => {
    const theirs = '\n[projects."/work"]\ntrust_level = "trusted"\n';
    const held = await world();
    held.lists.before.set(3, () => appendFile(held.f.configFile, theirs));
    expect([...(await held.pass()).hooksOff]).toEqual([]);
    expect(await held.config()).toContain(theirs);
    expect(await held.statuses()).toEqual(TRUSTED);

    const refused = await world();
    refused.lists.before.set(3, () => Promise.all([appendFile(refused.f.configFile, theirs), refused.edit()]));
    expect([...(await refused.pass()).hooksOff]).toEqual(["pengi"]);
    expect(await refused.config()).toContain(theirs);
    expect(await refused.config()).not.toContain("trusted_");
    expect(await refused.config()).not.toContain("hooks.state");
  });

  it.each([
    ["gives no answer to the first list", 1, () => "no_answer" as const],
    ["gives no answer to the check", 3, () => "no_answer" as const],
    ["reports a new error at the check", 3, (real: Exclude<HooksListAnswer, string>) => ({ ...real, errors: 1, errorMessages: ["bad config"] })],
    ["does not trust a hook at the check", 3, (real: Exclude<HooksListAnswer, string>) => ({ ...real, hooks: real.hooks.map((hook, at) => (at === 0 ? { ...hook, status: "untrusted" } : hook)) })],
  ])("puts the former text back when Codex %s", async (_name, call, answer) => {
    const w = await world();
    w.lists.answer.set(call, answer);
    const result = await w.pass();
    expect([...result.hooksOff]).toEqual(["pengi"]);
    expect([...result.installed]).toEqual(["pengi"]);
    expect(await w.config()).toBe(ADDED);
  });

  it("writes nothing when Codex gives a hash that could end its TOML string, and keeps the plugin installed", async () => {
    const w = await world();
    const hostile = (real: Exclude<HooksListAnswer, string>) => ({ ...real, hooks: real.hooks.map((hook) => ({ ...hook, hash: `${hook.hash}"\n[projects."/x"]\ntrust_level = "trusted` })) });
    for (const call of [1, 2]) w.lists.answer.set(call, hostile);
    // Codex calls it trusted at the check, so a write would stay: only a refusal before the write leaves the file.
    w.lists.answer.set(3, (real) => ({ ...real, hooks: hostile(real).hooks.map((hook) => ({ ...hook, status: "trusted" })) }));
    const result = await w.pass();
    expect(await w.config()).toBe(ADDED);
    expect([...result.hooksOff]).toEqual(["pengi"]);
    expect([...result.installed]).toEqual(["pengi"]);
  });

  it("asks Codex nothing for a plugin with only skills, which has no line when Codex gives no answer, next to one with hooks that has", async () => {
    const f = await fixture({ seedConfig: 'model = "x"\n' });
    const codex = fakeCodex(f.configFile, [], join(f.codexHome, "plugins", "cache"));
    let asked = 0;
    const listCodexHooks: HooksList = async () => (asked++, "no_answer");
    const sync = () => f.homeApi({ runCodex: codex.run, listCodexHooks, detect: async () => ["codex"] }).reconcile();
    await teamPlugin(f, "notes");
    await ownByTeam(f, "notes");

    expect((await sync()).limitations).toEqual([]);
    expect(asked).toBe(0);
    expect((await f.store.readManaged())?.providerFingerprints?.codex).toBeTruthy();

    await putPlugin(f, "run-1");
    await ownByTeam(f, "notes", "pengi");
    expect((await sync()).limitations.map((row) => `${row.code} ${row.name}`)).toEqual(["plugin_hooks_off pengi"]);
    expect(asked).toBeGreaterThan(0);
  });

  /** The questions to Codex that the hook step asks for one plugin whose folder holds these files. */
  async function questionsFor(files: Record<string, string>, folder = "plugin-case") {
    const w = await world();
    const dir = join(tmp, folder);
    for (const [rel, body] of Object.entries(files)) {
      await mkdir(join(dir, rel, ".."), { recursive: true });
      await writeFile(join(dir, rel), body);
    }
    const catalog = await loadLocalCatalog(agentMemorySkillsDir(w.f.paths), agentMemoryPluginsDir(w.f.paths));
    const off = await w.adapter.turnOnHooks!([{ ...catalog.plugins[0]!, team: true, name: "plugin-case", real: dir }]);
    expect([...off]).toEqual([]);
    return w.lists.count;
  }

  const MANIFEST = JSON.stringify({ name: "plugin-case", version: "1.0.0" });
  const WITH_KEY = JSON.stringify({ name: "plugin-case", version: "1.0.0", hooks: [] });

  it.each([
    ["a hooks key in the Claude manifest only", { ".claude-plugin/plugin.json": WITH_KEY, ".codex-plugin/plugin.json": MANIFEST }],
    ["a hooks key in a root manifest only", { "plugin.json": WITH_KEY }],
    ["a hooks folder only", { "plugin.json": MANIFEST, "hooks/start.js": "x" }],
    ["a folder of that name in capitals", { "plugin.json": MANIFEST, "Hooks/start.js": "x" }],
    ["a hooks.json at the root only", { "plugin.json": MANIFEST, "hooks.json": "{}" }],
    ["that file in capitals", { "plugin.json": MANIFEST, "HOOKS.JSON": "{}" }],
    ["a manifest that is not JSON", { "plugin.json": MANIFEST, ".cursor-plugin/plugin.json": "{" }],
    ["a manifest that cannot be read", { "plugin.json/inside": "a folder where the manifest is expected" }],
  ])("asks Codex about a plugin with %s", async (_what, files) => {
    expect(await questionsFor(files)).toBe(1);
  });

  it("asks Codex about a plugin whose folder cannot be listed", async () => {
    expect(await questionsFor({}, "not-there")).toBe(1);
  });

  it("asks Codex nothing when no plugin has anything hook-like", async () => {
    expect(await questionsFor({ ".codex-plugin/plugin.json": MANIFEST, "skills/a/SKILL.md": "a", "docs/hooks.md": "about hooks", "hooks-notes/a.md": "a" })).toBe(0);
  });

  it("replaces the values in the same tables after an update with a changed script", async () => {
    const w = await world();
    await w.pass();
    const first = await w.config();
    await putPlugin(w.f, "run-2", "2.0.0");
    const result = await w.pass();
    expect([...result.hooksOff]).toEqual([]);
    expect(await w.statuses()).toEqual(TRUSTED);
    expect(await w.config()).not.toBe(first);
    expect(count(await w.config(), "[hooks.state.")).toBe(2);
  });

  it("puts the team copy back by itself after a file manager wrote into it, once for each time", async () => {
    const w = await world();
    await w.pass();
    for (const round of [1, 2]) {
      await writeFile(join(w.copy(), ".DS_Store"), `finder-${round}`);
      expect([...(await w.pass()).hooksOff]).toEqual([]);
      expect(w.adds()).toBe(1 + round);
      expect(await w.statuses()).toEqual(TRUSTED);
    }
    await w.pass();
    expect(w.adds()).toBe(3);
  });

  it("gives copy_differs for a copy that was edited before the pass, without asking Codex a second time", async () => {
    const w = await world();
    await w.pass();
    await w.edit();
    const asked = w.lists.count;
    const catalog = await loadLocalCatalog(agentMemorySkillsDir(w.f.paths), agentMemoryPluginsDir(w.f.paths));
    const off = await w.adapter.turnOnHooks!(catalog.plugins.map((plugin) => ({ ...plugin, team: true })));
    expect([...off]).toEqual([["pengi", "copy_differs"]]);
    expect(w.lists.count - asked).toBe(1);
  });

  it("does not replace an edited copy in a pass that is not forced, and repairs it in a forced pass", async () => {
    const w = await world();
    await w.pass();
    await w.edit();
    expect([...(await w.pass()).hooksOff]).toEqual(["pengi"]);
    expect(w.adds()).toBe(1);
    expect([...(await w.pass({ force: true })).hooksOff]).toEqual([]);
    expect(w.adds()).toBe(2);
    expect(await w.statuses()).toEqual(TRUSTED);
  });

  it("starts no command for a new compiled Python file, which Codex does not count", async () => {
    const w = await world();
    await w.pass();
    await writeFile(join(w.copy(), "hooks", "cached.pyc"), "compiled");
    const before = { calls: w.codex.calls.length, lists: w.lists.count, config: (await stat(w.f.configFile)).mtimeMs };
    const result = await w.pass();
    expect({ calls: w.codex.calls.length, lists: w.lists.count, config: (await stat(w.f.configFile)).mtimeMs }).toEqual(before);
    expect([...result.installed]).toEqual(["pengi"]);
    expect(await w.statuses()).toEqual(TRUSTED);
  });

  it("writes nothing in a pass that finds all hooks trusted", async () => {
    const w = await world();
    await w.pass();
    const before = (await stat(w.f.configFile)).mtimeMs;
    await w.pass({ force: true });
    expect((await stat(w.f.configFile)).mtimeMs).toBe(before);
  });

  it("leaves a hook that the member switched off as it is, through install, update and uninstall", async () => {
    const w = await world();
    await w.pass();
    const off = "[hooks.state.\"pengi@agent-memory-team:hooks/hooks.json:session_start:0:0\"]\nenabled = false\n";
    await writeFile(w.f.configFile, (await w.config()).replace("session_start:0:0\"]\n", "session_start:0:0\"]\nenabled = false\n"));
    const first = await w.config();
    expect([...(await w.pass({ force: true })).hooksOff]).toEqual([]);
    expect(await w.config()).toBe(first);
    await putPlugin(w.f, "run-2", "2.0.0");
    expect([...(await w.pass()).hooksOff]).toEqual([]);
    expect(await w.config()).toContain("enabled = false");
    // Only the hook that is still on got the values of the new content.
    expect((await w.config()).split("[hooks.state.")[1]).toBe(first.split("[hooks.state.")[1]);
    await w.pass({ uninstall: true });
    expect(await w.config()).toContain(off);
    expect(await w.config()).not.toContain("trusted_");
  });

  it("uninstalls with a Codex that lists only the plugins of the marketplace file: the table, the trust, the copy and the record go", async () => {
    const w = await world();
    await w.pass();
    const result = await w.pass({ uninstall: true });
    expect(w.codex.calls).toContainEqual(["plugin", "remove", "--json", ID]);
    expect(await w.config()).toBe('model = "x"\n');
    expect(await exists(w.copy())).toBe(false);
    expect(result.records).toEqual([]);
    expect([...result.failed]).toEqual([]);
  });

  it("reports a failed list and keeps the record when config.toml cannot be read at uninstall, and removes on the next pass", async () => {
    const w = await world();
    await w.pass();
    // A folder in its place: the file is there, and it cannot be read.
    await rename(w.f.configFile, `${w.f.configFile}.aside`);
    await mkdir(w.f.configFile);
    const failed = await w.pass({ uninstall: true });
    expect(failed.records.map((row) => row.pluginName)).toEqual(["pengi"]);
    expect(vi.mocked(console.error)).toHaveBeenCalledWith(expect.stringMatching(/^tool pass: codex open or list failed \(/));
    expect(w.codex.calls.filter((argv) => argv[1] === "remove")).toEqual([]);

    await rm(w.f.configFile, { recursive: true });
    await rename(`${w.f.configFile}.aside`, w.f.configFile);
    expect((await w.pass({ uninstall: true })).records).toEqual([]);
    expect(await w.config()).toBe('model = "x"\n');
  });

  it("never adds or removes a plugin table of another marketplace", async () => {
    const theirs = 'model = "x"\n\n[plugins."pengi@pengi-local"]\nenabled = true\n';
    const w = await world(theirs);
    await w.pass();
    await w.pass({ uninstall: true });
    expect(await w.config()).toBe(theirs);
    expect(w.codex.calls.filter((argv) => argv[1] === "remove")).toEqual([["plugin", "remove", "--json", ID]]);
  });

  it("installs a wanted plugin again whose copy was removed by hand, and trusts its hooks", async () => {
    const w = await world();
    await w.pass();
    await rm(dirname(w.copy()), { recursive: true });
    const result = await w.pass({ force: true });
    expect(w.adds()).toBe(2);
    expect([...result.hooksOff]).toEqual([]);
    expect(await w.statuses()).toEqual(TRUSTED);
  });

  it("takes out the table and the trust at uninstall also when the copy was removed by hand", async () => {
    const w = await world();
    await w.pass();
    await rm(dirname(w.copy()), { recursive: true });
    const result = await w.pass({ uninstall: true });
    expect(await w.config()).toBe('model = "x"\n');
    expect(result.records).toEqual([]);
  });

  it("keeps the record when the remove fails after the trust was taken out", async () => {
    const w = await world();
    await w.pass();
    w.codex.fail.when = (argv) => argv[1] === "remove";
    const result = await w.pass({ uninstall: true });
    expect(await w.config()).not.toContain("trusted_");
    expect(result.records.map((row) => row.pluginName)).toEqual(["pengi"]);
    expect(result.failed.get("pengi")).toBe("command_failed");
    w.codex.fail.when = null;
    expect((await w.pass({ uninstall: true })).records).toEqual([]);
  });

  it("takes one value for a Codex that gives a hash of one part", async () => {
    const w = await world();
    const single = (real: Exclude<HooksListAnswer, string>) => ({ ...real, hooks: real.hooks.map((hook) => ({ ...hook, hash: hook.hash.split("/")[0]! })) });
    w.lists.answer.set(1, single);
    w.lists.answer.set(2, single);
    w.lists.answer.set(3, (real) => ({ ...real, hooks: single(real).hooks.map((hook) => ({ ...hook, status: "trusted" })) }));
    expect([...(await w.pass()).hooksOff]).toEqual([]);
    expect(count(await w.config(), "trusted_hash = ")).toBe(2);
    expect(await w.config()).not.toContain("trusted_content_hash");
  });

  it("gives no trust to the hooks of a plugin from another source that Codex lists", async () => {
    const w = await world();
    const other = (real: Exclude<HooksListAnswer, string>) => ({ ...real, hooks: [...real.hooks, { ...real.hooks[0]!, key: "pengi@pengi-local:hooks/hooks.json:session_start:0:0", pluginId: "pengi@pengi-local", status: "untrusted" }] });
    for (const call of [1, 2, 3]) w.lists.answer.set(call, other);
    expect([...(await w.pass()).hooksOff]).toEqual([]);
    expect(await w.config()).not.toContain("pengi-local");
  });

  it("keeps both results when the move of the Agent-Memory hooks and a pass write config.toml at one time", async () => {
    const command = codexHookCommand("/home/x", "linux");
    const block = `[[hooks.SessionStart]]\n[[hooks.SessionStart.hooks]]\ntype = "command"\ncommand = "${command}"\n[[hooks.UserPromptSubmit]]\n[[hooks.UserPromptSubmit.hooks]]\ntype = "command"\ncommand = "${command}"\n`;
    const f = await fixture({ seedConfig: block });
    const codex = fakeCodex(f.configFile, [], join(f.codexHome, "plugins", "cache"));
    await putPlugin(f, "run-1");
    await ownByTeam(f, "pengi");
    const queue = createWorkQueue();
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const moved = queue(() =>
      settleCodexHooks({
        home: f.home,
        codexDir: f.codexHome,
        command,
        list: async () => {
          await gate;
          const trusted = (await readFile(f.configFile, "utf8")).includes("hooks.json:session_start");
          return { errors: 0, hooks: ["session_start", "user_prompt_submit"].map((event) => ({ key: `${join(f.codexHome, "hooks.json")}:${event}:0:0`, hash: "sha256:am", command, status: trusted ? "trusted" : "untrusted" })) };
        },
        now: 1,
      }),
    );
    let calls = 0;
    const pass = f
      .homeApi({
        runCodex: codex.run,
        detect: async () => ["codex"],
        codexConfigQueue: queue,
        listCodexHooks: async () => {
          // The pass is about to write: the move goes on a moment later.
          if (++calls === 2) setTimeout(release, 200);
          return codex.listHooks();
        },
      })
      .reconcile();
    await Promise.all([moved, pass]);
    const config = await readFile(f.configFile, "utf8");
    expect(config).toContain("hooks.json:session_start");
    expect(count(config, "trusted_content_hash = ")).toBe(2);
  });
});

it("finds the version folder of a Windows path that Codex gives with backslashes", () => {
  const plugin = "C:\\Users\\an\\.codex\\plugins\\cache\\agent-memory-team\\pengi";
  expect(versionFolder(plugin, `${plugin}\\5.3.7\\hooks\\hooks.json`, win32)).toBe("5.3.7");
  expect(versionFolder(plugin, "c:\\users\\an\\.codex\\plugins\\cache\\agent-memory-team\\pengi\\5.3.7\\hooks.json", win32)).toBe("5.3.7");
  for (const outside of ["D:\\pengi\\5.3.7\\hooks.json", `${plugin}-old\\5.3.7\\hooks.json`, `${plugin}\\hooks.json`, plugin]) expect(versionFolder(plugin, outside, win32), outside).toBeNull();
});

describe("a plugin that a pass may not touch", () => {
  const roots = (f: Fixture) => ["claude", "codex"].map((tool) => join(f.home, ".agent-memory", "marketplaces", tool));
  /** Every file of each folder as one hash, or null when the folder is not there. */
  const bytesOf = async (dirs: string[]) => Promise.all(dirs.map((dir) => sealTree(dir).then((sealed) => sealed.contentHash, () => null)));
  const listedNames = async (f: Fixture) =>
    Promise.all(
      [join(roots(f)[0]!, ".claude-plugin", "marketplace.json"), join(roots(f)[1]!, ".agents", "plugins", "marketplace.json")].map(async (file) =>
        (JSON.parse(await readFile(file, "utf8")) as { plugins: { name: string }[] }).plugins.map((row) => row.name),
      ),
    );
  const skillFile = (dir: string) => join(dir, "skills", "child", "SKILL.md");

  async function installed(...names: string[]) {
    const claude = fakeClaude();
    // With the config file, as the real command: it keeps a table there for an installed plugin.
    let codex!: ReturnType<typeof fakeCodex>;
    const f = await fixture({ claude, codexFor: (configFile) => (codex = fakeCodex(configFile)) });
    const dirs: string[] = [];
    for (const name of names) dirs.push(await teamPlugin(f, name));
    await ownByTeam(f, ...names);
    await f.reconcile();
    claude.calls.length = 0;
    codex.calls.length = 0;
    const removals = () => [...claude.verbs("uninstall", "install", "update"), ...codex.calls.filter((argv) => argv[1] === "remove" || argv[1] === "add")];
    return { f, claude, codex, dirs, removals };
  }

  it("leaves the folder, the list entry and the installed copy of a plugin that has no team rights", async () => {
    const { f, claude, codex, dirs, removals } = await installed("pengi");
    await writeFile(skillFile(dirs[0]!), "edited");
    const before = await bytesOf(roots(f));
    const records = await f.store.readManaged();

    await f.homeApi().reconcileOnce({ force: true });

    expect(await bytesOf(roots(f))).toEqual(before);
    expect(await listedNames(f)).toEqual([["pengi"], ["pengi"]]);
    expect(removals()).toEqual([]);
    expect(claude.plugins.map((row) => row.id)).toEqual([ID]);
    expect([...codex.installed]).toEqual([ID]);
    expect((await f.store.readManaged())?.claudePlugins).toEqual(records?.claudePlugins);
    expect((await f.store.readManaged())?.codexPlugins).toEqual(records?.codexPlugins);
    expect(await readFile(skillFile(dirs[0]!), "utf8")).toBe("edited");
  });

  it("leaves them for a plugin whose folder cannot be read", async ({ skip }) => {
    const { f, dirs, removals } = await installed("pengi");
    await chmod(skillFile(dirs[0]!), 0o000);
    try {
      if (await readFile(skillFile(dirs[0]!)).then(() => true, () => false)) skip("chmod 000 does not make the file unreadable here (root?)");
      const before = await bytesOf(roots(f));

      await f.homeApi().reconcileOnce({ force: true });

      expect(await bytesOf(roots(f))).toEqual(before);
      expect(await listedNames(f)).toEqual([["pengi"], ["pengi"]]);
      expect(removals()).toEqual([]);
    } finally {
      await chmod(skillFile(dirs[0]!), 0o644);
    }
  });

  it("lists a kept plugin next to a wanted one that is updated", async () => {
    const { f, dirs } = await installed("pack", "pengi");
    await writeFile(skillFile(dirs[1]!), "edited");
    await writeFile(skillFile(dirs[0]!), "body-2");
    const managed = (await f.store.readManaged())!;
    const renewed = await sealTree(dirs[0]!);
    await f.store.writeManaged({ ...managed, catalogItems: managed.catalogItems.map((row) => (row.name === "pack" ? { ...row, version: 2, ...renewed } : row)) });

    await f.homeApi().reconcileOnce({ force: true });

    expect(await listedNames(f)).toEqual([["pack", "pengi"], ["pack", "pengi"]]);
    for (const root of roots(f)) {
      expect(await readFile(skillFile(join(root, "plugins", "pack")), "utf8")).toBe("body-2");
      expect(await readFile(skillFile(join(root, "plugins", "pengi")), "utf8")).toBe("body-1");
    }
  });

  it("removes the folder, the entry and the tool copy of a kept plugin that was uninstalled", async () => {
    const { f, claude, codex, dirs } = await installed("pengi");
    await writeFile(skillFile(dirs[0]!), "edited");
    await f.homeApi().reconcileOnce({ force: true });
    await rm(dirs[0]!, { recursive: true, force: true });
    await f.store.writeManaged({ ...(await f.store.readManaged())!, catalogItems: [] });

    await f.homeApi().reconcileOnce({ force: true });

    expect(await listedNames(f)).toEqual([[], []]);
    for (const root of roots(f)) expect(await readdir(join(root, "plugins"))).toEqual([]);
    expect(claude.plugins).toEqual([]);
    expect([...codex.installed]).toEqual([]);
  });

  it("removes a kept plugin that was uninstalled in a pass that is not forced", async () => {
    const { f, claude, codex, dirs } = await installed("pengi");
    await writeFile(skillFile(dirs[0]!), "edited");
    await f.homeApi().reconcileOnce();
    await f.homeApi().reconcileOnce();
    await rm(dirs[0]!, { recursive: true, force: true });
    await f.store.writeManaged({ ...(await f.store.readManaged())!, catalogItems: [] });

    await f.homeApi().reconcileOnce();

    expect(claude.plugins).toEqual([]);
    expect([...codex.installed]).toEqual([]);
    expect(await listedNames(f)).toEqual([[], []]);
  });

  it("runs no command in a second pass when nothing about the kept plugin changed", async () => {
    const { f, claude, codex, dirs } = await installed("pengi");
    await writeFile(skillFile(dirs[0]!), "edited");
    await f.homeApi().reconcileOnce();
    claude.calls.length = 0;
    codex.calls.length = 0;

    await f.homeApi().reconcileOnce();

    expect([...claude.calls, ...codex.calls]).toEqual([]);
  });

  it("lists no entry and reports no failure for a kept plugin whose marketplace folder is gone", async () => {
    const { f, dirs, removals } = await installed("pengi");
    await writeFile(skillFile(dirs[0]!), "edited");
    for (const root of roots(f)) await rm(join(root, "plugins", "pengi"), { recursive: true, force: true });

    const report = await f.homeApi().reconcileOnce({ force: true });

    expect(await listedNames(f)).toEqual([[], []]);
    expect(report.limitations).toEqual([]);
    expect(removals()).toEqual([]);
  });

  it("keeps the copies in all four tools of a plugin whose folder is edited and cannot be read", async ({ skip }) => {
    const claude = fakeClaude();
    const codex = fakeCodex();
    const f = await fixture({ claude, codex });
    const agyRoot = join(f.home, ".gemini", "config", "plugins");
    const agyCalls: string[][] = [];
    const homeApi = () =>
      f.homeApi({
        detect: async () => ["claude", "codex", "agy", "cursor"],
        runAgy: async ({ argv }) => {
          agyCalls.push([...argv]);
          if (argv[1] === "install") await cp(argv[2], join(agyRoot, "pengi"), { recursive: true });
          else await rm(join(agyRoot, argv[2]), { recursive: true, force: true });
        },
      });
    const dir = await teamPlugin(f, "pengi");
    await ownByTeam(f, "pengi");
    await homeApi().reconcile();
    await writeFile(skillFile(dir), "edited");
    const unreadable = join(dir, ".claude-plugin", "plugin.json");
    await chmod(unreadable, 0o000);
    try {
      if (await readFile(unreadable).then(() => true, () => false)) skip("chmod 000 does not make the file unreadable here (root?)");
      const copies = [...roots(f), join(f.home, ".cursor", "plugins", "local"), agyRoot];
      const before = await bytesOf(copies);
      const records = await f.store.readManaged();
      claude.calls.length = 0;
      codex.calls.length = 0;
      agyCalls.length = 0;

      await homeApi().reconcile();
      await homeApi().reconcileOnce({ force: true });

      expect(before).not.toContain(null);
      expect(await bytesOf(copies)).toEqual(before);
      expect(agyCalls).toEqual([]);
      expect(claude.verbs("install", "update", "uninstall")).toEqual([]);
      expect(codex.calls.filter((argv) => argv[1] === "add" || argv[1] === "remove")).toEqual([]);
      const after = (await f.store.readManaged())!;
      for (const key of ["claudePlugins", "codexPlugins", "agyPlugins", "cursorPlugins"] as const) expect(after[key]).toEqual(records![key]);
    } finally {
      await chmod(unreadable, 0o644);
    }
  });

  it("keeps the copies that a tool records under another spelling than the catalog, where both are one folder", async () => {
    const claude = fakeClaude();
    const codex = fakeCodex();
    const f = await fixture({ claude, codex });
    const agyRoot = join(f.home, ".gemini", "config", "plugins");
    const agyCalls: string[][] = [];
    const homeApi = () =>
      f.homeApi({
        detect: async () => ["claude", "codex", "agy", "cursor"],
        runAgy: async ({ argv }) => {
          agyCalls.push([...argv]);
          if (argv[1] === "install") await cp(argv[2], join(agyRoot, "Pack"), { recursive: true });
          else await rm(join(agyRoot, argv[2]), { recursive: true, force: true });
        },
      });
    const dir = await teamPlugin(f, "Pack");
    await ownByTeam(f, "Pack");
    await homeApi().reconcile();
    // The team respelled the plugin, the member then edited it, and no pass has renamed the copies yet.
    const renamed = join(dirname(dir), "pack");
    await rename(dir, join(dirname(dir), "respelling"));
    await rename(join(dirname(dir), "respelling"), renamed);
    const ignoresCase = await exists(dir);
    const managed = (await f.store.readManaged())!;
    await f.store.writeManaged({ ...managed, catalogItems: managed.catalogItems.map((row) => ({ ...row, name: "pack" })) });
    await writeFile(skillFile(renamed), "edited");
    const copies = [...roots(f), join(f.home, ".cursor", "plugins", "local"), agyRoot];
    const before = await bytesOf(copies);
    claude.calls.length = 0;
    codex.calls.length = 0;
    agyCalls.length = 0;

    await homeApi().reconcileOnce({ force: true });

    if (ignoresCase) {
      expect(before).not.toContain(null);
      expect(await bytesOf(copies)).toEqual(before);
      expect(await listedNames(f)).toEqual([["Pack"], ["Pack"]]);
      expect(agyCalls).toEqual([]);
      expect(claude.verbs("uninstall")).toEqual([]);
      expect(codex.calls.filter((argv) => argv[1] === "remove")).toEqual([]);
    } else {
      // Two folders on this disk: the one that the tools record is not the plugin of the catalog any more.
      expect(await listedNames(f)).toEqual([[], []]);
      expect(claude.verbs("uninstall")).toHaveLength(1);
    }
    expect(await readFile(skillFile(renamed), "utf8")).toBe("edited");
  });

  it("keeps the copies of a record whose folder the member respelled and that cannot be read", async ({ skip }) => {
    const claude = fakeClaude();
    const codex = fakeCodex();
    const f = await fixture({ claude, codex });
    const agyRoot = join(f.home, ".gemini", "config", "plugins");
    const agyCalls: string[][] = [];
    const homeApi = () =>
      f.homeApi({
        detect: async () => ["claude", "codex", "agy", "cursor"],
        runAgy: async ({ argv }) => {
          agyCalls.push([...argv]);
          if (argv[1] === "install") await cp(argv[2], join(agyRoot, "Pack"), { recursive: true });
          else await rm(join(agyRoot, argv[2]), { recursive: true, force: true });
        },
      });
    const dir = await teamPlugin(f, "Pack");
    await ownByTeam(f, "Pack");
    await homeApi().reconcile();
    // The member respells the folder, and a file in it cannot be read.
    const renamed = join(dirname(dir), "pack");
    await rename(dir, join(dirname(dir), "respelling"));
    await rename(join(dirname(dir), "respelling"), renamed);
    const unreadable = join(renamed, ".claude-plugin", "plugin.json");
    await chmod(unreadable, 0o000);
    try {
      if (await readFile(unreadable).then(() => true, () => false)) skip("chmod 000 does not make the file unreadable here (root?)");
      const copies = [...roots(f), join(f.home, ".cursor", "plugins", "local"), agyRoot];
      const before = await bytesOf(copies);
      claude.calls.length = 0;
      codex.calls.length = 0;
      agyCalls.length = 0;

      await homeApi().reconcileOnce({ force: true });

      // The same on each disk. Where the two spellings are one folder, the record is that of the unreadable folder.
      // Where they are two, its own folder is gone, and a record without a folder is kept as well.
      expect(await bytesOf(copies)).toEqual(before);
      expect(await listedNames(f)).toEqual([["Pack"], ["Pack"]]);
      expect(agyCalls).toEqual([]);
      expect(claude.verbs("uninstall")).toEqual([]);
      expect(codex.calls.filter((argv) => argv[1] === "remove")).toEqual([]);
    } finally {
      await chmod(unreadable, 0o644);
    }
  });
});
