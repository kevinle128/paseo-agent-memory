import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  agentMemoryDir,
  agentMemoryPluginsDir,
  agentMemorySkillsDir,
  agyPluginsDir,
  cursorDir,
  cursorLocalPluginsDir,
  cursorSkillsDir,
  commandNames,
  detectHarnesses,
  detectManagedTargets,
  findAgyBinary,
  findCliBinary,
  gitForWindowsRoots,
  resolvePaths,
  searchDirs,
} from "../server/harness-paths";
import { agyProcessEnv, agySpawnPlan } from "../server/managed-home";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "pam-home-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** An extensionless file is no command on Windows, which follows PATHEXT; "windows binary search" covers that side. */
const itPosix = it.skipIf(process.platform === "win32");
const noPath = { PATH: "/nonexistent-dir" };
const isolated = { systemDirs: [] as const };

describe("resolvePaths", () => {
  it("sets codexHome and ompDir only when the environment has them", () => {
    expect(resolvePaths({ SHELL: "/bin/zsh" }, home)).toEqual({ home, shell: "/bin/zsh" });
    expect(
      resolvePaths({ SHELL: "/bin/bash", CODEX_HOME: "/c", PI_CODING_AGENT_DIR: "/o" }, home),
    ).toEqual({ home, codexHome: "/c", ompDir: "/o", shell: "/bin/bash" });
  });
});

describe("detectHarnesses", () => {
  it("counts a client whose config directory exists", async () => {
    await mkdir(join(home, ".claude"));
    await mkdir(join(home, ".omp", "agent"), { recursive: true });
    await mkdir(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    const found = await detectHarnesses(resolvePaths({ SHELL: "/bin/zsh" }, home), noPath, isolated);
    expect(found).toEqual(expect.arrayContaining(["claude", "omp", "agy"]));
  });

  it("uses CODEX_HOME for the codex directory", async () => {
    const custom = join(home, "custom-codex");
    await mkdir(custom);
    const paths = resolvePaths({ SHELL: "/bin/zsh", CODEX_HOME: custom }, home);
    expect(await detectHarnesses(paths, noPath, isolated)).toContain("codex");
  });

  itPosix("counts a client whose CLI is an executable on PATH", async () => {
    const bin = join(home, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "codex"), "#!/bin/sh\n");
    await chmod(join(bin, "codex"), 0o755);
    const found = await detectHarnesses(resolvePaths({ SHELL: "/bin/zsh" }, home), { PATH: bin }, isolated);
    expect(found).toContain("codex");
  });
});

describe("agy detection", () => {
  it("does not count the shared ~/.gemini/config directory", async () => {
    await mkdir(join(home, ".gemini", "config"), { recursive: true });
    expect(await detectHarnesses(resolvePaths({ SHELL: "/bin/zsh" }, home), noPath, isolated)).not.toContain("agy");
  });

  itPosix("counts the agy CLI on PATH", async () => {
    const bin = join(home, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "agy"), "#!/bin/sh\n");
    await chmod(join(bin, "agy"), 0o755);
    expect(await detectHarnesses(resolvePaths({ SHELL: "/bin/zsh" }, home), { PATH: bin }, isolated)).toContain("agy");
  });
});

describe("managed catalog paths", () => {
  it("keeps skill, plugin, and cursor paths under the given home", () => {
    const paths = resolvePaths({ SHELL: "/bin/zsh" }, home);
    expect(agentMemoryDir(paths)).toBe(join(home, ".agent-memory"));
    expect(agentMemorySkillsDir(paths)).toBe(join(home, ".agent-memory", "skills"));
    expect(agentMemoryPluginsDir(paths)).toBe(join(home, ".agent-memory", "plugins"));
    expect(cursorDir(paths)).toBe(join(home, ".cursor"));
    expect(cursorSkillsDir(paths)).toBe(join(home, ".cursor", "skills"));
    expect(cursorLocalPluginsDir(paths)).toBe(join(home, ".cursor", "plugins", "local"));
    expect(agyPluginsDir(paths)).toBe(join(home, ".gemini", "config", "plugins"));
  });
});

