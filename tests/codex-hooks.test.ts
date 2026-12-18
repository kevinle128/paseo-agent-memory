import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { codexHookCommand, createHooksList, migrateCodexHooks, removeMovedHooks, settleCodexHooks, stripConfig, type HooksList } from "../server/codex-hooks";

const SNAKE: Record<string, string> = { SessionStart: "session_start", UserPromptSubmit: "user_prompt_submit" };

async function setup(files: { config?: string; hooks?: unknown; saved?: boolean }) {
  const home = await mkdtemp(join(tmpdir(), "pam-codex-hooks-"));
  const codexDir = join(home, ".codex");
  await mkdir(codexDir, { recursive: true });
  if (files.config !== undefined) await writeFile(join(codexDir, "config.toml"), files.config);
  if (files.hooks !== undefined) await writeFile(join(codexDir, "hooks.json"), JSON.stringify(files.hooks, null, 2) + "\n");
  if (files.saved) {
    await mkdir(join(home, ".agent-memory"), { recursive: true });
    await writeFile(join(home, ".agent-memory", "codex-hooks.block"), "x\n");
    await writeFile(join(home, ".agent-memory", "codex-trust.block"), "y\n");
  }
  const command = `${join(home, ".agent-memory", "hook.sh")} codex`;
  return { home, codexDir, command };
}

/** Plays Codex: lists the hooks of hooks.json (and of config.toml) the way hooks/list names them. */
function fakeList(codexDir: string, command: string, behaviour: "ok" | "errors" | "no_answer" | "no_codex" = "ok"): HooksList {
  return vi.fn(async () => {
    if (behaviour === "no_codex") return "no_codex" as const;
    if (behaviour === "no_answer") return "no_answer" as const;
    const hooks: { key: string; hash: string; command: string }[] = [];
    try {
      const json = JSON.parse(await readFile(join(codexDir, "hooks.json"), "utf8")) as { hooks?: Record<string, { hooks: { command: string }[] }[]> };
      for (const [event, groups] of Object.entries(json.hooks ?? {})) {
        groups.forEach((group, i) => group.hooks.forEach((h, j) => hooks.push({ key: `${join(codexDir, "hooks.json")}:${SNAKE[event] ?? event}:${i}:${j}`, hash: `sha256:${"ab".repeat(32)}`, command: h.command })));
      }
    } catch {
      // No hooks.json: nothing to list.
    }
    return { errors: behaviour === "errors" ? 1 : 0, hooks: hooks.filter((h) => h.command === command) };
  });
}

const userHook = (name: string) => ({ hooks: [{ type: "command", command: `echo ${name}`, timeout: 3 }] });
const userHooksJson = () => ({
  hooks: {
    Interrupt: [userHook("interrupt")],
    SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "echo user-start", timeout: 3 }] }],
  },
});

/** The shape the proxy installer leaves (hooks block, trust block, a table of another tool in between). */
const oldConfig = (codexDir: string, command: string) => `model = "gpt-6.2-sol"
notify = ["x"]

[[hooks.SessionStart]]
# >>> agent-memory hooks >>>
# Managed by the Agent-Memory installer. Remove it with --uninstall.

matcher = "startup|resume|clear|fork"

[[hooks.SessionStart.hooks]]
type = "command"
command = "${command}"
timeout = 5

[[hooks.UserPromptSubmit]]
[[hooks.UserPromptSubmit.hooks]]
type = "command"
command = "${command}"
timeout = 5

[hooks.state]

# <<< agent-memory hooks <<<
# >>> agent-memory hook trust >>>
# Hook trust, as computed by Codex (hooks/list). Install again after a hook change.
[hooks.state."${codexDir}/config.toml:session_start:0:0"]
trusted_hash = "sha256:aaaa"

[hooks.state."${codexDir}/config.toml:user_prompt_submit:0:0"]
trusted_hash = "sha256:bbbb"

[hooks.state."${codexDir}/hooks.json:interrupt:0:0"]
enabled = true
trusted_hash = "sha256:cccc"

# <<< agent-memory hook trust <<<
[projects."/work/app"]
trust_level = "trusted"
`;

