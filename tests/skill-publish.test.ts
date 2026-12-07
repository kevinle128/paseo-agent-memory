import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePaths } from "../server/harness-paths";
import {
  CatalogAdminRequired,
  CatalogRequestRefused,
  CatalogWriteForbidden,
  CatalogWriteRejected,
  CatalogWriteStale,
  CatalogWriteUnsupported,
  InventoryApiError,
  type TeamCatalogItemSummary,
} from "../server/inventory-api";
import { sealTree } from "./seal-tree";
import { createSkillPublish, type SkillPublishDeps } from "../server/skill-publish";
import type { LocatedSkill } from "../server/skill-scanner";
import type { CredentialFile, ManagedFile } from "../server/store";

const SECRET = "pam-test-key-9f3a/SECRET";
const REQUEST_ID = "tcreq-AbCdEf123456";
const NOW = Date.parse("2026-06-01T00:00:00.000Z");
const TEAMS = [
  { teamId: "team-a", name: "game-studio" },
  { teamId: "team-b", name: "tools" },
];

let root = "";
let dir = "";

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  root = await realpath(await mkdtemp(join(tmpdir(), "skill-publish-")));
  dir = join(root, "cocos-build-ios");
  await mkdir(join(dir, "scripts"), { recursive: true });
  await writeFile(join(dir, "SKILL.md"), "# cocos build ios\n");
  await writeFile(join(dir, "scripts", "build.sh"), "#!/bin/sh\n");
  await writeFile(join(dir, ".env"), `TOKEN=${SECRET}`);
  await writeFile(join(dir, "plugin.json"), JSON.stringify({ name: "cocos-build-ios" }));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

function credential(): CredentialFile {
  return {
    version: 1,
    origin: "https://panel.example",
    instanceId: "inst-1",
    installId: "install-1234",
    keyId: "key-1234",
    key: SECRET,
    expiresAt: "2026-12-01T00:00:00.000Z",
    account: { userId: "u1", username: "ada" },
    teams: [{ name: "game-studio" }],
    deviceName: "laptop",
    savedAt: "2026-01-01T00:00:00.000Z",
  };
}

type SetupOverrides = Omit<Partial<SkillPublishDeps>, "api" | "store"> & {
  api?: Partial<SkillPublishDeps["api"]>;
  store?: Partial<SkillPublishDeps["store"]>;
};

function setup(overrides: SetupOverrides = {}) {
  const upsert = vi.fn(async () => ({ version: 2, fileCount: 2, unchanged: false }));
  const submit = vi.fn(async () => ({ requestId: REQUEST_ID, fileCount: 2 }));
  const listTeams = vi.fn(async () => TEAMS);
  const { api, store, ...rest } = overrides;
  const deps: SkillPublishDeps = {
    readSettings: async () => ({ origin: "https://panel.example", instanceId: "inst-1" }) as Awaited<ReturnType<SkillPublishDeps["readSettings"]>>,
    paths: resolvePaths({ SHELL: "/bin/zsh" }, root),
    locateSkills: async () => [],
    now: () => NOW,
    home: () => root,
    ...rest,
    api: { listTeams, upsertTeamCatalog: upsert, submitTeamCatalogRequest: submit, listTeamCatalog: async () => [], ...api },
    store: { readCredential: async () => credential(), readManaged: async () => null, ...store },
  };
  return { svc: createSkillPublish(deps), upsert, submit, listTeams };
}

const source = () => ({ path: dir });