describe("detectManagedTargets", () => {
  it("does not treat the shared ~/.gemini/config directory as agy", async () => {
    await mkdir(join(home, ".gemini", "config"), { recursive: true });
    const found = await detectManagedTargets(resolvePaths({ SHELL: "/bin/zsh" }, home), noPath, isolated);
    expect(found).not.toContain("agy");
  });

  it("counts a cursor directory without adding cursor to harness ids", async () => {
    await mkdir(join(home, ".cursor"));
    const paths = resolvePaths({ SHELL: "/bin/zsh" }, home);
    expect(await detectManagedTargets(paths, noPath, isolated)).toContain("cursor");
    const harnesses: string[] = await detectHarnesses(paths, noPath, isolated);
    expect(harnesses).not.toContain("cursor");
  });

  itPosix("counts a cursor-agent executable on PATH", async () => {
    const bin = join(home, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "cursor-agent"), "#!/bin/sh\n");
    await chmod(join(bin, "cursor-agent"), 0o755);
    expect(await detectManagedTargets(resolvePaths({ SHELL: "/bin/zsh" }, home), { PATH: bin }, isolated)).toContain("cursor");
  });

  itPosix("returns the first agy executable on PATH and null when none is visible", async () => {
    const bin = join(home, "bin");
    await mkdir(bin);
    const binary = join(bin, "agy");
    await writeFile(binary, "#!/bin/sh\n");
    await chmod(binary, 0o755);
    const paths = resolvePaths({ SHELL: "/bin/zsh" }, home);
    expect(await findAgyBinary({ PATH: bin }, paths, isolated)).toBe(binary);
    expect(await findAgyBinary(noPath, paths, isolated)).toBeNull();
  });

  it("does not see host binaries when system directories are empty", async () => {
    const paths = resolvePaths({ SHELL: "/bin/zsh" }, home);
    expect(searchDirs(noPath, paths, isolated)).not.toEqual(expect.arrayContaining(["/usr/local/bin", "/opt/homebrew/bin"]));
    expect(await detectManagedTargets(paths, noPath, isolated)).toEqual([]);
    expect(await detectHarnesses(paths, noPath, isolated)).toEqual([]);
    expect(await findAgyBinary(noPath, paths, isolated)).toBeNull();
  });
});

describe("windows binary search", () => {
  it("omits POSIX system directories and follows PATHEXT", async () => {
    const paths = resolvePaths({ SHELL: "cmd.exe" }, home);
    const env = { PATH: "C:\\Windows\\System32;D:\\tools", PATHEXT: ".COM;.EXE;.BAT;.CMD" };
    const dirs = searchDirs(env, paths, { platform: "win32" });
    expect(dirs).toContain("C:\\Windows\\System32");
    expect(dirs).toContain("D:\\tools");
    expect(dirs).toContain(win32.join(home, ".local", "bin"));
    expect(dirs).not.toEqual(expect.arrayContaining(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]));
    expect(commandNames("agy", env, "win32")).toEqual(["agy.COM", "agy.EXE", "agy.BAT", "agy.CMD"]);
    const bin = join(home, "bin");
    await mkdir(bin);
    const command = join(bin, "agy.CMD");
    await writeFile(command, "@echo off\r\n");
    await chmod(command, 0o755);
    expect(await findAgyBinary({ PATH: bin, PATHEXT: ".CMD" }, paths, { platform: "win32", systemDirs: [] })).toBe(command);
    const child = agyProcessEnv(
      { PATH: bin, SYSTEMROOT: "C:\\Windows", XDG_CONFIG_HOME: join(home, "xdg"), CANARY_SECRET_9f3a: "nope" },
      paths,
      "win32",
      [],
    );
    expect(child.SYSTEMROOT).toBe("C:\\Windows");
    expect(child.XDG_CONFIG_HOME).toBe(join(home, "xdg"));
    expect(child.HOME).toBe(home);
    expect(JSON.stringify(child)).not.toContain("CANARY_SECRET_9f3a");
    expect(JSON.stringify(child)).not.toContain("nope");
    // A .cmd shim never runs through cmd.exe: it is replaced by the node script it wraps, or it does not run.
    expect(agySpawnPlan("C:\\tools\\agy.cmd", ["plugin", "install", "C:\\plugins\\demo & co"], "win32")).toBeNull();
    expect(agySpawnPlan("C:\\tools\\agy.exe", ["plugin", "uninstall", "demo"], "win32")).toEqual({
      file: "C:\\tools\\agy.exe",
      args: ["plugin", "uninstall", "demo"],
      shell: false,
    });
  });

  it("runs the node script an npm shim wraps, with the arguments as an array and no shell", async () => {
    const bin = join(home, "npm");
    await mkdir(join(bin, "node_modules", "@openai", "codex", "bin"), { recursive: true });
    await writeFile(join(bin, "node_modules", "@openai", "codex", "bin", "codex.js"), "");
    await writeFile(join(bin, "node.exe"), "");
    const shim = join(bin, "codex.cmd");
    await writeFile(
      shim,
      '@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\nendLocal & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
    );
    const argv = ["plugin", "add", "--json", "pengi@agent-memory-team & calc"];
    expect(agySpawnPlan(shim, argv, "win32")).toEqual({
      file: join(bin, "node.exe"),
      args: [join(bin, "node_modules", "@openai", "codex", "bin", "codex.js"), ...argv],
      shell: false,
    });
    // The node program may sit elsewhere on the path.
    await rm(join(bin, "node.exe"));
    expect(agySpawnPlan(shim, argv, "win32")).toBeNull();
    const other = join(home, "node-dir");
    await mkdir(other);
    await writeFile(join(other, "node.exe"), "");
    expect(agySpawnPlan(shim, argv, "win32", [other])?.file).toBe(join(other, "node.exe"));
    // A shim of another shape does not run at all: it is never handed to a shell.
    const odd = join(bin, "tool.bat");
    await writeFile(odd, "@echo off\r\ncalc.exe\r\n");
    expect(agySpawnPlan(odd, ["x"], "win32", [other])).toBeNull();
  });

  it("runs nothing for a shim line that only names a native program", async () => {
    const bin = join(home, "npm");
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "tool.exe"), "");
    const shim = join(bin, "tool.cmd");
    for (const line of ['REM "%dp0%\\tool.exe" %*', 'echo "%dp0%\\tool.exe" %*']) {
      await writeFile(shim, `@ECHO off\r\n${line}\r\n`);
      expect(agySpawnPlan(shim, ["x"], "win32"), line).toBeNull();
    }
  });

  it("runs the native program an npm shim wraps, directly and with the arguments as an array", async () => {
    const bin = join(home, "npm");
    const exe = join(bin, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
    await mkdir(join(exe, ".."), { recursive: true });
    await writeFile(exe, "");
    const shim = join(bin, "claude.cmd");
    await writeFile(
      shim,
      '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n',
    );
    const argv = ["plugin", "list", "a & calc"];
    expect(agySpawnPlan(shim, argv, "win32")).toEqual({ file: exe, args: argv, shell: false });
    await rm(exe);
    expect(agySpawnPlan(shim, argv, "win32")).toBeNull();
    // node.exe in an IF EXIST line is not the program of the shim.
    await mkdir(join(bin, "node_modules", "tool", "bin"), { recursive: true });
    await writeFile(join(bin, "node_modules", "tool", "bin", "tool"), "");
    await writeFile(join(bin, "node.exe"), "");
    const script = join(bin, "tool.cmd");
    await writeFile(script, '@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\n"%_prog%"  "%dp0%\\node_modules\\tool\\bin\\tool" %*\r\n');
    expect(agySpawnPlan(script, argv, "win32")).toBeNull();
  });
});

