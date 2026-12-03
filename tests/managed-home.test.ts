import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createManagedHome, type AgyRunner } from "../server/managed-home";
import { resolvePaths, type ManagedTargetId, type Paths } from "../server/harness-paths";
import { createStore } from "../server/store";

const targets: ManagedTargetId[] = ["claude", "codex", "agy", "cursor"];

let tmp = "";

afterEach(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true });
  tmp = "";
});

async function fixture() {
  tmp = await mkdtemp(join(tmpdir(), "managed-home-"));
  const home = join(tmp, "home");
  const codexHome = join(home, "codex-home");
  const storeDir = join(tmp, "store");
  await mkdir(storeDir, { recursive: true });
  const paths = resolvePaths({ SHELL: "/bin/zsh", CODEX_HOME: codexHome }, home);
  const store = createStore(storeDir);
  const calls: string[][] = [];
  const runAgy: AgyRunner = async (run) => {
    calls.push([...run.argv]);
    if (run.argv[1] === "install") {
      const name = await installedName(run.argv[2]);
      await mkdir(join(home, ".gemini", "config", "plugins", name), { recursive: true });
    }
  };
  const homeApi = createManagedHome({
    store,
    paths,
    env: { PATH: join(tmp, "no-such-bin") },
    systemDirs: [],
    detect: async () => targets,
    runAgy,
  });
  return { home, codexHome, storeDir, store, paths, calls, reconcile: () => homeApi.reconcile() };
}

async function installedName(dir: string): Promise<string> {
  for (const rel of [".antigravity-plugin/plugin.json", ".gemini-plugin/plugin.json", "plugin.json", ".claude-plugin/plugin.json"]) {
    try {
      const parsed = JSON.parse(await readFile(join(dir, rel), "utf8")) as { name?: string };
      if (typeof parsed.name === "string" && parsed.name.length > 0) return parsed.name;
    } catch {
      // Try the next manifest the catalog accepts.
    }
  }
  return basename(dir);
}

async function writeSkill(dir: string, body: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), body);
}

async function writeJson(dir: string, rel: string, value: unknown): Promise<void> {
  await mkdir(join(dir, rel, ".."), { recursive: true });
  await writeFile(join(dir, rel), JSON.stringify(value));
}

