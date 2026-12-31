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
  /** False when the person switched the hook off. */
  enabled?: boolean;
  /** `<name>@<marketplace>` for the hook of a plugin. */
  pluginId?: string | null;
  /** The file that declares the hook. */
  sourcePath?: string;
}
/** What `codex app-server` says to hooks/list, for the hooks that the caller asked for. */
export type HooksListAnswer = { errors: number; errorMessages?: string[]; hooks: (ListedHook & { command: string })[] } | "no_codex" | "no_answer";
export type HooksList = () => Promise<HooksListAnswer>;
/** `failed`: the move went wrong and the files were put back. `restore_failed`: they could not be put back either. */
export type MigrateOutcome = "none" | "unchanged" | "migrated" | "untrusted" | "failed" | "restore_failed";

// ---------------------------------------------------------------------------------------------------
// config.toml, as tables. Only the tables of the Agent-Memory hooks are touched; every other line stays as it is.

interface Section {
  header: string | null;
  lines: string[];
}
/** A table header line. A quoted key may hold `]` (a path can), and the line may end with a comment and a `\r`. */
const HEADER = /^\s*(\[\[?)\s*((?:"(?:\\.|[^"\\])*"|'[^']*'|[^\]"'])+?)\s*\]\]?\s*(#.*)?\s*$/;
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

/** One escape of a TOML basic string. Read from left to right, so `\\n` is a backslash and an `n`. */
const ESCAPE = /\\(x[0-9A-Fa-f]{2}|u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|[\s\S])/g;
const SHORT_ESCAPES: Record<string, string> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", e: "\x1b", '"': '"', "\\": "\\" };
/** The character an escape stands for, or null when TOML does not allow it. */
function escaped(body: string): string | null {
  if (body.length === 1) return SHORT_ESCAPES[body] ?? null;
  const code = parseInt(body.slice(1), 16);
  return code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? null : String.fromCodePoint(code);
}
/** The text of a basic string's body. An escape that TOML does not allow stays as written. */
export const unescapeToml = (value: string) => value.replace(ESCAPE, (all, body: string) => escaped(body) ?? all);
const isBasicBody = (value: string) => [...value.matchAll(ESCAPE)].every((match) => escaped(match[1]!) !== null);
const escapeToml = (value: string) => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
function commandOf(section: Section): string | null {
  for (const line of section.lines) {
    const match = /^\s*command\s*=\s*"((?:[^"\\]|\\.)*)"/.exec(line);
    if (match) return unescapeToml(match[1]!);
  }
  return null;
}
const isBlank = (line: string) => line.trim() === "";

/** A bare, basic or literal TOML key. */
const KEY = `(?:([A-Za-z0-9_-]+)|"((?:[^"\\\\]|\\\\.)*)"|'([^']*)')`;
const DOTTED_PART = new RegExp(`\\s*${KEY}\\s*(\\.|$)`, "y");
const ASSIGNMENT = new RegExp(`^\\s*${KEY}\\s*=\\s*(.*?)\\s*$`);
/** The name a `KEY` match spells, or null for a basic string that TOML does not allow. */
function keyText([, bare, basic, literal]: RegExpExecArray): string | null {
  if (basic === undefined) return bare ?? literal!;
  return isBasicBody(basic) ? unescapeToml(basic) : null;
}

/** The decoded key of a `[hooks.state.<key>]` table, whatever its quote form, or null for any other section. */
function stateKey(section: Section): string | null {
  if (!section.header || section.header.trimStart().startsWith("[[")) return null;
  const name = headerName(section);
  const parts: string[] = [];
  for (let at = 0, dot = "."; dot === "."; at = DOTTED_PART.lastIndex) {
    DOTTED_PART.lastIndex = at;
    const match = DOTTED_PART.exec(name);
    const part = match && keyText(match);
    if (!match || part === null) return null;
    parts.push(part);
    dot = match[4]!;
  }
  return parts.length === 3 && parts[0] === "hooks" && parts[1] === "state" ? parts[2]! : null;
}
const tableHeader = (key: string) => `[hooks.state."${escapeToml(key)}"]`;

interface Stripped {
  text: string;
  /** Hook entries of ours that were in config.toml. */
  found: number;
}

