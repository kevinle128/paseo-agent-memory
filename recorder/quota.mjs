// What each provider says when an account is out of quota, and what a normal reply says about usage.
// Not quota errors, which pass through unchanged: Claude 404 thread_not_found, a plain rate limit without
// `anthropic-ratelimit-unified-status: rejected`, Codex server_is_overloaded, agy 503 MODEL_CAPACITY_EXHAUSTED.
const HOUR = 3600_000;
const OTHER = { kind: "other" };

const json = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/** "165h28m11.4s", "595691.4s", "3600s" to milliseconds, or null. */
function duration(text) {
  const m = /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?$/.exec(String(text ?? "").trim());
  if (!m || (!m[1] && !m[2] && !m[3])) return null;
  return Math.round((Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0)) * 1000);
}

/** The time the quota comes back, in ms since the epoch. One hour from now when the provider does not say. */
export function resetFrom(tool, res, now) {
  const h = res.headers ?? {};
  const body = json(res.body) ?? {};
  if (tool === "claude") {
    const reset = Number(h["anthropic-ratelimit-unified-reset"]);
    if (Number.isFinite(reset) && reset > 0) return Math.round(reset * 1000);
    const retry = Number(h["retry-after"]);
    if (Number.isFinite(retry) && retry > 0) return now + Math.round(retry * 1000);
  } else if (tool === "codex") {
    const e = body.error ?? {};
    if (Number(e.resets_at) > 0) return Math.round(Number(e.resets_at) * 1000);
    if (Number(e.resets_in_seconds) > 0) return now + Math.round(Number(e.resets_in_seconds) * 1000);
  } else {
    const details = body.error?.details ?? [];
    const retry = duration(details.find((d) => /RetryInfo/.test(d["@type"] ?? ""))?.retryDelay);
    if (retry) return now + retry;
    const meta = duration(details.find((d) => d.metadata?.quotaResetDelay)?.metadata?.quotaResetDelay);
    if (meta) return now + meta;
  }
  return now + HOUR;
}

/** A whole HTTP reply. @returns {{kind: "quota", resetAt: number} | {kind: "other"}} */
export function classifyHttp(tool, res, now = Date.now()) {
  if (res.status !== 429) return OTHER;
  const h = res.headers ?? {};
  if (tool === "claude") return h["anthropic-ratelimit-unified-status"] === "rejected" ? { kind: "quota", resetAt: resetFrom(tool, res, now) } : OTHER;
  if (tool === "codex") return /usage_limit_reached/.test(json(res.body)?.error?.type ?? "") ? { kind: "quota", resetAt: resetFrom(tool, res, now) } : OTHER;
  return /RESOURCE_EXHAUSTED/.test(res.body ?? "") ? { kind: "quota", resetAt: resetFrom(tool, res, now) } : OTHER;
}

/** One Codex WebSocket message (text). `ok` marks the rate-limit frame a working turn carries. */
export function classifyWsFrame(text, now = Date.now()) {
  const j = json(text);
  if (!j || typeof j !== "object") return OTHER;
  if (j.type === "codex.rate_limits") return { kind: "ok" };
  if (j.type !== "error" && j.type !== "response.failed") return OTHER;
  const err = j.error ?? j.response?.error ?? {};
  if (!/usage_limit_reached/.test(err.type ?? err.code ?? "")) return OTHER;
  return { kind: "quota", resetAt: resetFrom("codex", { status: 429, headers: {}, body: JSON.stringify({ error: err }) }, now) };
}

/** What a reply that was served says about the account's quota (Claude only: the others have no such header). */
export function usageSignal(tool, headers) {
  if (tool !== "claude") return null;
  const s = headers?.["anthropic-ratelimit-unified-status"];
  return s === "allowed" || s === "allowed_warning" ? { state: "ok" } : null;
}
