import { describe, expect, it, vi } from "vitest";
import { createCredentialSessionReload } from "../server/credential-session-reload";

const agent = (overrides: Record<string, unknown> = {}) => ({
  id: "agent-1",
  workspaceId: null,
  parentAgentId: null,
  provider: "claude",
  cwd: "/tmp/project",
  title: null,
  background: false,
  metadata: {},
  ...overrides,
});

const context = (reload: () => Promise<void>, activeTurn: unknown = null) =>
  ({ paseo: { agents: { ref: () => ({ reload, refresh: async () => undefined, activeTurn }) } } }) as never;

describe("credential session reload", () => {
  it("reloads an idle Claude session once after the assigned login changes", async () => {
    const log = vi.fn();
    const reload = vi.fn(async () => undefined);
    const hook = createCredentialSessionReload(log);
    hook.applied("claude");
    await hook.openedSession({ request: { agentId: "agent-1", provider: "claude" } });
    hook.applied("claude");

    await hook.beforeTurn({ agent: agent() }, context(reload));
    await hook.beforeTurn({ agent: agent() }, context(reload));

    expect(reload).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
  });

  it("reloads a Claude session that survived a plugin restart", async () => {
    const reload = vi.fn(async () => undefined);
    const hook = createCredentialSessionReload(vi.fn());
    hook.applied("claude");

    await hook.beforeTurn({ agent: agent() }, context(reload));
    await hook.beforeTurn({ agent: agent() }, context(reload));

    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("does not reload while a turn is active or for another provider", async () => {
    const reload = vi.fn(async () => undefined);
    const hook = createCredentialSessionReload(vi.fn());
    hook.applied("claude");
    await hook.openedSession({ request: { agentId: "agent-1", provider: "claude" } });
    hook.applied("claude");

    await hook.beforeTurn({ agent: agent({ activeTurn: { id: "turn-1" } }) }, context(reload, { id: "turn-1" }));
    await hook.beforeTurn({ agent: agent({ provider: "codex", activeTurn: null }) }, context(reload));

    expect(reload).not.toHaveBeenCalled();
  });
});
