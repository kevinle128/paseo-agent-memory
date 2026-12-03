import { hostname } from "node:os";
import type { PluginHandlerContext, PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server";
import { parseBaseUrl } from "./shared/base-url";
import { PLACEHOLDER_ORIGIN } from "./shared/constants";
import {
  installHookRpc,
  inventoryListRpc,
  inventoryRescanRpc,
  logoutRpc,
  loginRpc,
  pluginsInstalledRpc,
  pollRpc,
  skillHubRpc,
  skillPublishPreviewRpc,
  skillPublishRpc,
  statusRpc,
} from "./shared/rpc";
import { connection, mcp } from "./shared/settings";
import { mcpEnabled } from "./shared/view";
import { ensureDataDir, resolveDataDir } from "./server/data-dir";
import { createDeviceApi } from "./server/device-api";
import { createInventoryApi } from "./server/inventory-api";
import { createInventorySync } from "./server/inventory-sync";
import { createSkillUsageHook } from "./server/skill-usage";
import { createTeamCatalogSync } from "./server/team-catalog";
import { createLoginMachine, type MachineSettings } from "./server/login-machine";
import { createHarnessSetup } from "./server/harness-setup";
import { detectHarnesses, detectManagedTargets, resolvePaths } from "./server/harness-paths";
import { createManagedHome } from "./server/managed-home";
import { createInstallerRunner } from "./server/hooks-installer";
import { chainOpenSteps, createAgyGatewayEnvHook } from "./server/agy-gateway-env";
import { createMcpAttachHook } from "./server/mcp-attach";
import { createPluginDescriber, listClaudePlugins } from "./server/claude-plugins";
import { createSkillHub } from "./server/skill-hub";
import type { HubSyncReport } from "./shared/skill-hub";
import { createSkillPublish } from "./server/skill-publish";
import { scanLocatedSkills } from "./server/skill-scanner";
import { createStore } from "./server/store";
import { createWorkQueue } from "./server/work-queue";

type SettingsRead = PluginSettingsState<typeof connection.schema>;

function toMachineSettings(state: SettingsRead): MachineSettings {
  if (state.status !== "ready") {
    return {
      origin: null,
      originError: "invalid_base_url",
      deviceName: "",
      instanceId: "default",
    };
  }
  const { baseUrl, deviceName, instanceId } = state.values;
  const parsed = parseBaseUrl(baseUrl);
  if (!parsed.ok) return { origin: null, originError: "invalid_base_url", deviceName, instanceId };
  if (parsed.origin === PLACEHOLDER_ORIGIN) {
    return { origin: null, originError: "not_configured", deviceName, instanceId };
  }
  return { origin: parsed.origin, deviceName, instanceId };
}

async function workspaceDirs(paseo: PluginHandlerContext["paseo"]): Promise<string[] | null> {
  try {
    const listed = await paseo.workspaces.list();
    const dirs: string[] = [];
    for (const entry of listed.entries) {
      const dir = entry.workspaceDirectory ?? entry.projectRootPath;
      if (typeof dir === "string" && dir.length > 0) dirs.push(dir);
    }
    return dirs;
  } catch {
    console.error("inventory workspaces failed");
    return null;
  }
}

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(connection);
  const mcpSettings = server.registerSettings(mcp);
  const lifetime = new AbortController();
  const dir = resolveDataDir();
  console.log(`data dir: ${dir}`);

  const store = createStore(dir);
  const paths = resolvePaths();
  const readSettings = async () => toMachineSettings(await settings.read());
  const enqueue = createWorkQueue();
  const managedHome = createManagedHome({
    store,
    paths,
    env: process.env,
    signal: lifetime.signal,
    enqueue,
  });
  const api = createInventoryApi({ signal: lifetime.signal });
  const teamCatalog = createTeamCatalogSync({
    store,
    paths,
    readSettings,
    api,
    enqueue,
  });
  // Kept in memory with its user, so the hub can say why a team item is missing or only partly set up.
  let lastSync: { userId: string; report: HubSyncReport } | undefined;
  // One queue slot covers sync and reconcile, so a later publish cannot start during an earlier reconcile.
  const publishLocal = () =>
    enqueue(async () => {
      try {
        const pulled = await teamCatalog.syncOnce();
        const report = await managedHome.reconcileOnce();
        // The account the pull itself used, not one read before or after it.
        const userId = pulled.userId;
        if (!userId) {
          lastSync = undefined;
          return;
        }
        // Reconcile knows names only; the installed record says which team's copy is on disk.
        const owners = new Map(((await store.readManaged())?.catalogItems ?? []).map((row) => [`${row.kind}\0${row.name}`, row.teamId]));
        const owned = <T extends { kind: "skill" | "plugin"; name: string }>(row: T): (T & { teamId: string })[] => {
          const teamId = owners.get(`${row.kind}\0${row.name}`);
          return teamId ? [{ ...row, teamId }] : [];
        };
        const seenIssues = new Set<string>();
        const issues = [
          ...pulled.issues,
          ...report.limitations.flatMap((row) => owned({ kind: "plugin" as const, name: row.name, code: row.code, targetId: row.targetId })),
          ...report.conflicts.flatMap((row) => owned({ kind: row.kind, name: row.item, code: "tool_folder_taken" as const, targetId: row.targetId })),
        ].filter((issue) => {
          const key = `${issue.kind}\0${issue.name}\0${issue.teamId}\0${issue.code}\0${"targetId" in issue ? issue.targetId : ""}`;
          if (seenIssues.has(key)) return false;
          seenIssues.add(key);
          return true;
        });
        lastSync = {
          userId,
          report: {
            listFailed: pulled.listFailed,
            delivered: report.delivered.flatMap(owned),
            issues,
          },
        };
      } catch (error) {
        // Cleared on failure, so a pull that throws does not leave an older report on screen.
        lastSync = undefined;
        throw error;
      }
    });
  const inventory = createInventorySync({
    store,
    readSettings,
    api,
    paths,
    env: process.env,
    beforeScan: () => publishLocal().then(() => undefined),
    whenSignedOut: () => managedHome.reconcile().then(() => undefined),
  });
  const harness = createHarnessSetup({
    store,
    paths,
    detect: (resolved) => detectHarnesses(resolved),
    runInstaller: createInstallerRunner(),
    now: Date.now,
    signal: lifetime.signal,
  });
  const machine = createLoginMachine({
    store,
    harness,
    api: createDeviceApi({ signal: lifetime.signal }),
    readSettings,
    // Login completion is not a handler context, so paseo.workspaces is unavailable.
    // The scan reports user roots only until the Account screen supplies directories.
    onConnected: () => {
      // New login and in-place renewal both publish once. A later list rescans real workspaces.
      void inventory.noteConnected();
    },
    now: Date.now,
    setTimer: (fn, ms) => {
      const timer = setTimeout(fn, ms);
      timer.unref?.();
      return () => clearTimeout(timer);
    },
    hostName: hostname,
    abort: () => lifetime.abort(),
  });

  // Keep the outcome instead of a rejected promise: an unhandled rejection would exit the subprocess.
  const initError = ensureDataDir(dir)
    .then(() => harness.init())
    .then(() => machine.init())
    .then(() => {
      // A folder scan must not decide whether the plugin becomes ready.
      // startup() reads the session once: a live session publishes once before
      // the user-root scan, and a missing or expired session only reconciles.
      // PluginServerContext has no paseo handle, so that scan passes
      // workspaces: []. Project skills already on Core stay absent until
      // inventoryListRpc calls context.paseo.workspaces.list().
      void inventory.startup();
    })
    .then(
      () => null,
      (error: unknown) => {
        console.error(`init failed (${error instanceof Error ? error.name : "unknown"})`);
        return error;
      },
    );
  const ready = async () => {
    if (await initError) throw new Error("Agent-Memory plugin could not start; see plugin logs");
  };

  // The open hook reads local files only. The MCP switch is read on every open, so a change applies to the next agent.
  const attachMcp = createMcpAttachHook({
    readEnabled: async () => mcpEnabled(await mcpSettings.read()),
    readSettingsOrigin: async () => toMachineSettings(await settings.read()).origin,
    readCredential: () => store.readCredential(),
    now: Date.now,
    log: (message) => console.error(message),
  });
  // Not behind the MCP switch: it is part of the Antigravity setup, which is not.
  const injectAgyGateway = createAgyGatewayEnvHook({
    readCredential: () => store.readCredential(),
    readSettingsOrigin: async () => toMachineSettings(await settings.read()).origin,
    readHarness: () => store.readHarness(),
    now: Date.now,
    log: (message) => console.error(message),
  });
  // One handler, so the second step sees the result of the first.
  server.addHook("agent.open.before", chainOpenSteps(attachMcp, injectAgyGateway));
  server.addHook(
    "agent.turn.after",
    createSkillUsageHook({
      store,
      readSettings,
      api,
      paths,
      env: process.env,
      now: Date.now,
    }),
  );

  server.handle(statusRpc, async () => {
    await ready();
    return machine.status();
  });
  server.handle(pollRpc, async () => {
    await ready();
    return machine.poll();
  });
  server.handle(loginRpc, async () => {
    await ready();
    return machine.login();
  });
  server.handle(logoutRpc, async ({ force }) => {
    await ready();
    return machine.logout(force ?? false);
  });
  server.handle(installHookRpc, async ({ id }) => {
    await ready();
    return machine.installHook(id);
  });
  server.handle(inventoryListRpc, async (_input, context) => {
    await ready();
    return inventory.list(await workspaceDirs(context.paseo));
  });
  const skillHub = createSkillHub({
    store,
    readSettings,
    api,
    readMcpEnabled: async () => mcpEnabled(await mcpSettings.read()),
    readSyncReport: () => lastSync,
    detectHarnesses: async () => {
      const [managed, hooks] = await Promise.all([
        detectManagedTargets(paths, process.env),
        detectHarnesses(paths, process.env),
      ]);
      return [...managed, ...hooks];
    },
  });
  server.handle(inventoryRescanRpc, async (_input, context) => {
    await ready();
    return inventory.rescan(await workspaceDirs(context.paseo));
  });
  server.handle(skillHubRpc, async () => {
    await ready();
    return skillHub.read();
  });
  // Local only: the list names plugins and skills, never a folder, and nothing here goes to Agent-Memory.
  const describePlugins = createPluginDescriber();
  server.handle(pluginsInstalledRpc, async (_input, context) => {
    await ready();
    const workspaces = (await workspaceDirs(context.paseo)) ?? [];
    return { plugins: await describePlugins(paths, await listClaudePlugins({ paths, workspaces })) };
  });
  // The folder is read on this machine only. The workspaces are read per call, like the inventory scan.
  const publisher = (context: PluginHandlerContext) =>
    createSkillPublish({
      store,
      readSettings,
      api,
      locateSkills: async () => {
        const workspaces = await workspaceDirs(context.paseo);
        if (workspaces === null) throw new Error("workspaces unavailable");
        return scanLocatedSkills({ paths, env: process.env, workspaces });
      },
      claudePlugins: async () => {
        const workspaces = await workspaceDirs(context.paseo);
        if (workspaces === null) throw new Error("workspaces unavailable");
        return listClaudePlugins({ paths, workspaces });
      },
    });
  server.handle(skillPublishPreviewRpc, async (input, context) => {
    await ready();
    return publisher(context).preview(input);
  });
  server.handle(skillPublishRpc, async (input, context) => {
    await ready();
    return publisher(context).publish(input);
  });

  return () => {
    machine.stop();
  };
}
