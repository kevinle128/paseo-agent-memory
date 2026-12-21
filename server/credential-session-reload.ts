import type { PluginHookAgent, PluginHookContext } from "@getpaseo/plugin/server";
import { toolOfProvider } from "./session-open";
import type { Tool } from "./login-store";

type ReloadableTool = "claude";

interface OpenRequest {
  request: { agentId: string; provider: string };
}

interface TurnRequest {
  agent: PluginHookAgent;
}

/** Reopens a session once before its next turn when the pool changed its login. */
export function createCredentialSessionReload(log: (message: string) => void) {
  const generations: Partial<Record<ReloadableTool, number>> = {};
  const opened = new Map<string, Partial<Record<ReloadableTool, number>>>();
  const reloading = new Map<string, Promise<void>>();

  const applied = (tool: Tool): void => {
    if (tool !== "claude") return;
    generations.claude = (generations.claude ?? 0) + 1;
  };

  const openedSession = async ({ request }: OpenRequest): Promise<void> => {
    const tool = toolOfProvider(request.provider);
    if (tool !== "claude") return;
    opened.set(request.agentId, { [tool]: generations[tool] });
  };

  const beforeTurn = async ({ agent }: TurnRequest, context: PluginHookContext): Promise<void> => {
    const tool = toolOfProvider(agent.provider);
    if (tool !== "claude" || agent.background) return;
    const current = generations[tool] ?? 0;
    const seen = opened.get(agent.id)?.[tool];
    // A session that survived a plugin restart has no entry yet. Reload it once after the first applied login.
    if (seen === undefined ? current === 0 : seen >= current) return;

    const handle = context.paseo.agents.ref(agent.id);
    try {
      await handle.refresh();
    } catch (error) {
      log(`credential session reload check failed (${error instanceof Error ? error.name : "unknown"})`);
      return;
    }
    if (handle.activeTurn) return;

    const existing = reloading.get(agent.id);
    if (existing) {
      await existing;
      return;
    }
    const reload = handle.reload().then(() => {
      opened.set(agent.id, { [tool]: current });
    });
    reloading.set(agent.id, reload);
    try {
      await reload;
    } catch (error) {
      log(`credential session reload failed (${error instanceof Error ? error.name : "unknown"})`);
    } finally {
      reloading.delete(agent.id);
    }
  };

  const forget = (agentId: string): void => {
    opened.delete(agentId);
    reloading.delete(agentId);
  };

  return { applied, openedSession, beforeTurn, forget };
}
