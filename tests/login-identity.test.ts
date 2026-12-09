import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { identityMatches, readIdentity } from "../server/login-identity";

const jwt = (exp: number) => `h.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.s`;
const codex = (accountId: string, exp = 1_900_000_000) => ({
  OPENAI_API_KEY: null,
  tokens: { access_token: jwt(exp), refresh_token: "r", id_token: "i", account_id: accountId },
});
const agy = (email: string) => ({ token: { access_token: "ya29", refresh_token: "r", expiry: "2027-01-01T00:00:00Z" }, auth_method: "consumer", id_token_email: email });
const claude = { claudeAiOauth: { accessToken: "a", refreshToken: "r", expiresAt: 1_800_000_000_000 } };

describe("readIdentity", () => {
  it("reads the Codex account id from the login", async () => {
    expect(await readIdentity("codex", codex("acc-1"), { home: "/nowhere", env: {} })).toEqual({ id: "acc-1" });
  });

  it("reads the Antigravity e-mail from the login, lower-cased", async () => {
    expect(await readIdentity("agy", agy("Dale@Example.com"), { home: "/nowhere", env: {} })).toEqual({ email: "dale@example.com" });
  });

  it("reads Claude's e-mail and account id from oauthAccount in ~/.claude.json", async () => {
    const home = await mkdtemp(join(tmpdir(), "pam-id-"));
    await writeFile(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "A@X.com", accountUuid: "uuid-1" }, other: 1 }));
    expect(await readIdentity("claude", claude, { home, env: {} })).toEqual({ email: "a@x.com", id: "uuid-1" });
  });

  it("looks in CLAUDE_CONFIG_DIR when it is set", async () => {
    const home = await mkdtemp(join(tmpdir(), "pam-id-"));
    const dir = join(home, "cfg");
    await mkdir(dir);
    await writeFile(join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "c@x.com" } }));
    expect(await readIdentity("claude", claude, { home, env: { CLAUDE_CONFIG_DIR: dir } })).toEqual({ email: "c@x.com" });
  });

  it("gives null when the identity cannot be read", async () => {
    const home = await mkdtemp(join(tmpdir(), "pam-id-"));
    expect(await readIdentity("claude", claude, { home, env: {} })).toBeNull();
    await writeFile(join(home, ".claude.json"), "{ not json");
    expect(await readIdentity("claude", claude, { home, env: {} })).toBeNull();
    await writeFile(join(home, ".claude.json"), JSON.stringify({ oauthAccount: {} }));
    expect(await readIdentity("claude", claude, { home, env: {} })).toBeNull();
    expect(await readIdentity("agy", { token: {}, auth_method: "consumer" }, { home, env: {} })).toBeNull();
    expect(await readIdentity("codex", { tokens: {} }, { home, env: {} })).toBeNull();
  });
});

describe("identityMatches", () => {
  const held = codex("acc-1");
  it("compares Codex by account id", () => {
    expect(identityMatches("codex", { id: "acc-1" }, { email: "", blob: held })).toBe("match");
    expect(identityMatches("codex", { id: "acc-2" }, { email: "", blob: held })).toBe("mismatch");
  });

  it("compares Claude and agy by e-mail, ignoring case", () => {
    expect(identityMatches("claude", { email: "a@x.com" }, { email: "A@x.com", blob: claude })).toBe("match");
    expect(identityMatches("agy", { email: "b@x.com" }, { email: "a@x.com", blob: agy("a@x.com") })).toBe("mismatch");
  });

  it("says unknown when either side has nothing to compare", () => {
    expect(identityMatches("claude", null, { email: "a@x.com", blob: claude })).toBe("unknown");
    expect(identityMatches("claude", { email: "a@x.com" }, { email: "", blob: claude })).toBe("unknown");
    expect(identityMatches("codex", { email: "a@x.com" }, { email: "", blob: held })).toBe("unknown");
  });
});