/** Where a hook moved: its new group and hook index, or null when it is gone. Keyed by `<event>:<group>:<hook>`. */
type Moves = Map<string, [number, number] | null>;
/** The key of a trust table: `<path of the file>:<event>:<group>:<hook>`. */
const STATE_KEY = /^(.*):(session_start|user_prompt_submit):(\d+):(\d+)$/;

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
    const match = STATE_KEY.exec(stateKey(section) ?? "");
    if (!match || !samePath(match[1]!, source)) continue;
    const old = `:${match[2]}:${match[3]}:${match[4]}`;
    const to = moves.get(old.slice(1));
    if (to === undefined) continue;
    if (to === null) {
      drop.add(section);
      continue;
    }
    if (`${to[0]}:${to[1]}` === `${match[3]}:${match[4]}`) continue;
    const header = section.header!;
    const at = header.lastIndexOf(old);
    const moved = `:${match[2]}:${to[0]}:${to[1]}`;
    if (at >= 0) section.header = `${header.slice(0, at)}${moved}${header.slice(at + old.length)}`;
    else {
      // The header spells this part with escapes: it is written again, with its comment and line end.
      const comment = HEADER.exec(header)![3]?.trimEnd();
      section.header = `${tableHeader(`${match[1]}${moved}`)}${comment ? ` ${comment}` : ""}${header.endsWith("\r") ? "\r" : ""}`;
    }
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

/** One hash, or two with `/` between them, of the characters of an encoded digest: none of these can end a TOML string. */
const HASH = /^[A-Za-z0-9:+=_-]+(\/[A-Za-z0-9:+=_-]+)?$/;

/** The values of a hash as config.toml keeps them: `<definition hash>/<content hash>` is two, any other hash is one. */
const trustValues = (hash: string) => hash.split("/").map((value, part) => [part === 0 ? "trusted_hash" : "trusted_content_hash", value] as const);

/**
 * Sets the trust values of the state table for `key`, in whatever form its header spells the key: one key is one table.
 * The table is added at the end only when there is none. The line ends of the file are kept. Both come from Codex, so
 * one that could end its string, and so add to the file, is refused before anything is written.
 */
export function setTrust(text: string, key: string, hash: string): string {
  if (!HASH.test(hash) || /\p{Cc}/u.test(key)) throw new Error("hooks/list gave a key or a hash that cannot be written");
  const sections = splitSections(text);
  const own = sections.find((section) => stateKey(section) === key);
  const values = trustValues(hash);
  if (!own) {
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    return `${text.replace(/[\r\n]*$/, eol)}${eol}${tableHeader(key)}${eol}${values.map(([name, value]) => `${name} = "${value}"${eol}`).join("")}`;
  }
  // A value that is not there yet goes to the top of the table, so the last one is added first.
  for (const [name, value] of values.reverse()) {
    const at = own.lines.findIndex((line) => assignedName(line) === name);
    const cr = (at >= 0 ? own.lines[at]! : own.header!).endsWith("\r") ? "\r" : "";
    if (at >= 0) own.lines[at] = `${name} = "${value}"${cr}`;
    else own.lines.unshift(`${name} = "${value}"${cr}`);
  }
  return joinSections(sections);
}

/**
 * Takes out the trust values that `pick` names, by the key of their table and their value. A table that is then empty
 * goes; one with another setting, or a comment, stays. The file ends as it did.
 */
export function dropTrust(text: string, pick: (key: string, value: string) => boolean): string {
  let changed = false;
  const kept = splitSections(text).filter((section) => {
    const key = stateKey(section);
    if (key === null) return true;
    const lines = section.lines.filter((line) => {
      const match = ASSIGNMENT.exec(line);
      const name = match && keyText(match);
      if (name !== "trusted_hash" && name !== "trusted_content_hash") return true;
      return !pick(key, /^["']([^"']*)["']/.exec(match![4]!)?.[1] ?? "");
    });
    if (lines.length === section.lines.length) return true;
    changed = true;
    section.lines = lines;
    return !lines.every(isBlank);
  });
  if (!changed) return text;
  const fileEnd = /[\r\n]*$/;
  return joinSections(kept).replace(fileEnd, "") + fileEnd.exec(text)![0];
}

