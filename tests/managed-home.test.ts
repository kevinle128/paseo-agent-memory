import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

// Makes the next Cursor copy or symlink fail, or every removal under a path, so a test can see what a failed step leaves.
const fsHook = vi.hoisted(() => ({ failCopy: false, failSymlink: false, failRemove: "" }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    cp: async (...args: Parameters<typeof actual.cp>) => {
      if (fsHook.failCopy) {
        fsHook.failCopy = false;
        throw Object.assign(new Error("copy failed"), { code: "EIO" });
      }
      return actual.cp(...args);
    },
    rm: async (...args: Parameters<typeof actual.rm>) => {
      if (fsHook.failRemove && String(args[0]).includes(fsHook.failRemove)) {
        throw Object.assign(new Error("remove failed"), { code: "EACCES" });
      }
      return actual.rm(...args);
    },
    symlink: async (...args: Parameters<typeof actual.symlink>) => {
      if (fsHook.failSymlink) {
        fsHook.failSymlink = false;
        throw Object.assign(new Error("symlink failed"), { code: "EPERM" });
      }
      return actual.symlink(...args);
    },
  };
});
import { ownParentInside } from "../server/own-parent";
import { createManagedHome, type AgyRunner } from "../server/managed-home";
import { resolvePaths, type ManagedTargetId, type Paths } from "../server/harness-paths";
import { createStore } from "../server/store";
import { sealTree } from "./seal-tree";
import { fakeCodex } from "./fake-tools";
import type { HooksList } from "../server/codex-hooks";
import type { ManagedReport } from "../server/managed-home";

const targets: ManagedTargetId[] = ["claude", "codex", "agy", "cursor"];

let tmp = "";

afterEach(async () => {
  fsHook.failCopy = false;
  fsHook.failSymlink = false;
  fsHook.failRemove = "";
  if (tmp) await rm(tmp, { recursive: true, force: true });
  tmp = "";
});

async function fixture() {
  // A real path: nothing is removed through a link, and macOS links /var to /private/var.
  tmp = await realpath(await mkdtemp(join(tmpdir(), "managed-home-")));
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
      // Like agy, the install is a copy of the plugin folder.
      await cp(run.argv[2], join(home, ".gemini", "config", "plugins", name), { recursive: true });
    } else if (run.argv[1] === "uninstall") {
      await rm(join(home, ".gemini", "config", "plugins", run.argv[2]), { recursive: true, force: true });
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

/** Record plugins under ~/.agent-memory/plugins as installed by the team catalog, as a pull does before reconcile. */
async function ownByTeam(store: ReturnType<typeof createStore>, home: string, ...names: string[]): Promise<void> {
  const catalogItems = [];
  for (const name of names) {
    catalogItems.push({
      kind: "plugin" as const,
      name,
      teamId: "team-a",
      itemId: `item-${name}`,
      version: 1,
      ...(await sealTree(join(home, ".agent-memory", "plugins", name))),
    });
  }
  await store.writeManaged({ version: 1, symlinks: [], agyPlugins: [], cursorPlugins: [], claudePlugins: [], codexPlugins: [], catalogItems });
}

async function writeSkill(dir: string, body: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), body);
}

async function writeJson(dir: string, rel: string, value: unknown): Promise<void> {
  await mkdir(join(dir, rel, ".."), { recursive: true });
  await writeFile(join(dir, rel), JSON.stringify(value));
}

