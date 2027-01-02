import { createHash } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, readdir, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isSafeInventoryRow } from "../client/local-skills-view";
import { HarnessId, SetupView } from "../shared/harness";
import { relativeSkillPathError } from "../shared/inventory";
import { resolvePaths } from "../server/harness-paths";
import { installDirMatchesPlugin } from "../server/local-tree";
import { replaceWithCopy } from "../server/replace-folder";
import { buildReplacePayload, omittedFromReplace, scanLocalSkills, scanLocatedSkills, type ScannedSkill } from "../server/skill-scanner";

const BODY = "SECRET_SKILL_BODY_9f3a";
const NESTED = "NESTED_SECRET_BODY_9f3a";
const OUTSIDE = "OUTSIDE_BODY_9f3a";
const EXTERNAL = "EXTERNAL_FILE_BODY_9f3a";
const MARKER = "alice-marker-9f3a";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

async function writeSkill(dir: string, body: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), body);
  await writeFile(join(dir, "agent-memory-skill.json"), "{\"sidecar\":true}");
  await mkdir(join(dir, "notes"), { recursive: true });
  await writeFile(join(dir, "notes", "secret.txt"), NESTED);
}

let tmp = "";

afterEach(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true });
  tmp = "";
});

describe("scanLocalSkills", () => {
  it("does not list the folder that a replace could not remove, and lists other folders whose name starts with a dot", async () => {
    tmp = await mkdtemp(join(tmpdir(), "skill-scan-"));
    const home = join(tmp, "home");
    const skills = join(home, ".claude", "skills");
    await writeSkill(join(skills, ".hidden-skill"), "hidden-body");
    await writeSkill(join(skills, ".notes.old"), "notes-body");
    const own = join(home, ".claude", "skills", "release-notes");
    await writeSkill(own, "old-body");
    await chmod(own, 0o500);
    await writeSkill(join(tmp, "next"), "new-body");
    await replaceWithCopy(join(tmp, "next"), own);
    const left = (await readdir(skills)).filter((name) => ![".hidden-skill", ".notes.old", "release-notes"].includes(name));
    expect(left).toHaveLength(1);
    await chmod(join(skills, left[0]!), 0o700);
    const found = await scanLocalSkills({ paths: resolvePaths({ PATH: "" }, home), env: { PATH: "" }, systemDirs: [] });
    expect(found.map((skill) => skill.name).sort()).toEqual([".hidden-skill", ".notes.old", "release-notes"]);
  });

  it("reports one skill per source and keeps the home path and file body out of the payload", async () => {
    tmp = await mkdtemp(join(tmpdir(), "skill-scan-"));
    const home = join(tmp, "Users", MARKER);
    const workspace = join(tmp, "proj-workspace");
    const third = join(tmp, "plugin-cache");
    const outside = join(tmp, "outside-secret");
    await writeSkill(join(home, ".claude", "skills", "user-skill"), BODY);
    await writeSkill(join(home, ".agents", "skills", "agents-skill"), `${BODY}-agents`);
    await writeSkill(join(home, ".codex", "skills", "codex-skill"), `${BODY}-codex`);
    await writeSkill(join(home, ".omp", "agent", "skills", "omp-skill"), `${BODY}-omp`);
    await writeSkill(join(home, ".gemini", "config", "skills", "agy-config-skill"), `${BODY}-config`);
    await writeSkill(join(home, ".gemini", "antigravity-cli", "skills", "agy-cli-skill"), `${BODY}-cli`);
    await writeSkill(join(home, ".gemini", "skills", "agy-gemini-skill"), `${BODY}-gemini`);
    await mkdir(join(home, ".claude", "skills", "no-skill"), { recursive: true });
    await writeFile(join(home, ".claude", "skills", "no-skill", "README.md"), "not a skill");
    await writeSkill(outside, OUTSIDE);
    await symlink(outside, join(home, ".claude", "skills", "escaped"));
    const dotdot = join(home, ".claude", "skills", "dotdot");
    await symlink(join("..", "..", "..", "..", "outside-secret"), dotdot);
    expect(await realpath(dotdot)).toBe(await realpath(outside));
    const linked = join(home, ".claude", "skills", "linked-file");
    await mkdir(linked, { recursive: true });
    await writeFile(join(tmp, "external.md"), EXTERNAL);
    await symlink(join(tmp, "external.md"), join(linked, "SKILL.md"));
    await writeSkill(join(workspace, ".claude", "skills", "project-skill"), `${BODY}-project`);
    await writeSkill(join(workspace, ".agents", "skills", "project-agents-skill"), `${BODY}-project-agents`);
    await writeSkill(join(third, "demo-plugin", "skills", "plugin-skill"), `${BODY}-plugin`);

    const paths = resolvePaths({ PATH: "" }, home);
    const items = await scanLocalSkills({
      paths,
      env: { PATH: "" },
      systemDirs: [],
      workspaces: ["", home, workspace],
      thirdPartyRoots: [{ dir: third, harness: "claude" }],
    });
    const byName = new Map(items.map((item) => [item.name, item]));
    expect(byName.has("no-skill")).toBe(false);
    expect(byName.has("escaped")).toBe(false);
    expect(byName.has("dotdot")).toBe(false);
    expect(byName.has("linked-file")).toBe(false);
    expect(byName.get("user-skill")).toMatchObject({
      harness: "claude",
      source: "user",
      root_kind: "claude_user",
      relative_path: "user-skill/SKILL.md",
      content_hash: sha(BODY),
    });
    expect(byName.get("project-skill")?.source).toBe("project");
    expect(byName.get("plugin-skill")).toMatchObject({
      source: "third_party_plugin",
      root_kind: "claude_third_party",
      relative_path: "demo-plugin/skills/plugin-skill/SKILL.md",
      content_hash: sha(`${BODY}-plugin`),
    });
    expect(new Set(items.map((item) => item.source))).toEqual(new Set(["user", "project", "third_party_plugin"]));
    expect(byName.get("agents-skill")?.root_kind).toBe("codex_agents_user");
    expect(byName.get("codex-skill")?.root_kind).toBe("codex_user");
    expect(byName.get("omp-skill")?.root_kind).toBe("omp_user");
    expect(byName.get("agy-config-skill")?.root_kind).toBe("agy_config_user");
    expect(byName.get("agy-cli-skill")?.root_kind).toBe("agy_cli_user");
    expect(byName.get("agy-gemini-skill")?.root_kind).toBe("agy_gemini_user");
    expect(byName.get("project-agents-skill")?.root_kind).toBe("codex_project");
    expect(items.some((item) => item.source === "project" && item.name === "user-skill")).toBe(false);

    await writeFile(join(home, ".claude", "skills", "user-skill", "agent-memory-skill.json"), "{\"sidecar\":false}");
    const afterSidecar = await scanLocalSkills({ paths, env: { PATH: "" }, systemDirs: [] });
    expect(afterSidecar.find((item) => item.name === "user-skill")?.content_hash).toBe(sha(BODY));
    await writeFile(join(home, ".claude", "skills", "user-skill", "SKILL.md"), `${BODY}-changed`);
    const changed = await scanLocalSkills({ paths, env: { PATH: "" }, systemDirs: [] });
    expect(changed.find((item) => item.name === "user-skill")?.content_hash).toBe(sha(`${BODY}-changed`));
    expect(changed.find((item) => item.name === "user-skill")?.content_hash).not.toBe(sha(BODY));

    const payload = buildReplacePayload({ userKey: "user-key", machineId: "machine-1", items });
    const json = JSON.stringify(payload);
    expect(json).not.toContain(home);
    expect(json).not.toContain(MARKER);
    expect(json).not.toContain(BODY);
    expect(json).not.toContain(NESTED);
    expect(json).not.toContain(OUTSIDE);
    expect(json).not.toContain(EXTERNAL);
    const unsafe: ScannedSkill = {
      harness: "claude",
      source: "user",
      name: "..",
      root_kind: "claude_user",
      relative_path: "../SKILL.md",
      content_hash: "ab".repeat(32),
    };
    const cleaned = buildReplacePayload({ userKey: "user-key", machineId: "machine-1", items: [unsafe] });
    expect(cleaned.items).toEqual([]);
  });

  it("emits both project skills when two workspaces share a skill folder name", async () => {
    tmp = await mkdtemp(join(tmpdir(), "skill-scan-"));
    const home = join(tmp, "Users", MARKER);
    const repoA = join(tmp, "a", "repo");
    const repoB = join(tmp, "b", "repo");
    const usersWorkspace = join(tmp, "users");
    const namedWorkspace = join(tmp, "projects", MARKER);
    const homeLink = join(tmp, "home-link");
    const bodyA = "shared-body-a-9f3a";
    const bodyB = "shared-body-b-9f3a";
    const bodyUsers = "shared-body-users-9f3a";
    const bodyNamed = "shared-body-named-9f3a";
    const bodyHome = "home-only-body-9f3a";
    await writeSkill(join(home, ".claude", "skills", "home-only-skill"), bodyHome);
    await writeSkill(join(home, ".claude", "skills", "user-skill"), BODY);
    await writeSkill(join(repoA, ".claude", "skills", "shared-skill"), bodyA);
    await writeSkill(join(repoB, ".claude", "skills", "shared-skill"), bodyB);
    await writeSkill(join(usersWorkspace, ".claude", "skills", "shared-skill"), bodyUsers);
    await writeSkill(join(namedWorkspace, ".claude", "skills", "named-skill"), bodyNamed);
    await symlink(home, homeLink);

    const prefixOf = async (workspace: string) => {
      const canonical = await realpath(resolve(workspace));
      return `ws-${sha(canonical).slice(0, 12)}`;
    };
    const prefixA = await prefixOf(repoA);
    const prefixB = await prefixOf(repoB);
    const prefixUsers = await prefixOf(usersWorkspace);
    const prefixNamed = await prefixOf(namedWorkspace);
    expect(new Set([prefixA, prefixB, prefixUsers, prefixNamed]).size).toBe(4);

    const paths = resolvePaths({ PATH: "" }, home);
    const items = await scanLocalSkills({
      paths,
      env: { PATH: "" },
      systemDirs: [],
      workspaces: [repoA, `${repoA}/`, repoB, usersWorkspace, namedWorkspace, home, `${home}/`, homeLink],
    });
    const shared = items.filter((item) => item.source === "project" && item.name === "shared-skill");
    expect(shared.map((item) => item.relative_path).sort()).toEqual(
      [`${prefixA}/shared-skill/SKILL.md`, `${prefixB}/shared-skill/SKILL.md`, `${prefixUsers}/shared-skill/SKILL.md`].sort(),
    );
    expect(new Set(shared.map((item) => item.content_hash))).toEqual(new Set([sha(bodyA), sha(bodyB), sha(bodyUsers)]));
    expect(items.find((item) => item.name === "named-skill")).toMatchObject({
      source: "project",
      root_kind: "claude_project",
      relative_path: `${prefixNamed}/named-skill/SKILL.md`,
      content_hash: sha(bodyNamed),
    });
    expect(items.find((item) => item.name === "user-skill")).toMatchObject({
      source: "user",
      relative_path: "user-skill/SKILL.md",
    });
    expect(items.some((item) => item.source === "project" && item.name === "home-only-skill")).toBe(false);

    for (const item of items.filter((entry) => entry.source === "project")) {
      expect(relativeSkillPathError(item.relative_path)).toBeNull();
      expect(item.relative_path.split("/")[0]).toMatch(/^ws-[0-9a-f]{12}$/);
      expect(isSafeInventoryRow({
        inventory_id: 1,
        machine_id: "machine-1",
        harness: item.harness,
        source: item.source,
        name: item.name,
        root_kind: item.root_kind,
        relative_path: item.relative_path,
        content_hash: item.content_hash,
        reported_at_ms: 1,
        present: 1,
      })).toBe(true);
    }

    const payload = buildReplacePayload({ userKey: "user-key", machineId: "machine-1", items });
    expect(payload.items.filter((item) => item.name === "shared-skill")).toHaveLength(3);
    const json = JSON.stringify(payload);
    expect(json).not.toContain(home);
    expect(json).not.toContain(MARKER);
    expect(json).not.toContain(repoA);
    expect(json).not.toContain(repoB);
    expect(json).not.toContain(usersWorkspace);
    expect(json).not.toContain(namedWorkspace);
    expect(json).not.toContain(bodyA);
    expect(json).not.toContain(bodyB);
    expect(json).not.toContain(bodyUsers);
    expect(json).not.toContain(bodyNamed);
    expect(json).not.toContain(bodyHome);
  });

  it("reports catalog symlinks and linked plugin skills without following foreign plugins", async () => {
    tmp = await mkdtemp(join(tmpdir(), "skill-scan-"));
    const home = join(tmp, "Users", MARKER);
    const outside = join(tmp, "outside-secret");
    const catalogSkill = join(home, ".agent-memory", "skills", "catalog-skill");
    const pack = join(home, ".agent-memory", "plugins", "pack");
    const quiet = join(home, ".agent-memory", "plugins", "quiet");
    await writeSkill(catalogSkill, `${BODY}-catalog`);
    await writeSkill(join(pack, "skills", "pack-skill"), `${BODY}-pack`);
    await mkdir(join(pack, ".antigravity-plugin"), { recursive: true });
    await writeFile(join(pack, ".antigravity-plugin", "plugin.json"), JSON.stringify({ name: "pack-installed" }));
    await writeSkill(join(quiet, "skills", "quiet-skill"), `${BODY}-quiet`);
    await mkdir(join(quiet, ".claude-plugin"), { recursive: true });
    await writeFile(join(quiet, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "quiet" }));
    await writeSkill(outside, OUTSIDE);
    await symlink(outside, join(home, ".agent-memory", "skills", "escaped"));
    const dotdot = join(home, ".agent-memory", "skills", "dotdot");
    await symlink(join("..", "..", "..", "..", "outside-secret"), dotdot);
    const linked = join(home, ".agent-memory", "skills", "linked-file");
    await mkdir(linked, { recursive: true });
    await writeFile(join(tmp, "external.md"), EXTERNAL);
    await symlink(join(tmp, "external.md"), join(linked, "SKILL.md"));
    await mkdir(join(home, ".claude", "skills"), { recursive: true });
    await symlink(await realpath(catalogSkill), join(home, ".claude", "skills", "catalog-skill"));
    await symlink(await realpath(pack), join(home, ".claude", "skills", "pack"));
    await symlink(await realpath(linked), join(home, ".claude", "skills", "linked-file"));
    await symlink(await realpath(dotdot), join(home, ".claude", "skills", "dotdot"));
    const installed = join(home, ".gemini", "config", "plugins", "pack-installed");
    await cp(pack, installed, { recursive: true });
    await writeSkill(join(home, ".gemini", "config", "plugins", "other-pack", "skills", "foreign-skill"), `${BODY}-foreign`);
    await writeSkill(join(home, ".cursor", "skills", "cursor-only"), `${BODY}-cursor`);

    const items = await scanLocalSkills({
      paths: resolvePaths({ PATH: "" }, home),
      env: { PATH: "" },
      systemDirs: [],
    });
    const catalog = items.find((item) => item.name === "catalog-skill");
    expect(catalog).toMatchObject({
      harness: "claude",
      source: "user",
      root_kind: "claude_user",
      relative_path: "catalog-skill/SKILL.md",
      content_hash: sha(`${BODY}-catalog`),
    });
    expect(items.find((item) => item.name === "pack-skill")).toMatchObject({
      harness: "claude",
      source: "third_party_plugin",
      root_kind: "claude_third_party",
      relative_path: "pack/skills/pack-skill/SKILL.md",
      content_hash: sha(`${BODY}-pack`),
    });
    expect(items.find((item) => item.harness === "agy" && item.name === "pack-skill")).toMatchObject({
      source: "third_party_plugin",
      root_kind: "agy_third_party",
      relative_path: "pack/skills/pack-skill/SKILL.md",
    });
    expect(items.some((item) => item.name === "quiet-skill" || item.name === "foreign-skill")).toBe(false);
    expect(items.find((item) => item.name === "cursor-only")).toMatchObject({
      harness: "cursor",
      source: "user",
      root_kind: "cursor_user",
      relative_path: "cursor-only/SKILL.md",
      content_hash: sha(`${BODY}-cursor`),
    });
    expect(items.some((item) => item.name === "escaped" || item.name === "dotdot" || item.name === "linked-file")).toBe(false);
    const payload = JSON.stringify(buildReplacePayload({ userKey: "user-key", machineId: "machine-1", items }));
    expect(payload).not.toContain(home);
    expect(payload).not.toContain(BODY);
    expect(payload).toContain("\"harness\":\"cursor\"");
  });

  it("reports child-skill symlinks from managed plugins as third_party_plugin instead of user skills", async () => {
    tmp = await mkdtemp(join(tmpdir(), "skill-scan-"));
    const home = join(tmp, "Users", MARKER);
    const pack = join(home, ".agent-memory", "plugins", "pack");
    const child = join(pack, "skills", "pack-skill");
    await writeSkill(child, `${BODY}-pack`);
    await writeFile(join(pack, "plugin.json"), JSON.stringify({ name: "pack" }));
    await mkdir(join(home, ".claude", "skills"), { recursive: true });
    await mkdir(join(home, ".codex", "skills"), { recursive: true });
    await symlink(await realpath(child), join(home, ".claude", "skills", "pack-skill"));
    await symlink(await realpath(child), join(home, ".codex", "skills", "pack-skill"));

    const items = await scanLocalSkills({
      paths: resolvePaths({ PATH: "" }, home),
      env: { PATH: "" },
      systemDirs: [],
    });
    expect(items).toEqual([
      {
        harness: "claude",
        source: "third_party_plugin",
        name: "pack-skill",
        root_kind: "claude_third_party",
        relative_path: "pack/skills/pack-skill/SKILL.md",
        content_hash: sha(`${BODY}-pack`),
      },
      {
        harness: "codex",
        source: "third_party_plugin",
        name: "pack-skill",
        root_kind: "codex_third_party",
        relative_path: "pack/skills/pack-skill/SKILL.md",
        content_hash: sha(`${BODY}-pack`),
      },
    ]);
  });

  it("reports the skills of a plugin installed in the Codex plugin cache, newest version only", async () => {
    tmp = await mkdtemp(join(tmpdir(), "skill-scan-"));
    const home = join(tmp, "Users", MARKER);
    const pack = join(home, ".agent-memory", "plugins", "pack");
    await writeSkill(join(pack, "skills", "pack-skill"), `${BODY}-pack`);
    await writeFile(join(pack, "plugin.json"), JSON.stringify({ name: "pack" }));
    const cache = join(home, ".codex", "plugins", "cache", "agent-memory-team", "pack");
    await writeSkill(join(cache, "1.0.0", "skills", "pack-skill"), `${BODY}-pack`);
    await writeSkill(join(cache, "1.1.0", "skills", "pack-skill"), `${BODY}-pack`);
    await utimes(join(cache, "1.0.0"), new Date(2020, 0, 1), new Date(2020, 0, 1));

    const located = await scanLocatedSkills({ paths: resolvePaths({ PATH: "" }, home), env: { PATH: "" }, systemDirs: [] });
    const codex = located.filter((item) => item.skill.harness === "codex");
    expect(codex.map((item) => item.skill)).toEqual([
      { harness: "codex", source: "third_party_plugin", name: "pack-skill", root_kind: "codex_third_party", relative_path: "pack/skills/pack-skill/SKILL.md", content_hash: sha(`${BODY}-pack`) },
    ]);
    // A read of the cached file maps to this skill, which is how a use is counted.
    expect(codex[0]!.fileReal).toBe(await realpath(join(cache, "1.1.0", "skills", "pack-skill", "SKILL.md")));
  });

  it("rejects an Antigravity install that has a different set of child skills", async () => {
    tmp = await mkdtemp(join(tmpdir(), "skill-scan-"));
    const plugin = join(tmp, "catalog");
    const installed = join(tmp, "installed");
    await writeSkill(join(plugin, "skills", "one"), "one-body");
    await mkdir(join(plugin, ".antigravity-plugin"), { recursive: true });
    await writeFile(join(plugin, ".antigravity-plugin", "plugin.json"), JSON.stringify({ name: "same" }));
    await cp(plugin, installed, { recursive: true });
    await writeSkill(join(installed, "skills", "extra"), "extra-body");
    const pluginReal = await realpath(plugin);
    expect(await installDirMatchesPlugin(installed, pluginReal)).toBe(false);
    await rm(join(installed, "skills", "extra"), { recursive: true });
    expect(await installDirMatchesPlugin(installed, pluginReal)).toBe(true);
  });

  it("reports cursor user, project, and copied plugin skills and leaves hook setup on four harnesses", async () => {
    tmp = await mkdtemp(join(tmpdir(), "skill-scan-"));
    const home = join(tmp, "Users", MARKER);
    const workspace = join(tmp, "proj-workspace");
    const bodyUser = `${BODY}-cursor-user`;
    const bodyProject = `${BODY}-cursor-project`;
    const bodyPlugin = `${BODY}-cursor-plugin`;
    await writeSkill(join(home, ".cursor", "skills", "cursor-user-skill"), bodyUser);
    await writeSkill(join(workspace, ".cursor", "skills", "cursor-project-skill"), bodyProject);
    const pack = join(home, ".agent-memory", "plugins", "pack");
    await writeSkill(join(pack, "skills", "pack-skill"), bodyPlugin);
    await mkdir(join(pack, ".cursor-plugin"), { recursive: true });
    await writeFile(join(pack, ".cursor-plugin", "plugin.json"), JSON.stringify({ name: "pack" }));
    await cp(pack, join(home, ".cursor", "plugins", "local", "pack"), { recursive: true });

    const paths = resolvePaths({ PATH: "" }, home);
    const canonical = await realpath(resolve(workspace));
    const prefix = `ws-${sha(canonical).slice(0, 12)}`;
    const items = await scanLocalSkills({
      paths,
      env: { PATH: "" },
      systemDirs: [],
      workspaces: [workspace],
    });
    expect(items.find((item) => item.name === "cursor-user-skill")).toMatchObject({
      harness: "cursor",
      source: "user",
      root_kind: "cursor_user",
      relative_path: "cursor-user-skill/SKILL.md",
      content_hash: sha(bodyUser),
    });
    expect(items.find((item) => item.name === "cursor-project-skill")).toMatchObject({
      harness: "cursor",
      source: "project",
      root_kind: "cursor_project",
      relative_path: `${prefix}/cursor-project-skill/SKILL.md`,
      content_hash: sha(bodyProject),
    });
    expect(items.find((item) => item.harness === "cursor" && item.name === "pack-skill")).toMatchObject({
      source: "third_party_plugin",
      root_kind: "cursor_third_party",
      relative_path: "pack/skills/pack-skill/SKILL.md",
      content_hash: sha(bodyPlugin),
    });
    const payload = JSON.stringify(buildReplacePayload({ userKey: "user-key", machineId: "machine-1", items }));
    expect(payload).not.toContain(home);
    expect(payload).not.toContain(BODY);
    expect(HarnessId.options).toEqual(["claude", "codex", "omp", "agy"]);
    expect(
      SetupView.safeParse({
        configuredAt: "2026-01-01T00:00:00.000Z",
        harnesses: [{ id: "cursor", state: "configured" }],
      }).success,
    ).toBe(false);
  });
});

