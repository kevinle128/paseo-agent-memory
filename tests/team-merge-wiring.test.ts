/** The server entry connects the merge screen calls to the team changes service. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const changes = {
  mergePrepare: vi.fn(async () => "prepared"),
  mergePreview: vi.fn(async () => "previewed"),
  mergeAccept: vi.fn(async () => "accepted"),
};

vi.mock("../server/team-changes", () => ({ createTeamChanges: () => changes }));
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

let tmp = "";
let cleanup: (() => unknown) | undefined;
const handlers = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>();

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "team-merge-wiring-"));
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
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(tmp, { recursive: true, force: true });
});

describe("server wiring of the merge", () => {
  it("answers the preview call with the preview, not with the accept that takes the same input", async () => {
    const input = { teamId: "team-a", name: "pack" };
    expect(await handlers.get("team.merge.preview")!(input, {})).toBe("previewed");
    expect(changes.mergePreview).toHaveBeenCalledWith(input);
    expect(changes.mergeAccept).not.toHaveBeenCalled();
  });
});