describe("migrateCodexHooks", () => {
  it("moves the Agent-Memory hooks from config.toml into hooks.json and trusts them by what Codex lists", async () => {
    const { home, codexDir, command } = await setup({ config: "", hooks: userHooksJson(), saved: true });
    await writeFile(join(codexDir, "config.toml"), oldConfig(codexDir, command));
    const list = fakeList(codexDir, command);

    const outcome = await migrateCodexHooks({ home, codexDir, command, list, now: 1_800_000_000_000 });

    expect(outcome).toBe("migrated");
    const config = await readFile(join(codexDir, "config.toml"), "utf8");
    expect(config).not.toContain("hook.sh");
    expect(config).not.toContain("agent-memory hooks");
    expect(config).not.toContain("agent-memory hook trust");
    expect(config).not.toContain("config.toml:session_start");
    expect(config).not.toContain("config.toml:user_prompt_submit");
    // What belongs to the user stays.
    expect(config).toContain('model = "gpt-6.2-sol"');
    expect(config).toContain('[hooks.state."' + codexDir + '/hooks.json:interrupt:0:0"]');
    expect(config).toContain('trusted_hash = "sha256:cccc"');
    expect(config).toContain('[projects."/work/app"]');
    // The new trust entries use the keys Codex gave for hooks.json, appended after the user's groups.
    expect(config).toContain(`[hooks.state."${codexDir}/hooks.json:session_start:1:0"]`);
    expect(config).toContain(`[hooks.state."${codexDir}/hooks.json:user_prompt_submit:0:0"]`);
    expect(config).toContain(`trusted_hash = "sha256:${"ab".repeat(32)}"`);

    const json = JSON.parse(await readFile(join(codexDir, "hooks.json"), "utf8")) as { hooks: Record<string, { matcher?: string; hooks: { command: string; timeout: number }[] }[]> };
    expect(json.hooks.Interrupt).toEqual(userHooksJson().hooks.Interrupt);
    expect(json.hooks.SessionStart[0]).toEqual(userHooksJson().hooks.SessionStart[0]);
    expect(json.hooks.SessionStart[1]).toEqual({ matcher: "startup|resume|clear|fork", hooks: [{ type: "command", command, timeout: 5 }] });
    expect(json.hooks.UserPromptSubmit).toEqual([{ hooks: [{ type: "command", command, timeout: 5 }] }]);

    // The proxy installer's saved copies would make its next run stop; they go with the blocks.
    expect(await readdir(join(home, ".agent-memory"))).toEqual([]);
  });

  it("changes nothing on the second run, and does not start Codex for it", async () => {
    const { home, codexDir, command } = await setup({ hooks: userHooksJson() });
    await writeFile(join(codexDir, "config.toml"), oldConfig(codexDir, command));
    const list = fakeList(codexDir, command);
    await migrateCodexHooks({ home, codexDir, command, list, now: 1 });
    const config = await readFile(join(codexDir, "config.toml"), "utf8");
    const json = await readFile(join(codexDir, "hooks.json"), "utf8");
    const calls = (list as ReturnType<typeof vi.fn>).mock.calls.length;

    const outcome = await migrateCodexHooks({ home, codexDir, command, list, now: 2 });

    expect(outcome).toBe("unchanged");
    expect(await readFile(join(codexDir, "config.toml"), "utf8")).toBe(config);
    expect(await readFile(join(codexDir, "hooks.json"), "utf8")).toBe(json);
    expect((list as ReturnType<typeof vi.fn>).mock.calls.length).toBe(calls);
    expect((await readdir(codexDir)).filter((n) => n.includes("backup"))).toHaveLength(2);
  });

  it("removes what the proxy installer writes again after the plugin migrated", async () => {
    const { home, codexDir, command } = await setup({ hooks: userHooksJson() });
    await writeFile(join(codexDir, "config.toml"), oldConfig(codexDir, command));
    const list = fakeList(codexDir, command);
    await migrateCodexHooks({ home, codexDir, command, list, now: 1 });
    const jsonBefore = await readFile(join(codexDir, "hooks.json"), "utf8");
    await writeFile(join(codexDir, "config.toml"), (await readFile(join(codexDir, "config.toml"), "utf8")) + "\n" + oldConfig(codexDir, command).split("[projects")[0]!.split('model = "gpt-6.2-sol"\nnotify = ["x"]\n')[1]);

    const outcome = await migrateCodexHooks({ home, codexDir, command, list, now: 3 });

    expect(outcome).toBe("migrated");
    expect(await readFile(join(codexDir, "config.toml"), "utf8")).not.toContain("hook.sh");
    // hooks.json already had the two groups: no second copy, so the hook does not run twice.
    expect(await readFile(join(codexDir, "hooks.json"), "utf8")).toBe(jsonBefore);
  });

  it("keeps an empty [hooks.state] table that is not part of the installer's block", async () => {
    const { home, codexDir, command } = await setup({});
    await writeFile(join(codexDir, "config.toml"), `  [hooks.state]\n\n${oldConfig(codexDir, command)}`);
    await migrateCodexHooks({ home, codexDir, command, list: fakeList(codexDir, command), now: 1 });
    expect(await readFile(join(codexDir, "config.toml"), "utf8")).toContain("  [hooks.state]");
  });

  it("keeps a user hook of the same event that is in config.toml", async () => {
    const { home, codexDir, command } = await setup({});
    const config = `[[hooks.SessionStart]]
[[hooks.SessionStart.hooks]]
type = "command"
command = "echo mine"
timeout = 2

${oldConfig(codexDir, command).split("\n").slice(3).join("\n")}`;
    await writeFile(join(codexDir, "config.toml"), config);

    await migrateCodexHooks({ home, codexDir, command, list: fakeList(codexDir, command), now: 1 });

    const after = await readFile(join(codexDir, "config.toml"), "utf8");
    expect(after).toContain('command = "echo mine"');
    expect(after).not.toContain("hook.sh");
  });

  it("puts the files back when Codex reports an error in the result", async () => {
    const { home, codexDir, command } = await setup({ hooks: userHooksJson() });
    await writeFile(join(codexDir, "config.toml"), oldConfig(codexDir, command));
    const configBefore = await readFile(join(codexDir, "config.toml"), "utf8");
    const jsonBefore = await readFile(join(codexDir, "hooks.json"), "utf8");

    const outcome = await migrateCodexHooks({ home, codexDir, command, list: fakeList(codexDir, command, "errors"), now: 1 });

    expect(outcome).toBe("failed");
    expect(await readFile(join(codexDir, "config.toml"), "utf8")).toBe(configBefore);
    expect(await readFile(join(codexDir, "hooks.json"), "utf8")).toBe(jsonBefore);
  });

  it("puts the files back when Codex starts but gives no answer", async () => {
    const { home, codexDir, command } = await setup({});
    await writeFile(join(codexDir, "config.toml"), oldConfig(codexDir, command));
    const configBefore = await readFile(join(codexDir, "config.toml"), "utf8");

    const outcome = await migrateCodexHooks({ home, codexDir, command, list: fakeList(codexDir, command, "no_answer"), now: 1 });

    expect(outcome).toBe("failed");
    expect(await readFile(join(codexDir, "config.toml"), "utf8")).toBe(configBefore);
    await expect(stat(join(codexDir, "hooks.json"))).rejects.toThrow();
  });

  it("moves the hooks without trust when there is no codex command (the person trusts them in /hooks)", async () => {
    const { home, codexDir, command } = await setup({});
    await writeFile(join(codexDir, "config.toml"), oldConfig(codexDir, command));

    const outcome = await migrateCodexHooks({ home, codexDir, command, list: fakeList(codexDir, command, "no_codex"), now: 1 });

    expect(outcome).toBe("untrusted");
    expect(await readFile(join(codexDir, "config.toml"), "utf8")).not.toContain("hook.sh");
    expect(await readFile(join(codexDir, "hooks.json"), "utf8")).toContain("hook.sh");
  });

  it("does nothing when the person never installed the hooks", async () => {
    const { home, codexDir, command } = await setup({ config: 'model = "x"\n', hooks: userHooksJson() });
    const list = fakeList(codexDir, command);
    const json = await readFile(join(codexDir, "hooks.json"), "utf8");

    expect(await migrateCodexHooks({ home, codexDir, command, list, now: 1 })).toBe("none");
    expect(await readFile(join(codexDir, "hooks.json"), "utf8")).toBe(json);
    expect(await readFile(join(codexDir, "config.toml"), "utf8")).toBe('model = "x"\n');
    expect(list).not.toHaveBeenCalled();
  });

  it("leaves a hooks.json it cannot read alone", async () => {
    const { home, codexDir, command } = await setup({});
    await writeFile(join(codexDir, "hooks.json"), "{ not json");
    await writeFile(join(codexDir, "config.toml"), oldConfig(codexDir, command));
    const configBefore = await readFile(join(codexDir, "config.toml"), "utf8");

    const outcome = await migrateCodexHooks({ home, codexDir, command, list: fakeList(codexDir, command), now: 1 });

    expect(outcome).toBe("failed");
    expect(await readFile(join(codexDir, "hooks.json"), "utf8")).toBe("{ not json");
    expect(await readFile(join(codexDir, "config.toml"), "utf8")).toBe(configBefore);
  });
});