/** The pid a test script wrote with `echo $$ > file`: waits until the file holds a number, or gives up with 0. */
async function readPid(file: string, budgetMs = 10_000): Promise<number> {
  const end = Date.now() + budgetMs;
  while (Date.now() < end) {
    const pid = Number((await readFile(file, "utf8").catch(() => "")).trim());
    if (Number.isInteger(pid) && pid > 0) return pid;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return 0;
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
    // A plugin that has hooks but no Codex manifest cannot be installed in Codex: only its skills reach it.
    expect(report.limitations).toContainEqual({ code: "codex_manifest_missing", targetId: "codex", name: "demo" });
    expect(calls).toEqual([["plugin", "install", pluginReal], ["plugin", "install", await realpath(partial)]]);
    expect(await readFile(join(home, ".cursor", "plugins", "local", "demo", "skills", "child", "SKILL.md"), "utf8")).toBe("child-v1");
    const copiedAt = (await stat(join(home, ".cursor", "plugins", "local", "demo", "skills", "child", "SKILL.md"))).mtimeMs;
    expect(await readlink(join(home, ".claude", "skills", "part-skill"))).toBe(await realpath(join(partial, "skills", "part-skill")));
    expect(report.limitations).toContainEqual({ code: "codex_manifest_missing", targetId: "codex", name: "partial" });
    expect(report.limitations.some((item) => item.targetId === "claude")).toBe(false);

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
    tmp = await realpath(await mkdtemp(join(tmpdir(), "managed-home-")));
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
    tmp = await realpath(await mkdtemp(join(tmpdir(), "managed-home-")));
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
      agyTimeoutMs: 1500,
    }).reconcile();
    const timedPid = await readPid(join(tmp, "agy.pid"));
    expect(timedPid).toBeGreaterThan(0);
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
    // The shell creates the file before it writes the pid, so an empty file is "not yet", not pid 0.
    const abortPid = await readPid(join(tmp, "agy.pid"));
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

    it("removes a copy it did not install for a team plugin, sets up the team copy in every tool, and keeps no backup", async () => {
    const { home, codexHome, store, calls, reconcile } = await fixture();
    const plugin = join(home, ".agent-memory", "plugins", "pack");
    await writeJson(plugin, "plugin.json", { name: "pack" });
    await writeSkill(join(plugin, "skills", "pack-skill"), "team-body");
    await ownByTeam(store, home, "pack");
    // Claude: a stale link into the catalog is ours, so it is replaced without a note.
    await mkdir(join(home, ".claude", "skills"), { recursive: true });
    await symlink(join(home, ".agent-memory", "skills", "gone"), join(home, ".claude", "skills", "pack-skill"));
    // Codex: the user's own link. The link is replaced; the folder it points to is not touched.
    const outside = join(tmp, "user-skill");
    await writeSkill(outside, "user-body");
    await mkdir(join(codexHome, "skills"), { recursive: true });
    await symlink(outside, join(codexHome, "skills", "pack-skill"));
    // Cursor and Antigravity: folders the user put there.
    for (const dir of [join(home, ".cursor", "plugins", "local", "pack"), join(home, ".gemini", "config", "plugins", "pack")]) {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "mine.txt"), "user-copy");
    }

    const report = await reconcile();
    const skillReal = await realpath(join(plugin, "skills", "pack-skill"));
    expect(await readlink(join(home, ".claude", "skills", "pack-skill"))).toBe(skillReal);
    expect(await readlink(join(codexHome, "skills", "pack-skill"))).toBe(skillReal);
    expect(await readFile(join(outside, "SKILL.md"), "utf8")).toBe("user-body");
    expect(await readFile(join(home, ".cursor", "plugins", "local", "pack", "skills", "pack-skill", "SKILL.md"), "utf8")).toBe("team-body");
    // Both folders hold the team copy only: the user's file is gone, and nothing was kept anywhere.
    expect(await lstat(join(home, ".cursor", "plugins", "local", "pack", "mine.txt")).catch(() => null)).toBeNull();
    expect(await lstat(join(home, ".gemini", "config", "plugins", "pack", "mine.txt")).catch(() => null)).toBeNull();
    expect(await lstat(join(home, ".agent-memory", "backups")).catch(() => null)).toBeNull();
    expect((await readdir(join(codexHome, "skills"))).sort()).toEqual(["pack-skill"]);
    expect(calls.map((argv) => argv.join(" "))).toEqual(["plugin uninstall pack", `plugin install ${await realpath(plugin)}`]);
    expect(report.conflicts).toEqual([]);
    expect(report.replaced.map((row) => row.targetId).sort()).toEqual(["agy", "codex", "cursor"]);
    expect(report.replaced.every((row) => row.kind === "plugin" && row.name === "pack")).toBe(true);
    const saved = await store.readManaged();
    expect(saved?.agyPlugins.map((row) => row.installedName)).toEqual(["pack"]);
    expect(saved?.cursorPlugins.map((row) => row.pluginName)).toEqual(["pack"]);

    // Once owned, the next pass changes nothing.
    calls.length = 0;
    const again = await reconcile();
    expect(again.replaced).toEqual([]);
    expect(calls).toEqual([]);
  });

    it("keeps the copy and reports it when it cannot be removed, and lets two team plugins that want one name conflict", async () => {
    const { home, store, paths, reconcile } = await fixture();
    const alpha = join(home, ".agent-memory", "plugins", "alpha");
    const beta = join(home, ".agent-memory", "plugins", "beta");
    await writeJson(alpha, "plugin.json", { name: "shared" });
    await writeJson(beta, "plugin.json", { name: "shared" });
    await ownByTeam(store, home, "alpha", "beta");
    const userDir = join(home, ".gemini", "config", "plugins", "shared");
    await mkdir(userDir, { recursive: true });
    await writeFile(join(userDir, "mine.txt"), "user-copy");

    // agy cannot uninstall the user's plugin, so the team copy is not put on top of it.
    const calls: string[] = [];
    const stuck = createManagedHome({
      store,
      paths,
      env: { PATH: join(tmp, "no-such-bin") },
      systemDirs: [],
      detect: async () => ["agy"],
      runAgy: async (run) => {
        calls.push(run.argv[1]);
        if (run.argv[1] === "uninstall") throw new Error("not an agy plugin");
      },
    });
    const blocked = await stuck.reconcile();
    expect(calls).toEqual(["uninstall"]);
    expect(await readFile(join(userDir, "mine.txt"), "utf8")).toBe("user-copy");
    expect(blocked.replaced).toEqual([]);
    expect(blocked.limitations).toContainEqual({ code: "agy_plugin_command_failed", targetId: "agy", name: "alpha" });
    expect(blocked.conflicts.filter((row) => row.targetId === "agy").map((row) => row.name)).toEqual(["beta"]);
    expect((await store.readManaged())?.agyPlugins).toEqual([]);

    const moved = await reconcile();
    expect(moved.replaced).toEqual([{ kind: "plugin", name: "alpha", targetId: "agy" }]);
    expect(moved.conflicts.filter((row) => row.targetId === "agy").map((row) => row.name)).toEqual(["beta"]);
    expect(await lstat(join(userDir, "mine.txt")).catch(() => null)).toBeNull();
    expect(await lstat(join(home, ".agent-memory", "backups")).catch(() => null)).toBeNull();
  });

    it("does not say the copy was replaced when the team copy could not be set up", async () => {
    const { home, store, paths } = await fixture();
    const plugin = join(home, ".agent-memory", "plugins", "pack");
    await writeJson(plugin, "plugin.json", { name: "pack" });
    await ownByTeam(store, home, "pack");
    const userDir = join(home, ".gemini", "config", "plugins", "pack");
    await mkdir(userDir, { recursive: true });
    await writeFile(join(userDir, "mine.txt"), "user-copy");
    const failing = createManagedHome({
      store,
      paths,
      env: { PATH: join(tmp, "no-such-bin") },
      systemDirs: [],
      detect: async () => ["agy"],
      runAgy: async (run) => {
        if (run.argv[1] === "uninstall") await rm(userDir, { recursive: true, force: true });
        else throw new Error("install failed");
      },
    });
    const report = await failing.reconcile();
    expect(report.replaced).toEqual([]);
    expect(report.limitations.map((row) => row.code)).toContain("agy_plugin_command_failed");
    expect((await store.readManaged())?.agyPlugins).toEqual([]);
    expect(await lstat(join(home, ".agent-memory", "backups")).catch(() => null)).toBeNull();
  });

  it("never moves a copy reached through a linked tool folder, and reports a conflict instead", async () => {
    const { home, codexHome, store, reconcile } = await fixture();
    const plugin = join(home, ".agent-memory", "plugins", "pack");
    await writeJson(plugin, "plugin.json", { name: "pack" });
    await writeSkill(join(plugin, "skills", "pack-skill"), "team-body");
    await ownByTeam(store, home, "pack");
    // ~/.codex/skills is a link into a repository the user works in.
    const repo = join(tmp, "repo", "skills");
    await writeSkill(join(repo, "pack-skill"), "repo-body");
    await mkdir(codexHome, { recursive: true });
    await symlink(repo, join(codexHome, "skills"));

    const report = await reconcile();
    expect(await readFile(join(repo, "pack-skill", "SKILL.md"), "utf8")).toBe("repo-body");
    expect((await lstat(join(repo, "pack-skill"))).isDirectory()).toBe(true);
    expect(report.conflicts.some((row) => row.targetId === "codex" && row.name === "pack-skill")).toBe(true);
    expect(report.replaced.some((row) => row.targetId === "codex")).toBe(false);
    expect(await lstat(join(home, ".agent-memory", "backups", "codex")).catch(() => null)).toBeNull();
  });

  it("does not replace its own Cursor copy through a linked Cursor folder", async () => {
    const { home, store, reconcile } = await fixture();
    const plugin = join(home, ".agent-memory", "plugins", "pack");
    await writeJson(plugin, "plugin.json", { name: "pack" });
    await reconcile();
    const record = (await store.readManaged())?.cursorPlugins;
    expect(record?.map((row) => row.pluginName)).toEqual(["pack"]);
    // ~/.cursor/plugins/local becomes a link into a repository that has a folder with the same name.
    const repo = join(tmp, "repo-local");
    await mkdir(join(repo, "pack"), { recursive: true });
    await writeFile(join(repo, "pack", "work.txt"), "repo work");
    await rm(join(home, ".cursor", "plugins", "local"), { recursive: true });
    await symlink(repo, join(home, ".cursor", "plugins", "local"));
    await writeFile(join(plugin, "new.txt"), "changed");
    const report = await reconcile();
    expect(await readFile(join(repo, "pack", "work.txt"), "utf8")).toBe("repo work");
    expect(await readFile(join(repo, "pack", "new.txt"), "utf8").catch(() => "")).toBe("");
    expect(report.conflicts.some((row) => row.targetId === "cursor" && row.name === "pack")).toBe(true);
  });

  it("gives no team rights to a team plugin folder with an extra compiled Python file", async () => {
    const { home, store, reconcile } = await fixture();
    const plugin = join(home, ".agent-memory", "plugins", "pack");
    await writeJson(plugin, "plugin.json", { name: "pack" });
    await ownByTeam(store, home, "pack");
    await writeFile(join(plugin, "helper.pyc"), "generated");
    const userDir = join(home, ".cursor", "plugins", "local", "pack");
    await mkdir(userDir, { recursive: true });
    await writeFile(join(userDir, "mine.txt"), "user-copy");
    const report = await reconcile();
    expect(await readFile(join(userDir, "mine.txt"), "utf8")).toBe("user-copy");
    expect(report.replaced).toEqual([]);
  });

  it("does not displace a tool copy for a team plugin whose catalog folder was edited", async () => {
    const { home, store, calls, reconcile } = await fixture();
    const plugin = join(home, ".agent-memory", "plugins", "pack");
    await writeJson(plugin, "plugin.json", { name: "pack" });
    await ownByTeam(store, home, "pack");
    await writeFile(join(plugin, "edited.txt"), "not the team copy");
    const userDir = join(home, ".cursor", "plugins", "local", "pack");
    await mkdir(userDir, { recursive: true });
    await writeFile(join(userDir, "mine.txt"), "user-copy");
    const report = await reconcile();
    expect(await readFile(join(userDir, "mine.txt"), "utf8")).toBe("user-copy");
    expect(report.replaced).toEqual([]);
    // The edited folder is offered to no tool, so there is no copy of it that could be in the way of the user's.
    expect(report.conflicts).toEqual([]);
    expect(calls).toEqual([]);
  });

    it("leaves the user's Cursor copy whole when the team copy cannot be written", async () => {
    const { home, store, paths } = await fixture();
    const plugin = join(home, ".agent-memory", "plugins", "pack");
    await writeJson(plugin, "plugin.json", { name: "pack" });
    await ownByTeam(store, home, "pack");
    const userDir = join(home, ".cursor", "plugins", "local", "pack");
    await mkdir(userDir, { recursive: true });
    await writeFile(join(userDir, "mine.txt"), "user-copy");
    fsHook.failCopy = true;
    // The new copy is written beside the old one and swapped in, so a failed write removes nothing.
    const report = await createManagedHome({ store, paths, env: { PATH: join(tmp, "no-such-bin") }, systemDirs: [], detect: async () => ["cursor"] }).reconcile();
    expect(await readFile(join(userDir, "mine.txt"), "utf8")).toBe("user-copy");
    expect(report.replaced).toEqual([]);
    expect(report.limitations.map((row) => row.code)).toContain("cursor_plugin_copy_failed");
    expect((await readdir(join(home, ".cursor", "plugins", "local"))).sort()).toEqual(["pack"]);
  });

    it("replaces its recorded Cursor copy in place, edited or not, and keeps no backup", async () => {
    const { home, reconcile } = await fixture();
    const plugin = join(home, ".agent-memory", "plugins", "pack");
    await writeJson(plugin, "plugin.json", { name: "pack" });
    await reconcile();
    const copy = join(home, ".cursor", "plugins", "local", "pack");

    await writeFile(join(plugin, "v2.txt"), "v2");
    expect((await reconcile()).replaced).toEqual([]);
    expect(await readFile(join(copy, "v2.txt"), "utf8")).toBe("v2");

    // A copy the user edited since is replaced too: it is Agent-Memory's copy, not the user's.
    await writeFile(join(copy, "mine.txt"), "user-edit");
    await writeFile(join(plugin, "v3.txt"), "v3");
    expect((await reconcile()).replaced).toEqual([]);
    expect(await readFile(join(copy, "v3.txt"), "utf8")).toBe("v3");
    expect(await lstat(join(copy, "mine.txt")).catch(() => null)).toBeNull();

    // The same when the plugin leaves the catalog.
    await writeFile(join(copy, "late.txt"), "late edit");
    await rm(plugin, { recursive: true });
    await reconcile();
    expect(await lstat(copy).catch(() => null)).toBeNull();
    expect(await lstat(join(home, ".agent-memory", "backups")).catch(() => null)).toBeNull();
  });

  it("keeps the tool copies a respelled team plugin just got, and backs up nothing of its own", async () => {
    const { home, store, calls, reconcile } = await fixture();
    const catalogDir = join(home, ".agent-memory", "plugins");
    await writeJson(join(catalogDir, "Pack"), "plugin.json", { name: "Pack" });
    await ownByTeam(store, home, "Pack");
    await reconcile();
    expect(await readdir(join(home, ".cursor", "plugins", "local"))).toEqual(["Pack"]);

    // The pull respells the folder and its manifest: Pack -> pack. On a disk that ignores case this is one entry.
    await rename(join(catalogDir, "Pack"), join(catalogDir, "respelling"));
    await rename(join(catalogDir, "respelling"), join(catalogDir, "pack"));
    await writeJson(join(catalogDir, "pack"), "plugin.json", { name: "pack" });
    const managed = (await store.readManaged())!;
    await store.writeManaged({
      ...managed,
      catalogItems: [{ kind: "plugin", name: "pack", teamId: "team-a", itemId: "item-Pack", version: 2, ...(await sealTree(join(catalogDir, "pack"))) }],
    });
    calls.length = 0;
    const report = await reconcile();

    const cursorCopy = join(home, ".cursor", "plugins", "local");
    expect(await readdir(cursorCopy)).toEqual(["pack"]);
    expect(JSON.parse(await readFile(join(cursorCopy, "pack", "plugin.json"), "utf8"))).toEqual({ name: "pack" });
    expect(await readdir(join(home, ".gemini", "config", "plugins"))).toHaveLength(1);
    expect(await lstat(join(home, ".agent-memory", "backups")).catch(() => null)).toBeNull();
    expect(report.replaced).toEqual([]);
    expect((await store.readManaged())?.cursorPlugins.map((row) => row.pluginName)).toEqual(["pack"]);
  });

  it("gives a local plugin no team rights when only a case-folded name matches the team record", async () => {
    const { home, store, reconcile } = await fixture();
    const plugin = join(home, ".agent-memory", "plugins", "pack");
    await writeJson(plugin, "plugin.json", { name: "pack" });
    await ownByTeam(store, home, "pack");
    // The team record is for `Pack`; the folder on disk is `pack`, a personal plugin.
    const managed = (await store.readManaged())!;
    await store.writeManaged({ ...managed, catalogItems: managed.catalogItems.map((item) => ({ ...item, name: "Pack" })) });
    const userDir = join(home, ".cursor", "plugins", "local", "pack");
    await mkdir(userDir, { recursive: true });
    await writeFile(join(userDir, "mine.txt"), "user-copy");
    const report = await reconcile();
    expect(await readFile(join(userDir, "mine.txt"), "utf8")).toBe("user-copy");
    expect(report.replaced).toEqual([]);
    // Where the two names are one folder, it is the edited folder of the record, which no tool gets. Else it is a
    // personal plugin next to the record, and it may not take the place of the user's copy.
    const ignoresCase = await lstat(join(home, ".agent-memory", "plugins", "PACK")).then(() => true, () => false);
    expect(report.conflicts.some((row) => row.targetId === "cursor")).toBe(!ignoresCase);
    expect(await lstat(join(home, ".agent-memory", "backups")).catch(() => null)).toBeNull();
  });

    describe.skipIf(process.platform === "win32")("executable bit of a Cursor copy", () => {
    async function withScript() {
      const ctx = await fixture();
      const plugin = join(ctx.home, ".agent-memory", "plugins", "pack");
      await writeJson(plugin, "plugin.json", { name: "pack" });
      await writeFile(join(plugin, "run.sh"), "#!/bin/sh\n");
      await chmod(join(plugin, "run.sh"), 0o755);
      await ctx.reconcile();
      const copy = join(ctx.home, ".cursor", "plugins", "local", "pack");
      expect((await stat(join(copy, "run.sh"))).mode & 0o111).not.toBe(0);
      return { ...ctx, plugin, copy };
    }

    it("puts the bit back on a copy that lost it when the plugin changes", async () => {
      const { plugin, copy, reconcile } = await withScript();
      await chmod(join(copy, "run.sh"), 0o644);
      await writeFile(join(plugin, "v2.txt"), "v2");
      await reconcile();
      expect(await readFile(join(copy, "v2.txt"), "utf8")).toBe("v2");
      expect((await stat(join(copy, "run.sh"))).mode & 0o111).not.toBe(0);
    });

    it("updates a copy when the plugin changed only its executable bit upstream", async () => {
      const { plugin, copy, reconcile } = await withScript();
      await chmod(join(plugin, "run.sh"), 0o644);
      await reconcile();
      expect((await stat(join(copy, "run.sh"))).mode & 0o111).toBe(0);
    });

    it("renews a record that has no bit-aware hash", async () => {
      const { store, reconcile } = await withScript();
      const managed = (await store.readManaged())!;
      await store.writeManaged({ ...managed, cursorPlugins: managed.cursorPlugins.map(({ treeHash: _unused, ...row }) => row) });
      await reconcile();
      expect((await store.readManaged())?.cursorPlugins[0]?.treeHash).toMatch(/^[0-9a-f]{64}$/);
    });
  });

  it("removes an untouched Cursor copy without a backup when its plugin leaves the catalog", async () => {
    const { home, store, reconcile } = await fixture();
    const plugin = join(home, ".agent-memory", "plugins", "pack");
    await writeJson(plugin, "plugin.json", { name: "pack" });
    await reconcile();
    await rm(plugin, { recursive: true });
    await reconcile();
    expect(await lstat(join(home, ".cursor", "plugins", "local", "pack")).catch(() => null)).toBeNull();
    expect(await lstat(join(home, ".agent-memory", "backups", "cursor")).catch(() => null)).toBeNull();
    expect((await store.readManaged())?.cursorPlugins).toEqual([]);
  });

    it("keeps a Cursor copy and its record when it cannot be removed, and removes it on the next pass", async () => {
    const { home, store, reconcile } = await fixture();
    const plugin = join(home, ".agent-memory", "plugins", "pack");
    await writeJson(plugin, "plugin.json", { name: "pack" });
    await reconcile();
    const copy = join(home, ".cursor", "plugins", "local", "pack");
    await rm(plugin, { recursive: true });
    fsHook.failRemove = join(".cursor", "plugins", "local", "pack");
    const stuck = await reconcile();
    expect(stuck.limitations).toContainEqual({ code: "cursor_plugin_copy_failed", targetId: "cursor", name: "pack" });
    expect(await lstat(copy).then(() => true, () => false)).toBe(true);
    expect((await store.readManaged())?.cursorPlugins.map((row) => row.pluginName)).toEqual(["pack"]);
    fsHook.failRemove = "";
    await reconcile();
    expect(await lstat(copy).catch(() => null)).toBeNull();
    expect((await store.readManaged())?.cursorPlugins).toEqual([]);
  });

  it("does not run agy through a linked Antigravity folder, for an install or an uninstall", async () => {
    const { home, calls, store, reconcile } = await fixture();
    const plugin = join(home, ".agent-memory", "plugins", "demo");
    await writeJson(plugin, "plugin.json", { name: "demo" });
    await reconcile();
    expect((await store.readManaged())?.agyPlugins.map((row) => row.installedName)).toEqual(["demo"]);
    // ~/.gemini/config/plugins becomes a link into a repository the user works in.
    const repo = join(tmp, "repo-plugins");
    await mkdir(join(repo, "demo"), { recursive: true });
    await writeFile(join(repo, "demo", "work.txt"), "repo work");
    const pluginsDir = join(home, ".gemini", "config", "plugins");
    await rm(pluginsDir, { recursive: true });
    await symlink(repo, pluginsDir);

    calls.length = 0;
    await writeFile(join(plugin, "new.txt"), "changed");
    const updated = await reconcile();
    expect(calls).toEqual([]);
    expect(updated.conflicts.some((row) => row.targetId === "agy" && row.name === "demo")).toBe(true);
    expect((await store.readManaged())?.agyPlugins.map((row) => row.installedName)).toEqual(["demo"]);

    await rm(plugin, { recursive: true });
    const removed = await reconcile();
    expect(calls).toEqual([]);
    expect(removed.conflicts.some((row) => row.targetId === "agy" && row.name === "demo")).toBe(true);
    expect((await store.readManaged())?.agyPlugins.map((row) => row.installedName)).toEqual(["demo"]);
    expect(await readFile(join(repo, "demo", "work.txt"), "utf8")).toBe("repo work");
  });

    it("treats what a failed Antigravity install left as a copy it did not install, and removes it on the next pass", async () => {
    const { home, store, paths, calls, reconcile } = await fixture();
    const plugin = join(home, ".agent-memory", "plugins", "pack");
    await writeJson(plugin, "plugin.json", { name: "pack" });
    await ownByTeam(store, home, "pack");
    const dest = join(home, ".gemini", "config", "plugins", "pack");
    const partial = createManagedHome({
      store,
      paths,
      env: { PATH: join(tmp, "no-such-bin") },
      systemDirs: [],
      detect: async () => ["agy"],
      runAgy: async (run) => {
        if (run.argv[1] !== "install") return;
        // agy wrote part of the plugin, then failed.
        await mkdir(dest, { recursive: true });
        await writeFile(join(dest, "partial.txt"), "half installed");
        throw new Error("install failed");
      },
    });
    const report = await partial.reconcile();
    expect(report.limitations.map((row) => row.code)).toContain("agy_plugin_command_failed");
    expect((await store.readManaged())?.agyPlugins).toEqual([]);

    const again = await reconcile();
    expect(calls.map((argv) => argv[1])).toEqual(["uninstall", "install"]);
    expect(await lstat(join(dest, "partial.txt")).catch(() => null)).toBeNull();
    expect(again.replaced).toEqual([{ kind: "plugin", name: "pack", targetId: "agy" }]);
    expect(await lstat(join(home, ".agent-memory", "backups")).catch(() => null)).toBeNull();
  });

    describe("an installed Antigravity copy", () => {
    async function installed() {
      const ctx = await fixture();
      const plugin = join(ctx.home, ".agent-memory", "plugins", "pack");
      await writeJson(plugin, "plugin.json", { name: "pack" });
      await ctx.reconcile();
      const copy = join(ctx.home, ".gemini", "config", "plugins", "pack");
      expect((await ctx.store.readManaged())?.agyPlugins.map((row) => row.installedName)).toEqual(["pack"]);
      return { ...ctx, plugin, copy };
    }

    it("is replaced with agy plugin uninstall and install, so an edit there does not stay, and nothing is reported as replaced", async () => {
      const { home, plugin, copy, calls, reconcile } = await installed();
      await writeFile(join(copy, "mine.txt"), "user-edit");
      await writeFile(join(plugin, "v2.txt"), "v2");
      calls.length = 0;
      expect((await reconcile()).replaced).toEqual([]);
      expect(calls.map((argv) => argv[1])).toEqual(["uninstall", "install"]);
      expect(await readFile(join(copy, "v2.txt"), "utf8")).toBe("v2");
      expect(await lstat(join(copy, "mine.txt")).catch(() => null)).toBeNull();
      expect(await lstat(join(home, ".agent-memory", "backups")).catch(() => null)).toBeNull();
    });

    it("is renewed when its record has no bit-aware hash", async () => {
      const { store, reconcile } = await installed();
      const managed = (await store.readManaged())!;
      await store.writeManaged({ ...managed, agyPlugins: managed.agyPlugins.map(({ treeHash: _unused, ...row }) => row) });
      await reconcile();
      expect((await store.readManaged())?.agyPlugins[0]?.treeHash).toMatch(/^[0-9a-f]{64}$/);
    });

    it("is uninstalled with agy plugin uninstall when its plugin leaves the catalog, edited or not", async () => {
      const { plugin, copy, calls, store, reconcile } = await installed();
      await writeFile(join(copy, "mine.txt"), "user-edit");
      await rm(plugin, { recursive: true });
      calls.length = 0;
      await reconcile();
      expect(calls).toEqual([["plugin", "uninstall", "pack"]]);
      expect(await lstat(copy).catch(() => null)).toBeNull();
      expect((await store.readManaged())?.agyPlugins).toEqual([]);
    });

    it("keeps its record and reports it when agy plugin uninstall fails and the copy is still there", async () => {
      const { plugin, copy, store, paths } = await installed();
      await rm(plugin, { recursive: true });
      const stuck = createManagedHome({
        store,
        paths,
        env: { PATH: join(tmp, "no-such-bin") },
        systemDirs: [],
        detect: async () => ["agy"],
        runAgy: async (run) => {
          if (run.argv[1] === "uninstall") throw new Error("agy failed");
        },
      });
      const report = await stuck.reconcile();
      expect(report.limitations).toContainEqual({ code: "agy_plugin_command_failed", targetId: "agy", name: "pack" });
      expect((await store.readManaged())?.agyPlugins.map((row) => row.pluginName)).toEqual(["pack"]);
      expect(await lstat(copy).then(() => true, () => false)).toBe(true);
    });

    it("drops its record when agy plugin uninstall fails but the copy is already gone", async () => {
      const { plugin, copy, store, paths } = await installed();
      await rm(plugin, { recursive: true });
      await rm(copy, { recursive: true });
      const report = await createManagedHome({
        store,
        paths,
        env: { PATH: join(tmp, "no-such-bin") },
        systemDirs: [],
        detect: async () => ["agy"],
        runAgy: async () => {
          throw new Error("plugin not installed");
        },
      }).reconcile();
      expect(report.limitations).toEqual([]);
      expect((await store.readManaged())?.agyPlugins).toEqual([]);
    });
  });

  it("restores a backed-up user skill when symlink creation fails after override", async () => {
    const { home, store, reconcile } = await fixture();
    const plugin = join(home, ".agent-memory", "plugins", "pack");
    await writeJson(plugin, "plugin.json", { name: "pack" });
    await mkdir(join(plugin, "skills", "alpha"), { recursive: true });
    await writeFile(join(plugin, "skills", "alpha", "SKILL.md"), "# team");
    await ownByTeam(store, home, "pack");
    const userSkill = join(home, ".claude", "skills", "alpha");
    await mkdir(userSkill, { recursive: true });
    await writeFile(join(userSkill, "SKILL.md"), "# mine");
    fsHook.failSymlink = true;
    const report = await reconcile();
    expect(report.conflicts.some((row) => row.targetId === "claude" && row.name === "alpha")).toBe(true);
    expect(report.replaced.some((row) => row.targetId === "claude" && row.name === "alpha")).toBe(false);
    expect(await readFile(join(userSkill, "SKILL.md"), "utf8")).toBe("# mine");
  });

  it("updates managed pluginName on a case-only rename even when file hashes are unchanged", async () => {
    const { home, store, reconcile } = await fixture();
    const catalogDir = join(home, ".agent-memory", "plugins");
    await writeJson(join(catalogDir, "Pack"), "plugin.json", { name: "shared-name" });
    await ownByTeam(store, home, "Pack");
    await reconcile();
    await rename(join(catalogDir, "Pack"), join(catalogDir, "respelling"));
    await rename(join(catalogDir, "respelling"), join(catalogDir, "pack"));
    const managed = (await store.readManaged())!;
    await store.writeManaged({
      ...managed,
      catalogItems: [{ kind: "plugin", name: "pack", teamId: "team-a", itemId: "item-Pack", version: 2, ...(await sealTree(join(catalogDir, "pack"))) }],
    });
    await reconcile();
    const after = (await store.readManaged())!;
    expect(after.cursorPlugins.map((row) => row.pluginName)).toEqual(["pack"]);
    expect(after.agyPlugins.map((row) => row.pluginName)).toEqual(["pack"]);
  });

    it("replaces a user link when HOME has a symlinked OS ancestor, while still refusing linked tool folders", async () => {
    const realTmp = await realpath(await mkdtemp(join(tmpdir(), "managed-home-sym-")));
    tmp = realTmp;
    const realParent = join(realTmp, "var-home");
    const linkedParent = join(realTmp, "home-link");
    await mkdir(join(realParent, "alice"), { recursive: true });
    await symlink(realParent, linkedParent);
    const home = join(linkedParent, "alice");
    const paths = resolvePaths({ SHELL: "/bin/zsh", CODEX_HOME: join(home, "codex-home") }, home);
    const first = join(home, ".claude", "skills", "mine");
    await mkdir(first, { recursive: true });
    await writeFile(join(first, "SKILL.md"), "# mine");
    expect(await ownParentInside(first, undefined, false, paths)).toBe(true);

    // A symlinked tool folder inside HOME is still refused.
    const repoSkills = join(realTmp, "repo-skills");
    await mkdir(join(repoSkills, "keep"), { recursive: true });
    await mkdir(join(home, ".cursor"), { recursive: true });
    await symlink(repoSkills, join(home, ".cursor", "skills"));
    expect(await ownParentInside(join(home, ".cursor", "skills", "keep"), undefined, false, paths)).toBe(false);
    // A parent that is missing is refused unless the caller allows it, and then only below a real folder.
    expect(await ownParentInside(join(home, ".gemini", "config", "plugins", "x"), undefined, false, paths)).toBe(false);
    expect(await ownParentInside(join(home, ".gemini", "config", "plugins", "x"), undefined, true, paths)).toBe(true);
  });

  it("keeps the new Claude plugin link when a plugin folder only changes the case of its name", async () => {
    const { home, reconcile } = await fixture();
    const plugins = join(home, ".agent-memory", "plugins");
    await writeJson(join(plugins, "Pack"), ".claude-plugin/plugin.json", { name: "Pack" });
    await reconcile();
    expect(await readdir(join(home, ".claude", "skills"))).toEqual(["Pack"]);

    await rename(join(plugins, "Pack"), join(plugins, "pack"));
    await writeJson(join(plugins, "pack"), ".claude-plugin/plugin.json", { name: "pack" });
    await reconcile();
    const link = join(home, ".claude", "skills", "pack");
    // The disk keeps the link under its first spelling; what counts is that it still resolves to the plugin.
    expect(await realpath(link)).toBe(await realpath(join(plugins, "pack")));
    expect(await readdir(join(home, ".claude", "skills"))).toHaveLength(1);
  });
});

