import { readFile } from "node:fs/promises";
import { claudeConfig } from "./claude-config";
import type { LoginBlob, Tool } from "./login-store";

/** Who a login in a tool's store belongs to. Only an e-mail or an account id: never a token. */
export interface Identity {
  email?: string;
  id?: string;
}

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string => (typeof value === "string" ? value : "");
const lower = (value: string) => value.trim().toLowerCase();

/**
 * Codex and Antigravity name the account inside the login (`tokens.account_id`, `id_token_email`). Claude Code's login
 * holds no identity: it is in `oauthAccount` of `~/.claude.json` (or of the file under CLAUDE_CONFIG_DIR).
 */
export async function readIdentity(tool: Tool, blob: LoginBlob, where: { home: string; env: NodeJS.ProcessEnv }): Promise<Identity | null> {
  if (tool === "codex") {
    const id = isObj(blob.tokens) ? str(blob.tokens.account_id) : "";
    return id ? { id } : null;
  }
  if (tool === "agy") {
    const email = lower(str(blob.id_token_email));
    return email ? { email } : null;
  }
  const file = claudeConfig(where).identityFile;
  try {
    const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
    const account = isObj(parsed) && isObj(parsed.oauthAccount) ? parsed.oauthAccount : null;
    const email = account ? lower(str(account.emailAddress)) : "";
    const id = account ? str(account.accountUuid) : "";
    if (!email && !id) return null;
    return { ...(email ? { email } : {}), ...(id ? { id } : {}) };
  } catch {
    return null;
  }
}

/**
 * Does a login found in the store belong to the account assigned to this tool? `unknown` when there is nothing to
 * compare: that is never treated as a match.
 */
export function identityMatches(tool: Tool, found: Identity | null, assigned: { email: string; blob: LoginBlob }): "match" | "mismatch" | "unknown" {
  if (!found) return "unknown";
  if (tool === "codex") {
    const have = isObj(assigned.blob.tokens) ? str(assigned.blob.tokens.account_id) : "";
    if (!found.id || !have) return "unknown";
    return found.id === have ? "match" : "mismatch";
  }
  const want = lower(assigned.email) || (tool === "agy" ? lower(str(assigned.blob.id_token_email)) : "");
  const have = lower(found.email ?? "");
  if (!have || !want) return "unknown";
  return have === want ? "match" : "mismatch";
}
