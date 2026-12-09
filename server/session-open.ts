import type { AgentState, AssignOutcome } from "./account-sync";
import type { Tool } from "./login-store";

const TOOL_OF_PROVIDER: Record<string, Tool> = { claude: "claude", codex: "codex", antigravity: "agy" };

export const toolOfProvider = (provider: string): Tool | null => TOOL_OF_PROVIDER[provider] ?? null;

export interface SessionOpenDeps {
  sync: {
    state(): "off" | "connecting" | "synced" | "unavailable";
    whenSynced(budgetMs: number): Promise<boolean>;
    assign(tool: Tool): Promise<AssignOutcome>;
    applied(): Promise<AgentState["applied"]>;
  };
  /** How long a session may wait for the first sync. */
  budgetMs: number;
  log(message: string): void;
}

/**
 * Handler for the agent open hook. It waits for the sync with Core (under the budget) and asks which account
 * the tool uses; the answer is applied to the tool's login store by the channel before it returns. It blocks an
 * open only when the sync stays silent past the budget and the tool has no account. A channel that is off or down (for example Core's device
 * feature is not enabled) never makes a session wait.
 */
export function createSessionOpenHook(deps: SessionOpenDeps) {
  return async <Request extends { provider: string }>({ request }: { request: Request }): Promise<undefined> => {
    const tool = toolOfProvider(request.provider);
    if (!tool) return undefined;
    const state = deps.sync.state();
    if (state === "off" || state === "unavailable") return undefined;
    const holds = async () => (await deps.sync.applied())[tool] !== undefined;
    if (!(await deps.sync.whenSynced(deps.budgetMs))) {
      const after = deps.sync.state();
      if (after === "off" || after === "unavailable") return undefined;
      if (await holds()) {
        deps.log(`${tool} sync is late; the session opens with the account it has`);
        return undefined;
      }
      throw new Error(`Agent-Memory has not answered within ${Math.round(deps.budgetMs / 1000)} s, so ${tool} has no account yet. Try again in a moment.`);
    }
    const outcome = await deps.sync.assign(tool);
    // No account is not a reason to stop a session: the tool shows its own login error, and an account can
    // still be added later. The channel has already applied a `use` to the tool's store.
    if (outcome.kind !== "use") deps.log(`${tool} got no account from Agent-Memory (${outcome.kind}); the session opens as it is`);
    return undefined;
  };
}