// ---------------------------------------------------------------------------------------------------
// The state of a person's own hook, the command on Windows, the removal, and what Codex says at the end.

const OURS = "/home/u/.agent-memory/hook.sh codex";
const HOME_CONFIG = "/home/u/.codex/config.toml";
const hookTable = (event: string, command: string, group = true) => `${group ? `[[hooks.${event}]]\n` : ""}[[hooks.${event}.hooks]]\ntype = "command"\ncommand = "${command}"\ntimeout = 5\n`;
const state = (file: string, event: string, g: number, h: number, body: string) => `[hooks.state."/home/u/.codex/${file}:${event}:${g}:${h}"]\n${body}\n`;

describe("stripConfig keeps the state of a person's own hook", () => {
  const mine = 'enabled = false\ntrusted_hash = "sha256:mine"';
  const ours = 'trusted_hash = "sha256:ours"';

  it("ours first: the personal hook moves up and keeps both values under its new key", () => {
    const text = `${hookTable("SessionStart", OURS)}\n${hookTable("SessionStart", "echo mine")}\n${state("config.toml", "session_start", 0, 0, ours)}\n${state("config.toml", "session_start", 1, 0, mine)}`;
    const out = stripConfig(text, OURS, HOME_CONFIG);
    expect(out.found).toBe(1);
    expect(out.text).not.toContain("ours");
    expect(out.text).toContain('[hooks.state."/home/u/.codex/config.toml:session_start:0:0"]\nenabled = false\ntrusted_hash = "sha256:mine"');
    expect(out.text).not.toContain("session_start:1:0");
  });

  it("ours in the middle and last: each personal hook keeps its own state", () => {
    const text = [
      hookTable("SessionStart", "echo a"),
      hookTable("SessionStart", OURS),
      hookTable("SessionStart", "echo b"),
      state("config.toml", "session_start", 0, 0, 'trusted_hash = "sha256:a"'),
      state("config.toml", "session_start", 1, 0, ours),
      state("config.toml", "session_start", 2, 0, 'trusted_hash = "sha256:b"'),
    ].join("\n");
    const out = stripConfig(text, OURS, HOME_CONFIG).text;
    expect(out).toContain('session_start:0:0"]\ntrusted_hash = "sha256:a"');
    expect(out).toContain('session_start:1:0"]\ntrusted_hash = "sha256:b"');
    expect(out).not.toContain("sha256:ours");
    const last = [hookTable("SessionStart", "echo a"), hookTable("SessionStart", OURS), state("config.toml", "session_start", 0, 0, 'trusted_hash = "sha256:a"'), state("config.toml", "session_start", 1, 0, ours)].join("\n");
    expect(stripConfig(last, OURS, HOME_CONFIG).text).toContain('session_start:0:0"]\ntrusted_hash = "sha256:a"');
    expect(stripConfig(last, OURS, HOME_CONFIG).text).not.toContain("sha256:ours");
  });

  it("ours and a personal hook in one group: the personal hook's index inside the group follows", () => {
    const text = `[[hooks.UserPromptSubmit]]\n${hookTable("UserPromptSubmit", OURS, false)}${hookTable("UserPromptSubmit", "echo mine", false)}\n${state("config.toml", "user_prompt_submit", 0, 1, mine)}`;
    const out = stripConfig(text, OURS, HOME_CONFIG).text;
    expect(out).toContain('user_prompt_submit:0:0"]\nenabled = false');
    expect(out).toContain('command = "echo mine"');
  });

  it("leaves the state of another event, of another file and of a hook it did not touch as it is", () => {
    const text = [hookTable("SessionStart", OURS), state("config.toml", "user_prompt_submit", 0, 0, mine), state("hooks.json", "session_start", 0, 0, mine), state("config.toml", "session_start", 5, 0, mine)].join("\n");
    const out = stripConfig(text, OURS, HOME_CONFIG).text;
    expect(out).toContain('config.toml:user_prompt_submit:0:0"]');
    expect(out).toContain('hooks.json:session_start:0:0"]');
    expect(out).toContain('config.toml:session_start:5:0"]');
  });

  it("leaves the trust tables of another directory's config.toml with the same event and indexes as they are", () => {
    const other = (g: number, body: string) => `[hooks.state."/work/project/.codex/config.toml:session_start:${g}:0"]\n${body}\n`;
    const text = [hookTable("SessionStart", OURS), hookTable("SessionStart", "echo mine"), state("config.toml", "session_start", 0, 0, ours), state("config.toml", "session_start", 1, 0, mine), other(0, 'trusted_hash = "sha256:project0"'), other(1, "enabled = false")].join("\n");
    const out = stripConfig(text, OURS, HOME_CONFIG).text;
    expect(out).toContain('[hooks.state."/home/u/.codex/config.toml:session_start:0:0"]\nenabled = false\ntrusted_hash = "sha256:mine"');
    expect(out).toContain('[hooks.state."/work/project/.codex/config.toml:session_start:0:0"]\ntrusted_hash = "sha256:project0"');
    expect(out).toContain('[hooks.state."/work/project/.codex/config.toml:session_start:1:0"]\nenabled = false');
  });

  it("follows a key in a literal string and a Windows path with doubled backslashes", () => {
    const text = [hookTable("SessionStart", OURS), hookTable("SessionStart", "echo mine"), "[hooks.state.'C:\\Users\\u\\.codex\\config.toml:session_start:1:0']\nenabled = false", "", '[hooks.state."C:\\\\Users\\\\u\\\\.codex\\\\config.toml:session_start:0:0"]\ntrusted_hash = "sha256:ours"'].join("\n");
    const out = stripConfig(text, OURS, "C:\\Users\\u\\.codex\\config.toml").text;
    expect(out).toContain("[hooks.state.'C:\\Users\\u\\.codex\\config.toml:session_start:0:0']\nenabled = false");
    expect(out).not.toContain("sha256:ours");
  });
});

