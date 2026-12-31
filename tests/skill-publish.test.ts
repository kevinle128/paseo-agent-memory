import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { unzipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { uploadPackage, type UploadRpcs } from "../client/publish-upload";
import { resolvePaths } from "../server/harness-paths";
import { CatalogRequestRefused, InventoryApiError, createInventoryApi, type TeamCatalogItemSummary } from "../server/inventory-api";
import { hashTeamCatalogFiles } from "../server/team-catalog";
import { sealTree } from "./seal-tree";
import { createSkillPublish, createUploadStates, type SkillPublishDeps } from "../server/skill-publish";
import { publishUploadFinishRpc, publishUploadPartRpc, publishUploadProbeRpc, publishUploadStartRpc } from "../shared/rpc";
import type { LocatedSkill } from "../server/skill-scanner";
import type { CredentialFile, ManagedFile } from "../server/store";
import type { ClaudePlugin } from "../server/claude-plugins";
import { agyPluginsDir, cursorLocalPluginsDir } from "../server/harness-paths";
import { detectCodexPlugins } from "../server/provider-marketplace";

// `realpath` merges every second name of a folder that a test can make without root. A test therefore says here
// which other folder a path is: `stat` then gives the device and inode of that folder.
const secondNames = vi.hoisted(() => new Map<string, string>());
// A path here is on a file system that gives no inode number: `stat` reports 0 for it.
const noInode = vi.hoisted(() => new Set<string>());
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  const stat = (async (path: string, options?: { bigint?: boolean }) => {
    const found = await fs.stat(secondNames.get(path) ?? path, options);
    return noInode.has(path) ? Object.assign(found, { ino: options?.bigint ? 0n : 0 }) : found;
  }) as typeof fs.stat;
  return { ...fs, stat };
});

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
  secondNames.clear();
  noInode.clear();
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
  const submit = vi.fn(async () => ({ requestId: REQUEST_ID, fileCount: 2 }));
  const listTeams = vi.fn(async () => TEAMS);
  // A server without the changes action, so a test reads the full package that the send falls back to.
  const changes = vi.fn(async (): Promise<{ requestId: string; fileCount: number }> => {
    throw new CatalogRequestRefused("server_outdated");
  });
  const { api, store, ...rest } = overrides;
  const deps: SkillPublishDeps = {
    readSettings: async () => ({ origin: "https://panel.example", instanceId: "inst-1" }) as Awaited<ReturnType<SkillPublishDeps["readSettings"]>>,
    paths: resolvePaths({ SHELL: "/bin/zsh" }, root),
    locateSkills: async () => [],
    claudePlugins: async () => [atFolder(dir, "cocos-build-ios")],
    now: () => NOW,
    home: () => root,
    uploads: createUploadStates(),
    ...rest,
    api: { putTeamCatalogUploadPart: async () => { throw new CatalogRequestRefused("server_outdated"); }, listTeams, submitTeamCatalogRequest: submit, submitTeamCatalogChanges: changes, listTeamCatalog: async () => [], ...api },
    store: { readCredential: async () => credential(), readManaged: async () => null, ...store },
  };
  return { svc: createSkillPublish(deps), submit, changes, listTeams };
}

/** An installed plugin whose folder is `installReal`: what a key resolves to. */
function atFolder(installReal: string, name: string): ClaudePlugin {
  return { key: `${name}@market`, name, marketplace: "market", version: "1.0.0", installReal, scope: "user" };
}

