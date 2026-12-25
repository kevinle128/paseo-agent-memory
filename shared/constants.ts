// RFC 6761 ".invalid" never resolves; the real address is typed by the user.
export const PLACEHOLDER_ORIGIN = "https://agent-memory.invalid";
// The public VTC Agent-Memory Panel; a host that saved the placeholder still counts as not configured.
export const DEFAULT_ORIGIN = "https://am.vtczone.vn";
// The earlier default, reachable on the tailnet only. The Panel now puts DEFAULT_ORIGIN in its login links,
// so a host that saved this address is moved to DEFAULT_ORIGIN (see `canonicalOrigin`).
export const LEGACY_DEFAULT_ORIGIN = "https://vtc.taildae6a9.ts.net:8126";
// Hosts of proxies that are retired. A client route that an earlier version wrote there still points at them, and they
// refuse model requests with 403, so the route is removed even though the proxy address of the login is now another host.
export const RETIRED_PROXY_HOSTS: readonly string[] = ["vtc.taildae6a9.ts.net"];
export const DATA_DIR_NAME = "paseo-agent-memory";
/** The key of this plugin in the daemon config, and the `id` of its manifest. */
export const PLUGIN_ID = "paseo-agent-memory";
export const RENEW_WINDOW_MS = 24 * 60 * 60 * 1000;
export const HTTP_TIMEOUT_MS = 15_000;
export const DEVICE_SLOW_DOWN_STEP_S = 5; // RFC 8628 section 3.5
export const DEVICE_MAX_INTERVAL_S = 60;
export const CLAIM_MIN_INTERVAL_S = 60;
export const CLAIM_MAX_BACKOFF_S = 15 * 60;
export const DEFAULT_INSTANCE_ID = "default";
// The Panel serves one read-only MCP server; Paseo adds it to every agent, except the families below.
export const MCP_SERVER_NAME = "agent-memory";
export const MCP_PATH = "/api/v1/mcp";
// Paseo refuses to open a Pi agent that has an MCP entry but no MCP support of its own. Antigravity gets the server from its own config file.
export const MCP_EXCLUDED_FAMILIES = ["pi", "antigravity"] as const;

// The Core path of the device channel, which Core defines.
export const DEVICE_CHANNEL_PATH = "/v1/devices/connect";
