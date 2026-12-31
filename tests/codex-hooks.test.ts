import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { changeCodexConfig, codexHookCommand, createHooksList, dropTrust, migrateCodexHooks, removeMovedHooks, setTrust, settleCodexHooks, stripConfig, type HooksList, type HooksListAnswer } from "../server/codex-hooks";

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

// ---------------------------------------------------------------------------------------------------
// One hooks.state key is one table, whatever its quote form is.

const NEW_HASH = `sha256:${"ab".repeat(32)}`;

/** Its own small TOML reader for the checks: the tables that are defined twice, and the names set twice in one table. */
function duplicates(toml: string): string[] {
  const escapes: Record<string, string> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", e: "\x1b" };
  const decode = (value: string) =>
    value.replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)/g, (all, e: string) => (e.length === 1 ? (escapes[e] ?? e) : parseInt(e.slice(1), 16) <= 0x10ffff ? String.fromCodePoint(parseInt(e.slice(1), 16)) : all));
  const part = /"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+)/g;
  const parts = (text: string) => [...text.matchAll(part)].map((m) => (m[1] !== undefined ? decode(m[1]) : (m[2] ?? m[3]!)));
  const seen = new Set<string>();
  const twice: string[] = [];
  let table = "";
  let elements = 0;
  const note = (id: string) => (seen.has(id) ? twice.push(id) : seen.add(id));
  for (const line of toml.split(/\r?\n/)) {
    const header = /^\s*\[(\[?)((?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\]"'#])+)\]\]?\s*(?:#.*)?$/.exec(line);
    const name = /^\s*("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)\s*=/.exec(line);
    if (header) {
      table = JSON.stringify(parts(header[2]!));
      if (header[1]) table += `#${elements++}`;
      else note(table);
    } else if (name) note(`${table} ${parts(name[1]!)[0]}`);
  }
  return twice;
}

const literalTable = (key: string) => `[hooks.state.'${key}']`;
const basicTable = (key: string) => `[hooks.state."${key.replace(/\\/g, "\\\\")}"]`;
const table = (header: string, ...lines: string[]) => `${[header, ...lines].join("\n")}\n\n`;
const PERSON = 'model = "gpt-6.2-sol"\n# my own note\n\n';
const PERSON_END = '[projects."/work/app"]\ntrust_level = "trusted"\n';

/** hooks.json with a hook of the person and both of ours, so ours are `session_start:1:0` and `user_prompt_submit:0:0`. */
const movedHooks = (command: string) => ({
  hooks: {
    ...userHooksJson().hooks,
    SessionStart: [...userHooksJson().hooks.SessionStart, { matcher: "startup|resume|clear|fork", hooks: [{ type: "command", command, timeout: 5 }] }],
    UserPromptSubmit: [{ hooks: [{ type: "command", command, timeout: 5 }] }],
  },
});

/** A home with both hooks moved, and the two keys Codex gives them. `spell` changes how the path is written. */
async function moved(spell: (path: string) => string = (path) => path) {
  const one = await setup({});
  await writeFile(join(one.codexDir, "hooks.json"), JSON.stringify(movedHooks(one.command), null, 2) + "\n");
  const file = spell(join(one.codexDir, "hooks.json"));
  const configFile = join(one.codexDir, "config.toml");
  return {
    ...one,
    configFile,
    session: `${file}:session_start:1:0`,
    prompt: `${file}:user_prompt_submit:0:0`,
    config: () => readFile(configFile, "utf8"),
    backups: async () => (await readdir(one.codexDir)).filter((name) => name.startsWith("config.toml.agent-memory-backup")),
  };
}

/** A home whose session hook has two tables: a literal one, then a basic one. */
async function doubled() {
  const home = await moved();
  const original =
    PERSON +
    table(literalTable(home.session), "enabled = false", 'trusted_hash = "sha256:old"') +
    table(basicTable(home.prompt), 'trusted_hash = "sha256:prompt"') +
    table(basicTable(home.session), 'trusted_hash = "sha256:dup"') +
    PERSON_END;
  await writeFile(home.configFile, original);
  return { ...home, original };
}

const listOf = (command: string, keys: string[], status = (_key: string) => "untrusted"): HooksList =>
  vi.fn(async () => ({ errors: 0, hooks: keys.map((key) => ({ key, hash: NEW_HASH, command, status: status(key) })) }));
const count = (text: string, part: string) => text.split(part).length - 1;

/** The one-table result of the doubled file: the person's values and lines stay. */
async function expectRepaired(home: Awaited<ReturnType<typeof doubled>>) {
  const config = await home.config();
  expect(duplicates(config)).toEqual([]);
  expect(count(config, ":session_start:1:0")).toBe(1);
  expect(config).toContain(`${literalTable(home.session)}\nenabled = false\ntrusted_hash = `);
  expect(config).toContain(PERSON);
  expect(config).toContain(PERSON_END);
}

const REFUSALS: HooksListAnswer[] = [{ errors: 1, hooks: [] }, "no_answer"];

describe("one hooks.state key is one table", () => {
  const WINDOWS = "C:\\Users\\u\\.codex\\hooks.json";
  const session = `${WINDOWS}:session_start:1:0`;
  const prompt = `${WINDOWS}:user_prompt_submit:0:0`;

  it("leaves a healthy file with literal keys as it is", async () => {
    const home = await moved();
    const original = PERSON + table(literalTable(session), `trusted_hash = "${NEW_HASH}"`) + table(literalTable(prompt), `trusted_hash = "${NEW_HASH}"`);
    await writeFile(home.configFile, original);

    const outcome = await migrateCodexHooks({ ...home, list: listOf(home.command, [session, prompt]), now: 1 });

    expect(outcome).toBe("unchanged");
    expect(await home.config()).toBe(original);
    expect(await home.backups()).toEqual([]);
  });

  it("puts the new hash of an untrusted hook into its literal table", async () => {
    const home = await moved();
    await writeFile(home.configFile, PERSON + table(literalTable(session), "enabled = true", 'trusted_hash = "sha256:old"') + table(literalTable(prompt), `trusted_hash = "${NEW_HASH}"`));

    await settleCodexHooks({ ...home, list: listOf(home.command, [session, prompt], (key) => (key === session ? "modified" : "trusted")), now: 1 });

    const config = await home.config();
    expect(duplicates(config)).toEqual([]);
    expect(config).toContain(`${literalTable(session)}\nenabled = true\ntrusted_hash = "${NEW_HASH}"`);
    expect(count(config, "session_start")).toBe(1);
  });

  it("finds a header with a trailing comment and CRLF line ends, and keeps the line ends", async () => {
    const home = await moved();
    const original = (PERSON + table(`${basicTable(session)} # note`, "enabled = true", 'trusted_hash = "sha256:old"') + table(basicTable(prompt), `trusted_hash = "${NEW_HASH}"`)).replace(/\n/g, "\r\n");
    await writeFile(home.configFile, original);

    await settleCodexHooks({ ...home, list: listOf(home.command, [session, prompt], (key) => (key === session ? "modified" : "trusted")), now: 1 });

    const config = await home.config();
    expect(duplicates(config)).toEqual([]);
    expect(config).toBe(original.replace("sha256:old", NEW_HASH));
  });

  it("finds the table of a key that has a bracket in its path", async () => {
    const home = await moved();
    const inBrackets = "C:\\Users\\u [1]\\.codex\\hooks.json";
    const keys = [`${inBrackets}:session_start:1:0`, `${inBrackets}:user_prompt_submit:0:0`];
    await writeFile(home.configFile, keys.map((key) => table(literalTable(key), 'trusted_hash = "sha256:old"')).join(""));

    await settleCodexHooks({ ...home, list: listOf(home.command, keys), now: 1 });

    const config = await home.config();
    expect(duplicates(config)).toEqual([]);
    expect(count(config, "[hooks.state")).toBe(2);
    expect(count(config, NEW_HASH)).toBe(2);
  });

  it("repairs a doubled file, backs up the original, and changes nothing on the next run", async () => {
    const home = await doubled();
    const list = fakeList(home.codexDir, home.command);

    expect(await migrateCodexHooks({ ...home, list, now: 1 })).toBe("migrated");

    await expectRepaired(home);
    const backups = await home.backups();
    expect(backups).toHaveLength(1);
    expect(await readFile(join(home.codexDir, backups[0]!), "utf8")).toBe(home.original);
    const repaired = await home.config();
    expect(await migrateCodexHooks({ ...home, list, now: 2_000_000 })).toBe("unchanged");
    expect(await home.config()).toBe(repaired);
    expect(await home.backups()).toHaveLength(1);
  });

  it.each(["\n", ""])("keeps CRLF line ends and adds no blank line when the removed table is the last one (file end %j)", async (end) => {
    const home = await moved();
    const lines = PERSON + table(literalTable(home.session), "enabled = false", 'trusted_hash = "sha256:old"') + table(basicTable(home.prompt), 'trusted_hash = "sha256:prompt"');
    const original = `${lines}${basicTable(home.session)} # second copy\ntrusted_hash = "sha256:dup"\ncustom = 1${end}`.replace(/\n/g, "\r\n");
    await writeFile(home.configFile, original);
    const list = fakeList(home.codexDir, home.command);
    const blankRun = (text: string) => Math.max(0, ...text.replace(/\r\n$/, "").split(/\r?\n/).map((line) => (line === "" ? "b" : "x")).join("").split("x").map((run) => run.length));

    await migrateCodexHooks({ ...home, list, now: 1 });

    const config = await home.config();
    expect(config).not.toMatch(/(?<!\r)\n/);
    expect(config).not.toMatch(/\r(?!\n)/);
    expect(blankRun(config)).toBeLessThanOrEqual(blankRun(original));
    expect(config.endsWith("\r\n\r\n")).toBe(false);
    expect(config.endsWith("\r\n")).toBe(end !== "");
    expect(duplicates(config)).toEqual([]);
    expect(config).toContain('\r\n# second copy\r\n# trusted_hash = "sha256:dup"\r\ncustom = 1\r\n');
    await migrateCodexHooks({ ...home, list, now: 2_000_000 });
    expect(await home.config()).toBe(config);
  });

  it("sees one key in every escape form of a basic string, and keeps the comment of the removed header", async () => {
    const home = await moved((path) => path.replace(/\//g, "\\"));
    const escaped = `${basicTable(home.session).replace("session_start", "sessio\\u006e_start")} # second copy`;
    const original = PERSON + table(literalTable(home.session), "enabled = false", 'trusted_hash = "sha256:old"') + table(basicTable(home.prompt), 'trusted_hash = "sha256:prompt"') + table(escaped, 'trusted_hash = "sha256:dup"') + PERSON_END;
    await writeFile(home.configFile, original);

    expect(await migrateCodexHooks({ ...home, list: listOf(home.command, [home.session, home.prompt]), now: 1 })).toBe("migrated");

    await expectRepaired({ ...home, original });
    expect(await home.config()).toContain("\n# second copy\n");
  });

  it("keeps every line of the later table, and the first value wins a conflict", async () => {
    const home = await moved();
    await writeFile(
      home.configFile,
      table(literalTable(home.session), "enabled = false", "# person note", 'trusted_hash = "old"') +
        table(basicTable(home.prompt), 'trusted_hash = "sha256:prompt"') +
        table(basicTable(home.session), 'trusted_hash = "x"', "custom = [1, 2]", "# later note", "enabled = true"),
    );

    await migrateCodexHooks({ ...home, list: fakeList(home.codexDir, home.command), now: 1 });

    const config = await home.config();
    expect(duplicates(config)).toEqual([]);
    const lines = ["enabled = false", "# person note", `trusted_hash = "${NEW_HASH}"`, "", '# trusted_hash = "x"', "custom = [1, 2]", "# later note", "# enabled = true"].filter(Boolean);
    expect(config).toContain([literalTable(home.session), ...lines].join("\n"));
  });

  it.each(["a.b = 1", "list = [", 'text = """'])("leaves both tables as they are when one has a line it cannot read safely: %s", async (line) => {
    const home = await moved();
    const original = table(literalTable(home.session), 'trusted_hash = "sha256:old"') + table(basicTable(home.prompt), 'trusted_hash = "sha256:prompt"') + table(basicTable(home.session), line);
    await writeFile(home.configFile, original);

    await migrateCodexHooks({ ...home, list: fakeList(home.codexDir, home.command), now: 1 });

    expect(await home.config()).toBe(original);
  });

  it.each(REFUSALS)("repairs a doubled file that Codex refuses to read (%o)", async (refusal) => {
    const home = await doubled();
    const real = fakeList(home.codexDir, home.command);
    const list: HooksList = async () => (duplicates(await home.config()).length > 0 ? refusal : real());

    expect(await migrateCodexHooks({ ...home, list, now: 1 })).toBe("migrated");

    await expectRepaired(home);
    expect(await home.config()).toContain(`trusted_hash = "${NEW_HASH}"`);
  });

  it.each(REFUSALS)("keeps the repair when the move fails, and the next run changes nothing (%o)", async (refusal) => {
    const home = await doubled();
    const list: HooksList = async () => refusal;

    expect(await migrateCodexHooks({ ...home, list, now: 1 })).toBe("failed");

    await expectRepaired(home);
    const backups = await home.backups();
    expect(backups).toHaveLength(1);
    expect(await readFile(join(home.codexDir, backups[0]!), "utf8")).toBe(home.original);
    const repaired = await home.config();
    expect(await migrateCodexHooks({ ...home, list, now: 2_000_000 })).toBe("unchanged");
    expect(await home.config()).toBe(repaired);
    expect(await home.backups()).toHaveLength(1);
  });

  it("leaves a doubled table of the person's own hook as it is", async () => {
    const home = await moved();
    const foreign = `${join(home.codexDir, "hooks.json")}:session_start:0:0`;
    const mine = table(literalTable(foreign), 'trusted_hash = "sha256:mine"') + table(basicTable(foreign), "enabled = false") + table('[hooks.state."\\U00110000"]', "enabled = true");
    const original = mine + table(basicTable(home.session), `trusted_hash = "${NEW_HASH}"`) + table(basicTable(home.prompt), `trusted_hash = "${NEW_HASH}"`);
    await writeFile(home.configFile, original);

    await migrateCodexHooks({ ...home, list: fakeList(home.codexDir, home.command), now: 1 });

    expect(await home.config()).toBe(original);
    expect(duplicates(original)).toHaveLength(1);
  });

  it("moves the state of a hook to its new place when the key spells its index with escapes", () => {
    const header = '[hooks.state."/home/u/.codex/config.toml:sessio\\u006e_start:1:0"] # mine';
    const text = [hookTable("SessionStart", OURS), hookTable("SessionStart", "echo mine"), header, "enabled = false"].join("\n");
    expect(stripConfig(text, OURS, HOME_CONFIG).text).toContain('[hooks.state."/home/u/.codex/config.toml:session_start:0:0"] # mine\nenabled = false');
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

describe("the trust values of a hook state table", () => {
  const KEY = "pack@team:hooks/hooks.json:session_start:0:0";
  const HEADER = `[hooks.state."${KEY}"]`;

  it("keeps the two parts of a hash in two values, and one value for a hash of one part", () => {
    expect(setTrust('model = "x"\n', KEY, "sha256:aa/sha256:bb")).toBe(`model = "x"\n\n${HEADER}\ntrusted_hash = "sha256:aa"\ntrusted_content_hash = "sha256:bb"\n`);
    expect(setTrust('model = "x"\n', KEY, "sha256:aa")).toBe(`model = "x"\n\n${HEADER}\ntrusted_hash = "sha256:aa"\n`);
  });

  it("replaces both values in the table that is there, and keeps its other settings and the line ends", () => {
    const before = `${HEADER}\r\nenabled = false\r\ntrusted_hash = "sha256:old"\r\ntrusted_content_hash = "sha256:older"\r\n\r\n[next]\r\nk = 1\r\n`;
    expect(setTrust(before, KEY, "sha256:aa/sha256:bb")).toBe(`${HEADER}\r\nenabled = false\r\ntrusted_hash = "sha256:aa"\r\ntrusted_content_hash = "sha256:bb"\r\n\r\n[next]\r\nk = 1\r\n`);
  });

  it("takes out the values it is asked for, and the table only when nothing is left in it", () => {
    const mine = `${HEADER}\ntrusted_hash = "sha256:aa"\ntrusted_content_hash = "sha256:bb"\n`;
    const off = `[hooks.state."pack@team:hooks/hooks.json:stop:0:0"]\nenabled = false\ntrusted_hash = "sha256:cc"\n`;
    const other = `[hooks.state."pack@local:hooks/hooks.json:session_start:0:0"]\ntrusted_hash = "sha256:dd"\n`;
    const text = `model = "x"\n\n${other}\n${off}\n${mine}`;
    expect(dropTrust(text, (key) => key.startsWith("pack@team:"))).toBe(`model = "x"\n\n${other}\n[hooks.state."pack@team:hooks/hooks.json:stop:0:0"]\nenabled = false\n`);
    expect(dropTrust(text, (_key, value) => value === "sha256:nothing")).toBe(text);
  });

  it("removes a table it added and leaves a CRLF file as it was, and finds a key written with escapes", () => {
    const key = 'pack@team:hooks/a "b"\\c.json:session_start:0:0';
    for (const original of ['model = "x"\r\n', 'model = "x"\n']) {
      const trusted = setTrust(original, key, "sha256:aa/sha256:bb");
      expect(dropTrust(trusted, (found) => found === key)).toBe(original);
    }
  });
});

describe("a change of config.toml that other programs write too", () => {
  async function file(text: string) {
    const { codexDir } = await setup({ config: text });
    return join(codexDir, "config.toml");
  }

  it("starts again from the new text when the file moved, so the other change stays", async () => {
    const config = await file("a = 1\n");
    let calls = 0;
    await changeCodexConfig(config, (text) => {
      if (++calls === 1) writeFileSync(config, `${text}b = 2\n`);
      return `${text}mine = 3\n`;
    });
    expect(await readFile(config, "utf8")).toBe("a = 1\nb = 2\nmine = 3\n");
  });

  it("gives up after three tries without a write of its own, and leaves no temporary file", async () => {
    const config = await file("a = 1\n");
    let calls = 0;
    await expect(
      changeCodexConfig(config, (text) => {
        writeFileSync(config, `other = ${++calls}\n`);
        return `${text}mine = 3\n`;
      }),
    ).rejects.toThrow();
    expect(calls).toBe(3);
    expect(await readFile(config, "utf8")).toBe("other = 3\n");
    expect(await readdir(join(config, ".."))).toEqual(["config.toml"]);
  });

  it("writes nothing when the change makes no difference", async () => {
    const config = await file("a = 1\n");
    const before = (await stat(config)).mtimeMs;
    await changeCodexConfig(config, (text) => text);
    expect((await stat(config)).mtimeMs).toBe(before);
  });
});

describe("the hooks list for the hooks of a plugin", () => {
  const listed = { key: "pack@team:h.json:session_start:0:0", currentHash: "sha256:aa/sha256:bb", trustStatus: "modified", enabled: false, pluginId: "pack@team", sourcePath: "/cache/pack/1/h.json", command: "node x" };

  /** A spawn that answers hooks/list with `answer`. */
  const answering = (answer: object, starts: string[] = []) =>
    ((file: string) => {
      starts.push(file);
      const child = Object.assign(new EventEmitter(), { pid: 7, stdin: Object.assign(new EventEmitter(), { write() { queueMicrotask(() => child.stdout.emit("data", Buffer.from(`${JSON.stringify({ id: 2, ...answer })}\n`))); }, end() {} }), stdout: new EventEmitter(), kill: vi.fn() });
      return child;
    }) as never;

  it("gives every hook with its plugin, source and state when no command is named, also through a .cmd shim", async () => {
    const answer = { result: { data: [{ errors: [{ path: "h.json", message: "bad" }], hooks: [listed] }] } };
    for (const [binary, platform] of [["/usr/bin/codex", "linux"], ["C:\\a\\codex.cmd", "win32"]] as const) {
      const starts: string[] = [];
      const list = createHooksList({ codexBinary: async () => binary, env: { SystemRoot: "C:\\Windows" }, cwd: "/w", platform, spawn: answering(answer, starts) });
      expect(await list()).toEqual({
        errors: 1,
        errorMessages: [JSON.stringify({ path: "h.json", message: "bad" })],
        hooks: [{ key: listed.key, hash: listed.currentHash, status: "modified", enabled: false, pluginId: "pack@team", sourcePath: listed.sourcePath, command: "node x" }],
      });
      expect(starts[0]).toContain("codex");
    }
  });

  it("is no answer when Codex answers with an error", async () => {
    const list = createHooksList({ codexBinary: async () => "/usr/bin/codex", env: {}, cwd: "/w", platform: "linux", spawn: answering({ error: { code: -1, message: "no" } }) });
    expect(await list()).toBe("no_answer");
  });
});

describe("a key or a hash from Codex that could end its TOML string", () => {
  const KEY = "pack@team:hooks/hooks.json:session_start:0:0";

  it.each([
    ["a quote", 'sha256:aa"'],
    ["a line end", "sha256:aa\n[projects]"],
    ["a carriage return", "sha256:aa\r"],
    ["no text", ""],
    ["an empty second part", "sha256:aa/"],
    ["an empty first part", "/sha256:bb"],
    ["three parts", "sha256:aa/sha256:bb/sha256:cc"],
  ])("is refused: a hash with %s", (_what, hash) => {
    expect(() => setTrust('model = "x"\n', KEY, hash)).toThrow();
  });

  it("is refused: a key with a line end", () => {
    expect(() => setTrust('model = "x"\n', `${KEY}\n[projects]`, "sha256:aa")).toThrow();
  });

  it("stops the move of the Agent-Memory hooks, which leaves both files as they were", async () => {
    const { home, codexDir, command } = await setup({ hooks: userHooksJson() });
    await writeFile(join(codexDir, "config.toml"), oldConfig(codexDir, command));
    const before = await Promise.all(["config.toml", "hooks.json"].map((name) => readFile(join(codexDir, name), "utf8")));
    const good = fakeList(codexDir, command);
    const list: HooksList = async () => {
      const answer = await good();
      return typeof answer === "string" ? answer : { ...answer, hooks: answer.hooks.map((hook) => ({ ...hook, hash: 'sha256:aa"\n[projects."/x"]' })) };
    };
    expect(await migrateCodexHooks({ home, codexDir, command, list, now: 1 })).toBe("failed");
    expect(await Promise.all(["config.toml", "hooks.json"].map((name) => readFile(join(codexDir, name), "utf8")))).toEqual(before);
  });
});
