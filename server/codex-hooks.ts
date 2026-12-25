import { spawn } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { join, win32 } from "node:path";
import { backupFile, writeAtomic } from "./harness-files";
import { shimSpawn, taskkillExe } from "./hooks-installer";

/**
 * Codex 0.174 warns when hooks sit in both `hooks.json` and `config.toml`, so the Agent-Memory hooks live in
 * `hooks.json` only. The proxy installer (`install.sh --client codex`) still writes them into `config.toml`; this
 * moves them out after it ran, and also on its own at start. It runs again without effect when nothing is left to move.
 */

const EVENTS = [
  { name: "SessionStart", snake: "session_start", matcher: "startup|resume|clear|fork" },
  { name: "UserPromptSubmit", snake: "user_prompt_submit", matcher: undefined },
] as const;
const HOOK_TIMEOUT_S = 5;
const MARKERS = new Set([
  "# >>> agent-memory hooks >>>",
  "# <<< agent-memory hooks <<<",
  "# >>> agent-memory hook trust >>>",
  "# <<< agent-memory hook trust <<<",
  "# Managed by the Agent-Memory installer. Remove it with --uninstall.",
  "# Hook trust, as computed by Codex (hooks/list). Install again after a hook change.",
]);
/** Block copies the proxy installer keeps to compare with the next run; they are not valid after a move. */
const SAVED_BLOCKS = ["codex-hooks.block", "codex-trust.block"];

/**
 * The command the proxy installer writes: the hook file and its argument, the path quoted when it has odd characters. On
 * Windows codex cannot run a .sh file, so the installer writes a launcher, `hook-codex.cmd`, and its Windows path (what
 * `cygpath -w` gives) is the command; it is quoted only when the path has a character outside `A-Za-z0-9_.\/+@:-`.
 */
export function codexHookCommand(home: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    const launcher = win32.join(home, ".agent-memory", "hook-codex.cmd");
    return /[^A-Za-z0-9_.\\/+@:-]/.test(launcher) ? `"${launcher}" codex` : `${launcher} codex`;
  }
  const file = join(home, ".agent-memory", "hook.sh");
  return /[^A-Za-z0-9_./+@:-]/.test(file) ? `"${file}" codex` : `${file} codex`;
}

/** The installer gives a hook through the Windows launcher 20 s, because Git Bash needs about 4 s to start it. */
const hookTimeout = (command: string) => (command.includes("hook-codex.cmd") ? 20 : HOOK_TIMEOUT_S);

export interface ListedHook {
  key: string;
  hash: string;
  /** What Codex says about trust (`trusted`, `untrusted`, ...). */
  status?: string;
}
/** What `codex app-server` says to hooks/list, only for the Agent-Memory hook command. */
export type HooksListAnswer = { errors: number; hooks: (ListedHook & { command: string })[] } | "no_codex" | "no_answer";
export type HooksList = () => Promise<HooksListAnswer>;
/** `failed`: the move went wrong and the files were put back. `restore_failed`: they could not be put back either. */
export type MigrateOutcome = "none" | "unchanged" | "migrated" | "untrusted" | "failed" | "restore_failed";

// ---------------------------------------------------------------------------------------------------
// config.toml, as tables. Only the tables of the Agent-Memory hooks are touched; every other line stays as it is.

