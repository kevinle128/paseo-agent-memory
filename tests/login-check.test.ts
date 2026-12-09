import { describe, expect, it } from "vitest";
import { accessEnded, checkLogin, loginOnly, pairFingerprint, sameLogin, toolOfBlob } from "../server/login-check";

const jwt = (exp: number) => `h.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.s`;
const claude = { claudeAiOauth: { accessToken: "a", refreshToken: "r", expiresAt: 1_800_000_000_000, scopes: [] } };
const codex = { OPENAI_API_KEY: null, tokens: { access_token: jwt(1_900_000_000), refresh_token: "r", id_token: "i", account_id: "x" } };
const agy = { token: { access_token: "ya29.a", refresh_token: "r", expiry: "2027-01-01T00:00:00Z" }, auth_method: "consumer" };

describe("checkLogin", () => {
  it("accepts a subscription login of each tool", () => {
    expect(checkLogin("claude", claude)).toEqual({ ok: true });
    expect(checkLogin("codex", codex)).toEqual({ ok: true });
    expect(checkLogin("agy", agy)).toEqual({ ok: true });
  });

  it("rejects API keys", () => {
    expect(checkLogin("claude", { claudeAiOauth: { ...claude.claudeAiOauth, accessToken: "sk-ant-api03-x" } })).toEqual({ ok: false, reason: "claude_api_key_rejected" });
    expect(checkLogin("claude", { ...claude, ANTHROPIC_API_KEY: "k" })).toEqual({ ok: false, reason: "claude_api_key_rejected" });
    expect(checkLogin("codex", { ...codex, OPENAI_API_KEY: "sk-live" })).toEqual({ ok: false, reason: "codex_api_key_rejected" });
    expect(checkLogin("agy", { ...agy, token: { ...agy.token, access_token: "AIzaSy-key" } })).toEqual({ ok: false, reason: "agy_api_key_rejected" });
  });

  it("rejects a login that is not OAuth", () => {
    expect(checkLogin("claude", {})).toEqual({ ok: false, reason: "claude_not_oauth_login" });
    expect(checkLogin("codex", { OPENAI_API_KEY: null, auth_mode: "apikey", tokens: codex.tokens })).toEqual({ ok: false, reason: "codex_not_chatgpt_mode" });
    expect(checkLogin("agy", { token: agy.token })).toEqual({ ok: false, reason: "agy_not_oauth_login" });
    expect(checkLogin("claude", null)).toEqual({ ok: false, reason: "blob_not_object" });
  });

  it("names the tool a login belongs to", () => {
    expect(toolOfBlob(claude)).toBe("claude");
    expect(toolOfBlob(codex)).toBe("codex");
    expect(toolOfBlob(agy)).toBe("agy");
    expect(toolOfBlob({ x: 1 })).toBeNull();
  });
});

describe("loginOnly", () => {
  it("keeps the subscription login and nothing else, so MCP logins and other fields never leave the machine", () => {
    expect(loginOnly("claude", { ...claude, mcpOAuth: { s: { token: "t" } }, other: 1 })).toEqual(claude);
    const withExtra = { ...codex, agent_identity: { x: 1 } };
    expect(loginOnly("codex", withExtra)).toEqual(codex);
    expect(loginOnly("agy", { ...agy, writer_id: "w", more: 1 })).toEqual(agy);
  });
});

describe("sameLogin", () => {
  it("compares the tokens, not the other fields", () => {
    expect(sameLogin("claude", { ...claude, mcpOAuth: { a: 1 } }, claude)).toBe(true);
    expect(sameLogin("claude", { claudeAiOauth: { ...claude.claudeAiOauth, accessToken: "b" } }, claude)).toBe(false);
    expect(sameLogin("codex", codex, { ...codex, last_refresh: "later" })).toBe(true);
    expect(sameLogin("agy", { ...agy, writer_id: "w2" }, { ...agy, writer_id: "w1" })).toBe(true);
    expect(sameLogin("agy", { ...agy, token: { ...agy.token, refresh_token: "other" } }, agy)).toBe(false);
  });
});

describe("pairFingerprint", () => {
  it("is a SHA-256 of the (access, refresh) pair, whatever else the login holds", () => {
    const f = pairFingerprint("claude", claude);
    expect(f).toMatch(/^[0-9a-f]{64}$/);
    expect(pairFingerprint("claude", { claudeAiOauth: { ...claude.claudeAiOauth, scopes: ["x"], expiresAt: 5 } })).toBe(f);
    expect(pairFingerprint("claude", { claudeAiOauth: { ...claude.claudeAiOauth, accessToken: "b" } })).not.toBe(f);
    expect(pairFingerprint("claude", { claudeAiOauth: { ...claude.claudeAiOauth, refreshToken: "z" } })).not.toBe(f);
  });

  it("keeps the two fields apart: moving a character from one to the other is another pair", () => {
    const one = pairFingerprint("agy", { token: { access_token: "ab", refresh_token: "c" } });
    const two = pairFingerprint("agy", { token: { access_token: "a", refresh_token: "bc" } });
    expect(one).not.toBe(two);
  });
});

describe("accessEnded", () => {
  const NOW = 1_800_000_000_000;
  const codexAt = (expSeconds: number) => ({ OPENAI_API_KEY: null, tokens: { access_token: jwt(expSeconds), refresh_token: "r", id_token: "i", account_id: "x" } });
  const agyAt = (iso: string) => ({ token: { access_token: "ya29.a", refresh_token: "r", expiry: iso }, auth_method: "consumer" });
  const claudeAt = (expiresAt: number) => ({ claudeAiOauth: { accessToken: "a", refreshToken: "r", expiresAt } });

  it("is true when the access token of any tool has ended, or ends right now", () => {
    expect(accessEnded("claude", claudeAt(NOW - 1), NOW)).toBe(true);
    expect(accessEnded("claude", claudeAt(NOW), NOW)).toBe(true);
    expect(accessEnded("codex", codexAt(NOW / 1000 - 5), NOW)).toBe(true);
    expect(accessEnded("agy", agyAt(new Date(NOW - 1000).toISOString()), NOW)).toBe(true);
  });

  it("is false while the token still lives", () => {
    expect(accessEnded("claude", claudeAt(NOW + 1), NOW)).toBe(false);
    expect(accessEnded("codex", codexAt(NOW / 1000 + 60), NOW)).toBe(false);
    expect(accessEnded("agy", agyAt(new Date(NOW + 60_000).toISOString()), NOW)).toBe(false);
  });

  it("counts a login that does not say when it ends as ended: Core would refuse it too", () => {
    expect(accessEnded("claude", { claudeAiOauth: { accessToken: "a", refreshToken: "r" } }, NOW)).toBe(true);
    expect(accessEnded("codex", { tokens: { access_token: "not-a-jwt" } }, NOW)).toBe(true);
    expect(accessEnded("agy", agyAt("not a date"), NOW)).toBe(true);
  });
});
