import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import { TEAM_CHANGE_NOTE_MAX, type TeamSendResult } from "../shared/team-changes";
import { optedInOf, type Store } from "./store";

export const TEAM_CHANGE_TOOL_NAME = "send_team_plugin_change";

export interface TeamAgentToolDeps {
  store: Pick<Store, "readCredential" | "readManaged">;
  send(input: { teamId: string; name: string; note: string }): Promise<TeamSendResult>;
}

const DESCRIPTION = [
  "Send your edits of a team plugin to the team as a change request.",
  "Team plugins are installed in ~/.agent-memory/plugins/<plugin>/.",
  "First edit, add or delete the skill files in that folder, then call this tool once with the plugin name and a short note that says what changed and why.",
  "A team admin approves the request in the Skill Hub; nothing changes for the team before that.",
].join(" ");

function textFor(plugin: string, result: TeamSendResult): string {
  if (result.state === "ok") return `Sent the request for ${plugin}, based on version ${result.baseVersion}. A team admin must approve it.`;
  switch (result.code) {
    case "server_moved":
      return result.serverVersion !== undefined
        ? `Version ${result.serverVersion} is on the server. Open Skill Hub > Manage skills > Plugin > ${plugin} > Compare with version ${result.serverVersion}, merge, then send again.`
        : `A newer version is on the server. Open Skill Hub > Manage skills > Plugin > ${plugin} > Compare, merge, then send again.`;
    case "no_changes":
      return `There are no changes in ~/.agent-memory/plugins/${plugin}. Edit the files there first, then call this tool again.`;
    case "unsendable_files":
      return `These files cannot be sent: ${(result.paths ?? []).join(", ")}. Remove them from the plugin folder, then call this tool again.`;
    case "not_installed":
      return `${plugin} is not a team plugin installed on this machine.`;
    case "timed_out":
      return `Sending the request for ${plugin} took too long and stopped. Nothing changed for the team. Call this tool again: if the first request arrived after all, the new one replaces it.`;
    case "signed_out":
    case "auth_failed":
      return "Agent-Memory is not signed in on this machine. Sign in from the Agent-Memory account screen, then try again.";
    default:
      return `The request for ${plugin} was not sent (${result.code}). Try again later or send it from the Skill Hub.`;
  }
}

/** The tool an agent calls to send its edits of a team plugin. Errors come back as text with `isError`. */
export function createTeamAgentTool(deps: TeamAgentToolDeps): AgentToolDefinition {
  return defineAgentTool({
    name: TEAM_CHANGE_TOOL_NAME,
    title: "Send a team plugin change",
    description: DESCRIPTION,
    input: z.object({
      plugin: z.string().min(1).max(128).describe("Name of the team plugin, as the folder under ~/.agent-memory/plugins/"),
      note: z.string().max(TEAM_CHANGE_NOTE_MAX).describe("What changed and why"),
    }),
    async execute({ plugin, note }) {
      const [credential, file] = await Promise.all([deps.store.readCredential(), deps.store.readManaged()]);
      if (!credential || !file) return { isError: true, text: textFor(plugin, { state: "error", code: "signed_out" }) };
      const asked = new Set(optedInOf(file, credential.account.userId).map((row) => `${row.teamId}\0${row.name}`));
      const record = file.catalogItems.find((row) => row.kind === "plugin" && row.name === plugin && asked.has(`${row.teamId}\0${row.name}`));
      if (!record) return { isError: true, text: textFor(plugin, { state: "error", code: "not_installed" }) };
      const result = await deps.send({ teamId: record.teamId, name: record.name, note });
      return { isError: result.state === "error", text: textFor(plugin, result), structuredContent: result };
    },
  });
}

/**
 * Adds the tool to every interactive session. The callback must not throw: a throw fails the open of every agent.
 * A history session never gets tools.
 */
export function createTeamToolHook(tool: AgentToolDefinition) {
  return async <Request extends { purpose: string; tools: AgentToolDefinition[] }>({ request }: { request: Request }): Promise<Request | undefined> => {
    try {
      if (request.purpose === "history") return undefined;
      return { ...request, tools: [...request.tools, tool] };
    } catch {
      return undefined;
    }
  };
}
