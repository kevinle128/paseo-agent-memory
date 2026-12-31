/** What leaves the machine for one folder, and what never does. */
import { writeFileSync } from "node:fs";
import { chmod, cp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agyPluginsDir, codexDir, cursorLocalPluginsDir } from "../server/harness-paths";
import { hashTeamCatalogFiles } from "../server/team-catalog";
import { ok, refusal, syncHarness, type SyncHarness } from "./support/skill-sync-harness";

let h: SyncHarness;
beforeEach(async () => {
  h = await syncHarness();
});
afterEach(() => h.close());

const sent = () => h.sends()[0]!;
const sentPaths = () => (sent().files as { path: string }[]).map((file) => file.path);
const MB = 1_000_000;

describe("the folder that is sent", () => {
  it("leaves out files with a secret name, login files, dependencies and git data", async () => {
    await h.use(
      await h.skill("alpha", {
        ".env": "A=1",
        ".git-credentials": "x",
        "credentials.json": "{}",
        "node_modules/x/index.js": "x",
        "a.md": "a",
      }),
    );
    expect(sentPaths()).toEqual(["SKILL.md", "a.md"]);
  });

  it("is not sent when a file holds a secret: the reason names the file and never the content", async () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    await h.use(await h.skill("alpha", { "ref/setup.md": `export T=${token}\n` }));
    expect(sent()).toMatchObject({ reason: "secret_found", reason_path: "ref/setup.md", team_id: "T1", relative_path: "alpha/SKILL.md" });
    expect(sent()).not.toHaveProperty("files");
    expect(h.lastEvents()[0]).not.toHaveProperty("folder_hash");
    expect(JSON.stringify(h.panel.requests.map((request) => request.body))).not.toContain(token);
    expect(h.logs.join("\n")).not.toContain(token);
  });

  it("is sent with a file over the copy limit of 500 KB", async () => {
    await h.use(await h.skill("alpha", { "data.csv": "a".repeat(600_000) }));
    expect(sentPaths()).toEqual(["SKILL.md", "data.csv"]);
  });

  it("is sent with files between the copy limit and 5 MB, with the hash of exactly those files", async () => {
    const files = { "SKILL.md": Buffer.from("# alpha\n"), "large.csv": Buffer.alloc(4_900_000, "b"), "small.csv": Buffer.alloc(600_000, "a") };
    await h.use(await h.skill("alpha", files));
    const got = sent().files as { path: string; content: string; encoding: "utf-8" | "base64" }[];
    expect(got.map((file) => [file.path, Buffer.from(file.content, file.encoding === "base64" ? "base64" : "utf8").length])).toEqual([
      ["SKILL.md", 8],
      ["large.csv", 4_900_000],
      ["small.csv", 600_000],
    ]);
    const expected = hashTeamCatalogFiles(Object.entries(files).map(([path, bytes]) => ({ path, bytes, executable: false })));
    expect(sent().folder_hash).toBe(expected);
    expect(h.lastEvents()[0]?.folder_hash).toBe(expected);
  });

  it("keeps compiled Python files, unlike a team plugin upload", async () => {
    const files = { "SKILL.md": "# alpha\n", "__pycache__/helper.cpython-313.pyc": "generated", "loose.pyc": "generated" };
    await h.use(await h.skill("alpha", files));
    expect(sentPaths()).toEqual(["SKILL.md", "__pycache__/helper.cpython-313.pyc", "loose.pyc"]);
    expect(sent().folder_hash).toBe(hashTeamCatalogFiles(Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text), executable: false }))));
  });

  it("has the server's hash for names whose order differs by case or folder", async () => {
    const files = { "B.md": "B", "SKILL.md": "# alpha\n", "a.md": "a", "a/z.md": "z" };
    await h.use(await h.skill("alpha", files));
    expect(sentPaths()).toEqual(["B.md", "SKILL.md", "a.md", "a/z.md"]);
    const expected = hashTeamCatalogFiles(Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text), executable: false })));
    expect(sent().folder_hash).toBe(expected);
  });

  it("is sent with a file of exactly 5 MB", async () => {
    await h.use(await h.skill("alpha", { "data.bin": Buffer.alloc(5 * MB, "a") }));
    expect(sentPaths()).toEqual(["SKILL.md", "data.bin"]);
  });

  it("gives only the reason too_large for one file over 5 MB", async () => {
    await h.use(await h.skill("alpha", { "data.bin": Buffer.alloc(5 * MB + 1, "a") }));
    expect(sent()).toMatchObject({ reason: "too_large" });
    expect(sent()).not.toHaveProperty("files");
    expect(sent()).not.toHaveProperty("folder_hash");
  });

  it("gives the reason too_large when SKILL.md itself is over 5 MB", async () => {
    await h.use(await h.skill("alpha", { "SKILL.md": Buffer.alloc(5 * MB + 1, "a") }));
    expect(sent()).toMatchObject({ reason: "too_large" });
  });

  it("gives only the reason too_large for more than 50 MB in total", async () => {
    const part = Buffer.alloc(4_900_000, "a");
    await h.use(await h.skill("alpha", Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`part-${i}.bin`, part]))));
    expect(sent()).toMatchObject({ reason: "too_large" });
    expect(sent()).not.toHaveProperty("files");
  });

  it("gives only the reason too_many_files for more than 1000 files", async () => {
    const dir = await h.skill("alpha");
    await Promise.all(Array.from({ length: 1000 }, (_, i) => writeFile(join(dir, `f${i}.txt`), "x")));
    await h.use(dir);
    expect(sent()).toMatchObject({ reason: "too_many_files" });
    expect(sent()).not.toHaveProperty("files");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("gives the reason unreadable for a file that cannot be read", async () => {
    const dir = await h.skill("alpha", { "locked.md": "x" });
    await chmod(join(dir, "locked.md"), 0);
    await h.use(dir);
    expect(sent()).toMatchObject({ reason: "unreadable" });
    expect(sent()).not.toHaveProperty("files");
  });

  it("gives the reason not_a_skill for an empty SKILL.md", async () => {
    await h.use(await h.skill("alpha", { "SKILL.md": "" }));
    expect(sent()).toMatchObject({ reason: "not_a_skill" });
  });

  it("is read again at send time: the latest files and their hash are sent", async () => {
    const dir = await h.skill("alpha");
    h.panel.queue("usage-record", {
      answer: (request) => {
        // The person saves a change between the use and the send.
        writeFileSync(join(dir, "SKILL.md"), "# changed\n");
        return ok({ answers: (request.events as unknown[]).map(() => "need") });
      },
    });
    await h.use(dir);
    expect(sent().files).toEqual([{ path: "SKILL.md", content: "# changed\n", encoding: "utf-8", is_executable: false }]);
    expect(sent().folder_hash).not.toBe(h.lastEvents()[0]?.folder_hash);
  });
});

