import { chmod, mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PublishLocalError,
  collectPublishFiles,
  readPublishFiles,
  resolveSourceDir,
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

  it("skips a file over 500 KB and refuses a folder over 700 KB in total", async () => {
    await put("SKILL.md", "# s");
    await put("a.bin", Buffer.alloc(500_001, 1));
    expect((await collectPublishFiles(root, "skill")).find((file) => file.path === "a.bin")?.skipped).toBe("too_large");
    await put("b.bin", Buffer.alloc(400_000, 1));
    await put("c.bin", Buffer.alloc(400_000, 1));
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

  it("accepts a plugin with a manifest", async () => {
    await put(".claude-plugin/plugin.json", "{}");
    await put("skills/a/SKILL.md", "# a");
    const files = await collectPublishFiles(root, "plugin");
    expect(files.filter((file) => !file.skipped)).toHaveLength(2);
  });

  it("refuses a folder with too many files", async () => {
    await put("SKILL.md", "# s");
    for (let i = 0; i < 300; i++) await put(`f/${i}.txt`, "x");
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
    expect(await resolveSourceDir(join(root, "skills", "a"))).toContain("a");
    expect(await resolveSourceDir("~/skills/a", root)).toContain("a");
  });

  it("refuses a zip, a relative path, a missing path and a file", async () => {
    await put("f.txt", "x");
    expect(await codeOf(() => resolveSourceDir("/tmp/plugin.zip"))).toBe("zip_unsupported");
    expect(await codeOf(() => resolveSourceDir("skills/a"))).toBe("not_found");
    expect(await codeOf(() => resolveSourceDir(join(root, "missing")))).toBe("not_found");
    expect(await codeOf(() => resolveSourceDir(join(root, "f.txt")))).toBe("not_a_folder");
  });
});
