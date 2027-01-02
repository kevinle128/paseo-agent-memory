import { homedir, hostname } from "node:os";
import { delimiter, join } from "node:path";
import type { PluginHandlerContext, PluginServerContext, PluginSettingsState } from "@getpaseo/plugin/server";
import { canonicalOrigin, parseBaseUrl } from "./shared/base-url";
import { PLACEHOLDER_ORIGIN } from "./shared/constants";
import { switchAccount } from "./server/switch-account";
import {
  accountsRpc,
  switchAccountRpc,
  watchdogRpc,
  installHookRpc,
  inventoryListRpc,
  inventoryRescanRpc,
  logoutRpc,
  loginKeyRpc,
  loginRpc,
  pluginsDetectedRpc,
  codexSourceRepairRpc,
  pluginsInstalledRpc,
  pollRpc,
  skillHubRpc,
  skillPublishPreviewRpc,
  skillPublishRpc,
  publishUploadStartRpc,
  publishUploadProbeRpc,
  publishUploadPartRpc,
  publishUploadFinishRpc,
  publishUploadCancelRpc,
  statusRpc,
  skillCopiesRpc,
  skillsImprovementApplyRpc,
  skillsImprovementRejectRpc,
  skillsSyncedAllowRpc,
  skillsSyncedCompareRpc,
  skillsSyncedListRpc,
  skillsSyncedMergeAcceptRpc,
  skillsSyncedMergePrepareRpc,
  skillsSyncedMergePreviewRpc,
  skillsSyncedPeopleRpc,
  skillsSyncedPullRpc,
  skillsSyncedRestoreRpc,
  skillsSyncedStopRpc,
  skillCopiesSeenRpc,
  skillCopyResolveRpc,
  skillCopyRpc,
  teamSkillsRpc,
  teamInstallRpc,
  teamPullRpc,
  teamChangesRpc,
  teamHistoryRpc,
  teamMergeAcceptRpc,
  teamMergePrepareRpc,
  teamMergePreviewRpc,
  teamDiscardRpc,
  teamRequestRpc,
  teamSendRpc,
  teamUninstallRpc,
} from "./shared/rpc";
import { connection, gitCapture, mcp } from "./shared/settings";
import { mcpEnabled, switchEnabled } from "./shared/view";
import { ensureDataDir, resolveDataDir } from "./server/data-dir";
import { createDeviceApi } from "./server/device-api";
import { createInventoryApi } from "./server/inventory-api";
import { createSkillSynced } from "./server/skill-synced";
import { createInventorySync } from "./server/inventory-sync";
import { localSkillNameError } from "./shared/inventory";
import { createSkillUsageHook } from "./server/skill-usage";
import { createSkillSync } from "./server/skill-sync";
import { createTeamCatalogSync } from "./server/team-catalog";
import { createTaskSessionReporter } from "./server/task-session";
import { createTeamAgentTool, createTeamToolHook } from "./server/team-agent-tool";
import { createTeamChanges } from "./server/team-changes";
import { createTeamRequests } from "./server/team-requests";
import { createLoginMachine, type MachineSettings } from "./server/login-machine";
import { createHarnessSetup } from "./server/harness-setup";
import { codexDir, detectHarnesses, detectManagedTargets, findCliBinary, findCodexBinary, resolvePaths, searchDirs } from "./server/harness-paths";
import { createManagedHome, type ManagedReport } from "./server/managed-home";
import { createInstallerRunner } from "./server/hooks-installer";
import { codexHookCommand, createHooksList, removeMovedHooks, settleCodexHooks } from "./server/codex-hooks";
import { chainOpenSteps } from "./server/agy-gateway-env";
import { createDeviceAgent } from "./server/device-agent";
import { createCaptureTurnHook, createCaptureTurnStartHook } from "./server/capture-hook";
import { createQuotaTurnHook } from "./server/quota-switch";
import { createCaptureTransport } from "./server/capture-transport";
import { createCaptureUploader } from "./server/capture-uploader";
import { createGitCapture } from "./server/capture-git";
import { RECORDER_ID_ENV, createRecorderEnvHook, createRecorderService, recorderIdentity, recorderPaths } from "./server/recorder-service";
import { fetchProbeHits, probeTool, removeScratch, runTool, writePrivate } from "./server/tool-probe";
import { installWatchdog, readWatchdogState, watchdogStateFile } from "./server/watchdog";
import { createMcpAttachHook } from "./server/mcp-attach";
import { createProxyRecallSource, gitIdentity } from "./server/recall-source";
import {
  createInjectionLog,
  createMemoryPromptHook,
  createTurnContextHook,
  recallForNativeHook,
  type InjectionDeps,
} from "./server/injection";
import { createPluginDescriber, listClaudePlugins } from "./server/claude-plugins";
import { buildSyncReport, createSkillHub } from "./server/skill-hub";
import type { HubSyncReport } from "./shared/skill-hub";
import { createSkillPublish, createUploadStates } from "./server/skill-publish";
import { detectPlugins } from "./server/detected-plugins";
import { detectCodexPlugins, type CodexProblems } from "./server/provider-marketplace";
import { scanLocatedSkills } from "./server/skill-scanner";
import { createPluginChange } from "./server/plugin-change";
import { createStore } from "./server/store";
import { createSkillCopies } from "./server/skill-copies";
import { createTeamUpdateCheck, passSettled, TEAM_UPDATE_CHECK_MS } from "./server/team-update-check";
import { createWorkQueue } from "./server/work-queue";

