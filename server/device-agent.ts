import { rm } from "node:fs/promises";
import { userInfo } from "node:os";
import { delimiter, join } from "node:path";
import { credentialMatchesOrigin } from "../shared/view";
import { OBSERVED_TRIES, createAccountSync, type AccountSync, type Sock } from "./account-sync";
import { createEnvStripHook, removeProfileBlocks, writeProfileBlocks } from "./account-env";
import { createAddAccount } from "./add-account";
import { claudeConfig } from "./claude-config";
import { createLoginStores, type Keychain, type LoginBlob, type LoginStore, type Tool } from "./login-store";
import { codexDir, findCliBinary, searchDirs, type Paths } from "./harness-paths";
import { securityKeychain } from "./keychain-cli";
import { readIdentity } from "./login-identity";
import { createRecorderBridge } from "./recorder-bridge";
import type { RecorderService } from "./recorder-service";
import { createSessionOpenHook } from "./session-open";
import { installSubCommands, removeSubCommands } from "./sub-commands";
import { createSubEndpoint } from "./sub-endpoint";
import type { Store } from "./store";
import { createRefresher } from "./token-refresh";
import { channelUrl, openWebSocket } from "./ws-adapter";

export const SESSION_SYNC_BUDGET_MS = 20_000;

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
  /** The local recorder service. Without it the machine keeps its direct connections (and a test installs no OS service). */
  recorder?: Pick<RecorderService, "start" | "stop" | "wipe" | "profile" | "subscribe">;
  /** Drops what the capture upload buffered for the owner; runs after the recorder's queue is gone. */
  captureWipe?(): Promise<void>;
  /** A native tool's end-of-turn hook, through the local endpoint. */
  captureTurnEnd?(body: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** The recall for a native tool's hook, served on the local endpoint. */
  recall?: Parameters<typeof createSubEndpoint>[0]["recall"];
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
  const backupDir = join(deps.dir, "login-backups");
  const log = (message: string) => deps.log(message);

  const keychain = deps.keychain ?? securityKeychain();
  const user = userInfo().username;
  const rawStores = createLoginStores({ home: paths.home, platform, keychain, backupDir, user, env });
  // While an agy login runs, the keychain item is not the owner's login. The plugin's own writers and its store watch
  // see the login the owner had, and a write waits (it is retried by the watch) until the item is put back.
  let agyHold: { blob: LoginBlob | null } | null = null;
  const gatedAgy: LoginStore = {
    read: async () => (agyHold ? agyHold.blob : rawStores.agy.read()),
    write: async (blob) => {
      if (agyHold) throw new Error("agy_store_busy");
      await rawStores.agy.write(blob);
    },
  };
  const stores = { ...rawStores, agy: gatedAgy };

  let endpoints: Partial<Record<Tool, string>> | undefined;
  try {
    endpoints = env.PAM_TOKEN_ENDPOINTS ? (JSON.parse(env.PAM_TOKEN_ENDPOINTS) as Partial<Record<Tool, string>>) : undefined;
  } catch {
    log("PAM_TOKEN_ENDPOINTS is not valid JSON; ignored");
  }
  const refresh = createRefresher({ now: deps.now, env, endpoints });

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
        headers: { "x-tdai-user-key": credential.key, "x-tdai-service-id": credential.instanceId },
      };
    },
    openSocket: deps.openSocket ?? openWebSocket,
    watchMs: deps.watchMs,
    identify: (tool, blob) => readIdentity(tool, blob, { home: paths.home, env }),
    refresh,
    os: platform,
    now: deps.now,
    log,
    onRevoked: () => void agent.wipeLocal().catch(() => log("device agent wipe failed")),
    wipeBackups: () => rm(backupDir, { recursive: true, force: true }),
    // Only a Core that answers gets the files outside the plugin's directory; with Core's device feature off
    // the machine keeps what it has (the older `/sub` and the profile).
    onSynced: () => void installLocal().catch(() => log("device agent local setup failed")),
  });

  const subDirs = { home: paths.home, claudeDir: claudeConfig({ home: paths.home, env }).dir, codexDir: codexDir(paths) };
  const toolEnv = { ...env, PATH: searchDirs(env, paths).join(delimiter) };
  const addAccount = createAddAccount({
    dir: deps.dir,
    home: paths.home,
    env: toolEnv,
    platform,
    keychain,
    user,
    shell: paths.shell,
    findBinary: (tool) => findCliBinary(tool, env, paths),
    isSynced: () => sync.state() === "synced",
    upload: (input) => sync.addAccount(input),
    identify: (tool, blob, tempEnv) => readIdentity(tool, blob, { home: paths.home, env: { ...env, ...tempEnv } }),
    hold: {
      begin: async () => {
        agyHold = { blob: await rawStores.agy.read().catch(() => null) };
      },
      end: () => {
        agyHold = null;
      },
    },
    log,
    now: deps.now,
  });

  let endpoint: Awaited<ReturnType<typeof createSubEndpoint>> | undefined;
  const recorderBridge = createRecorderBridge({ sync, stores, log });

  /** The install that is running; `stop` waits for it, so nothing is written after it returns. */
  let installing: Promise<void> = Promise.resolve();

  /** Files outside the plugin's directory: the unset lines of the shell profile and the `/sub` commands. */
  function installLocal(): Promise<void> {
    installing = installing.then(installNow, installNow);
    return installing;
  }

  async function installNow() {
    if (!endpoint) {
      endpoint = await createSubEndpoint({
        dir: deps.dir,
        applied: () => sync.applied(),
        needsLogin: async () => (await store.readAgentState()).needsLogin,
        foreign: async () => (await store.readAgentState()).foreign,
        stuckObserved: async () =>
          Object.entries((await store.readAgentState()).observed)
            .filter(([, seen]) => seen.variants.length > 0 && seen.variants.every((v) => (v.tries ?? 0) >= OBSERVED_TRIES))
            .map(([account, seen]) => ({ account, tries: Math.max(...seen.variants.map((v) => v.tries ?? 0)) })),
        move: (tool, email) => sync.move(tool, email),
        recorderQuota: (body) => recorderBridge.handle(body),
        captureTurnEnd: deps.captureTurnEnd,
        recall: deps.recall,
      });
    }
    await writeProfileBlocks({ home: paths.home, platform, now: deps.now(), shell: paths.shell, recorder: recorderStarted ? deps.recorder?.profile() : undefined });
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
  const rewriteProfile = () => {
    const asked = generation;
    const write = async () => {
      if (asked !== generation || !endpoint) return;
      await writeProfileBlocks({ home: paths.home, platform, now: deps.now(), shell: paths.shell, recorder: deps.recorder?.profile() });
    };
    installing = installing.then(write, write);
    return installing;
  };

  const agent = {
    sync,
    /** Starts the channel. It stays quiet while logged out and connects once a key exists. */
    async start() {
      // A login that was cut short by a stop leaves a temporary directory and, for agy, the keychain item to put back.
      await addAccount.recover().catch(() => log("add account recovery failed"));
      sync.start();
    },
    /** A new login: the channel starts again (a log out or a revoke stopped it). */
    async onConnected() {
      sync.start();
    },
    /** Logs out and revokes alike: the logins this machine holds copies of go, and so do the files made for them. */
    async wipeLocal() {
      generation++;
      await addAccount.cancel().catch(() => undefined);
      await sync.wipe();
      recorderStarted = false;
      recorderStarting = false;
      await deps.recorder?.wipe().catch(() => log("recorder wipe failed"));
      await deps.captureWipe?.().catch(() => log("capture wipe failed"));
      // The endpoint file and the recall log go with the login; the next login starts a new endpoint.
      await installing.catch(() => undefined);
      await endpoint?.close();
      endpoint = undefined;
      await rm(join(deps.dir, "injections.jsonl"), { force: true });
      await removeProfileBlocks({ home: paths.home, platform });
      await removeSubCommands(subDirs);
    },
    async stop() {
      generation++;
      await addAccount.cancel().catch(() => undefined);
      sync.stop();
      deps.recorder?.stop();
      await installing.catch(() => undefined);
      await endpoint?.close();
    },
    addAccount,
    stripHook: createEnvStripHook({ daemonEnv: () => env }),
    sessionOpenHook: createSessionOpenHook({ sync, budgetMs: SESSION_SYNC_BUDGET_MS, log }),
  };
  return agent;
}

export type DeviceAgent = ReturnType<typeof createDeviceAgent>;
