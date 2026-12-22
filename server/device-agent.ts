import { access, mkdir, rm, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { delimiter, join } from "node:path";
import { credentialMatchesOrigin } from "../shared/view";
import { createAccountSync, type AccountSync, type Sock } from "./account-sync";
import { createCodexRefreshHook, createEnvStripHook, removeProfileBlocks, writeProfileBlocks } from "./account-env";
import { claudeConfig } from "./claude-config";
import { createLoginStores, type Keychain, type LoginBlob, type LoginStore, type Tool } from "./login-store";
import { codexDir, detectHarnesses, searchDirs, type Paths } from "./harness-paths";
import { securityKeychain } from "./keychain-cli";
import { readIdentity } from "./login-identity";
import { createRecorderBridge } from "./recorder-bridge";
import { notifyRecorderApplied, type RecorderService } from "./recorder-service";
import { createSessionHooks } from "./session-open";
import { installSubCommands, removeSubCommands } from "./sub-commands";
import { writeAtomic } from "./harness-files";
import { createSessionTracker } from "./session-tracker";
import { createSubEndpoint, removeCodexEndpoint } from "./sub-endpoint";
import type { Store } from "./store";
import { createRefresher } from "./token-refresh";
import { channelUrl, openWebSocket } from "./ws-adapter";

export const SESSION_SYNC_BUDGET_MS = 20_000;
const TOOLS_CACHE_MS = 60_000;

export interface DeviceAgentDeps {
  store: Store;
  /** The plugin's private data directory. */
  dir: string;
  paths: Paths;
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  readSettingsOrigin(): Promise<string | null>;
  now(): number;
  log(message: string): void;
  /** Tests give a fake keychain. */
  keychain?: Keychain;
  /** Tests shorten how often the tools' stores are looked at. */
  watchMs?: number;
  /** Tests give a fake socket. */
  openSocket?: (url: string, headers: Record<string, string>) => Sock;
  /** The recorder's data directory. Its queue tells which CLI processes are running. Without it no session is reported. */
  sessionQueueDir?: string;
  /** Tests give the process check of the session tracker. */
  isProcessAlive?(pid: number): boolean;
  /** The local recorder service. Without it the machine keeps its direct connections (and a test installs no OS service). */
  recorder?: Pick<RecorderService, "start" | "stop" | "wipe" | "profile" | "subscribe">;
  /** The recorder's port. Tests use an ephemeral one; the default is the machine's fixed port. */
  recorderPort?: number;
  /** Drops what the capture upload buffered for the owner; runs after the recorder's queue is gone. */
  captureWipe?(): Promise<void>;
  /** A native tool's end-of-turn hook, through the local endpoint. */
  captureTurnEnd?(body: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** The recall for a native tool's hook, served on the local endpoint. */
  recall?: Parameters<typeof createSubEndpoint>[0]["recall"];
  credentialApplied?(tool: Tool): void;
  /** Core nudged a skill copy, or the channel opened. */
  onSkillCopies?(cause: "nudge" | "open"): void;
}

/**
 * Everything the machine does for accounts, in one place: the channel to Core, each tool's login store, the
 * refresh, the local `/sub` endpoint, and the two steps for the agent open hook.
 *
 * `AGENT_MEMORY_CORE_URL` replaces the Core address (the credential's address is used by default).
 * `PAM_TOKEN_ENDPOINTS` (JSON, tool to URL) replaces a provider token endpoint; it exists for tests that must
 * not touch a real account.
 */
export function createDeviceAgent(deps: DeviceAgentDeps) {
  const { store, env, paths } = deps;
  const platform = deps.platform ?? process.platform;
  const log = (message: string) => deps.log(message);

  const keychain = deps.keychain ?? securityKeychain();
  // Claude Code reads its keychain item under the `USER` of its own process.
  const user = env.USER || userInfo().username;
  const rawStores = createLoginStores({ home: paths.home, platform, keychain, user, env, log });
  const stores = rawStores;

  let endpoints: Partial<Record<Tool, string>> | undefined;
  try {
    endpoints = env.PAM_TOKEN_ENDPOINTS ? (JSON.parse(env.PAM_TOKEN_ENDPOINTS) as Partial<Record<Tool, string>>) : undefined;
  } catch {
    log("PAM_TOKEN_ENDPOINTS is not valid JSON; ignored");
  }
  const refresh = createRefresher({ now: deps.now, env, endpoints });

  // A log out removes the agy token file, so the token once seen there is kept as a note: the next sign-in still
  // reports agy and Core can assign it an account.
  const agyFileStoreNote = join(deps.dir, "agy-file-store");
  async function agyFileStoreSeen(): Promise<boolean> {
    if ((await stores.agy.read().catch(() => null)) !== null) {
      if (!(await access(agyFileStoreNote).then(() => true, () => false))) {
        await mkdir(deps.dir, { recursive: true }).then(() => writeFile(agyFileStoreNote, "")).catch(() => log("agy file store note write failed"));
      }
      return true;
    }
    return access(agyFileStoreNote).then(() => true, () => false);
  }
  // The Client Types installed here, as Core knows them. The check reads the disk, so a result is kept for a minute.
  let toolsCache: { at: number; tools: Tool[] } | undefined;
  async function installedTools(): Promise<Tool[]> {
    if (toolsCache && deps.now() - toolsCache.at < TOOLS_CACHE_MS) return toolsCache.tools;
    const found = await detectHarnesses(paths, env, { platform });
    // The other tools Paseo knows (omp) have no pool login. Antigravity keeps its login in the macOS keychain, or in its
    // token file on Linux; with no token in that file, agy may read an OS keyring and an account could never be applied.
    const tools: Tool[] = [];
    for (const id of found) {
      if (id === "claude" || id === "codex") tools.push(id);
      else if (id === "agy" && (platform === "darwin" || (platform === "linux" && (await agyFileStoreSeen())))) tools.push(id);
    }
    toolsCache = { at: deps.now(), tools };
    return tools;
  }
  const tracker = createSessionTracker({
    queueDir: deps.sessionQueueDir ?? "",
    now: deps.now,
    isAlive: deps.isProcessAlive,
    onChange: (counts) => void sync.reportSessions(counts),
    log,
  });

  const sync: AccountSync = createAccountSync({
    state: { read: () => store.readAgentState(), write: (state) => store.writeAgentState(state), clear: () => store.deleteAgentState() },
    stores,
    async connect() {
      const credential = await store.readCredential();
      if (!credential) return null;
      const expires = Date.parse(credential.expiresAt);
      if (!Number.isFinite(expires) || expires <= deps.now()) return null;
      if (!credentialMatchesOrigin(await deps.readSettingsOrigin(), credential.origin)) return null;
      return {
        url: channelUrl(env.AGENT_MEMORY_CORE_URL || credential.origin),
        headers: { "x-tdai-user-key": credential.key, "x-tdai-service-id": credential.instanceId, "x-tdai-install-id": credential.installId },
      };
    },
    openSocket: deps.openSocket ?? openWebSocket,
    tools: installedTools,
    sessions: () => tracker.counts(),
    watchMs: deps.watchMs,
    identify: (tool, blob) => readIdentity(tool, blob, { home: paths.home, env }),
    refresh,
    os: platform,
    now: deps.now,
    log,
    onSkillCopies: deps.onSkillCopies,
    onRevoked: () => void agent.wipeLocal().catch(() => log("device agent wipe failed")),
    removeLogins: async () => {
      for (const tool of ["claude", "codex", "agy"] as const) {
        await stores[tool].remove().catch(() => log(`device agent could not remove the ${tool} login`));
      }
    },
    // Only a Core that answers gets the files outside the plugin's directory; with Core's device feature off
    // the machine keeps what it has (the older `/sub` and the profile).
    onSynced: () => void installLocal().catch(() => log("device agent local setup failed")),
    // The first Codex account of this machine: Codex's refresh address is made known to the shells and sessions.
    onApplied: (tool, account) => {
      deps.credentialApplied?.(tool);
      // Not awaited: a quota move waits for the plugin, and the recorder waits for that move before it reads this event.
      void notifyRecorderApplied({ dir: deps.dir, port: deps.recorderPort, tool, account, log });
      if (tool === "codex") void publishCodexUrl().catch(() => log("codex refresh address failed"));
    },
  });

  const subDirs = { home: paths.home, claudeDir: claudeConfig({ home: paths.home, env }).dir, codexDir: codexDir(paths) };

  let endpoint: Awaited<ReturnType<typeof createSubEndpoint>> | undefined;
  const recorderBridge = createRecorderBridge({ sync, stores, log });

  /** The install that is running; `stop` waits for it, so nothing is written after it returns. */
  let installing: Promise<void> = Promise.resolve();

  /** Files outside the plugin's directory: the unset lines of the shell profile and the `/sub` commands. */
  function installLocal(): Promise<void> {
    // An install queued before a log out or a stop must not run after it: it would start the recorder again.
    const queued = generation;
    const run = () => (queued === generation ? installNow() : undefined);
    installing = installing.then(run, run);
    return installing;
  }

  let endpointStarting: Promise<Awaited<ReturnType<typeof createSubEndpoint>>> | undefined;
  /** The local endpoint, made once. A Codex session may need its address before the first sync has finished. */
  function ensureEndpoint() {
    if (endpoint) return Promise.resolve(endpoint);
    const asked = wipes;
    endpointStarting ??= createSubEndpoint({
      dir: deps.dir,
      applied: () => sync.applied(),
      needsLogin: async () => (await store.readAgentState()).needsLogin,
      foreign: async () => (await store.readAgentState()).foreign,
      codexLogin: async () => {
        const blob = await sync.freshLogin("codex");
        const tokens = blob && typeof blob.tokens === "object" && blob.tokens !== null ? (blob.tokens as Record<string, unknown>) : null;
        return tokens && typeof tokens.access_token === "string" && typeof tokens.id_token === "string" ? { access_token: tokens.access_token, id_token: tokens.id_token } : null;
      },
      move: (tool, email) => sync.move(tool, email),
      recorderQuota: (body) => recorderBridge.handle(body),
      captureTurnEnd: deps.captureTurnEnd,
      recall: deps.recall,
    }).then(
      async (made) => {
        // A log out came while it started: it is not kept. (A stop waits for it, as for the rest of the install.)
        if (asked !== wipes) {
          await made.close();
          endpointStarting = undefined;
          throw new Error("endpoint_cancelled");
        }
        endpoint = made;
        return made;
      },
      (error: unknown) => {
        endpointStarting = undefined;
        throw error;
      },
    );
    return endpointStarting;
  }

  const codexUrlFile = join(deps.dir, "codex-refresh-url");
  /** The file the profile block reads: present, with the endpoint's address, only while the machine uses a Codex account from Core. */
  async function writeCodexUrl() {
    if (!endpoint || !(await sync.applied()).codex) return void (await rm(codexUrlFile, { force: true }));
    await writeAtomic(codexUrlFile, endpoint.codexUrl, true);
  }
  function publishCodexUrl() {
    const asked = wipes;
    const write = async () => {
      if (asked !== wipes) return;
      await ensureEndpoint();
      await writeCodexUrl();
    };
    installing = installing.then(write, write);
    return installing;
  }

  async function installNow() {
    await ensureEndpoint();
    await writeCodexUrl();
    await writeProfileBlocks({ home: paths.home, platform, now: deps.now(), shell: paths.shell, recorder: recorderStarted ? deps.recorder?.profile() : undefined, codexRefreshFile: codexUrlFile });
    await installSubCommands({ ...subDirs, dir: deps.dir, now: deps.now() });
    // The recorder needs the endpoint above (its link to this plugin). It starts without holding the install: a service
    // that is slow to come up must not delay the commands. The profile is written again once it knows what it can carry.
    if (deps.recorder && !recorderStarting) {
      recorderStarting = true;
      if (!subscribed) {
        subscribed = true;
        deps.recorder.subscribe(() => void rewriteProfile().catch(() => log("device agent profile update failed")));
      }
      const started = generation;
      void deps.recorder
        .start()
        .then(() => {
          // A log out or a stop in the meantime: the profile is not written back after it was removed.
          if (started !== generation) return;
          recorderStarted = true;
          return rewriteProfile();
        })
        .catch(() => log("recorder start failed"));
    }
  }

  let recorderStarting = false;
  let recorderStarted = false;
  let subscribed = false;
  /** Bumped by a wipe and by a stop: work that began before it must not write files afterwards. */
  let generation = 0;
  /** Bumped by a wipe only. */
  let wipes = 0;
  const rewriteProfile = () => {
    const asked = generation;
    const write = async () => {
      if (asked !== generation || !endpoint) return;
      await writeProfileBlocks({ home: paths.home, platform, now: deps.now(), shell: paths.shell, recorder: deps.recorder?.profile(), codexRefreshFile: codexUrlFile });
    };
    installing = installing.then(write, write);
    return installing;
  };

  const sessionHooks = createSessionHooks({ sync, budgetMs: SESSION_SYNC_BUDGET_MS, log });
  const agent = {
    sync,
    /** Starts the channel. It stays quiet while logged out and connects once a key exists. */
    async start() {
      // The state of an earlier version may hold a refresh token: a rewrite clears it (the store drops it on read).
      const held = await store.readAgentState();
      if (Object.keys(held.accounts).length > 0) await store.writeAgentState(held).catch(() => log("device agent state rewrite failed"));
      if (deps.sessionQueueDir) tracker.start();
      sync.start();
    },
    /** A new login: the channel starts again (a log out or a revoke stopped it). */
    async onConnected() {
      if (deps.sessionQueueDir) tracker.start();
      sync.start();
    },
    /** Logs out and revokes alike: the logins this machine holds copies of go, and so do the files made for them. */
    async wipeLocal() {
      generation++;
      wipes++;
      tracker.stop();
      await sync.wipe();
      recorderStarted = false;
      recorderStarting = false;
      // The install that is running ends first: it may be about to start the recorder, which the wipe then has to find.
      await installing.catch(() => undefined);
      await deps.recorder?.wipe().catch(() => log("recorder wipe failed"));
      await deps.captureWipe?.().catch(() => log("capture wipe failed"));
      // The endpoint file and the recall log go with the login; the next login starts a new endpoint.
      await endpoint?.close();
      endpoint = undefined;
      endpointStarting = undefined;
      await removeCodexEndpoint(deps.dir);
      await rm(codexUrlFile, { force: true });
      await rm(join(deps.dir, "injections.jsonl"), { force: true });
      await removeProfileBlocks({ home: paths.home, platform });
      await removeSubCommands(subDirs);
    },
    async stop() {
      generation++;
      tracker.stop();
      sync.stop();
      // The install that is running ends first: it may be about to start the recorder, and the stop then has to find that start.
      await installing.catch(() => undefined);
      await deps.recorder?.stop();
      await endpoint?.close();
      endpointStarting = undefined;
    },
    /** The shared quota move: report the account, take the next one, apply it. The recorder and the failed-turn hook both use it. */
    moveAfterQuota: recorderBridge.moveAfterQuota,
    /** A Paseo agent was closed or archived: its session no longer counts. */
    agentEnded: (agent: string) => tracker.agentEnded(agent),
    codexRefreshHook: createCodexRefreshHook({
      url: async () => {
        // Only a machine that has a Codex login from Core points Codex's refresh at the endpoint.
        if (!(await sync.applied()).codex) return null;
        return ensureEndpoint().then((made) => made.codexUrl, () => null);
      },
    }),
    stripHook: createEnvStripHook({ daemonEnv: () => env }),
    sessionOpenHook: sessionHooks.open,
    /** Runs before Paseo checks that a new agent's provider is available; see `createSessionHooks`. */
    agentCreateHook: sessionHooks.create,
  };
  return agent;
}

export type DeviceAgent = ReturnType<typeof createDeviceAgent>;