describe("a folder that cannot be sent", () => {
  const big = () => h.skill("alpha", { "data.bin": Buffer.alloc(5 * MB + 1, "a") });

  it("has its reason sent once, and not again at the next use, also after a restart", async () => {
    const dir = await big();
    await h.use(dir);
    await h.use(dir);
    h.restart();
    await h.use(dir);
    await h.report();
    expect(h.sends()).toHaveLength(1);
  });

  it("has its reason sent again when the reason changes", async () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    const dir = await h.skill("alpha", { "a.md": token });
    await h.use(dir);
    await writeFile(join(dir, "b.md"), token);
    await rm(join(dir, "a.md"));
    await h.use(dir);
    expect(h.sends().map((body) => body.reason_path)).toEqual(["a.md", "b.md"]);
  });

  it("goes the normal way when it can be read again, and reports a later refusal again", async () => {
    const dir = await big();
    await h.use(dir);
    await rm(join(dir, "data.bin"));
    await h.use(dir);
    await writeFile(join(dir, "data.bin"), Buffer.alloc(5 * MB + 1, "a"));
    await h.use(dir);
    expect(h.sends().map((body) => body.reason ?? "files")).toEqual(["too_large", "files", "too_large"]);
  });

  it("has its reason tried again when the send of the reason fails", async () => {
    h.panel.queue("sync-send", refusal(50_001));
    await h.use(await big());
    await h.report();
    await h.report();
    expect(h.sends()).toHaveLength(2);
  });
});

