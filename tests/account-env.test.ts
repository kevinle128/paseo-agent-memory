import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdtemp, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  CODEX_REFRESH_URL_VAR,
  STRIPPED_ENV_VARS,
  createCodexRefreshHook,
  createEnvStripHook,
  profileBlock,
  removeProfileBlocks,
  stripSessionEnv,
  writeProfileBlocks,
} from "../server/account-env";

describe("stripSessionEnv", () => {
  it("removes every listed variable the launch set", () => {
    const all = Object.fromEntries(STRIPPED_ENV_VARS.map((name) => [name, "x"]));
    expect(stripSessionEnv({ ...all, KEEP: "1" }, {})).toEqual({ KEEP: "1" });
  });

  it("blanks a variable only the daemon environment holds, so the child does not inherit it", () => {
    expect(stripSessionEnv({ KEEP: "1" }, { ANTHROPIC_API_KEY: "sk", PATH: "/bin" })).toEqual({
      KEEP: "1",
      ANTHROPIC_API_KEY: "",
    });
  });

  it("returns null when nothing changes", () => {
    expect(stripSessionEnv({ KEEP: "1" }, { PATH: "/bin" })).toBeNull();
  });

  it("covers the keys and base URLs of all three tools", () => {
    for (const name of [
      "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENAI_BASE_URL",
      "CODEX_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "AGY_LLM_GATEWAY_URL",
    ]) expect(STRIPPED_ENV_VARS).toContain(name);
  });
});

describe("the Claude refresh token variable", () => {
  it("is removed from a session and from the daemon's inheritance, so Claude Code never gets a token to refresh with", () => {
    expect(STRIPPED_ENV_VARS).toContain("CLAUDE_CODE_OAUTH_REFRESH_TOKEN");
    expect(stripSessionEnv({ CLAUDE_CODE_OAUTH_REFRESH_TOKEN: "r", KEEP: "1" }, {})).toEqual({ KEEP: "1" });
    expect(stripSessionEnv({ KEEP: "1" }, { CLAUDE_CODE_OAUTH_REFRESH_TOKEN: "r" })).toEqual({ KEEP: "1", CLAUDE_CODE_OAUTH_REFRESH_TOKEN: "" });
    expect(profileBlock("posix")).toContain("unset CLAUDE_CODE_OAUTH_REFRESH_TOKEN");
    expect(profileBlock("powershell")).toContain("Remove-Item Env:CLAUDE_CODE_OAUTH_REFRESH_TOKEN");
  });
});

describe("createCodexRefreshHook", () => {
  const request = (provider: string) => ({ provider, env: { A: "1" } });

  it("points a Codex session's token refresh at the endpoint", async () => {
    const hook = createCodexRefreshHook({ url: async () => "http://127.0.0.1:5/codex/token/s" });
    for (const provider of ["codex", "slp-codex-peer"])
      expect((await hook({ request: request(provider) }))?.env).toEqual({ A: "1", [CODEX_REFRESH_URL_VAR]: "http://127.0.0.1:5/codex/token/s" });
  });

  it("leaves another provider alone, and a Codex session when there is no endpoint to point at", async () => {
    const url = vi.fn(async () => "http://127.0.0.1:5/codex/token/s");
    expect(await createCodexRefreshHook({ url })({ request: request("claude") })).toBeUndefined();
    expect(url).not.toHaveBeenCalled();
    expect(await createCodexRefreshHook({ url: async () => null })({ request: request("codex") })).toBeUndefined();
  });
});

describe("createEnvStripHook", () => {
  const request = (env: Record<string, string>) => ({ provider: "codex", env, mcpServers: {} });

  it("returns the request without the variables, for any provider", async () => {
    const hook = createEnvStripHook({ daemonEnv: () => ({}) });
    const result = await hook({ request: request({ OPENAI_API_KEY: "k", A: "1" }) });
    expect(result?.env).toEqual({ A: "1" });
  });

  it("returns undefined when the env is already clean", async () => {
    const hook = createEnvStripHook({ daemonEnv: () => ({}) });
    expect(await hook({ request: request({ A: "1" }) })).toBeUndefined();
  });
});

