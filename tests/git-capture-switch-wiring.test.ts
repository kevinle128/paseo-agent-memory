/** The switch of the git state capture, from the settings document to the uploader. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const uploaders = vi.hoisted(() => [] as { gitCapture?: { enabled?(): boolean } }[]);
vi.mock("../server/capture-uploader", async (load) => ({
  ...(await load<typeof import("../server/capture-uploader")>()),
  createCaptureUploader: (deps: (typeof uploaders)[number]) => {
    uploaders.push(deps);
    return { start: async () => {}, tick: async () => {}, stop: () => {}, noteTurnEnd: async () => {}, noteTurnStart: async () => {}, wipe: async () => {}, status: () => ({}) };
  },
}));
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

type State = { status: string; values?: { enabled: boolean } };
const ready = (enabled: boolean): State => ({ status: "ready", values: { enabled } });
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

let tmp = "";
let contribute: (server: never) => unknown;
beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "git-switch-wiring-"));
  vi.stubEnv("HOME", tmp);
  vi.stubEnv("PASEO_HOME", join(tmp, ".paseo"));
  vi.stubEnv("PATH", join(tmp, "bin"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  contribute = (await import("../index.server")).default;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(tmp, { recursive: true, force: true, maxRetries: 5 });
});

/** One start of the plugin; the test says when the first read of the switch returns and what the document does later. */
function start() {
  const listeners = new Set<(state: State) => void>();
  let resolve!: (state: State) => void;
  let reject!: (error: Error) => void;
  const first = new Promise<State>((ok, fail) => ((resolve = ok), (reject = fail)));
  const cleanup = contribute({
    registerSettings: (definition: { id: string }) =>
      definition.id === "git-capture"
        ? { read: () => first, subscribe: (listener: (state: State) => void) => (listeners.add(listener), () => void listeners.delete(listener)) }
        : { read: async () => ({ status: "invalid" }), subscribe: () => () => {} },
    addHook: () => () => {},
    handle: () => {},
  } as never) as () => Promise<void>;
  const deps = uploaders.at(-1)!;
  return { cleanup, listeners, resolve, reject, on: () => deps.gitCapture?.enabled?.(), emit: (state: State) => listeners.forEach((listener) => listener(state)) };
}

describe("git state switch wiring", () => {
  it("is off until the first read returns, then follows the document without a restart", async () => {
    const { gitCapture } = await import("../shared/settings");
    const plugin = start();
    expect(plugin.on()).toBe(false);
    plugin.resolve({ status: "ready", values: gitCapture?.schema.parse({}) });
    await settled();
    expect(plugin.on()).toBe(false);
    plugin.emit(ready(true));
    expect(plugin.on()).toBe(true);
    plugin.emit({ status: "invalid" });
    expect(plugin.on()).toBe(false);
    await plugin.cleanup();
    expect(plugin.listeners.size).toBe(0);
  });

  it("is on after the first read when the stored value is true", async () => {
    const plugin = start();
    plugin.resolve(ready(true));
    await settled();
    expect(plugin.on()).toBe(true);
    await plugin.cleanup();
  });

  it("stays off when the value cannot be read", async () => {
    const plugin = start();
    plugin.reject(new Error("no host"));
    await settled();
    expect(plugin.on()).toBe(false);
    await plugin.cleanup();
  });

  it("does not replace a newer value with a first read that returns late", async () => {
    const plugin = start();
    plugin.emit(ready(true));
    plugin.resolve(ready(false));
    await settled();
    expect(plugin.on()).toBe(true);
    await plugin.cleanup();
  });
});