describe("git lookup on Windows", () => {
  it("lists the Git for Windows folders: Program Files, Program Files (x86), and the per-user install", () => {
    const roots = gitForWindowsRoots({ ProgramFiles: "D:\\Apps", "ProgramFiles(x86)": "D:\\Apps86", LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local" });
    expect(roots).toEqual([
      "D:\\Apps\\Git",
      "C:\\Program Files\\Git",
      "D:\\Apps86\\Git",
      "C:\\Program Files (x86)\\Git",
      "C:\\Users\\a\\AppData\\Local\\Programs\\Git",
    ]);
    expect(gitForWindowsRoots({ PROGRAMFILES: "D:\\Apps" })).toContain("D:\\Apps\\Git");
  });

  // The search joins real Windows paths, so it runs on a Windows host only.
  describe.skipIf(process.platform !== "win32")("on a Windows host", () => {
    const winPaths = () => resolvePaths({ SHELL: "cmd.exe" }, home);
    const options = { platform: "win32" as const, systemDirs: [] as const };

    it("finds git.exe in the cmd folder of a Git for Windows install that is not on PATH", async () => {
      const cmd = join(home, "Program Files", "Git", "cmd");
      await mkdir(cmd, { recursive: true });
      await writeFile(join(cmd, "git.exe"), "");
      const env = { PATH: "", ProgramFiles: join(home, "Program Files"), "ProgramFiles(x86)": join(home, "none"), PATHEXT: ".EXE;.CMD" };
      // PATHEXT gives the name its own case (`git.EXE`); Windows paths do not differ by case.
      expect((await findCliBinary("git", env, winPaths(), options))?.toLowerCase()).toBe(join(cmd, "git.exe").toLowerCase());
    });

    it("prefers git.exe on PATH over the Git for Windows folders", async () => {
      const onPath = join(home, "tools");
      const cmd = join(home, "Program Files", "Git", "cmd");
      await mkdir(onPath);
      await mkdir(cmd, { recursive: true });
      await writeFile(join(onPath, "git.exe"), "");
      await writeFile(join(cmd, "git.exe"), "");
      const env = { PATH: onPath, ProgramFiles: join(home, "Program Files"), PATHEXT: ".EXE" };
      expect((await findCliBinary("git", env, winPaths(), options))?.toLowerCase()).toBe(join(onPath, "git.exe").toLowerCase());
    });

    it("skips a git.cmd wrapper on PATH and takes git.exe from the Git for Windows folders", async () => {
      const onPath = join(home, "wrappers");
      const cmd = join(home, "Program Files", "Git", "cmd");
      await mkdir(onPath);
      await mkdir(cmd, { recursive: true });
      await writeFile(join(onPath, "git.cmd"), "@echo off");
      await writeFile(join(cmd, "git.exe"), "");
      const env = { PATH: onPath, ProgramFiles: join(home, "Program Files"), PATHEXT: ".COM;.EXE;.BAT;.CMD" };
      expect((await findCliBinary("git", env, winPaths(), options))?.toLowerCase()).toBe(join(cmd, "git.exe").toLowerCase());
    });
  });
});
