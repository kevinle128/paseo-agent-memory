import { readFile, rm } from "node:fs/promises";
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
- Show the user the e-mail of each account. If "ok" in the JSON is false, tell the user the "reason".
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

Show the user the e-mail of each account in the JSON above. If "ok" is false, tell the user the "reason". Never switch the account on your own: switch only to the e-mail the user typed after /sub.
"""
`;

const files = (home: string) => ({
  agy: join(home, ".gemini", "commands", "sub.toml"),
  claude: join(home, ".claude", "commands", "sub.md"),
  codex: join(home, ".codex", "skills", "sub", "SKILL.md"),
});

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

/** `dir` is the plugin's private directory, where `sub.sh` lives. The files hold no secret. */
export async function installSubCommands(options: { home: string; dir: string; now: number }): Promise<void> {
  const target = files(options.home);
  const script = join(options.dir, "sub.sh");
  await put(target.claude, claudeCommand(script), options.now);
  await put(target.codex, codexSkill(script), options.now);
  await put(target.agy, agyCommand(script), options.now);
}

/** Removes only the files that carry the plugin's marker. */
export async function removeSubCommands(options: { home: string }): Promise<void> {
  for (const file of Object.values(files(options.home))) {
    const current = await readIfExists(file);
    if (current?.includes(MARKER)) await rm(file, { force: true });
  }
}
