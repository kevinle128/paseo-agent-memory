import type { AgentToolDefinition } from "@getpaseo/plugin/server";
import { describe, expect, it, vi } from "vitest";
import { createTeamAgentTool, createTeamToolHook, TEAM_CHANGE_TOOL_NAME } from "../server/team-agent-tool";
import type { CredentialFile, ManagedFile } from "../server/store";
import type { TeamSendResult } from "../shared/team-changes";

const credential = { account: { userId: "u1" } } as CredentialFile;
const managed = (optedIn = true): ManagedFile =>
  ({
    catalogItems: [{ kind: "plugin", name: "pack", teamId: "team-a", itemId: "i", version: 3, contentHash: "a".repeat(64) }],
    optedIn: optedIn ? [{ teamId: "team-a", name: "pack", userId: "u1" }] : [],
  }) as unknown as ManagedFile;

function tool(send: (input: { teamId: string; name: string; note: string }) => Promise<TeamSendResult>, file: ManagedFile | null = managed()) {
  return createTeamAgentTool({ store: { readCredential: async () => credential, readManaged: async () => file }, send });
}
const run = (t: ReturnType<typeof tool>, input: unknown) => t.execute(input, {} as never);

describe("send_team_plugin_change", () => {
  it("is registered under the agreed name with a plugin and a note", () => {
    const t = tool(async () => ({ state: "ok", requestId: "r", baseVersion: 1, fileCount: 1 }));
    expect(t.name).toBe(TEAM_CHANGE_TOOL_NAME);
    expect(TEAM_CHANGE_TOOL_NAME).toMatch(/^[a-z][a-z0-9_]*$/);
    expect(t.description).toContain("~/.agent-memory/plugins/<plugin>/");
    expect(t.input.safeParse({ plugin: "pack", note: "x" }).success).toBe(true);
    expect(t.input.safeParse({ plugin: "", note: "x" }).success).toBe(false);
    expect(t.input.safeParse({ plugin: "pack", note: "x".repeat(1001) }).success).toBe(false);
  });

  it("answers an error text for a plugin that is not installed, without sending", async () => {
    const send = vi.fn();
    const result = await run(tool(send), { plugin: "unknown", note: "n" });
    expect(result).toMatchObject({ isError: true });
    expect(result.text).toContain("unknown");
    expect(send).not.toHaveBeenCalled();
    expect((await run(tool(send, managed(false)), { plugin: "pack", note: "n" })).isError).toBe(true);
  });

  it("sends for the installed record and names the version it was based on", async () => {
    const send = vi.fn(async (): Promise<TeamSendResult> => ({ state: "ok", requestId: "r", baseVersion: 3, fileCount: 2 }));
    const result = await run(tool(send), { plugin: "pack", note: "why" });
    expect(send).toHaveBeenCalledWith({ teamId: "team-a", name: "pack", note: "why" });
    expect(result.isError).toBe(false);
    expect(result.text).toBe("Sent the request for pack, based on version 3. A team admin must approve it.");
  });

  it("tells the agent where to compare and merge when the server moved on", async () => {
    const result = await run(tool(async () => ({ state: "error", code: "server_moved", serverVersion: 5 })), { plugin: "pack", note: "n" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Version 5 is on the server. Open Skill Hub > Manage skills > Plugin > pack > Compare with version 5, merge, then send again.");
  });

  it("says that a send which took too long changed nothing, and that a new call is safe", async () => {
    const result = await run(tool(async () => ({ state: "error", code: "timed_out" })), { plugin: "pack", note: "n" });
    expect(result.isError).toBe(true);
    expect(result.text).toBe(
      "Sending the request for pack took too long and stopped. Nothing changed for the team. Call this tool again: if the first request arrived after all, the new one replaces it.",
    );
  });

  it("returns a text, not a throw, for the other refusals", async () => {
    const cases: [TeamSendResult, string][] = [
      [{ state: "error", code: "no_changes" }, "no changes"],
      [{ state: "error", code: "unsendable_files", paths: ["a", "b"] }, "a, b"],
      [{ state: "error", code: "signed_out" }, "not signed in"],
      [{ state: "error", code: "network" }, "network"],
    ];
    for (const [answer, text] of cases) {
      const result = await run(tool(async () => answer), { plugin: "pack", note: "n" });
      expect(result.isError).toBe(true);
      expect(result.text).toContain(text);
    }
  });
});

describe("the agent open hook", () => {
  const t = tool(async () => ({ state: "ok", requestId: "r", baseVersion: 1, fileCount: 1 }));
  const hook = createTeamToolHook(t);
  const open = (purpose: string) => ({ request: { purpose, tools: [{ name: "other" }] as AgentToolDefinition[], cwd: "/x" } });

  it("adds the tool to an interactive session and keeps the tools that were there", async () => {
    const out = await hook(open("interactive"));
    expect(out?.tools.map((item) => item.name)).toEqual(["other", TEAM_CHANGE_TOOL_NAME]);
    expect(out).toMatchObject({ cwd: "/x" });
  });

  it("adds nothing to a history session", async () => {
    expect(await hook(open("history"))).toBeUndefined();
  });

  it("never throws: a request that cannot be read leaves the session as it is", async () => {
    const broken = { request: { purpose: "interactive", get tools(): AgentToolDefinition[] { throw new Error("boom"); } } };
    await expect(hook(broken)).resolves.toBeUndefined();
  });
});
