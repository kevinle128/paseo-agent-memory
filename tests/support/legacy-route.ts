import { readFile } from "node:fs/promises";
import { SetupFailure, backupFile, writeAtomic } from "../../server/harness-files";

/**
 * What earlier versions of the plugin wrote into the client files. The plugin no longer writes it; the tests
 * build it here to prove that it is found and removed again.
 */

export function claudeApply(text: string | null, route: string, key: string): string {
  let doc: Record<string, unknown> = {};
  if (text !== null && text.trim() !== "") {
    try {
      doc = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new SetupFailure("settings_invalid");
    }
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new SetupFailure("settings_invalid");
  }
  const env = (doc.env ?? {}) as Record<string, unknown>;
  doc.env = { ...env, ANTHROPIC_BASE_URL: route, ANTHROPIC_AUTH_TOKEN: key };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/** The selector line first, the user's own lines unchanged, then the provider table after one blank line. */
export function codexApply(text: string | null, route: string, key: string): string {
  const eol = text?.includes("\r\n") ? "\r\n" : "\n";
  const lines = (text ?? "").split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  const body = ['model_provider = "team-proxy"', ...lines.filter((line) => !/^\s*model_provider\s*=/.test(line))];
  const gap = body[body.length - 1].trim() !== "" ? [""] : [];
  const block = [
    "[model_providers.team-proxy]",
    'name = "TDAI team-proxy"',
    'wire_api = "responses"',
    `base_url = ${JSON.stringify(route)}`,
    `experimental_bearer_token = ${JSON.stringify(key)}`,
    "request_max_retries = 2",
    "stream_max_retries = 3",
    "stream_idle_timeout_ms = 120000",
  ];
  return [...body, ...gap, ...block].join(eol) + eol;
}

async function writeThrough(file: string, next: (before: string | null) => string, now: number): Promise<void> {
  let before: string | null = null;
  try {
    before = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const after = next(before);
  if (after === before) return;
  if (before !== null) await backupFile(file, now);
  await writeAtomic(file, after);
}

export const applyClaude = (file: string, route: string, key: string, now: number) =>
  writeThrough(file, (before) => claudeApply(before, route, key), now);

export const applyCodex = (file: string, route: string, key: string, now: number) =>
  writeThrough(file, (before) => codexApply(before, route, key), now);
