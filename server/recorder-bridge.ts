import type { AssignOutcome, AgentState, RefusalReason } from "./account-sync";
import { accessEnded } from "./login-check";
import type { LoginBlob, Tool } from "./login-store";

const TOOLS: readonly string[] = ["claude", "codex", "agy"];
/** Tools whose request the recorder holds until an ended login is renewed. Codex has its own refresh endpoint. */
const RENEWED_TOOLS: readonly string[] = ["claude", "agy"];
/** A request whose access token ends within this time is treated as ended. */
export const RENEW_MARGIN_MS = 60_000;
/** How long a held request waits for Core to give the renewed login. */
export const RENEW_BUDGET_MS = 25_000;

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string => (typeof value === "string" ? value : "");
const positive = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value > 0;

/** One refusal report per account in this time; Core throttles again on its side. */
export const REFUSAL_REPORT_EVERY_MS = 60_000;

/** Failures of one tool this close after a move belong to the move, not to the account it went to. */
export const QUOTA_MOVE_WINDOW_MS = 60_000;

/** What a move after a quota answer came to. `fromAccount` is the account that was out of quota. `joined`: the answer reused a move made a moment before, it did not make one. */
export type QuotaMove =
  | { ok: true; joined?: boolean; fromAccount: string; account: string; email: string; from: { project?: string }; to: { authorization?: string; accountId?: string; project?: string } }
  | { ok: false; reason: string };

export interface RecorderBridgeDeps {
  sync: {
    applied(): Promise<AgentState["applied"]>;
    reportQuota(report: { account: string; tool: Tool; state: "exhausted" | "ok"; resetAt?: number; observedAt: number }): boolean;
    assign(tool: Tool): Promise<AssignOutcome>;
    freshLogin(tool: Tool, budgetMs?: number, marginMs?: number): Promise<LoginBlob | null>;
    appliedLogin(tool: Tool): Promise<{ account: string; blob: LoginBlob } | null>;
    reportRefusal(report: { account: string; tool: Tool; reason: RefusalReason }): boolean;
  };
  stores: Record<Tool, { read(): Promise<LoginBlob | null>; readAll?(): Promise<LoginBlob[]> }>;
  log(message: string): void;
  now?(): number;
}

/** The fields of a login that tie a request to an account. An access token and ids, never a refresh token. */
function accountFields(tool: Tool, blob: LoginBlob | null): { authorization?: string; accountId?: string; project?: string } {
  if (!blob) return {};
  if (tool === "claude") {
    const token = isObj(blob.claudeAiOauth) ? str(blob.claudeAiOauth.accessToken) : "";
    return token ? { authorization: `Bearer ${token}` } : {};
  }
  if (tool === "codex") {
    const tokens = isObj(blob.tokens) ? blob.tokens : {};
    const token = str(tokens.access_token);
    return { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(str(tokens.account_id) ? { accountId: str(tokens.account_id) } : {}) };
  }
  const token = isObj(blob.token) ? str(blob.token.access_token) : "";
  return { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(str(blob.project) ? { project: str(blob.project) } : {}) };
}

/**
 * What the recorder asks of the plugin. `ok`: a reply was served, so Core may clear an exhausted mark; the answer names the account the plugin applied. `exhausted`: the
 * provider refused for quota; the plugin tells Core, asks for the next account (Core's move order), applies it to the
 * tool's store, and answers with the new account's request fields. The old project id is read before the move,
 * because applying the new login replaces it.
 */
