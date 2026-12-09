import { chmod, mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PublishLocalError,
  collectPluginWithSkill,
  collectPublishFiles,
  diffFolders,
  measurePublishFolder,
  readPublishFiles,
  resolveSourceDir,
  walkPublishFiles,
} from "../server/publish-local";

let root = "";

beforeEach(async () => {
  // The server always works on a real path (resolveSourceDir), so the tests do too.
  root = await realpath(await mkdtemp(join(tmpdir(), "publish-local-")));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function put(rel: string, body: string | Buffer, mode?: number): Promise<void> {
  const abs = join(root, rel);
  await mkdir(join(abs, ".."), { recursive: true });
  await writeFile(abs, body);
  if (mode !== undefined) await chmod(abs, mode);
}

async function codeOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    if (error instanceof PublishLocalError) return error.code;
    throw error;
  }
  return "none";
}

describe("collectPublishFiles", () => {
  it("sends the skill files and skips secrets, git, dependencies, big files and links", async () => {
    await put("SKILL.md", "# skill\n");
    await put("scripts/build.sh", "#!/bin/sh\n", 0o755);
    await put("README.md", "readme");
    await put(".env", "TOKEN=abc");
    await put(".env.local", "TOKEN=abc");
    await put("signing/ios-dist.key", "key");
    await put("id_ed25519", "key");
    await put(".git/config", "[core]");
    await put("node_modules/x/index.js", "x");
    await put("big.bin", Buffer.alloc(1_000_001, 1));
    await put(".DS_Store", "x");
    await symlink("/etc/hosts", join(root, "hosts-link"));

    const files = await collectPublishFiles(root, "skill");
    const byPath = Object.fromEntries(files.map((file) => [file.path, file.skipped ?? "sent"]));
    expect(byPath).toMatchObject({
      "SKILL.md": "sent",
      "scripts/build.sh": "sent",
      "README.md": "sent",
      ".env": "secret",
      ".env.local": "secret",
      "signing/ios-dist.key": "secret",
      id_ed25519: "secret",
      ".git/": "git",
      "node_modules/": "dependencies",
      "big.bin": "too_large",
      ".DS_Store": "system",
      "hosts-link": "symlink",
    });
    // The skipped folders are listed once, never walked.
    expect(files.some((file) => file.path.startsWith(".git/") && file.path !== ".git/")).toBe(false);
  });

  it("skips the dotenv, key and git names that the docs promise, also as a file or a folder", async () => {
    await put("SKILL.md", "# s");
    await put(".envrc", "x");
    await put(".env-prod", "x");
    await put("prod.env", "x");
    await put("id_xmss", "x");
    await put(".env/inside.txt", "x");
    await put("sub/.git", "gitdir: /Users/someone/project/.git/worktrees/w");
    await put("constructor/notes.txt", "a folder with the name of an Object property");
    const files = await collectPublishFiles(root, "skill");
    const byPath = Object.fromEntries(files.map((file) => [file.path, file.skipped ?? "sent"]));
    expect(byPath).toMatchObject({
      ".envrc": "secret",
      ".env-prod": "secret",
      "prod.env": "secret",
      id_xmss: "secret",
      ".env/": "secret",
      "sub/.git": "git",
      "constructor/notes.txt": "sent",
    });
    expect(files.some((file) => file.path === ".env/inside.txt")).toBe(false);
    const payload = await readPublishFiles(root, files);
    expect(payload.map((file) => file.path)).toContain("constructor/notes.txt");
  });

  it("skips a file over 500 KB and refuses a folder over 10 MB in total", async () => {
    await put("SKILL.md", "# s");
    await put("a.bin", Buffer.alloc(500_001, 1));
    expect((await collectPublishFiles(root, "skill")).find((file) => file.path === "a.bin")?.skipped).toBe("too_large");
    for (let i = 0; i < 20; i++) await put(`part-${i}.bin`, Buffer.alloc(499_000, 1));
    expect((await collectPublishFiles(root, "skill")).filter((file) => !file.skipped)).toHaveLength(21);
    await put("part-20.bin", Buffer.alloc(499_000, 1));
    expect(await codeOf(() => collectPublishFiles(root, "skill"))).toBe("too_large");
  });

  it("reads text as utf-8, binary as base64, and keeps the executable bit", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe]);
    await put("SKILL.md", "# xin chào\n");
    await put("run.sh", "#!/bin/sh\n", 0o755);
    await put("icon.png", png);
    const files = await collectPublishFiles(root, "skill");
    const payload = await readPublishFiles(root, files);
    const byPath = Object.fromEntries(payload.map((file) => [file.path, file]));
    expect(byPath["SKILL.md"]).toMatchObject({ encoding: "utf-8", content: "# xin chào\n", is_executable: false });
    expect(byPath["run.sh"]).toMatchObject({ encoding: "utf-8", is_executable: process.platform !== "win32" });
    expect(byPath["icon.png"]).toMatchObject({ encoding: "base64", content: png.toString("base64") });
  });

  it("does not read a skipped file", async () => {
    await put("SKILL.md", "# s");
    await put(".env", "TOKEN=abc");
    const payload = await readPublishFiles(root, await collectPublishFiles(root, "skill"));
    expect(payload.map((file) => file.path)).toEqual(["SKILL.md"]);
    expect(JSON.stringify(payload)).not.toContain("TOKEN");
  });

  it("refuses a folder that is not a skill or a plugin", async () => {
    await put("README.md", "x");
    expect(await codeOf(() => collectPublishFiles(root, "skill"))).toBe("not_a_skill");
    expect(await codeOf(() => collectPublishFiles(root, "plugin"))).toBe("not_a_plugin");
  });

  it("accepts a plugin whose only manifest is the Codex one", async () => {
    await put(".codex-plugin/plugin.json", JSON.stringify({ name: "codex-only" }));
    const files = await collectPublishFiles(root, "plugin");
    expect(files.filter((file) => !file.skipped).map((file) => file.path)).toEqual([".codex-plugin/plugin.json"]);
  });

  it("refuses an empty SKILL.md and invalid plugin manifests", async () => {
    await put("SKILL.md", "");
    expect(await codeOf(() => collectPublishFiles(root, "skill"))).toBe("not_a_skill");
    await put(".claude-plugin/plugin.json", "{not-json");
    expect(await codeOf(() => collectPublishFiles(root, "plugin"))).toBe("not_a_plugin");
    await put(".claude-plugin/plugin.json", "[]");
    expect(await codeOf(() => collectPublishFiles(root, "plugin"))).toBe("not_a_plugin");
  });

  it("skips paths with bidi/control chars, catalog-unsafe chars, or length over 512", async () => {
    await put("SKILL.md", "# s");
    await put("safe\u202Etxt.md", "bidi");
    await put("a%b.txt", "pct");
    await put("full\uFF0Estop.txt", "dot");
    await put("~tilde.txt", "tilde");
    await put("bad%dir/inside.txt", "nested");
    const longDir = `${"a".repeat(200)}/${"b".repeat(200)}/${"c".repeat(120)}`;
    await put(`${longDir}/x.txt`, "long");
    const files = await collectPublishFiles(root, "skill");
    const byPath = Object.fromEntries(files.map((file) => [file.path, file.skipped ?? "sent"]));
    expect(byPath["safe\u202Etxt.md"]).toBe("system");
    expect(byPath["a%b.txt"]).toBe("system");
    expect(byPath["full\uFF0Estop.txt"]).toBe("system");
    expect(byPath["~tilde.txt"]).toBe("system");
    expect(byPath["bad%dir/"]).toBe("system");
    expect(files.some((file) => file.path === "bad%dir/inside.txt")).toBe(false);
    expect(files.filter((file) => !file.skipped).every((file) => file.path.length <= 512)).toBe(true);
  });

  it("accepts a plugin with a manifest", async () => {
    await put(".claude-plugin/plugin.json", "{}");
    await put("skills/a/SKILL.md", "# a");
    const files = await collectPublishFiles(root, "plugin");
    expect(files.filter((file) => !file.skipped)).toHaveLength(2);
  });

  it("refuses a folder with too many files", async () => {
    await put("SKILL.md", "# s");
    // Written in batches: a thousand files one after the other can take longer than the test budget on a busy machine.
    for (let start = 0; start < 999; start += 50) {
      await Promise.all(Array.from({ length: Math.min(50, 999 - start) }, (_, k) => put(`f/${start + k}.txt`, "x")));
    }
    expect(await collectPublishFiles(root, "skill")).toHaveLength(1000);
    await put("f/last.txt", "x");
    expect(await codeOf(() => collectPublishFiles(root, "skill"))).toBe("too_many_files");
  });
});

