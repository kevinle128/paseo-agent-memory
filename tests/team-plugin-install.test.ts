import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MARKETPLACE_NAME, resolvePaths, type ManagedTargetId } from "../server/harness-paths";
import { createInventoryApi, type TeamCatalogFile, type TeamCatalogItemSummary } from "../server/inventory-api";
import { hashTree } from "../server/local-tree";
import { createManagedHome, type AgyRunner } from "../server/managed-home";
import { createStore, type CredentialFile } from "../server/store";
import { createTeamCatalogSync, hashTeamCatalogFiles, type PreparedCatalogFile } from "../server/team-catalog";
import { createTeamChanges } from "../server/team-changes";
import { readLocalTeamTree } from "../server/team-local";
import { createTeamUpdateCheck, passSettled } from "../server/team-update-check";
import { createWorkQueue } from "../server/work-queue";
import { fakeClaude, fakeCodex } from "./fake-tools";
import { startFakePanel, type FakePanel } from "./fake-panel";
import { sealTree } from "./seal-tree";
import { GIT } from "./support/git-binary";

const ALL: ManagedTargetId[] = ["claude", "codex", "agy", "cursor"];
const ID = `pengi@${MARKETPLACE_NAME}`;

let tmp = "";
let panel: FakePanel | null = null;

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  await panel?.close();
  panel = null;
  if (tmp) await rm(tmp, { recursive: true, force: true });
  tmp = "";
});

const exists = (target: string) => lstat(target).then(() => true, () => false);

async function writeAt(dir: string, rel: string, text: string): Promise<void> {
  await mkdir(join(dir, rel, ".."), { recursive: true });
  await writeFile(join(dir, rel), text);
}

/** Skill name to the text of its SKILL.md. */
type Skills = Record<string, string>;

/** The files of a plugin that every tool accepts: both manifests, an Antigravity manifest, and its skills. A string is the text of the one skill `child`. */
function pluginFiles(body: string | Skills, name = "pengi"): { path: string; text: string }[] {
  return [
    { path: ".claude-plugin/plugin.json", text: JSON.stringify({ name, version: "1.0.0" }) },
    { path: ".codex-plugin/plugin.json", text: JSON.stringify({ name, version: "1.0.0" }) },
    { path: ".antigravity-plugin/plugin.json", text: JSON.stringify({ name }) },
    ...Object.entries(typeof body === "string" ? { child: body } : body).map(([skill, text]) => ({ path: `skills/${skill}/SKILL.md`, text })),
  ];
}

async function skillsIn(dir: string): Promise<Skills> {
  const names = await readdir(join(dir, "skills"));
  return Object.fromEntries(await Promise.all(names.map(async (skill) => [skill, await readFile(join(dir, "skills", skill, "SKILL.md"), "utf8")] as const)));
}

async function toolWorld() {
  tmp = await realpath(await mkdtemp(join(tmpdir(), "team-plugin-install-")));
  const home = join(tmp, "home");
  const codexHome = join(home, "codex-home");
  const storeDir = join(tmp, "store");
  await mkdir(storeDir, { recursive: true });
  await mkdir(codexHome, { recursive: true });
  const paths = resolvePaths({ SHELL: "/bin/zsh", CODEX_HOME: codexHome }, home);
  const store = createStore(storeDir);
  const configFile = join(codexHome, "config.toml");
  const codexCache = join(codexHome, "plugins", "cache");
  const claude = fakeClaude();
  const codex = fakeCodex(configFile, [], codexCache);
  const agy = { calls: [] as string[][], failInstall: false };
  const agyPlugins = join(home, ".gemini", "config", "plugins");
  const runAgy: AgyRunner = async (run) => {
    agy.calls.push([...run.argv]);
    if (run.argv[1] === "install") {
      if (agy.failInstall) throw new Error("agy install failed");
      await cp(run.argv[2], join(agyPlugins, basename(run.argv[2])), { recursive: true });
    } else {
      await rm(join(agyPlugins, run.argv[2]), { recursive: true, force: true });
    }
  };
  const managed = createManagedHome({
    store,
    paths,
    env: { PATH: join(tmp, "no-such-bin") },
    systemDirs: [],
    detect: async () => ALL,
    runAgy,
    runClaude: claude.run,
    runCodex: codex.run,
    listCodexHooks: codex.listHooks,
  });
  const plugin = join(home, ".agent-memory", "plugins", "pengi");
  const put = async (body: string) => {
    for (const file of pluginFiles(body)) await writeAt(plugin, file.path, file.text);
  };
  /** The record a pull leaves for the folder: the plugin is an intact team install. */
  const asTeam = async () => {
    const saved = await store.readManaged();
    await store.writeManaged({
      version: 1,
      symlinks: saved?.symlinks ?? [],
      agyPlugins: saved?.agyPlugins ?? [],
      cursorPlugins: saved?.cursorPlugins ?? [],
      claudePlugins: saved?.claudePlugins ?? [],
      codexPlugins: saved?.codexPlugins ?? [],
      ...(saved?.providerFingerprints ? { providerFingerprints: saved.providerFingerprints } : {}),
      catalogItems: [{ kind: "plugin", name: "pengi", teamId: "team-a", itemId: "item-pengi", version: 1, ...(await sealTree(plugin)) }],
      optedIn: [{ teamId: "team-a", name: "pengi" }],
    });
  };
  const state = async () => {
    const saved = await store.readManaged();
    return {
      claude: claude.plugins.map((row) => row.id),
      codex: [...codex.installed],
      agy: (await readdir(agyPlugins).catch(() => [])).sort(),
      cursor: (await readdir(join(home, ".cursor", "plugins", "local")).catch(() => [])).sort(),
      records: {
        claude: saved?.claudePlugins.map((row) => row.pluginName) ?? [],
        codex: saved?.codexPlugins.map((row) => row.pluginName) ?? [],
        agy: saved?.agyPlugins.map((row) => row.pluginName) ?? [],
        cursor: saved?.cursorPlugins.map((row) => row.pluginName) ?? [],
      },
    };
  };
  /** The folder each tool takes the plugin from. Claude Code loads a folder marketplace in place, so it has no copy of its own here. */
  const copies: Record<ManagedTargetId, string> = {
    claude: join(home, ".agent-memory", "marketplaces", "claude", "plugins", "pengi"),
    codex: join(codexCache, MARKETPLACE_NAME, "pengi", "1.0.0"),
    agy: join(agyPlugins, "pengi"),
    cursor: join(home, ".cursor", "plugins", "local", "pengi"),
  };
  return { home, codexHome, store, storeDir, paths, claude, codex, agy, agyPlugins, managed, plugin, put, asTeam, state, configFile, copies };
}