export function createRecorderBridge(deps: RecorderBridgeDeps) {
  /**
   * A request that carries the access token of the login this tool uses, after that token ended: Core is asked for a new
   * login and the answer is the header value to send instead. Any other request, or no answer in time, gets `{ ok: true }`
   * and the recorder forwards it unchanged. Tokens are compared in memory and never logged.
   */
  async function renew(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const tool = str(body.tool);
    const carried = str(body.authorization);
    if (!RENEWED_TOOLS.includes(tool) || !carried) return { ok: false, reason: "bad_request" };
    const t = tool as Tool;
    const blob = await deps.stores[t].read().catch(() => null);
    const held = accountFields(t, blob).authorization;
    if (!blob || !held || held !== carried) return { ok: true };
    if (!accessEnded(t, blob, (deps.now ?? Date.now)() + RENEW_MARGIN_MS)) return { ok: true };
    const login = await deps.sync.freshLogin(t, RENEW_BUDGET_MS, RENEW_MARGIN_MS).catch(() => null);
    const next = accountFields(t, login).authorization;
    if (!next || next === held) {
      deps.log(`${t} login ended and could not be renewed for a held request`);
      return { ok: true };
    }
    deps.log(`${t} login renewed for a held request`);
    return { ok: true, to: { authorization: next } };
  }

  const lastRefusal = new Map<string, number>();

  /** The recorded pool login of the tool's applied account, when the tool's store holds that very login; else null. */
  async function poolInUse(t: Tool): Promise<{ account: string; authorization: string } | null> {
    const held = await deps.sync.appliedLogin(t).catch(() => null);
    const live = await deps.stores[t].read().catch(() => null);
    const liveAuth = accountFields(t, live).authorization;
    if (!held || !liveAuth || accountFields(t, held.blob).authorization !== liveAuth) return null;
    // Every place the tool keeps a login must hold the pool login: a personal login next to it (the file beside the
    // keychain item) would be overwritten by the replacement Core sends. A place that cannot be read reports nothing.
    const all = await (deps.stores[t].readAll?.() ?? Promise.resolve([live!])).catch(() => null);
    if (!all || all.length === 0 || !all.every((login) => accountFields(t, login).authorization === liveAuth)) return null;
    return { account: held.account, authorization: liveAuth };
  }

  /**
   * The provider refused the login the tool uses (401, or 403 with an organisation refusal). Core is told only when the pool
   * account the plugin recorded for the tool has the login that is in the tool's store now, and the
   * header the refused request carried is that same login. A personal login or an older pool login that was
   * refused never blames the pool account. Logins are compared in memory and never logged. One report per account in
   * `REFUSAL_REPORT_EVERY_MS`, whoever asks.
   */
  async function reportRefused(t: Tool, reason: RefusalReason, carried: string): Promise<boolean> {
    const pool = await poolInUse(t);
    if (!pool || carried !== pool.authorization) return false;
    const key = `${t}:${pool.account}`;
    const nowMs = (deps.now ?? Date.now)();
    if (nowMs - (lastRefusal.get(key) ?? -Infinity) < REFUSAL_REPORT_EVERY_MS) return false;
    if (!deps.sync.reportRefusal({ account: pool.account, tool: t, reason })) return false;
    lastRefusal.set(key, nowMs);
    deps.log(`${t} token refusal reported for ${pool.account} (${reason})`);
    return true;
  }

  async function rejected(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const tool = str(body.tool);
    const carried = str(body.authorization);
    const reason = body.reason ?? "unauthorized";
    if (!TOOLS.includes(tool) || !carried || (reason !== "unauthorized" && reason !== "org-refused")) return { ok: false, reason: "bad_request" };
    await reportRefused(tool as Tool, reason, carried);
    return { ok: true };
  }

  const inflight = new Map<Tool, Promise<QuotaMove>>();
  const lastMove = new Map<Tool, { from: string; to: string; at: number; move: Extract<QuotaMove, { ok: true }> }>();

  /**
   * The one path from "this account is out of quota" to "the tool runs on the next account": tell Core, ask for the next
   * account (Core's move order), apply it to the tool's store. The recorder and the turn-failure hook both come here.
   * Callers that fail together move the tool once: a call for a tool that is already moving waits for that move, and
   * a call within `QUOTA_MOVE_WINDOW_MS` after a move reuses it. A caller that names no account (a failed turn does not
   * say which login it used) is also covered when the account it resolves is the one the move went to, because its
   * failure came from the old login. The old project id is read before the move, because applying the new login replaces it.
   */
  function moveAfterQuota(t: Tool, input: { account?: string; explicitAccount?: boolean; resetAt: number; observedAt: number }): Promise<QuotaMove> {
    const running = inflight.get(t);
    if (running) return running;
    const job = doMove(t, input).finally(() => inflight.delete(t));
    inflight.set(t, job);
    return job;
  }

  async function doMove(t: Tool, input: { account?: string; explicitAccount?: boolean; resetAt: number; observedAt: number }): Promise<QuotaMove> {
    const account = input.account ?? (await deps.sync.applied())[t]?.account;
    if (!account) return { ok: false, reason: "no_account" };
    const recent = lastMove.get(t);
    const nowMs = (deps.now ?? Date.now)();
    // A recent move is reused only while the tool still runs on the account that move went to. After the owner applied
    // another account again, a new quota answer needs a new move: the old one would leave the store where it is.
    const stillApplied = recent ? (await deps.sync.applied())[t]?.account === recent.to : false;
    if (recent && stillApplied && nowMs - recent.at < QUOTA_MOVE_WINDOW_MS && (account === recent.from || (!input.explicitAccount && account === recent.to))) {
      deps.log(`${t} quota answer for ${recent.from} joined the move made ${Math.round((nowMs - recent.at) / 1000)}s ago`);
      return { ...recent.move, joined: true };
    }
    const from = accountFields(t, await deps.stores[t].read().catch(() => null));
    if (!deps.sync.reportQuota({ account, tool: t, state: "exhausted", resetAt: input.resetAt, observedAt: input.observedAt })) return { ok: false, reason: "offline" };
    const outcome = await deps.sync.assign(t);
    if (outcome.kind !== "use") {
      deps.log(`${t} account move: ${outcome.kind}`);
      return { ok: false, reason: outcome.kind };
    }
    const to = accountFields(t, await deps.stores[t].read().catch(() => null));
    if (!to.authorization) return { ok: false, reason: "no_login" };
    deps.log(`${t} moved to the next account after a quota answer`);
    const move = { ok: true as const, fromAccount: account, account: outcome.account, email: outcome.email, from, to };
    lastMove.set(t, { from: account, to: outcome.account, at: nowMs, move });
    return move;
  }

  return {
    moveAfterQuota,
    async handle(body: Record<string, unknown>): Promise<Record<string, unknown>> {
      if (body.state === "renew") return renew(body);
      if (body.state === "rejected") return rejected(body);
      const tool = str(body.tool);
      const state = body.state;
      if (!TOOLS.includes(tool) || (state !== "ok" && state !== "exhausted") || !positive(body.observed_at) || (state === "exhausted" && !positive(body.reset_at))) {
        return { ok: false, reason: "bad_request" };
      }
      const t = tool as Tool;
      const observedAt = body.observed_at as number;
      const account = str(body.account) || (await deps.sync.applied())[t]?.account;
      if (!account) return { ok: false, reason: "no_account" };
      if (state === "ok") {
        deps.sync.reportQuota({ account, tool: t, state: "ok", observedAt });
        // The recorder compares this with the account it moved to: a switch back, or a refreshed token, ends its rewrite.
        const to = accountFields(t, await deps.stores[t].read().catch(() => null));
        return { ok: true, account, ...(to.authorization ? { to } : {}) };
      }
      const move = await moveAfterQuota(t, { account, explicitAccount: Boolean(str(body.account)), resetAt: body.reset_at as number, observedAt });
      if (!move.ok) return { ok: false, reason: move.reason };
      return { ok: true, account: move.account, email: move.email, from: move.from.project ? { project: move.from.project } : {}, to: move.to };
    },
  };
}