describe("shell profile", () => {
  it("lists an unset line per variable and holds no value", () => {
    const block = profileBlock("posix");
    for (const name of STRIPPED_ENV_VARS) expect(block).toContain(`unset ${name}`);
    expect(profileBlock("powershell")).toContain("Remove-Item Env:ANTHROPIC_API_KEY");
  });

  it("reads Codex's refresh address from a private file, in the quoting of each shell, and only when a file is named", () => {
    const file = "/data/it's/codex-refresh-url";
    expect(profileBlock("posix", undefined, file)).toContain(`if [ -r '/data/it'\\''s/codex-refresh-url' ]; then export ${CODEX_REFRESH_URL_VAR}="$(cat '/data/it'\\''s/codex-refresh-url')"; fi`);
    const power = profileBlock("powershell", undefined, file);
    expect(power).toContain("Test-Path -LiteralPath '/data/it''s/codex-refresh-url'");
    expect(power).toContain(`:${CODEX_REFRESH_URL_VAR} = (Get-Content -LiteralPath '/data/it''s/codex-refresh-url' -Raw).Trim()`);
    expect(profileBlock("posix")).not.toContain(CODEX_REFRESH_URL_VAR);
  });

  it("writes the block to zsh and bash profiles once, keeps other lines, and removes it again", async () => {
    const home = await mkdtemp(join(tmpdir(), "pam-profile-"));
    await writeFile(join(home, ".zshrc"), "export KEEP=1\n");
    await writeProfileBlocks({ home, platform: "darwin", now: 1, shell: "/bin/zsh" });
    await writeProfileBlocks({ home, platform: "darwin", now: 2, shell: "/bin/zsh" });
    const zsh = await readFile(join(home, ".zshrc"), "utf8");
    expect(zsh).toContain("export KEEP=1");
    expect(zsh.match(/unset ANTHROPIC_API_KEY/g)).toHaveLength(1);
    expect((await stat(join(home, ".bashrc"))).isFile()).toBe(true);
    await removeProfileBlocks({ home, platform: "darwin" });
    expect(await readFile(join(home, ".zshrc"), "utf8")).toBe("export KEEP=1\n");
  });
});

const mode = async (file: string) => (await stat(file)).mode & 0o777;
const home = () => mkdtemp(join(tmpdir(), "pam-profile-"));

describe("profile files keep their mode and their links", () => {
  it("keeps 600 on a profile that was 600 and 644 on one that was 644, under umask 022", async () => {
    const previous = process.umask(0o022);
    try {
      const dir = await home();
      await writeFile(join(dir, ".zshrc"), "export KEEP=1\n");
      await chmod(join(dir, ".zshrc"), 0o600);
      await writeFile(join(dir, ".bashrc"), "export KEEP=2\n");
      await chmod(join(dir, ".bashrc"), 0o644);
      await writeProfileBlocks({ home: dir, platform: "darwin", now: 1, shell: "/bin/zsh" });
      expect(await mode(join(dir, ".zshrc"))).toBe(0o600);
      expect(await mode(join(dir, ".bashrc"))).toBe(0o644);
      await removeProfileBlocks({ home: dir, platform: "darwin" });
      expect(await mode(join(dir, ".zshrc"))).toBe(0o600);
      expect(await mode(join(dir, ".bashrc"))).toBe(0o644);
    } finally {
      process.umask(previous);
    }
  });

  it("creates a profile it must create with mode 600", async () => {
    const previous = process.umask(0o022);
    try {
      const dir = await home();
      await writeProfileBlocks({ home: dir, platform: "darwin", now: 1, shell: "/bin/zsh" });
      expect(await mode(join(dir, ".zshenv"))).toBe(0o600);
      expect(await mode(join(dir, ".bashrc"))).toBe(0o600);
    } finally {
      process.umask(previous);
    }
  });

  it("writes through a symbolic link instead of replacing it", async () => {
    const dir = await home();
    await writeFile(join(dir, "dotfiles-zshrc"), "export KEEP=1\n");
    await symlink(join(dir, "dotfiles-zshrc"), join(dir, ".zshrc"));
    await writeProfileBlocks({ home: dir, platform: "darwin", now: 1, shell: "/bin/zsh" });
    expect((await lstat(join(dir, ".zshrc"))).isSymbolicLink()).toBe(true);
    expect(await readFile(join(dir, "dotfiles-zshrc"), "utf8")).toContain("unset ANTHROPIC_API_KEY");
  });
});

