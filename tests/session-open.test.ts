import { describe, expect, it, vi } from "vitest";
import type { AgentState, AssignOutcome } from "../server/account-sync";
import { createSessionHooks, createSessionOpenHook, RENEW_MARGIN_MS, toolOfProvider } from "../server/session-open";

type SyncState = "off" | "connecting" | "synced" | "unavailable";

function setup(over: {
  state?: SyncState;
  applied?: AgentState["applied"];
  synced?: boolean;
  assign?: AssignOutcome;
  freshLogin?: () => Promise<Record<string, unknown> | null>;
} = {}) {
  const sync = {
    state: () => over.state ?? "synced",
    whenSynced: vi.fn(async () => over.synced ?? true),
    assign: vi.fn(async () => over.assign ?? ({ kind: "use", account: "a", email: "a@x.com" } as AssignOutcome)),
    applied: async () => over.applied ?? {},
    freshLogin: vi.fn(over.freshLogin ?? (async () => ({}))),
  };
  const logs: string[] = [];
  let clock = 1_000_000;
  const hooks = createSessionHooks({ sync, budgetMs: 20_000, log: (m) => logs.push(m), now: () => clock });
  const hook = hooks.open;
  const request = (provider: string) => ({ provider, env: {}, mcpServers: {} });
  return { sync, hook, hooks, request, logs, advance: (ms: number) => (clock += ms) };
}

describe("toolOfProvider", () => {
  it("maps the Paseo providers to tools", () => {
    expect(toolOfProvider("claude")).toBe("claude");
    expect(toolOfProvider("codex")).toBe("codex");
    expect(toolOfProvider("antigravity")).toBe("agy");
    expect(toolOfProvider("opencode")).toBeNull();
  });

  it("maps an SLP seat to the tool of its family", () => {
    for (const role of ["supervisor", "lead", "peer"]) {
      expect(toolOfProvider(`slp-claude-${role}`)).toBe("claude");
      expect(toolOfProvider(`slp-codex-${role}`)).toBe("codex");
      expect(toolOfProvider(`slp-antigravity-${role}`)).toBe("agy");
    }
    expect(toolOfProvider("slp-opencode-peer")).toBeNull();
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

  it("renews a login that has ended or ends soon before the session starts, with a 5 minute margin", async () => {
    const { hook, sync, request } = setup({ applied: { claude: { account: "a", email: "a", version: 1 } } });
    expect(await hook({ request: request("claude") })).toBeUndefined();
    expect(sync.freshLogin).toHaveBeenCalledWith("claude", undefined, RENEW_MARGIN_MS);
    expect(RENEW_MARGIN_MS).toBe(5 * 60_000);
  });

  it("renews after assign, so the login is the one Core just applied", async () => {
    const order: string[] = [];
    const { hook, sync, request } = setup({ applied: { agy: { account: "a", email: "a", version: 1 } } });
    sync.assign.mockImplementation(async () => (order.push("assign"), { kind: "use", account: "a", email: "a" }) as AssignOutcome);
    sync.freshLogin.mockImplementation(async () => (order.push("fresh"), {}));
    await hook({ request: request("antigravity") });
    expect(order).toEqual(["assign", "fresh"]);
  });

  it("opens anyway, and logs, when the renewed login does not arrive or the renewal fails", async () => {
    for (const freshLogin of [async () => null, async () => Promise.reject(new Error("boom"))]) {
      const { hook, request, logs } = setup({ freshLogin, applied: { claude: { account: "a", email: "a", version: 1 } } });
      expect(await hook({ request: request("claude") })).toBeUndefined();
      expect(logs.join("\n")).toContain("claude login");
      expect(logs.join("\n")).not.toContain("boom");
    }
  });

  it("does not ask for a renewal when the tool has no account", async () => {
    const { hook, sync, request } = setup({ assign: { kind: "none", earliestResetAt: null } });
    await hook({ request: request("claude") });
    expect(sync.freshLogin).not.toHaveBeenCalled();
  });
});

describe("agent create hook", () => {
  const applied = { agy: { account: "a", email: "a", version: 1 } };
  const create = (provider: string) => ({ config: { provider, cwd: "/w" }, env: {}, metadata: {} });

  it("takes the tool from the config, asks assign, and renews an ended login before it returns", async () => {
    let ended = true;
    const { hooks, sync } = setup({ applied, freshLogin: async () => ((ended = false), {}) });
    expect(await hooks.create({ request: create("antigravity") })).toBeUndefined();
    expect(sync.assign).toHaveBeenCalledWith("agy");
    expect(sync.freshLogin).toHaveBeenCalledWith("agy", undefined, RENEW_MARGIN_MS);
    expect(ended).toBe(false);
  });

  it("leaves a provider that is not one of the tools alone", async () => {
    const { hooks, sync } = setup({ applied });
    await hooks.create({ request: create("opencode") });
    expect(sync.whenSynced).not.toHaveBeenCalled();
  });

  it("asks nothing renewable of a fresh login: freshLogin answers at once and the session goes on", async () => {
    const login = { token: { access_token: "t" } };
    const { hooks, sync, logs } = setup({ applied, freshLogin: async () => login });
    await hooks.create({ request: create("antigravity") });
    expect(sync.freshLogin).toHaveBeenCalledTimes(1);
    expect(logs).toEqual([]);
  });

  it("does not make the open hook wait again after a create that got no login, and goes on when renewal fails", async () => {
    const { hooks, sync, request, logs, advance } = setup({ applied, freshLogin: async () => null });
    await hooks.create({ request: create("antigravity") });
    await hooks.open({ request: request("antigravity") });
    expect(sync.freshLogin).toHaveBeenCalledTimes(1);
    expect(logs.filter((m) => m.includes("could not be renewed"))).toHaveLength(1);
    advance(61_000);
    await hooks.open({ request: request("antigravity") });
    expect(sync.freshLogin).toHaveBeenCalledTimes(2);
  });
});
