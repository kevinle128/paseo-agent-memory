import { describe, expect, it, vi } from "vitest";
import { createRefresher } from "../server/token-refresh";

const NOW = Date.UTC(2026, 11, 8, 1, 0, 0);
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const claudeBlob = { claudeAiOauth: { accessToken: "old-a", refreshToken: "old-r", expiresAt: 1, scopes: ["user:inference"], subscriptionType: "max" } };
const codexBlob = { OPENAI_API_KEY: null, tokens: { access_token: "old-a", refresh_token: "old-r", id_token: "old-i", account_id: "acc" }, last_refresh: "x" };
const agyBlob = { token: { access_token: "old-a", token_type: "Bearer", refresh_token: "g-r", expiry: "2026-01-01T00:00:00Z" }, auth_method: "consumer", id_token_email: "a@b.c" };

describe("claude refresh", () => {
  it("posts the refresh token with the Claude Code user agent and keeps the rest of the login", async () => {
    const fetchMock = vi.fn(async () => json(200, { access_token: "new-a", refresh_token: "new-r", expires_in: 28800 }));
    const refresh = createRefresher({ fetch: fetchMock as unknown as typeof fetch, now: () => NOW, env: {}, claudeVersion: "9.9.9" });
    const out = await refresh("claude", claudeBlob);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://platform.claude.com/v1/oauth/token");
    expect(init.method).toBe("POST");
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({ grant_type: "refresh_token", refresh_token: "old-r", client_id: "9d1c250a-e61b-44d9-88ed-5944d1962f5e" });
    expect((init.headers as Record<string, string>)["user-agent"]).toBe("claude-cli/9.9.9 (external, cli)");
    expect(out).toEqual({
      claudeAiOauth: { accessToken: "new-a", refreshToken: "new-r", expiresAt: NOW + 28800 * 1000, scopes: ["user:inference"], subscriptionType: "max" },
    });
  });

  it("reports invalid_grant when the provider refuses the refresh token", async () => {
    const refresh = createRefresher({ fetch: (async () => json(400, { error: "invalid_grant" })) as unknown as typeof fetch, now: () => NOW, env: {} });
    await expect(refresh("claude", claudeBlob)).rejects.toMatchObject({ reason: "invalid_grant" });
  });

  it("reports a plain error for a server failure and keeps token text out of the message", async () => {
    const refresh = createRefresher({ fetch: (async () => json(503, { error: "overloaded", detail: "old-r" })) as unknown as typeof fetch, now: () => NOW, env: {} });
    const failure = await refresh("claude", claudeBlob).catch((e: Error & { reason?: string }) => e);
    expect(failure).toMatchObject({ reason: "error" });
    expect((failure as Error).message).not.toContain("old-r");
  });

  it("fails when the answer has no access token", async () => {
    const refresh = createRefresher({ fetch: (async () => json(200, { expires_in: 10 })) as unknown as typeof fetch, now: () => NOW, env: {} });
    await expect(refresh("claude", claudeBlob)).rejects.toMatchObject({ reason: "error" });
  });
});

describe("codex refresh", () => {
  it("rotates the tokens, keeps the account id and stamps last_refresh", async () => {
    const fetchMock = vi.fn(async () => json(200, { access_token: "new-a", refresh_token: "new-r", id_token: "new-i" }));
    const refresh = createRefresher({ fetch: fetchMock as unknown as typeof fetch, now: () => NOW, env: {} });
    const out = await refresh("codex", codexBlob);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://auth.openai.com/oauth/token");
    expect(JSON.parse(init.body as string)).toEqual({ grant_type: "refresh_token", client_id: "app_EMoamEEZ73f0CkXaXp7hrann", refresh_token: "old-r" });
    expect(out).toEqual({
      OPENAI_API_KEY: null,
      tokens: { access_token: "new-a", refresh_token: "new-r", id_token: "new-i", account_id: "acc" },
      last_refresh: new Date(NOW).toISOString(),
    });
  });

  it("keeps the old refresh token when the answer has none", async () => {
    const refresh = createRefresher({ fetch: (async () => json(200, { access_token: "new-a", id_token: "new-i" })) as unknown as typeof fetch, now: () => NOW, env: {} });
    const out = (await refresh("codex", codexBlob)) as { tokens: { refresh_token: string } };
    expect(out.tokens.refresh_token).toBe("old-r");
  });
});

describe("agy refresh", () => {
  it("needs the OAuth app from the environment and says so when it is missing", async () => {
    const fetchMock = vi.fn();
    const refresh = createRefresher({ fetch: fetchMock as unknown as typeof fetch, now: () => NOW, env: {} });
    await expect(refresh("agy", agyBlob)).rejects.toMatchObject({ reason: "error", message: "agy_oauth_not_configured" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses the OAuth app that Core sent with the command, and needs nothing in the daemon environment", async () => {
    const fetchMock = vi.fn(async () => json(200, { access_token: "new-a", expires_in: 3600 }));
    const refresh = createRefresher({ fetch: fetchMock as unknown as typeof fetch, now: () => NOW, env: {} });
    await refresh("agy", agyBlob, { client_id: "core-cid", client_secret: "core-secret" });
    const form = new URLSearchParams((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(form.get("client_id")).toBe("core-cid");
    expect(form.get("client_secret")).toBe("core-secret");
  });

  it("does not put the OAuth app into an error message", async () => {
    const refresh = createRefresher({ fetch: (async () => json(400, { error: "invalid_client" })) as unknown as typeof fetch, now: () => NOW, env: {} });
    const failure = await refresh("agy", agyBlob, { client_id: "core-cid", client_secret: "core-secret" }).catch((e: Error) => e);
    expect((failure as Error).message).not.toContain("core-secret");
    expect((failure as Error).message).not.toContain("core-cid");
  });

  it("posts a form, keeps the refresh token (Google does not rotate it) and sets the expiry", async () => {
    const fetchMock = vi.fn(async () => json(200, { access_token: "new-a", expires_in: 3600 }));
    const refresh = createRefresher({
      fetch: fetchMock as unknown as typeof fetch,
      now: () => NOW,
      env: { ANTIGRAVITY_OAUTH_CLIENT_ID: "cid", ANTIGRAVITY_OAUTH_CLIENT_SECRET: "csecret" },
    });
    const out = await refresh("agy", agyBlob);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://oauth2.googleapis.com/token");
    const form = new URLSearchParams(init.body as string);
    expect(form.get("grant_type")).toBe("refresh_token");
    expect(form.get("refresh_token")).toBe("g-r");
    expect(form.get("client_id")).toBe("cid");
    expect(out).toEqual({
      token: { access_token: "new-a", token_type: "Bearer", refresh_token: "g-r", expiry: new Date(NOW + 3600 * 1000).toISOString(), expires_in: 3600 },
      auth_method: "consumer",
      id_token_email: "a@b.c",
    });
  });
});

describe("endpoints", () => {
  it("can point at a stub token endpoint, for tests on a machine with real logins", async () => {
    const fetchMock = vi.fn(async () => json(200, { access_token: "new-a", refresh_token: "new-r", expires_in: 60 }));
    const refresh = createRefresher({
      fetch: fetchMock as unknown as typeof fetch,
      now: () => NOW,
      env: {},
      endpoints: { claude: "http://127.0.0.1:9/claude" },
    });
    await refresh("claude", claudeBlob);
    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe("http://127.0.0.1:9/claude");
  });
});
