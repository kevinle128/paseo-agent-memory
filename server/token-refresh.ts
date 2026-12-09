import type { LoginBlob, Tool } from "./login-store";

// The provider token calls, made from this machine with the tool's own client. Core never calls a provider.
const CLAUDE_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const CLAUDE_SCOPE = "user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload user:plugins";
const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
/** The version in the Claude Code user agent. Cloudflare answers 403 1010 to a client that does not look like the tool. */
const DEFAULT_CLAUDE_VERSION = "2.1.308";
const TIMEOUT_MS = 10_000;

export const DEFAULT_ENDPOINTS: Record<Tool, string> = {
  claude: "https://platform.claude.com/v1/oauth/token",
  codex: "https://auth.openai.com/oauth/token",
  agy: "https://oauth2.googleapis.com/token",
};

export interface RefresherOptions {
  fetch?: typeof fetch;
  now(): number;
  env: NodeJS.ProcessEnv;
  claudeVersion?: string;
  /** Replaces a token endpoint, for a test that must not touch a real account. */
  endpoints?: Partial<Record<Tool, string>>;
}

export interface RefreshFailure extends Error {
  reason: "invalid_grant" | "error";
}

/** The message is fixed text: a token never reaches an error or a log. */
function failure(reason: RefreshFailure["reason"], message: string): RefreshFailure {
  return Object.assign(new Error(message), { reason });
}

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string => (typeof value === "string" ? value : "");

/** The Antigravity OAuth app. Core sends it with the refresh command; it is used for that call and not kept. */
export interface OAuthClient {
  client_id: string;
  client_secret: string;
}

export function createRefresher(options: RefresherOptions): (tool: Tool, blob: LoginBlob, client?: OAuthClient) => Promise<LoginBlob> {
  const doFetch = options.fetch ?? fetch;
  const endpoint = (tool: Tool) => options.endpoints?.[tool] ?? DEFAULT_ENDPOINTS[tool];

  async function post(tool: Tool, headers: Record<string, string>, body: string): Promise<Obj> {
    let response: Response;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      response = await doFetch(endpoint(tool), { method: "POST", headers, body, signal: controller.signal });
    } catch {
      throw failure("error", `${tool}_refresh_network`);
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      let code = "";
      try {
        const parsed: unknown = await response.json();
        const error = isObj(parsed) ? parsed.error : undefined;
        code = typeof error === "string" ? error : isObj(error) ? str(error.code) || str(error.type) : "";
      } catch {
        // A body that is not JSON still gets classified by its status.
      }
      // Only a refused refresh token means the login is gone; any other failure may pass.
      // A 401 for a bad client, or one with no OAuth error at all (a proxy), says nothing about the refresh token.
      const refused =
        code === "invalid_grant" ||
        code.startsWith("refresh_token_") ||
        (response.status === 401 && code !== "" && code !== "invalid_client" && code !== "unauthorized_client");
      throw failure(refused ? "invalid_grant" : "error", `${tool}_refresh_http_${response.status}`);
    }
    try {
      const parsed: unknown = await response.json();
      if (isObj(parsed)) return parsed;
    } catch {
      // Falls through to the error below.
    }
    throw failure("error", `${tool}_refresh_bad_response`);
  }

  const expiresIn = (body: Obj): number => {
    const seconds = Number(body.expires_in);
    return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  };

  async function claude(blob: LoginBlob): Promise<LoginBlob> {
    const old = isObj(blob.claudeAiOauth) ? blob.claudeAiOauth : {};
    const version = options.claudeVersion ?? DEFAULT_CLAUDE_VERSION;
    const body = await post(
      "claude",
      { "content-type": "application/json", accept: "application/json", "user-agent": `claude-cli/${version} (external, cli)` },
      JSON.stringify({ grant_type: "refresh_token", refresh_token: str(old.refreshToken), client_id: CLAUDE_CLIENT_ID, scope: CLAUDE_SCOPE }),
    );
    const access = str(body.access_token);
    const seconds = expiresIn(body);
    if (!access || !seconds) throw failure("error", "claude_refresh_bad_response");
    return {
      ...blob,
      claudeAiOauth: { ...old, accessToken: access, refreshToken: str(body.refresh_token) || str(old.refreshToken), expiresAt: options.now() + seconds * 1000 },
    };
  }

  async function codex(blob: LoginBlob): Promise<LoginBlob> {
    const old = isObj(blob.tokens) ? blob.tokens : {};
    const body = await post(
      "codex",
      { "content-type": "application/json" },
      JSON.stringify({ grant_type: "refresh_token", client_id: CODEX_CLIENT_ID, refresh_token: str(old.refresh_token) }),
    );
    const access = str(body.access_token);
    if (!access) throw failure("error", "codex_refresh_bad_response");
    return {
      ...blob,
      tokens: {
        ...old,
        access_token: access,
        refresh_token: str(body.refresh_token) || str(old.refresh_token),
        id_token: str(body.id_token) || str(old.id_token),
        account_id: str(old.account_id),
      },
      last_refresh: new Date(options.now()).toISOString(),
    };
  }

  async function agy(blob: LoginBlob, client?: OAuthClient): Promise<LoginBlob> {
    const clientId = client?.client_id || options.env.ANTIGRAVITY_OAUTH_CLIENT_ID?.trim();
    const clientSecret = client?.client_secret || options.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET?.trim();
    if (!clientId || !clientSecret) throw failure("error", "agy_oauth_not_configured");
    const old = isObj(blob.token) ? blob.token : {};
    const body = await post(
      "agy",
      { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      new URLSearchParams({ grant_type: "refresh_token", refresh_token: str(old.refresh_token), client_id: clientId, client_secret: clientSecret }).toString(),
    );
    const access = str(body.access_token);
    const seconds = expiresIn(body);
    if (!access || !seconds) throw failure("error", "agy_refresh_bad_response");
    return {
      ...blob,
      // Google keeps the refresh token on refresh.
      token: { ...old, access_token: access, expiry: new Date(options.now() + seconds * 1000).toISOString(), expires_in: seconds },
    };
  }

  return (tool, blob, client) => (tool === "claude" ? claude(blob) : tool === "codex" ? codex(blob) : agy(blob, client));
}
