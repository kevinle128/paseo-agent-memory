import { readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { backupFile, writeAtomic } from "./harness-files";

const MARKER = "agent-memory: account switch (device agent)";

const body = (tool: "claude" | "codex", script: string, ask: string) => `<!-- ${MARKER} -->
Handle this request with one Bash command and answer from its JSON output. Do not use any other tool.

${ask}

- If it is empty, show the account of each tool on this machine. Run:
  sh "${script}" ${tool}
- If it is an e-mail, switch ${tool} to that account. Run:
  sh "${script}" ${tool} <the e-mail>
  Use only the e-mail that the user gave.
- Never switch the account on your own.
- Show the user the e-mail of each account. If "ok" in the JSON is false, tell the user the "reason"; for "no_permission" say that only a system admin or a team admin can switch the account.
- A switch applies to new sessions at once. A session that already runs keeps its account until it restarts.
`;

const claudeCommand = (script: string) => `---
description: Show or switch the subscription account of this machine
argument-hint: [email]
---
${body("claude", script, "The text after /sub is: $ARGUMENTS")}`;

const codexSkill = (script: string) => `---
name: sub
description: Show or switch the Codex subscription account of this machine. Use when the user types $sub or asks which account Codex uses.
---
${body("codex", script, "The text after $sub is the e-mail the user gave, or nothing.")}`;

// Antigravity reads Gemini-style command files. Paseo starts agy with --disable-slash-commands, so there the switch
// is the Account screen; this file is for agy run in a terminal.
const agyCommand = (script: string) => `# ${MARKER}
description = "Show or switch the Antigravity subscription account of this machine"
prompt = """
!{sh "${script}" agy {{args}}}

Show the user the e-mail of each account in the JSON above. If "ok" is false, tell the user the "reason"; for "no_permission" say that only a system admin or a team admin can switch the account. Never switch the account on your own: switch only to the e-mail the user typed after /sub.
"""
`;

/** Where each tool's config directory is; the directories default to the ones under `home`. */
export interface SubCommandDirs {
  home: string;
  claudeDir?: string;
  codexDir?: string;
}

const roots = (o: SubCommandDirs) => ({
  agy: join(o.home, ".gemini"),
  claude: o.claudeDir ?? join(o.home, ".claude"),
  codex: o.codexDir ?? join(o.home, ".codex"),
});

const files = (o: SubCommandDirs) => {
  const r = roots(o);
  return {
    agy: join(r.agy, "commands", "sub.toml"),
    claude: join(r.claude, "commands", "sub.md"),
    codex: join(r.codex, "skills", "sub", "SKILL.md"),
  };
};

async function isDir(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function readIfExists(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function put(file: string, text: string, now: number) {
  const current = await readIfExists(file);
  if (current === text) return;
  // A command of another origin (the old proxy bridge) is kept as a backup before it is replaced.
  if (current !== null && !current.includes(MARKER)) await backupFile(file, now);
  // A new file moved into place: Claude Code or Codex reading it meanwhile never sees it empty or half written.
  await writeAtomic(file, text);
}

/**
 * `dir` is the plugin's private directory, where `sub.sh` lives. The files hold no secret. A tool's command is written
 * only when its config directory exists: the directory is what tells the plugin that the tool is installed, so making it
 * here would turn a missing tool into an installed one.
 */
export async function installSubCommands(options: SubCommandDirs & { dir: string; now: number }): Promise<void> {
  const target = files(options);
  const present = roots(options);
  const script = join(options.dir, "sub.sh");
  if (await isDir(present.claude)) await put(target.claude, claudeCommand(script), options.now);
  if (await isDir(present.codex)) await put(target.codex, codexSkill(script), options.now);
  if (await isDir(present.agy)) await put(target.agy, agyCommand(script), options.now);
}

/** Removes only the files that carry the plugin's marker. */
export async function removeSubCommands(options: SubCommandDirs): Promise<void> {
  for (const file of Object.values(files(options))) {
    const current = await readIfExists(file);
    if (current?.includes(MARKER)) await rm(file, { force: true });
  }
}