describe("preview", () => {
  it("lists the files, marks the skipped one, and offers the user's teams", async () => {
    const { svc } = setup();
    const result = await svc.preview({ kind: "plugin", source: source() });
    expect(result).toMatchObject({ state: "ok", defaultName: "cocos-build-ios", folder: "~/cocos-build-ios", teams: TEAMS });
    if (result.state !== "ok") throw new Error("expected ok");
    expect(result.files.find((file) => file.path === ".env")?.skipped).toBe("secret");
    expect(result.files.find((file) => file.path === "SKILL.md")?.skipped).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(JSON.stringify(result)).not.toContain(root);
  });

  it("refuses kind skill: the team catalog holds plugins only", async () => {
    const { svc, upsert } = setup();
    expect(await svc.preview({ kind: "skill", source: source() })).toEqual({ state: "error", code: "plugins_only" });
    expect(
      await svc.publish({ kind: "skill", source: source(), name: "cocos-build-ios", teamId: "team-a", reviewedPaths: ["SKILL.md"], includePaths: ["SKILL.md"] }),
    ).toEqual({ state: "error", code: "plugins_only" });
    expect(upsert).not.toHaveBeenCalled();
  });

  it("normalizes trailing slashes in home and filters unsafe team entries", async () => {
    const { svc } = setup({
      home: () => `${root}/`,
      api: {
        listTeams: async () => [
          { teamId: "team-a", name: `good\u202Ename` },
          { teamId: `leak-${SECRET}`, name: "bad-secret" },
          { teamId: "x".repeat(129), name: "too-long" },
          { teamId: "team-b", name: `has-${SECRET}` },
        ],
      },
    });
    const result = await svc.preview({ kind: "plugin", source: source() });
    expect(result).toMatchObject({
      state: "ok",
      folder: "~/cocos-build-ios",
      teams: [
        { teamId: "team-a", name: "goodname" },
        { teamId: "team-b", name: "team-b" },
      ],
    });
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("reports signed out, a zip and a user with no team", async () => {
    expect(await setup({ store: { readCredential: async () => null } }).svc.preview({ kind: "plugin", source: source() })).toEqual({ state: "error", code: "signed_out" });
    expect(await setup().svc.preview({ kind: "plugin", source: { path: join(root, "p.zip") } })).toEqual({ state: "error", code: "zip_unsupported" });
    const none = setup({ api: { listTeams: async () => [] } });
    expect(await none.svc.preview({ kind: "plugin", source: source() })).toEqual({ state: "error", code: "no_team" });
  });

  it("treats an expired key as signed out", async () => {
    const expired = setup({ now: () => Date.parse("2027-01-01T00:00:00.000Z") });
    expect(await expired.svc.preview({ kind: "plugin", source: source() })).toEqual({ state: "error", code: "signed_out" });
    expect(expired.listTeams).not.toHaveBeenCalled();
  });
});

describe("publish", () => {
  const input = (extra: Record<string, unknown> = {}) => ({
    kind: "plugin",
    source: source(),
    name: "cocos-build-ios",
    description: "Build and sign the iOS bundle",
    teamId: "team-a",
    reviewedPaths: ["SKILL.md", "plugin.json", "scripts/build.sh"],
    includePaths: ["SKILL.md", "plugin.json", "scripts/build.sh"],
    ...extra,
  });

  it("sends the plugin files to the chosen team without the secret file", async () => {
    const { svc, upsert } = setup();
    expect(await svc.publish(input())).toEqual({ state: "ok", version: 2, fileCount: 2, unchanged: false });
    const [origin, instanceId, key, sent] = upsert.mock.calls[0] as unknown as [string, string, string, { teamId: string; kind: string; name: string; description: string; files: { path: string }[] }];
    expect([origin, instanceId, key]).toEqual(["https://panel.example", "inst-1", SECRET]);
    expect(sent).toMatchObject({ teamId: "team-a", kind: "plugin", name: "cocos-build-ios", description: "Build and sign the iOS bundle" });
    expect(sent.files.map((file) => file.path).sort()).toEqual(["SKILL.md", "plugin.json", "scripts/build.sh"]);
    expect(JSON.stringify(sent)).not.toContain(SECRET);
  });

  it("sends only the files the admin left ticked, and refuses to drop the manifest", async () => {
    const { svc, upsert } = setup();
    await svc.publish(input({ includePaths: ["plugin.json"] }));
    expect((upsert.mock.calls[0] as unknown as [string, string, string, { files: { path: string }[] }])[3].files.map((file) => file.path)).toEqual(["plugin.json"]);
    expect(await svc.publish(input({ includePaths: ["SKILL.md", "scripts/build.sh"] }))).toEqual({ state: "error", code: "not_a_plugin" });
    expect(upsert).toHaveBeenCalledTimes(1);
  });

  it("previews and publishes a plugin, and refuses when no valid manifest remains included", async () => {
    const pluginDir = join(root, "my-plugin");
    await mkdir(join(pluginDir, ".claude-plugin"), { recursive: true });
    await writeFile(join(pluginDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "my-plugin" }));
    await writeFile(join(pluginDir, "plugin.json"), "{invalid");
    await writeFile(join(pluginDir, "README.md"), "# plugin\n");
    const { svc, upsert } = setup();

    const preview = await svc.preview({ kind: "plugin", source: { path: pluginDir } });
    expect(preview).toMatchObject({ state: "ok", defaultName: "my-plugin" });

    const reviewed = [".claude-plugin/plugin.json", "README.md", "plugin.json"];
    expect(
      await svc.publish({
        kind: "plugin",
        source: { path: pluginDir },
        name: "my-plugin",
        description: "desc",
        teamId: "team-a",
        reviewedPaths: reviewed,
        includePaths: [".claude-plugin/plugin.json", "README.md"],
      }),
    ).toMatchObject({ state: "ok" });
    expect(upsert).toHaveBeenCalledTimes(1);

    // Unticking the only valid manifest (even if an invalid plugin.json stays ticked) is refused.
    expect(
      await svc.publish({
        kind: "plugin",
        source: { path: pluginDir },
        name: "my-plugin",
        description: "desc",
        teamId: "team-a",
        reviewedPaths: reviewed,
        includePaths: ["README.md", "plugin.json"],
      }),
    ).toEqual({ state: "error", code: "not_a_plugin" });
    expect(upsert).toHaveBeenCalledTimes(1);
  });

  it("never sends a file that appeared after the admin looked at the list", async () => {
    const { svc, upsert } = setup();
    await writeFile(join(dir, "token-cache.json"), JSON.stringify({ token: SECRET }));
    expect(await svc.publish(input())).toEqual({ state: "error", code: "changed" });
    // Not even when the client claims to include it: the list it reviewed is the limit.
    expect(await svc.publish(input({ includePaths: ["SKILL.md", "plugin.json", "scripts/build.sh", "token-cache.json"] }))).toEqual({ state: "error", code: "changed" });
    expect(upsert).not.toHaveBeenCalled();
    // A file the admin listed and unticked stays out, and a file that left the folder is no problem.
    expect(await svc.publish(input({ reviewedPaths: ["SKILL.md", "plugin.json", "scripts/build.sh", "token-cache.json", "gone.txt"], includePaths: ["plugin.json"] }))).toMatchObject({ state: "ok" });
    expect((upsert.mock.calls[0] as unknown as [string, string, string, { files: { path: string }[] }])[3].files.map((file) => file.path)).toEqual(["plugin.json"]);
  });

  it("maps a body over the limit of Core to too_large", async () => {
    const { CatalogWriteTooLarge } = await import("../server/inventory-api");
    const big = setup({ api: { upsertTeamCatalog: async () => { throw new CatalogWriteTooLarge(); } } });
    expect(await big.svc.publish(input())).toEqual({ state: "error", code: "too_large" });
  });

  it("refuses a team that is not one of the user's teams, and a bad name, before any upload", async () => {
    const { svc, upsert } = setup();
    expect(await svc.publish(input({ teamId: "team-x" }))).toEqual({ state: "error", code: "team_unknown" });
    expect(await svc.publish(input({ name: "../evil" }))).toEqual({ state: "error", code: "name_invalid" });
    expect(upsert).not.toHaveBeenCalled();
  });

  it("maps a refusal by Core and a network failure to a short code", async () => {
    const forbidden = setup({ api: { upsertTeamCatalog: async () => { throw new CatalogWriteForbidden(); } } });
    expect(await forbidden.svc.publish(input())).toEqual({ state: "error", code: "forbidden" });
    const rejected = setup({ api: { upsertTeamCatalog: async () => { throw new CatalogWriteRejected(); } } });
    expect(await rejected.svc.publish(input())).toEqual({ state: "error", code: "rejected" });
    const down = setup({ api: { upsertTeamCatalog: async () => { throw new InventoryApiError("network"); } } });
    expect(await down.svc.publish(input())).toEqual({ state: "error", code: "network" });
  });

  it("reports an unchanged package", async () => {
    const { svc } = setup({ api: { upsertTeamCatalog: async () => ({ version: 2, fileCount: 2, unchanged: true }) } });
    expect(await svc.publish(input())).toMatchObject({ state: "ok", unchanged: true });
  });

  it("rejects malformed input", async () => {
    const { svc } = setup();
    expect(await svc.publish({ kind: "skill" })).toEqual({ state: "error", code: "bad_response" });
    expect(await svc.preview({ kind: "skill", source: { path: "/a", skillName: "b" } })).toEqual({ state: "error", code: "bad_response" });
  });
});

describe("a plugin Claude Code installed", () => {
  let installDir = "";

  const plugin = () => ({ key: "pengi@market", name: "pengi", marketplace: "market", version: "5.3.3", installReal: installDir, scope: "user" });
  const withPlugin = (extra: SetupOverrides = {}) => setup({ claudePlugins: async () => [plugin()], ...extra });
  const claudeSource = { claudePlugin: "pengi@market" };

  beforeEach(async () => {
    installDir = join(root, "cache", "market", "pengi", "5.3.3");
    await mkdir(join(installDir, ".claude-plugin"), { recursive: true });
    await mkdir(join(installDir, "skills", "pengi"), { recursive: true });
    await writeFile(join(installDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "pengi" }));
    await writeFile(join(installDir, "skills", "pengi", "SKILL.md"), "# pengi");
  });

  const input = (extra: Record<string, unknown> = {}) => ({
    kind: "plugin",
    source: claudeSource,
    name: "pengi",
    description: "",
    teamId: "team-a",
    reviewedPaths: [".claude-plugin/plugin.json", "skills/pengi/SKILL.md"],
    includePaths: [".claude-plugin/plugin.json", "skills/pengi/SKILL.md"],
    ...extra,
  });

  it("previews it under the plugin's name, not the version folder, and shows no absolute path", async () => {
    const result = await withPlugin().svc.preview({ kind: "plugin", source: claudeSource });
    expect(result).toMatchObject({ state: "ok", defaultName: "pengi", folder: "~/cache/market/pengi/5.3.3" });
    if (result.state !== "ok") throw new Error("expected ok");
    expect(result.files.map((file) => file.path)).toEqual([".claude-plugin/plugin.json", "skills/pengi/SKILL.md"]);
    expect(JSON.stringify(result)).not.toContain(root);
  });

  it("finds it only through the installed list: an unknown key or no list is not_found", async () => {
    expect(await withPlugin().svc.preview({ kind: "plugin", source: { claudePlugin: "other@market" } })).toEqual({ state: "error", code: "not_found" });
    expect(await setup().svc.preview({ kind: "plugin", source: claudeSource })).toEqual({ state: "error", code: "not_found" });
    const { svc, upsert } = withPlugin();
    expect(await svc.publish(input({ source: { claudePlugin: "other@market" } }))).toEqual({ state: "error", code: "not_found" });
    expect(upsert).not.toHaveBeenCalled();
  });

  it("refuses a Claude plugin source for a skill and a source that also names a path", async () => {
    const { svc, upsert } = withPlugin();
    expect(await svc.preview({ kind: "skill", source: claudeSource })).toEqual({ state: "error", code: "plugins_only" });
    expect(await svc.publish(input({ kind: "skill" }))).toEqual({ state: "error", code: "plugins_only" });
    expect(await svc.preview({ kind: "plugin", source: { claudePlugin: "pengi@market", path: dir } } as never)).toEqual({ state: "error", code: "bad_response" });
    expect(await svc.preview({ kind: "plugin", source: { claudePlugin: "../../etc@x" } } as never)).toEqual({ state: "error", code: "bad_response" });
    expect(upsert).not.toHaveBeenCalled();
  });

  it("says not_a_plugin when the install folder has no manifest", async () => {
    await rm(join(installDir, ".claude-plugin"), { recursive: true });
    expect(await withPlugin().svc.preview({ kind: "plugin", source: claudeSource })).toEqual({ state: "error", code: "not_a_plugin" });
  });

  it("says too_large in the preview when the plugin is over 10 MB", async () => {
    for (let i = 0; i < 21; i++) await writeFile(join(installDir, `blob-${i}.bin`), Buffer.alloc(499_000, 1));
    expect(await withPlugin().svc.preview({ kind: "plugin", source: claudeSource })).toEqual({ state: "error", code: "too_large" });
  });

  it("publishes the whole plugin as kind plugin, and still refuses a file that was not in the reviewed list", async () => {
    const { svc, upsert } = withPlugin();
    expect(await svc.publish(input())).toEqual({ state: "ok", version: 2, fileCount: 2, unchanged: false });
    const sent = (upsert.mock.calls[0] as unknown as [string, string, string, { kind: string; name: string; files: { path: string }[] }])[3];
    expect(sent).toMatchObject({ kind: "plugin", name: "pengi" });
    expect(sent.files.map((file) => file.path).sort()).toEqual([".claude-plugin/plugin.json", "skills/pengi/SKILL.md"]);
    await writeFile(join(installDir, "skills", "pengi", "extra.md"), "new");
    expect(await svc.publish(input())).toEqual({ state: "error", code: "changed" });
    expect(upsert).toHaveBeenCalledTimes(1);
  });

  it("does not send a link inside the plugin that points out of it", async () => {
    await writeFile(join(root, "outside.txt"), "outside-secret");
    await symlink(join(root, "outside.txt"), join(installDir, "skills", "pengi", "leak.md"));
    const { svc, upsert } = withPlugin();
    const preview = await svc.preview({ kind: "plugin", source: claudeSource });
    if (preview.state !== "ok") throw new Error("expected ok");
    expect(preview.files.find((file) => file.path === "skills/pengi/leak.md")?.skipped).toBe("symlink");
    await svc.publish(input());
    expect(JSON.stringify(upsert.mock.calls)).not.toContain("outside-secret");
  });

  it("finds a copy Agent-Memory installed in Antigravity under its recorded install name", async () => {
    const agy = join(root, ".gemini", "config", "plugins", "pengi-agy");
    await mkdir(join(agy, "skills", "pengi"), { recursive: true });
    await mkdir(join(agy, ".claude-plugin"), { recursive: true });
    await writeFile(join(agy, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "pengi" }));
    await writeFile(join(agy, "skills", "pengi", "SKILL.md"), "# pengi, edited in Antigravity");
    const managed: ManagedFile = { version: 1, symlinks: [], agyPlugins: [{ pluginName: "pengi", installedName: "pengi-agy", contentHash: "a".repeat(64) }], cursorPlugins: [], claudePlugins: [], codexPlugins: [], catalogItems: [] };
    const result = await withPlugin({ store: { readManaged: async () => managed } }).svc.preview({ kind: "plugin", source: claudeSource });
    if (result.state !== "ok") throw new Error("expected ok");
    expect(result.otherCopies).toEqual([{ tool: "agy", folder: "~/.gemini/config/plugins/pengi-agy", differ: 1, onlyThere: 0, managed: true }]);
  });

  it("warns about an Antigravity or Cursor copy with other files, leaves out an equal copy, and marks one Agent-Memory installed", async () => {
    const agy = join(root, ".gemini", "config", "plugins", "pengi");
    const cursor = join(root, ".cursor", "plugins", "local", "pengi");
    for (const copy of [agy, cursor]) {
      await mkdir(join(copy, ".claude-plugin"), { recursive: true });
      await mkdir(join(copy, "skills", "pengi"), { recursive: true });
      await writeFile(join(copy, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "pengi" }));
      await writeFile(join(copy, "skills", "pengi", "SKILL.md"), "# pengi");
    }
    await mkdir(join(agy, "hooks"), { recursive: true });
    await writeFile(join(agy, "hooks", "agy-hooks.json"), "{}");
    await writeFile(join(agy, "skills", "pengi", "SKILL.md"), "# pengi, newer");

    const result = await withPlugin().svc.preview({ kind: "plugin", source: claudeSource });
    if (result.state !== "ok") throw new Error("expected ok");
    expect(result.otherCopies).toEqual([{ tool: "agy", folder: "~/.gemini/config/plugins/pengi", differ: 1, onlyThere: 1, managed: false }]);
    expect(JSON.stringify(result)).not.toContain(root);

    // The copy it names is a path source the preview accepts as it is.
    const switched = await withPlugin().svc.preview({ kind: "plugin", source: { path: result.otherCopies![0]!.folder } });
    expect(switched).toMatchObject({ state: "ok", defaultName: "pengi" });
    if (switched.state !== "ok") throw new Error("expected ok");
    expect(switched.files.map((file) => file.path)).toContain("hooks/agy-hooks.json");
    expect(switched.otherCopies).toBeUndefined();

    const managed: ManagedFile = { version: 1, symlinks: [], agyPlugins: [{ pluginName: "pengi", installedName: "pengi", contentHash: "a".repeat(64) }], cursorPlugins: [], claudePlugins: [], codexPlugins: [], catalogItems: [] };
    // A copy Agent-Memory installed is still compared, so an edit made there is not hidden; it is marked as installed by Agent-Memory.
    const owned = await withPlugin({ store: { readManaged: async () => managed } }).svc.preview({ kind: "plugin", source: claudeSource });
    if (owned.state !== "ok") throw new Error("expected ok");
    expect(owned.otherCopies).toEqual([{ tool: "agy", folder: "~/.gemini/config/plugins/pengi", differ: 1, onlyThere: 1, managed: true }]);
  });

  it("ignores managed cursorPlugins records whose targetDir is outside Cursor's local plugins directory", async () => {
    const external = join(root, "outside-cursor-copy");
    await mkdir(join(external, ".claude-plugin"), { recursive: true });
    await mkdir(join(external, "skills", "pengi"), { recursive: true });
    await writeFile(join(external, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "pengi" }));
    await writeFile(join(external, "skills", "pengi", "SKILL.md"), "# pengi, external");
    const managed: ManagedFile = {
      version: 1,
      symlinks: [],
      agyPlugins: [],
      cursorPlugins: [{ pluginName: "pengi", targetDir: external, contentHash: "a".repeat(64) }],
      claudePlugins: [], codexPlugins: [], catalogItems: [],
    };
    const result = await withPlugin({ store: { readManaged: async () => managed } }).svc.preview({ kind: "plugin", source: claudeSource });
    if (result.state !== "ok") throw new Error("expected ok");
    expect(result.otherCopies).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("outside-cursor-copy");
  });
});