describe("the hook command on Windows", () => {
  it("is the launcher's Windows path as the installer writes it, quoted only when the path needs it", () => {
    expect(codexHookCommand("C:\\Users\\dale", "win32")).toBe("C:\\Users\\dale\\.agent-memory\\hook-codex.cmd codex");
    expect(codexHookCommand("C:\\Users\\Nguyễn Đức", "win32")).toBe('"C:\\Users\\Nguyễn Đức\\.agent-memory\\hook-codex.cmd" codex');
    expect(codexHookCommand("/home/u", "linux")).toBe("/home/u/.agent-memory/hook.sh codex");
    expect(codexHookCommand("/home/my user", "linux")).toBe('"/home/my user/.agent-memory/hook.sh" codex');
  });

  it("the move writes it into hooks.json with the 20 s the installer gives it, and the removal finds it again", async () => {
    const { home, codexDir } = await setup({});
    const command = codexHookCommand("C:\\Users\\dale", "win32");
    await writeFile(join(codexDir, "config.toml"), oldConfig(codexDir, command.replace(/\\/g, "\\\\")));
    const config = (await readFile(join(codexDir, "config.toml"), "utf8")).replace(/command = "[^"]*"/g, `command = "${command.replace(/\\/g, "\\\\")}"`);
    await writeFile(join(codexDir, "config.toml"), config);
    expect(await migrateCodexHooks({ home, codexDir, command, list: fakeList(codexDir, command, "no_codex"), now: 1 })).toBe("untrusted");
    const json = JSON.parse(await readFile(join(codexDir, "hooks.json"), "utf8")) as { hooks: Record<string, { hooks: { command: string; timeout: number }[] }[]> };
    expect(json.hooks.SessionStart![0]!.hooks[0]).toMatchObject({ command, timeout: 20 });
    expect(json.hooks.UserPromptSubmit![0]!.hooks[0]).toMatchObject({ command, timeout: 20 });
    expect(await readFile(join(codexDir, "config.toml"), "utf8")).not.toContain("hook-codex.cmd");
    await removeMovedHooks({ codexDir, command, now: 2 });
    await expect(stat(join(codexDir, "hooks.json"))).rejects.toThrow();
  });
});

