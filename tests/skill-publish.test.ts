import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CatalogWriteForbidden, CatalogWriteRejected, InventoryApiError } from "../server/inventory-api";
import { createSkillPublish, type SkillPublishDeps } from "../server/skill-publish";
import type { LocatedSkill } from "../server/skill-scanner";
import type { CredentialFile } from "../server/store";

const SECRET = "pam-test-key-9f3a/SECRET";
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

function setup(overrides: Partial<SkillPublishDeps> = {}) {
  const upsert = vi.fn(async () => ({ version: 2, fileCount: 2, unchanged: false }));
  const listTeams = vi.fn(async () => TEAMS);
  const deps: SkillPublishDeps = {
    store: { readCredential: async () => credential() },
    readSettings: async () => ({ origin: "https://panel.example", instanceId: "inst-1" }) as Awaited<ReturnType<SkillPublishDeps["readSettings"]>>,
    api: { listTeams, upsertTeamCatalog: upsert },
    locateSkills: async () => [],
    now: () => NOW,
    home: () => root,
    ...overrides,
  };
  return { svc: createSkillPublish(deps), upsert, listTeams };
}

const source = () => ({ path: dir });

describe("preview", () => {
  it("lists the files, marks the skipped one, and offers the user's teams", async () => {
    const { svc } = setup();
    const result = await svc.preview({ kind: "skill", source: source() });
    expect(result).toMatchObject({ state: "ok", defaultName: "cocos-build-ios", folder: "~/cocos-build-ios", teams: TEAMS });
    if (result.state !== "ok") throw new Error("expected ok");
    expect(result.files.find((file) => file.path === ".env")?.skipped).toBe("secret");
    expect(result.files.find((file) => file.path === "SKILL.md")?.skipped).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(JSON.stringify(result)).not.toContain(root);
  });

  it("refuses a skill name that two different folders hold, and accepts the same folder twice", async () => {
    const other = join(root, "other-copy");
    await mkdir(other, { recursive: true });
    await writeFile(join(other, "SKILL.md"), "# other");
    const at = (folder: string, harness: string) => ({ skill: { name: "cocos-build-ios", source: "user", harness }, fileReal: join(folder, "SKILL.md"), openedFile: "" });
    const twice = [at(dir, "claude"), at(dir, "codex")] as unknown as LocatedSkill[];
    expect(await setup({ locateSkills: async () => twice }).svc.preview({ kind: "skill", source: { skillName: "cocos-build-ios" } })).toMatchObject({ state: "ok" });
    const two = [at(dir, "claude"), at(other, "codex")] as unknown as LocatedSkill[];
    expect(await setup({ locateSkills: async () => two }).svc.preview({ kind: "skill", source: { skillName: "cocos-build-ios" } })).toEqual({ state: "error", code: "ambiguous_skill" });
  });

  it("finds an installed skill by name and excludes third_party_plugin entries", async () => {
    const other = join(root, "plugin-copy");
    await mkdir(other, { recursive: true });
    await writeFile(join(other, "SKILL.md"), "# plugin");
    const located = [{ skill: { name: "cocos-build-ios", source: "user" }, fileReal: join(dir, "SKILL.md"), openedFile: "" }] as unknown as LocatedSkill[];
    const { svc } = setup({ locateSkills: async () => located });
    expect(await svc.preview({ kind: "skill", source: { skillName: "cocos-build-ios" } })).toMatchObject({ state: "ok" });
    expect(await svc.preview({ kind: "skill", source: { skillName: "nope" } })).toEqual({ state: "error", code: "not_found" });

    const pluginOnly = [{ skill: { name: "cocos-build-ios", source: "third_party_plugin" }, fileReal: join(other, "SKILL.md"), openedFile: "" }] as unknown as LocatedSkill[];
    expect(await setup({ locateSkills: async () => pluginOnly }).svc.preview({ kind: "skill", source: { skillName: "cocos-build-ios" } })).toEqual({ state: "error", code: "not_found" });
    const mixed = [...located, ...pluginOnly];
    expect(await setup({ locateSkills: async () => mixed }).svc.preview({ kind: "skill", source: { skillName: "cocos-build-ios" } })).toMatchObject({ state: "ok" });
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
        upsertTeamCatalog: vi.fn(),
      },
    });
    const result = await svc.preview({ kind: "skill", source: source() });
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
    expect(await setup({ store: { readCredential: async () => null } }).svc.preview({ kind: "skill", source: source() })).toEqual({ state: "error", code: "signed_out" });
    expect(await setup().svc.preview({ kind: "plugin", source: { path: join(root, "p.zip") } })).toEqual({ state: "error", code: "zip_unsupported" });
    const none = setup({ api: { listTeams: async () => [], upsertTeamCatalog: vi.fn() } });
    expect(await none.svc.preview({ kind: "skill", source: source() })).toEqual({ state: "error", code: "no_team" });
  });

  it("treats an expired key as signed out", async () => {
    const expired = setup({ now: () => Date.parse("2027-01-01T00:00:00.000Z") });
    expect(await expired.svc.preview({ kind: "skill", source: source() })).toEqual({ state: "error", code: "signed_out" });
    expect(expired.listTeams).not.toHaveBeenCalled();
  });
});