describe("scanLocalSkills and the folders that a replace leaves next to a plugin", () => {
  it("reports no skill of them, also when a tool holds a copy", async () => {
    tmp = await mkdtemp(join(tmpdir(), "skill-scan-"));
    const home = join(tmp, "Users", MARKER);
    for (const name of ["pack", ".tmp-0123456789ab.old", ".tmp-0123456789ab.new"]) {
      const plugin = join(home, ".agent-memory", "plugins", name);
      await writeSkill(join(plugin, "skills", "pack-skill"), `body of ${name}`);
      await mkdir(join(plugin, ".cursor-plugin"), { recursive: true });
      await writeFile(join(plugin, ".cursor-plugin", "plugin.json"), JSON.stringify({ name }));
      await cp(plugin, join(home, ".cursor", "plugins", "local", name), { recursive: true });
    }
    const located = await scanLocatedSkills({ paths: resolvePaths({ PATH: "" }, home), env: { PATH: "" }, systemDirs: [] });
    expect(located.filter((item) => item.skill.harness === "cursor").map((item) => item.skill.relative_path)).toEqual(["pack/skills/pack-skill/SKILL.md"]);
  });
});

describe("scanLocalSkills for plugins Claude Code installed", () => {
  const PLUGIN_BODY = "PLUGIN_SKILL_BODY_9f3a";

  async function claudePluginFixture() {
    tmp = await mkdtemp(join(tmpdir(), "skill-scan-plugin-"));
    const home = join(tmp, "home");
    const plugins = join(home, ".claude", "plugins");
    const install = join(plugins, "cache", "market", "pengi", "5.3.3");
    await mkdir(join(install, "skills", "pengi"), { recursive: true });
    await writeFile(join(install, "skills", "pengi", "SKILL.md"), PLUGIN_BODY);
    await mkdir(join(install, "skills", "bad%name"), { recursive: true });
    await writeFile(join(install, "skills", "bad%name", "SKILL.md"), "x");
    const outside = join(tmp, "outside-skill");
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "SKILL.md"), OUTSIDE);
    await symlink(outside, join(install, "skills", "linked"));
    await writeFile(
      join(plugins, "installed_plugins.json"),
      JSON.stringify({ version: 2, plugins: { "pengi@market": [{ scope: "user", installPath: install, version: "5.3.3" }] } }),
    );
    return { home, install, paths: resolvePaths({ PATH: "" }, home) };
  }

  it("reports each plugin skill as a claude_plugin row without a path or a body", async () => {
    const { home, paths } = await claudePluginFixture();
    const items = await scanLocalSkills({ paths, env: { PATH: "" }, systemDirs: [] });
    expect(items).toEqual([
      {
        harness: "claude",
        source: "third_party_plugin",
        name: "pengi",
        root_kind: "claude_plugin",
        relative_path: "pengi/skills/pengi/SKILL.md",
        content_hash: sha(PLUGIN_BODY),
      },
    ]);
    const payload = JSON.stringify(buildReplacePayload({ userKey: "user-key", machineId: "machine-1", items }));
    expect(payload).not.toContain(home);
    expect(payload).not.toContain(PLUGIN_BODY);
    expect(payload).not.toContain(OUTSIDE);
  });

  it("keeps a plugin skill apart from a user skill that has the same name", async () => {
    const { home, paths } = await claudePluginFixture();
    await writeSkill(join(home, ".claude", "skills", "pengi"), BODY);
    const items = await scanLocalSkills({ paths, env: { PATH: "" }, systemDirs: [] });
    expect(items.map((item) => `${item.root_kind}:${item.relative_path}`)).toEqual([
      "claude_user:pengi/SKILL.md",
      "claude_plugin:pengi/skills/pengi/SKILL.md",
    ]);
  });

  it("scans no plugin that the installed list does not name", async () => {
    const { home, paths } = await claudePluginFixture();
    const stray = join(home, ".claude", "plugins", "cache", "market", "stray", "1.0.0", "skills", "s");
    await mkdir(stray, { recursive: true });
    await writeFile(join(stray, "SKILL.md"), "stray");
    const items = await scanLocalSkills({ paths, env: { PATH: "" }, systemDirs: [] });
    expect(items.some((item) => item.name === "s")).toBe(false);
  });
});