describe("createHooksList on Windows", () => {
  it("starts a .cmd shim through a shell with the path quoted, and ends its whole tree", async () => {
    const starts: { file: string; args: string[]; opts: Record<string, unknown> }[] = [];
    const spawnFake = ((file: string, args: string[], opts: Record<string, unknown>) => {
      starts.push({ file, args, opts });
      const child = Object.assign(new EventEmitter(), { pid: 77, stdin: Object.assign(new EventEmitter(), { write() { queueMicrotask(() => child.stdout.emit("data", Buffer.from(`${JSON.stringify({ id: 2, result: { data: [{ errors: [], hooks: [] }] } })}\n`))); }, end() {} }), stdout: new EventEmitter(), kill: vi.fn() });
      return child;
    }) as never;
    const list = createHooksList({ codexBinary: async () => "C:\\Users\\Đ x\\codex.CMD", env: { SystemRoot: "C:\\Windows" }, cwd: "C:\\Users\\u", command: "x", platform: "win32", spawn: spawnFake });
    expect(await list()).toEqual({ errors: 0, hooks: [] });
    expect(starts[0]).toMatchObject({ file: '"C:\\Users\\Đ x\\codex.CMD" app-server', args: [], opts: { shell: true, windowsHide: true } });
    expect(starts[1]!.file).toMatch(/taskkill\.exe$/i);
    expect(starts[1]!.args).toEqual(["/PID", "77", "/T", "/F"]);
  });
});