describe("readPublishFiles", () => {
  it("refuses a file that became a link out of the folder after the walk", async () => {
    await put("SKILL.md", "# s");
    await put("notes.txt", "mine");
    const files = await collectPublishFiles(root, "skill");
    const outside = await mkdtemp(join(tmpdir(), "publish-outside-"));
    try {
      await writeFile(join(outside, "secret.txt"), "outside");
      await unlink(join(root, "notes.txt"));
      await symlink(join(outside, "secret.txt"), join(root, "notes.txt"));
      expect(await codeOf(() => readPublishFiles(root, files))).toBe("unreadable");
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
  it("re-checks total bytes and executable mode when reading files", async () => {
    await put("SKILL.md", "# s");
    await put("a.bin", Buffer.alloc(100, 1));
    await put("b.bin", Buffer.alloc(100, 1));
    await put("run.sh", "#!/bin/sh\n", 0o644);
    const files = await collectPublishFiles(root, "skill");
    await chmod(join(root, "run.sh"), 0o755);
    const payload = await readPublishFiles(root, files);
    expect(payload.find((file) => file.path === "run.sh")?.is_executable).toBe(process.platform !== "win32");

    // Files that grow after the walk must not pass the total limit when they are read.
    const grown = [...files, ...Array.from({ length: 21 }, (_, i) => ({ path: `big-${i}.bin`, bytes: 1, executable: false }))];
    for (let i = 0; i < 21; i++) await writeFile(join(root, `big-${i}.bin`), Buffer.alloc(499_000, 1));
    expect(await codeOf(() => readPublishFiles(root, grown))).toBe("too_large");
  });
});

describe("readPublishFiles parent folder", () => {
  it("refuses a file whose parent folder became a link out of the folder after the walk", async () => {
    await put("SKILL.md", "# s");
    await put("scripts/build.sh", "mine");
    const files = await collectPublishFiles(root, "skill");
    const outside = await mkdtemp(join(tmpdir(), "publish-outside-"));
    try {
      await mkdir(join(outside, "scripts"), { recursive: true });
      await writeFile(join(outside, "scripts", "build.sh"), "outside");
      await rm(join(root, "scripts"), { recursive: true });
      await symlink(join(outside, "scripts"), join(root, "scripts"));
      expect(await codeOf(() => readPublishFiles(root, files))).toBe("unreadable");
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});

describe("resolveSourceDir", () => {
  it("accepts an absolute folder and a ~/ path", async () => {
    await mkdir(join(root, "skills", "a"), { recursive: true });
    expect(await resolveSourceDir(join(root, "skills", "a"))).toBe(join(root, "skills", "a"));
    expect(await resolveSourceDir("~/skills/a", root)).toBe(join(root, "skills", "a"));
  });

  it("refuses a zip, a relative path, a missing path and a file", async () => {
    await put("f.txt", "x");
    expect(await codeOf(() => resolveSourceDir("/tmp/plugin.zip"))).toBe("zip_unsupported");
    expect(await codeOf(() => resolveSourceDir("skills/a"))).toBe("not_found");
    expect(await codeOf(() => resolveSourceDir(join(root, "missing")))).toBe("not_found");
    expect(await codeOf(() => resolveSourceDir(join(root, "f.txt")))).toBe("not_a_folder");
  });
});

describe("measurePublishFolder", () => {
  it("counts only the files that would be sent and finds the manifest", async () => {
    await put(".claude-plugin/plugin.json", "{}");
    await put("skills/a/SKILL.md", "# a");
    await put(".env", "SECRET=1");
    await put("node_modules/x/index.js", "x");
    await put("big.bin", Buffer.alloc(500_001, 1));
    expect(await measurePublishFolder(root)).toEqual({ sizeBytes: 5, fileCount: 2, tooLarge: false, hasManifest: true, complete: true });
  });

  it("reports a missing or invalid manifest without throwing", async () => {
    await put("skills/a/SKILL.md", "# a");
    expect(await measurePublishFolder(root)).toMatchObject({ hasManifest: false });
    await put(".claude-plugin/plugin.json", "not json");
    expect(await measurePublishFolder(root)).toMatchObject({ hasManifest: false });
  });

  it("flags a folder over the byte or file limit as too large and does not throw for a folder that is too deep", async () => {
    await put(".claude-plugin/plugin.json", "{}");
    for (let i = 0; i < 21; i++) await put(`part-${i}.bin`, Buffer.alloc(499_000, 1));
    expect(await measurePublishFolder(root)).toMatchObject({ tooLarge: true, hasManifest: true });
    await rm(root, { recursive: true, force: true });
    await mkdir(root, { recursive: true });
    await put(`${"d/".repeat(12)}deep.txt`, "x");
    expect(await measurePublishFolder(root)).toMatchObject({ tooLarge: true, fileCount: 0 });
  });

  it("marks a folder it could not read as incomplete, and a folder that is too deep as a real answer", async () => {
    expect(await measurePublishFolder(join(root, "missing"))).toMatchObject({ complete: false, tooLarge: false, hasManifest: false });
    await put(`${"d/".repeat(12)}deep.txt`, "x");
    expect(await measurePublishFolder(root)).toMatchObject({ complete: true, tooLarge: true, hasManifest: false });
    await put(".claude-plugin/plugin.json", "{}");
    expect(await measurePublishFolder(root)).toMatchObject({ complete: true, tooLarge: true, hasManifest: true });
  });
});

describe("collectPluginWithSkill", () => {
  /** The team copy as the publish reads it once: every file of the folder with its bytes. */
  const snapshot = async (dir: string) => readPublishFiles(dir, await walkPublishFiles(dir));
  async function layout() {
    await put("plugin/plugin.json", JSON.stringify({ name: "pack" }));
    await put("plugin/skills/keep/SKILL.md", "# keep");
    await put("plugin/skills/alpha/old.md", "old");
    await put("skill/SKILL.md", "# alpha");
    await put("skill/notes.txt", "notes");
    await put("skill/.env", "TOKEN=x");
    return { plugin: join(root, "plugin"), skill: join(root, "skill") };
  }

  it("replaces skills/<name>/ of the plugin with the skill folder and reads each file from its own folder", async () => {
    const { plugin, skill } = await layout();
    const files = await collectPluginWithSkill(await snapshot(plugin), skill, "alpha");
    expect(files.map((file) => `${file.path}${file.skipped ? ` (${file.skipped})` : ""}`)).toEqual([
      "plugin.json",
      "skills/alpha/.env (secret)",
      "skills/alpha/SKILL.md",
      "skills/alpha/notes.txt",
      "skills/keep/SKILL.md",
    ]);
    const read = await readPublishFiles(plugin, files);
    expect(read.find((file) => file.path === "skills/alpha/notes.txt")?.content).toBe("notes");
    expect(read.find((file) => file.path === "skills/keep/SKILL.md")?.content).toBe("# keep");
  });

  it("treats a team skill folder that differs only in case as the same skill, and refuses paths that differ only by case", async () => {
    const { skill } = await layout();
    const team = (...paths: string[]) => paths.map((path) => ({ path, content: path === "plugin.json" ? JSON.stringify({ name: "pack" }) : path, encoding: "utf-8" as const, is_executable: false }));
    const files = await collectPluginWithSkill(team("plugin.json", "skills/Alpha/old.md", "skills/keep/SKILL.md"), skill, "alpha");
    expect(files.filter((file) => !file.skipped).map((file) => file.path)).toEqual(["plugin.json", "skills/alpha/SKILL.md", "skills/alpha/notes.txt", "skills/keep/SKILL.md"]);
    for (const paths of [["plugin.json", "README.md", "readme.md"], ["plugin.json", "Skills/keep/SKILL.md"]]) {
      await expect(collectPluginWithSkill(team(...paths), skill, "alpha")).rejects.toMatchObject({ code: "case_collision" });
    }
  });

  it("refuses a skill folder without SKILL.md, and a merged file that became a link out of its folder", async () => {
    const { plugin, skill } = await layout();
    await put("empty-skill/notes.txt", "x");
    expect(await codeOf(async () => collectPluginWithSkill(await snapshot(plugin), join(root, "empty-skill"), "alpha"))).toBe("not_a_skill");
    const files = await collectPluginWithSkill(await snapshot(plugin), skill, "alpha");
    await unlink(join(skill, "notes.txt"));
    // A link to a file of the plugin itself: inside the package root, but outside the skill folder the file came from.
    await symlink(join(plugin, "plugin.json"), join(skill, "notes.txt"));
    expect(await codeOf(() => readPublishFiles(plugin, files))).toBe("unreadable");
  });
});

describe("diffFolders", () => {
  it("lists added, changed and removed sendable files and ignores skipped ones", async () => {
    await put("a/same.txt", "same");
    await put("a/changed.txt", "one");
    await put("a/removed.txt", "gone");
    await put("b/same.txt", "same");
    await put("b/changed.txt", "two");
    await put("b/added.txt", "new");
    await put("b/.env", "TOKEN=x");
    expect(await diffFolders(join(root, "a"), join(root, "b"))).toEqual({ added: ["added.txt"], changed: ["changed.txt"], removed: ["removed.txt"] });
  });

  it.skipIf(process.platform === "win32")("counts a file whose executable bit differs as changed", async () => {
    await put("a/run.sh", "echo hi", 0o644);
    await put("b/run.sh", "echo hi", 0o755);
    expect(await diffFolders(join(root, "a"), join(root, "b"))).toEqual({ added: [], changed: ["run.sh"], removed: [] });
  });
});