describe("publish", () => {
  const input = (extra: Record<string, unknown> = {}) => ({
    kind: "skill",
    source: source(),
    name: "cocos-build-ios",
    description: "Build and sign the iOS bundle",
    teamId: "team-a",
    reviewedPaths: ["SKILL.md", "scripts/build.sh"],
    includePaths: ["SKILL.md", "scripts/build.sh"],
    ...extra,
  });

  it("sends the skill files to the chosen team without the secret file", async () => {
    const { svc, upsert } = setup();
    expect(await svc.publish(input())).toEqual({ state: "ok", version: 2, fileCount: 2, unchanged: false });
    const [origin, instanceId, key, sent] = upsert.mock.calls[0] as unknown as [string, string, string, { teamId: string; kind: string; name: string; description: string; files: { path: string }[] }];
    expect([origin, instanceId, key]).toEqual(["https://panel.example", "inst-1", SECRET]);
    expect(sent).toMatchObject({ teamId: "team-a", kind: "skill", name: "cocos-build-ios", description: "Build and sign the iOS bundle" });
    expect(sent.files.map((file) => file.path).sort()).toEqual(["SKILL.md", "scripts/build.sh"]);
    expect(JSON.stringify(sent)).not.toContain(SECRET);
  });

  it("sends only the files the admin left ticked, and refuses to drop SKILL.md", async () => {
    const { svc, upsert } = setup();
    await svc.publish(input({ includePaths: ["SKILL.md"] }));
    expect((upsert.mock.calls[0] as unknown as [string, string, string, { files: { path: string }[] }])[3].files.map((file) => file.path)).toEqual(["SKILL.md"]);
    expect(await svc.publish(input({ includePaths: ["scripts/build.sh"] }))).toEqual({ state: "error", code: "not_a_skill" });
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
    expect(await svc.publish(input({ includePaths: ["SKILL.md", "scripts/build.sh", "token-cache.json"] }))).toEqual({ state: "error", code: "changed" });
    expect(upsert).not.toHaveBeenCalled();
    // A file the admin listed and unticked stays out, and a file that left the folder is no problem.
    expect(await svc.publish(input({ reviewedPaths: ["SKILL.md", "scripts/build.sh", "token-cache.json", "gone.txt"], includePaths: ["SKILL.md"] }))).toMatchObject({ state: "ok" });
    expect((upsert.mock.calls[0] as unknown as [string, string, string, { files: { path: string }[] }])[3].files.map((file) => file.path)).toEqual(["SKILL.md"]);
  });

  it("maps a body over the limit of Core to too_large", async () => {
    const { CatalogWriteTooLarge } = await import("../server/inventory-api");
    const big = setup({ api: { listTeams: async () => TEAMS, upsertTeamCatalog: async () => { throw new CatalogWriteTooLarge(); } } });
    expect(await big.svc.publish(input())).toEqual({ state: "error", code: "too_large" });
  });

  it("refuses a team that is not one of the user's teams, and a bad name, before any upload", async () => {
    const { svc, upsert } = setup();
    expect(await svc.publish(input({ teamId: "team-x" }))).toEqual({ state: "error", code: "team_unknown" });
    expect(await svc.publish(input({ name: "../evil" }))).toEqual({ state: "error", code: "name_invalid" });
    expect(upsert).not.toHaveBeenCalled();
  });

  it("maps a refusal by Core and a network failure to a short code", async () => {
    const forbidden = setup({ api: { listTeams: async () => TEAMS, upsertTeamCatalog: async () => { throw new CatalogWriteForbidden(); } } });
    expect(await forbidden.svc.publish(input())).toEqual({ state: "error", code: "forbidden" });
    const rejected = setup({ api: { listTeams: async () => TEAMS, upsertTeamCatalog: async () => { throw new CatalogWriteRejected(); } } });
    expect(await rejected.svc.publish(input())).toEqual({ state: "error", code: "rejected" });
    const down = setup({ api: { listTeams: async () => TEAMS, upsertTeamCatalog: async () => { throw new InventoryApiError("network"); } } });
    expect(await down.svc.publish(input())).toEqual({ state: "error", code: "network" });
  });

  it("reports an unchanged package", async () => {
    const { svc } = setup({ api: { listTeams: async () => TEAMS, upsertTeamCatalog: async () => ({ version: 2, fileCount: 2, unchanged: true }) } });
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
  const withPlugin = (extra: Partial<SkillPublishDeps> = {}) => setup({ claudePlugins: async () => [plugin()], ...extra });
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
    expect(await svc.preview({ kind: "skill", source: claudeSource })).toEqual({ state: "error", code: "not_a_plugin" });
    expect(await svc.publish(input({ kind: "skill" }))).toEqual({ state: "error", code: "not_a_plugin" });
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
});