/**
 * Plays Codex with trust: it lists the hooks of hooks.json and of config.toml with the key and the hash it would compute,
 * and calls a hook trusted only when config.toml holds a state table of that key with that hash.
 */
function trustingList(codexDir: string, command: string, options: { refuseTrust?: boolean; errors?: boolean } = {}): HooksList {
  const hashOf = (key: string) => `sha256:${createHash("sha256").update(`${key}\n${command}`).digest("hex")}`;
  return vi.fn(async () => {
    const config = await readFile(join(codexDir, "config.toml"), "utf8").catch(() => "");
    const hooks: { key: string; hash: string; command: string; status: string }[] = [];
    const add = (file: string, event: string, g: number, h: number, cmd: string) => {
      const key = `${join(codexDir, file)}:${SNAKE[event] ?? event}:${g}:${h}`;
      const table = new RegExp(`\\[hooks\\.state\\."${JSON.stringify(key).slice(1, -1).replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}"\\]\\n(?:[^\\[]*\\n)?trusted_hash = "([^"]*)"`).exec(config);
      hooks.push({ key, hash: hashOf(key), command: cmd, status: !options.refuseTrust && table?.[1] === hashOf(key) ? "trusted" : table ? "modified" : "untrusted" });
    };
    try {
      const json = JSON.parse(await readFile(join(codexDir, "hooks.json"), "utf8")) as { hooks?: Record<string, { hooks: { command: string }[] }[]> };
      for (const [event, groups] of Object.entries(json.hooks ?? {})) groups.forEach((group, g) => group.hooks.forEach((hook, h) => add("hooks.json", event, g, h, hook.command)));
    } catch {
      // No hooks.json.
    }
    for (const event of Object.keys(SNAKE)) {
      let g = -1;
      let h = -1;
      for (const line of config.split("\n")) {
        if (line.trim() === `[[hooks.${event}]]`) (g++, (h = -1));
        else if (line.trim() === `[[hooks.${event}.hooks]]`) h++;
        else if (g >= 0 && h >= 0 && /^command = /.test(line)) add("config.toml", event, g, h, JSON.parse(line.slice("command = ".length)) as string);
      }
    }
    return { errors: options.errors ? 1 : 0, hooks: hooks.filter((hook) => hook.command === command) };
  });
}