describe("createManagedHome", () => {
  it("links a skill into all four tools and leaves an existing destination alone", async () => {
    const { home, codexHome, storeDir, reconcile } = await fixture();
    const skill = join(home, ".agent-memory", "skills", "alpha");
    await writeSkill(skill, "alpha-body");
    const userSkill = join(home, ".claude", "skills", "kept");
    await mkdir(join(home, ".agent-memory", "skills", "kept"), { recursive: true });
    await writeFile(join(home, ".agent-memory", "skills", "kept", "SKILL.md"), "catalog-kept");
    await mkdir(join(home, ".claude", "skills"), { recursive: true });
    await writeFile(userSkill, "user-owned");
    const outside = join(tmp, "outside");
    await mkdir(outside);
    await symlink(outside, join(home, ".agent-memory", "skills", "escaped"));

    const first = await reconcile();
    const source = await realpath(skill);
    for (const target of [
      join(home, ".claude", "skills", "alpha"),
      join(codexHome, "skills", "alpha"),
      join(home, ".gemini", "config", "skills", "alpha"),
      join(home, ".cursor", "skills", "alpha"),
    ]) {
      expect(await readlink(target)).toBe(source);
    }
    expect(await readFile(userSkill, "utf8")).toBe("user-owned");
    expect(first.conflicts.some((item) => item.name === "kept" && item.targetId === "claude")).toBe(true);
    expect(await lstat(join(home, ".claude", "skills", "escaped")).catch(() => null)).toBeNull();

    const second = await reconcile();
    expect(second.conflicts.some((item) => item.name === "alpha")).toBe(false);
    expect(await readlink(join(home, ".cursor", "skills", "alpha"))).toBe(source);
    expect((await stat(join(storeDir, "managed.json"))).mode & 0o777).toBe(0o600);

    await rm(skill, { recursive: true });
    await reconcile();
    expect(await lstat(join(home, ".claude", "skills", "alpha")).catch(() => null)).toBeNull();
    expect(await lstat(join(codexHome, "skills", "alpha")).catch(() => null)).toBeNull();
    expect(await lstat(join(home, ".cursor", "skills", "alpha")).catch(() => null)).toBeNull();
    expect(await readFile(userSkill, "utf8")).toBe("user-owned");
  });

  it("does not remove a user symlink when the catalog entry disappears", async () => {
    const { home, reconcile } = await fixture();
    const skill = join(home, ".agent-memory", "skills", "alpha");
    await writeSkill(skill, "alpha-body");
    await reconcile();
    const target = join(home, ".claude", "skills", "alpha");
    const elsewhere = join(tmp, "user-target");
    await mkdir(elsewhere);
    await rm(target);
    await symlink(elsewhere, target);
    await rm(skill, { recursive: true });
    await reconcile();
    expect(await readlink(target)).toBe(elsewhere);
  });

  it("publishes plugins to claude, codex, agy, and cursor without repeating unchanged work", async () => {
    const { home, codexHome, calls, reconcile } = await fixture();
    const plugin = join(home, ".agent-memory", "plugins", "demo");
    await writeSkill(join(plugin, "skills", "child"), "child-v1");
    await writeJson(plugin, ".claude-plugin/plugin.json", { name: "demo", hooks: { ok: true } });
    await writeJson(plugin, ".antigravity-plugin/plugin.json", { name: "demo-installed" });
    const partial = join(home, ".agent-memory", "plugins", "partial");
    await writeSkill(join(partial, "skills", "part-skill"), "part-body");
    await writeJson(partial, ".gemini-plugin/plugin.json", { name: "partial" });
    await mkdir(join(partial, "hooks"));
    const same = join(home, ".agent-memory", "skills", "demo");
    await writeSkill(same, "skill-wins");

    const report = await reconcile();
    const pluginReal = await realpath(plugin);
    const childReal = await realpath(join(plugin, "skills", "child"));
    const skillReal = await realpath(same);
    expect(await readlink(join(home, ".claude", "skills", "demo"))).toBe(skillReal);
    expect(report.conflicts.some((item) => item.name === "demo" && item.targetId === "claude" && item.kind === "plugin")).toBe(true);
    expect(await readlink(join(codexHome, "skills", "child"))).toBe(childReal);
    expect(report.limitations).toContainEqual({
      code: "codex_plugin_requires_marketplace",
      targetId: "codex",
      name: "demo",
    });
    expect(calls).toEqual([["plugin", "install", pluginReal], ["plugin", "install", await realpath(partial)]]);
    expect(await readFile(join(home, ".cursor", "plugins", "local", "demo", "skills", "child", "SKILL.md"), "utf8")).toBe("child-v1");
    const copiedAt = (await stat(join(home, ".cursor", "plugins", "local", "demo", "skills", "child", "SKILL.md"))).mtimeMs;
    expect(await readlink(join(home, ".claude", "skills", "part-skill"))).toBe(await realpath(join(partial, "skills", "part-skill")));
    expect(report.limitations).toContainEqual({
      code: "claude_plugin_skills_only",
      targetId: "claude",
      name: "partial",
    });
    expect(report.limitations).toContainEqual({
      code: "codex_plugin_requires_marketplace",
      targetId: "codex",
      name: "partial",
    });

    await reconcile();
    expect(calls).toHaveLength(2);
    expect((await stat(join(home, ".cursor", "plugins", "local", "demo", "skills", "child", "SKILL.md"))).mtimeMs).toBe(copiedAt);

    await writeFile(join(plugin, "skills", "child", "SKILL.md"), "child-v2");
    await reconcile();
    expect(calls.filter((argv) => argv[1] === "install" && argv[2] === pluginReal)).toHaveLength(2);
    expect(await readFile(join(home, ".cursor", "plugins", "local", "demo", "skills", "child", "SKILL.md"), "utf8")).toBe("child-v2");

    await rm(plugin, { recursive: true });
    await rm(partial, { recursive: true });
    await reconcile();
    expect(calls).toContainEqual(["plugin", "uninstall", "demo-installed"]);
    expect(calls).toContainEqual(["plugin", "uninstall", "partial"]);
    expect(await lstat(join(home, ".cursor", "plugins", "local", "demo")).catch(() => null)).toBeNull();
    expect(await lstat(join(codexHome, "skills", "child")).catch(() => null)).toBeNull();
    expect(await lstat(join(home, ".claude", "skills", "part-skill")).catch(() => null)).toBeNull();
  });

  it("keeps a cursor directory and a rejected plugin tree that the catalog does not own", async () => {
    const { home, calls, reconcile } = await fixture();
    const owned = join(home, ".cursor", "plugins", "local", "user-plugin");
    await mkdir(owned, { recursive: true });
    await writeFile(join(owned, "keep.txt"), "mine");
    const plugin = join(home, ".agent-memory", "plugins", "user-plugin");
    await writeJson(plugin, "plugin.json", { name: "user-plugin" });
    await writeFile(join(plugin, "marker.txt"), "catalog");
    const leaky = join(home, ".agent-memory", "plugins", "leaky");
    await writeJson(leaky, "plugin.json", { name: "leaky" });
    await symlink(join(tmp, "outside"), join(leaky, "leak"));
    await mkdir(join(tmp, "outside"));

    const report = await reconcile();
    expect(await readFile(join(owned, "keep.txt"), "utf8")).toBe("mine");
    expect(await readFile(join(owned, "marker.txt"), "utf8").catch(() => "")).toBe("");
    expect(report.conflicts.some((item) => item.target === owned)).toBe(true);
    expect(calls.map((argv) => argv.join(" ")).join("\n")).not.toContain("leaky");
    expect(await lstat(join(home, ".cursor", "plugins", "local", "leaky")).catch(() => null)).toBeNull();

    await rm(plugin, { recursive: true });
    await reconcile();
    expect(await readFile(join(owned, "keep.txt"), "utf8")).toBe("mine");
  });

  it("reports only the tools an item really reached, by catalog item name", async () => {
    const { home, codexHome, storeDir, paths } = await fixture();
    await writeSkill(join(home, ".agent-memory", "skills", "alpha"), "alpha-body");
    const hooky = join(home, ".agent-memory", "plugins", "hooky");
    await writeJson(hooky, ".codex-plugin/plugin.json", { name: "hooky" });
    await mkdir(join(hooky, "hooks"), { recursive: true });
    const packed = join(home, ".agent-memory", "plugins", "packed");
    await writeSkill(join(packed, "skills", "inner"), "inner-body");
    await writeJson(packed, ".gemini-plugin/plugin.json", { name: "packed" });
    await mkdir(join(codexHome, "skills", "inner"), { recursive: true });
    const report = await createManagedHome({
      store: createStore(storeDir),
      paths,
      env: { PATH: join(tmp, "no-such-bin") },
      systemDirs: [],
      detect: async () => ["claude", "codex"],
    }).reconcile();
    expect(report.delivered).toEqual(
      expect.arrayContaining([
        { kind: "skill", name: "alpha", targetId: "claude" },
        { kind: "skill", name: "alpha", targetId: "codex" },
        { kind: "plugin", name: "packed", targetId: "claude" },
      ]),
    );
    // A plugin without skills links nothing into Codex, and a skill folder the user owns blocks the plugin skill.
    expect(report.delivered.some((row) => row.name === "hooky" && row.targetId === "codex")).toBe(false);
    expect(report.delivered.some((row) => row.name === "packed" && row.targetId === "codex")).toBe(false);
    expect(report.conflicts).toContainEqual(expect.objectContaining({ name: "inner", item: "packed", targetId: "codex" }));
  });

  it("records agy_cli_missing and does not spawn when the agy binary is absent", async () => {
    const { home, storeDir, paths } = await fixture();
    await writeJson(join(home, ".agent-memory", "plugins", "demo"), "plugin.json", { name: "demo" });
    const report = await createManagedHome({
      store: createStore(storeDir),
      paths,
      env: { PATH: join(tmp, "no-such-bin") },
      systemDirs: [],
      detect: async () => ["agy"],
      findAgy: async () => null,
    }).reconcile();
    expect(report.limitations).toContainEqual({ code: "agy_cli_missing", targetId: "agy", name: "demo" });
    expect(report.delivered).toEqual([]);
  });

  it("still counts an earlier Antigravity install when the agy binary is gone", async () => {
    const { home, storeDir, paths } = await fixture();
    await writeJson(join(home, ".agent-memory", "plugins", "demo"), "plugin.json", { name: "demo" });
    const store = createStore(storeDir);
    const withAgy = createManagedHome({ store, paths, env: { PATH: join(tmp, "no-such-bin") }, systemDirs: [], detect: async () => ["agy"], runAgy: async () => {} });
    expect((await withAgy.reconcile()).delivered).toContainEqual({ kind: "plugin", name: "demo", targetId: "agy" });
    const report = await createManagedHome({
      store,
      paths,
      env: { PATH: join(tmp, "no-such-bin") },
      systemDirs: [],
      detect: async () => ["agy"],
      findAgy: async () => null,
    }).reconcile();
    expect(report.limitations).toContainEqual({ code: "agy_cli_missing", targetId: "agy", name: "demo" });
    expect(report.delivered).toContainEqual({ kind: "plugin", name: "demo", targetId: "agy" });
  });

  it("spawns agy directly with a minimal environment", async () => {
    tmp = await mkdtemp(join(tmpdir(), "managed-home-"));
    const home = join(tmp, "home");
    const storeDir = join(tmp, "store");
    const bin = join(tmp, "bin");
    await mkdir(storeDir, { recursive: true });
    await mkdir(bin, { recursive: true });
    await writeFile(
      join(bin, "agy"),
      `#!/bin/sh
printf '%s\\n' "$@" > "$TMPDIR/agy-args"
/usr/bin/env > "$TMPDIR/agy-env"
if [ "$2" = "install" ]; then
  mkdir -p "$HOME/.gemini/config/plugins/plain"
fi
exit 0
`,
      { mode: 0o755 },
    );
    await chmod(join(bin, "agy"), 0o755);
    await writeJson(join(home, ".agent-memory", "plugins", "plain"), "plugin.json", { name: "plain" });
    const paths: Paths = resolvePaths({ SHELL: "/bin/zsh" }, home);
    await createManagedHome({
      store: createStore(storeDir),
      paths,
      env: {
        PATH: bin,
        LANG: "en_US.UTF-8",
        TMPDIR: tmp,
        USER: "tester",
        CANARY_SECRET_9f3a: "nope",
      },
      detect: async () => ["agy"],
      systemDirs: [],
      agyTimeoutMs: 5000,
    }).reconcile();
    const pluginReal = await realpath(join(home, ".agent-memory", "plugins", "plain"));
    expect(await readFile(join(tmp, "agy-args"), "utf8")).toBe(`plugin\ninstall\n${pluginReal}\n`);
    const envText = await readFile(join(tmp, "agy-env"), "utf8");
    expect(envText).toContain(`HOME=${home}`);
    expect(envText).toContain("LANG=en_US.UTF-8");
    expect(envText).toContain(`TMPDIR=${tmp}`);
    expect(envText).toContain("USER=tester");
    expect(envText).not.toContain("CANARY_SECRET_9f3a");
    expect(envText).not.toContain("nope");
  });

  it("does not install over an Antigravity directory it does not own", async () => {
    const { home, calls, store, reconcile } = await fixture();
    const userDir = join(home, ".gemini", "config", "plugins", "user-owned");
    await mkdir(userDir, { recursive: true });
    await writeFile(join(userDir, "keep.txt"), "mine");
    const plugin = join(home, ".agent-memory", "plugins", "fresh");
    await writeJson(plugin, ".antigravity-plugin/plugin.json", { name: "user-owned" });
    const taken = join(home, ".agent-memory", "plugins", "taken");
    await writeJson(taken, ".antigravity-plugin/plugin.json", { name: "old-name" });
    await reconcile();
    expect(calls.some((argv) => argv[2]?.endsWith(`${join("plugins", "fresh")}`))).toBe(false);
    expect(await readFile(join(userDir, "keep.txt"), "utf8")).toBe("mine");
    await writeJson(taken, ".antigravity-plugin/plugin.json", { name: "user-owned" });
    calls.length = 0;
    await reconcile();
    expect(calls).toContainEqual(["plugin", "uninstall", "old-name"]);
    expect(calls.some((argv) => argv[1] === "install")).toBe(false);
    expect(await readFile(join(userDir, "keep.txt"), "utf8")).toBe("mine");
    expect((await store.readManaged())?.agyPlugins.some((item) => item.installedName === "user-owned")).toBe(false);
  });

  it("lets the first catalog plugin own a shared install name", async () => {
    const { home, calls, reconcile } = await fixture();
    const alpha = join(home, ".agent-memory", "plugins", "alpha");
    const beta = join(home, ".agent-memory", "plugins", "beta");
    await writeJson(alpha, "plugin.json", { name: "shared" });
    await writeJson(beta, "plugin.json", { name: "shared" });
    const first = await reconcile();
    const alphaReal = await realpath(alpha);
    expect(calls.filter((argv) => argv[1] === "install")).toEqual([["plugin", "install", alphaReal]]);
    expect(first.conflicts.some((item) => item.name === "beta" && item.targetId === "agy")).toBe(true);
    await rm(beta, { recursive: true });
    calls.length = 0;
    await reconcile();
    expect(calls.filter((argv) => argv[1] === "uninstall")).toEqual([]);
    await rm(alpha, { recursive: true });
    await reconcile();
    expect(calls).toContainEqual(["plugin", "uninstall", "shared"]);
  });

  it("records a failed agy command without aborting reconcile", async () => {
    tmp = await mkdtemp(join(tmpdir(), "managed-home-"));
    const home = join(tmp, "home");
    const storeDir = join(tmp, "store");
    const bin = join(tmp, "bin");
    await mkdir(storeDir, { recursive: true });
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "agy"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await writeJson(join(home, ".agent-memory", "plugins", "demo"), "plugin.json", { name: "demo" });
    const paths = resolvePaths({ SHELL: "/bin/zsh" }, home);
    const failed = await createManagedHome({
      store: createStore(storeDir),
      paths,
      env: { PATH: bin, TMPDIR: tmp },
      detect: async () => ["agy"],
      systemDirs: [],
      agyTimeoutMs: 5000,
    }).reconcile();
    expect(failed.limitations).toContainEqual({ code: "agy_plugin_command_failed", targetId: "agy", name: "demo" });
    expect((await createStore(storeDir).readManaged())?.agyPlugins).toEqual([]);

    await writeFile(
      join(bin, "agy"),
      "#!/bin/sh\necho $$ > \"$TMPDIR/agy.pid\"\nsleep 30\n",
      { mode: 0o755 },
    );
    const timed = await createManagedHome({
      store: createStore(storeDir),
      paths,
      env: { PATH: bin, TMPDIR: tmp },
      detect: async () => ["agy"],
      systemDirs: [],
      agyTimeoutMs: 300,
    }).reconcile();
    const timedPid = Number(await readFile(join(tmp, "agy.pid"), "utf8"));
    expect(Number.isInteger(timedPid)).toBe(true);
    expect(() => process.kill(timedPid, 0)).toThrow();
    expect(timed.limitations).toContainEqual({ code: "agy_plugin_command_failed", targetId: "agy", name: "demo" });

    await rm(join(tmp, "agy.pid"), { force: true });
    const controller = new AbortController();
    const pending = createManagedHome({
      store: createStore(storeDir),
      paths,
      env: { PATH: bin, TMPDIR: tmp },
      detect: async () => ["agy"],
      systemDirs: [],
      signal: controller.signal,
      agyTimeoutMs: 5000,
    }).reconcile();
    const started = Date.now();
    let abortPid = 0;
    while (Date.now() - started < 2000) {
      try {
        abortPid = Number(await readFile(join(tmp, "agy.pid"), "utf8"));
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    controller.abort();
    const aborted = await pending;
    expect(abortPid).toBeGreaterThan(0);
    expect(() => process.kill(abortPid, 0)).toThrow();
    expect(aborted.limitations).toContainEqual({ code: "agy_plugin_command_failed", targetId: "agy", name: "demo" });
  });

  it("keeps catalog entries that cannot be read", async () => {
    const { home, calls, store, reconcile } = await fixture();
    const skill = join(home, ".agent-memory", "skills", "alpha");
    const plugin = join(home, ".agent-memory", "plugins", "demo");
    await writeSkill(skill, "alpha-body");
    await writeJson(plugin, "plugin.json", { name: "demo" });
    await reconcile();
    const linked = await readlink(join(home, ".claude", "skills", "alpha"));
    await chmod(skill, 0o000);
    await chmod(plugin, 0o000);
    let blocked = false;
    try {
      await readdir(skill);
    } catch {
      blocked = true;
    }
    try {
      if (!blocked) return;
      calls.length = 0;
      await reconcile();
      expect(await readlink(join(home, ".claude", "skills", "alpha"))).toBe(linked);
      expect(calls.some((argv) => argv[1] === "uninstall")).toBe(false);
      expect((await store.readManaged())?.agyPlugins.some((item) => item.pluginName === "demo")).toBe(true);
    } finally {
      await chmod(skill, 0o755);
      await chmod(plugin, 0o755);
    }
  });
});
