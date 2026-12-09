import type { PluginHookContext, PluginHookPayload } from "@getpaseo/plugin/server";
import type { TurnEnd } from "./capture-uploader";
import { toolOfProvider } from "./session-open";

/** Handler for `agent.turn.after`: a Paseo turn ended, so the uploader notes it. It never throws: a turn must not fail for it. */
export function createCaptureTurnHook(deps: { noteTurnEnd(end: TurnEnd): Promise<unknown> }) {
  return async (payload: PluginHookPayload<"agent.turn.after">, _context: PluginHookContext): Promise<void> => {
    try {
      const tool = toolOfProvider(payload.agent.provider);
      if (!tool) return;
      await deps.noteTurnEnd({ tool, session: payload.agent.id, agent: payload.agent.id, cwd: payload.agent.cwd });
    } catch {
      // the capture misses one turn end; the rows are still in the queue and a later end covers them
    }
  };
}