describe("adding a skill to a team plugin", () => {
  let pluginDir = "";
  let sealed = { contentHash: "", diskHash: "" };
  /** Record the team copy as installed now, as the pull does. */
  async function seal(): Promise<void> {
    sealed = await sealTree(pluginDir);
  }
  const TEAM_ITEM: TeamCatalogItemSummary = {
    item_id: "item-pack",
    team_id: "team-a",
    kind: "plugin",
    name: "pack",
    description: "team pack",
    version: 3,
    content_hash: "a".repeat(64),
    file_count: 2,
    total_bytes: 10,
    updated_by: "ann",
    created_at_ms: 1,
    updated_at_ms: 2,
  };
  /** Executable paths recorded at install; defaults to [] like a current install. */
  let executables: string[] | undefined = [];
  const record = (version: number, teamId = "team-a"): ManagedFile => ({
    version: 1,
    symlinks: [],
    agyPlugins: [],
    cursorPlugins: [],
    claudePlugins: [], codexPlugins: [], catalogItems: [{ kind: "plugin", name: "pack", teamId, itemId: "item-pack", version, ...sealed, ...(executables !== undefined ? { executables } : {}) }],
  });
  const at = (folder: string, source = "user") =>
    ({ skill: { name: "cocos-build-ios", source, harness: "claude" }, fileReal: join(folder, "SKILL.md"), openedFile: join(folder, "SKILL.md") }) as unknown as LocatedSkill;
  const team = (extra: SetupOverrides = {}) =>
    setup({
      api: { listTeamCatalog: async () => [TEAM_ITEM] },
      store: { readManaged: async () => record(3) },
      locateSkills: async () => [at(dir)],
      ...extra,
    });
  const addSource = { skillName: "cocos-build-ios", teamPlugin: "pack", teamId: "team-a" };
  const merged = [".claude-plugin/plugin.json", "skills/cocos-build-ios/SKILL.md", "skills/cocos-build-ios/scripts/build.sh", "skills/keep/SKILL.md"];
  const input = (extra: Record<string, unknown> = {}) => ({
    kind: "plugin",
    source: addSource,
    name: "pack",
    description: "team pack",
    teamId: "team-a",
    reviewedPaths: merged,
    includePaths: merged,
    ...extra,
  });

  beforeEach(async () => {
    await rm(join(dir, "plugin.json"));
    executables = [];
    pluginDir = join(root, ".agent-memory", "plugins", "pack");
    await mkdir(join(pluginDir, ".claude-plugin"), { recursive: true });
    await mkdir(join(pluginDir, "skills", "keep"), { recursive: true });
    await writeFile(join(pluginDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "pack" }));
    await writeFile(join(pluginDir, "skills", "keep", "SKILL.md"), "# keep");
    await seal();
  });

  it("previews the team copy plus the skill under skills/<name>/, in the plugin's own team only", async () => {
    const result = await team().svc.preview({ kind: "plugin", source: addSource });
    expect(result).toMatchObject({ state: "ok", defaultName: "pack", folder: "~/cocos-build-ios", teams: [TEAMS[0]] });
    if (result.state !== "ok") throw new Error("expected ok");
    expect(result.files.filter((file) => !file.skipped).map((file) => file.path)).toEqual(merged);
    expect(result.files.find((file) => file.path === "skills/cocos-build-ios/.env")?.skipped).toBe("secret");
    expect(result.replacedSkill).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain(root);
  });

  it("needs the team copy on this machine at the server version, for that very team", async () => {
    const missing = team({ store: { readManaged: async () => null } });
    expect(await missing.svc.preview({ kind: "plugin", source: addSource })).toEqual({ state: "error", code: "team_copy_missing" });
    const otherTeam = team({ store: { readManaged: async () => record(3, "team-b") } });
    expect(await otherTeam.svc.preview({ kind: "plugin", source: addSource })).toEqual({ state: "error", code: "team_copy_missing" });
    const recreated = team({ store: { readManaged: async () => ({ ...record(3), catalogItems: [{ ...record(3).catalogItems[0]!, itemId: "item-old" }] }) } });
    expect(await recreated.svc.preview({ kind: "plugin", source: addSource })).toEqual({ state: "error", code: "team_copy_outdated" });
    const old = team({ store: { readManaged: async () => record(2) } });
    expect(await old.svc.preview({ kind: "plugin", source: addSource })).toEqual({ state: "error", code: "team_copy_outdated" });
    // A version published after the preview blocks the publish too.
    expect(await old.svc.publish(input())).toEqual({ state: "error", code: "team_copy_outdated" });
    expect(old.upsert).not.toHaveBeenCalled();
    const gone = team({ api: { listTeamCatalog: async () => [] } });
    expect(await gone.svc.preview({ kind: "plugin", source: addSource })).toEqual({ state: "error", code: "not_found" });
    await rm(pluginDir, { recursive: true });
    expect(await team().svc.preview({ kind: "plugin", source: addSource })).toEqual({ state: "error", code: "team_copy_missing" });
  });

  it("refuses a team copy that was edited on this machine, at preview and again at publish", async () => {
    const { svc, upsert } = team();
    expect(await svc.preview({ kind: "plugin", source: addSource })).toMatchObject({ state: "ok" });
    await writeFile(join(pluginDir, "skills", "keep", "SKILL.md"), "# edited here");
    expect(await svc.preview({ kind: "plugin", source: addSource })).toEqual({ state: "error", code: "team_copy_modified" });
    expect(await svc.publish(input())).toEqual({ state: "error", code: "team_copy_modified" });
    expect(upsert).not.toHaveBeenCalled();
  });

  it("sends the version of the team copy, and keeps the user's folder when Core says the plugin changed or cannot check", async () => {
    const { svc, upsert } = team();
    await svc.publish(input());
    expect((upsert.mock.calls[0] as unknown as [string, string, string, { expectedVersion?: number }])[3].expectedVersion).toBe(3);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "SKILL.md"), "# cocos build ios\n");
    for (const [error, code] of [[new CatalogWriteStale(), "plugin_changed"], [new CatalogWriteUnsupported(), "server_outdated"]] as const) {
      const failing = team({ api: { listTeamCatalog: async () => [TEAM_ITEM], upsertTeamCatalog: async () => { throw error; } } });
      expect(await failing.svc.publish(input({ includePaths: merged.filter((path) => path !== "skills/cocos-build-ios/scripts/build.sh"), reviewedPaths: merged }))).toEqual({ state: "error", code });
      expect(await readFile(join(dir, "SKILL.md"), "utf8")).toBe("# cocos build ios\n");
    }
    // A plain upload has no team copy to compare, so it sends no expected version.
    const plain = setup();
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ name: "cocos-build-ios" }));
    await plain.svc.publish({ kind: "plugin", source: { path: dir }, name: "cocos-build-ios", teamId: "team-a", reviewedPaths: ["SKILL.md", "plugin.json"], includePaths: ["SKILL.md", "plugin.json"] });
    expect((plain.upsert.mock.calls[0] as unknown as [string, string, string, { expectedVersion?: number }])[3].expectedVersion).toBeUndefined();
  });

  it("finds the skill by name, refuses two folders with that name, and skips plugin copies", async () => {
    const other = join(root, "other-copy");
    await mkdir(other, { recursive: true });
    await writeFile(join(other, "SKILL.md"), "# other");
    expect(await team({ locateSkills: async () => [at(dir), at(dir)] }).svc.preview({ kind: "plugin", source: addSource })).toMatchObject({ state: "ok" });
    expect(await team({ locateSkills: async () => [at(dir), at(other)] }).svc.preview({ kind: "plugin", source: addSource })).toEqual({ state: "error", code: "ambiguous_skill" });
    expect(await team({ locateSkills: async () => [at(other, "third_party_plugin")] }).svc.preview({ kind: "plugin", source: addSource })).toEqual({ state: "error", code: "not_found" });
    expect(await team({ locateSkills: async () => [at(dir), at(other, "third_party_plugin")] }).svc.preview({ kind: "plugin", source: addSource })).toMatchObject({ state: "ok" });
  });

  it("publishes the merged plugin under its own name and team, then deletes the user's own copy and keeps no backup", async () => {
    const { svc, upsert } = team();
    expect(await svc.publish(input({ name: "other" }))).toEqual({ state: "error", code: "name_invalid" });
    expect(await svc.publish(input({ teamId: "team-b" }))).toEqual({ state: "error", code: "team_unknown" });
    expect(upsert).not.toHaveBeenCalled();
    expect(await svc.publish(input())).toEqual({ state: "ok", version: 2, fileCount: 2, unchanged: false, personalCopy: "deleted" });
    const sent = (upsert.mock.calls[0] as unknown as [string, string, string, { kind: string; name: string; teamId: string; files: { path: string; content: string }[] }])[3];
    expect(sent).toMatchObject({ kind: "plugin", name: "pack", teamId: "team-a" });
    expect(sent.files.map((file) => file.path)).toEqual(merged);
    expect(sent.files.find((file) => file.path === "skills/cocos-build-ios/SKILL.md")?.content).toBe("# cocos build ios\n");
    expect(JSON.stringify(sent)).not.toContain(SECRET);
    expect(await stat(dir).then(() => true, () => false)).toBe(false);
    expect(await stat(join(root, ".agent-memory", "backups")).then(() => true, () => false)).toBe(false);
  });

  it("tells the machine the plugin was published, so it is installed here, and does so only after the publish went through", async () => {
    const markInstalled = vi.fn(async () => undefined);
    const { svc } = team({ markInstalled });
    await svc.preview({ kind: "plugin", source: addSource });
    expect(markInstalled).not.toHaveBeenCalled();
    expect(await svc.publish(input({ name: "other" }))).toEqual({ state: "error", code: "name_invalid" });
    expect(markInstalled).not.toHaveBeenCalled();
    const rejected = team({ markInstalled, api: { listTeamCatalog: async () => [TEAM_ITEM], upsertTeamCatalog: async () => { throw new CatalogWriteForbidden(); } } });
    expect(await rejected.svc.publish(input())).toEqual({ state: "error", code: "forbidden" });
    expect(markInstalled).not.toHaveBeenCalled();
    // The personal folder stays when the publish fails.
    expect(await readFile(join(dir, "SKILL.md"), "utf8")).toBe("# cocos build ios\n");
    expect(await svc.publish(input())).toMatchObject({ state: "ok" });
    expect(markInstalled).toHaveBeenCalledWith({ teamId: "team-a", name: "pack" });
  });

  it("installs a plain upload too, and a failed record of the install does not undo the publish", async () => {
    const markInstalled = vi.fn(async () => {
      throw new Error("disk full");
    });
    const plain = setup({ markInstalled });
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ name: "cocos-build-ios" }));
    const result = await plain.svc.publish({ kind: "plugin", source: { path: dir }, name: "cocos-build-ios", teamId: "team-a", reviewedPaths: ["SKILL.md", "plugin.json", "scripts/build.sh"], includePaths: ["SKILL.md", "plugin.json", "scripts/build.sh"] });
    expect(result).toMatchObject({ state: "ok" });
    expect(markInstalled).toHaveBeenCalledWith({ teamId: "team-a", name: "cocos-build-ios" });
    // An upload from a folder deletes nothing.
    expect(await readFile(join(dir, "SKILL.md"), "utf8")).toBe("# cocos build ios\n");
  });

  it("keeps a project skill in its project", async () => {
    const { svc } = team({ locateSkills: async () => [at(dir, "project")] });
    expect(await svc.publish(input())).toMatchObject({ state: "ok", personalCopy: "kept_project" });
    expect(await readFile(join(dir, "SKILL.md"), "utf8")).toBe("# cocos build ios\n");
  });

  describe("as a member of the team", () => {
    const asMember = (extra: SetupOverrides = {}) =>
      team({ store: { readManaged: async () => record(3), readCredential: async () => ({ ...credential(), teams: [{ name: "game-studio", role: "member" }] }) }, ...extra });

    it("sends a request on the version of the team copy, keeps the folder, and records what to do once it is approved", async () => {
      const trackUpload = vi.fn(async () => undefined);
      const markInstalled = vi.fn(async () => undefined);
      const { svc, upsert, submit } = asMember({ trackUpload, markInstalled });
      expect(await svc.publish(input())).toEqual({ state: "requested", fileCount: 2, personalCopy: "kept_pending" });
      expect(upsert).not.toHaveBeenCalled();
      const [origin, instanceId, key, sent] = submit.mock.calls[0] as unknown as [string, string, string, { teamId: string; name: string; baseVersion: number; files: { path: string }[] }];
      expect([origin, instanceId, key]).toEqual(["https://panel.example", "inst-1", SECRET]);
      expect(sent).toMatchObject({ teamId: "team-a", name: "pack", baseVersion: 3 });
      expect(sent.files.map((file) => file.path)).toEqual(merged);
      // The skill folder is still there: nothing is deleted before the admins approve.
      expect(await readFile(join(dir, "SKILL.md"), "utf8")).toBe("# cocos build ios\n");
      expect(markInstalled).toHaveBeenCalledWith({ teamId: "team-a", name: "pack" });
      expect(trackUpload).toHaveBeenCalledWith({
        requestId: REQUEST_ID,
        userId: "u1",
        teamId: "team-a",
        name: "pack",
        personal: { skillName: "cocos-build-ios", dir },
      });
    });

    it("tries to publish first when the role is not known, and sends a request when Core says an admin is required", async () => {
      const refused = team({ api: { listTeamCatalog: async () => [TEAM_ITEM], upsertTeamCatalog: async () => { throw new CatalogAdminRequired(); } } });
      expect(await refused.svc.publish(input())).toMatchObject({ state: "requested", personalCopy: "kept_pending" });
      expect(refused.submit).toHaveBeenCalledTimes(1);
      expect(await readFile(join(dir, "SKILL.md"), "utf8")).toBe("# cocos build ios\n");
    });

    it("keeps a project skill in its project and records nothing to delete", async () => {
      const trackUpload = vi.fn(async () => undefined);
      const { svc } = asMember({ trackUpload, locateSkills: async () => [at(dir, "project")] });
      expect(await svc.publish(input())).toMatchObject({ state: "requested", personalCopy: "kept_project" });
      expect(trackUpload).not.toHaveBeenCalled();
    });

    it("keeps the folder and does not record the install when Core refuses the request", async () => {
      const trackUpload = vi.fn(async () => undefined);
      const markInstalled = vi.fn(async () => undefined);
      for (const [reason, code] of [
        ["request_stale", "request_stale"],
        ["request_limit", "request_limit"],
        ["member_required", "member_required"],
        ["server_outdated", "server_outdated"],
      ] as const) {
        const { svc } = asMember({
          trackUpload,
          markInstalled,
          api: { listTeamCatalog: async () => [TEAM_ITEM], submitTeamCatalogRequest: async () => { throw new CatalogRequestRefused(reason); } },
        });
        expect(await svc.publish(input())).toEqual({ state: "error", code });
      }
      expect(trackUpload).not.toHaveBeenCalled();
      expect(markInstalled).not.toHaveBeenCalled();
      expect(await readFile(join(dir, "SKILL.md"), "utf8")).toBe("# cocos build ios\n");
    });

    it("lets an admin publish at once and never sends a request", async () => {
      const { svc, upsert, submit } = team({ store: { readManaged: async () => record(3), readCredential: async () => ({ ...credential(), teams: [{ name: "game-studio", role: "admin" }] }) } });
      expect(await svc.publish(input())).toMatchObject({ state: "ok", personalCopy: "deleted" });
      expect(upsert).toHaveBeenCalledTimes(1);
      expect(submit).not.toHaveBeenCalled();
    });
  });

  it("returns personalCopy: delete_failed and leaves the skill intact when the folder cannot be deleted", async () => {
    // A folder cannot be deleted from a parent that cannot be written.
    await chmod(root, 0o555);
    try {
      const { svc } = team();
      expect(await svc.publish(input())).toMatchObject({ state: "ok", personalCopy: "delete_failed" });
    } finally {
      await chmod(root, 0o755);
    }
    expect(await readFile(join(dir, "SKILL.md"), "utf8")).toBe("# cocos build ios\n");
  });

  it("deletes the ~/.agent-memory/skills source folder rather than a tool symlink", async () => {
    const amSkill = join(root, ".agent-memory", "skills", "cocos-build-ios");
    await mkdir(join(amSkill, "scripts"), { recursive: true });
    await writeFile(join(amSkill, "SKILL.md"), "# from agent-memory\n");
    await writeFile(join(amSkill, "scripts", "build.sh"), "#!/bin/sh\n");
    const claudeSkills = join(root, ".claude", "skills");
    await mkdir(claudeSkills, { recursive: true });
    const toolLink = join(claudeSkills, "cocos-build-ios");
    await symlink(amSkill, toolLink);
    const located = {
      skill: { name: "cocos-build-ios", source: "user", harness: "claude" },
      fileReal: join(amSkill, "SKILL.md"),
      openedFile: join(toolLink, "SKILL.md"),
    } as unknown as LocatedSkill;
    const { svc } = team({ locateSkills: async () => [located] });
    expect(await svc.publish(input())).toMatchObject({ state: "ok", personalCopy: "deleted" });
    expect(await stat(amSkill).then(() => true, () => false)).toBe(false);
    expect(await stat(join(root, ".agent-memory", "backups")).then(() => true, () => false)).toBe(false);
  });

  it("returns the plugin's full defaultDescription with line breaks and redacts secrets", async () => {
    const longDesc = `Line 1\n\tLine 2\n${"x".repeat(500)}`;
    const { svc } = team({ api: { listTeamCatalog: async () => [{ ...TEAM_ITEM, description: longDesc }] } });
    const ok = await svc.preview({ kind: "plugin", source: addSource });
    if (ok.state !== "ok") throw new Error("expected ok");
    expect(ok.defaultDescription).toBe(longDesc);

    const leaked = team({ api: { listTeamCatalog: async () => [{ ...TEAM_ITEM, description: `has ${SECRET}` }] } });
    const redacted = await leaked.svc.preview({ kind: "plugin", source: addSource });
    if (redacted.state !== "ok") throw new Error("expected ok");
    expect(redacted.defaultDescription).toBe("");
  });

  it("shows what changes in a skill folder of the same name, and publishes only after the user confirms", async () => {
    const existing = join(pluginDir, "skills", "cocos-build-ios");
    await mkdir(existing, { recursive: true });
    await writeFile(join(existing, "SKILL.md"), "# old body\n");
    await writeFile(join(existing, "old.md"), "old");
    await seal();
    const { svc, upsert } = team();
    const result = await svc.preview({ kind: "plugin", source: addSource });
    if (result.state !== "ok" || !result.replacedSkill) throw new Error("expected a replacement");
    const { token, ...summary } = result.replacedSkill;
    expect(summary).toEqual({ added: ["scripts/build.sh"], changed: ["SKILL.md"], removed: ["old.md"] });
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(result.files.map((file) => file.path)).not.toContain("skills/cocos-build-ios/old.md");
    expect(await svc.publish(input())).toEqual({ state: "error", code: "replace_not_confirmed" });
    expect(await svc.publish(input({ confirmReplace: "0".repeat(64) }))).toEqual({ state: "error", code: "replace_not_confirmed" });
    expect(upsert).not.toHaveBeenCalled();

    // Unticking a file changes the summary and the token: the token for every file no longer fits.
    const fewer = merged.filter((path) => path !== "skills/cocos-build-ios/scripts/build.sh");
    const narrowed = await svc.preview({ kind: "plugin", source: addSource, includePaths: fewer });
    if (narrowed.state !== "ok" || !narrowed.replacedSkill) throw new Error("expected a replacement");
    expect(narrowed.replacedSkill).toMatchObject({ added: [], changed: ["SKILL.md"], removed: ["old.md"] });
    expect(narrowed.replacedSkill.token).not.toBe(token);
    expect(await svc.publish(input({ includePaths: fewer, confirmReplace: token }))).toEqual({ state: "error", code: "replace_not_confirmed" });
    expect(upsert).not.toHaveBeenCalled();

    expect(await svc.publish(input({ confirmReplace: token }))).toMatchObject({ state: "ok" });
    const sent = (upsert.mock.calls[0] as unknown as [string, string, string, { files: { path: string }[] }])[3];
    expect(sent.files.map((file) => file.path)).toEqual(merged);
  });

  it("replaces a team skill folder whose name differs only in case, after the same confirmation", async () => {
    const existing = join(pluginDir, "skills", "Cocos-Build-IOS");
    await mkdir(existing, { recursive: true });
    await writeFile(join(existing, "SKILL.md"), "# old body\n");
    await writeFile(join(existing, "old.md"), "old");
    await seal();
    const { svc, upsert } = team();
    const result = await svc.preview({ kind: "plugin", source: addSource });
    if (result.state !== "ok" || !result.replacedSkill) throw new Error("expected a replacement");
    const { token, ...summary } = result.replacedSkill;
    expect(summary).toEqual({ added: ["scripts/build.sh"], changed: ["SKILL.md"], removed: ["old.md"] });
    expect(await svc.publish(input())).toEqual({ state: "error", code: "replace_not_confirmed" });
    expect(upsert).not.toHaveBeenCalled();
    expect(await svc.publish(input({ confirmReplace: token }))).toMatchObject({ state: "ok" });
    const sent = (upsert.mock.calls[0] as unknown as [string, string, string, { files: { path: string }[] }])[3];
    expect(sent.files.map((file) => file.path)).toEqual(merged);
  });

  it("refuses a package with paths that differ only by case before the personal folder moves", async () => {
    await rm(join(pluginDir, "skills"), { recursive: true });
    await mkdir(join(pluginDir, "Skills", "keep"), { recursive: true });
    await writeFile(join(pluginDir, "Skills", "keep", "SKILL.md"), "# keep");
    await seal();
    const { svc, upsert } = team();
    expect(await svc.preview({ kind: "plugin", source: addSource })).toEqual({ state: "error", code: "case_collision" });
    expect(await svc.publish(input())).toEqual({ state: "error", code: "case_collision" });
    expect(upsert).not.toHaveBeenCalled();
    expect(await readFile(join(dir, "SKILL.md"), "utf8")).toBe("# cocos build ios\n");
    expect(await stat(join(root, ".agent-memory", "backups")).catch(() => null)).toBeNull();
  });

  it("uses the folder where SKILL.md was found, deletes that entry, and refuses a SKILL.md that leads out of it", async () => {
    // ~/.claude/skills/cocos-build-ios is a link to the user's folder: the link is the skill entry.
    const entry = join(root, ".claude", "skills", "cocos-build-ios");
    await mkdir(join(root, ".claude", "skills"), { recursive: true });
    await symlink(dir, entry);
    const linked = { skill: { name: "cocos-build-ios", source: "user", harness: "claude" }, fileReal: join(dir, "SKILL.md"), openedFile: join(entry, "SKILL.md") } as unknown as LocatedSkill;
    const { svc } = team({ locateSkills: async () => [linked] });
    expect(await svc.publish(input())).toMatchObject({ state: "ok", personalCopy: "deleted" });
    // Only the link was deleted; the folder it points to is untouched.
    expect(await lstat(entry).catch(() => null)).toBeNull();
    expect(await readFile(join(dir, "SKILL.md"), "utf8")).toBe("# cocos build ios\n");

    const other = join(root, "other");
    await mkdir(other, { recursive: true });
    await writeFile(join(other, "SKILL.md"), "# other");
    const escaping = { skill: { name: "cocos-build-ios", source: "user", harness: "claude" }, fileReal: join(other, "SKILL.md"), openedFile: join(dir, "SKILL.md") } as unknown as LocatedSkill;
    const refused = team({ locateSkills: async () => [escaping] });
    expect(await refused.svc.preview({ kind: "plugin", source: addSource })).toEqual({ state: "error", code: "not_a_skill" });
    expect(await refused.svc.publish(input())).toEqual({ state: "error", code: "not_a_skill" });
    expect(refused.upsert).not.toHaveBeenCalled();
    expect(await readFile(join(other, "SKILL.md"), "utf8")).toBe("# other");
  });

  it("sends the team files it checked, even when one changes after the check", async () => {
    const { svc, upsert } = team({
      locateSkills: async () => {
        // Runs after the team copy was read and checked.
        await writeFile(join(pluginDir, "skills", "keep", "SKILL.md"), "# keep, changed after the check");
        return [at(dir)];
      },
    });
    expect(await svc.publish(input())).toMatchObject({ state: "ok" });
    const sent = (upsert.mock.calls[0] as unknown as [string, string, string, { files: { path: string; content: string }[] }])[3];
    expect(sent.files.find((file) => file.path === "skills/keep/SKILL.md")?.content).toBe("# keep");
  });

  it("sends a verified team file that is gone from the folder by the time the package is built", async () => {
    const { svc, upsert } = team({
      locateSkills: async () => {
        // Runs after the team copy was read and checked, before the package is listed.
        await rm(join(pluginDir, "skills", "keep", "SKILL.md"));
        return [at(dir)];
      },
    });
    expect(await svc.publish(input())).toMatchObject({ state: "ok" });
    const sent = (upsert.mock.calls[0] as unknown as [string, string, string, { files: { path: string; content: string }[] }])[3];
    expect(sent.files.map((file) => file.path)).toEqual(merged);
    expect(sent.files.find((file) => file.path === "skills/keep/SKILL.md")?.content).toBe("# keep");
  });

  it("takes the executable bit of the team copy from its install record on win32, where the disk has none", async () => {
    await mkdir(join(pluginDir, "bin"), { recursive: true });
    await writeFile(join(pluginDir, "bin", "run.sh"), "#!/bin/sh\n");
    await chmod(join(pluginDir, "bin", "run.sh"), 0o644);
    await seal();
    executables = ["bin/run.sh"];
    const files = [...merged, "bin/run.sh"].sort();
    const { svc, upsert } = team({ platform: "win32" });
    expect(await svc.publish(input({ reviewedPaths: files, includePaths: files }))).toMatchObject({ state: "ok" });
    const sent = (upsert.mock.calls[0] as unknown as [string, string, string, { files: { path: string; is_executable: boolean }[] }])[3];
    expect(sent.files.find((file) => file.path === "bin/run.sh")?.is_executable).toBe(true);
    expect(sent.files.find((file) => file.path === "skills/keep/SKILL.md")?.is_executable).toBe(false);
  });

  it("asks for another pull on win32 when the install record has no executable paths, and reads the disk bit elsewhere", async () => {
    executables = undefined;
    await mkdir(join(pluginDir, "bin"), { recursive: true });
    await writeFile(join(pluginDir, "bin", "run.sh"), "#!/bin/sh\n");
    await chmod(join(pluginDir, "bin", "run.sh"), 0o755);
    await seal();
    expect(await team({ platform: "win32" }).svc.preview({ kind: "plugin", source: addSource })).toEqual({ state: "error", code: "team_copy_modified" });
    if (process.platform !== "win32") {
      const files = [...merged, "bin/run.sh"].sort();
      const posix = team({ platform: "linux" });
      expect(await posix.svc.publish(input({ reviewedPaths: files, includePaths: files }))).toMatchObject({ state: "ok" });
      const sent = (posix.upsert.mock.calls[0] as unknown as [string, string, string, { files: { path: string; is_executable: boolean }[] }])[3];
      expect(sent.files.find((file) => file.path === "bin/run.sh")?.is_executable).toBe(true);
    }
  });

  it("refuses a confirmation made for another version of the team copy", async () => {
    const existing = join(pluginDir, "skills", "cocos-build-ios");
    await mkdir(existing, { recursive: true });
    await writeFile(join(existing, "SKILL.md"), "# old body\n");
    await seal();
    const preview = await team().svc.preview({ kind: "plugin", source: addSource });
    if (preview.state !== "ok" || !preview.replacedSkill) throw new Error("expected a replacement");
    // The same files, but the team copy is now version 4 of the plugin.
    const v4 = team({
      api: { listTeamCatalog: async () => [{ ...TEAM_ITEM, version: 4 }] },
      store: { readManaged: async () => record(4) },
    });
    expect(await v4.svc.publish(input({ confirmReplace: preview.replacedSkill.token }))).toEqual({ state: "error", code: "replace_not_confirmed" });
    expect(v4.upsert).not.toHaveBeenCalled();
    const again = await v4.svc.preview({ kind: "plugin", source: addSource });
    if (again.state !== "ok" || !again.replacedSkill) throw new Error("expected a replacement");
    expect(await v4.svc.publish(input({ confirmReplace: again.replacedSkill.token }))).toMatchObject({ state: "ok" });
  });

  it.skipIf(process.platform === "win32")("counts a changed executable bit in the replaced skill folder", async () => {
    const existing = join(pluginDir, "skills", "cocos-build-ios");
    await mkdir(join(existing, "scripts"), { recursive: true });
    await writeFile(join(existing, "SKILL.md"), "# cocos build ios\n");
    await writeFile(join(existing, "scripts", "build.sh"), "#!/bin/sh\n");
    await chmod(join(existing, "scripts", "build.sh"), 0o755);
    await chmod(join(dir, "scripts", "build.sh"), 0o644);
    await seal();
    const result = await team().svc.preview({ kind: "plugin", source: addSource });
    if (result.state !== "ok" || !result.replacedSkill) throw new Error("expected a replacement");
    expect(result.replacedSkill).toMatchObject({ added: [], changed: ["scripts/build.sh"], removed: [] });
  });

  it("does not follow a link in the skill folder out of it", async () => {
    await writeFile(join(root, "outside.txt"), "outside-secret");
    await symlink(join(root, "outside.txt"), join(dir, "leak.md"));
    const { svc, upsert } = team();
    const result = await svc.preview({ kind: "plugin", source: addSource });
    if (result.state !== "ok") throw new Error("expected ok");
    expect(result.files.find((file) => file.path === "skills/cocos-build-ios/leak.md")?.skipped).toBe("symlink");
    await svc.publish(input());
    expect(JSON.stringify(upsert.mock.calls)).not.toContain("outside-secret");
    // The folder is deleted with the link inside it: the file the link points to is not touched.
    expect(await stat(dir).then(() => true, () => false)).toBe(false);
    expect(await readFile(join(root, "outside.txt"), "utf8")).toBe("outside-secret");
  });

  it("prefers the real skill folder over a symlinked entry when HOME has a symlinked ancestor", async () => {
    const realHome = join(root, "var-home", "alice");
    const linkedParent = join(root, "home-link");
    await mkdir(realHome, { recursive: true });
    await symlink(join(root, "var-home"), linkedParent);
    const linkedHome = join(linkedParent, "alice");
    const linkedPaths = resolvePaths({ SHELL: "/bin/zsh" }, linkedHome);

    const teamDir = join(linkedHome, ".agent-memory", "plugins", "pack");
    await mkdir(join(teamDir, ".claude-plugin"), { recursive: true });
    await mkdir(join(teamDir, "skills", "keep"), { recursive: true });
    await writeFile(join(teamDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "pack" }));
    await writeFile(join(teamDir, "skills", "keep", "SKILL.md"), "# keep");
    const teamSeal = await sealTree(teamDir);

    const realSkill = join(linkedHome, ".cursor", "skills", "cocos-build-ios");
    await mkdir(join(realSkill, "scripts"), { recursive: true });
    await writeFile(join(realSkill, "SKILL.md"), "# cocos build ios\n");
    await writeFile(join(realSkill, "scripts", "build.sh"), "#!/bin/sh\n");
    const linkSkill = join(linkedHome, ".claude", "skills", "cocos-build-ios");
    await mkdir(join(linkedHome, ".claude", "skills"), { recursive: true });
    await symlink(realSkill, linkSkill);
    const realFile = await realpath(join(realSkill, "SKILL.md"));

    const { svc } = team({
      paths: linkedPaths,
      home: () => linkedHome,
      store: {
        readManaged: async () => ({
          version: 1,
          symlinks: [],
          agyPlugins: [],
          cursorPlugins: [],
          claudePlugins: [], codexPlugins: [], catalogItems: [{ kind: "plugin", name: "pack", teamId: "team-a", itemId: "item-pack", version: 3, ...teamSeal, executables: [] }],
        }),
      },
      locateSkills: async () => [
        { skill: { name: "cocos-build-ios", source: "user", harness: "claude" }, fileReal: realFile, openedFile: join(linkSkill, "SKILL.md") } as unknown as LocatedSkill,
        { skill: { name: "cocos-build-ios", source: "user", harness: "cursor" }, fileReal: realFile, openedFile: join(realSkill, "SKILL.md") } as unknown as LocatedSkill,
      ],
    });
    expect(await svc.publish(input())).toMatchObject({ state: "ok", personalCopy: "deleted" });
    expect(await stat(realSkill).catch(() => null)).toBeNull();
    expect(await readlink(linkSkill)).toBe(realSkill);
    expect(await stat(join(linkedHome, ".agent-memory", "backups")).catch(() => null)).toBeNull();
  });

  it("skips an entry under a symlinked parent directory when another entry has an unlinked parent", async () => {
    const realHome = join(root, "var-home", "bob");
    const linkedParent = join(root, "bob-home-link");
    await mkdir(realHome, { recursive: true });
    await symlink(join(root, "var-home"), linkedParent);
    const linkedHome = join(linkedParent, "bob");
    const linkedPaths = resolvePaths({ SHELL: "/bin/zsh" }, linkedHome);

    const teamDir = join(linkedHome, ".agent-memory", "plugins", "pack");
    await mkdir(join(teamDir, ".claude-plugin"), { recursive: true });
    await mkdir(join(teamDir, "skills", "keep"), { recursive: true });
    await writeFile(join(teamDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "pack" }));
    await writeFile(join(teamDir, "skills", "keep", "SKILL.md"), "# keep");
    const teamSeal = await sealTree(teamDir);

    const cursorSkills = join(linkedHome, ".cursor", "skills");
    const realSkill = join(cursorSkills, "cocos-build-ios");
    await mkdir(join(realSkill, "scripts"), { recursive: true });
    await writeFile(join(realSkill, "SKILL.md"), "# cocos build ios\n");
    await writeFile(join(realSkill, "scripts", "build.sh"), "#!/bin/sh\n");
    await mkdir(join(linkedHome, ".claude"), { recursive: true });
    await symlink(cursorSkills, join(linkedHome, ".claude", "skills"));
    const viaLinkedParent = join(linkedHome, ".claude", "skills", "cocos-build-ios");
    const realFile = await realpath(join(realSkill, "SKILL.md"));

    const { svc } = team({
      paths: linkedPaths,
      home: () => linkedHome,
      store: {
        readManaged: async () => ({
          version: 1,
          symlinks: [],
          agyPlugins: [],
          cursorPlugins: [],
          claudePlugins: [], codexPlugins: [], catalogItems: [{ kind: "plugin", name: "pack", teamId: "team-a", itemId: "item-pack", version: 3, ...teamSeal, executables: [] }],
        }),
      },
      locateSkills: async () => [
        { skill: { name: "cocos-build-ios", source: "user", harness: "claude" }, fileReal: realFile, openedFile: join(viaLinkedParent, "SKILL.md") } as unknown as LocatedSkill,
        { skill: { name: "cocos-build-ios", source: "user", harness: "cursor" }, fileReal: realFile, openedFile: join(realSkill, "SKILL.md") } as unknown as LocatedSkill,
      ],
    });
    expect(await svc.publish(input())).toMatchObject({ state: "ok", personalCopy: "deleted" });
    expect(await stat(realSkill).catch(() => null)).toBeNull();
    expect(await stat(join(linkedHome, ".agent-memory", "backups")).catch(() => null)).toBeNull();
  });
});

