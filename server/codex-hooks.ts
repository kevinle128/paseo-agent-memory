import { spawn } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { backupFile, writeAtomic } from "./harness-files";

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

/** The command the proxy installer writes: the hook file and its argument, the path quoted when it has odd characters. */
export function codexHookCommand(home: string): string {
  const file = join(home, ".agent-memory", "hook.sh");
  return /[^A-Za-z0-9_./+@:-]/.test(file) ? `"${file}" codex` : `${file} codex`;
}

export interface ListedHook {
  key: string;
  hash: string;
  /** What Codex says about trust (`trusted`, `untrusted`, ...). */
  status?: string;
}
/** What `codex app-server` says to hooks/list, only for the Agent-Memory hook command. */
export type HooksListAnswer = { errors: number; hooks: (ListedHook & { command: string })[] } | "no_codex" | "no_answer";
export type HooksList = () => Promise<HooksListAnswer>;
export type MigrateOutcome = "none" | "unchanged" | "migrated" | "untrusted" | "failed";

// ---------------------------------------------------------------------------------------------------
// config.toml, as tables. Only the tables of the Agent-Memory hooks are touched; every other line stays as it is.

interface Section {
  header: string | null;
  lines: string[];
}
const HEADER = /^\s*(\[\[?)\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/;
const headerName = (section: Section) => (section.header ? (HEADER.exec(section.header)?.[2] ?? "") : "");

function splitSections(text: string): Section[] {
  const sections: Section[] = [{ header: null, lines: [] }];
  for (const line of text.split("\n")) {
    if (HEADER.test(line)) sections.push({ header: line, lines: [] });
    else sections.at(-1)!.lines.push(line);
  }
  return sections;
}
const joinSections = (sections: Section[]) => sections.flatMap((s) => (s.header === null ? s.lines : [s.header, ...s.lines])).join("\n");

const unescapeToml = (value: string) => value.replace(/\\(["\\])/g, "$1");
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

export function stripConfig(text: string, command: string): Stripped {
  const sections = splitSections(text);
  const drop = new Set<Section>();
  let found = 0;
  const removedEvents = new Set<string>();

  for (const event of EVENTS) {
    let group: { head: Section; children: Section[] } | null = null;
    const closeGroup = () => {
      if (!group) return;
      const ours = group.children.filter((child) => commandOf(child) === command);
      if (ours.length > 0) {
        found += ours.length;
        removedEvents.add(event.snake);
        ours.forEach((child) => drop.add(child));
        // A group left with no hook of the user's own goes entirely, with the marker lines in its body.
        if (ours.length === group.children.length) drop.add(group.head);
      }
      group = null;
    };
    for (const section of sections) {
      const name = headerName(section);
      if (name === `hooks.${event.name}` && section.header!.trimStart().startsWith("[[")) {
        closeGroup();
        group = { head: section, children: [] };
      } else if (group && name === `hooks.${event.name}.hooks`) {
        group.children.push(section);
      } else {
        closeGroup();
      }
    }
    closeGroup();
  }

  for (const section of sections) {
    const name = headerName(section);
    const state = /^hooks\.state\."[^"]*config\.toml:(session_start|user_prompt_submit):\d+:\d+"$/.exec(name);
    if (state && removedEvents.has(state[1]!)) drop.add(section);
    // The empty `[hooks.state]` the installer's block leaves in front of the trust tables.
    // Only the one inside the installer's block (it holds a marker line); an empty table of the person's own stays.
    if (name === "hooks.state" && section.lines.some((line) => MARKERS.has(line)) && section.lines.every((line) => isBlank(line) || MARKERS.has(line))) drop.add(section);
  }

  let changed = drop.size > 0;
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
    groups.push({ ...(event.matcher ? { matcher: event.matcher } : {}), hooks: [{ type: "command", command, timeout: HOOK_TIMEOUT_S } as { command: string }] });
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

  const stripped = stripConfig(configBefore ?? "", command);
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
    if (answer === "no_answer" || answer.errors > 0 || !eventsListed) {
      await restore();
      return "failed";
    }
    let text = stripped.text;
    for (const hook of listed) text = setTrust(text, hook.key, hook.hash);
    if (text !== stripped.text) await writeAtomic(configFile, text);
    await forgetSavedBlocks(home);
    return "migrated";
  } catch {
    await restore().catch(() => undefined);
    return "failed";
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
export function createHooksList(options: { codexBinary: () => Promise<string | null>; env: NodeJS.ProcessEnv; cwd: string; command: string; timeoutMs?: number }): HooksList {
  return async () => {
    const binary = await options.codexBinary();
    if (!binary) return "no_codex";
    return new Promise<HooksListAnswer>((resolve) => {
      const child = spawn(binary, ["app-server"], { env: options.env, cwd: options.cwd, stdio: ["pipe", "pipe", "ignore"] });
      let buffer = "";
      let done = false;
      const finish = (answer: HooksListAnswer) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.stdin.end();
        child.kill("SIGTERM");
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