describe("one install flow for Claude Code, Codex, Antigravity and Cursor", () => {
  it("installs a team plugin in all four tools, records it per tool, and links nothing", async () => {
    const w = await toolWorld();
    await w.put("body-1");
    await w.asTeam();

    const report = await w.managed.reconcile();

    expect(report.limitations).toEqual([]);
    expect(report.conflicts).toEqual([]);
    expect(report.delivered.filter((row) => row.name === "pengi").map((row) => row.targetId).sort()).toEqual([...ALL].sort());
    expect(await w.state()).toEqual({
      claude: [ID],
      codex: [ID],
      agy: ["pengi"],
      cursor: ["pengi"],
      records: { claude: ["pengi"], codex: ["pengi"], agy: ["pengi"], cursor: ["pengi"] },
    });
    expect(await readFile(join(w.home, ".cursor", "plugins", "local", "pengi", "skills", "child", "SKILL.md"), "utf8")).toBe("body-1");
    expect(await exists(join(w.home, ".claude", "skills"))).toBe(false);
    expect(await exists(join(w.home, ".agent-memory", "backups"))).toBe(false);
  });

  it("updates the plugin in all four tools when the folder changes", async () => {
    const w = await toolWorld();
    await w.put("body-1");
    await w.asTeam();
    await w.managed.reconcile();
    w.claude.calls.length = 0;
    w.codex.calls.length = 0;
    w.agy.calls.length = 0;

    await w.put("body-2");
    await w.asTeam();
    await w.managed.reconcile();

    expect(w.claude.calls).toContainEqual(["plugin", "update", "--json", "-s", "user", ID]);
    expect(w.codex.calls).toContainEqual(["plugin", "add", "--json", ID]);
    expect(w.agy.calls.map((argv) => argv[1])).toEqual(["uninstall", "install"]);
    expect(await readFile(join(w.home, ".cursor", "plugins", "local", "pengi", "skills", "child", "SKILL.md"), "utf8")).toBe("body-2");
    expect(await readFile(join(w.agyPlugins, "pengi", "skills", "child", "SKILL.md"), "utf8")).toBe("body-2");
  });

  it("brings a tool that runs an older version back to the team version in all four tools, and then stays quiet", async () => {
    const w = await toolWorld();
    await w.put("body-1");
    await w.asTeam();
    await w.managed.reconcile();

    // The tools keep an older copy, as when a tool did not take the last update. The records still match the folder.
    w.claude.plugins.find((row) => row.id === ID)!.version = "0.9.0";
    w.codex.versions.set(ID, "0.9.0");
    await writeAt(join(w.agyPlugins, "pengi"), ".antigravity-plugin/plugin.json", JSON.stringify({ name: "pengi", version: "0.9.0" }));
    await writeAt(join(w.home, ".cursor", "plugins", "local", "pengi"), ".claude-plugin/plugin.json", JSON.stringify({ name: "pengi", version: "0.9.0" }));
    w.claude.calls.length = 0;
    w.codex.calls.length = 0;
    w.agy.calls.length = 0;

    const report = await w.managed.reconcileOnce({ force: true });

    expect(report.limitations).toEqual([]);
    expect(w.claude.calls).toContainEqual(["plugin", "update", "--json", "-s", "user", ID]);
    expect(w.codex.calls).toContainEqual(["plugin", "add", "--json", ID]);
    expect(w.agy.calls.map((argv) => argv[1])).toEqual(["uninstall", "install"]);
    expect(JSON.parse(await readFile(join(w.home, ".cursor", "plugins", "local", "pengi", ".claude-plugin", "plugin.json"), "utf8")).version).toBe("1.0.0");
    expect(await exists(join(w.agyPlugins, "pengi", ".antigravity-plugin", "plugin.json"))).toBe(true);

    // Every tool runs the team version now, so a forced pass changes nothing.
    w.claude.calls.length = 0;
    w.codex.calls.length = 0;
    w.agy.calls.length = 0;
    await w.managed.reconcileOnce({ force: true });
    expect(w.claude.verbs("install", "update")).toHaveLength(0);
    expect(w.codex.calls.filter((argv) => argv[1] === "add")).toHaveLength(0);
    expect(w.agy.calls).toEqual([]);
  });

  it("removes the copy the user already had in each of the four tools, and keeps no backup of any", async () => {
    const w = await toolWorld();
    w.claude.plugins.push({ id: "pengi@pengi", scope: "user", enabled: true });
    w.codex.others.push({ id: "pengi@pengi-local", name: "pengi", marketplace: "pengi-local" });
    for (const dir of [join(w.agyPlugins, "pengi"), join(w.home, ".cursor", "plugins", "local", "pengi")]) await writeAt(dir, "mine.txt", "user-copy");
    await w.put("body-1");
    await w.asTeam();

    const report = await w.managed.reconcile();

    expect(await w.state()).toMatchObject({ claude: [ID], codex: [ID] });
    expect(w.claude.calls).toContainEqual(["plugin", "uninstall", "--json", "-s", "user", "--keep-data", "pengi@pengi"]);
    expect(w.codex.calls).toContainEqual(["plugin", "remove", "--json", "pengi@pengi-local"]);
    expect(w.agy.calls.map((argv) => argv.slice(1).join(" "))).toEqual(["uninstall pengi", expect.stringMatching(/^install /)]);
    expect(await exists(join(w.agyPlugins, "pengi", "mine.txt"))).toBe(false);
    expect(await exists(join(w.home, ".cursor", "plugins", "local", "pengi", "mine.txt"))).toBe(false);
    expect(await exists(join(w.agyPlugins, "pengi", "skills", "child", "SKILL.md"))).toBe(true);
    expect(await exists(join(w.home, ".cursor", "plugins", "local", "pengi", "skills", "child", "SKILL.md"))).toBe(true);
    expect(report.replaced.filter((row) => row.name === "pengi").map((row) => row.targetId).sort()).toEqual([...ALL].sort());
    expect(await exists(join(w.home, ".agent-memory", "backups"))).toBe(false);
    expect(await readdir(join(w.home, ".agent-memory"))).not.toContain("backups");
  });

  it("removes the plugin from all four tools when its folder is gone, and puts nothing back", async () => {
    const w = await toolWorld();
    // The user's own copy was removed when the team copy came.
    w.claude.plugins.push({ id: "pengi@pengi", scope: "user", enabled: true });
    await w.put("body-1");
    await w.asTeam();
    await w.managed.reconcile();
    expect((await w.state()).claude).toEqual([ID]);

    await rm(w.plugin, { recursive: true });
    const saved = (await w.store.readManaged())!;
    await w.store.writeManaged({ ...saved, catalogItems: [], optedIn: [] });
    const report = await w.managed.reconcile();

    expect(report.limitations).toEqual([]);
    expect(await w.state()).toEqual({ claude: [], codex: [], agy: [], cursor: [], records: { claude: [], codex: [], agy: [], cursor: [] } });
    // The user's own copy does not come back.
    expect(w.claude.verbs("enable")).toHaveLength(0);
    expect(await readdir(join(w.home, ".agent-memory", "marketplaces", "claude", "plugins"))).toEqual([]);
    expect(await readdir(join(w.home, ".agent-memory", "marketplaces", "codex", "plugins"))).toEqual([]);
    expect(await exists(join(w.home, ".agent-memory", "backups"))).toBe(false);
  });

  it("reports a failing tool on its own and still sets up the others", async () => {
    const w = await toolWorld();
    w.claude.fail.when = (argv) => argv[1] === "install";
    w.agy.failInstall = true;
    await w.put("body-1");
    await w.asTeam();

    const report = await w.managed.reconcile();

    expect(report.limitations).toEqual(
      expect.arrayContaining([
        { code: "claude_plugin_command_failed", targetId: "claude", name: "pengi" },
        { code: "agy_plugin_command_failed", targetId: "agy", name: "pengi" },
      ]),
    );
    expect(report.limitations.some((row) => row.targetId === "codex" || row.targetId === "cursor")).toBe(false);
    const state = await w.state();
    expect(state).toMatchObject({ claude: [], codex: [ID], agy: [], cursor: ["pengi"] });
    expect(state.records).toEqual({ claude: [], codex: ["pengi"], agy: [], cursor: ["pengi"] });
    expect(report.delivered.filter((row) => row.name === "pengi" && row.targetId !== "claude").map((row) => row.targetId).sort()).toEqual(["codex", "cursor"]);
    // A failed command links no skills: the plugin may still be there, and a link would load it twice.
    expect(await exists(join(w.home, ".claude", "skills"))).toBe(false);

    // The next pass repairs the two that failed, and leaves the others alone.
    w.claude.fail.when = null;
    w.agy.failInstall = false;
    w.codex.calls.length = 0;
    await w.managed.reconcile();
    expect(await w.state()).toMatchObject({ claude: [ID], codex: [ID], agy: ["pengi"], cursor: ["pengi"] });
  });
});

