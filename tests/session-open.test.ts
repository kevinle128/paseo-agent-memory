import { describe, expect, it, vi } from "vitest";
import type { AgentState, AssignOutcome } from "../server/account-sync";
import { createSessionOpenHook, toolOfProvider } from "../server/session-open";

type SyncState = "off" | "connecting" | "synced" | "unavailable";

function setup(over: {
  state?: SyncState;
  applied?: AgentState["applied"];
  synced?: boolean;
  assign?: AssignOutcome;
} = {}) {
  const sync = {
    state: () => over.state ?? "synced",
    whenSynced: vi.fn(async () => over.synced ?? true),
    assign: vi.fn(async () => over.assign ?? ({ kind: "use", account: "a", email: "a@x.com" } as AssignOutcome)),
    applied: async () => over.applied ?? {},
  };
  const logs: string[] = [];
  const hook = createSessionOpenHook({ sync, budgetMs: 20_000, log: (m) => logs.push(m) });
  const request = (provider: string) => ({ provider, env: {}, mcpServers: {} });
  return { sync, hook, request, logs };
}

describe("toolOfProvider", () => {
  it("maps the Paseo providers to tools", () => {
    expect(toolOfProvider("claude")).toBe("claude");
    expect(toolOfProvider("codex")).toBe("codex");
    expect(toolOfProvider("antigravity")).toBe("agy");
    expect(toolOfProvider("opencode")).toBeNull();
  });
});

describe("session open", () => {
  it("does nothing for a provider that is not one of the three tools", async () => {
    const { hook, sync, request } = setup();
    expect(await hook({ request: request("opencode") })).toBeUndefined();
    expect(sync.whenSynced).not.toHaveBeenCalled();
  });

  it("does not wait or block when the channel is off or unavailable", async () => {
    for (const state of ["off", "unavailable"] as const) {
      const { hook, sync, request } = setup({ state });
      expect(await hook({ request: request("claude") })).toBeUndefined();
      expect(sync.whenSynced).not.toHaveBeenCalled();
    }
  });

  it("waits for the sync, asks assign for the tool, and lets the session open", async () => {
    const { hook, sync, request } = setup({ state: "connecting" });
    expect(await hook({ request: request("antigravity") })).toBeUndefined();
    expect(sync.whenSynced).toHaveBeenCalledWith(20_000);
    expect(sync.assign).toHaveBeenCalledWith("agy");
  });

  it("fails with a clear error when the sync is late and the tool has no account yet", async () => {
    const { hook, request } = setup({ state: "connecting", synced: false });
    await expect(hook({ request: request("claude") })).rejects.toThrow(/Agent-Memory.*20 s/);
  });

  it("opens anyway when the sync is late but the tool already has an account", async () => {
    const { hook, request, logs } = setup({
      state: "connecting",
      synced: false,
      applied: { claude: { account: "a", email: "a@x.com", version: 1 } },
    });
    expect(await hook({ request: request("claude") })).toBeUndefined();
    expect(logs.join("\n")).toContain("late");
  });

  it("opens, and says so in the log, when no account has quota or Core could not give one", async () => {
    for (const assign of [{ kind: "none", earliestResetAt: null }, { kind: "failed" }, { kind: "timeout" }, { kind: "offline" }, { kind: "needs_login" }] as const) {
      const { hook, request, logs } = setup({ assign });
      expect(await hook({ request: request("codex") })).toBeUndefined();
      expect(logs.join("\n")).toContain("codex");
    }
  });

  it("never throws for a failed assign (a timeout) when the tool holds an account", async () => {
    const { hook, request } = setup({ assign: { kind: "timeout" }, applied: { claude: { account: "a", email: "a", version: 1 } } });
    expect(await hook({ request: request("claude") })).toBeUndefined();
  });
});