describe("settleCodexHooks", () => {
  const trusted = 'trusted_hash = "x"';
  it("says trusted only after Codex lists both hooks as trusted, and not from trust tables that belong to other hooks", async () => {
    const { home, codexDir, command } = await setup({ hooks: userHooksJson() });
    // Unrelated trust tables of hooks.json (the person's own) are not proof for ours.
    await writeFile(join(codexDir, "config.toml"), `${oldConfig(codexDir, command)}\n[hooks.state."${codexDir}/hooks.json:session_start:0:0"]\n${trusted}\n[hooks.state."${codexDir}/hooks.json:user_prompt_submit:5:0"]\n${trusted}\n`);
    expect(await settleCodexHooks({ home, codexDir, command, list: trustingList(codexDir, command), now: 1 })).toBe("trusted");
    const config = await readFile(join(codexDir, "config.toml"), "utf8");
    expect(config).toContain(`hooks.json:session_start:1:0"]`);
    expect(config).toContain(`hooks.json:user_prompt_submit:0:0"]`);
  });

  it("is untrusted when Codex does not trust the hooks, whatever the files say", async () => {
    const { home, codexDir, command } = await setup({ hooks: userHooksJson() });
    await writeFile(join(codexDir, "config.toml"), oldConfig(codexDir, command));
    expect(await settleCodexHooks({ home, codexDir, command, list: trustingList(codexDir, command, { refuseTrust: true }), now: 1 })).toBe("untrusted");
  });

  it("is untrusted when one of the two hooks is missing from what Codex lists", async () => {
    const { home, codexDir, command } = await setup({ hooks: userHooksJson() });
    await writeFile(join(codexDir, "config.toml"), oldConfig(codexDir, command));
    const full = trustingList(codexDir, command);
    const list: HooksList = async () => {
      const answer = await full();
      return typeof answer === "string" ? answer : { ...answer, hooks: answer.hooks.filter((hook) => !hook.key.includes("user_prompt_submit")) };
    };
    expect(await settleCodexHooks({ home, codexDir, command, list, now: 1 })).toBe("untrusted");
  });

  it("trusts the current hash again when the hash changed (a stale trust table), and checks that Codex agrees", async () => {
    const { home, codexDir, command } = await setup({ hooks: userHooksJson() });
    await writeFile(join(codexDir, "config.toml"), oldConfig(codexDir, command));
    const list = trustingList(codexDir, command);
    expect(await settleCodexHooks({ home, codexDir, command, list, now: 1 })).toBe("trusted");
    const config = await readFile(join(codexDir, "config.toml"), "utf8");
    await writeFile(join(codexDir, "config.toml"), config.replace(/trusted_hash = "sha256:[0-9a-f]{64}"/g, 'trusted_hash = "sha256:stale"'));
    expect(await settleCodexHooks({ home, codexDir, command, list, now: 2 })).toBe("trusted");
    expect(await readFile(join(codexDir, "config.toml"), "utf8")).not.toContain("sha256:stale");
    expect(await settleCodexHooks({ home, codexDir, command, list: trustingList(codexDir, command, { refuseTrust: true }), now: 3 })).toBe("untrusted");
  });

  it("after a failed move and a restore, the restored hooks count only when Codex trusts them", async () => {
    const { home, codexDir, command } = await setup({ hooks: userHooksJson() });
    await writeFile(join(codexDir, "config.toml"), oldConfig(codexDir, command));
    let calls = 0;
    const real = trustingList(codexDir, command);
    // The first answer (during the move) is an error; the files are restored; the answer after that is a real one.
    const list: HooksList = async () => (calls++ === 0 ? { errors: 1, hooks: [] } : real());
    expect(await settleCodexHooks({ home, codexDir, command, list, now: 1 })).toBe("trusted");
    expect(await readFile(join(codexDir, "config.toml"), "utf8")).toContain("hook.sh");
    const again = await setup({ hooks: userHooksJson() });
    await writeFile(join(again.codexDir, "config.toml"), oldConfig(again.codexDir, again.command));
    expect(await settleCodexHooks({ home: again.home, codexDir: again.codexDir, command: again.command, list: trustingList(again.codexDir, again.command, { errors: true }), now: 1 })).toBe("untrusted");
  });

  it("is none when the person has no Agent-Memory hook, and untrusted when there is no Codex or no answer", async () => {
    const none = await setup({ config: 'model = "x"\n', hooks: userHooksJson() });
    expect(await settleCodexHooks({ home: none.home, codexDir: none.codexDir, command: none.command, list: fakeList(none.codexDir, none.command), now: 1 })).toBe("none");
    for (const behaviour of ["no_codex", "no_answer"] as const) {
      const one = await setup({});
      await writeFile(join(one.codexDir, "config.toml"), oldConfig(one.codexDir, one.command));
      expect(await settleCodexHooks({ home: one.home, codexDir: one.codexDir, command: one.command, list: fakeList(one.codexDir, one.command, behaviour), now: 1 }), behaviour).toBe("untrusted");
    }
  });

  it("is untrusted, not trusted, when the files could not be put back after a failed move", async () => {
    const { home, codexDir, command } = await setup({});
    await writeFile(join(codexDir, "config.toml"), oldConfig(codexDir, command));
    // The answer is an error, so the move is undone; config.toml is a directory the second time, so the undo cannot write it.
    let calls = 0;
    const list: HooksList = async () => {
      calls++;
      await rm(join(codexDir, "config.toml"), { force: true });
      await mkdir(join(codexDir, "config.toml"));
      return { errors: 1, hooks: [] };
    };
    expect(await migrateCodexHooks({ home, codexDir, command, list, now: 1 })).toBe("restore_failed");
    expect(calls).toBe(1);
  });
});

