/** Paseo runs the `agent.turn.request` handlers in order and stops at the first one that throws, so none may throw on its input. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../server/device-agent", () => ({
  createDeviceAgent: () => ({
    start: async () => {},
    stop: async () => {},
    onConnected: async () => {},
    wipeLocal: async () => {},
    sync: {},
    sessionOpenHook: async () => {},
    agentCreateHook: async () => {},
    codexRefreshHook: async () => {},
    stripHook: async () => {},
    agentEnded: () => {},
    moveAfterQuota: async () => {},
  }),
}));
// The watchdog is an operating system service: a test must never install one.
vi.mock("../server/watchdog", () => ({
  installWatchdog: async () => {},
  readWatchdogState: async () => ({}),
  watchdogStateFile: () => "unused",
}));

type TurnHandler = (input: { request: unknown }, context: unknown) => Promise<unknown>;

let tmp = "";
let cleanup: (() => unknown) | undefined;
const turnHandlers: TurnHandler[] = [];

describe("turn request handlers", () => {
  beforeAll(async () => {
    tmp = await mkdtemp(join(tmpdir(), "turn-request-wiring-"));
    vi.stubEnv("HOME", tmp);
    vi.stubEnv("PASEO_HOME", join(tmp, ".paseo"));
    vi.stubEnv("PATH", join(tmp, "bin"));
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { default: contribute } = await import("../index.server");
    cleanup = contribute({
      registerSettings: () => ({ read: async () => ({ status: "invalid" }), subscribe: () => () => {} }),
      addHook: (name: string, handler: TurnHandler) => {
        if (name === "agent.turn.request") turnHandlers.push(handler);
        return () => {};
      },
      handle: () => {},
    } as never) as () => unknown;
  });

  afterAll(async () => {
    await cleanup?.();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(tmp, { recursive: true, force: true, maxRetries: 5 });
  });

  it.each(["claude", "codex", "antigravity", "slp-claude-lead", "slp-codex-peer", "opencode"])("answer the request of a %s turn", async (provider) => {
    expect(turnHandlers.length).toBeGreaterThan(0);
    const request = { agent: { id: "a1", provider, cwd: tmp }, promptText: "hello" };
    for (const handler of turnHandlers) await expect(handler({ request }, { paseo: {} })).resolves.toBeUndefined();
  });
});