const source = () => ({ claudePlugin: "cocos-build-ios@market" });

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
    const { svc, submit } = setup();
    expect(await svc.preview({ kind: "skill", source: source() })).toEqual({ state: "error", code: "plugins_only" });
    expect(
      await svc.publish({ kind: "skill", source: source(), name: "cocos-build-ios", teamId: "team-a", reviewedPaths: ["SKILL.md"], includePaths: ["SKILL.md"] }),
    ).toEqual({ state: "error", code: "plugins_only" });
    expect(submit).not.toHaveBeenCalled();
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

  it("reports signed out and a user with no team", async () => {
    expect(await setup({ store: { readCredential: async () => null } }).svc.preview({ kind: "plugin", source: source() })).toEqual({ state: "error", code: "signed_out" });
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
    const { svc, submit } = setup();
    expect(await svc.publish(input())).toEqual({ state: "requested", fileCount: 2 });
    const [origin, instanceId, key, sent] = submit.mock.calls[0] as unknown as [string, string, string, { teamId: string; name: string; description: string; baseVersion: number; files: { path: string }[] }];
    expect([origin, instanceId, key]).toEqual(["https://panel.example", "inst-1", SECRET]);
    expect(sent).toMatchObject({ teamId: "team-a", name: "cocos-build-ios", description: "Build and sign the iOS bundle", baseVersion: 0 });
    expect(sent.files.map((file) => file.path).sort()).toEqual(["SKILL.md", "plugin.json", "scripts/build.sh"]);
    expect(JSON.stringify(sent)).not.toContain(SECRET);
  });

  it("lists compiled Python files as left out and does not send them", async () => {
    await mkdir(join(dir, "scripts", "__pycache__"));
    await writeFile(join(dir, "scripts", "__pycache__", "build.cpython-313.pyc"), "generated");
    await writeFile(join(dir, "loose.pyc"), "generated");
    const { svc, submit } = setup();
    const preview = await svc.preview({ kind: "plugin", source: source() });
    if (preview.state !== "ok") throw new Error("expected ok");
    expect(preview.files.filter((file) => file.path.endsWith(".pyc")).map((file) => [file.path, file.skipped])).toEqual([
      ["loose.pyc", "system"],
      ["scripts/__pycache__/build.cpython-313.pyc", "system"],
    ]);
    expect((await svc.publish(input())).state).toBe("requested");
    const sent = (submit.mock.calls[0] as unknown as [string, string, string, { files: { path: string }[] }])[3];
    expect(sent.files.map((file) => file.path).sort()).toEqual(["SKILL.md", "plugin.json", "scripts/build.sh"]);
  });

  it("sends only the files the admin left ticked, and refuses to drop the manifest", async () => {
    const { svc, submit } = setup();
    await svc.publish(input({ includePaths: ["plugin.json"] }));
    expect((submit.mock.calls[0] as unknown as [string, string, string, { files: { path: string }[] }])[3].files.map((file) => file.path)).toEqual(["plugin.json"]);
    expect(await svc.publish(input({ includePaths: ["SKILL.md", "scripts/build.sh"] }))).toEqual({ state: "error", code: "not_a_plugin" });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("previews and publishes a plugin, and refuses when no valid manifest remains included", async () => {
    const pluginDir = join(root, "my-plugin");
    await mkdir(join(pluginDir, ".claude-plugin"), { recursive: true });
    await writeFile(join(pluginDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "my-plugin" }));
    await writeFile(join(pluginDir, "plugin.json"), "{invalid");
    await writeFile(join(pluginDir, "README.md"), "# plugin\n");
    const { svc, submit } = setup({ claudePlugins: async () => [atFolder(pluginDir, "my-plugin")] });
    const picked = { claudePlugin: "my-plugin@market" };

    const preview = await svc.preview({ kind: "plugin", source: picked });
    expect(preview).toMatchObject({ state: "ok", defaultName: "my-plugin" });

    const reviewed = [".claude-plugin/plugin.json", "README.md", "plugin.json"];
    expect(
      await svc.publish({
        kind: "plugin",
        source: picked,
        name: "my-plugin",
        description: "desc",
        teamId: "team-a",
        reviewedPaths: reviewed,
        includePaths: [".claude-plugin/plugin.json", "README.md"],
      }),
    ).toMatchObject({ state: "requested" });
    expect(submit).toHaveBeenCalledTimes(1);

    // Unticking the only valid manifest (even if an invalid plugin.json stays ticked) is refused.
    expect(
      await svc.publish({
        kind: "plugin",
        source: picked,
        name: "my-plugin",
        description: "desc",
        teamId: "team-a",
        reviewedPaths: reviewed,
        includePaths: ["README.md", "plugin.json"],
      }),
    ).toEqual({ state: "error", code: "not_a_plugin" });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("never sends a file that appeared after the admin looked at the list", async () => {
    const { svc, submit } = setup();
    await writeFile(join(dir, "token-cache.json"), JSON.stringify({ token: SECRET }));
    expect(await svc.publish(input())).toEqual({ state: "error", code: "changed" });
    // Not even when the client claims to include it: the list it reviewed is the limit.
    expect(await svc.publish(input({ includePaths: ["SKILL.md", "plugin.json", "scripts/build.sh", "token-cache.json"] }))).toEqual({ state: "error", code: "changed" });
    expect(submit).not.toHaveBeenCalled();
    // A file the admin listed and unticked stays out, and a file that left the folder is no problem.
    expect(await svc.publish(input({ reviewedPaths: ["SKILL.md", "plugin.json", "scripts/build.sh", "token-cache.json", "gone.txt"], includePaths: ["plugin.json"] }))).toMatchObject({ state: "requested" });
    expect((submit.mock.calls[0] as unknown as [string, string, string, { files: { path: string }[] }])[3].files.map((file) => file.path)).toEqual(["plugin.json"]);
  });

  it("refuses a team that is not one of the user's teams, and a bad name, before any upload", async () => {
    const { svc, submit } = setup();
    expect(await svc.publish(input({ teamId: "team-x" }))).toEqual({ state: "error", code: "team_unknown" });
    expect(await svc.publish(input({ name: "../evil" }))).toEqual({ state: "error", code: "name_invalid" });
    expect(submit).not.toHaveBeenCalled();
  });

  it("maps a refusal by Core and a network failure to a short code", async () => {
    const refusal = (reason: ConstructorParameters<typeof CatalogRequestRefused>[0]) =>
      setup({ api: { submitTeamCatalogRequest: async () => { throw new CatalogRequestRefused(reason); } } });
    expect(await refusal("too_large").svc.publish(input())).toEqual({ state: "error", code: "too_large" });
    expect(await refusal("rejected").svc.publish(input())).toEqual({ state: "error", code: "rejected" });
    expect(await refusal("request_stale").svc.publish(input())).toEqual({ state: "error", code: "request_stale" });
    const down = setup({ api: { submitTeamCatalogRequest: async () => { throw new InventoryApiError("network"); } } });
    expect(await down.svc.publish(input())).toEqual({ state: "error", code: "network" });
  });

  it("sends a request for an admin too, and never writes the catalog directly", async () => {
    const admin = setup({ store: { readCredential: async () => ({ ...credential(), teams: [{ name: "game-studio", role: "admin" }] }) } });
    expect(await admin.svc.publish(input())).toEqual({ state: "requested", fileCount: 2 });
    expect(admin.submit).toHaveBeenCalledTimes(1);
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
    const { svc, submit } = withPlugin();
    expect(await svc.publish(input({ source: { claudePlugin: "other@market" } }))).toEqual({ state: "error", code: "not_found" });
    expect(submit).not.toHaveBeenCalled();
  });

  it("refuses a Claude plugin source for a skill and a source that also names a path", async () => {
    const { svc, submit } = withPlugin();
    expect(await svc.preview({ kind: "skill", source: claudeSource })).toEqual({ state: "error", code: "plugins_only" });
    expect(await svc.publish(input({ kind: "skill" }))).toEqual({ state: "error", code: "plugins_only" });
    expect(await svc.preview({ kind: "plugin", source: { claudePlugin: "pengi@market", path: dir } } as never)).toEqual({ state: "error", code: "bad_response" });
    expect(await svc.preview({ kind: "plugin", source: { claudePlugin: "../../etc@x" } } as never)).toEqual({ state: "error", code: "bad_response" });
    expect(submit).not.toHaveBeenCalled();
  });

  it("says not_a_plugin when the install folder has no manifest", async () => {
    await rm(join(installDir, ".claude-plugin"), { recursive: true });
    expect(await withPlugin().svc.preview({ kind: "plugin", source: claudeSource })).toEqual({ state: "error", code: "not_a_plugin" });
  });

  it("says too_large in the preview when the plugin is over 10 MB", async () => {
    for (let i = 0; i < 21; i++) await writeFile(join(installDir, `blob-${i}.bin`), Buffer.alloc(499_000, 1));
    expect(await withPlugin().svc.preview({ kind: "plugin", source: claudeSource })).toEqual({ state: "error", code: "too_large" });
  });

  it("sends the whole plugin, and still refuses a file that was not in the reviewed list", async () => {
    const { svc, submit } = withPlugin();
    expect(await svc.publish(input())).toEqual({ state: "requested", fileCount: 2 });
    const sent = (submit.mock.calls[0] as unknown as [string, string, string, { name: string; files: { path: string }[] }])[3];
    expect(sent).toMatchObject({ name: "pengi" });
    expect(sent.files.map((file) => file.path).sort()).toEqual([".claude-plugin/plugin.json", "skills/pengi/SKILL.md"]);
    await writeFile(join(installDir, "skills", "pengi", "extra.md"), "new");
    expect(await svc.publish(input())).toEqual({ state: "error", code: "changed" });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("does not send a link inside the plugin that points out of it", async () => {
    await writeFile(join(root, "outside.txt"), "outside-secret");
    await symlink(join(root, "outside.txt"), join(installDir, "skills", "pengi", "leak.md"));
    const { svc, submit } = withPlugin();
    const preview = await svc.preview({ kind: "plugin", source: claudeSource });
    if (preview.state !== "ok") throw new Error("expected ok");
    expect(preview.files.find((file) => file.path === "skills/pengi/leak.md")?.skipped).toBe("symlink");
    await svc.publish(input());
    expect(JSON.stringify(submit.mock.calls)).not.toContain("outside-secret");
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

    // The last part of the folder it names is the slot of that tool: the source the preview accepts.
    const switched = await withPlugin().svc.preview({ kind: "plugin", source: { tool: "agy", slot: result.otherCopies![0]!.folder.split("/").pop()! } });
    expect(switched).toMatchObject({ state: "ok", defaultName: "pengi", folder: "" });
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
    expect(old.submit).not.toHaveBeenCalled();
    const gone = team({ api: { listTeamCatalog: async () => [] } });
    expect(await gone.svc.preview({ kind: "plugin", source: addSource })).toEqual({ state: "error", code: "not_found" });
    await rm(pluginDir, { recursive: true });
    expect(await team().svc.preview({ kind: "plugin", source: addSource })).toEqual({ state: "error", code: "team_copy_missing" });
  });

  it("refuses a team copy that was edited on this machine, at preview and again at publish", async () => {
    const { svc, submit } = team();
    expect(await svc.preview({ kind: "plugin", source: addSource })).toMatchObject({ state: "ok" });
    await writeFile(join(pluginDir, "skills", "keep", "SKILL.md"), "# edited here");
    expect(await svc.preview({ kind: "plugin", source: addSource })).toEqual({ state: "error", code: "team_copy_modified" });
    expect(await svc.publish(input())).toEqual({ state: "error", code: "team_copy_modified" });
    expect(submit).not.toHaveBeenCalled();
  });

  it("adds a skill after a script run left compiled Python files in the team copy and the skill", async () => {
    for (const folder of [join(pluginDir, "skills", "keep"), dir]) {
      await mkdir(join(folder, "__pycache__"), { recursive: true });
      await writeFile(join(folder, "__pycache__", "helper.cpython-313.pyc"), "generated");
    }
    const { svc, submit } = team();
    const preview = await svc.preview({ kind: "plugin", source: addSource });
    if (preview.state !== "ok") throw new Error(preview.code);
    expect(preview.files.filter((file) => file.path.endsWith(".pyc")).map((file) => [file.path, file.skipped])).toEqual([
      ["skills/cocos-build-ios/__pycache__/helper.cpython-313.pyc", "system"],
    ]);
    expect((await svc.publish(input())).state).toBe("requested");
    const sent = (submit.mock.calls[0] as unknown as [string, string, string, { files: { path: string }[] }])[3];
    expect(sent.files.map((file) => file.path).sort()).toEqual(merged);
  });

  it("sends the version of the team copy as the base, and keeps the user's folder when Core refuses the request", async () => {
    const { svc, submit } = team();
    await svc.publish(input());
    expect((submit.mock.calls[0] as unknown as [string, string, string, { baseVersion: number }])[3].baseVersion).toBe(3);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "SKILL.md"), "# cocos build ios\n");
    for (const reason of ["request_stale", "server_outdated"] as const) {
      const failing = team({ api: { listTeamCatalog: async () => [TEAM_ITEM], submitTeamCatalogRequest: async () => { throw new CatalogRequestRefused(reason); } } });
      expect(await failing.svc.publish(input({ includePaths: merged.filter((path) => path !== "skills/cocos-build-ios/scripts/build.sh"), reviewedPaths: merged }))).toEqual({ state: "error", code: reason });
      expect(await readFile(join(dir, "SKILL.md"), "utf8")).toBe("# cocos build ios\n");
    }
    // A plain upload has no team copy: it is built on version 0 when the team has no plugin of that name.
    const plain = setup();
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ name: "cocos-build-ios" }));
    const all = ["SKILL.md", "plugin.json", "scripts/build.sh"];
    await plain.svc.publish({ kind: "plugin", source: source(), name: "cocos-build-ios", teamId: "team-a", reviewedPaths: all, includePaths: all });
    expect((plain.submit.mock.calls[0] as unknown as [string, string, string, { baseVersion: number }])[3].baseVersion).toBe(0);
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

  it("sends the merged plugin under its own name and team, and keeps the user's own copy until it is approved", async () => {
    const { svc, submit } = team();
    expect(await svc.publish(input({ name: "other" }))).toEqual({ state: "error", code: "name_invalid" });
    expect(await svc.publish(input({ teamId: "team-b" }))).toEqual({ state: "error", code: "team_unknown" });
    expect(submit).not.toHaveBeenCalled();
    expect(await svc.publish(input())).toEqual({ state: "requested", fileCount: 2, personalCopy: "kept_pending" });
    const sent = (submit.mock.calls[0] as unknown as [string, string, string, { name: string; teamId: string; files: { path: string; content: string }[] }])[3];
    expect(sent).toMatchObject({ name: "pack", teamId: "team-a" });
    expect(sent.files.map((file) => file.path)).toEqual(merged);
    expect(sent.files.find((file) => file.path === "skills/cocos-build-ios/SKILL.md")?.content).toBe("# cocos build ios\n");
    expect(JSON.stringify(sent)).not.toContain(SECRET);
    expect(await stat(dir).then(() => true, () => false)).toBe(true);
    expect(await stat(join(root, ".agent-memory", "backups")).then(() => true, () => false)).toBe(false);
  });

  it("tells the machine the plugin was asked for, so it is installed here, and does so only after the request went through", async () => {
    const markInstalled = vi.fn(async () => undefined);
    const { svc } = team({ markInstalled });
    await svc.preview({ kind: "plugin", source: addSource });
    expect(markInstalled).not.toHaveBeenCalled();
    expect(await svc.publish(input({ name: "other" }))).toEqual({ state: "error", code: "name_invalid" });
    expect(markInstalled).not.toHaveBeenCalled();
    const rejected = team({ markInstalled, api: { listTeamCatalog: async () => [TEAM_ITEM], submitTeamCatalogRequest: async () => { throw new CatalogRequestRefused("rejected"); } } });
    expect(await rejected.svc.publish(input())).toEqual({ state: "error", code: "rejected" });
    expect(markInstalled).not.toHaveBeenCalled();
    // The personal folder stays when the request fails.
    expect(await readFile(join(dir, "SKILL.md"), "utf8")).toBe("# cocos build ios\n");
    expect(await svc.publish(input())).toMatchObject({ state: "requested" });
    expect(markInstalled).toHaveBeenCalledWith({ teamId: "team-a", name: "pack" });
  });

  it("sends a plain upload too, and a failed record of the request does not undo it", async () => {
    const trackUpload = vi.fn(async () => {
      throw new Error("disk full");
    });
    const plain = setup({ trackUpload });
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ name: "cocos-build-ios" }));
    const result = await plain.svc.publish({ kind: "plugin", source: source(), name: "cocos-build-ios", teamId: "team-a", reviewedPaths: ["SKILL.md", "plugin.json", "scripts/build.sh"], includePaths: ["SKILL.md", "plugin.json", "scripts/build.sh"] });
    expect(result).toEqual({ state: "requested", fileCount: 2 });
    expect(trackUpload).toHaveBeenCalledWith({ requestId: REQUEST_ID, userId: "u1", teamId: "team-a", name: "cocos-build-ios", optIn: true });
    // Only a skill that joins a team plugin is sent as changes.
    expect(plain.changes).not.toHaveBeenCalled();
    // An upload from a folder deletes nothing.
    expect(await readFile(join(dir, "SKILL.md"), "utf8")).toBe("# cocos build ios\n");
  });

  it("keeps a project skill in its project", async () => {
    const { svc } = team({ locateSkills: async () => [at(dir, "project")] });
    expect(await svc.publish(input())).toMatchObject({ state: "requested", personalCopy: "kept_project" });
    expect(await readFile(join(dir, "SKILL.md"), "utf8")).toBe("# cocos build ios\n");
  });

  describe("sends only what differs from the team copy", () => {
    type Wire = { path: string; content: string; encoding: "utf-8" | "base64"; is_executable: boolean };
    type Changes = { teamId: string; name: string; baseVersion: number; contentHash: string; files: Wire[]; deleted: string[] };
    const SKILL = "skills/cocos-build-ios/";
    const bytesOf = (file: Wire) => Buffer.from(file.content, file.encoding);
    const hashed = (files: Wire[]) => hashTeamCatalogFiles(files.map((file) => ({ path: file.path, bytes: bytesOf(file), executable: file.is_executable })));
    const paths = (files: Wire[]) => files.map((file) => file.path);
    const argument = <T,>(send: { mock: { calls: unknown[] } }) => (send.mock.calls[0] as [string, string, string, T])[3];

    /** The hash of the package a server builds: its copy of the team version with the changes applied. */
    async function serverBuilds(body: Changes, recorded?: string[]): Promise<string> {
      const files = new Map<string, { bytes: Buffer; executable: boolean }>();
      for (const entry of await readdir(pluginDir, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const abs = join(entry.parentPath, entry.name);
        const path = relative(pluginDir, abs).split(sep).join("/");
        const executable = recorded ? recorded.includes(path) : ((await stat(abs)).mode & 0o111) !== 0;
        files.set(path, { bytes: await readFile(abs), executable });
      }
      // A server refuses a deleted path that its version does not have, and a path that is in both lists.
      for (const path of body.deleted) expect(files.delete(path)).toBe(true);
      for (const file of body.files) {
        expect(body.deleted).not.toContain(file.path);
        files.set(file.path, { bytes: bytesOf(file), executable: file.is_executable });
      }
      return hashTeamCatalogFiles([...files].map(([path, file]) => ({ path, ...file })));
    }

    /** Ticks every file of the package, and confirms a replacement when the dialog asks for one. */
    async function everyFile(extra: SetupOverrides = {}) {
      const preview = await team(extra).svc.preview({ kind: "plugin", source: addSource });
      if (preview.state !== "ok") throw new Error("expected ok");
      const sent = preview.files.filter((file) => !file.skipped).map((file) => file.path);
      return input({ reviewedPaths: sent, includePaths: sent, ...(preview.replacedSkill ? { confirmReplace: preview.replacedSkill.token } : {}) });
    }

    /** One input against a server with the changes action, then against one without it. */
    async function bothRoutes(request: ReturnType<typeof input>, extra: SetupOverrides = {}, recorded?: string[]) {
      const changes = vi.fn(async () => ({ requestId: REQUEST_ID, fileCount: 2 }));
      const current = team({ ...extra, api: { listTeamCatalog: async () => [TEAM_ITEM], submitTeamCatalogChanges: changes } });
      expect(await current.svc.publish(request)).toEqual({ state: "requested", fileCount: 2, personalCopy: "kept_pending" });
      expect(changes).toHaveBeenCalledTimes(1);
      expect(current.submit).not.toHaveBeenCalled();
      const old = team(extra);
      expect(await old.svc.publish(request)).toMatchObject({ state: "requested" });
      const body = argument<Changes>(changes);
      const full = argument<{ files: Wire[] }>(old.submit).files;
      expect(body.contentHash).toBe(hashed(full));
      expect(await serverBuilds(body, recorded)).toBe(body.contentHash);
      return { body, full };
    }

    async function teamFile(path: string, content: string | Buffer, mode?: number): Promise<void> {
      const abs = join(pluginDir, ...path.split("/"));
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, content);
      if (mode !== undefined) await chmod(abs, mode);
    }

    it("deletes the compiled Python files that an untouched team package holds", async () => {
      const packed = ["loose.pyc", "skills/keep/__pycache__/helper.cpython-313.pyc"];
      for (const path of packed) await teamFile(path, "packed");
      await seal();
      const { body, full } = await bothRoutes(await everyFile());
      expect([...body.deleted].sort()).toEqual(packed);
      for (const path of packed) {
        expect(paths(body.files)).not.toContain(path);
        expect(paths(full)).not.toContain(path);
      }
      await teamFile(packed[0]!, "generated");
      expect(await team().svc.preview({ kind: "plugin", source: addSource })).toEqual({ state: "error", code: "team_copy_modified" });
    });

    it("sends the skill files of a new skill, and no team file", async () => {
      for (let n = 0; n < 18; n++) await teamFile(`skills/keep/notes/${n}.md`, `note ${n}`);
      await seal();
      // A file that is not text goes as base64.
      await writeFile(join(dir, "data.bin"), Buffer.from([0, 1, 2, 255]));
      const markInstalled = vi.fn(async () => undefined);
      const trackUpload = vi.fn(async () => undefined);
      const request = await everyFile();
      const { body, full } = await bothRoutes(request, { markInstalled, trackUpload });
      expect(full).toHaveLength(23);
      expect(body).toEqual({
        teamId: "team-a",
        name: "pack",
        baseVersion: 3,
        contentHash: hashed(full),
        files: full.filter((file) => file.path.startsWith(SKILL)),
        deleted: [],
      });
      expect(paths(body.files)).toEqual([`${SKILL}SKILL.md`, `${SKILL}data.bin`, `${SKILL}scripts/build.sh`]);
      // Once for each of the two sends.
      expect(markInstalled).toHaveBeenCalledTimes(2);
      expect(trackUpload).toHaveBeenCalledTimes(2);
    });

    it("deletes the old paths of a skill folder whose name differs in case", async () => {
      await teamFile("skills/Cocos-Build-IOS/SKILL.md", "# old body\n");
      await teamFile("skills/Cocos-Build-IOS/old.md", "old");
      await seal();
      const { body } = await bothRoutes(await everyFile());
      expect(paths(body.files)).toEqual([`${SKILL}SKILL.md`, `${SKILL}scripts/build.sh`]);
      expect([...body.deleted].sort()).toEqual(["skills/Cocos-Build-IOS/SKILL.md", "skills/Cocos-Build-IOS/old.md"]);
    });

    it("leaves out an identical file of a replaced skill, and sends one whose executable bit differs", async () => {
      await writeFile(join(dir, "run.sh"), "#!/bin/sh\n");
      await teamFile(`${SKILL}SKILL.md`, "# old body\n");
      await teamFile(`${SKILL}old.md`, "old");
      await teamFile(`${SKILL}run.sh`, "#!/bin/sh\n");
      await teamFile(`${SKILL}scripts/build.sh`, "#!/bin/sh\n");
      await teamFile("bin/tool.sh", "#!/bin/sh\n", 0o644);
      await seal();
      // win32: the bits of the team copy come from its install record, and the skill files on disk have none.
      executables = ["bin/tool.sh", `${SKILL}run.sh`];
      const extra = { platform: "win32" as const };
      const { body } = await bothRoutes(await everyFile(extra), extra, executables);
      expect(body.files.map((file) => [file.path, file.is_executable])).toEqual([
        [`${SKILL}SKILL.md`, false],
        [`${SKILL}run.sh`, false],
      ]);
      expect(body.deleted).toEqual([`${SKILL}old.md`]);
    });

    it("deletes a team file that the member unticked", async () => {
      const sent = merged.filter((path) => path !== "skills/keep/SKILL.md");
      const { body } = await bothRoutes(input({ reviewedPaths: merged, includePaths: sent }));
      expect(paths(body.files)).toEqual([`${SKILL}SKILL.md`, `${SKILL}scripts/build.sh`]);
      expect(body.deleted).toEqual(["skills/keep/SKILL.md"]);
    });

    /** The real API client over a fake Panel: what each route receives, byte for byte. */
    function panel(changesAnswer: (signal: AbortSignal, accepted: () => Response) => Response | Promise<Response>, timeoutMs?: number) {
      const calls: { route: string; raw: string }[] = [];
      const staged = {
        request_id: REQUEST_ID, team_id: "team-a", kind: "plugin", name: "pack", description: "", content_hash: "a".repeat(64),
        file_count: 2, total_bytes: 10, base_version: 3, submitted_by: "u1", submitted_at_ms: 1, status: "pending",
        decided_by: null, decided_at_ms: null, reject_reason: null, result_version: null,
      };
      const accepted = () => new Response(JSON.stringify({ code: 0, data: { request: staged, replaced_request_ids: [] } }));
      const client = createInventoryApi({
        signal: new AbortController().signal,
        ...(timeoutMs ? { timeoutMs } : {}),
        fetch: (async (url: string, init: RequestInit) => {
          const route = url.slice(url.indexOf("team-catalog/"));
          calls.push({ route, raw: init.body as string });
          return route === "team-catalog/request/submit-changes" ? changesAnswer(init.signal!, accepted) : accepted();
        }) as unknown as typeof fetch,
      });
      const api = {
        listTeamCatalog: async () => [TEAM_ITEM],
        submitTeamCatalogRequest: client.submitTeamCatalogRequest,
        submitTeamCatalogChanges: client.submitTeamCatalogChanges,
      };
      return { calls, api };
    }

    const answer = (status: number, code: number, message: string, errorCode?: string) => () =>
      new Response(JSON.stringify({ code, message, ...(errorCode ? { data: { error_code: errorCode } } : {}) }), { status });
    const noChangesAction = answer(404, 404, "UNKNOWN_SKILL_ACTION");

    it("sends the whole plugin once to a server without the changes action", async () => {
      const server = panel(noChangesAction);
      const markInstalled = vi.fn(async () => undefined);
      const trackUpload = vi.fn(async () => undefined);
      const { svc } = team({ api: server.api, markInstalled, trackUpload });
      expect(await svc.publish(input())).toEqual({ state: "requested", fileCount: 2, personalCopy: "kept_pending" });
      expect(server.calls.map((call) => call.route)).toEqual(["team-catalog/request/submit-changes", "team-catalog/request/submit"]);
      const [changes, full] = server.calls.map((call) => JSON.parse(call.raw) as { files: Wire[]; content_hash?: string; description?: string });
      expect(paths(full!.files)).toEqual(merged);
      expect(hashed(full!.files)).toBe(changes!.content_hash);
      expect(full!.description).toBe("team pack");
      expect(markInstalled).toHaveBeenCalledTimes(1);
      expect(trackUpload).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["a server that cannot reach its core", answer(502, 502, "KERNEL_UNAVAILABLE"), "server_unavailable", undefined],
      ["a stale base", answer(502, 40_901, "m", "TEAM_CATALOG_REQUEST_STALE"), "request_stale", undefined],
      ["a refused request", answer(502, 40_001, "m"), "rejected", undefined],
      ["a body over the limit", answer(502, 41_301, "m"), "too_large", undefined],
      ["a network failure", () => { throw new Error("socket closed"); }, "network", undefined],
      ["a timeout", (signal: AbortSignal) => new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))), "network", 20],
    ] as const)("keeps the error of %s and does not send the whole plugin", async (_name, changesAnswer, code, timeoutMs) => {
      const server = panel(changesAnswer, timeoutMs);
      const markInstalled = vi.fn(async () => undefined);
      const trackUpload = vi.fn(async () => undefined);
      const { svc } = team({ api: server.api, markInstalled, trackUpload });
      expect(await svc.publish(input())).toEqual({ state: "error", code });
      expect(server.calls.map((call) => call.route)).toEqual(["team-catalog/request/submit-changes"]);
      expect(markInstalled).not.toHaveBeenCalled();
      expect(trackUpload).not.toHaveBeenCalled();
    });

    /** A team plugin whose stored description is `stored`, and the body of each route when `typed` is sent. */
    async function descriptions(stored: string, typed: string, changesAnswer: Parameters<typeof panel>[0]) {
      const server = panel(changesAnswer);
      const { svc } = team({ api: { ...server.api, listTeamCatalog: async () => [{ ...TEAM_ITEM, description: stored }] } });
      expect(await svc.publish(input({ description: typed }))).toMatchObject({ state: "requested" });
      return server.calls.map((call) => JSON.parse(call.raw) as { description?: string });
    }

    it.each([
      ["the member did not touch", "team pack", "team pack"],
      ["has spaces around it, sent trimmed by the dialog", " Build tools ", "Build tools"],
      ["differs from the input only by spaces", "Build tools", " Build tools\n"],
      ["is empty", "", ""],
    ])("leaves out a description that %s", async (_name, stored, typed) => {
      const [changes] = await descriptions(stored, typed, (_signal, accepted) => accepted());
      expect(changes).not.toHaveProperty("description");
    });

    it.each([
      ["new words", " Build tools for iOS and Android ", "Build tools for iOS and Android"],
      ["no words", "", ""],
    ])("sends a description changed to %s, on both routes", async (_name, typed, trimmed) => {
      const [changes, full] = await descriptions("Build tools", typed, noChangesAction);
      expect(changes!.description).toBe(trimmed);
      // The full send stays as it was: it sends what the client gave.
      expect(full!.description).toBe(typed);
    });

    it("sends a body of only the skill for a large team plugin", { timeout: 30_000 }, async () => {
      // With the manifest and skills/keep: 737 files and about 4.3 MB of invented text.
      for (let n = 0; n < 735; n++) await teamFile(`skills/bulk-${n % 40}/part-${n}.md`, `invented line ${n}\n`.repeat(330));
      await seal();
      await writeFile(join(dir, "notes.md"), "a few notes\n");
      const request = await everyFile();
      const current = panel((_signal, accepted) => accepted());
      const old = panel(noChangesAction);
      expect(await team({ api: current.api }).svc.publish(request)).toMatchObject({ state: "requested" });
      expect(await team({ api: old.api }).svc.publish(request)).toMatchObject({ state: "requested" });      const changes = JSON.parse(current.calls[0]!.raw) as { files: Wire[]; deleted: string[] };
      expect(paths(changes.files)).toEqual([`${SKILL}SKILL.md`, `${SKILL}notes.md`, `${SKILL}scripts/build.sh`]);
      expect(changes.deleted).toEqual([]);
      expect(old.calls[1]!.route).toBe("team-catalog/request/submit");
    });
  });

  describe("as a member of the team", () => {
    const asMember = (extra: SetupOverrides = {}) =>
      team({ store: { readManaged: async () => record(3), readCredential: async () => ({ ...credential(), teams: [{ name: "game-studio", role: "member" }] }) }, ...extra });

    it("sends a request on the version of the team copy, keeps the folder, and records what to do once it is approved", async () => {
      const trackUpload = vi.fn(async () => undefined);
      const markInstalled = vi.fn(async () => undefined);
      const { svc, submit } = asMember({ trackUpload, markInstalled });
      expect(await svc.publish(input())).toEqual({ state: "requested", fileCount: 2, personalCopy: "kept_pending" });
      expect(submit).toHaveBeenCalledTimes(1);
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

    it("sends a request for an admin too", async () => {
      const { svc, submit } = team({ store: { readManaged: async () => record(3), readCredential: async () => ({ ...credential(), teams: [{ name: "game-studio", role: "admin" }] }) } });
      expect(await svc.publish(input())).toMatchObject({ state: "requested", personalCopy: "kept_pending" });
      expect(submit).toHaveBeenCalledTimes(1);
    });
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
    const { svc, submit } = team();
    const result = await svc.preview({ kind: "plugin", source: addSource });
    if (result.state !== "ok" || !result.replacedSkill) throw new Error("expected a replacement");
    const { token, ...summary } = result.replacedSkill;
    expect(summary).toEqual({ added: ["scripts/build.sh"], changed: ["SKILL.md"], removed: ["old.md"] });
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(result.files.map((file) => file.path)).not.toContain("skills/cocos-build-ios/old.md");
    expect(await svc.publish(input())).toEqual({ state: "error", code: "replace_not_confirmed" });
    expect(await svc.publish(input({ confirmReplace: "0".repeat(64) }))).toEqual({ state: "error", code: "replace_not_confirmed" });
    expect(submit).not.toHaveBeenCalled();

    // Unticking a file changes the summary and the token: the token for every file no longer fits.
    const fewer = merged.filter((path) => path !== "skills/cocos-build-ios/scripts/build.sh");
    const narrowed = await svc.preview({ kind: "plugin", source: addSource, includePaths: fewer });
    if (narrowed.state !== "ok" || !narrowed.replacedSkill) throw new Error("expected a replacement");
    expect(narrowed.replacedSkill).toMatchObject({ added: [], changed: ["SKILL.md"], removed: ["old.md"] });
    expect(narrowed.replacedSkill.token).not.toBe(token);
    expect(await svc.publish(input({ includePaths: fewer, confirmReplace: token }))).toEqual({ state: "error", code: "replace_not_confirmed" });
    expect(submit).not.toHaveBeenCalled();

    expect(await svc.publish(input({ confirmReplace: token }))).toMatchObject({ state: "requested" });
    const sent = (submit.mock.calls[0] as unknown as [string, string, string, { files: { path: string }[] }])[3];
    expect(sent.files.map((file) => file.path)).toEqual(merged);
  });

  it("replaces a team skill folder whose name differs only in case, after the same confirmation", async () => {
    const existing = join(pluginDir, "skills", "Cocos-Build-IOS");
    await mkdir(existing, { recursive: true });
    await writeFile(join(existing, "SKILL.md"), "# old body\n");
    await writeFile(join(existing, "old.md"), "old");
    await seal();
    const { svc, submit } = team();
    const result = await svc.preview({ kind: "plugin", source: addSource });
    if (result.state !== "ok" || !result.replacedSkill) throw new Error("expected a replacement");
    const { token, ...summary } = result.replacedSkill;
    expect(summary).toEqual({ added: ["scripts/build.sh"], changed: ["SKILL.md"], removed: ["old.md"] });
    expect(await svc.publish(input())).toEqual({ state: "error", code: "replace_not_confirmed" });
    expect(submit).not.toHaveBeenCalled();
    expect(await svc.publish(input({ confirmReplace: token }))).toMatchObject({ state: "requested" });
    const sent = (submit.mock.calls[0] as unknown as [string, string, string, { files: { path: string }[] }])[3];
    expect(sent.files.map((file) => file.path)).toEqual(merged);
  });

  it("refuses a package with paths that differ only by case before the personal folder moves", async () => {
    await rm(join(pluginDir, "skills"), { recursive: true });
    await mkdir(join(pluginDir, "Skills", "keep"), { recursive: true });
    await writeFile(join(pluginDir, "Skills", "keep", "SKILL.md"), "# keep");
    await seal();
    const { svc, submit } = team();
    expect(await svc.preview({ kind: "plugin", source: addSource })).toEqual({ state: "error", code: "case_collision" });
    expect(await svc.publish(input())).toEqual({ state: "error", code: "case_collision" });
    expect(submit).not.toHaveBeenCalled();
    expect(await readFile(join(dir, "SKILL.md"), "utf8")).toBe("# cocos build ios\n");
    expect(await stat(join(root, ".agent-memory", "backups")).catch(() => null)).toBeNull();
  });

  it("uses the folder where SKILL.md was found, records that entry for deletion after approval, and refuses a SKILL.md that leads out of it", async () => {
    // ~/.claude/skills/cocos-build-ios is a link to the user's folder: the link is the skill entry.
    const entry = join(root, ".claude", "skills", "cocos-build-ios");
    await mkdir(join(root, ".claude", "skills"), { recursive: true });
    await symlink(dir, entry);
    const linked = { skill: { name: "cocos-build-ios", source: "user", harness: "claude" }, fileReal: join(dir, "SKILL.md"), openedFile: join(entry, "SKILL.md") } as unknown as LocatedSkill;
    const trackUpload = vi.fn(async () => undefined);
    const { svc } = team({ locateSkills: async () => [linked], trackUpload });
    expect(await svc.publish(input())).toMatchObject({ state: "requested", personalCopy: "kept_pending" });
    // The link is what is deleted once the request is approved; nothing is deleted now.
    expect(trackUpload).toHaveBeenCalledWith(expect.objectContaining({ personal: { skillName: "cocos-build-ios", dir: entry } }));
    expect((await lstat(entry)).isSymbolicLink()).toBe(true);
    expect(await readFile(join(dir, "SKILL.md"), "utf8")).toBe("# cocos build ios\n");

    const other = join(root, "other");
    await mkdir(other, { recursive: true });
    await writeFile(join(other, "SKILL.md"), "# other");
    const escaping = { skill: { name: "cocos-build-ios", source: "user", harness: "claude" }, fileReal: join(other, "SKILL.md"), openedFile: join(dir, "SKILL.md") } as unknown as LocatedSkill;
    const refused = team({ locateSkills: async () => [escaping] });
    expect(await refused.svc.preview({ kind: "plugin", source: addSource })).toEqual({ state: "error", code: "not_a_skill" });
    expect(await refused.svc.publish(input())).toEqual({ state: "error", code: "not_a_skill" });
    expect(refused.submit).not.toHaveBeenCalled();
    expect(await readFile(join(other, "SKILL.md"), "utf8")).toBe("# other");
  });

  it("sends the team files it checked, even when one changes after the check", async () => {
    const { svc, submit } = team({
      locateSkills: async () => {
        // Runs after the team copy was read and checked.
        await writeFile(join(pluginDir, "skills", "keep", "SKILL.md"), "# keep, changed after the check");
        return [at(dir)];
      },
    });
    expect(await svc.publish(input())).toMatchObject({ state: "requested" });
    const sent = (submit.mock.calls[0] as unknown as [string, string, string, { files: { path: string; content: string }[] }])[3];
    expect(sent.files.find((file) => file.path === "skills/keep/SKILL.md")?.content).toBe("# keep");
  });

  it("sends a verified team file that is gone from the folder by the time the package is built", async () => {
    const { svc, submit } = team({
      locateSkills: async () => {
        // Runs after the team copy was read and checked, before the package is listed.
        await rm(join(pluginDir, "skills", "keep", "SKILL.md"));
        return [at(dir)];
      },
    });
    expect(await svc.publish(input())).toMatchObject({ state: "requested" });
    const sent = (submit.mock.calls[0] as unknown as [string, string, string, { files: { path: string; content: string }[] }])[3];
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
    const { svc, submit } = team({ platform: "win32" });
    expect(await svc.publish(input({ reviewedPaths: files, includePaths: files }))).toMatchObject({ state: "requested" });
    const sent = (submit.mock.calls[0] as unknown as [string, string, string, { files: { path: string; is_executable: boolean }[] }])[3];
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
      expect(await posix.svc.publish(input({ reviewedPaths: files, includePaths: files }))).toMatchObject({ state: "requested" });
      const sent = (posix.submit.mock.calls[0] as unknown as [string, string, string, { files: { path: string; is_executable: boolean }[] }])[3];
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
    expect(v4.submit).not.toHaveBeenCalled();
    const again = await v4.svc.preview({ kind: "plugin", source: addSource });
    if (again.state !== "ok" || !again.replacedSkill) throw new Error("expected a replacement");
    expect(await v4.svc.publish(input({ confirmReplace: again.replacedSkill.token }))).toMatchObject({ state: "requested" });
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
    const { svc, submit } = team();
    const result = await svc.preview({ kind: "plugin", source: addSource });
    if (result.state !== "ok") throw new Error("expected ok");
    expect(result.files.find((file) => file.path === "skills/cocos-build-ios/leak.md")?.skipped).toBe("symlink");
    await svc.publish(input());
    expect(JSON.stringify(submit.mock.calls)).not.toContain("outside-secret");
    // Nothing is deleted before the request is approved, and the file the link points to is never touched.
    expect(await stat(dir).then(() => true, () => false)).toBe(true);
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

    const trackUpload = vi.fn(async () => undefined);
    const { svc } = team({
      paths: linkedPaths,
      home: () => linkedHome,
      trackUpload,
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
    expect(await svc.publish(input())).toMatchObject({ state: "requested", personalCopy: "kept_pending" });
    // The real folder is the entry to delete after approval, not the link to it.
    expect(trackUpload).toHaveBeenCalledWith(expect.objectContaining({ personal: { skillName: "cocos-build-ios", dir: realSkill } }));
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

    const trackUpload = vi.fn(async () => undefined);
    const { svc } = team({
      paths: linkedPaths,
      home: () => linkedHome,
      trackUpload,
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
    expect(await svc.publish(input())).toMatchObject({ state: "requested", personalCopy: "kept_pending" });
    expect(trackUpload).toHaveBeenCalledWith(expect.objectContaining({ personal: { skillName: "cocos-build-ios", dir: realSkill } }));
    expect(await stat(join(linkedHome, ".agent-memory", "backups")).catch(() => null)).toBeNull();
  });
});

describe("a member uploading a plugin", () => {
  const member = (extra: SetupOverrides = {}) =>
    setup({ store: { readCredential: async () => ({ ...credential(), teams: [{ name: "game-studio", role: "member" }] }) }, ...extra });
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
  const ITEM = { item_id: "item-1", team_id: "team-a", kind: "plugin", name: "cocos-build-ios", description: "d", version: 4, content_hash: "a".repeat(64), file_count: 1, total_bytes: 1, updated_by: "ann", created_at_ms: 1, updated_at_ms: 2 } as TeamCatalogItemSummary;

  it("sends a request on version 0 for a plugin the team does not have, and installs nothing before it is approved", async () => {
    const markInstalled = vi.fn(async () => undefined);
    const trackUpload = vi.fn(async () => undefined);
    const { svc, submit } = member({ markInstalled, trackUpload });
    expect(await svc.publish(input())).toEqual({ state: "requested", fileCount: 2 });
    expect(submit).toHaveBeenCalledTimes(1);
    const sent = (submit.mock.calls[0] as unknown as [string, string, string, { files: { path: string; content: string }[]; baseVersion: number }])[3];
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
});

describe("a plugin of Codex, Cursor or Antigravity", () => {
  let codexDir = "";
  let row: {
    name: string;
    marketplace: string;
    version: string;
    source: null;
    dir?: string;
    blocked?: { reason: "folder_missing" } | { reason: "version_differs"; marketplaceVersion: string; installedVersion: string };
  };
  const asked: (string | undefined)[] = [];
  const codexSource = { codexMarketplace: "warp-market", codexPlugin: "warp" };
  const withCodex = () =>
    setup({
      codexPlugins: async (marketplace) => {
        asked.push(marketplace);
        return [row];
      },
    });

  beforeEach(async () => {
    asked.length = 0;
    codexDir = join(root, "codex-home", "marketplaces", "warp-market", "plugins", "warp");
    await mkdir(join(codexDir, ".codex-plugin"), { recursive: true });
    await writeFile(join(codexDir, ".codex-plugin", "plugin.json"), JSON.stringify({ name: "warp", version: "1.0.0" }));
    await writeFile(join(codexDir, "README.md"), "# warp");
    // A file with a secret name, which the upload must leave out.
    await writeFile(join(codexDir, "server.pem"), SECRET);
    row = { name: "warp", marketplace: "warp-market", version: "1.0.0", source: null, dir: codexDir };
  });

  const input = (source: unknown, files: string[], name: string) => ({
    kind: "plugin",
    source,
    name,
    description: "",
    teamId: "team-a",
    reviewedPaths: files,
    includePaths: files,
  });
  const FILES = [".codex-plugin/plugin.json", "README.md"];

  it("refuses a folder outside the marketplace folder, at preview and at publish", async () => {
    const market = join(root, "codex-home", "marketplaces", "warp-market");
    const elsewhere = join(root, "elsewhere");
    await mkdir(join(elsewhere, ".codex-plugin"), { recursive: true });
    await writeFile(join(elsewhere, ".codex-plugin", "plugin.json"), JSON.stringify({ name: "warp", version: "1.0.0" }));
    await writeFile(join(elsewhere, "README.md"), "# not a plugin");
    let path = codexDir;
    const run = async (argv: string[]) =>
      argv[1] === "marketplace"
        ? JSON.stringify({ marketplaces: [{ name: "warp-market", root: market }] })
        : JSON.stringify({ installed: [{ pluginId: "warp@warp-market", name: "warp", marketplaceName: "warp-market", version: "1.0.0", enabled: true, source: { source: "local", path } }] });
    const { svc, submit } = setup({ codexPlugins: (marketplace) => detectCodexPlugins(run, "/no-such-home", marketplace) });
    expect((await svc.preview({ kind: "plugin", source: codexSource })).state).toBe("ok");
    // The entry now points elsewhere, between the preview and the publish.
    path = elsewhere;
    expect(await svc.publish(input(codexSource, FILES, "warp"))).toEqual({ state: "error", code: "not_found" });
    expect(await svc.preview({ kind: "plugin", source: codexSource })).toEqual({ state: "error", code: "not_found" });
    expect(submit).not.toHaveBeenCalled();
  });

  it("takes a plugin that is its own marketplace folder, at preview and at publish", async () => {
    const run = async (argv: string[]) =>
      argv[1] === "marketplace"
        ? JSON.stringify({ marketplaces: [{ name: "warp-market", root: codexDir }] })
        : JSON.stringify({ installed: [{ pluginId: "warp@warp-market", name: "warp", marketplaceName: "warp-market", version: "1.0.0", enabled: true, source: { source: "local", path: codexDir } }] });
    const { svc } = setup({ codexPlugins: (marketplace) => detectCodexPlugins(run, "/no-such-home", marketplace) });
    expect((await svc.preview({ kind: "plugin", source: codexSource })).state).toBe("ok");
    expect(await svc.publish(input(codexSource, FILES, "warp"))).toEqual({ state: "requested", fileCount: 2 });
  });

  it("previews and publishes a plugin while the list of another marketplace fails", async () => {
    const run = async (argv: string[]) => {
      if (argv[1] === "marketplace") return JSON.stringify({ marketplaces: [{ name: "broken-market", root }, { name: "warp-market", root: codexDir }] });
      if (argv[argv.indexOf("-m") + 1] === "broken-market") throw new Error("refused");
      return JSON.stringify({ installed: [{ pluginId: "warp@warp-market", name: "warp", marketplaceName: "warp-market", version: "1.0.0", enabled: true, source: { source: "local", path: codexDir } }] });
    };
    const { svc } = setup({ codexPlugins: (marketplace) => detectCodexPlugins(run, "/no-such-home", marketplace) });

    expect((await svc.preview({ kind: "plugin", source: codexSource })).state).toBe("ok");
    expect(await svc.publish(input(codexSource, FILES, "warp"))).toEqual({ state: "requested", fileCount: 2 });
    // A plugin of the marketplace that cannot be listed is a failure, not a plugin that is gone.
    expect(await svc.preview({ kind: "plugin", source: { codexMarketplace: "broken-market", codexPlugin: "warp" } })).toEqual({ state: "error", code: "bad_response" });
  });

  it("previews and publishes a plugin while Codex refuses to list the marketplaces", async () => {
    const codexHome = join(root, "codex-home");
    await writeFile(join(codexHome, "config.toml"), `[marketplaces.warp-market]\nsource_type = "local"\nsource = "${codexDir}"\n`);
    const run = async (argv: string[]) => {
      if (argv[1] === "marketplace") {
        throw Object.assign(new Error("codex failed"), { stderr: "Error: failed to load marketplace(s):\n- `broken-market` at /srv/broken: marketplace root does not contain a supported manifest\n" });
      }
      return JSON.stringify({ installed: [{ pluginId: "warp@warp-market", name: "warp", marketplaceName: "warp-market", version: "1.0.0", enabled: true, source: { source: "local", path: codexDir } }] });
    };
    const { svc } = setup({ codexPlugins: (marketplace) => detectCodexPlugins(run, "/no-such-home", marketplace, codexHome) });

    expect((await svc.preview({ kind: "plugin", source: codexSource })).state).toBe("ok");
    expect(await svc.publish(input(codexSource, FILES, "warp"))).toEqual({ state: "requested", fileCount: 2 });
  });

  it.each([
    ["the home folder", "person", undefined],
    ["a folder above the home folder", ".", undefined],
    ["a second name of the home folder", "second", "person"],
    ["a second name of a folder above the home folder", "second", "."],
  ])("refuses %s, at detection, preview and publish", async (_, taken, same) => {
    // Invented folders only: the home folder of the test is injected.
    const person = join(root, "person");
    if (same) secondNames.set(join(root, "second"), join(root, same));
    for (const dir of [root, person, join(root, "second")]) {
      await mkdir(join(dir, ".codex-plugin"), { recursive: true });
      await writeFile(join(dir, ".codex-plugin", "plugin.json"), JSON.stringify({ name: "warp", version: "1.0.0" }));
    }
    let path = codexDir;
    const run = async (argv: string[]) =>
      argv[1] === "marketplace"
        ? JSON.stringify({ marketplaces: [{ name: "warp-market", root }] })
        : JSON.stringify({ installed: [{ pluginId: "warp@warp-market", name: "warp", marketplaceName: "warp-market", version: "1.0.0", enabled: true, source: { source: "local", path } }] });
    const { svc, submit } = setup({ codexPlugins: (marketplace) => detectCodexPlugins(run, person, marketplace) });
    expect((await svc.preview({ kind: "plugin", source: codexSource })).state).toBe("ok");
    // The entry now points there, between the preview and the publish.
    path = join(root, taken);
    expect((await detectCodexPlugins(run, person)).map((row) => row.blocked)).toEqual([{ reason: "outside_marketplace" }]);
    expect(await svc.publish(input(codexSource, FILES, "warp"))).toEqual({ state: "error", code: "not_found" });
    expect(await svc.preview({ kind: "plugin", source: codexSource })).toEqual({ state: "error", code: "not_found" });
    expect(submit).not.toHaveBeenCalled();
  });

  it("does not tell folders apart by an inode number of 0, and still refuses the home folder by its path", async () => {
    const person = join(root, "person");
    await mkdir(person);
    noInode.add(codexDir).add(person);
    let path = codexDir;
    const run = async (argv: string[]) =>
      argv[1] === "marketplace"
        ? JSON.stringify({ marketplaces: [{ name: "warp-market", root }] })
        : JSON.stringify({ installed: [{ pluginId: "warp@warp-market", name: "warp", marketplaceName: "warp-market", version: "1.0.0", enabled: true, source: { source: "local", path } }] });
    const { svc } = setup({ codexPlugins: (marketplace) => detectCodexPlugins(run, person, marketplace) });
    expect((await detectCodexPlugins(run, person))[0]).toMatchObject({ dir: codexDir });
    expect((await svc.preview({ kind: "plugin", source: codexSource })).state).toBe("ok");
    expect(await svc.publish(input(codexSource, FILES, "warp"))).toEqual({ state: "requested", fileCount: 2 });
    path = person;
    expect((await detectCodexPlugins(run, person)).map((row) => row.blocked)).toEqual([{ reason: "outside_marketplace" }]);
    expect(await svc.preview({ kind: "plugin", source: codexSource })).toEqual({ state: "error", code: "not_found" });
  });

  it("reads the folder Codex names now, and sends today's request without a path or an upstream field", async () => {
    const { svc, submit } = withCodex();
    const preview = await svc.preview({ kind: "plugin", source: codexSource });
    expect(preview).toMatchObject({ state: "ok", defaultName: "warp", folder: "" });
    if (preview.state !== "ok") throw new Error("expected ok");
    expect(preview.files.find((file) => file.path === "server.pem")?.skipped).toBe("secret");
    expect(JSON.stringify(preview)).not.toContain(root);
    expect(await svc.publish(input(codexSource, FILES, "warp"))).toEqual({ state: "requested", fileCount: 2 });
    expect(asked).toEqual(["warp-market", "warp-market"]);
    const sent = (submit.mock.calls[0] as unknown as [string, string, string, Record<string, unknown> & { files: { path: string }[] }])[3];
    expect(Object.keys(sent).sort()).toEqual(["baseVersion", "description", "files", "name", "teamId"]);
    expect(sent.files.map((file) => file.path).sort()).toEqual(FILES);
    expect(JSON.stringify(sent)).not.toContain(SECRET);
  });

  it("refuses at publish a Codex plugin whose folder vanished or whose version changed after the preview", async () => {
    const { svc, submit } = withCodex();
    expect(await svc.preview({ kind: "plugin", source: codexSource })).toMatchObject({ state: "ok" });
    row = { name: "warp", marketplace: "warp-market", version: "1.0.0", source: null, blocked: { reason: "version_differs", marketplaceVersion: "1.1.0", installedVersion: "1.0.0" } };
    expect(await svc.publish(input(codexSource, FILES, "warp"))).toEqual({ state: "error", code: "changed" });
    row = { name: "warp", marketplace: "warp-market", version: "1.0.0", source: null, blocked: { reason: "folder_missing" } };
    expect(await svc.publish(input(codexSource, FILES, "warp"))).toEqual({ state: "error", code: "not_found" });
    expect(await svc.preview({ kind: "plugin", source: codexSource })).toEqual({ state: "error", code: "not_found" });
    expect(submit).not.toHaveBeenCalled();
  });

  it("refuses a Codex row that is not listed, and a source that carries a path or a flag", async () => {
    const { svc } = withCodex();
    expect(await svc.preview({ kind: "plugin", source: { codexMarketplace: "warp-market", codexPlugin: "other" } })).toEqual({ state: "error", code: "not_found" });
    expect(await setup().svc.preview({ kind: "plugin", source: codexSource })).toEqual({ state: "error", code: "not_found" });
    for (const source of [{ ...codexSource, path: codexDir }, { codexMarketplace: "--remote", codexPlugin: "warp" }, { codexMarketplace: "a/b", codexPlugin: "warp" }]) {
      expect(await svc.preview({ kind: "plugin", source } as never)).toEqual({ state: "error", code: "bad_response" });
    }
    expect(asked).toEqual(["warp-market"]);
  });

  it.each([
    ["cursor", cursorLocalPluginsDir],
    ["agy", agyPluginsDir],
  ] as const)("finds a %s plugin by its slot and sends today's request", async (tool, rootOf) => {
    const folder = join(rootOf(resolvePaths({ SHELL: "/bin/zsh" }, root)), "notes");
    await mkdir(join(folder, ".claude-plugin"), { recursive: true });
    await writeFile(join(folder, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "notes" }));
    const { svc, submit } = setup();
    const picked = { tool, slot: "notes" };
    const preview = await svc.preview({ kind: "plugin", source: picked });
    expect(preview).toMatchObject({ state: "ok", defaultName: "notes", folder: "" });
    expect(JSON.stringify(preview)).not.toContain(root);
    expect(await svc.publish(input(picked, [".claude-plugin/plugin.json"], "notes"))).toEqual({ state: "requested", fileCount: 2 });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("refuses a slot the tool does not list, a path as a slot, and a link that leaves the tool's folder", async () => {
    const cursor = cursorLocalPluginsDir(resolvePaths({ SHELL: "/bin/zsh" }, root));
    await mkdir(join(cursor, "notes"), { recursive: true });
    await symlink(dir, join(cursor, "away"));
    const { svc, submit } = setup();
    for (const slot of ["absent", "away"]) {
      expect(await svc.preview({ kind: "plugin", source: { tool: "cursor", slot } }), slot).toEqual({ state: "error", code: "not_found" });
    }
    for (const slot of ["..", "a..b", "notes/..", "notes\\x", dir]) {
      expect(await svc.preview({ kind: "plugin", source: { tool: "cursor", slot } }), slot).toEqual({ state: "error", code: "bad_response" });
    }
    expect(await svc.preview({ kind: "plugin", source: { tool: "claude", slot: "notes" } } as never)).toEqual({ state: "error", code: "bad_response" });
    expect(submit).not.toHaveBeenCalled();
  });

  it("no longer takes a folder path from the client", async () => {
    const { svc, submit } = setup();
    expect(await svc.preview({ kind: "plugin", source: { path: dir } } as never)).toEqual({ state: "error", code: "bad_response" });
    expect(await svc.publish(input({ path: dir }, ["SKILL.md", "plugin.json"], "cocos-build-ios"))).toEqual({ state: "error", code: "bad_response" });
    expect(submit).not.toHaveBeenCalled();
  });
});

describe("the first upload of a plugin, sent as one zip in parts", () => {
  let installDir = "";
  let reviewed: string[] = [];

  /** Bytes that do not compress, so the number of parts follows from the size of the package. */
  function noise(seed: string, length: number): Buffer {
    const blocks: Buffer[] = [];
    for (let at = 0; at * 32 < length; at++) blocks.push(createHash("sha256").update(`${seed}:${at}`).digest());
    return Buffer.concat(blocks).subarray(0, length);
  }

  /** An invented plugin of `count` files, the manifest and files of `size` bytes: 6 of 180 000 bytes make 6 parts. */
  async function invent(count = 7, size = 180_000) {
    installDir = join(root, "cache", "market", "big", "1.0.0");
    await mkdir(join(installDir, ".claude-plugin"), { recursive: true });
    await mkdir(join(installDir, "data"), { recursive: true });
    await writeFile(join(installDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "big" }));
    const names = Array.from({ length: count - 1 }, (_, at) => `data/file-${String(at).padStart(3, "0")}.bin`);
    for (const name of names) await writeFile(join(installDir, ...name.split("/")), noise(name, size));
    reviewed = [".claude-plugin/plugin.json", ...names];
  }

  const input = () => ({
    kind: "plugin" as const,
    source: { claudePlugin: "big@market" },
    name: "big",
    description: "Invented",
    teamId: "team-a",
    reviewedPaths: reviewed,
    includePaths: reviewed,
  });

  const reply = (data: unknown) => new Response(JSON.stringify({ code: 0, data }));
  const failure = (status: number, code: number, data?: unknown) => () =>
    new Response(JSON.stringify({ code, message: "m", ...(data ? { data } : {}) }), { status });
  const staged = { request: { request_id: REQUEST_ID, file_count: 7 }, replaced_request_ids: [] };

  interface Call {
    route: string;
    raw: string;
    body: Record<string, any>;
  }
  type Answer = (call: Call, signal: AbortSignal) => Response | Promise<Response> | undefined;

  /** A Panel with the part action: it keeps the parts per upload, and joins them on submit as Core does. */
  function panel(options: { part?: Answer; submit?: Answer; any?: Answer; old?: boolean; timeoutMs?: number; items?: TeamCatalogItemSummary[] } = {}) {
    const calls: Call[] = [];
    const parts = new Map<string, Map<number, string>>();
    const joined: Buffer[] = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      const route = url.slice(url.indexOf("/api/v1/") + "/api/v1/".length);
      const call = { route, raw: init.body as string, body: JSON.parse(init.body as string) as Record<string, any> };
      calls.push(call);
      const forced = await options.any?.(call, init.signal!);
      if (forced) return forced;
      if (route === "meta/team/list") return reply({ items: TEAMS.map((team) => ({ team_id: team.teamId, name: team.name })) });
      if (route === "skill/team-catalog/list") return reply({ items: options.items ?? [] });
      if (route === "skill/team-catalog/request/upload-part") {
        if (options.old) return new Response(JSON.stringify({ code: 404, message: "UNKNOWN_SKILL_ACTION" }), { status: 404 });
        if (call.body.data !== undefined) {
          const answer = await options.part?.(call, init.signal!);
          if (answer) return answer;
          const held = parts.get(`${call.body.team_id}:${call.body.upload_id}`) ?? new Map<number, string>();
          held.set(call.body.index, call.body.data);
          parts.set(`${call.body.team_id}:${call.body.upload_id}`, held);
        }
        return reply({ have: [...(parts.get(`${call.body.team_id}:${call.body.upload_id}`)?.keys() ?? [])].sort((a, b) => a - b) });
      }
      const zipUpload = call.body.zip_upload as { upload_id: string; total: number; size: number; sha256: string } | undefined;
      const answer = await options.submit?.(call, init.signal!);
      if (answer) return answer;
      if (zipUpload) {
        const held = parts.get(`${call.body.team_id}:${zipUpload.upload_id}`);
        const text = Array.from({ length: zipUpload.total }, (_, at) => held?.get(at) ?? "").join("");
        const zip = Buffer.from(text, "base64");
        if (text.length !== zipUpload.size || createHash("sha256").update(zip).digest("hex") !== zipUpload.sha256) {
          return failure(502, 40901, { error_code: "TEAM_CATALOG_UPLOAD_PARTS_MISSING", restart: true })();
        }
        joined.push(zip);
      }
      return reply(staged);
    };
    const client = createInventoryApi({
      signal: new AbortController().signal,
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      fetch: fetchImpl as unknown as typeof fetch,
    });
    const sentParts = () => calls.filter((call) => call.route.endsWith("upload-part") && call.body.data !== undefined);
    return {
      calls,
      joined,
      parts,
      client,
      sentParts,
      sent: () => sentParts().map((call) => call.body.index as number),
      submits: () => calls.filter((call) => call.route.endsWith("request/submit")),
    };
  }

  function daemon(server: ReturnType<typeof panel>, extra: SetupOverrides = {}) {
    return setup({
      claudePlugins: async () => [{ key: "big@market", name: "big", marketplace: "market", version: "1.0.0", installReal: installDir, scope: "user" }],
      api: server.client,
      ...extra,
    }).svc;
  }

  /** The hub calls, each through the schema of its RPC, as the plugin host passes them. */
  function hub(svc: () => ReturnType<typeof daemon>): UploadRpcs {
    return {
      start: async (value) => publishUploadStartRpc.output.parse(await svc().upload.start(value)),
      probe: async (value) => publishUploadProbeRpc.output.parse(await svc().upload.probe(value)),
      part: async (value) => publishUploadPartRpc.output.parse(await svc().upload.part(value)),
      finish: async (value) => publishUploadFinishRpc.output.parse(await svc().upload.finish(value)),
      cancel: async (value) => svc().upload.cancel(value),
      publish: async (value) => svc().publish(value),
    };
  }

  function watch() {
    const seen: string[] = [];
    return {
      seen,
      signal: new AbortController().signal,
      onPart: (part: number, total: number) => void seen.push(`${part}/${total}`),
      onRestart: () => void seen.push("restart"),
    };
  }

  const send = (server: ReturnType<typeof panel>, svc = daemon(server), to = watch()) => uploadPackage(hub(() => svc), input(), to);

  it("sends 737 files as parts and one submit that names them, and no file list", async () => {
    await invent(737, 1400);
    const server = panel();
    const trackUpload = vi.fn(async () => undefined);
    const to = watch();
    expect(await send(server, daemon(server, { trackUpload }), to)).toEqual({ result: { state: "requested", fileCount: 7 } });

    const submits = server.submits();
    expect(submits).toHaveLength(1);
    expect(submits[0]!.body).not.toHaveProperty("files");
    expect(submits[0]!.body).toMatchObject({ team_id: "team-a", kind: "plugin", name: "big", description: "Invented", base_version: 0 });
    const zipUpload = submits[0]!.body.zip_upload;
    const text = server.sentParts().map((call) => call.body.data).join("");
    const zip = Buffer.from(text, "base64");
    expect(zipUpload).toEqual({ upload_id: server.sentParts()[0]!.body.upload_id, total: server.sent().length, size: text.length, sha256: createHash("sha256").update(zip).digest("hex") });
    expect(zipUpload.upload_id).toMatch(/^[0-9a-f]{64}$/);
    expect(server.sent()).toEqual(Array.from({ length: zipUpload.total }, (_, at) => at));
    expect(to.seen).toEqual(server.sent().map((at) => `${at + 1}/${zipUpload.total}`));
    expect(Object.keys(unzipSync(zip)).sort()).toEqual([...reviewed].sort());
    for (const call of server.sentParts()) {
      // The server refuses a part over 256 KiB of text.
      expect(call.body.data.length).toBeLessThanOrEqual(262_144);
      expect(call.raw.length).toBeLessThanOrEqual(262_144 + 1024);
      expect(call.body).toMatchObject({ team_id: "team-a", name: "big", total: zipUpload.total, size: zipUpload.size, sha256: zipUpload.sha256 });
    }
    // The secret of the sign-in goes as the header only, as on every other call.
    expect(trackUpload).toHaveBeenCalledWith({ requestId: REQUEST_ID, userId: "u1", teamId: "team-a", name: "big", optIn: true });
  });

  it("sends a part that failed once a second time", async () => {
    await invent();
    let failed = false;
    const server = panel({ part: (call) => (call.body.index === 2 && !failed ? ((failed = true), failure(502, 50_001)()) : undefined) });
    expect(await send(server)).toEqual({ result: { state: "requested", fileCount: 7 } });
    expect(server.sent()).toEqual([0, 1, 2, 2, 3, 4, 5]);
  });

  it("stops after the third try of one part, and submits nothing", async () => {
    await invent();
    const server = panel({ part: (call) => (call.body.index === 2 ? failure(502, 50_001)() : undefined) });
    expect(await send(server)).toEqual({ stopped: { part: 3, total: 6 }, code: "server_unavailable" });
    expect(server.sent()).toEqual([0, 1, 2, 2, 2]);
    expect(server.submits()).toEqual([]);
  });

  const missing = (indexes: number[]) => failure(502, 40901, { error_code: "TEAM_CATALOG_UPLOAD_PARTS_MISSING", missing: indexes });

  it("sends the parts that the submit names as missing, then the submit once more", async () => {
    await invent();
    let asked = 0;
    const server = panel({ submit: () => (asked++ === 0 ? missing([4])() : undefined) });
    expect(await send(server)).toEqual({ result: { state: "requested", fileCount: 7 } });
    expect(server.sent()).toEqual([0, 1, 2, 3, 4, 5, 4]);
    expect(server.submits()).toHaveLength(2);
  });

  it("stops when the submit still misses a part after the resend", async () => {
    await invent();
    const server = panel({ submit: () => missing([4])() });
    expect(await send(server)).toEqual({ stopped: { part: 5, total: 6 } });
    expect(server.submits()).toHaveLength(2);
  });

  const restart = () => failure(502, 40901, { error_code: "TEAM_CATALOG_UPLOAD_PARTS_MISSING", restart: true })();

  it("starts again from the first part once when the server asks for it", async () => {
    await invent();
    let asked = 0;
    const server = panel({ submit: () => (asked++ === 0 ? (server.parts.clear(), restart()) : undefined) });
    const to = watch();
    expect(await send(server, daemon(server), to)).toEqual({ result: { state: "requested", fileCount: 7 } });
    expect(server.sent()).toEqual([0, 1, 2, 3, 4, 5, 0, 1, 2, 3, 4, 5]);
    expect(to.seen.filter((line) => line === "restart")).toHaveLength(1);
  });

  it("stops at the second restart", async () => {
    await invent();
    const server = panel({ submit: () => (server.parts.clear(), restart()) });
    expect(await send(server)).toEqual({ stopped: { part: 6, total: 6 } });
    expect(server.submits()).toHaveLength(2);
    expect(server.sent()).toHaveLength(12);
  });

  it("sends only the parts that the server does not hold on a new try of the same package", async () => {
    await invent();
    let down = true;
    const server = panel({ part: (call) => (down && call.body.index === 3 ? failure(502, 50_001)() : undefined) });
    const svc = daemon(server);
    expect(await send(server, svc)).toEqual({ stopped: { part: 4, total: 6 }, code: "server_unavailable" });
    down = false;
    const before = server.sent().length;
    expect(await send(server, svc)).toEqual({ result: { state: "requested", fileCount: 7 } });
    expect(server.sent().slice(before)).toEqual([3, 4, 5]);
    expect(new Set(server.sentParts().map((call) => call.body.upload_id)).size).toBe(1);
  });

  it("sends the full package once, with no part, to a server without the part action", async () => {
    await invent();
    const server = panel({ old: true });
    expect(await send(server)).toEqual({ result: { state: "requested", fileCount: 7 } });
    expect(server.sentParts()).toEqual([]);
    expect(server.submits()).toHaveLength(1);
    expect(server.submits()[0]!.body).not.toHaveProperty("zip_upload");
    expect(server.submits()[0]!.body.files.map((file: { path: string }) => file.path).sort()).toEqual([...reviewed].sort());
  });

  it("sends a plugin that the team has already in one call, with the version it builds on", async () => {
    await invent();
    const item = { item_id: "item-1", team_id: "team-a", kind: "plugin", name: "big", description: "d", version: 4, content_hash: "a".repeat(64), file_count: 1, total_bytes: 1, updated_by: "ann", created_at_ms: 1, updated_at_ms: 2 } as TeamCatalogItemSummary;
    const server = panel({ items: [item] });
    const svc = daemon(server);
    expect(await svc.upload.start(input())).toEqual({ whole: true });
    expect(await send(server, svc)).toEqual({ result: { state: "requested", fileCount: 7 } });
    expect(server.calls.filter((call) => call.route.endsWith("upload-part"))).toEqual([]);
    expect(server.submits()).toHaveLength(1);
    expect(server.submits()[0]!.body).toMatchObject({ base_version: 4 });
    expect(server.submits()[0]!.body).not.toHaveProperty("zip_upload");
  });

  it("shows the error of a probe that is not a missing route, with no fallback", async () => {
    await invent();
    const server = panel({ any: (call) => (call.route.endsWith("upload-part") ? failure(502, 50_001)() : undefined) });
    expect(await send(server)).toEqual({ result: { state: "error", code: "server_unavailable" } });
    expect(server.submits()).toEqual([]);
  });

  it.each([
    ["a server failure", () => failure(502, 50_001)(), "server_unavailable"],
    ["a refused key", () => failure(401, 401)(), "auth_failed"],
    ["a network failure", () => Promise.reject(new TypeError("fetch failed")), "network"],
    ["a timeout", (_call: Call, signal: AbortSignal) => new Promise<Response>((_, fail) => signal.addEventListener("abort", () => fail(new Error("aborted")))), "network"],
  ] as const)("stops with today's code after %s on a part, and never sends the full package", async (_name, part, code) => {
    await invent();
    const server = panel({ part: part as Answer, timeoutMs: 100 });
    expect(await send(server)).toEqual({ stopped: { part: 1, total: 6 }, code });
    expect(server.sent()).toEqual([0, 0, 0]);
    expect(server.submits()).toEqual([]);
  });

  it("removes an upload that gets no call for 30 minutes, and keeps one that is in use", async () => {
    await invent();
    const server = panel();
    const svc = daemon(server);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const started = publishUploadStartRpc.output.parse(await svc.upload.start(input()));
      if (!("handle" in started)) throw new Error("no upload");
      const handle = started.handle;
      await vi.advanceTimersByTimeAsync(29 * 60_000);
      expect(await svc.upload.part({ handle, index: 0 })).toEqual({ sent: 0 });
      await vi.advanceTimersByTimeAsync(29 * 60_000);
      expect(await svc.upload.part({ handle, index: 1 })).toEqual({ sent: 1 });
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(await svc.upload.part({ handle, index: 2 })).toEqual({ state: "error", code: "not_found" });
      expect(await svc.upload.finish({ handle })).toEqual({ restart: true });
      expect(await svc.upload.probe({ handle })).toEqual({ state: "error", code: "not_found" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts again after a restart of the daemon, and sends only the parts that did not arrive", async () => {
    await invent();
    const server = panel();
    let svc = daemon(server);
    const to = watch();
    const rpcs = hub(() => svc);
    const part = rpcs.part;
    let restarted = false;
    rpcs.part = async (value) => {
      if (value.index === 3 && !restarted) {
        restarted = true;
        svc = daemon(server);
      }
      return part(value);
    };
    expect(await uploadPackage(rpcs, input(), to)).toEqual({ result: { state: "requested", fileCount: 7 } });
    expect(server.sent()).toEqual([0, 1, 2, 3, 4, 5]);
    expect(to.seen).toContain("restart");
  });

  it("keeps two starts of the same files apart, each with its own team and name", async () => {
    await invent();
    const server = panel();
    const svc = daemon(server);
    const forA = input();
    const forB = { ...input(), teamId: "team-b", name: "other" };
    async function startBoth() {
      const [a, b] = (await Promise.all([svc.upload.start(forA), svc.upload.start(forB)])).map((answer) => publishUploadStartRpc.output.parse(answer));
      if (!a || !b || !("handle" in a) || !("handle" in b)) throw new Error("no upload");
      expect(a.handle).not.toBe(b.handle);
      return [a, b] as const;
    }

    const [a, b] = await startBoth();
    for (let index = 0; index < a.total; index++) {
      expect(await svc.upload.part({ handle: a.handle, index })).toEqual({ sent: index });
      expect(await svc.upload.part({ handle: b.handle, index })).toEqual({ sent: index });
    }
    expect(await svc.upload.finish({ handle: a.handle })).toEqual({ state: "requested", fileCount: 7 });
    expect(await svc.upload.finish({ handle: b.handle })).toEqual({ state: "requested", fileCount: 7 });
    expect(server.submits().map((call) => [call.body.team_id, call.body.name])).toEqual([
      ["team-a", "big"],
      ["team-b", "other"],
    ]);
    // The server still gets one upload id for the same files of one user: the handle stays in the daemon.
    expect(new Set(server.sentParts().map((call) => call.body.upload_id)).size).toBe(1);
    expect(server.calls.filter((call) => call.raw.includes(a.handle) || call.raw.includes(b.handle))).toEqual([]);

    const [c, d] = await startBoth();
    svc.upload.cancel({ handle: c.handle });
    expect(await svc.upload.part({ handle: c.handle, index: 0 })).toEqual({ state: "error", code: "not_found" });
    expect(await svc.upload.part({ handle: d.handle, index: 0 })).toEqual({ sent: 0 });
    expect(server.sentParts().at(-1)!.body).toMatchObject({ team_id: "team-b", name: "other" });
  });

  it("removes the upload state after the request is stored", async () => {
    await invent();
    const server = panel();
    const svc = daemon(server);
    const rpcs = hub(() => svc);
    let handle = "";
    const probe = rpcs.probe;
    rpcs.probe = async (value) => probe({ handle: (handle = value.handle) });
    await uploadPackage(rpcs, input(), watch());
    expect(await svc.upload.part({ handle, index: 0 })).toEqual({ state: "error", code: "not_found" });
  });

  it("answers every step before the limit of a hub call, also when each network call takes its full time", async () => {
    await invent(2, 10);
    // Each call answers just before its timer: 15 s for metadata and the probe, 50 s for a part and the submit.
    // Later the server answers nothing, so only the timer of each call ends it.
    let slow = 0;
    let silent = false;
    const server = panel({
      any: (call, signal) => {
        const full = call.route.endsWith("request/submit") || call.body.data !== undefined ? 50_000 : 15_000;
        return new Promise<undefined>((done, fail) => {
          slow++;
          const timer = silent ? undefined : setTimeout(() => (slow--, done(undefined)), full - 100);
          signal.addEventListener("abort", () => (slow--, clearTimeout(timer), fail(new Error("aborted"))));
        }) as unknown as Promise<Response>;
      },
    });
    const svc = daemon(server);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    /** The time one hub call takes, on the fake clock; file reads run in real time and count as nothing. */
    async function timed<T>(step: Promise<T>): Promise<{ answer: T; ms: number }> {
      const from = Date.now();
      let done = false;
      const answer = step.finally(() => (done = true));
      while (!done) {
        await new Promise((next) => setImmediate(next));
        if (slow > 0) await vi.advanceTimersByTimeAsync(100);
      }
      return { answer: await answer, ms: Date.now() - from };
    }
    try {
      const start = await timed(svc.upload.start(input()));
      const started = publishUploadStartRpc.output.parse(start.answer);
      if (!("handle" in started)) throw new Error("no upload");
      let handle = started.handle;
      const probe = await timed(svc.upload.probe({ handle }));
      const part = await timed(svc.upload.part({ handle, index: 0 }));
      const finish = await timed(svc.upload.finish({ handle }));
      expect(probe.answer).toEqual({ have: [] });
      expect(part.answer).toEqual({ sent: 0 });
      expect(finish.answer).toEqual({ state: "requested", fileCount: 7 });
      for (const step of [start, probe, part, finish]) expect(step.ms).toBeLessThan(60_000);
      expect(part.ms).toBeGreaterThan(45_000);

      const again = publishUploadStartRpc.output.parse((await timed(svc.upload.start(input()))).answer);
      if (!("handle" in again)) throw new Error("no upload");
      handle = again.handle;
      silent = true;
      const lost = [];
      for (const step of [() => svc.upload.probe({ handle }), () => svc.upload.part({ handle, index: 0 }), () => svc.upload.finish({ handle }), () => svc.upload.start(input())]) {
        lost.push(await timed<unknown>(step()));
      }
      expect(lost.map((step) => step.answer)).toEqual(Array(4).fill({ state: "error", code: "network" }));
      for (const step of lost) expect(step.ms).toBeLessThan(60_000);
    } finally {
      vi.useRealTimers();
    }
  });
});
