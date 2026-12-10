import { readFile } from "node:fs/promises";
import { SetupFailure, backupFile, writeAtomic } from "../../server/harness-files";

export interface OmpProvider {
  name: string;
  api: "anthropic-messages" | "openai-responses" | "openai-completions";
  baseUrl: string;
  models: string[];
}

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

const OMP_BEGIN = "  # >>> paseo-agent-memory providers (managed)";
const OMP_END = "  # <<< paseo-agent-memory providers";
const OMP_PROVIDER_NAMES = ["memory-anthropic", "memory-responses", "memory-chat"];

function ompRegion(providers: OmpProvider[], key: string): string[] {
  const lines = [OMP_BEGIN];
  for (const provider of providers) {
    lines.push(
      `  ${provider.name}:`,
      `    baseUrl: ${JSON.stringify(provider.baseUrl)}`,
      `    apiKey: ${JSON.stringify(key)}`,
      `    api: ${provider.api}`,
      "    compat:",
      "      supportsPromptCacheKey: true",
      "    models:",
    );
    for (const id of provider.models) {
      lines.push(`      - id: ${JSON.stringify(id)}`, `        name: ${JSON.stringify(id)}`);
    }
  }
  lines.push(OMP_END);
  return lines;
}

/** The region is written with two-space children, so the user's own children must use two spaces and other names. */
function checkOmpChildren(lines: string[], at: number): void {
  let first = true;
  for (let i = at + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "" || /^\s*#/.test(line)) continue;
    if (!/^\s/.test(line)) break;
    const indent = /^[ \t]*/.exec(line)?.[0] ?? "";
    if (first && indent !== "  ") throw new SetupFailure("models_invalid");
    first = false;
    if (indent !== "  ") continue;
    const name = /^ {2}(["']?)([^"':\s]+)\1\s*:/.exec(line)?.[2];
    if (name && OMP_PROVIDER_NAMES.includes(name)) throw new SetupFailure("models_invalid");
  }
}

/** The provider region right under `providers:`, after any region of an earlier run is taken out. */
export function ompApply(text: string | null, providers: OmpProvider[], key: string): string {
  if (text !== null && text.includes("\r")) throw new SetupFailure("models_invalid");
  const region = ompRegion(providers, key);
  const eol = "\n";
  const lines = (text ?? "").split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const begin = lines.indexOf(OMP_BEGIN);
  const end = lines.indexOf(OMP_END);
  if (begin === -1 !== (end === -1) || end < begin) throw new SetupFailure("models_invalid");
  const rest = begin === -1 ? lines : [...lines.slice(0, begin), ...lines.slice(end + 1)];
  const at = rest.findIndex((line) => /^providers:\s*(#.*)?$/.test(line));
  if (at === -1) {
    if (rest.some((line) => /^providers:/.test(line))) throw new SetupFailure("models_invalid");
    return [...rest, "providers:", ...region].join(eol) + eol;
  }
  checkOmpChildren(rest, at);
  return [...rest.slice(0, at + 1), ...region, ...rest.slice(at + 1)].join(eol) + eol;
}

export const applyOmp = (file: string, providers: OmpProvider[], key: string, now: number) =>
  writeThrough(file, (before) => ompApply(before, providers, key), now);
