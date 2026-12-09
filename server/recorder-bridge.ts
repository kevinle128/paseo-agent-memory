import type { AssignOutcome, AgentState } from "./account-sync";
import type { LoginBlob, Tool } from "./login-store";

const TOOLS: readonly string[] = ["claude", "codex", "agy"];

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string => (typeof value === "string" ? value : "");
const positive = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value > 0;

export interface RecorderBridgeDeps {
  sync: {
    applied(): Promise<AgentState["applied"]>;
    reportQuota(report: { account: string; tool: Tool; state: "exhausted" | "ok"; resetAt?: number; observedAt: number }): boolean;
    assign(tool: Tool): Promise<AssignOutcome>;
  };
  stores: Record<Tool, { read(): Promise<LoginBlob | null> }>;
  log(message: string): void;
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
  return {
    async handle(body: Record<string, unknown>): Promise<Record<string, unknown>> {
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
      const from = accountFields(t, await deps.stores[t].read().catch(() => null));
      if (!deps.sync.reportQuota({ account, tool: t, state: "exhausted", resetAt: body.reset_at as number, observedAt })) return { ok: false, reason: "offline" };
      const outcome = await deps.sync.assign(t);
      if (outcome.kind !== "use") {
        deps.log(`${t} account move: ${outcome.kind}`);
        return { ok: false, reason: outcome.kind };
      }
      const to = accountFields(t, await deps.stores[t].read().catch(() => null));
      if (!to.authorization) return { ok: false, reason: "no_login" };
      deps.log(`${t} moved to the next account after a quota answer`);
      return { ok: true, account: outcome.account, email: outcome.email, from: from.project ? { project: from.project } : {}, to };
    },
  };
}