describe("where a folder comes from", () => {
  const project = () => h.folder(join(h.workspace, ".claude", "skills", "deploy"));

  it("a project skill names its repository without the login, and its path in the repository", async () => {
    const dir = await project();
    h.git(h.workspace, "init", "-q");
    h.git(h.workspace, "remote", "add", "origin", "https://someone:pass-9f3a@Git.Example.com/acme/tools.git");
    await h.use(dir);
    expect(sent()).toMatchObject({ git_remote: "git.example.com/acme/tools", repo_path: ".claude/skills/deploy" });
    expect(JSON.stringify(sent())).not.toContain("pass-9f3a");
  });

  it.each([
    ["git@git.example.com:acme/tools.git"],
    ["ssh://git@Git.Example.com:2222/Acme/Tools.git/"],
    ["https://git.example.com/acme/tools"],
  ])("the clone address %s gives the server's one form of the repository", async (address) => {
    const dir = await project();
    h.git(h.workspace, "init", "-q");
    h.git(h.workspace, "remote", "add", "origin", address);
    await h.use(dir);
    expect(sent()).toMatchObject({ git_remote: "git.example.com/acme/tools" });
  });

  it("keeps the nested groups of a repository", async () => {
    const dir = await project();
    h.git(h.workspace, "init", "-q");
    h.git(h.workspace, "remote", "add", "origin", "git@git.example.com:acme/platform/tools.git");
    await h.use(dir);
    expect(sent()).toMatchObject({ git_remote: "git.example.com/acme/platform/tools" });
  });

  it.each([
    ["outside a git repository", []],
    ["in a repository with no remote", [["init", "-q"]]],
    ["with a remote that is a folder on this machine", [["init", "-q"], ["remote", "add", "origin", "/Users/someone/tools.git"]]],
  ] as const)("cannot tell git_remote and repo_path for a project skill %s, and sends neither", async (_name, commands) => {
    const dir = await project();
    for (const command of commands) h.git(h.workspace, ...command);
    await h.use(dir);
    expect(sent()).not.toHaveProperty("git_remote");
    expect(sent()).not.toHaveProperty("repo_path");
    expect(sent()).toHaveProperty("files");
  });

  it("cannot tell git_remote and repo_path for a project skill when git gives no answer, and sends neither", async () => {
    await h.close();
    // The repository helper answers nothing when git is missing or too slow.
    h = await syncHarness({ git: async () => ({ toplevel: null, remote: null }) });
    await h.use(await project());
    expect(sent()).not.toHaveProperty("git_remote");
    expect(sent()).not.toHaveProperty("repo_path");
    expect(sent()).toHaveProperty("files");
  });

  it("a plugin skill of Claude Code names its marketplace, plugin and skill path", async () => {
    const install = join(h.home, ".claude", "plugins", "cache", "market", "pengi", "1.0.0");
    const dir = await h.folder(join(install, "skills", "review"));
    await writeFile(
      join(h.home, ".claude", "plugins", "installed_plugins.json"),
      JSON.stringify({ version: 2, plugins: { "pengi@market": [{ scope: "user", installPath: install, version: "1.0.0" }] } }),
    );
    await h.use(dir);
    expect(sent()).toMatchObject({ root_kind: "claude_plugin", marketplace: "market", plugin: "pengi", skill_path: "skills/review" });
  });

  /** A plugin of the Agent-Memory folder as each tool holds it; the folder that the tool reads the skill from. */
  const installed = {
    claude: async (pack: string) => {
      await mkdir(join(h.home, ".claude", "skills"), { recursive: true });
      await symlink(pack, join(h.home, ".claude", "skills", "pack"));
      return join(h.home, ".claude", "skills", "pack", "skills", "pack-skill");
    },
    codex: async (pack: string) => {
      await mkdir(join(codexDir(h.paths), "skills"), { recursive: true });
      await symlink(join(pack, "skills", "pack-skill"), join(codexDir(h.paths), "skills", "pack-skill"));
      return join(codexDir(h.paths), "skills", "pack-skill");
    },
    cursor: async (pack: string) => {
      await cp(pack, join(cursorLocalPluginsDir(h.paths), "pack"), { recursive: true });
      return join(cursorLocalPluginsDir(h.paths), "pack", "skills", "pack-skill");
    },
    agy: async (pack: string) => {
      await cp(pack, join(agyPluginsDir(h.paths), "pack"), { recursive: true });
      return join(agyPluginsDir(h.paths), "pack", "skills", "pack-skill");
    },
  };

  it.each(["claude", "codex", "cursor", "agy"] as const)(
    "cannot tell marketplace, plugin and skill_path for a %s skill of a plugin from the Agent-Memory folder, and sends none of them",
    async (harness) => {
      const pack = join(h.home, ".agent-memory", "plugins", "pack");
      await h.folder(join(pack, "skills", "pack-skill"));
      await mkdir(join(pack, ".claude-plugin"), { recursive: true });
      await writeFile(join(pack, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "pack" }));
      await h.use(await installed[harness](pack));
      expect(sent()).toMatchObject({ root_kind: `${harness}_third_party`, relative_path: "pack/skills/pack-skill/SKILL.md" });
      for (const field of ["marketplace", "plugin", "skill_path"]) expect(sent()).not.toHaveProperty(field);
    },
  );
});
