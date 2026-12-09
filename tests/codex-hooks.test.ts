import { mkdtemp, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { migrateCodexHooks, type HooksList } from "../server/codex-hooks";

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