/** Whether a value ends on its own line: no multi-line string, and no array or table left open. */
function isOneLineValue(value: string): boolean {
  if (value.includes('"""') || value.includes("'''")) return false;
  const bare = value.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, "0").replace(/#.*/, "");
  let depth = 0;
  for (const char of bare) depth += char === "[" || char === "{" ? 1 : char === "]" || char === "}" ? -1 : 0;
  return depth === 0 && bare.trim() !== "" && !/["']/.test(bare);
}

/** What a body line sets: a name, nothing (blank or comment), or null when the line cannot be read safely. */
function assignedName(line: string): string | undefined | null {
  if (isBlank(line) || line.trimStart().startsWith("#")) return undefined;
  const match = ASSIGNMENT.exec(line);
  return match && isOneLineValue(match[4]!) ? keyText(match) : null;
}

/**
 * Codex refuses a config.toml that defines a table twice, so the tables of one of `our` keys become one. The first stays as
 * it is; the lines of each later one are added to it, and a value it already has stays only as a comment. A key with a
 * line that cannot be read safely is left as it is.
 */
function mergeTrustTables(text: string, ours: (key: string) => boolean): string {
  const sections = splitSections(text);
  const tables = new Map<string, Section[]>();
  for (const section of sections) {
    const key = stateKey(section);
    if (key !== null && ours(key)) tables.set(key, [...(tables.get(key) ?? []), section]);
  }
  const drop = new Set<Section>();
  // In a CRLF file each line that moves ends in `\r`, also a comment from a header and the last line of the file.
  const moved = text.includes("\r\n") ? (line: string) => line.replace(/\r?$/, "\r") : (line: string) => line;
  for (const same of tables.values()) {
    const [kept, ...later] = same as [Section, ...Section[]];
    if (later.length === 0 || same.some((table) => table.lines.some((line) => assignedName(line) === null))) continue;
    let end = kept.lines.length;
    while (end > 0 && isBlank(kept.lines[end - 1]!)) end--;
    const body = kept.lines.slice(0, end);
    const names = new Set(body.map(assignedName));
    for (const table of later) {
      const comment = HEADER.exec(table.header!)![3]?.trimEnd();
      if (comment) body.push(moved(comment));
      // The blank lines after a removed table are its spacing, not content: they go with it.
      let last = table.lines.length;
      while (last > 0 && isBlank(table.lines[last - 1]!)) last--;
      for (const line of table.lines.slice(0, last)) {
        const name = assignedName(line);
        body.push(moved(typeof name === "string" && names.has(name) ? `# ${line}` : line));
        names.add(name);
      }
      drop.add(table);
    }
    kept.lines = [...body, ...kept.lines.slice(end)];
  }
  if (drop.size === 0) return text;
  // The file ends as it did: a removed last table leaves no blank line and no half line end behind.
  const fileEnd = /[\r\n]*$/;
  return joinSections(sections.filter((section) => !drop.has(section))).replace(fileEnd, "") + fileEnd.exec(text)![0];
}

/** How often a change starts again when another program wrote config.toml in the meantime. */
const CONFIG_TRIES = 3;
class ConfigMoved extends Error {
  readonly code = "config_moved";
}

async function bytesOrNull(file: string): Promise<Buffer | null> {
  try {
    return await readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Changes config.toml, which Codex and editors write too: the new text takes the file's place only when the file still
 * has the bytes that the change was made from, else the change starts again from the new text. A file system has no
 * compare-and-replace, so the short time between that read and the rename stays open. Returns the text before and after.
 */
export async function changeCodexConfig(file: string, change: (text: string) => string): Promise<{ before: string; after: string }> {
  for (let attempt = 1; ; attempt++) {
    const bytes = await bytesOrNull(file);
    const before = bytes?.toString("utf8") ?? "";
    const after = change(before);
    if (after === before) return { before, after };
    try {
      await writeAtomic(file, after, false, async () => {
        const now = await bytesOrNull(file);
        if (bytes === null ? now !== null : now === null || !now.equals(bytes)) throw new ConfigMoved();
      });
      return { before, after };
    } catch (error) {
      if (!(error instanceof ConfigMoved) || attempt === CONFIG_TRIES) throw error;
    }
  }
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

/** Where our hooks are in hooks.json, each as `<event>:<group>:<hook>`. */
const ourPlaces = (json: HooksJson, command: string) =>
  new Set(
    EVENTS.flatMap((event) =>
      (json.hooks?.[event.name] ?? []).flatMap((group, g) =>
        (Array.isArray(group?.hooks) ? group.hooks : []).flatMap((hook, h) => (hook?.command === command ? [`${event.snake}:${g}:${h}`] : [])),
      ),
    ),
  );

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

/**
 * Moves the hooks out of config.toml into hooks.json and writes their trust. First it joins the doubled trust tables of our
 * hooks, which make Codex refuse the whole file. A failed move puts both files back, config.toml with the tables still
 * joined: the backup holds the original.
 */
export async function migrateCodexHooks(options: MigrateOptions): Promise<MigrateOutcome> {
  const { home, codexDir, command, list, now } = options;
  const configFile = join(codexDir, "config.toml");
  const hooksFile = join(codexDir, "hooks.json");
  const configBefore = await readOrNull(configFile);
  const hooksBefore = await readOrNull(hooksFile);
  const json = parseHooksJson(hooksBefore);
  if (!json) return "failed";

  const places = ourPlaces(json, command);
  const repaired = mergeTrustTables(configBefore ?? "", (key) => {
    const match = STATE_KEY.exec(key);
    return match !== null && samePath(match[1]!, hooksFile) && places.has(`${match[2]}:${match[3]}:${match[4]}`);
  });
  const stripped = stripConfig(repaired, command, configFile);
  // Nothing of ours in either file: the person never installed the hooks, so none are added.
  if (stripped.found === 0 && !EVENTS.some((event) => hasOurs(json.hooks?.[event.name] ?? [], command))) return "none";
  const added = addOurs(json, command);
  const keys = splitSections(stripped.text).map((section) => stateKey(section) ?? "");
  const trusted = EVENTS.every((event) => keys.some((key) => new RegExp(`hooks\\.json:${event.snake}:\\d+:\\d+$`).test(key)));
  if (stripped.text === (configBefore ?? "") && added === 0 && trusted) return "unchanged";

  const restore = async () => {
    for (const [file, before] of [[configFile, configBefore === null ? null : repaired], [hooksFile, hooksBefore]] as const) {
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
 * Asks `codex app-server` (stdio JSON-RPC) for the hooks Codex loads: those of `command`, or all of them when it is left
 * out. For the Agent-Memory hooks the environment is the daemon's own, so the keys carry the same config path the
 * person's Codex uses (CODEX_HOME is never set there).
 */
export function createHooksList(options: { codexBinary: () => Promise<string | null>; env: NodeJS.ProcessEnv; cwd: string; command?: string; timeoutMs?: number; platform?: NodeJS.Platform; spawn?: typeof spawn }): HooksList {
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
          type Listed = { key: string; currentHash: string; command?: string; trustStatus?: string; enabled?: boolean; pluginId?: string | null; sourcePath?: string };
          let message: { id?: number; error?: unknown; result?: { data?: { errors?: unknown[]; hooks?: Listed[] }[] } };
          try {
            message = JSON.parse(line);
          } catch {
            continue;
          }
          if (message.id !== 2) continue;
          // An error answer lists nothing: it must not read as a Codex without hooks.
          if (message.error) return finish("no_answer");
          const data = message.result?.data ?? [];
          const errors = data.flatMap((entry) => entry.errors ?? []);
          return finish({
            errors: errors.length,
            ...(errors.length > 0 ? { errorMessages: errors.map((error) => JSON.stringify(error)) } : {}),
            hooks: data.flatMap((entry) =>
              (entry.hooks ?? [])
                .filter((hook) => options.command === undefined || hook.command === options.command)
                .map((hook) => ({ key: hook.key, hash: hook.currentHash, status: hook.trustStatus, enabled: hook.enabled, pluginId: hook.pluginId, sourcePath: hook.sourcePath, command: hook.command ?? "" })),
            ),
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