// Under the 2 s the Paseo fork gives one plugin for the hook.
const RECALL_BUDGET_MS = 1_500;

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
  return { origin: canonicalOrigin(parsed.origin), deviceName, instanceId };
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
  const gitSettings = server.registerSettings(gitCapture);
  // The uploader asks for this switch without waiting, so it is kept here. Off until the first read returns.
  let captureGit = false;
  let gitSwitchChanged = false;
  const unsubscribeGit = gitSettings.subscribe((state) => {
    gitSwitchChanged = true;
    captureGit = switchEnabled(state);
  });
  void gitSettings.read().then(
    (state) => {
      if (!gitSwitchChanged) captureGit = switchEnabled(state);
    },
    () => console.error("the git state switch could not be read; it counts as off"),
  );
  const lifetime = new AbortController();
  const dir = resolveDataDir();
  console.log(`data dir: ${dir}`);

  const store = createStore(dir);
  const paths = resolvePaths();
  const readSettings = async () => toMachineSettings(await settings.read());
  const enqueue = createWorkQueue();
  // Each read-change-write of the Codex config.toml takes its turn here: the tool pass and the harness jobs run side by side.
  const codexConfigQueue = createWorkQueue();
  const managedHome = createManagedHome({
    store,
    paths,
    env: process.env,
    signal: lifetime.signal,
    enqueue,
    codexConfigQueue,
  });
  const api = createInventoryApi({ signal: lifetime.signal });
  const teamCatalog = createTeamCatalogSync({
    store,
    paths,
    readSettings,
    api,
    enqueue,
  });
  // What a member's request still has to do here once the admins decide, done before and after the sync below.
  const teamRequests = createTeamRequests({
    store,
    readSettings,
    api,
    paths,
    optIn: (item) => teamCatalog.changeOptIn(item, true),
    changeUploads: teamCatalog.changeUploads,
  });
  // Kept in memory with its user, so the hub can say why a team item is missing or only partly set up.
  let lastSync: { userId: string; report: HubSyncReport } | undefined;
  // Finds a new team version while the daemon runs; every pass below tells it how it ended.
  const updateCheck = createTeamUpdateCheck({
    stamp: teamCatalog.catalogStamp,
    sync: () => publishLocal(),
    intervalMs: TEAM_UPDATE_CHECK_MS,
    setTimer: (fn, ms) => {
      const timer = setTimeout(fn, ms);
      timer.unref?.();
      return () => clearTimeout(timer);
    },
    log: (message) => console.error(message),
  });
  // One queue slot covers sync and reconcile, so a later publish cannot start during an earlier reconcile.
  const syncPass = async (options?: { force?: boolean }): Promise<ManagedReport | null> => {
    try {
      const round = await teamRequests.beforeSync();
      const pulled = await teamCatalog.syncOnce();
      await teamRequests.afterSync(round);
      // Before the tool pass, so that an edit that the merge closes reaches the tools in this pass.
      const merges = await teamChanges.mergeOvertaken(pulled.overtaken ?? []);
      const report = await managedHome.reconcileOnce(options);
      // The account the pull itself used, not one read before or after it.
      const userId = pulled.userId;
      if (!userId) {
        lastSync = undefined;
        updateCheck.passEnded(undefined);
        return null;
      }
      // Reconcile knows names only; the installed record says which team's copy is on disk.
      const items = (await store.readManaged())?.catalogItems ?? [];
      const owners = new Map(items.map((row) => [`${row.kind}\0${row.name}`, row.teamId]));
      const names = new Set(items.map((row) => row.name));
      const settled = passSettled(pulled, report, names, merges);
      // A pass that only waits for a quiet folder is no failure: the next check comes after the normal time.
      if (!settled && passSettled(pulled, report, names, merges.filter((row) => row.outcome !== "waiting"))) updateCheck.passEnded(undefined, true);
      else updateCheck.passEnded(settled ? pulled.stamp : undefined);
      lastSync = { userId, report: buildSyncReport({ pulled: { ...pulled, userId }, report, owners, previous: lastSync, merges }) };
      return report;
    } catch (error) {
      // Cleared on failure, so a pull that throws does not leave an older report on screen.
      lastSync = undefined;
      updateCheck.passEnded(undefined);
      throw error;
    }
  };
  const publishLocal = (options?: { force?: boolean }) => enqueue(() => syncPass(options));
  // Looking at, sending and discarding the edits of a team plugin copy; the discard ends with the sync of `publishLocal`.
  const teamChanges = createTeamChanges({
    store,
    readSettings,
    api,
    paths,
    dataDir: dir,
    findGit: () => findCliBinary("git", process.env, paths),
    enqueue,
    reconcile: () => publishLocal(),
  });
  // The opt-in change and the sync that acts on it share one slot, so no other pass sees one without the other.
  const changePlugin = createPluginChange({ enqueue, teamCatalog, sync: ({ force }) => syncPass({ force }), store });
  // Sends the skills that the person uses. The reports and the task sessions below feed it.
  const skillSync = createSkillSync({
    store,
    readSettings,
    api,
    paths,
    env: process.env,
    signal: lifetime.signal,
  });
  const inventory = createInventorySync({
    store,
    readSettings,
    api,
    paths,
    env: process.env,
    beforeScan: () => publishLocal().then(() => undefined),
    whenSignedOut: () => managedHome.reconcile().then(() => undefined),
    afterReport: (workspaces) => skillSync.afterReport(workspaces),
  });
  // The Codex hooks live in hooks.json only; the proxy installer writes them into config.toml, so this runs after it.
  const codexCommand = codexHookCommand(paths.home);
  const moveCodexHooks = () =>
    codexConfigQueue(() =>
      settleCodexHooks({
        home: paths.home,
        codexDir: codexDir(paths),
        command: codexCommand,
        list: createHooksList({ codexBinary: () => findCodexBinary(process.env, paths), env: process.env, cwd: paths.home, command: codexCommand }),
        now: Date.now(),
      }),
    );
  const harness = createHarnessSetup({
    store,
    paths,
    detect: (resolved) => detectHarnesses(resolved),
    runInstaller: createInstallerRunner(),
    now: Date.now,
    signal: lifetime.signal,
    afterCodexHooks: moveCodexHooks,
    removeCodexHooks: (saved) => codexConfigQueue(() => removeMovedHooks({ codexDir: codexDir(saved), command: codexHookCommand(saved.home), now: Date.now() })),
  });
  // One runner for the whole run, so it remembers a probe child that did not end and starts no second one for that tool.
  const toolRun = runTool(25_000, searchDirs(process.env, paths).join(delimiter), { log: (message) => console.error(message) });
  // The recorder is an OS service of its own (macOS, Linux and Windows). The agent starts it once Core has answered.
  // One recorder per machine, with the fixed names and port; only a test that sets the id variable gets names of its own.
  const recorder = createRecorderService({
    dir,
    identity: recorderIdentity(process.env[RECORDER_ID_ENV]),
    platform: process.platform,
    home: paths.home,
    findBinary: (tool) => findCliBinary(tool, process.env, paths),
    // The real tool runs once against the recorder's probe host, in a folder of its own that goes away after.
    toolProbe: async (tool, binary, signal) => {
      const scratch = join(dir, `probe-${tool}-${process.pid}`);
      try {
        return await probeTool(tool, binary, {
          dir,
          port: recorder.port,
          home: paths.home,
          scratch,
          signal,
          run: toolRun,
          hits: () => fetchProbeHits(recorder.port),
          writeFile: writePrivate,
          log: (message) => console.error(message),
        });
      } finally {
        await removeScratch(scratch);
      }
    },
    log: (message) => console.error(message),
  });
  // What the recorder kept goes to Core: a cursor over its queue, the turn ends of Paseo and of native tools, the recall that was injected.
  // The device channel is made below with the device agent, so it is asked for at each send.
  const captureTransport = createCaptureTransport({ channel: () => deviceAgent.sync, log: (message) => console.error(message) });
  const capture = createCaptureUploader({
    dir,
    queueDir: recorderPaths(dir, paths.home).data,
    paused: () => recorder.removalPending(),
    post: captureTransport.post,
    postPart: captureTransport.postPart,
    injections: createInjectionLog({ dir }),
    git: gitIdentity,
    gitCapture: { ...createGitCapture({ dir: join(dir, "capture-git-spool"), now: Date.now }), enabled: () => captureGit },
    now: Date.now,
    log: (message) => console.error(message),
    setTimer: (fn, ms) => {
      const timer = setTimeout(fn, ms);
      timer.unref?.();
      return () => clearTimeout(timer);
    },
  });
  const sendSoon = () => {
    const timer = setTimeout(() => void capture.tick().catch(() => console.error("capture upload failed")), 1_700);
    timer.unref?.();
  };
  const noteTurnEnd: typeof capture.noteTurnEnd = async (end) => {
    await capture.noteTurnEnd(end);
    sendSoon();
  };
  const injection: InjectionDeps = {
    source: createProxyRecallSource({
      readCredential: () => store.readCredential(),
      readProxyOrigin: async () => (await store.readHarness())?.proxyOrigin || null,
      fetch,
      now: Date.now,
    }),
    log: createInjectionLog({ dir }),
    budgetMs: RECALL_BUDGET_MS,
    warn: (message) => console.error(message),
  };
  // Copies of teammates' skills, both sides. Core nudges over the device channel; the files go over the Panel.
  const skillCopies = createSkillCopies({
    store,
    readSettingsOrigin: async () => toMachineSettings(await settings.read()).origin,
    api,
    paths,
    env: process.env,
    dir,
    enqueue,
    reconcile: () => managedHome.reconcileOnce(),
    now: Date.now,
    log: (message) => console.error(message),
  });
  const deviceAgent = createDeviceAgent({
    store,
    dir,
    recall: (body) => recallForNativeHook(injection, body),
    paths,
    recorder,
    recorderPort: recorder.port,
    sessionQueueDir: recorderPaths(dir, paths.home).data,
    captureWipe: () => capture.wipe(),
    captureTurnEnd: async (body) => {
      await noteTurnEnd({ tool: body.tool as "claude" | "codex" | "agy", session: String(body.session), ...(typeof body.agent === "string" ? { agent: body.agent } : {}), ...(typeof body.pid === "number" ? { pid: body.pid } : {}), ...(typeof body.cwd === "string" ? { cwd: body.cwd } : {}) });
      return { ok: true };
    },
    env: process.env,
    readSettingsOrigin: async () => toMachineSettings(await settings.read()).origin,
    now: Date.now,
    log: (message) => console.error(message),
    onSkillCopies: (cause) => (cause === "open" ? skillCopies.opened() : skillCopies.nudged()),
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
      void deviceAgent.onConnected();
    },
    // The logins this machine holds copies of go with the key that fetched them.
    onLoggedOut: () => deviceAgent.wipeLocal(),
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
    // The route that earlier versions wrote goes first: init can resume a log out that deletes the record this reads.
    .then(() => harness.removeOldRoutes())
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
      updateCheck.start();
      void deviceAgent.start();
      // The daemon does not restart a crashed plugin, so an OS service does (it needs the paseo command to do so).
      void (async () => {
        const paseoBin = process.env.PASEO_CLI || (await findCliBinary("paseo", process.env, paths));
        if (!paseoBin) return console.error("watchdog not installed: the paseo command was not found");
        await installWatchdog({
          dir,
          platform: process.platform,
          paseoBin,
          paseoHome: process.env.PASEO_HOME || join(homedir(), ".paseo"),
          pluginId: "paseo-agent-memory",
          log: (message) => console.error(message),
        });
      })().catch(() => console.error("watchdog install failed"));
      // A client whose installer failed last time gets one more run, and the Codex hooks are moved and checked.
      void (async () => {
        const credential = await store.readCredential().catch(() => null);
        if (credential) harness.retryFailedInstalls(credential);
        await harness.reconcileCodexHooks();
      })().catch(() => console.error("codex hooks move failed"));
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
  // Only a Paseo build with this hook knows it; an older daemon refuses the name and the plugin runs without per-turn recall.
  let hasTurnRecall = false;
  try {
    (server as unknown as { addHook(name: string, handler: unknown): unknown }).addHook(
      "agent.turn.request",
      createTurnContextHook(injection),
    );
    hasTurnRecall = true;
  } catch {
    console.error("this Paseo has no agent.turn.request hook; sessions get no per-turn recall");
  }
  // One handler, so each step sees the result of the one before. The account step first: it may stop an open.
  // The memory prompt step turns the native hook's recall off, so it runs only when the per-turn recall replaces it.
  // The last step removes API keys and custom base URLs, including the Antigravity gateway URL, from every session.
  const openWithRecorder = chainOpenSteps(
    chainOpenSteps(deviceAgent.sessionOpenHook, attachMcp),
    createRecorderEnvHook({ status: () => recorder.status().tools, dir, port: recorder.port, home: paths.home, log: (message) => console.error(message) }),
  );
  // Before Paseo checks that the provider is available: Antigravity's check needs a login that has not ended.
  server.addHook("agent.create.before", deviceAgent.agentCreateHook);
  // Registered before the hooks below: the plugin host awaits the handlers of one invocation in order, so the reporter
  // handles an event first and is never delayed by the capture handler. It only queues the event and returns.
  const taskSessions = createTaskSessionReporter({
    store,
    api,
    readSettingsOrigin: async () => toMachineSettings(await settings.read()).origin,
    git: gitIdentity,
    onBound: (sessionId, scope, teamId) => skillSync.noteBinding(sessionId, scope, teamId),
    now: Date.now,
    log: (message) => console.error(message),
  });
  server.addHook("agent.turn.before", taskSessions.turnBefore);
  server.addHook("agent.turn.after", taskSessions.turnAfter);
  server.addHook("agent.close.after", taskSessions.closed);
  server.addHook("agent.archive.after", taskSessions.archived);
  // Only a Paseo build with this hook knows it; an older daemon refuses the name and the reporter keeps the update stream.
  try {
    (server as unknown as { addHook(name: string, handler: unknown): unknown }).addHook("agent.metadata.after", taskSessions.metadataAfter);
    taskSessions.useMetadataHook();
  } catch {
    console.error("this Paseo has no agent.metadata.after hook; task sessions follow the agent update stream");
  }
  taskSessions.start().catch(() => console.error("task sessions start failed"));
  server.addHook(
    "agent.open.before",
    chainOpenSteps(
      chainOpenSteps(hasTurnRecall ? chainOpenSteps(openWithRecorder, createMemoryPromptHook()) : openWithRecorder, deviceAgent.codexRefreshHook),
      deviceAgent.stripHook,
    ),
  );
  // Its own callback: the open chain above is not touched, and a failure here never stops a session from opening.
  server.addHook("agent.open.before", createTeamToolHook(createTeamAgentTool({ store, send: (input) => teamChanges.send(input) })));
  // A closed or archived Paseo agent no longer counts as a running session of its Client Type.
  server.addHook("agent.close.after", async (payload) => deviceAgent.agentEnded(payload.agent.id));
  server.addHook("agent.archive.after", async (payload) => deviceAgent.agentEnded(payload.agent.id));
  server.addHook("agent.turn.after", createCaptureTurnHook({ noteTurnEnd }));
  server.addHook("agent.turn.before", createCaptureTurnStartHook({ noteTurnStart: (agent, link) => capture.noteTurnStart(agent, link) }));
  // A turn that failed on the account's quota moves the tool to the next account and sends the message again, for sessions the recorder does not see too.
  server.addHook(
    "agent.turn.after",
    createQuotaTurnHook({ moveAfterQuota: (tool, input) => deviceAgent.moveAfterQuota(tool, input), log: (message) => console.error(message) }),
  );
  server.addHook(
    "agent.turn.after",
    createSkillUsageHook({
      store,
      readSettings,
      api,
      sync: skillSync,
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
  server.handle(loginKeyRpc, async ({ userKey }) => {
    await ready();
    return machine.loginWithKey(userKey);
  });
  server.handle(logoutRpc, async ({ force }) => {
    await ready();
    return machine.logout(force ?? false);
  });
  server.handle(accountsRpc, async () => {
    const applied = await deviceAgent.sync.applied();
    const status = recorder.status();
    return {
      accounts: Object.fromEntries(Object.entries(applied).filter(([, a]) => a).map(([tool, a]) => [tool, { email: a!.email }])),
      notices: deviceAgent.sync.notices(),
      recorder: status.supported ? { healthy: status.healthy, recoveryFailed: status.recoveryFailed, tools: status.tools } : undefined,
    };
  });
  server.handle(switchAccountRpc, async (input) => {
    await ready();
    return switchAccount(deviceAgent.sync, input);
  });
  server.handle(watchdogRpc, async () => {
    const state = await readWatchdogState(watchdogStateFile({ dir }));
    return state.gaveUpAt ? { gaveUpAt: state.gaveUpAt } : {};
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
    paths,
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
  server.handle(teamPullRpc, async () => {
    await ready();
    try {
      // A pull repairs what the user changed by hand, so it does not trust the last fingerprint.
      await publishLocal({ force: true });
      return { ok: true };
    } catch (error) {
      console.error(`team pull failed (${error instanceof Error ? error.name : "unknown"})`);
      return { ok: false };
    }
  });
  const handleChange = (on: boolean) => async (input: { teamId: string; name: string }) => {
    await ready();
    if (localSkillNameError(input.name) !== null) return { ok: false, problems: [{ code: "failed" as const }] };
    try {
      // Done only when every tool that can take the plugin holds it as asked; the problems say which did not.
      return await changePlugin(input, on);
    } catch (error) {
      console.error(`team ${on ? "install" : "uninstall"} failed (${error instanceof Error ? error.name : "unknown"})`);
      return { ok: false, problems: [{ code: "failed" as const }] };
    }
  };
  server.handle(teamInstallRpc, handleChange(true));
  server.handle(teamUninstallRpc, handleChange(false));
  // Local only: the list names plugins and skills, never a folder, and nothing here goes to Agent-Memory.
  const describePlugins = createPluginDescriber();
  server.handle(pluginsInstalledRpc, async (_input, context) => {
    await ready();
    const workspaces = (await workspaceDirs(context.paseo)) ?? [];
    return { plugins: await describePlugins(paths, await listClaudePlugins({ paths, workspaces })) };
  });
  const codexPlugins = async (marketplace?: string, report?: (problems: CodexProblems) => void) => {
    const run = await managedHome.codexRunner();
    // Without the command there is nothing to report: a member who does not use Codex has no broken source.
    return run ? detectCodexPlugins(run, paths.home, marketplace, codexDir(paths), report) : [];
  };
  // Asked only when the upload form opens: it runs the Codex command.
  server.handle(pluginsDetectedRpc, async (_input, context) => {
    await ready();
    return detectPlugins({
      paths,
      claudePlugins: async () => listClaudePlugins({ paths, workspaces: (await workspaceDirs(context.paseo)) ?? [] }),
      codexPlugins: (report) => codexPlugins(undefined, report),
      readManaged: () => store.readManaged(),
    });
  });
  server.handle(codexSourceRepairRpc, async (input) => {
    await ready();
    return managedHome.repairCodexSource(input.action, input.name);
  });
  // The folder is read on this machine only. The workspaces are read per call, like the inventory scan.
  const uploads = createUploadStates();
  const publisher = (context: PluginHandlerContext) =>
    createSkillPublish({
      uploads,
      store,
      readSettings,
      api,
      paths,
      // A name another team already holds here is refused: the upload stays, and the card says why.
      markInstalled: async (item) => {
        await teamCatalog.optIn(item);
      },
      trackUpload: teamCatalog.trackUpload,
      codexPlugins,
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
  server.handle(teamRequestRpc, async (input) => {
    await ready();
    return teamRequests.act(input);
  });
  server.handle(teamChangesRpc, async (input) => {
    await ready();
    return teamChanges.changes(input);
  });
  server.handle(teamHistoryRpc, async (input) => {
    await ready();
    return teamChanges.history(input);
  });
  server.handle(teamSendRpc, async (input) => {
    await ready();
    return teamChanges.send(input);
  });
  server.handle(teamDiscardRpc, async (input) => {
    await ready();
    return teamChanges.discard(input);
  });
  server.handle(teamMergePrepareRpc, async (input) => {
    await ready();
    return teamChanges.mergePrepare(input);
  });
  server.handle(teamMergePreviewRpc, async (input) => {
    await ready();
    return teamChanges.mergePreview(input);
  });
  server.handle(teamMergeAcceptRpc, async (input) => {
    await ready();
    return teamChanges.mergeAccept(input);
  });
  server.handle(skillPublishPreviewRpc, async (input, context) => {
    await ready();
    return publisher(context).preview(input);
  });
  server.handle(skillPublishRpc, async (input, context) => {
    await ready();
    return publisher(context).publish(input);
  });
  server.handle(publishUploadStartRpc, async (input, context) => {
    await ready();
    return publisher(context).upload.start(input);
  });
  server.handle(publishUploadProbeRpc, async (input, context) => {
    await ready();
    return publisher(context).upload.probe(input);
  });
  server.handle(publishUploadPartRpc, async (input, context) => {
    await ready();
    return publisher(context).upload.part(input);
  });
  server.handle(publishUploadFinishRpc, async (input, context) => {
    await ready();
    return publisher(context).upload.finish(input);
  });
  server.handle(publishUploadCancelRpc, async (input, context) => {
    await ready();
    return publisher(context).upload.cancel(input);
  });

  server.handle(teamSkillsRpc, async () => {
    await ready();
    return skillCopies.teamSkills();
  });
  server.handle(skillCopyRpc, async ({ inventoryId }) => {
    await ready();
    return skillCopies.copy(inventoryId);
  });
  server.handle(skillCopiesRpc, async ({ refresh }) => {
    await ready();
    return skillCopies.copies(refresh);
  });
  server.handle(skillCopyResolveRpc, async ({ copyId, choice }) => {
    await ready();
    return skillCopies.resolve(copyId, choice);
  });
  server.handle(skillCopiesSeenRpc, async () => {
    await ready();
    return skillCopies.markSeen();
  });

  const skillSynced = createSkillSynced({ store, readSettings, api, paths, dataDir: dir, enqueue, sync: skillSync, findGit: () => findCliBinary("git", process.env, paths) });
  server.handle(skillsSyncedPeopleRpc, async () => {
    await ready();
    return skillSynced.people();
  });
  server.handle(skillsSyncedListRpc, async (input, context) => {
    await ready();
    return skillSynced.list(input, (await workspaceDirs(context.paseo)) ?? []);
  });
  server.handle(skillsSyncedStopRpc, async (input) => {
    await ready();
    return skillSynced.stop(input);
  });
  server.handle(skillsSyncedAllowRpc, async (input) => {
    await ready();
    return skillSynced.allow(input);
  });
  server.handle(skillsSyncedCompareRpc, async (input) => {
    await ready();
    return skillSynced.compare(input);
  });
  server.handle(skillsSyncedMergePrepareRpc, async (input, context) => {
    await ready();
    return skillSynced.mergePrepare(input, (await workspaceDirs(context.paseo)) ?? []);
  });
  server.handle(skillsSyncedMergePreviewRpc, async (input) => {
    await ready();
    return skillSynced.mergePreview(input);
  });
  server.handle(skillsSyncedMergeAcceptRpc, async (input) => {
    await ready();
    return skillSynced.mergeAccept(input);
  });
  server.handle(skillsImprovementApplyRpc, async (input, context) => {
    await ready();
    return skillSynced.applyImprovement(input, (await workspaceDirs(context.paseo)) ?? []);
  });
  server.handle(skillsImprovementRejectRpc, async (input) => {
    await ready();
    return skillSynced.rejectImprovement(input);
  });
  server.handle(skillsSyncedPullRpc, async (input, context) => {
    await ready();
    return skillSynced.pull(input, (await workspaceDirs(context.paseo)) ?? []);
  });
  server.handle(skillsSyncedRestoreRpc, async (input, context) => {
    await ready();
    return skillSynced.restore(input, (await workspaceDirs(context.paseo)) ?? []);
  });

  // Catch-up on start and on a schedule: a failed batch is sent again, and a cursor behind the queue moves on.
  void capture.start().then(() => capture.tick()).catch(() => console.error("capture start failed"));
  const captureTimer = setInterval(() => void capture.tick().catch(() => undefined), 5_000);
  captureTimer.unref?.();

  return async () => {
    clearInterval(captureTimer);
    updateCheck.stop();
    capture.stop();
    skillCopies.stop();
    void taskSessions.stop();
    machine.stop();
    await unsubscribeGit();
    // Awaited, so the recorder's recovery is cancelled and drained before the plugin is gone.
    await deviceAgent.stop().catch(() => console.error("device agent stop failed"));
  };
}
