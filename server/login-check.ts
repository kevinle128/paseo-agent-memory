import type { LoginBlob, Tool } from "./login-store";

export type LoginCheck = { ok: true } | { ok: false; reason: string };

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string => (typeof value === "string" ? value : "");

const API_KEY_FIELD = /api[_-]?key|auth[_-]?token$/i;

/** True when a field (up to 3 levels deep) is named like an API key and holds a value. */
function hasApiKeyField(value: unknown, depth = 0): boolean {
  if (!isObj(value) || depth > 3) return false;
  return Object.entries(value).some(
    ([key, inner]) => (API_KEY_FIELD.test(key) && inner !== null && inner !== undefined && inner !== "") || hasApiKeyField(inner, depth + 1),
  );
}

/**
 * Only a subscription OAuth login may be stored or applied. This is the plugin's own check, run before a login
 * from Core is written to a tool, so an API key never reaches a store. A login has no refresh token here.
 */
export function checkLogin(tool: Tool, blob: unknown): LoginCheck {
  if (!isObj(blob)) return { ok: false, reason: "blob_not_object" };
  if (tool === "claude") {
    if (hasApiKeyField(blob)) return { ok: false, reason: "claude_api_key_rejected" };
    const oauth = blob.claudeAiOauth;
    if (!isObj(oauth)) return { ok: false, reason: "claude_not_oauth_login" };
    const access = str(oauth.accessToken);
    if (!access || access.startsWith("sk-ant-api")) return { ok: false, reason: "claude_api_key_rejected" };
    return { ok: true };
  }
  if (tool === "codex") {
    const key = blob.OPENAI_API_KEY;
    if ((key !== null && key !== undefined && key !== "") || hasApiKeyField(blob)) return { ok: false, reason: "codex_api_key_rejected" };
    if (blob.auth_mode !== undefined && blob.auth_mode !== "chatgpt") return { ok: false, reason: "codex_not_chatgpt_mode" };
    const tokens = blob.tokens;
    if (!isObj(tokens)) return { ok: false, reason: "codex_not_chatgpt_mode" };
    if (!str(tokens.access_token) || !str(tokens.id_token) || !str(tokens.account_id)) {
      return { ok: false, reason: "codex_tokens_missing" };
    }
    return { ok: true };
  }
  if (hasApiKeyField(blob)) return { ok: false, reason: "agy_api_key_rejected" };
  if (blob.auth_method !== "consumer" || !isObj(blob.token)) return { ok: false, reason: "agy_not_oauth_login" };
  const access = str(blob.token.access_token);
  if (!access || access.startsWith("AIza")) return { ok: false, reason: "agy_api_key_rejected" };
  return { ok: true };
}

/** A login blob does not name its tool; its shape does. */
export function toolOfBlob(blob: LoginBlob): Tool | null {
  if (isObj(blob.claudeAiOauth)) return "claude";
  if (isObj(blob.tokens)) return "codex";
  if (isObj(blob.token) && blob.auth_method !== undefined) return "agy";
  return null;
}

/**
 * The same login with an empty refresh token (a field that is there and empty, not a missing one). A refresh token
 * never stays on this machine: a store holds it empty, so no tool tries to refresh by itself.
 */
export function withoutRefreshToken(tool: Tool, blob: LoginBlob): LoginBlob {
  return withRefreshToken(tool, blob, "");
}

/** The login with this refresh token in it, for one refresh call in memory. The result is never written anywhere. */
export function withRefreshToken(tool: Tool, blob: LoginBlob, refreshToken: string): LoginBlob {
  if (tool === "claude") return { ...blob, claudeAiOauth: { ...(isObj(blob.claudeAiOauth) ? blob.claudeAiOauth : {}), refreshToken } };
  if (tool === "codex") return { ...blob, tokens: { ...(isObj(blob.tokens) ? blob.tokens : {}), refresh_token: refreshToken } };
  return { ...blob, token: { ...(isObj(blob.token) ? blob.token : {}), refresh_token: refreshToken } };
}

/** The access token of a login. Two logins are the same login when this token is the same. */
function accessOf(tool: Tool, blob: LoginBlob): unknown {
  if (tool === "claude") return isObj(blob.claudeAiOauth) ? blob.claudeAiOauth.accessToken : undefined;
  if (tool === "codex") return isObj(blob.tokens) ? blob.tokens.access_token : undefined;
  return isObj(blob.token) ? blob.token.access_token : undefined;
}

/** The two logins hold the same access token; the refresh token is never kept here, so it does not count. */
export function sameLogin(tool: Tool, a: LoginBlob, b: LoginBlob): boolean {
  return accessOf(tool, a) === accessOf(tool, b);
}

/**
 * Has the access token of this login ended? A login that does not say when it ends counts as ended, because Core
 * refuses such a login too. This is a validity check only: nothing is ever ordered by expiry.
 */
export function accessEnded(tool: Tool, blob: LoginBlob, nowMs: number): boolean {
  let endsAt = 0;
  if (tool === "claude") {
    const value = isObj(blob.claudeAiOauth) ? blob.claudeAiOauth.expiresAt : undefined;
    endsAt = typeof value === "number" ? value : 0;
  } else if (tool === "agy") {
    const parsed = isObj(blob.token) ? Date.parse(str(blob.token.expiry)) : NaN;
    endsAt = Number.isFinite(parsed) ? parsed : 0;
  } else {
    const part = (isObj(blob.tokens) ? str(blob.tokens.access_token) : "").split(".")[1];
    try {
      const exp = part ? (JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as { exp?: unknown }).exp : undefined;
      endsAt = typeof exp === "number" ? exp * 1000 : 0;
    } catch {
      endsAt = 0;
    }
  }
  return !(endsAt > nowMs);
}
