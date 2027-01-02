/** The server entry runs the background catalog check, and every pass tells it how it ended. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { TeamUpdateCheckDeps } from "../server/team-update-check";

const catalog = vi.hoisted(() => ({ catalogStamp: vi.fn(), syncOnce: vi.fn(), changeOptIn: vi.fn(), changeUploads: vi.fn() }));
const home = vi.hoisted(() => ({ reconcileOnce: vi.fn(), reconcile: vi.fn() }));
const inventory = vi.hoisted(() => ({ startup: vi.fn(async () => {}), noteConnected: vi.fn(async () => {}), list: vi.fn(), rescan: vi.fn() }));
const init = vi.hoisted(() => vi.fn());
const changes = vi.hoisted(() => ({ mergeOvertaken: vi.fn(async (): Promise<unknown[]> => []) }));
const seen = vi.hoisted(() => ({
  check: undefined as undefined | { deps: TeamUpdateCheckDeps; start: () => void; stop: () => void; passEnded: (stamp: string | undefined, onlyWaits?: boolean) => void },
  timers: [] as (() => void)[],
  readSyncReport: undefined as undefined | (() => unknown),
}));

vi.mock("../server/team-catalog", async (original) => ({ ...(await original<object>()), createTeamCatalogSync: () => catalog }));
vi.mock("../server/team-changes", () => ({ createTeamChanges: () => changes }));
vi.mock("../server/managed-home", async (original) => ({ ...(await original<object>()), createManagedHome: () => home }));
vi.mock("../server/team-requests", () => ({ createTeamRequests: () => ({ beforeSync: async () => undefined, afterSync: async () => {}, act: async () => {} }) }));
vi.mock("../server/inventory-sync", () => ({ createInventorySync: () => inventory }));
vi.mock("../server/skill-hub", async (original) => ({
  ...(await original<object>()),
  createSkillHub: (deps: { readSyncReport: () => unknown }) => {
    seen.readSyncReport = deps.readSyncReport;
    return { read: async () => ({}) };
  },
}));
// The real loop runs; only its timer is held, so the test decides when a tick runs.
vi.mock("../server/team-update-check", async (original) => {
  const real = await original<typeof import("../server/team-update-check")>();
  return {
    ...real,
    createTeamUpdateCheck: (deps: TeamUpdateCheckDeps) => {
      const check = real.createTeamUpdateCheck({
        ...deps,
        setTimer: (fn) => {
          seen.timers.push(fn);
          return () => {};
        },
      });
      const spied = { ...check, start: vi.fn(check.start), stop: vi.fn(check.stop), passEnded: vi.fn(check.passEnded) };
      seen.check = { deps, start: spied.start, stop: spied.stop, passEnded: spied.passEnded };
      return spied;
    },
  };
});
vi.mock("../server/harness-setup", () => ({
  createHarnessSetup: () => ({ removeOldRoutes: async () => {}, init, retryFailedInstalls: () => {}, reconcileCodexHooks: async () => {} }),
}));
vi.mock("../server/login-machine", () => ({ createLoginMachine: () => ({ init: async () => {}, stop: () => {} }) }));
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
let cleanup: (() => Promise<unknown>) | undefined;

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "team-update-wiring-"));
  vi.stubEnv("HOME", tmp);
  vi.stubEnv("PASEO_HOME", join(tmp, ".paseo"));
  vi.stubEnv("PASEO_AGENT_MEMORY_DATA_DIR", join(tmp, "data"));
  vi.stubEnv("PATH", join(tmp, "no-such-bin"));
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(tmp, { recursive: true, force: true });
});

const pulled = (extra: Record<string, unknown> = {}) => ({ userId: "u1", listFailed: false, issues: [], stamp: "s1", ...extra });
const report = (extra: Record<string, unknown> = {}) => ({ targets: [], tools: [], conflicts: [], limitations: [], delivered: [], replaced: [], ...extra });

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  seen.timers.length = 0;
  catalog.catalogStamp.mockReset();
  catalog.syncOnce.mockReset().mockResolvedValue(pulled());
  home.reconcileOnce.mockReset().mockResolvedValue(report());
  init.mockReset().mockResolvedValue(undefined);
  changes.mergeOvertaken.mockReset().mockResolvedValue([]);
  Object.values(inventory).forEach((fn) => fn.mockClear());
});
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  vi.restoreAllMocks();
});

async function start() {
  const { default: contribute } = await import("../index.server");
  cleanup = contribute({
    registerSettings: () => ({ read: async () => ({ status: "invalid" }), subscribe: () => () => {} }),
    addHook: () => () => {},
    handle: () => {},
  } as never) as () => Promise<unknown>;
  return seen.check!;
}

describe("server wiring of the background catalog check", () => {
  it("starts the check after a successful init, and stops it on dispose", async () => {
    let finish!: () => void;
    init.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
    const check = await start();
    await new Promise((resolve) => setImmediate(resolve));
    expect(check.start).not.toHaveBeenCalled();

    finish();
    await vi.waitFor(() => expect(check.start).toHaveBeenCalledTimes(1));
    expect(check.stop).not.toHaveBeenCalled();
    await cleanup!();
    cleanup = undefined;
    expect(check.stop).toHaveBeenCalledTimes(1);
  });

  it("does not start the check when init fails", async () => {
    init.mockRejectedValue(new Error("no"));
    const check = await start();
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledWith("init failed (Error)"));
    expect(check.start).not.toHaveBeenCalled();
  });

  it("runs the pass of the check through the queue", async () => {
    let running = 0;
    let most = 0;
    catalog.syncOnce.mockImplementation(async () => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 10));
      running--;
      return pulled();
    });
    const check = await start();

    await Promise.all([check.deps.sync(), check.deps.sync()]);

    expect(catalog.syncOnce).toHaveBeenCalledTimes(2);
    expect(most).toBe(1);
  });

  it("asks the catalog for the stamp", async () => {
    catalog.catalogStamp.mockResolvedValue("s9");
    const check = await start();
    expect(await check.deps.stamp()).toBe("s9");
  });

  it.each([
    ["settled", pulled(), report(), "s1"],
    ["with a failed download", pulled({ issues: [{ kind: "plugin", name: "pengi", teamId: "team-a", code: "download_failed" }] }), report(), undefined],
    [
      "with a failed tool command for a team plugin",
      pulled(),
      report({ limitations: [{ code: "codex_plugin_command_failed", targetId: "codex", name: "pengi" }] }),
      undefined,
    ],
    ["without a stamp", pulled({ stamp: undefined, listFailed: true }), report(), undefined],
    ["for a signed-out person", pulled({ userId: null, stamp: undefined }), report(), undefined],
  ])("reports a pass that is %s", async (_what, result, managed, stamp) => {
    const { createStore } = await import("../server/store");
    await createStore(join(tmp, "data")).writeManaged({
      version: 1,
      symlinks: [],
      agyPlugins: [],
      cursorPlugins: [],
      claudePlugins: [],
      codexPlugins: [],
      catalogItems: [{ kind: "plugin", name: "pengi", teamId: "team-a", itemId: "i", version: 1, contentHash: "a".repeat(64), diskHash: "b".repeat(64) }],
      optedIn: [],
    });
    catalog.syncOnce.mockResolvedValue(result);
    home.reconcileOnce.mockResolvedValue(managed);
    const check = await start();

    await check.deps.sync();

    expect(check.passEnded).toHaveBeenLastCalledWith(stamp);
  });

  it("keeps the check going while hooks of a team plugin are not on, and settles when a pass turned them on", async () => {
    const { createStore } = await import("../server/store");
    await createStore(join(tmp, "data")).writeManaged({
      version: 1,
      symlinks: [],
      agyPlugins: [],
      cursorPlugins: [],
      claudePlugins: [],
      codexPlugins: [],
      catalogItems: [{ kind: "plugin", name: "pengi", teamId: "team-a", itemId: "i", version: 1, contentHash: "a".repeat(64), diskHash: "b".repeat(64) }],
      optedIn: [],
    });
    home.reconcileOnce.mockResolvedValueOnce(report({ limitations: [{ code: "plugin_hooks_off", targetId: "codex", name: "pengi" }] }));
    const check = await start();

    await check.deps.sync();
    expect(check.passEnded).toHaveBeenLastCalledWith(undefined);
    await check.deps.sync();
    expect(check.passEnded).toHaveBeenLastCalledWith("s1");
  });

  it("merges what the sync found, between the sync and the tool pass", async () => {
    const overtaken = [{ record: { name: "pengi" }, item: { version: 2 } }];
    const steps: unknown[] = [];
    catalog.syncOnce.mockImplementation(async () => (steps.push("sync"), pulled({ overtaken })));
    changes.mergeOvertaken.mockImplementation(async (...args: unknown[]) => (steps.push(args[0]), []));
    home.reconcileOnce.mockImplementation(async () => (steps.push("tools"), report()));
    const check = await start();

    await check.deps.sync();

    expect(steps).toEqual(["sync", overtaken, "tools"]);
  });

  const merge = { name: "pengi", teamId: "team-a", version: 2 };
  it.each([
    ["waits for a quiet folder", { ...merge, outcome: "waiting" }, [undefined, true]],
    ["found a conflict", { ...merge, outcome: "conflict", paths: ["a"] }, ["s1"]],
    ["can work later", { ...merge, outcome: "not_possible", code: "changed_again" }, [undefined]],
  ])("reports a pass with a merge that %s", async (_what, outcome, reported) => {
    changes.mergeOvertaken.mockResolvedValue([outcome]);
    const check = await start();

    await check.deps.sync();

    expect(vi.mocked(check.passEnded).mock.lastCall).toEqual(reported);
  });

  it("gives the hub what the merge of the pass could not do", async () => {
    changes.mergeOvertaken.mockResolvedValue([{ ...merge, outcome: "waiting" }]);
    const check = await start();

    await check.deps.sync();

    expect(seen.readSyncReport!()).toMatchObject({ userId: "u1", report: { merges: [{ ...merge, outcome: "waiting" }] } });
  });

  it("reports nothing settled when the pass throws", async () => {
    catalog.syncOnce.mockRejectedValue(new Error("boom"));
    const check = await start();

    await expect(check.deps.sync()).rejects.toThrow("boom");

    expect(check.passEnded).toHaveBeenLastCalledWith(undefined);
  });

  it("lets the hub say why a new version was not installed, after one tick and without a hub or scan call", async () => {
    catalog.catalogStamp.mockResolvedValue("s2");
    catalog.syncOnce.mockResolvedValue(pulled({ stamp: "s2", issues: [{ kind: "plugin", name: "pengi", teamId: "team-a", code: "download_failed" }] }));
    const check = await start();
    await vi.waitFor(() => expect(check.start).toHaveBeenCalled());

    seen.timers[0]!();

    await vi.waitFor(() =>
      expect(seen.readSyncReport!()).toMatchObject({ userId: "u1", report: { issues: [{ name: "pengi", code: "download_failed" }] } }),
    );
    expect([inventory.list, inventory.rescan, inventory.noteConnected].map((fn) => fn.mock.calls.length)).toEqual([0, 0, 0]);
  });
});