describe.skipIf(process.platform === "win32")("a failed Codex command", () => {
  it("carries its stderr to the caller, and printing the failure does not show it", async () => {
    tmp = await realpath(await mkdtemp(join(tmpdir(), "managed-home-stderr-")));
    const binary = join(tmp, "codex");
    await writeFile(binary, "#!/bin/sh\necho 'at /private/place' >&2\nexit 1\n", { mode: 0o755 });
    await chmod(binary, 0o755);
    const paths = resolvePaths({ SHELL: "/bin/zsh" }, tmp);
    const run = await createManagedHome({ store: createStore(join(tmp, "store")), paths, env: { PATH: "" }, systemDirs: [], findCodex: async () => binary }).codexRunner();

    const failure = (await run!(["plugin", "marketplace", "list", "--json"]).catch((error: unknown) => error)) as Error & { stderr?: string };

    expect(failure.stderr).toBe("at /private/place\n");
    expect(`${inspect(failure)} ${JSON.stringify(failure)} ${String(failure)}`).not.toContain("private");
  });
});

describe("the hooks of a team plugin in Antigravity and Cursor", () => {
  it("go into the copies that the pass installed, and the files of the member keep their bytes", async () => {
    const { home, store, reconcile } = await fixture();
    const plugin = join(home, ".agent-memory", "plugins", "pack");
    await writeJson(plugin, "plugin.json", { name: "pack" });
    await writeJson(plugin, "hooks/agy-hooks.json", { pack: { SessionStart: [{ type: "command", command: 'node "pack_DIR/hooks/start.js"' }] } });
    await writeJson(plugin, "hooks/cursor-hooks.json", { version: 1, hooks: { sessionStart: [{ command: 'node "pack_DIR/hooks/start.js"' }] } });
    await writeFile(join(plugin, "hooks", "start.js"), "start");
    await ownByTeam(store, home, "pack");
    const members = [join(home, ".gemini", "config", "hooks.json"), join(home, ".cursor", "hooks.json")];
    for (const file of members) {
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, '{ "hooks": {} }\n\n');
    }

    const report = await reconcile();

    expect(report.limitations.filter((row) => row.targetId === "agy" || row.targetId === "cursor")).toEqual([]);
    const agy = await readFile(join(home, ".gemini", "config", "plugins", "pack", "hooks.json"), "utf8");
    expect(agy).toContain('node \\"./hooks/start.js\\"');
    const cursor = await readFile(join(home, ".cursor", "plugins", "local", "pack", ".cursor-plugin", "plugin.json"), "utf8");
    expect(cursor).toContain('node \\"${CURSOR_PLUGIN_ROOT}/hooks/start.js\\"');
    for (const file of members) expect(await readFile(file, "utf8")).toBe('{ "hooks": {} }\n\n');
  });
});

