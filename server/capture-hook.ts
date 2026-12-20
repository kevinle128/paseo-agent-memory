import type { PluginHookContext, PluginHookPayload } from "@getpaseo/plugin/server";
import type { TurnEnd } from "./capture-uploader";
import { PlaneLink } from "./task-session";
import { toolOfProvider } from "./session-open";

/** Handler for `agent.turn.after`: a Paseo turn ended, so the uploader notes it. It never throws: a turn must not fail for it. */
export function createCaptureTurnHook(deps: { noteTurnEnd(end: TurnEnd): Promise<unknown> }) {
  return async (payload: PluginHookPayload<"agent.turn.after">, _context: PluginHookContext): Promise<void> => {
    try {
      const tool = toolOfProvider(payload.agent.provider);
      if (!tool) return;
      // The link is read from this payload, not from the task-session record, which outlives an unlink. null says "no link".
      const link = PlaneLink.safeParse(payload.agent.metadata?.plane);
      await deps.noteTurnEnd({ tool, session: payload.agent.id, agent: payload.agent.id, cwd: payload.agent.cwd, task: link.success ? link.data.work_item_id : null });
    } catch {
      // the capture misses one turn end; the rows are still in the queue and a later end covers them
    }
  };
}

/** Handler for `agent.turn.before`: the agent's earlier turn ends get their boundary before this turn sends a request. Never throws. */
export function createCaptureTurnStartHook(deps: { noteTurnStart(agent: string, link?: { cwd: string; task: string }): Promise<unknown> }) {
  return async (payload: PluginHookPayload<"agent.turn.before">, _context: PluginHookContext): Promise<void> => {
    try {
      const link = PlaneLink.safeParse(payload.agent.metadata?.plane);
      // A pane that has a Plane link tells where its chain of git state starts.
      if (link.success && payload.agent.cwd) await deps.noteTurnStart(payload.agent.id, { cwd: payload.agent.cwd, task: link.data.work_item_id });
      else await deps.noteTurnStart(payload.agent.id);
    } catch {
      // the boundary is then taken by the turn's own timer
    }
  };
}