describe("which files carry the block", () => {
  it("puts the bash block in the login file that exists, the first of .bash_profile, .bash_login, .profile, and in .bashrc", async () => {
    const dir = await home();
    await writeFile(join(dir, ".bash_login"), "# mine\n");
    await writeFile(join(dir, ".profile"), "# other\n");
    await writeProfileBlocks({ home: dir, platform: "linux", now: 1, shell: "/bin/bash" });
    expect(await readFile(join(dir, ".bash_login"), "utf8")).toContain("unset ANTHROPIC_API_KEY");
    expect(await readFile(join(dir, ".profile"), "utf8")).not.toContain("unset ANTHROPIC_API_KEY");
    expect(existsSync(join(dir, ".bash_profile"))).toBe(false);
    expect(await readFile(join(dir, ".bashrc"), "utf8")).toContain("unset ANTHROPIC_API_KEY");
  });

  it("creates .bash_profile only when no login file exists and bash is the login shell", async () => {
    const withBash = await home();
    await writeProfileBlocks({ home: withBash, platform: "linux", now: 1, shell: "/bin/bash" });
    expect(await readFile(join(withBash, ".bash_profile"), "utf8")).toContain("unset ANTHROPIC_API_KEY");
    const withZsh = await home();
    await writeProfileBlocks({ home: withZsh, platform: "linux", now: 1, shell: "/bin/zsh" });
    expect(existsSync(join(withZsh, ".bash_profile"))).toBe(false);
  });

  it("removes the block from every file it was written to", async () => {
    const dir = await home();
    await writeFile(join(dir, ".profile"), "# keep\n");
    await writeProfileBlocks({ home: dir, platform: "linux", now: 1, shell: "/bin/bash" });
    await removeProfileBlocks({ home: dir, platform: "linux" });
    for (const name of [".zshenv", ".zshrc", ".bashrc", ".bash_profile", ".profile"]) {
      if (existsSync(join(dir, name))) expect(await readFile(join(dir, name), "utf8"), name).not.toContain("unset ANTHROPIC_API_KEY");
    }
    expect(await readFile(join(dir, ".profile"), "utf8")).toBe("# keep\n");
  });
});

// Real shells: the variable is set when the shell starts, the user's own profile exports it again, and the block
// that comes after must win.
const hasShell = (path: string) => existsSync(path);
const askShell = (shell: string, args: string[], dir: string) =>
  execFileSync("/usr/bin/env", ["-i", `HOME=${dir}`, "PATH=/usr/bin:/bin", "ANTHROPIC_API_KEY=from-daemon", "OPENAI_BASE_URL=http://x", shell, ...args, 'echo "[${ANTHROPIC_API_KEY-unset}][${OPENAI_BASE_URL-unset}]"'], { encoding: "utf8" }).trim().split("\n").at(-1);

describe.skipIf(!hasShell("/bin/bash"))("a real bash", () => {
  it("login shell: the unset block in the login file wins over an export before it", async () => {
    const dir = await home();
    await writeFile(join(dir, ".bash_profile"), "export ANTHROPIC_API_KEY=from-profile\n");
    await writeProfileBlocks({ home: dir, platform: "linux", now: 1, shell: "/bin/bash" });
    expect(askShell("/bin/bash", ["-lc"], dir)).toBe("[unset][unset]");
  });

  it("interactive non-login shell: .bashrc", async () => {
    const dir = await home();
    await writeFile(join(dir, ".bashrc"), "export ANTHROPIC_API_KEY=from-rc\n");
    await writeProfileBlocks({ home: dir, platform: "linux", now: 1, shell: "/bin/bash" });
    expect(askShell("/bin/bash", ["-ic"], dir)).toBe("[unset][unset]");
  });
});

describe.skipIf(!hasShell("/bin/zsh"))("a real zsh", () => {
  it("login, interactive and plain shells all see the variables unset", async () => {
    const dir = await home();
    await writeFile(join(dir, ".zshrc"), "export ANTHROPIC_API_KEY=from-rc\n");
    await writeProfileBlocks({ home: dir, platform: "darwin", now: 1, shell: "/bin/zsh" });
    for (const args of [["-lc"], ["-ic"], ["-c"]]) expect(askShell("/bin/zsh", args, dir), args.join()).toBe("[unset][unset]");
  });
});