interface Section {
  header: string | null;
  lines: string[];
}
const HEADER = /^\s*(\[\[?)\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/;
export const headerName = (section: Section) => (section.header ? (HEADER.exec(section.header)?.[2] ?? "") : "");

export function splitSections(text: string): Section[] {
  const sections: Section[] = [{ header: null, lines: [] }];
  for (const line of text.split("\n")) {
    if (HEADER.test(line)) sections.push({ header: line, lines: [] });
    else sections.at(-1)!.lines.push(line);
  }
  return sections;
}
const joinSections = (sections: Section[]) => sections.flatMap((s) => (s.header === null ? s.lines : [s.header, ...s.lines])).join("\n");

export const unescapeToml = (value: string) => value.replace(/\\(["\\])/g, "$1");
const escapeToml = (value: string) => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
function commandOf(section: Section): string | null {
  for (const line of section.lines) {
    const match = /^\s*command\s*=\s*"((?:[^"\\]|\\.)*)"/.exec(line);
    if (match) return unescapeToml(match[1]!);
  }
  return null;
}
const isBlank = (line: string) => line.trim() === "";

interface Stripped {
  text: string;
  /** Hook entries of ours that were in config.toml. */
  found: number;
}

/** Where a hook moved: its new group and hook index, or null when it is gone. Keyed by `<event>:<group>:<hook>`. */
type Moves = Map<string, [number, number] | null>;
/** The key of a trust table: `<path of the file>:<event>:<group>:<hook>`, in a basic or a literal TOML string. */
const STATE_KEY = /^hooks\.state\.(["'])(.*):(session_start|user_prompt_submit):(\d+):(\d+)\1$/;

/** One form for a path in a trust key and a path on disk: forward slashes, and no case on a Windows drive path. */
const samePath = (a: string, b: string) => {
  const norm = (value: string) => {
    const slashes = value.replace(/\\/g, "/");
    return /^[a-z]:\//i.test(slashes) ? slashes.toLowerCase() : slashes;
  };
  return norm(a) === norm(b);
};

/**
 * Keeps the trust and enabled state of a hook with the hook. Codex keys that state by the hook's file and its place in that
 * file, so when hooks leave `source`, the table of a removed hook goes and the table of each hook that stays follows it to
 * its new place. A table of a hook that this change did not touch, or of another file, stays as it is.
 */
function followHooks(sections: Section[], source: string, moves: Moves, drop: Set<Section>): boolean {
  let rekeyed = false;
  for (const section of sections) {
    const match = STATE_KEY.exec(headerName(section));
    if (!match) continue;
    const path = match[1] === '"' ? unescapeToml(match[2]!) : match[2]!;
    if (!samePath(path, source)) continue;
    const old = `:${match[3]}:${match[4]}:${match[5]}`;
    const to = moves.get(old.slice(1));
    if (to === undefined) continue;
    if (to === null) {
      drop.add(section);
      continue;
    }
    const header = section.header!;
    const at = header.lastIndexOf(old);
    if (`${to[0]}:${to[1]}` === `${match[4]}:${match[5]}`) continue;
    section.header = `${header.slice(0, at)}:${match[3]}:${to[0]}:${to[1]}${header.slice(at + old.length)}`;
    rekeyed = true;
  }
  return rekeyed;
}

/** `source` is the path of the config.toml that `text` was read from: only the trust tables of its hooks follow them. */
export function stripConfig(text: string, command: string, source: string): Stripped {
  const sections = splitSections(text);
  const drop = new Set<Section>();
  const moves: Moves = new Map();
  let found = 0;

  for (const event of EVENTS) {
    const groups: { head: Section; children: Section[] }[] = [];
    let group: (typeof groups)[number] | null = null;
    for (const section of sections) {
      const name = headerName(section);
      if (name === `hooks.${event.name}` && section.header!.trimStart().startsWith("[[")) {
        group = { head: section, children: [] };
        groups.push(group);
      } else if (group && name === `hooks.${event.name}.hooks`) {
        group.children.push(section);
      } else {
        group = null;
      }
    }
    let nextGroup = 0;
    groups.forEach((g, gi) => {
      const ours = g.children.filter((child) => commandOf(child) === command);
      found += ours.length;
      ours.forEach((child) => drop.add(child));
      // A group left with no hook of the user's own goes entirely, with the marker lines in its body.
      const whole = ours.length > 0 && ours.length === g.children.length;
      if (whole) drop.add(g.head);
      let nextHook = 0;
      g.children.forEach((child, hi) => moves.set(`${event.snake}:${gi}:${hi}`, ours.includes(child) ? null : [nextGroup, nextHook++]));
      if (!whole) nextGroup++;
    });
  }

  const rekeyed = followHooks(sections, source, moves, drop);
  for (const section of sections) {
    // The empty `[hooks.state]` the installer's block leaves in front of the trust tables.
    // Only the one inside the installer's block (it holds a marker line); an empty table of the person's own stays.
    if (headerName(section) === "hooks.state" && section.lines.some((line) => MARKERS.has(line)) && section.lines.every((line) => isBlank(line) || MARKERS.has(line))) drop.add(section);
  }

  let changed = drop.size > 0 || rekeyed;
  const kept = sections
    .filter((section) => !drop.has(section))
    .map((section) => {
      const lines = section.lines.filter((line) => !MARKERS.has(line));
      if (lines.length !== section.lines.length) changed = true;
      return { ...section, lines };
    });
  if (!changed) return { text, found };
  // The blank lines the removed block had around it do not pile up.
  const out: string[] = [];
  for (const line of joinSections(kept).split("\n")) {
    if (isBlank(line) && out.length > 0 && isBlank(out.at(-1)!)) continue;
    out.push(line);
  }
  while (out.length > 1 && isBlank(out.at(-1)!) && isBlank(out.at(-2)!)) out.pop();
  return { text: out.join("\n"), found };
}

/** Sets `trusted_hash` of the state table for `key`; the table is added at the end when there is none. */
function setTrust(text: string, key: string, hash: string): string {
  const header = `[hooks.state."${escapeToml(key)}"]`;
  const sections = splitSections(text);
  const own = sections.find((s) => s.header !== null && s.header.trim() === header);
  if (!own) return `${text.replace(/\n*$/, "\n")}\n${header}\ntrusted_hash = "${hash}"\n`;
  const at = own.lines.findIndex((line) => /^\s*trusted_hash\s*=/.test(line));
  if (at >= 0) own.lines[at] = `trusted_hash = "${hash}"`;
  else own.lines.unshift(`trusted_hash = "${hash}"`);
  return joinSections(sections);
}

// ---------------------------------------------------------------------------------------------------
// hooks.json

type HooksJson = { hooks?: Record<string, { matcher?: string; hooks?: { command?: string }[] }[]> } & Record<string, unknown>;

function parseHooksJson(raw: string | null): HooksJson | null {
  if (raw === null) return {};
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const hooks = (value as HooksJson).hooks;
    if (hooks !== undefined && (!hooks || typeof hooks !== "object" || Array.isArray(hooks))) return null;
    for (const groups of Object.values(hooks ?? {})) if (!Array.isArray(groups)) return null;
    return value as HooksJson;
  } catch {
    return null;
  }
}
const hasOurs = (groups: NonNullable<HooksJson["hooks"]>[string], command: string) =>
  groups.some((group) => Array.isArray(group?.hooks) && group.hooks.some((hook) => hook?.command === command));

/** Adds our two groups at the end of their event arrays, so the indexes (and trust keys) of the user's hooks stay. */
function addOurs(json: HooksJson, command: string): number {
  let added = 0;
  json.hooks ??= {};
  for (const event of EVENTS) {
    const groups = (json.hooks[event.name] ??= []);
    if (hasOurs(groups, command)) continue;
    groups.push({ ...(event.matcher ? { matcher: event.matcher } : {}), hooks: [{ type: "command", command, timeout: hookTimeout(command) } as { command: string }] });
    added++;
  }
  return added;
}

// ---------------------------------------------------------------------------------------------------

async function readOrNull(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export interface MigrateOptions {
  home: string;
  codexDir: string;
  /** The hook command the installer wrote, for example `/home/x/.agent-memory/hook.sh codex`. */
  command: string;
  list: HooksList;
  now: number;
}

export async function migrateCodexHooks(options: MigrateOptions): Promise<MigrateOutcome> {
  const { home, codexDir, command, list, now } = options;
  const configFile = join(codexDir, "config.toml");
  const hooksFile = join(codexDir, "hooks.json");
  const configBefore = await readOrNull(configFile);
  const hooksBefore = await readOrNull(hooksFile);
  const json = parseHooksJson(hooksBefore);
  if (!json) return "failed";

  const stripped = stripConfig(configBefore ?? "", command, configFile);
  // Nothing of ours in either file: the person never installed the hooks, so none are added.
  if (stripped.found === 0 && !EVENTS.some((event) => hasOurs(json.hooks?.[event.name] ?? [], command))) return "none";
  const added = addOurs(json, command);
  const trusted = EVENTS.every((event) => new RegExp(`\\[hooks\\.state\\."[^"]*hooks\\.json:${event.snake}:\\d+:\\d+"\\]`).test(stripped.text));
  if (stripped.text === (configBefore ?? "") && added === 0 && trusted) return "unchanged";

  const restore = async () => {
    for (const [file, before] of [[configFile, configBefore], [hooksFile, hooksBefore]] as const) {
      if (before === null) await rm(file, { force: true });
      else await writeAtomic(file, before);
    }
  };
  // A failed move puts both files back. When even that fails, the hooks may be in neither file.
  const undo = (): Promise<MigrateOutcome> => restore().then(() => "failed" as const, () => "restore_failed" as const);
  if (stripped.text !== (configBefore ?? "") && configBefore !== null) await backupFile(configFile, now);
  if (added > 0 && hooksBefore !== null) await backupFile(hooksFile, now);
  try {
    if (added > 0) await writeAtomic(hooksFile, `${JSON.stringify(json, null, 2)}\n`);
    if (stripped.text !== (configBefore ?? "")) await writeAtomic(configFile, stripped.text);
    const answer = await list();
    if (answer === "no_codex") {
      await forgetSavedBlocks(home);
      return "untrusted";
    }
    const listed = answer === "no_answer" ? [] : answer.hooks.filter((hook) => hook.command === command);
    const eventsListed = EVENTS.every((event) => listed.some((hook) => hook.key.includes(`hooks.json:${event.snake}:`)));
    if (answer === "no_answer" || answer.errors > 0 || !eventsListed) return await undo();
    let text = stripped.text;
    for (const hook of listed) text = setTrust(text, hook.key, hook.hash);
    if (text !== stripped.text) await writeAtomic(configFile, text);
    await forgetSavedBlocks(home);
    return "migrated";
  } catch {
    return await undo();
  }
}

// ---------------------------------------------------------------------------------------------------
// What Codex says about the hooks, after the move.

export type CodexHooksState = "none" | "trusted" | "untrusted";

/** Both Agent-Memory events are listed with no error, and Codex trusts each hook (`trustStatus` is `trusted`). */
const bothTrusted = (answer: HooksListAnswer, command: string) =>
  typeof answer !== "string" &&
  answer.errors === 0 &&
  EVENTS.every((event) => answer.hooks.some((hook) => hook.command === command && hook.key.includes(`:${event.snake}:`) && hook.status === "trusted"));

/**
 * Moves the hooks (see `migrateCodexHooks`) and then asks Codex again what it loads: the hooks count as working only when it
 * lists both and trusts both, whichever file they ended up in. A hook that Codex lists but does not trust (its hash changed)
 * gets the trust of its current hash once, as at the move. `none`: the person has no Agent-Memory hooks for Codex.
 */
export async function settleCodexHooks(options: MigrateOptions): Promise<CodexHooksState> {
  const outcome = await migrateCodexHooks(options).catch(() => "restore_failed" as const);
  if (outcome === "none") return "none";
  if (outcome === "untrusted" || outcome === "restore_failed") return "untrusted";
  const { command, codexDir, list } = options;
  const first = await list().catch(() => "no_answer" as const);
  if (bothTrusted(first, command)) return "trusted";
  if (typeof first === "string" || first.errors > 0 || !EVENTS.every((event) => first.hooks.some((hook) => hook.key.includes(`:${event.snake}:`)))) return "untrusted";
  try {
    const configFile = join(codexDir, "config.toml");
    let text = (await readOrNull(configFile)) ?? "";
    for (const hook of first.hooks) if (hook.status !== "trusted") text = setTrust(text, hook.key, hook.hash);
    await writeAtomic(configFile, text);
    return bothTrusted(await list(), command) ? "trusted" : "untrusted";
  } catch {
    return "untrusted";
  }
}

// ---------------------------------------------------------------------------------------------------
// Removal: the hooks that the move put into hooks.json go out of it again, with their trust.

/**
 * Takes the Agent-Memory command out of both events of `hooks.json` (a group left with no hook goes, an event left with no
 * group goes, and a file left empty by this goes) and the trust tables of those hooks out of `config.toml`. The hooks of
 * the person stay, and so does their trust and enabled state, which follows each hook to its new place. Throws when a file
 * cannot be read or written; the first file is put back when the second write fails.
 */
export async function removeMovedHooks(options: { codexDir: string; command: string; now: number }): Promise<void> {
  const { codexDir, command, now } = options;
  const configFile = join(codexDir, "config.toml");
  const hooksFile = join(codexDir, "hooks.json");
  const hooksBefore = await readOrNull(hooksFile);
  if (hooksBefore === null) return;
  const json = parseHooksJson(hooksBefore);
  if (!json) throw new Error("hooks_json_unreadable");

  const moves: Moves = new Map();
  let removed = 0;
  for (const event of EVENTS) {
    const groups = json.hooks?.[event.name];
    if (!groups) continue;
    const kept: typeof groups = [];
    groups.forEach((group, gi) => {
      const hooks = Array.isArray(group?.hooks) ? group.hooks : [];
      const rest = hooks.filter((hook) => hook?.command !== command);
      removed += hooks.length - rest.length;
      // A group whose hooks were all ours goes. A group that was empty before stays: it is the person's.
      const whole = hooks.length > 0 && rest.length === 0;
      let nextHook = 0;
      hooks.forEach((hook, hi) => moves.set(`${event.snake}:${gi}:${hi}`, hook?.command === command ? null : [kept.length, nextHook++]));
      if (!whole) kept.push(rest.length === hooks.length ? group : { ...group, hooks: rest });
    });
    if (kept.length === groups.length && kept.every((group, i) => group === groups[i])) continue;
    if (kept.length > 0) json.hooks![event.name] = kept;
    else delete json.hooks![event.name];
  }
  if (removed === 0) return;

  const emptied = Object.keys(json).every((key) => key === "hooks") && Object.keys(json.hooks ?? {}).length === 0;
  const configBefore = await readOrNull(configFile);
  let configAfter = configBefore;
  if (configBefore !== null) {
    const sections = splitSections(configBefore);
    const drop = new Set<Section>();
    if (followHooks(sections, hooksFile, moves, drop) || drop.size > 0) {
      configAfter = joinSections(sections.filter((section) => !drop.has(section)));
      await backupFile(configFile, now);
    }
  }
  await backupFile(hooksFile, now);
  if (emptied) await rm(hooksFile, { force: true });
  else await writeAtomic(hooksFile, `${JSON.stringify(json, null, 2)}\n`);
  if (configAfter === configBefore) return;
  try {
    await writeAtomic(configFile, configAfter!);
  } catch (error) {
    await writeAtomic(hooksFile, hooksBefore).catch(() => undefined);
    throw error;
  }
}

async function forgetSavedBlocks(home: string) {
  for (const name of SAVED_BLOCKS) await rm(join(home, ".agent-memory", name), { force: true });
}

// ---------------------------------------------------------------------------------------------------

const LIST_TIMEOUT_MS = 15_000;

/**
 * Asks `codex app-server` (stdio JSON-RPC) for the hooks Codex loads. The environment is the daemon's own, so the keys
 * carry the same config path the person's Codex uses (CODEX_HOME is never set here).
 */
export function createHooksList(options: { codexBinary: () => Promise<string | null>; env: NodeJS.ProcessEnv; cwd: string; command: string; timeoutMs?: number; platform?: NodeJS.Platform; spawn?: typeof spawn }): HooksList {
  const start = options.spawn ?? spawn;
  return async () => {
    const binary = await options.codexBinary();
    if (!binary) return "no_codex";
    return new Promise<HooksListAnswer>((resolve) => {
      // The npm shim of Codex on Windows is a .cmd file, which needs a shell.
      const shim = shimSpawn(binary, ["app-server"], options.platform);
      const child = start(shim.file, shim.args, { env: options.env, cwd: options.cwd, stdio: ["pipe", "pipe", "ignore"], shell: shim.shell, windowsHide: true });
      let buffer = "";
      let done = false;
      const finish = (answer: HooksListAnswer) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.stdin.end();
        // A shell only starts the program: the shell's own end does not end Codex, so the whole tree goes.
        if (shim.shell && child.pid) start(taskkillExe(options.env), ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => child.kill());
        else child.kill("SIGTERM");
        resolve(answer);
      };
      const timer = setTimeout(() => finish("no_answer"), options.timeoutMs ?? LIST_TIMEOUT_MS);
      child.on("error", () => finish("no_codex"));
      child.on("exit", () => finish("no_answer"));
      child.stdout.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        for (const line of buffer.split("\n").slice(0, -1)) {
          let message: { id?: number; error?: unknown; result?: { data?: { errors?: unknown[]; hooks?: { key: string; currentHash: string; command: string; trustStatus?: string }[] }[] } };
          try {
            message = JSON.parse(line);
          } catch {
            continue;
          }
          if (message.id !== 2) continue;
          if (message.error) return finish({ errors: 1, hooks: [] });
          const data = message.result?.data ?? [];
          return finish({
            errors: data.reduce((sum, entry) => sum + (entry.errors?.length ?? 0), 0),
            hooks: data.flatMap((entry) => (entry.hooks ?? []).filter((hook) => hook.command === options.command).map((hook) => ({ key: hook.key, hash: hook.currentHash, status: hook.trustStatus, command: hook.command }))),
          });
        }
        buffer = buffer.slice(buffer.lastIndexOf("\n") + 1);
      });
      child.stdin.on("error", () => undefined);
      child.stdin.write(
        [
          '{"id":1,"method":"initialize","params":{"clientInfo":{"name":"agent-memory-plugin","version":"1"}}}',
          '{"method":"initialized"}',
          JSON.stringify({ id: 2, method: "hooks/list", params: { cwds: [options.cwd] } }),
        ].join("\n") + "\n",
      );
    });
  };
}