describe("plugin skill order", () => {
  it("emits the skills of a plugin sorted by folder name, so the item cut is the same every scan", async () => {
    const { install, paths } = await (async () => {
      tmp = await mkdtemp(join(tmpdir(), "skill-scan-order-"));
      const home = join(tmp, "home");
      const install = join(home, ".claude", "plugins", "cache", "market", "pengi", "1.0.0");
      for (const name of ["zeta", "alpha", "Mid", "beta"]) {
        await mkdir(join(install, "skills", name), { recursive: true });
        await writeFile(join(install, "skills", name, "SKILL.md"), name);
      }
      await writeFile(
        join(home, ".claude", "plugins", "installed_plugins.json"),
        JSON.stringify({ version: 2, plugins: { "pengi@market": [{ scope: "user", installPath: install }] } }),
      );
      return { install, paths: resolvePaths({ PATH: "" }, home) };
    })();
    expect(install).toContain("pengi");
    const items = await scanLocalSkills({ paths, env: { PATH: "" }, systemDirs: [] });
    expect(items.map((item) => item.name)).toEqual(["Mid", "alpha", "beta", "zeta"]);
  });
});

describe("omittedFromReplace", () => {
  const item = (i: number, path = `s${i}/SKILL.md`): ScannedSkill => ({
    harness: "claude",
    source: "user",
    name: `s${i}`,
    root_kind: "claude_user",
    relative_path: path,
    content_hash: "a".repeat(64),
  });

  it("counts only valid items over Core's limit", () => {
    expect(omittedFromReplace(Array.from({ length: 2000 }, (_, i) => item(i)))).toBe(0);
    expect(omittedFromReplace(Array.from({ length: 2004 }, (_, i) => item(i)))).toBe(4);
    const withInvalid = [...Array.from({ length: 2001 }, (_, i) => item(i)), item(9999, "/Users/x/SKILL.md")];
    expect(omittedFromReplace(withInvalid)).toBe(1);
  });
});

