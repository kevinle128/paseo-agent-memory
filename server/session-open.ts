import { providerFamily } from "../shared/provider-family";
import type { AgentState, AssignOutcome } from "./account-sync";
import type { LoginBlob, Tool } from "./login-store";

const TOOL_OF_PROVIDER: Record<string, Tool> = { claude: "claude", codex: "codex", antigravity: "agy" };

/** A login whose access token ends within this time is renewed before a session starts, so it does not end at the first turn. */
export const RENEW_MARGIN_MS = 5 * 60_000;

export const toolOfProvider = (provider: string): Tool | null => TOOL_OF_PROVIDER[providerFamily(provider)] ?? null;

export interface SessionOpenDeps {
  sync: {
    state(): "off" | "connecting" | "synced" | "unavailable";
    whenSynced(budgetMs: number): Promise<boolean>;
    assign(tool: Tool): Promise<AssignOutcome>;
    applied(): Promise<AgentState["applied"]>;
    freshLogin(tool: Tool, budgetMs?: number, marginMs?: number): Promise<LoginBlob | null>;
  };
  /** How long a session may wait for the first sync. */
  budgetMs: number;
  log(message: string): void;
  now?(): number;
}

/** After a renewal that gave nothing, the same tool does not make a session wait again for this long. */
const RENEW_RETRY_AFTER_MS = 60_000;

/**
 * The work before a session of a tool starts. It waits for the sync with Core (under the budget) and asks which account
 * the tool uses; the answer is applied to the tool's login store by the channel before it returns. It blocks only when the
 * sync stays silent past the budget and the tool has no account. A channel that is off or down (for example Core's device
 * feature is not enabled) never makes a session wait. A login that has ended is renewed before it returns, and a second
 * call for the same session finds the new login and does nothing.
 */
function createPrepare(deps: SessionOpenDeps) {
  const failedAt = new Map<Tool, number>();
  return async (tool: Tool): Promise<void> => {
    const state = deps.sync.state();
    if (state === "off" || state === "unavailable") return;
    const holds = async () => (await deps.sync.applied())[tool] !== undefined;
    if (!(await deps.sync.whenSynced(deps.budgetMs))) {
      const after = deps.sync.state();
      if (after === "off" || after === "unavailable") return;
      if (await holds()) {
        deps.log(`${tool} sync is late; the session opens with the account it has`);
        return;
      }
      throw new Error(`Agent-Memory has not answered within ${Math.round(deps.budgetMs / 1000)} s, so ${tool} has no account yet. Try again in a moment.`);
    }
    const outcome = await deps.sync.assign(tool);
    // No account is not a reason to stop a session: the tool shows its own login error, and an account can
    // still be added later. The channel has already applied a `use` to the tool's store.
    if (outcome.kind !== "use") deps.log(`${tool} got no account from Agent-Memory (${outcome.kind}); the session opens as it is`);
    // A login whose access token has ended (or ends soon) is renewed by Core through a machine with a session; the new
    // login is written before the session starts. A tool with no account has nothing to renew.
    if (!(await holds())) return;
    const now = (deps.now ?? Date.now)();
    const failed = failedAt.get(tool);
    if (failed !== undefined && now - failed < RENEW_RETRY_AFTER_MS) return;
    try {
      const login = await deps.sync.freshLogin(tool, undefined, RENEW_MARGIN_MS);
      if (login) failedAt.delete(tool);
      else {
        failedAt.set(tool, now);
        deps.log(`${tool} login could not be renewed in time; the session opens as it is`);
      }
    } catch {
      failedAt.set(tool, now);
      deps.log(`${tool} login renewal failed; the session opens as it is`);
    }
  };
}

/**
 * The two hooks that prepare a session, with one shared state so a new agent that passes both renews its login once.
 * `open` runs when a session opens. `create` runs earlier, before Paseo asks the provider whether it is available: a
 * provider whose availability check needs a login (Antigravity runs `agy models`) fails there when the stored login has
 * ended. The tool of `create` comes from the new agent's config.
 */
export function createSessionHooks(deps: SessionOpenDeps) {
  const prepare = createPrepare(deps);
  return {
    open: async <Request extends { provider: string }>({ request }: { request: Request }): Promise<undefined> => {
      const tool = toolOfProvider(request.provider);
      if (tool) await prepare(tool);
      return undefined;
    },
    create: async <Request extends { config: { provider: string } }>({ request }: { request: Request }): Promise<undefined> => {
      const tool = toolOfProvider(request.config.provider);
      if (tool) await prepare(tool);
      return undefined;
    },
  };
}

/** Handler for the agent open hook. */
export const createSessionOpenHook = (deps: SessionOpenDeps) => createSessionHooks(deps).open;
