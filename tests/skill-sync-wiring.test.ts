/** The server entry gives the sync of used skills its three sources: task sessions, inventory reports and uses. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { InventorySyncDeps } from "../server/inventory-sync";
import type { SkillUsageDeps } from "../server/skill-usage";
import type { TaskSessionDeps } from "../server/task-session";

const skillSync = vi.hoisted(() => ({ noteBinding: vi.fn(async () => {}), afterReport: vi.fn(), boundTeam: vi.fn(), afterUse: vi.fn(), idle: vi.fn() }));
const seen = vi.hoisted(() => ({ inventory: undefined as unknown, tasks: undefined as unknown, usage: undefined as unknown }));
const handled = vi.hoisted(() => [] as string[]);

vi.mock("../server/skill-sync", () => ({ createSkillSync: () => skillSync }));
vi.mock("../server/inventory-sync", () => ({
  createInventorySync: (deps: unknown) => {
    seen.inventory = deps;
    return { startup: async () => {}, noteConnected: async () => {}, list: vi.fn(), rescan: vi.fn() };
  },
}));
vi.mock("../server/task-session", async (original) => ({
  ...(await original<object>()),
  createTaskSessionReporter: (deps: unknown) => {
    seen.tasks = deps;
    const hook = async () => {};
    return { turnBefore: hook, turnAfter: hook, closed: hook, archived: hook, metadataAfter: hook, useMetadataHook: () => {}, start: hook, stop: hook, idle: hook };
  },
}));
vi.mock("../server/skill-usage", async (original) => ({
  ...(await original<object>()),
  createSkillUsageHook: (deps: unknown) => {
    seen.usage = deps;
    return async () => {};
  },
}));
vi.mock("../server/team-catalog", async (original) => ({ ...(await original<object>()), createTeamCatalogSync: () => ({ catalogStamp: vi.fn(), syncOnce: async () => ({ userId: null }), changeOptIn: vi.fn(), changeUploads: vi.fn() }) }));
vi.mock("../server/team-requests", () => ({ createTeamRequests: () => ({ beforeSync: async () => undefined, afterSync: async () => {}, act: async () => {} }) }));
vi.mock("../server/team-update-check", async (original) => ({ ...(await original<object>()), createTeamUpdateCheck: () => ({ start: () => {}, stop: () => {}, passEnded: () => {} }) }));
// The recorder writes its queue files after dispose, so it does not run here.
vi.mock("../server/recorder-service", async (original) => ({
  ...(await original<object>()),
  createRecorderService: () => ({ start: async () => {}, stop: async () => {}, status: () => ({ supported: false }), noteTurnStart: () => {}, noteTurnEnd: () => {} }),
}));
vi.mock("../server/managed-home", async (original) => ({ ...(await original<object>()), createManagedHome: () => ({ reconcileOnce: async () => null, reconcile: async () => {} }) }));
vi.mock("../server/harness-setup", () => ({
  createHarnessSetup: () => ({ removeOldRoutes: async () => {}, init: async () => {}, retryFailedInstalls: () => {}, reconcileCodexHooks: async () => {} }),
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
vi.mock("../server/watchdog", () => ({ installWatchdog: async () => {}, readWatchdogState: async () => ({}), watchdogStateFile: () => "unused" }));

let tmp = "";
let cleanup: (() => Promise<unknown>) | undefined;

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "skill-sync-wiring-"));
  vi.stubEnv("HOME", tmp);
  vi.stubEnv("PASEO_HOME", join(tmp, ".paseo"));
  vi.stubEnv("PASEO_AGENT_MEMORY_DATA_DIR", join(tmp, "data"));
  vi.stubEnv("PATH", join(tmp, "no-such-bin"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { default: contribute } = await import("../index.server");
  cleanup = contribute({ registerSettings: () => ({ read: async () => ({ status: "invalid" }), subscribe: () => () => {} }), addHook: () => () => {}, handle: (rpc: { name: string }) => void handled.push(rpc.name) } as never) as () => Promise<unknown>;
});
afterAll(async () => {
  await cleanup?.();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(tmp, { recursive: true, force: true });
});

describe("server wiring of the sync of used skills", () => {
  it("serves the screens of the synced skills", () => {
    expect(handled).toEqual(expect.arrayContaining(["skills.synced.people", "skills.synced.list", "skills.synced.stop", "skills.synced.allow"]));
  });

  it("gives the use hook the sync", () => {
    expect((seen.usage as SkillUsageDeps).sync).toBe(skillSync);
  });

  it("keeps the team of each bind and update reply", async () => {
    const scope = { origin: "https://panel.example", userId: "u1" };
    await (seen.tasks as TaskSessionDeps).onBound!("agent-1", scope, "T1");
    expect(skillSync.noteBinding).toHaveBeenCalledWith("agent-1", scope, "T1");
  });

  it("tries the waiting folders after each inventory report", () => {
    (seen.inventory as InventorySyncDeps).afterReport!(["/work"]);
    expect(skillSync.afterReport).toHaveBeenCalledWith(["/work"]);
  });
});