describe("buildReplacePayload limit", () => {
  it("cuts the list at Core's limit and keeps the items scanned first", () => {
    const items: ScannedSkill[] = Array.from({ length: 2005 }, (_, i) => ({
      harness: "claude",
      source: i < 3 ? "user" : "third_party_plugin",
      name: `s${i}`,
      root_kind: i < 3 ? "claude_user" : "claude_plugin",
      relative_path: i < 3 ? `s${i}/SKILL.md` : `p/skills/s${i}/SKILL.md`,
      content_hash: "a".repeat(64),
    }));
    const payload = buildReplacePayload({ userKey: "k", machineId: "m", items });
    expect(payload.items).toHaveLength(2000);
    expect(payload.items.slice(0, 3).map((item) => item.source)).toEqual(["user", "user", "user"]);
    expect(payload.items.at(-1)?.name).toBe("s1999");
  });
});

describe("scanLocalSkills while a member edits a team plugin", () => {
  type Tool = "cursor" | "agy";
  const ROOTS = { cursor: [".cursor", "plugins", "local"], agy: [".gemini", "config", "plugins"] } as const;

  /** The folder of the member and the held team version, both as the team has it, and the copy of the tool. */
  async function edited(tool: Tool, options: { held?: boolean; inTool?: string } = {}) {
    tmp = await mkdtemp(join(tmpdir(), "skill-scan-held-"));
    const home = join(tmp, "home");
    const folder = join(home, ".agent-memory", "plugins", "pack");
    const held = join(home, ".agent-memory", "team-versions", "plugins", "pack");
    await writeSkill(join(folder, "skills", "first"), "team-first");
    await writeSkill(join(folder, "skills", "second"), "team-second");
    await writeFile(join(folder, "plugin.json"), JSON.stringify({ name: "pack-team" }));
    await cp(folder, held, { recursive: true });
    const copy = join(home, ...ROOTS[tool], tool === "agy" ? "pack-team" : "pack");
    await cp(held, copy, { recursive: true });
    if (options.held === false) await rm(held, { recursive: true });
    if (options.inTool !== undefined) await writeFile(join(copy, "skills", "first", "SKILL.md"), options.inTool);
    const reported = async () =>
      (await scanLocalSkills({ paths: resolvePaths({ PATH: "" }, home), env: { PATH: "" }, systemDirs: [] }))
        .filter((item) => item.harness === tool)
        .map((item) => [item.name, item.content_hash]);
    return { folder, reported };
  }
  const named = (rows: (string | undefined)[][]) => rows.map((row) => row[0]).sort();

  describe.each(["cursor", "agy"] as const)("%s", (tool) => {
    it("reports a skill whose text the member changed, with the hash of the folder of the member", async () => {
      const { folder, reported } = await edited(tool);
      await writeFile(join(folder, "skills", "first", "SKILL.md"), "mine");
      // The manifest name of the member does not say where the tool holds the team version.
      await writeFile(join(folder, "plugin.json"), JSON.stringify({ name: "pack-mine" }));

      expect((await reported()).sort()).toEqual([
        ["first", sha("mine")],
        ["second", sha("team-second")],
      ]);
    });

    it("does not report a skill that only the folder of the member has", async () => {
      const { folder, reported } = await edited(tool);
      await writeSkill(join(folder, "skills", "added"), "new");

      expect(named(await reported())).toEqual(["first", "second"]);
    });

    it("reports the skills that stay when the member removed one", async () => {
      const { folder, reported } = await edited(tool);
      await rm(join(folder, "skills", "second"), { recursive: true });

      expect(named(await reported())).toEqual(["first"]);
    });

    it("does not report a different plugin at the same place in the tool", async () => {
      const { folder, reported } = await edited(tool, { inTool: "another plugin" });
      await writeFile(join(folder, "skills", "first", "SKILL.md"), "mine");

      expect(await reported()).toEqual([]);
    });

    it("compares only with the folder of the member when no team version is held", async () => {
      const { folder, reported } = await edited(tool, { held: false });
      expect(named(await reported())).toEqual(["first", "second"]);

      await writeFile(join(folder, "skills", "first", "SKILL.md"), "mine");

      expect(await reported()).toEqual([]);
    });
  });
});

