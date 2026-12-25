import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { providerFamily } from "../shared/provider-family";
import { backupFile, writeAtomic } from "./harness-files";
import type { Tool } from "./login-store";

/**
 * The variables that make a tool use an API key or another endpoint instead of its subscription login.
 * This is the one list: the open hook and the shell profile both read it.
 */
export const STRIPPED_ENV_VARS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_API_BASE",
  "CODEX_API_KEY",
  "GEMINI_API_KEY",
  "GEMINI_BASE_URL",
  "GOOGLE_API_KEY",
  "GOOGLE_GEMINI_BASE_URL",
  "AGY_LLM_GATEWAY_URL",
  // A refresh token never reaches a CLI: with none, Claude Code does not refresh by itself.
  "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
] as const;

/** The variable that points Codex's token refresh at this plugin's local endpoint. */
export const CODEX_REFRESH_URL_VAR = "CODEX_REFRESH_TOKEN_URL_OVERRIDE";

/**
 * The agent open hook step for Codex: the session refreshes its token through the plugin's endpoint, which answers
 * with the login Core pushed. `url` is read at each open, so a restarted endpoint is used by the next session.
 */
export function createCodexRefreshHook(deps: { url(): Promise<string | null> }) {
  return async <Request extends OpenRequest & { provider: string }>({ request }: { request: Request }): Promise<Request | undefined> => {
    if (providerFamily(request.provider) !== "codex") return undefined;
    const url = await deps.url();
    return url ? { ...request, env: { ...request.env, [CODEX_REFRESH_URL_VAR]: url } } : undefined;
  };
}

/**
 * The launch env without the listed variables, or null when it already is clean. The request env holds the
 * values the launch set; a value that only the daemon environment holds would still reach the child, so it
 * is blanked there.
 */
export function stripSessionEnv(
  env: Record<string, string>,
  daemonEnv: NodeJS.ProcessEnv,
): Record<string, string> | null {
  const out = { ...env };
  let changed = false;
  for (const name of STRIPPED_ENV_VARS) {
    if (name in out) {
      delete out[name];
      changed = true;
    }
    if (daemonEnv[name]) {
      out[name] = "";
      changed = true;
    }
  }
  return changed ? out : null;
}

interface OpenRequest {
  env: Record<string, string>;
}

/** Handler for the agent open hook, for every provider. It never throws and never logs a value. */
export function createEnvStripHook(deps: { daemonEnv(): NodeJS.ProcessEnv }) {
  return async <Request extends OpenRequest>({ request }: { request: Request }): Promise<Request | undefined> => {
    const env = stripSessionEnv(request.env, deps.daemonEnv());
    return env ? { ...request, env } : undefined;
  };
}

// ---------------------------------------------------------------------------------------------------
// Shell profile: native sessions read it, so it carries the same unset lines.

const BEGIN = "# >>> agent-memory account env (managed) >>>";
const END = "# <<< agent-memory account env (managed) <<<";

/** The tools whose calls go through the local recorder, with the variables each one needs (POSIX shells only). */
export interface RecorderProfile {
  port: number;
  tools: { tool: Tool; env: Record<string, string> }[];
}

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

export function profileBlock(kind: "posix" | "powershell", recorder?: RecorderProfile, codexRefreshFile?: string): string {
  const lines =
    kind === "posix"
      ? STRIPPED_ENV_VARS.map((name) => `unset ${name}`)
      : STRIPPED_ENV_VARS.map((name) => `Remove-Item Env:${name} -ErrorAction SilentlyContinue`);
  // The address is read from a private file that exists only while the machine has a Codex login from Core: a Codex
  // with the person's own login keeps its own refresh, and the secret in the address is not written into a profile that
  // other users may be able to read.
  if (codexRefreshFile) {
    lines.push(
      kind === "posix"
        ? `if [ -r ${shellQuote(codexRefreshFile)} ]; then export ${CODEX_REFRESH_URL_VAR}="$(cat ${shellQuote(codexRefreshFile)})"; fi`
        : `if (Test-Path -LiteralPath '${codexRefreshFile.replace(/'/g, "''")}') { $env:${CODEX_REFRESH_URL_VAR} = (Get-Content -LiteralPath '${codexRefreshFile.replace(/'/g, "''")}' -Raw).Trim() }`,
    );
  }
  // A function per tool, so only that command goes through the recorder; other programs keep a direct connection.
  // `eval` and the alias test keep a user's own alias for the tool: defining a function over an alias is a parse error in
  // zsh and bash, which would stop the rest of the file. With an alias the tool is not recorded in that shell.
  if (kind === "posix" && recorder) {
    for (const { tool, env } of recorder.tools) {
      const vars = Object.entries(env).map(([k, v]) => `${k}=${shellQuote(v)}`).join(" ");
      // The bundle is checked at each call: OpenSSL and Go clients treat a missing SSL_CERT_FILE as "no roots", so without
      // the file the tool runs direct, as if the recorder were off.
      const bundle = env.SSL_CERT_FILE;
      const body = bundle
        ? `if [ -f ${shellQuote(bundle)} ]; then ${vars} command ${tool} "$@"; else command ${tool} "$@"; fi`
        : `${vars} command ${tool} "$@"`;
      lines.push(`alias ${tool} >/dev/null 2>&1 || eval ${shellQuote(`${tool}() { ${body}; }`)}`);
    }
  }
  return [BEGIN, ...lines, END, ""].join("\n");
}