describe(".zlogin", () => {
  it("gets the block when it exists, and is never created", async () => {
    const withIt = await home();
    await writeFile(join(withIt, ".zlogin"), "export ANTHROPIC_API_KEY=from-zlogin\n");
    await chmod(join(withIt, ".zlogin"), 0o600);
    await writeProfileBlocks({ home: withIt, platform: "darwin", now: 1, shell: "/bin/zsh" });
    expect(await readFile(join(withIt, ".zlogin"), "utf8")).toContain("unset ANTHROPIC_API_KEY");
    expect(await mode(join(withIt, ".zlogin"))).toBe(0o600);
    const without = await home();
    await writeProfileBlocks({ home: without, platform: "darwin", now: 1, shell: "/bin/zsh" });
    expect(existsSync(join(without, ".zlogin"))).toBe(false);
  });

  it("is written through a link and cleaned on removal", async () => {
    const dir = await home();
    await writeFile(join(dir, "dot-zlogin"), "# keep\n");
    await symlink(join(dir, "dot-zlogin"), join(dir, ".zlogin"));
    await writeProfileBlocks({ home: dir, platform: "darwin", now: 1, shell: "/bin/zsh" });
    expect((await lstat(join(dir, ".zlogin"))).isSymbolicLink()).toBe(true);
    await removeProfileBlocks({ home: dir, platform: "darwin" });
    expect(await readFile(join(dir, "dot-zlogin"), "utf8")).toBe("# keep\n");
  });
});

describe.skipIf(!hasShell("/bin/zsh"))("a real interactive login zsh", () => {
  it("sees the variables unset although .zlogin, read after .zshrc, exports them", async () => {
    const dir = await home();
    await writeFile(join(dir, ".zshrc"), "export ANTHROPIC_API_KEY=from-rc\n");
    await writeFile(join(dir, ".zlogin"), "export ANTHROPIC_API_KEY=from-zlogin\nexport OPENAI_BASE_URL=http://zlogin\n");
    await writeProfileBlocks({ home: dir, platform: "darwin", now: 1, shell: "/bin/zsh" });
    expect(askShell("/bin/zsh", ["-l", "-i", "-c"], dir)).toBe("[unset][unset]");
  });
});

describe("recorder wrapper in real shells", () => {
  const { execFileSync, spawnSync } = require("node:child_process") as typeof import("node:child_process"); // eslint-disable-line @typescript-eslint/no-require-imports
  const fs = require("node:fs") as typeof import("node:fs"); // eslint-disable-line @typescript-eslint/no-require-imports
  const os = require("node:os") as typeof import("node:os"); // eslint-disable-line @typescript-eslint/no-require-imports
  const path = require("node:path") as typeof import("node:path"); // eslint-disable-line @typescript-eslint/no-require-imports
  const have = (sh: string) => spawnSync("which", [sh]).status === 0;

  function scratch() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pam-sh-"));
    // A stand-in tool that prints what the wrapper gave it.
    fs.mkdirSync(path.join(dir, "bin"));
    fs.writeFileSync(path.join(dir, "bin", "claude"), '#!/bin/sh\necho "tool: proxy=$HTTPS_PROXY ca=$NODE_EXTRA_CA_CERTS args=$*"\n', { mode: 0o755 });
    const block = profileBlock("posix", { port: 18463, tools: [{ tool: "claude", env: { HTTPS_PROXY: "http://127.0.0.1:18463", NODE_EXTRA_CA_CERTS: "/tmp/it's a path/ca.pem" } }] });
    fs.writeFileSync(path.join(dir, "block.sh"), block);
    return dir;
  }
  const run = (sh: string, flags: string[], dir: string, script: string) =>
    spawnSync(sh, [...flags, "-c", script], { env: { PATH: `${dir}/bin:/usr/bin:/bin`, HOME: dir, ZDOTDIR: dir }, encoding: "utf8" });

  for (const [sh, flags] of [["zsh", ["-i"]], ["bash", ["-i"]], ["bash", []], ["sh", []]] as [string, string[]][]) {
    const label = `${sh}${flags.length ? " -i" : ""}`;
    it.skipIf(!have(sh))(`${label}: the tool runs with the proxy variables, and its other arguments pass`, () => {
      const dir = scratch();
      const out = run(sh, flags, dir, `. ${dir}/block.sh; claude --version`);
      expect(out.stdout).toContain("tool: proxy=http://127.0.0.1:18463 ca=/tmp/it's a path/ca.pem args=--version");
      expect(execFileSync("sh", ["-c", "echo ok"]).toString()).toBe("ok\n");
    });
    it.skipIf(!have(sh))(`${label}: a user's alias for the tool is left alone, and the file still loads to its end`, () => {
      const dir = scratch();
      const out = run(sh, flags, dir, `alias claude='echo ALIAS-RAN'\n. ${dir}/block.sh\necho after-block`);
      expect(out.stderr).not.toMatch(/syntax error|parse error|defining function based on alias/i);
      expect(out.stdout).toContain("after-block");
      // The alias wins in an interactive shell; this session is not recorded (a known limit).
      expect(out.stdout).not.toContain("tool: proxy=http://127.0.0.1:18463");
    });
  }
});