describe("a tool whose hooks are not on", () => {
  /** A team plugin with hooks for Codex and Cursor, the two tools of the pass. */
  async function world() {
    const { home, codexHome, store, paths } = await fixture();
    await mkdir(codexHome, { recursive: true });
    const codex = fakeCodex(join(codexHome, "config.toml"), [], join(codexHome, "plugins", "cache"));
    const hooks: { list: HooksList } = { list: codex.listHooks };
    const app = createManagedHome({
      store,
      paths,
      env: { PATH: join(tmp, "no-such-bin") },
      systemDirs: [],
      detect: async () => ["codex", "cursor"],
      runCodex: codex.run,
      listCodexHooks: () => hooks.list(),
    });
    const plugin = join(home, ".agent-memory", "plugins", "pack");
    // Hooks as a list: Cursor ignores them, so the app writes the file of Cursor.
    await writeJson(plugin, "plugin.json", { name: "pack", version: "1.0.0", hooks: ["./hooks/hooks.json"] });
    await writeJson(plugin, ".codex-plugin/plugin.json", { name: "pack", version: "1.0.0" });
    await writeJson(plugin, "hooks/hooks.json", { hooks: { SessionStart: [{ hooks: [{ type: "command", command: "node a" }] }] } });
    await writeJson(plugin, "hooks/cursor-hooks.json", { version: 1, hooks: { sessionStart: [{ command: 'node "pack_DIR/hooks/start.js"' }] } });
    await writeFile(join(plugin, "hooks", "start.js"), "start");
    await ownByTeam(store, home, "pack");
    const cursorFile = join(home, ".cursor", "plugins", "local", "pack", ".cursor-plugin", "plugin.json");
    const codexCopy = join(codexHome, "plugins", "cache", "agent-memory-team", "pack", "1.0.0");
    /** Records the folder as it is now as the install of the team. */
    const sealed = () => ownByTeam(store, home, "pack");
    return { plugin, codex, hooks, cursorFile, codexCopy, sealed, pass: () => app.reconcile() };
  }

  const off = (report: ManagedReport) => report.limitations.filter((row) => row.code === "plugin_hooks_off").map((row) => `${row.targetId} ${row.name}`);
  const noAnswer: HooksList = async () => "no_answer";

  it("is named alone in the report: Codex does not answer, and Cursor has its hooks on", async () => {
    const w = await world();
    w.hooks.list = noAnswer;
    const report = await w.pass();
    expect(off(report)).toEqual(["codex pack"]);
    // The plugin is there in both tools, so the install is done and the card keeps both.
    expect(report.tools.map((row) => `${row.targetId} ${row.state}`)).toEqual(["codex done", "cursor done"]);
    expect(report.delivered.map((row) => row.targetId)).toEqual(["codex", "cursor"]);
    expect(await readFile(w.cursorFile, "utf8")).toContain("sessionStart");
  });

  it("is not reported any more after a pass that turned the hooks on", async () => {
    const w = await world();
    w.hooks.list = noAnswer;
    expect(off(await w.pass())).toEqual(["codex pack"]);
    w.hooks.list = w.codex.listHooks;
    expect(off(await w.pass())).toEqual([]);
  });

  it("gives one message for one cause: a plugin whose second install failed is a failed command only", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const w = await world();
    expect(off(await w.pass())).toEqual([]);
    // Codex stops the hooks for this file, and the install that would put the team copy back fails.
    await writeFile(join(w.codexCopy, ".DS_Store"), "finder");
    w.codex.fail.when = (argv) => argv[1] === "add";
    const report = await w.pass();
    expect(report.limitations.filter((row) => row.targetId === "codex").map((row) => row.code)).toEqual(["codex_plugin_command_failed"]);
    vi.restoreAllMocks();
  });

  it("is not reported for a plugin with an edit of the member, which the hook step does not get", async () => {
    const w = await world();
    await writeFile(join(w.plugin, "hooks", "cursor-hooks.json"), "{");
    await w.sealed();
    expect(off(await w.pass())).toEqual(["cursor pack"]);
    await writeFile(join(w.plugin, "notes.md"), "mine");
    expect(off(await w.pass())).toEqual([]);
  });
});