describe("a member uploading a plugin", () => {
  const member = (extra: SetupOverrides = {}) =>
    setup({ store: { readCredential: async () => ({ ...credential(), teams: [{ name: "game-studio", role: "member" }] }) }, ...extra });
  const input = (extra: Record<string, unknown> = {}) => ({
    kind: "plugin",
    source: { path: dir },
    name: "cocos-build-ios",
    description: "Build and sign the iOS bundle",
    teamId: "team-a",
    reviewedPaths: ["SKILL.md", "plugin.json", "scripts/build.sh"],
    includePaths: ["SKILL.md", "plugin.json", "scripts/build.sh"],
    ...extra,
  });
  const ITEM = { item_id: "item-1", team_id: "team-a", kind: "plugin", name: "cocos-build-ios", description: "d", version: 4, content_hash: "a".repeat(64), file_count: 1, total_bytes: 1, updated_by: "ann", created_at_ms: 1, updated_at_ms: 2 } as TeamCatalogItemSummary;

  it("sends a request instead of publishing, with version 0 for a plugin the team does not have, and installs nothing before it is approved", async () => {
    const markInstalled = vi.fn(async () => undefined);
    const trackUpload = vi.fn(async () => undefined);
    const { svc, upsert, submit } = member({ markInstalled, trackUpload });
    expect(await svc.publish(input())).toEqual({ state: "requested", fileCount: 2 });
    expect(upsert).not.toHaveBeenCalled();
    const sent = (submit.mock.calls[0] as unknown as [string, string, string, { files: { path: string; content: string }[]; baseVersion: number; kind?: string }])[3];
    expect(sent.baseVersion).toBe(0);
    // The same safety checks as a publish: the secret file is never in the package.
    expect(sent.files.map((file) => file.path)).toEqual(["SKILL.md", "plugin.json", "scripts/build.sh"]);
    expect(JSON.stringify(sent)).not.toContain(SECRET);
    // A request that is rejected or never decided must leave no opt-in behind: the install waits for the approval.
    expect(markInstalled).not.toHaveBeenCalled();
    expect(trackUpload).toHaveBeenCalledWith({ requestId: REQUEST_ID, userId: "u1", teamId: "team-a", name: "cocos-build-ios", optIn: true });
  });

  it("builds the request on the version the team has, and holds the install back until it is approved", async () => {
    const markInstalled = vi.fn(async () => undefined);
    const trackUpload = vi.fn(async () => undefined);
    const { svc, submit } = member({ markInstalled, trackUpload, api: { listTeamCatalog: async () => [ITEM] } });
    expect(await svc.publish(input())).toEqual({ state: "requested", fileCount: 2 });
    expect((submit.mock.calls[0] as unknown as [string, string, string, { baseVersion: number }])[3].baseVersion).toBe(4);
    // The team has this plugin already: installing it now would replace the copy the member uploaded from.
    expect(markInstalled).not.toHaveBeenCalled();
    expect(trackUpload).toHaveBeenCalledWith({ requestId: REQUEST_ID, userId: "u1", teamId: "team-a", name: "cocos-build-ios", optIn: true });
  });

  it("does not let a failed record of the request undo it", async () => {
    const { svc } = member({ api: { listTeamCatalog: async () => [ITEM] }, trackUpload: async () => { throw new Error("disk full"); } });
    expect(await svc.publish(input())).toMatchObject({ state: "requested" });
  });

  it("offers the role of each team in the preview, and none when two entries share a name", async () => {
    const roles = (teams: { name: string; role?: string }[]) =>
      setup({ store: { readCredential: async () => ({ ...credential(), teams }) } });
    const read = async ({ svc }: ReturnType<typeof setup>) => {
      const preview = await svc.preview({ kind: "plugin", source: { path: dir } });
      if (preview.state !== "ok") throw new Error("expected ok");
      return preview.teams;
    };
    expect(await read(roles([{ name: "game-studio", role: "member" }, { name: "tools", role: "admin" }]))).toEqual([
      { teamId: "team-a", name: "game-studio", admin: false },
      { teamId: "team-b", name: "tools", admin: true },
    ]);
    expect(await read(roles([{ name: "game-studio" }]))).toEqual(TEAMS);
    expect(await read(roles([{ name: "game-studio", role: "member" }, { name: "game-studio", role: "admin" }]))).toEqual(TEAMS);
  });
});