function withBlock(text: string | null, block: string): string {
  const base = removeBlock(text ?? "");
  return `${base}${base && !base.endsWith("\n") ? "\n" : ""}${block}`;
}

function removeBlock(text: string): string {
  const start = text.indexOf(BEGIN);
  if (start < 0) return text;
  const end = text.indexOf(END, start);
  if (end < 0) return text;
  return text.slice(0, start) + text.slice(end + END.length).replace(/^\n/, "");
}

interface ProfileOptions {
  home: string;
  platform: NodeJS.Platform;
  /** Tools to send through the recorder; none when the recorder is not in use. */
  recorder?: RecorderProfile;
  /** The user's login shell (`$SHELL`). It decides whether a missing `.bash_profile` is created. */
  shell?: string;
  /** The private file that holds the address of the plugin's local endpoint for Codex's token refresh (present only while it applies). */
  codexRefreshFile?: string;
}

const BASH_LOGIN_FILES = [".bash_profile", ".bash_login", ".profile"];
const POSIX_PROFILE_FILES = [".zshenv", ".zshrc", ".zlogin", ".bashrc", ...BASH_LOGIN_FILES];

const exists = (file: string) => access(file).then(() => true, () => false);

/**
 * Where the block goes. Each kind of shell reads a different file, and the block has to be in the one it reads,
 * after whatever the user exported there:
 * - zsh reads `.zshenv` always, `.zshrc` in an interactive shell and `.zlogin` last in a login shell, so `.zshenv`
 *   and `.zshrc` get it, and `.zlogin` too when the user has one (it is never created);
 * - a bash login shell reads the first of `.bash_profile`, `.bash_login`, `.profile` (and not `.bashrc`), so the
 *   first that exists gets it, and `.bash_profile` is created only when none exists and bash is the login shell;
 * - an interactive bash that is not a login shell reads `.bashrc`.
 */
async function profileFiles({ home, platform, shell }: ProfileOptions): Promise<{ file: string; kind: "posix" | "powershell" }[]> {
  if (platform === "win32") {
    return [
      { file: join(home, "Documents", "PowerShell", "Microsoft.PowerShell_profile.ps1"), kind: "powershell" },
      { file: join(home, "Documents", "WindowsPowerShell", "Microsoft.PowerShell_profile.ps1"), kind: "powershell" },
    ];
  }
  const names = [".zshenv", ".zshrc", ".bashrc"];
  let login: string | undefined;
  for (const name of BASH_LOGIN_FILES) {
    if (await exists(join(home, name))) {
      login = name;
      break;
    }
  }
  if (await exists(join(home, ".zlogin"))) names.push(".zlogin");
  if (!login && /bash$/.test(shell ?? "")) login = ".bash_profile";
  if (login) names.push(login);
  return names.map((name) => ({ file: join(home, name), kind: "posix" as const }));
}

async function readIfExists(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Adds the block to each profile, with a backup of a file that exists. Running it again changes nothing. */
export async function writeProfileBlocks(options: ProfileOptions & { now: number }): Promise<void> {
  for (const { file, kind } of await profileFiles(options)) {
    const current = await readIfExists(file);
    const next = withBlock(current, profileBlock(kind, options.recorder, options.codexRefreshFile));
    if (next === current) continue;
    if (current !== null && !current.includes(BEGIN)) await backupFile(file, options.now);
    // Same mode as the file had (a new file gets 600), and a link is written through, not replaced.
    await writeAtomic(file, next);
  }
}

/** Takes the block out of every file that has it. A file the plugin created and that is empty afterwards stays. */
export async function removeProfileBlocks(options: ProfileOptions): Promise<void> {
  const files = options.platform === "win32" ? (await profileFiles(options)).map((entry) => entry.file) : POSIX_PROFILE_FILES.map((name) => join(options.home, name));
  for (const file of files) {
    const current = await readIfExists(file);
    if (current === null || !current.includes(BEGIN)) continue;
    await writeAtomic(file, removeBlock(current));
  }
}