describe("removeMovedHooks", () => {
  const mineState = 'enabled = false\ntrusted_hash = "sha256:mine"';

  async function moved() {
    const { home, codexDir, command } = await setup({
      hooks: { hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo mine-start", timeout: 3 }] }], UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo mine-prompt", timeout: 3 }] }] } },
    });
    await writeFile(join(codexDir, "config.toml"), `${oldConfig(codexDir, command)}\n[hooks.state."${codexDir}/hooks.json:session_start:0:0"]\n${mineState}\n`);
    const list = trustingList(codexDir, command);
    expect(await settleCodexHooks({ home, codexDir, command, list, now: 1 })).toBe("trusted");
    return { home, codexDir, command, list };
  }

  it("takes our entries and their trust out and leaves the person's hooks and their state", async () => {
    const { codexDir, command } = await moved();
    await removeMovedHooks({ codexDir, command, now: 2 });
    const json = JSON.parse(await readFile(join(codexDir, "hooks.json"), "utf8")) as { hooks: Record<string, unknown[]> };
    expect(JSON.stringify(json)).not.toContain("hook.sh");
    expect(json.hooks.SessionStart).toHaveLength(1);
    expect(json.hooks.UserPromptSubmit).toHaveLength(1);
    const config = await readFile(join(codexDir, "config.toml"), "utf8");
    expect(config).toContain(`hooks.json:session_start:0:0"]\n${mineState}`);
    expect(config).not.toContain("session_start:1:0");
    expect(config).not.toContain("user_prompt_submit:1:0");
    expect(config).toContain('model = "gpt-6.2-sol"');
    // The person's hooks are what Codex lists for hooks.json now, and a plugin start adds nothing back.
    expect(await migrateCodexHooks({ home: "/nowhere", codexDir, command, list: trustingList(codexDir, command), now: 3 })).toBe("none");
  });

  it("follows the person's hook to its new place when ours came first", async () => {
    const { codexDir, command } = await setup({});
    await writeFile(join(codexDir, "hooks.json"), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command, timeout: 5 }] }, { hooks: [{ type: "command", command: "echo mine", timeout: 3 }] }] } }));
    await writeFile(join(codexDir, "config.toml"), `[hooks.state."${codexDir}/hooks.json:session_start:0:0"]\ntrusted_hash = "sha256:ours"\n\n[hooks.state."${codexDir}/hooks.json:session_start:1:0"]\n${mineState}\n`);
    await removeMovedHooks({ codexDir, command, now: 2 });
    const config = await readFile(join(codexDir, "config.toml"), "utf8");
    expect(config).toContain(`hooks.json:session_start:0:0"]\n${mineState}`);
    expect(config).not.toContain("sha256:ours");
  });

  it("removes a hooks.json that held only our hooks, and leaves a file that held anything else", async () => {
    const own = (command: string) => [{ hooks: [{ type: "command", command, timeout: 5 }] }];
    const only = await setup({});
    await writeFile(join(only.codexDir, "hooks.json"), JSON.stringify({ hooks: { SessionStart: own(only.command), UserPromptSubmit: own(only.command) } }));
    await removeMovedHooks({ codexDir: only.codexDir, command: only.command, now: 2 });
    await expect(stat(join(only.codexDir, "hooks.json"))).rejects.toThrow();
    const other = await setup({});
    await writeFile(join(other.codexDir, "hooks.json"), JSON.stringify({ version: 1, hooks: { SessionStart: own(other.command) } }));
    await removeMovedHooks({ codexDir: other.codexDir, command: other.command, now: 2 });
    expect(JSON.parse(await readFile(join(other.codexDir, "hooks.json"), "utf8"))).toEqual({ version: 1, hooks: {} });
  });

  it("does nothing without hooks.json, or when none of the hooks is ours, and refuses a file it cannot read", async () => {
    const empty = await setup({});
    await removeMovedHooks({ codexDir: empty.codexDir, command: empty.command, now: 1 });
    const mine = await setup({ hooks: userHooksJson() });
    const before = await readFile(join(mine.codexDir, "hooks.json"), "utf8");
    await removeMovedHooks({ codexDir: mine.codexDir, command: mine.command, now: 1 });
    expect(await readFile(join(mine.codexDir, "hooks.json"), "utf8")).toBe(before);
    const broken = await setup({});
    await writeFile(join(broken.codexDir, "hooks.json"), "{ not json");
    await expect(removeMovedHooks({ codexDir: broken.codexDir, command: broken.command, now: 1 })).rejects.toThrow();
    expect(await readFile(join(broken.codexDir, "hooks.json"), "utf8")).toBe("{ not json");
  });
});
