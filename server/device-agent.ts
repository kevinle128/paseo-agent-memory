import { rm } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { credentialMatchesOrigin } from "../shared/view";
import { OBSERVED_TRIES, createAccountSync, type AccountSync, type Sock } from "./account-sync";
import { createEnvStripHook, removeProfileBlocks, writeProfileBlocks } from "./account-env";
import { createLoginStores, type Keychain, type Tool } from "./login-store";
import type { Paths } from "./harness-paths";
import { securityKeychain } from "./keychain-cli";
import { readIdentity } from "./login-identity";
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

  const stores = createLoginStores({
    home: paths.home,
    platform,
    keychain: deps.keychain ?? securityKeychain(),
    backupDir,
    user: userInfo().username,
    env,
  });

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

  let endpoint: Awaited<ReturnType<typeof createSubEndpoint>> | undefined;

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
      });
    }
    await writeProfileBlocks({ home: paths.home, platform, now: deps.now(), shell: paths.shell });
    await installSubCommands({ home: paths.home, dir: deps.dir, now: deps.now() });
  }

  const agent = {
    sync,
    /** Starts the channel. It stays quiet while logged out and connects once a key exists. */
    async start() {
      sync.start();
    },
    /** A new login: the channel starts again (a log out or a revoke stopped it). */
    async onConnected() {
      sync.start();
    },
    /** Logs out and revokes alike: the logins this machine holds copies of go, and so do the files made for them. */
    async wipeLocal() {
      await sync.wipe();
      await removeProfileBlocks({ home: paths.home, platform });
      await removeSubCommands({ home: paths.home });
    },
    async stop() {
      sync.stop();
      await installing.catch(() => undefined);
      await endpoint?.close();
    },
    stripHook: createEnvStripHook({ daemonEnv: () => env }),
    sessionOpenHook: createSessionOpenHook({ sync, budgetMs: SESSION_SYNC_BUDGET_MS, log }),
  };
  return agent;
}

export type DeviceAgent = ReturnType<typeof createDeviceAgent>;
