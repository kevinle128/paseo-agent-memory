/** The server entry connects the device channel and the screen calls to the skill copies. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const copies = {
  opened: vi.fn(),
  nudged: vi.fn(),
  teamSkills: vi.fn(async () => "team"),
  copy: vi.fn(async (id: number) => `copy ${id}`),
  copies: vi.fn(async (refresh?: boolean) => `copies ${refresh}`),
  resolve: vi.fn(async (id: string, choice: string) => `${choice} ${id}`),
  markSeen: vi.fn(async () => "seen"),
  stop: vi.fn(),
};
let channel: ((cause: "nudge" | "open") => void) | undefined;

vi.mock("../server/skill-copies", () => ({ createSkillCopies: () => copies }));
vi.mock("../server/device-agent", () => ({
  createDeviceAgent: (deps: { onSkillCopies?: (cause: "nudge" | "open") => void }) => {
    channel = deps.onSkillCopies;
    return {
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
    };
  },
}));
// The watchdog is an operating system service: a test must never install one.
vi.mock("../server/watchdog", () => ({
  installWatchdog: async () => {},
  readWatchdogState: async () => ({}),
  watchdogStateFile: () => "unused",
}));

let tmp = "";
let cleanup: (() => unknown) | undefined;
const handlers = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>();

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "skill-copy-wiring-"));
  vi.stubEnv("HOME", tmp);
  vi.stubEnv("PASEO_HOME", join(tmp, ".paseo"));
  vi.stubEnv("PATH", join(tmp, "no-such-bin"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { default: contribute } = await import("../index.server");
  cleanup = contribute({
    registerSettings: () => ({ read: async () => ({ status: "invalid" }), subscribe: () => () => {} }),
    addHook: () => () => {},
    handle: (rpc: { name: string }, handler: (input: unknown, context: unknown) => Promise<unknown>) => void handlers.set(rpc.name, handler),
  } as never) as () => unknown;
});

afterAll(async () => {
  await cleanup?.();
  // No retry of a copy outlives the plugin.
  expect(copies.stop).toHaveBeenCalled();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(tmp, { recursive: true, force: true });
});

describe("server wiring of skill copies", () => {
  it("passes a channel open and a nudge to the copies", () => {
    channel!("open");
    channel!("nudge");
    expect(copies.opened).toHaveBeenCalledTimes(1);
    expect(copies.nudged).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["skills.team", {}, "team"],
    ["skills.copy", { inventoryId: 7 }, "copy 7"],
    ["skills.copies", { refresh: true }, "copies true"],
    ["skills.copy.resolve", { copyId: "skcp-1", choice: "keep" }, "keep skcp-1"],
    ["skills.copies.seen", {}, "seen"],
  ])("answers %s", async (name, input, expected) => {
    expect(await handlers.get(name)!(input, {})).toBe(expected);
  });
});
