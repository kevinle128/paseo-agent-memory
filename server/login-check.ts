import { createHash } from "node:crypto";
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
 * Only a subscription OAuth login may be stored or applied. This is the plugin's own check, run before
 * an upload and before a login from Core is written to a tool, so an API key never reaches a store.
 */
export function checkLogin(tool: Tool, blob: unknown): LoginCheck {
  if (!isObj(blob)) return { ok: false, reason: "blob_not_object" };
  if (tool === "claude") {
    if (hasApiKeyField(blob)) return { ok: false, reason: "claude_api_key_rejected" };
    const oauth = blob.claudeAiOauth;
    if (!isObj(oauth)) return { ok: false, reason: "claude_not_oauth_login" };
    const access = str(oauth.accessToken);
    if (!access || access.startsWith("sk-ant-api")) return { ok: false, reason: "claude_api_key_rejected" };
    if (!str(oauth.refreshToken)) return { ok: false, reason: "claude_refresh_token_missing" };
    return { ok: true };
  }
  if (tool === "codex") {
    const key = blob.OPENAI_API_KEY;
    if ((key !== null && key !== undefined && key !== "") || hasApiKeyField(blob)) return { ok: false, reason: "codex_api_key_rejected" };
    if (blob.auth_mode !== undefined && blob.auth_mode !== "chatgpt") return { ok: false, reason: "codex_not_chatgpt_mode" };
    const tokens = blob.tokens;
    if (!isObj(tokens)) return { ok: false, reason: "codex_not_chatgpt_mode" };
    if (!str(tokens.access_token) || !str(tokens.refresh_token) || !str(tokens.id_token) || !str(tokens.account_id)) {
      return { ok: false, reason: "codex_tokens_missing" };
    }
    return { ok: true };
  }
  if (hasApiKeyField(blob)) return { ok: false, reason: "agy_api_key_rejected" };
  if (blob.auth_method !== "consumer" || !isObj(blob.token)) return { ok: false, reason: "agy_not_oauth_login" };
  const access = str(blob.token.access_token);
  if (!access || access.startsWith("AIza")) return { ok: false, reason: "agy_api_key_rejected" };
  if (!str(blob.token.refresh_token)) return { ok: false, reason: "agy_refresh_token_missing" };
  return { ok: true };
}

/** A login blob does not name its tool; its shape does. */
export function toolOfBlob(blob: LoginBlob): Tool | null {
  if (isObj(blob.claudeAiOauth)) return "claude";
  if (isObj(blob.tokens)) return "codex";
  if (isObj(blob.token) && blob.auth_method !== undefined) return "agy";
  return null;
}

const pick = (source: Obj, keys: string[]): Obj => Object.fromEntries(keys.filter((key) => source[key] !== undefined).map((key) => [key, source[key]]));

/**
 * Only the subscription login of a store, without the other fields it may hold (Claude Code's MCP logins, Antigravity's
 * writer id). This is what leaves the machine and what the cache keeps.
 */
export function loginOnly(tool: Tool, blob: LoginBlob): LoginBlob {
  if (tool === "claude") {
    const oauth = isObj(blob.claudeAiOauth) ? blob.claudeAiOauth : {};
    return { claudeAiOauth: pick(oauth, ["accessToken", "refreshToken", "expiresAt", "scopes", "subscriptionType"]) };
  }
  if (tool === "codex") {
    const tokens = isObj(blob.tokens) ? blob.tokens : {};
    return { ...pick(blob, ["OPENAI_API_KEY", "auth_mode", "last_refresh"]), tokens: pick(tokens, ["access_token", "refresh_token", "id_token", "account_id"]) };
  }
  const token = isObj(blob.token) ? blob.token : {};
  return { token: pick(token, ["access_token", "token_type", "refresh_token", "expiry", "expires_in"]), ...pick(blob, ["auth_method", "id_token_email", "project"]) };
}

/** The two tokens that identify a login: the access token and the refresh token. */
function pairOf(tool: Tool, blob: LoginBlob): [unknown, unknown] {
  if (tool === "claude") {
    const o = isObj(blob.claudeAiOauth) ? blob.claudeAiOauth : {};
    return [o.accessToken, o.refreshToken];
  }
  if (tool === "codex") {
    const t = isObj(blob.tokens) ? blob.tokens : {};
    return [t.access_token, t.refresh_token];
  }
  const t = isObj(blob.token) ? blob.token : {};
  return [t.access_token, t.refresh_token];
}

/** The two logins are the same pair (access token, refresh token); nothing else about them counts. */
export function sameLogin(tool: Tool, a: LoginBlob, b: LoginBlob): boolean {
  return JSON.stringify(pairOf(tool, a)) === JSON.stringify(pairOf(tool, b));
}

/** A SHA-256 of the pair, so the plugin can remember a login it has replaced without keeping a token. */
export function pairFingerprint(tool: Tool, blob: LoginBlob): string {
  return createHash("sha256").update(JSON.stringify(pairOf(tool, blob))).digest("hex");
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