describe("a team plugin is installed only on request, kept up to date, and removed on request", () => {
  const SECRET = "lifecycle-key";

  function wire(path: string, text: string): { wire: TeamCatalogFile; prepared: PreparedCatalogFile } {
    const bytes = Buffer.from(text, "utf8");
    return {
      wire: { path, content: bytes.toString("base64"), encoding: "base64", size_bytes: bytes.length, is_executable: false },
      prepared: { path, bytes, executable: false },
    };
  }

  async function world(options: { timeoutMs?: number; signedOut?: boolean } = {}) {
    const w = await toolWorld();
    panel = await startFakePanel();
    const installId = await w.store.loadOrCreateInstallId();
    const credential: CredentialFile = {
      version: 1,
      origin: panel.origin,
      instanceId: "inst-1",
      installId,
      keyId: "key-1234",
      key: SECRET,
      expiresAt: "2099-01-01T00:00:00.000Z",
      account: { userId: "u1", username: "an" },
      teams: [],
      deviceName: "laptop",
      savedAt: "2026-01-01T00:00:00.000Z",
    };
    if (!options.signedOut) await w.store.writeCredential(credential);
    const controller = new AbortController();
    /** How far the clock of the merge is ahead of the disk. */
    const clock = { ahead: 0 };
    const services = () => {
      const enqueue = createWorkQueue();
      const home = createManagedHome({
        store: w.store,
        paths: w.paths,
        env: { PATH: join(tmp, "no-such-bin") },
        systemDirs: [],
        detect: async () => ALL,
        runAgy: async (run) => {
          w.agy.calls.push([...run.argv]);
          if (run.argv[1] === "install") await cp(run.argv[2], join(w.agyPlugins, basename(run.argv[2])), { recursive: true });
          else await rm(join(w.agyPlugins, run.argv[2]), { recursive: true, force: true });
        },
        runClaude: w.claude.run,
        runCodex: w.codex.run,
        listCodexHooks: w.codex.listHooks,
        enqueue,
      });
      const api = createInventoryApi({ signal: controller.signal, timeoutMs: options.timeoutMs });
      const readSettings = async () => ({ origin: panel!.origin, deviceName: "laptop", instanceId: "inst-1" });
      const teamChanges = createTeamChanges({
        store: w.store,
        readSettings,
        api,
        paths: w.paths,
        dataDir: join(tmp, "data"),
        findGit: async () => GIT,
        enqueue,
        reconcile: async () => {},
        now: () => Date.now() + clock.ahead,
      });
      const catalog = createTeamCatalogSync({
        store: w.store,
        paths: w.paths,
        api,
        readSettings: async () => ({ origin: panel!.origin, deviceName: "laptop", instanceId: "inst-1" }),
        enqueue,
      });
      /** What the daemon runs on a sync: the team catalog first, then the tools. */
      const sync = async (options?: { force?: boolean }) => {
        const pulled = await catalog.syncOnce();
        const merges = await teamChanges.mergeOvertaken(pulled.overtaken ?? []);
        return { ...(await home.reconcileOnce(options)), issues: pulled.issues.map((issue) => issue.code), merges };
      };
      return { enqueue, home, catalog, sync };
    };
    const { enqueue, home, catalog, sync } = services();
    const publish = (version: number, body: string | Skills, name = "pengi", teamId = "team-a", extra: { path: string; text: string }[] = []) => {
      const files = [...pluginFiles(body, name), ...extra].map((file) => wire(file.path, file.text));
      const prepared = files.map((file) => file.prepared);
      const item: TeamCatalogItemSummary = {
        item_id: `${teamId}-${name}`,
        kind: "plugin",
        name,
        team_id: teamId,
        description: "team plugin",
        version,
        content_hash: hashTeamCatalogFiles(prepared),
        file_count: prepared.length,
        total_bytes: prepared.reduce((sum, file) => sum + file.bytes.length, 0),
        updated_by: "ann",
        created_at_ms: 1,
        updated_at_ms: 10 + version,
      };
      return { item, files: files.map((file) => file.wire) };
    };
    const serve = (...listed: ReturnType<typeof publish>[]) => {
      panel!.queue("team-catalog-list", { body: { code: 0, data: { items: listed.map((row) => row.item) } } });
      for (const row of listed) panel!.queue("team-catalog-get", { body: { code: 0, data: { item: row.item, files: row.files } } });
    };
    return { ...w, clock, catalog, managedHome: home, enqueue, sync, services, publish, serve, close: () => controller.abort() };
  }

  const nothing = { claude: [], codex: [], agy: [], cursor: [], records: { claude: [], codex: [], agy: [], cursor: [] } };

  it("lists the plugin and installs nothing, in any tool, until the member presses Install", async () => {
    const w = await world();
    w.serve(w.publish(1, "body-1"));
    await w.sync();
    expect(panel!.count("team-catalog-get")).toBe(0);
    expect(await w.state()).toEqual(nothing);
    expect(await exists(w.plugin)).toBe(false);
    expect(w.claude.calls).toEqual([]);
    expect(w.agy.calls).toEqual([]);
    expect(await exists(join(w.home, ".agent-memory", "marketplaces"))).toBe(false);
    w.close();
  });

  it("installs in all four tools after Install, updates on the next sync, and removes everywhere on Uninstall", async () => {
    const w = await world();
    await w.catalog.changeOptIn({ teamId: "team-a", name: "pengi" }, true);
    w.serve(w.publish(1, "body-1"));
    await w.sync();
    expect(await w.state()).toMatchObject({ claude: [ID], codex: [ID], agy: ["pengi"], cursor: ["pengi"] });
    expect((await w.store.readManaged())?.catalogItems.map((row) => `${row.name}@${row.version}`)).toEqual(["pengi@1"]);

    // The server has a new version: the next sync brings it to every tool without anyone pressing anything.
    w.serve(w.publish(2, "body-2"));
    await w.sync();
    for (const dir of [join(w.agyPlugins, "pengi"), join(w.home, ".cursor", "plugins", "local", "pengi"), w.plugin]) {
      expect(await readFile(join(dir, "skills", "child", "SKILL.md"), "utf8")).toBe("body-2");
    }
    expect(w.claude.calls).toContainEqual(["plugin", "update", "--json", "-s", "user", ID]);
    expect(w.codex.calls.filter((argv) => argv[1] === "add")).toHaveLength(2);

    // Uninstall: the opt-in is cleared and the sync removes the plugin from the catalog folder and every tool.
    await w.catalog.changeOptIn({ teamId: "team-a", name: "pengi" }, false);
    w.serve(w.publish(2, "body-2"));
    await w.sync();
    expect(await w.state()).toEqual(nothing);
    expect(await exists(w.plugin)).toBe(false);
    expect((await w.store.readManaged())?.optedIn).toEqual([]);

    // Later syncs do not bring it back.
    w.serve(w.publish(3, "body-3"));
    await w.sync();
    expect(await w.state()).toEqual(nothing);
    expect(await exists(join(w.home, ".agent-memory", "backups"))).toBe(false);
    w.close();
  });

  it("puts the new version in all four tools when a member replaces an edited copy that is behind", async () => {
    const w = await world();
    await w.catalog.changeOptIn({ teamId: "team-a", name: "pengi" }, true);
    w.serve(w.publish(1, "body-1"));
    await w.sync();
    await writeAt(w.plugin, "skills/child/SKILL.md", "mine");
    w.serve(w.publish(2, "body-2"));
    await w.sync();
    // Sync keeps the edited copy, and the tools run the new version from the copy the app holds.
    for (const tool of ALL) expect((await skillsIn(w.copies[tool])).child, tool).toBe("body-2");
    expect(await readFile(join(w.plugin, "skills", "child", "SKILL.md"), "utf8")).toBe("mine");

    const controller = new AbortController();
    const changes = createTeamChanges({
      store: w.store,
      readSettings: async () => ({ origin: panel!.origin, deviceName: "laptop", instanceId: "inst-1" }),
      api: createInventoryApi({ signal: controller.signal }),
      paths: w.paths,
      dataDir: join(tmp, "data"),
      findGit: async () => null,
      enqueue: w.enqueue,
      reconcile: w.sync,
    });
    const record = (await w.store.readManaged())!.catalogItems[0]!;
    const local = (await readLocalTeamTree(w.plugin, record, process.platform))!;
    // Once for the call, once for the sync that follows it.
    w.serve(w.publish(2, "body-2"));
    w.serve(w.publish(2, "body-2"));

    expect(await changes.discard({ teamId: "team-a", name: "pengi", treeHash: local.hash, serverVersion: 2 })).toEqual({ state: "ok" });

    for (const tool of ALL) expect(await skillsIn(w.copies[tool]), tool).toEqual({ child: "body-2" });
    expect((await w.store.readManaged())!.catalogItems[0]!).toMatchObject({ version: 2, backup: expect.any(String) });
    controller.abort();
    w.close();
  });

  it.each(ALL)("removes from %s a skill that the new version of the team plugin no longer has", async (tool) => {
    const w = await world();
    await w.catalog.changeOptIn({ teamId: "team-a", name: "pengi" }, true);
    w.serve(w.publish(1, { a: "body-a", b: "body-b" }));
    await w.sync();
    expect(await skillsIn(w.copies[tool])).toEqual({ a: "body-a", b: "body-b" });
    const before = await hashTree(w.copies[tool]);

    w.serve(w.publish(2, { a: "body-a" }));
    await w.sync();

    expect(await skillsIn(w.plugin)).toEqual({ a: "body-a" });
    expect(await skillsIn(w.copies[tool])).toEqual({ a: "body-a" });
    expect(await hashTree(w.copies[tool])).not.toEqual(before);
    w.close();
  });

  it("installs only the plugin that was asked for when the catalog lists two", async () => {
    const w = await world();
    await w.catalog.changeOptIn({ teamId: "team-a", name: "pengi" }, true);
    const other = w.publish(1, "other-body", "other");
    w.serve(w.publish(1, "body-1"), other);
    // Only the plugin that was asked for is downloaded.
    await w.sync();
    expect(panel!.count("team-catalog-get")).toBe(1);
    expect((await w.state()).claude).toEqual([ID]);
    expect(await readdir(join(w.home, ".agent-memory", "plugins"))).toEqual(["pengi"]);
    w.close();
  });

  it("keeps a plugin that an earlier version installed: a file without the opt-in list counts as asked for", async () => {
    const w = await world();
    await w.catalog.changeOptIn({ teamId: "team-a", name: "pengi" }, true);
    w.serve(w.publish(1, "body-1"));
    await w.sync();
    // The managed.json an earlier build wrote has the same records and no opt-in list.
    const { optedIn: _gone, ...legacy } = (await w.store.readManaged())!;
    await w.store.writeManaged(legacy);

    const unrelated = w.publish(1, "other-body", "other");
    w.serve(w.publish(1, "body-1"), unrelated);
    // A reconcile before any sync passes the absent list through as absent.
    await w.managed.reconcileOnce();
    expect((await w.store.readManaged())?.optedIn).toBeUndefined();
    await w.sync();
    expect(await w.state()).toMatchObject({ claude: [ID], codex: [ID], agy: ["pengi"], cursor: ["pengi"] });
    expect(await readdir(join(w.home, ".agent-memory", "plugins"))).toEqual(["pengi"]);
    expect((await w.store.readManaged())?.optedIn).toEqual([{ teamId: "team-a", name: "pengi", userId: "u1" }]);
    w.close();
  });

  it("reads the managed.json the previous build wrote as it is on disk, and keeps what that build installed", async () => {
    const w = await world();
    await w.put("body-1");
    const seal = await sealTree(w.plugin);
    // What the previous build left: the plugin in every tool, its records, a plugin it had disabled, no opt-in list.
    w.claude.plugins.push({ id: ID, scope: "user", enabled: true }, { id: "pengi@pengi", scope: "user", enabled: false });
    w.codex.installed.add(ID);
    for (const dir of [join(w.agyPlugins, "pengi"), join(w.home, ".cursor", "plugins", "local", "pengi")]) await cp(w.plugin, dir, { recursive: true });
    const hashes = { contentHash: "a".repeat(64), treeHash: "b".repeat(64) };
    await writeFile(
      join(w.storeDir, "managed.json"),
      JSON.stringify({
        version: 1,
        symlinks: [],
        agyPlugins: [{ pluginName: "pengi", installedName: "pengi", ...hashes }],
        cursorPlugins: [{ pluginName: "pengi", targetDir: join(w.home, ".cursor", "plugins", "local", "pengi"), ...hashes }],
        claudePlugins: [{ pluginName: "pengi", ...hashes, disabledOthers: [{ id: "pengi@pengi", scope: "user" }] }],
        codexPlugins: [{ pluginName: "pengi", ...hashes, disabledOthers: [] }],
        providerFingerprints: { claude: "old", codex: "old" },
        catalogItems: [{ kind: "plugin", name: "pengi", teamId: "team-a", itemId: "team-a-pengi", version: 1, contentHash: seal.contentHash, diskHash: seal.diskHash }],
      }),
    );
    const listed = w.publish(1, "body-1");
    expect(listed.item.content_hash).toBe(seal.contentHash);
    panel!.queue("team-catalog-list", { body: { code: 0, data: { items: [listed.item] } } });

    await w.sync();

    // Nothing was downloaded and the team copies stay. The copy the previous build had only switched off is another
    // install of the plugin, so it is uninstalled now; the records name where each tool holds the plugin.
    // On win32 a record without executable paths is renewed once by a download, so the paths get recorded.
    expect(panel!.count("team-catalog-get")).toBe(process.platform === "win32" ? 1 : 0);
    expect(w.claude.calls.filter((argv) => argv[1] === "uninstall").map((argv) => argv[argv.length - 1])).toEqual(["pengi@pengi"]);
    expect(w.codex.calls.filter((argv) => argv[1] === "remove")).toHaveLength(0);
    expect(w.claude.plugins.map((row) => `${row.id}:${row.enabled}`)).toEqual([`${ID}:true`]);
    const saved = (await w.store.readManaged())!;
    expect(saved.optedIn).toEqual([{ teamId: "team-a", name: "pengi", userId: "u1" }]);
    expect(saved.claudePlugins.map((row) => row.installedName)).toEqual([ID]);
    expect(saved.codexPlugins.map((row) => row.installedName)).toEqual([ID]);
    expect(saved.agyPlugins.map((row) => row.installedName)).toEqual(["pengi"]);
    expect(saved.cursorPlugins.map((row) => row.pluginName)).toEqual(["pengi"]);
    expect(JSON.stringify(saved)).not.toContain("disabledOthers");
    expect(await w.state()).toMatchObject({ claude: [ID], codex: [ID], agy: ["pengi"], cursor: ["pengi"] });
    w.close();
  });

  it("installs a plugin the member published, replacing a copy they had in a tool", async () => {
    const w = await world();
    w.claude.plugins.push({ id: "pengi@pengi", scope: "user", enabled: true });
    await writeAt(join(w.home, ".cursor", "plugins", "local", "pengi"), "mine.txt", "my own version");
    // What a successful publish does on this machine, then the pull that follows it.
    await w.catalog.optIn({ teamId: "team-a", name: "pengi" });
    w.serve(w.publish(1, "body-1"));
    const report = await w.sync();
    expect(await w.state()).toMatchObject({ claude: [ID], cursor: ["pengi"] });
    expect(await exists(join(w.home, ".cursor", "plugins", "local", "pengi", "mine.txt"))).toBe(false);
    expect(report.replaced.map((row) => row.targetId).sort()).toEqual(["claude", "cursor"]);
    w.close();
  });

  describe("while the member edits the folder of a team plugin", () => {
    type World = Awaited<ReturnType<typeof world>>;
    type Row = ReturnType<World["publish"]>;
    const ITEM = { teamId: "team-a", name: "pengi" };

    /** The hooks of one version, in the form each tool reads. */
    const hooks = (body: string) => [
      { path: "hooks/hooks.json", text: JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: `echo ${body}` }] }] } }) },
      { path: "hooks/cursor-hooks.json", text: JSON.stringify({ hooks: { sessionStart: [{ command: `echo ${body}` }] } }) },
      { path: "hooks/agy-hooks.json", text: JSON.stringify({ team: { SessionStart: [{ command: `echo ${body}` }] } }) },
    ];
    const version = (w: World, number: number, body: string, teamId = "team-a") => w.publish(number, body, "pengi", teamId, hooks(body));
    const held = (w: World) => join(w.home, ".agent-memory", "team-versions", "plugins");
    /** What the server answers from now on. */
    const live = (row: Row) => {
      panel!.always("team-catalog-list", { body: { code: 0, data: { items: [row.item] } } });
      panel!.always("team-catalog-get", { body: { code: 0, data: { item: row.item, files: row.files } } });
    };
    const offline = () => {
      panel!.always("team-catalog-list", { status: 500, body: {} });
      panel!.always("team-catalog-get", { status: 500, body: {} });
    };
    const bytes = (dir: string) => sealTree(dir).then((sealed) => sealed.contentHash, () => null);
    const record = async (w: World) => (await w.store.readManaged())!.catalogItems[0]!;
    const toolCopies = async (w: World) => Object.fromEntries(await Promise.all(ALL.map(async (tool) => [tool, await bytes(w.copies[tool])] as const)));
    /** The text of the skill that each tool holds. */
    const bodies = async (w: World) =>
      Object.fromEntries(await Promise.all(ALL.map(async (tool) => [tool, await readFile(join(w.copies[tool], "skills", "child", "SKILL.md"), "utf8").catch(() => null)] as const)));
    const all = (body: string) => Object.fromEntries(ALL.map((tool) => [tool, body]));
    const commands = (w: World) => ({
      claude: w.claude.verbs("install", "update", "uninstall").length,
      codex: w.codex.calls.filter((argv) => argv[1] === "add" || argv[1] === "remove").length,
      agy: w.agy.calls.length,
    });
    const noCommand = { claude: 0, codex: 0, agy: 0 };
    const forget = (w: World) => {
      w.claude.calls.length = 0;
      w.codex.calls.length = 0;
      w.agy.calls.length = 0;
    };

    /** Version 1 is in all four tools, with its hooks. */
    async function installed() {
      const w = await world();
      await w.catalog.changeOptIn(ITEM, true);
      live(version(w, 1, "team-1"));
      await w.sync();
      expect(await bodies(w)).toEqual(all("team-1"));
      forget(w);
      return w;
    }

    /** The member changes the skill and the command of a hook. Returns the bytes of the folder, which must stay. */
    async function edit(w: World) {
      await writeAt(w.plugin, "skills/child/SKILL.md", "mine");
      await writeAt(w.plugin, "hooks/hooks.json", hooks("mine")[0]!.text);
      return bytes(w.plugin);
    }

    async function hooksOfTheTeam(w: World, body: string) {
      // Antigravity loads the file that the app writes. The other tools read the hooks file of the plugin.
      expect(await readFile(join(w.copies.agy, "hooks.json"), "utf8")).toContain(`echo ${body}`);
      for (const tool of ["claude", "codex", "cursor"] as const) expect(await readFile(join(w.copies[tool], "hooks", "hooks.json"), "utf8")).toContain(`echo ${body}`);
      expect(await readFile(w.configFile, "utf8")).toContain("trusted_hash");
    }

    it("runs the team version with its hooks in all four tools, and leaves the folder alone", async () => {
      const w = await installed();
      const mine = await edit(w);

      const report = await w.sync({ force: true });

      expect(report.limitations).toEqual([]);
      expect(report.issues).toEqual([]);
      expect(await bodies(w)).toEqual(all("team-1"));
      await hooksOfTheTeam(w, "team-1");
      expect(await bytes(w.plugin)).toBe(mine);
      expect(await bytes(join(held(w), "pengi"))).toBe((await record(w)).held!.contentHash);
      expect(await record(w)).toMatchObject({ version: 1, held: { version: 1 } });
    });

    it("merges the edit after a quiet time, and gives all four tools the newer version with its hooks in the same sync", async () => {
      const w = await installed();
      const first = version(w, 1, "team-1");
      await writeAt(w.plugin, "notes.md", "my note");
      // The version that the edit started from, which the merge reads.
      panel!.always("team-catalog-history-get", {
        body: {
          code: 0,
          data: {
            version: { version: 1, content_hash: first.item.content_hash, file_count: first.item.file_count, total_bytes: first.item.total_bytes, description: "", note: "", updated_by: "ann", approved_by: null, request_id: null, changes: null, created_at_ms: 1 },
            files: first.files,
          },
        },
      });
      live(version(w, 2, "team-2"));
      /** The newest change time in the folder of the member, which the quiet time is measured from. */
      const newest = async () => {
        const paths = [".", ...(await readdir(w.plugin, { recursive: true }))];
        return Math.max(...(await Promise.all(paths.map((path) => stat(join(w.plugin, path)).then((info) => Math.max(info.mtimeMs, info.ctimeMs))))));
      };
      const changed = await newest();
      expect((await w.sync()).merges).toMatchObject([{ outcome: "waiting", version: 2 }]);
      // A pass that waits writes nothing into the folder, else the folder would never be quiet.
      expect(await newest()).toBe(changed);
      expect(await record(w)).toMatchObject({ version: 1, held: { version: 2 } });
      w.clock.ahead = 11 * 60_000;
      const downloads = panel!.count("team-catalog-get");
      forget(w);

      const report = await w.enqueue(() => w.sync());

      expect(report.merges).toMatchObject([{ outcome: "merged", version: 2 }]);
      expect(panel!.count("team-catalog-get")).toBe(downloads);
      expect(await record(w)).toMatchObject({ version: 2, held: { version: 2 }, updatedFrom: 1, backup: expect.any(String) });
      expect(await readFile(join(w.plugin, "notes.md"), "utf8")).toBe("my note");
      expect(await readFile(join(w.plugin, "skills", "child", "SKILL.md"), "utf8")).toBe("team-2");
      expect(await bodies(w)).toEqual(all("team-2"));
      await hooksOfTheTeam(w, "team-2");
      // The tools had the newer version before the merge, and the merge itself starts no command in them.
      expect(commands(w)).toEqual(noCommand);
    });

    it.each(["cursor", "agy"] as const)("leaves out of %s a hook that the member already runs from the plugin folder", async (tool) => {
      const w = await world();
      await w.catalog.changeOptIn(ITEM, true);
      // The command of each tool names a script of the plugin, and the member starts that script by hand.
      const command = "node pengi_DIR/scripts/start.js";
      const extra = [
        { path: "hooks/cursor-hooks.json", text: JSON.stringify({ hooks: { sessionStart: [{ command }] } }) },
        { path: "hooks/agy-hooks.json", text: JSON.stringify({ team: { SessionStart: [{ command }] } }) },
        { path: "scripts/start.js", text: "start\n" },
      ];
      const own = `node ${join(w.plugin, "scripts", "start.js")}`;
      const member =
        tool === "cursor"
          ? { file: join(w.home, ".cursor", "hooks.json"), body: { hooks: { sessionStart: [{ command: own }] } } }
          : { file: join(w.home, ".gemini", "config", "hooks.json"), body: { mine: { SessionStart: [{ command: own }] } } };
      await mkdir(dirname(member.file), { recursive: true });
      await writeFile(member.file, JSON.stringify(member.body));
      const hookFile = join(w.copies[tool], tool === "cursor" ? join(".cursor-plugin", "plugin.json") : "hooks.json");
      const written = () => readFile(hookFile, "utf8").catch(() => "");
      live(w.publish(1, "team-1", "pengi", "team-a", extra));
      await w.sync();
      expect(await written()).not.toContain("start.js");

      await writeAt(w.plugin, "skills/child/SKILL.md", "mine");
      const mine = await bytes(w.plugin);
      await w.sync({ force: true });

      expect((await record(w)).held).toBeDefined();
      expect(await written()).not.toContain("start.js");
      const copy = await bytes(w.copies[tool]);
      const time = await stat(hookFile).then((info) => info.mtimeMs, () => null);

      await w.sync({ force: true });

      expect(await bytes(w.copies[tool])).toBe(copy);
      expect(await stat(hookFile).then((info) => info.mtimeMs, () => null)).toBe(time);
      expect(await bytes(w.plugin)).toBe(mine);
    });

    it("runs a newer team version while the folder stays on the version before", async () => {
      const w = await installed();
      const mine = await edit(w);
      live(version(w, 2, "team-2"));

      const report = await w.sync();

      expect(report.limitations).toEqual([]);
      expect(await bodies(w)).toEqual(all("team-2"));
      await hooksOfTheTeam(w, "team-2");
      expect(await bytes(w.plugin)).toBe(mine);
      expect(await record(w)).toMatchObject({ version: 1, held: { version: 2 } });
    });

    it("runs the team version when the edit broke the manifest of the folder", async () => {
      const w = await installed();
      await writeAt(w.plugin, ".claude-plugin/plugin.json", "{");
      await writeAt(w.plugin, ".codex-plugin/plugin.json", "{");
      await writeAt(w.plugin, ".antigravity-plugin/plugin.json", "{");
      const mine = await bytes(w.plugin);

      await w.sync({ force: true });

      expect(await bodies(w)).toEqual(all("team-1"));
      expect(await bytes(w.plugin)).toBe(mine);
    });

    it("repairs in the first sync the tools that lost the plugin or hold the edit", async () => {
      const w = await installed();
      const mine = await edit(w);
      // As an earlier build left it: Claude Code has no plugin, and Antigravity and Cursor have the edited copy.
      w.claude.plugins.length = 0;
      await rm(w.copies.claude, { recursive: true, force: true });
      for (const tool of ["agy", "cursor"] as const) {
        await rm(w.copies[tool], { recursive: true, force: true });
        await cp(w.plugin, w.copies[tool], { recursive: true });
      }
      const edited = (await hashTree(w.plugin)) as { ok: true; hash: string; modeHash: string };
      const file = (await w.store.readManaged())!;
      const asEdited = (rows: typeof file.agyPlugins) => rows.map((row) => ({ ...row, contentHash: edited.hash, treeHash: edited.modeHash }));
      // What the earlier build measured does not fit the list of this one, so its first pass is a full one.
      const { providerFingerprints: _measured, ...rest } = file;
      await w.store.writeManaged({ ...rest, agyPlugins: asEdited(file.agyPlugins), cursorPlugins: asEdited(file.cursorPlugins) });

      await w.sync();

      expect(await bodies(w)).toEqual(all("team-1"));
      expect(w.claude.plugins.map((row) => row.id)).toEqual([ID]);
      await hooksOfTheTeam(w, "team-1");
      expect(await bytes(w.plugin)).toBe(mine);
    });

    it("does not use a package that does not prove its hash", async () => {
      const w = await installed();
      const mine = await edit(w);
      const before = await toolCopies(w);
      const next = version(w, 2, "team-2");
      live({ item: next.item, files: version(w, 2, "forged").files });

      const report = await w.sync({ force: true });

      expect(report.issues).toContain("package_rejected");
      expect(await toolCopies(w)).toEqual(before);
      expect(await bytes(join(held(w), "pengi"))).toBeNull();
      expect((await record(w)).held).toBeUndefined();
      expect(await bytes(w.plugin)).toBe(mine);
    });

    it("does not use a held copy that was changed, and makes it again", async () => {
      const w = await installed();
      const mine = await edit(w);
      await w.sync();
      await writeAt(join(held(w), "pengi"), "skills/child/SKILL.md", "tampered");

      await w.managedHome.reconcileOnce({ force: true });

      expect(await bodies(w)).toEqual(all("team-1"));

      await w.sync({ force: true });

      expect(await readFile(join(held(w), "pengi", "skills", "child", "SKILL.md"), "utf8")).toBe("team-1");
      expect(await bodies(w)).toEqual(all("team-1"));
      expect(await bytes(w.plugin)).toBe(mine);
    });

    it.each([
      ["no tool copy is touched", false],
      ["also a tool that holds the edit or nothing", true],
    ])("leaves the tools as they are with no held copy and no server: %s", async (_case, damaged) => {
      const w = await installed();
      const mine = await edit(w);
      if (damaged) {
        await rm(w.copies.claude, { recursive: true, force: true });
        await writeAt(w.copies.cursor, "skills/child/SKILL.md", "mine");
      }
      const before = await toolCopies(w);
      offline();

      await w.sync();
      await w.sync({ force: true });

      expect(await toolCopies(w)).toEqual(before);
      expect(commands(w)).toEqual(noCommand);
      expect((await w.state()).records).toEqual({ claude: ["pengi"], codex: ["pengi"], agy: ["pengi"], cursor: ["pengi"] });
      expect(await bytes(w.plugin)).toBe(mine);

      live(version(w, 1, "team-1"));
      await w.sync({ force: true });

      expect(await readFile(join(w.copies.claude, "skills", "child", "SKILL.md"), "utf8")).toBe("team-1");
      expect(await bytes(join(held(w), "pengi"))).not.toBeNull();
      expect(await bytes(w.plugin)).toBe(mine);
    });

    it.each([
      ["with no held copy", false],
      ["with a held copy", true],
    ])("keeps the tool copies of a recorded plugin whose folder is gone, %s, until a sync installs it again", async (_case, wasEdited) => {
      const w = await installed();
      if (wasEdited) {
        await edit(w);
        await w.sync();
        forget(w);
      }
      await rm(w.plugin, { recursive: true });
      offline();

      await w.sync({ force: true });

      expect(await bodies(w)).toEqual(all("team-1"));
      expect(commands(w)).toEqual(noCommand);
      expect((await w.state()).records).toEqual({ claude: ["pengi"], codex: ["pengi"], agy: ["pengi"], cursor: ["pengi"] });

      live(version(w, 1, "team-1"));
      await w.sync();

      expect(await bytes(w.plugin)).not.toBeNull();
      expect(await readdir(held(w)).catch(() => [])).toEqual([]);
      expect(await bodies(w)).toEqual(all("team-1"));
    });

    it("removes the tool copies, the held copy and the folder at Uninstall, which needs a login", async () => {
      const w = await installed();
      const mine = await edit(w);
      await w.sync();
      const before = await toolCopies(w);
      const credential = (await w.store.readCredential())!;
      await w.store.deleteCredential();

      expect(await w.catalog.changeOptIn(ITEM, false)).toEqual({ ok: false, reason: "signed_out" });
      await w.sync({ force: true });

      expect(await toolCopies(w)).toEqual(before);
      expect(await bytes(w.plugin)).toBe(mine);
      expect(await bytes(join(held(w), "pengi"))).not.toBeNull();

      await w.store.writeCredential(credential);
      expect(await w.catalog.changeOptIn(ITEM, false)).toEqual({ ok: true });
      await w.sync();

      expect(await w.state()).toEqual(nothing);
      expect(await exists(w.plugin)).toBe(false);
      expect(await readdir(held(w))).toEqual([]);
    });

    it.each(["u1", "u2"])("drops the held copy when the account %s asks for the plugin of this name from another team", async (userId) => {
      const w = await installed();
      const mine = await edit(w);
      await w.sync();
      const credential = (await w.store.readCredential())!;
      await w.store.writeCredential({ ...credential, account: { ...credential.account, userId } });
      await w.store.writeManaged({ ...(await w.store.readManaged())!, optedIn: [{ teamId: "team-b", name: "pengi", userId }] });
      live(version(w, 1, "other-team", "team-b"));

      await w.sync();

      expect(await readdir(held(w))).toEqual([]);
      expect(await record(w)).toMatchObject({ teamId: "team-a" });
      expect((await record(w)).held).toBeUndefined();
      expect(await bytes(w.plugin)).toBe(mine);
    });

    it("uses the held copy with no server, and keeps it when the newer version cannot be read", async () => {
      const w = await installed();
      const mine = await edit(w);
      await w.sync();
      offline();
      w.claude.plugins.length = 0;
      await rm(w.copies.claude, { recursive: true, force: true });

      await w.sync({ force: true });

      expect(await bodies(w)).toEqual(all("team-1"));
      expect(w.claude.plugins.map((row) => row.id)).toEqual([ID]);

      live(version(w, 2, "team-2"));
      panel!.always("team-catalog-get", { status: 500, body: {} });
      const report = await w.sync({ force: true });

      expect(report.issues).toEqual(["download_failed"]);
      expect(await bodies(w)).toEqual(all("team-1"));
      expect(await record(w)).toMatchObject({ version: 1, held: { version: 1 } });
      expect(await bytes(w.plugin)).toBe(mine);
    });

    /** The held copy and its record go, and the tools run the version that the record names now. */
    async function closed(w: World, expected: { version: number; updatedFrom?: number }, body: string) {
      expect(await readdir(held(w))).toEqual([]);
      const row = await record(w);
      expect(row.held).toBeUndefined();
      expect({ version: row.version, updatedFrom: row.updatedFrom }).toEqual({ updatedFrom: undefined, ...expected });
      expect(await bodies(w)).toEqual(all(body));
    }

    it("closes an edit that was approved with the same content", async () => {
      const w = await installed();
      await edit(w);
      await w.sync();
      const next = version(w, 2, "mine");
      for (const file of next.files) await writeAt(w.plugin, file.path, Buffer.from(file.content, "base64").toString("utf8"));
      const mine = await bytes(w.plugin);
      live(next);

      await w.sync();

      await closed(w, { version: 2, updatedFrom: 1 }, "mine");
      expect(await bytes(w.plugin)).toBe(mine);
    });

    it("closes an edit that the member undid, at the same version and at a newer one", async () => {
      const w = await installed();
      const team = await bytes(w.plugin);
      for (const [number, body] of [[1, "team-1"], [2, "team-2"]] as const) {
        await edit(w);
        live(version(w, number, body));
        await w.sync();
        expect((await record(w)).held).toBeDefined();
        for (const file of version(w, 1, "team-1").files) await writeAt(w.plugin, file.path, Buffer.from(file.content, "base64").toString("utf8"));
        expect(await bytes(w.plugin)).toBe(team);

        await w.sync();

        await closed(w, number === 1 ? { version: 1 } : { version: 2, updatedFrom: 1 }, body);
      }
    });

    /** The buttons of the card, over the same store and panel. */
    async function buttons(w: World, run: (changes: ReturnType<typeof createTeamChanges>, treeHash: string) => Promise<unknown>, after: () => Promise<unknown> = w.sync) {
      const controller = new AbortController();
      const changes = createTeamChanges({
        store: w.store,
        readSettings: async () => ({ origin: panel!.origin, deviceName: "laptop", instanceId: "inst-1" }),
        api: createInventoryApi({ signal: controller.signal }),
        paths: w.paths,
        dataDir: join(tmp, "data"),
        findGit: async () => GIT,
        enqueue: w.enqueue,
        reconcile: after,
      });
      const local = (await readLocalTeamTree(w.plugin, await record(w), process.platform))!;
      expect(await run(changes, local.hash)).toEqual({ state: "ok" });
      controller.abort();
    }

    it("closes the edit and drops the held copy when the member takes the team version", async () => {
      const w = await installed();
      await edit(w);
      live(version(w, 2, "team-2"));
      await w.sync();

      await buttons(w, (changes, treeHash) => changes.discard({ ...ITEM, treeHash, serverVersion: 2 }));

      await closed(w, { version: 2 }, "team-2");
    });

    /** An open edit and a version 2 that changes another file, so the edit can be merged with no conflict. */
    async function mergeable() {
      const w = await installed();
      const next = version(w, 2, "team-1");
      // Version 2 changes another file than the edit, so the merge has no conflict.
      const added = w.publish(2, "team-1", "pengi", "team-a", [...hooks("team-1"), { path: "skills/added/SKILL.md", text: "new in 2" }]);
      await writeAt(w.plugin, "skills/child/SKILL.md", "mine");
      live(added);
      panel!.always("team-catalog-history-get", { body: { code: 0, data: { version: { ...next.item, note: "", approved_by: null, request_id: null, changes: null }, files: version(w, 1, "team-1").files } } });
      await w.sync();
      expect(await record(w)).toMatchObject({ version: 1, held: { version: 2 } });
      forget(w);
      return w;
    }
    const merge = (changes: ReturnType<typeof createTeamChanges>, treeHash: string) => changes.mergeAccept({ ...ITEM, treeHash, serverVersion: 2, results: [], takes: [] });

    it("keeps the held copy through a button when the sync after it cannot read the server", async () => {
      const w = await mergeable();
      let reads = -1;

      await buttons(w, merge, async () => {
        offline();
        w.claude.plugins.length = 0;
        await rm(w.copies.claude, { recursive: true, force: true });
        const before = panel!.count("team-catalog-get");
        await w.sync({ force: true });
        reads = panel!.count("team-catalog-get") - before;
      });

      expect(reads).toBe(0);
      expect(await record(w)).toMatchObject({ version: 2, held: { version: 2 } });
      expect(await readdir(held(w))).toEqual(["pengi"]);
      // Claude Code lost its copy and gets it again from the held version, with the file that version 2 added.
      expect(w.claude.plugins.map((row) => row.id)).toEqual([ID]);
      for (const tool of ALL) expect(Object.keys(await skillsIn(w.copies[tool])).sort(), tool).toEqual(["added", "child"]);
    });

    it("keeps the held copy after a merge that leaves the folder edited", async () => {
      const w = await mergeable();

      await buttons(w, merge);

      expect(await readFile(join(w.plugin, "skills", "child", "SKILL.md"), "utf8")).toBe("mine");
      expect(await record(w)).toMatchObject({ version: 2, held: { version: 2 } });
      expect(await bodies(w)).toEqual(all("team-1"));
      await hooksOfTheTeam(w, "team-1");
      expect(commands(w)).toEqual(noCommand);
    });

    it("does no download, command or write in a second pass, also after a restart of the app", async () => {
      const w = await installed();
      const mine = await edit(w);
      await w.sync();
      forget(w);
      const downloads = panel!.count("team-catalog-get");
      const stamp = async () => (await stat(join(held(w), "pengi"))).ino;
      const made = await stamp();
      const file = await w.store.readManaged();

      await w.sync();
      await w.services().sync();

      expect(panel!.count("team-catalog-get")).toBe(downloads);
      expect(commands(w)).toEqual(noCommand);
      expect(await stamp()).toBe(made);
      expect(await w.store.readManaged()).toEqual(file);
      expect(await bytes(w.plugin)).toBe(mine);
    });

    it("makes the held copy again when an older app wrote the record without it", async () => {
      const w = await installed();
      const mine = await edit(w);
      await w.sync();
      const file = (await w.store.readManaged())!;
      await w.store.writeManaged({ ...file, catalogItems: file.catalogItems.map(({ held: _held, ...row }) => row) });
      await writeAt(join(held(w), ".tmp-left"), "skills/child/SKILL.md", "staged and left");

      await w.sync();

      expect(await record(w)).toMatchObject({ held: { version: 1 } });
      expect(await readdir(held(w))).toEqual(["pengi"]);
      expect(await bytes(w.plugin)).toBe(mine);
    });

    it("writes and reads no held copy through a linked folder", async () => {
      const w = await installed();
      const mine = await edit(w);
      const elsewhere = join(tmp, "elsewhere");
      await mkdir(elsewhere, { recursive: true });
      await symlink(elsewhere, join(w.home, ".agent-memory", "team-versions"));
      const before = await toolCopies(w);

      const report = await w.sync({ force: true });

      expect(report.issues).toEqual(["write_failed"]);
      expect(await readdir(elsewhere)).toEqual([]);
      expect(await toolCopies(w)).toEqual(before);
      expect(await bytes(w.plugin)).toBe(mine);
    });

    it("gives no tool a held copy that is reached through a link, and removes nothing through it", async () => {
      const w = await installed();
      const mine = await edit(w);
      await w.sync();
      const elsewhere = join(tmp, "elsewhere");
      await rename(join(w.home, ".agent-memory", "team-versions"), elsewhere);
      await symlink(elsewhere, join(w.home, ".agent-memory", "team-versions"));
      w.claude.plugins.length = 0;
      await rm(w.copies.claude, { recursive: true, force: true });

      await w.managedHome.reconcileOnce({ force: true });

      expect(await exists(w.copies.claude)).toBe(false);
      expect(await bytes(w.plugin)).toBe(mine);

      for (const file of version(w, 1, "team-1").files) await writeAt(w.plugin, file.path, Buffer.from(file.content, "base64").toString("utf8"));
      await w.sync();

      expect(await readdir(join(elsewhere, "plugins"))).toEqual(["pengi"]);
    });

    it("holds the team version by the recorded name when the member also changed the letter case of the folder", async () => {
      const w = await installed();
      // Only a disk that ignores case reads the two names as one folder.
      const upper = join(dirname(w.plugin), "Pengi");
      if (!(await exists(upper))) return;
      await rename(w.plugin, join(dirname(w.plugin), "respelling"));
      await rename(join(dirname(w.plugin), "respelling"), upper);
      const mine = await edit(w);
      live(version(w, 2, "team-2"));

      await w.sync({ force: true });

      expect(await readdir(dirname(w.plugin))).toEqual(["Pengi"]);
      expect(await readdir(held(w))).toEqual(["pengi"]);
      expect(await bodies(w)).toEqual(all("team-2"));
      expect(await bytes(upper)).toBe(mine);
    });

    it("makes no held copy for a folder that only holds a compiled Python file, and repairs it", async () => {
      const w = await installed();
      await writeAt(w.plugin, "scripts/__pycache__/helper.cpython-313.pyc", "compiled");

      await w.sync();

      expect(await exists(join(held(w), "pengi"))).toBe(false);
      expect(await bodies(w)).toEqual(all("team-1"));
      expect((await record(w)).held).toBeUndefined();
    });
  });

  describe("the background check installs a new team version while the daemon runs", () => {
    type World = Awaited<ReturnType<typeof world>>;
    type Row = ReturnType<World["publish"]>;

    /** The check as the daemon wires it, with a pass built like the one there. Ticks are driven by the test. */
    function background(w: World) {
      let passes = 0;
      const pass = () =>
        w.enqueue(async () => {
          passes++;
          const pulled = await w.catalog.syncOnce();
          const report = await w.managedHome.reconcileOnce();
          const names = new Set(((await w.store.readManaged())?.catalogItems ?? []).map((row) => row.name));
          check.passEnded(pulled.stamp !== undefined && passSettled(pulled, report, names) ? pulled.stamp : undefined);
          return report;
        });
      const check = createTeamUpdateCheck({
        stamp: w.catalog.catalogStamp,
        sync: pass,
        intervalMs: 1000,
        setTimer: () => () => {},
        log: console.error,
      });
      return { check, pass, passes: () => passes };
    }

    const list = (...listed: Row[]) => panel!.queue("team-catalog-list", { body: { code: 0, data: { items: listed.map((row) => row.item) } } });
    const get = (row: Row) => panel!.queue("team-catalog-get", { body: { code: 0, data: { item: row.item, files: row.files } } });
    /** One tick that runs a pass asks for the list twice: for the stamp, then in the pass. */
    const newCatalog = (...listed: Row[]) => {
      list(...listed);
      list(...listed);
      for (const row of listed) get(row);
    };

    /** Version 1 of the plugin is in all four tools and that pass settled. */
    async function installed(options: { timeoutMs?: number } = {}) {
      const w = await world(options);
      await w.catalog.changeOptIn({ teamId: "team-a", name: "pengi" }, true);
      const bg = background(w);
      w.serve(w.publish(1, "body-1"));
      await bg.pass();
      expect(await w.state()).toMatchObject({ claude: [ID], codex: [ID], agy: ["pengi"], cursor: ["pengi"] });
      w.claude.calls.length = 0;
      w.codex.calls.length = 0;
      w.agy.calls.length = 0;
      return { ...w, ...bg };
    }

    const version = async (w: World) => (await w.store.readManaged())?.catalogItems.map((row) => `${row.name}@${row.version}`);
    const listCount = () => panel!.count("team-catalog-list");
    const getCount = () => panel!.count("team-catalog-get");
    /** Everything a failed or held update must leave as it was. */
    const onDisk = async (w: World) => ({
      team: await hashTree(w.plugin),
      tools: await Promise.all(ALL.map((tool) => hashTree(w.copies[tool]))),
      managed: await readFile(join(w.storeDir, "managed.json"), "utf8"),
    });
    const quiet = (w: World) => expect([w.claude.calls, w.codex.calls, w.agy.calls]).toEqual([[], [], []]);

    it("installs changed content in every tool although the manifest version did not change", async () => {
      const w = await installed();
      const lists = listCount();
      newCatalog(w.publish(2, { child: "body-1", extra: "body-new" }));

      await w.check.tick();

      for (const dir of [w.plugin, ...ALL.map((tool) => w.copies[tool])]) {
        expect(await skillsIn(dir)).toEqual({ child: "body-1", extra: "body-new" });
      }
      expect(await version(w)).toEqual(["pengi@2"]);
      expect(listCount() - lists).toBe(2);
      expect(panel!.count("inventory-replace") + panel!.count("inventory-list")).toBe(0);
      w.close();
    });

    it("costs one list request when nothing changed: no download and no tool command", async () => {
      const w = await installed();
      const [lists, gets] = [listCount(), getCount()];
      list(w.publish(1, "body-1"));

      await w.check.tick();

      expect([listCount() - lists, getCount() - gets]).toEqual([1, 0]);
      expect(w.passes()).toBe(1);
      quiet(w);
      w.close();
    });

    it.each([
      ["answers an error", { status: 500, body: {} }, {}],
      ["does not answer in time", { hang: true }, { timeoutMs: 300 }],
    ])("keeps version 1 when the download %s, and installs on a later check", async (_what, answer, options) => {
      const w = await installed(options);
      const before = await onDisk(w);
      const next = w.publish(2, "body-2");
      list(next);
      list(next);
      panel!.queue("team-catalog-get", answer);

      await w.check.tick();

      expect(await onDisk(w)).toEqual(before);
      newCatalog(next);
      await w.check.tick();
      expect(await version(w)).toEqual(["pengi@2"]);
      expect(await skillsIn(w.copies.claude)).toEqual({ child: "body-2" });
      w.close();
    });

    it.each([
      ["answers an error", { status: 500, body: {} }, {}],
      ["does not answer in time", { hang: true }, { timeoutMs: 300 }],
    ])("changes nothing when the list of the pass %s, and installs on a later check", async (_what, answer, options) => {
      const w = await installed(options);
      const before = await onDisk(w);
      const next = w.publish(2, "body-2");
      list(next);
      panel!.queue("team-catalog-list", answer);
      const gets = getCount();

      await w.check.tick();

      expect(w.passes()).toBe(2);
      expect(getCount()).toBe(gets);
      expect(await onDisk(w)).toEqual(before);
      newCatalog(next);
      await w.check.tick();
      expect(await version(w)).toEqual(["pengi@2"]);
      expect(await skillsIn(w.copies.codex)).toEqual({ child: "body-2" });
      w.close();
    });

    it("holds a copy the member edited: the folder stays, the tools get the new version, and it does not run again", async () => {
      const w = await installed();
      await writeAt(w.plugin, "skills/child/SKILL.md", "mine");
      // An ordinary pass settles what the tools do with an edited folder, so only the new version is left to act on.
      const first = w.publish(1, "body-1");
      list(first);
      get(first);
      await w.pass();
      w.claude.calls.length = 0;
      w.codex.calls.length = 0;
      w.agy.calls.length = 0;
      const before = await onDisk(w);
      const next = w.publish(2, "body-2");
      list(next);
      list(next);
      // One read of the new package serves the copy the app holds and the names of removed skills.
      get(next);
      panel!.queue("team-catalog-history-get", { body: { code: 0, data: { files: [] } } });
      const gets = getCount();

      await w.check.tick();

      expect(getCount() - gets).toBe(1);
      expect((await onDisk(w)).team).toEqual(before.team);
      expect(await version(w)).toEqual(["pengi@1"]);
      for (const tool of ALL) expect((await skillsIn(w.copies[tool])).child, tool).toBe("body-2");
      w.claude.calls.length = 0;
      w.codex.calls.length = 0;
      w.agy.calls.length = 0;
      list(next);
      await w.check.tick();
      quiet(w);
      expect(w.passes()).toBe(3);
      expect(getCount() - gets).toBe(1);
      w.close();
    });

    it("installs nothing of a plugin that the member did not ask for", async () => {
      const w = await installed();
      const next = w.publish(2, "body-2");
      const other = w.publish(1, "other-body", "other");
      list(next, other);
      list(next, other);
      get(next);
      const gets = getCount();

      await w.check.tick();

      expect(getCount() - gets).toBe(1);
      expect(await version(w)).toEqual(["pengi@2"]);
      expect(await readdir(join(w.home, ".agent-memory", "plugins"))).toEqual(["pengi"]);
      expect((await w.state()).claude).toEqual([ID]);
      w.close();
    });

    it("removes a plugin that left the catalog from every tool", async () => {
      const w = await installed();
      list();
      list();

      await w.check.tick();

      expect(await w.state()).toEqual(nothing);
      expect(await exists(w.plugin)).toBe(false);
      w.close();
    });

    describe("with another Codex marketplace that never lists", () => {
      it("says so once and then costs one list request per check", async () => {
        const w = await installed();
        const same = w.publish(1, "body-1");
        // Added the way Codex adds one: its entry moves the config file that the stored fingerprint was taken from.
        await writeFile(w.configFile, `${await readFile(w.configFile, "utf8").catch(() => "")}\n[marketplaces.broken]\n`);
        w.codex.marketplaces.set("broken", join(tmp, "broken"));
        w.codex.fail.when = (argv) => argv[1] === "list" && argv.includes("broken");
        list(same);

        const report = await w.pass();

        const logged = () => vi.mocked(console.error).mock.calls.filter(([line]) => line === "codex plugin list of another marketplace failed").length;
        expect(w.codex.calls).toContainEqual(["plugin", "marketplace", "list", "--json"]);
        expect(w.codex.calls).toContainEqual(["plugin", "list", "--json", "-m", "broken"]);
        expect(logged()).toBe(1);
        const changes = [...w.claude.calls, ...w.codex.calls].filter((argv) => ["add", "install", "update"].includes(argv[1]!));
        expect(changes).toEqual([]);
        expect(report.limitations.filter((row) => row.targetId === "codex")).toEqual([]);
        expect((await w.store.readManaged())?.providerFingerprints?.codex).toBeTruthy();

        w.claude.calls.length = 0;
        w.codex.calls.length = 0;
        const [passes, gets] = [w.passes(), getCount()];
        for (let i = 0; i < 3; i++) {
          list(same);
          await w.check.tick();
        }

        expect([w.passes(), getCount()]).toEqual([passes, gets]);
        quiet(w);
        expect(logged()).toBe(1);
        w.close();
      });
    });

    it("does nothing and logs nothing when the person is signed out", async () => {
      const w = await world({ signedOut: true });
      const bg = background(w);
      await bg.check.tick();
      expect(panel!.requests).toEqual([]);
      expect(bg.passes()).toBe(0);
      expect(console.error).not.toHaveBeenCalled();
      w.close();
    });
  });
});