describe("scanLocalSkills for the skill links of a team plugin that the member edits", () => {
  it.each([
    ["codex", "child links", [".codex", "skills"]],
    ["claude", "child links", [".claude", "skills"]],
    ["claude", "a link to the whole plugin", [".claude", "skills"]],
  ] as const)("reports for %s, through %s into the held folder, the skills that the team version has", async (harness, kind, root) => {
    tmp = await mkdtemp(join(tmpdir(), "skill-scan-links-"));
    const home = join(tmp, "home");
    const folder = join(home, ".agent-memory", "plugins", "pack");
    const held = join(home, ".agent-memory", "team-versions", "plugins", "pack");
    await writeSkill(join(folder, "skills", "first"), "team-first");
    await cp(folder, held, { recursive: true });
    const links = join(home, ...root);
    await mkdir(links, { recursive: true });
    if (kind === "child links") {
      // The link of the second name leads nowhere: the held folder does not have that skill.
      for (const name of ["first", "added"]) await symlink(join(held, "skills", name), join(links, name));
    } else {
      await symlink(held, join(links, "pack"));
    }
    await writeFile(join(folder, "skills", "first", "SKILL.md"), "mine");
    await writeSkill(join(folder, "skills", "added"), "new");

    const found = await scanLocalSkills({ paths: resolvePaths({ PATH: "" }, home), env: { PATH: "" }, systemDirs: [] });

    expect(found.filter((item) => item.source === "third_party_plugin").map((item) => [item.harness, item.name, item.content_hash])).toEqual([[harness, "first", sha("mine")]]);
  });
});
