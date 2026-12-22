import { randomUUID } from "node:crypto";
import { accessEnded, checkLogin, sameLogin, toolOfBlob, withRefreshToken, withoutRefreshToken } from "./login-check";
import { identityMatches, type Identity } from "./login-identity";
import type { LoginBlob, LoginStore, Tool } from "./login-store";

// ---------------------------------------------------------------------------------------------------
// Local state: what this machine holds of the accounts. It holds login secrets (access tokens only: a refresh
// token never stays on this machine), so it lives in a file with mode 600 (see the store) and a logout deletes it.

export interface HeldAccount {
  tool: Tool;
  email: string;
  version: number;
  blob: LoginBlob;
}

export interface AppliedAccount {
  account: string;
  email: string;
  version: number;
  deliveryId?: string;
  /** Codex keeps the account of a running process until it restarts; the recorder reads this. */
  runningSessionsKeepOldAccount?: boolean;
}

/**
 * The result of a refresh that Core has not confirmed yet. It holds the new refresh token, so it lives in memory only:
 * it is sent again after a reconnect and dropped at the `ack`. It is never written to a file.
 */
interface PendingResult {
  account: string;
  baseVersion: number;
  leaseId: string;
  blob: LoginBlob;
}

export interface AgentState {
  accounts: Record<string, HeldAccount>;
  applied: Partial<Record<Tool, AppliedAccount>>;
  /** Per tool, the delivery id of the last `use` this machine applied. */
  appliedDeliveries: Partial<Record<Tool, string>>;
  needsLogin: string[];
  /**
   * A login in the tool's store that is not the account assigned to the tool (or cannot be told). It is only
   * reported (tool, assigned account id and reason); the next login pushed by Core replaces it.
   */
  foreign: Partial<Record<Tool, { account: string; reason: "mismatch" | "unidentified" | "invalid" }>>;
  /**
   * A tool whose store could not be written with the assigned account's login. It is retried on its own, whatever
   * version arrives next, and Core is told the login was applied only after a write worked.
   */
  needsApply: Partial<Record<Tool, { account: string }>>;
}

export const emptyState = (): AgentState => ({ accounts: {}, applied: {}, appliedDeliveries: {}, needsLogin: [], foreign: {}, needsApply: {} });

export interface StateStore {
  read(): Promise<AgentState>;
  write(state: AgentState): Promise<void>;
  clear(): Promise<void>;
}

// ---------------------------------------------------------------------------------------------------

export interface Sock {
  send(data: string | Uint8Array): void;
  /** Bytes the runtime holds and has not written to the network yet. Absent, or null, when it does not report them: unknown, never none. */
  bufferedAmount?(): number | null;
  close(code?: number): void;
  on(event: "open" | "error", cb: () => void): void;
  on(event: "message", cb: (data: string) => void): void;
  on(event: "close", cb: (code: number) => void): void;
}

/** A refresh that failed. `invalid_grant` means the provider refused the refresh token. */
export interface RefreshFailure extends Error {
  reason?: "invalid_grant" | "error";
}

/** How many live CLI processes per Client Type have sent a provider request. */
export type SessionCounts = Partial<Record<Tool, number>>;

export interface AccountSyncDeps {
  state: StateStore;
  stores: Record<Tool, LoginStore>;
  /** The channel address and headers, or null when no device key exists (logged out). */
  connect(): Promise<{ url: string; headers: Record<string, string> } | null>;
  openSocket(url: string, headers: Record<string, string>): Sock;
  /** Who a login in a tool's store belongs to (an e-mail or account id), or null when that cannot be read. */
  identify(tool: Tool, blob: LoginBlob): Promise<Identity | null>;
  /** The provider's token call for this login. Returns the new login. */
  refresh(tool: Tool, blob: LoginBlob, oauthClient?: { client_id: string; client_secret: string }): Promise<LoginBlob>;
  /** The Client Types installed on this machine. Core pushes and assigns only for these; without it nothing is claimed. */
  tools?(): Promise<Tool[]>;
  /** The live CLI processes per Client Type. Core refreshes through a machine that has one. */
  sessions?(): SessionCounts;
  os: string;
  now(): number;
  log(message: string): void;
  /** Core closed the channel because the device was revoked. */
  onRevoked(): void;
  /** How often the tools' own stores are looked at. Defaults to a minute; tests shorten it. */
  watchMs?: number;
  /** A tool now uses an account from Core (a `use` was applied to its store and recorded in the state). */
  onApplied?(tool: Tool, account: string): void;
  /** Core answered after the sync of a new connection. The files that only make sense once Core works are written here. */
  onSynced?(): void;
  /** A skill copy of this device may have changed: Core said so, or the channel has just opened. Not awaited. */
  onSkillCopies?(cause: "nudge" | "open"): void;
  /** Takes the logins Core put in the tools' stores out again; a logout and a revoke call it. */
  removeLogins?(): Promise<void>;
}

/** What a device tells Core about a refused login: the provider answered 401, or 403 with an organisation refusal. */
export type RefusalReason = "unauthorized" | "org-refused";

/** Why Core had no account to give. Anything else Core sends is not shown. */
export const NONE_REASONS = ["refused", "exhausted", "none_usable"] as const;
export type NoneReason = (typeof NONE_REASONS)[number];

/**
 * What the Account screen tells the user about a tool. `no-account`: the device has no other account to use (`offline`: the
 * report to Core waits for the channel). `restart`: the tool moved to another account after a refusal, and a running
 * session keeps the old login until it restarts. Holds tool, account e-mail and reason only, never a login.
 */
export interface AccountNotice {
  tool: Tool;
  kind: "no-account" | "restart";
  reason?: NoneReason | "offline";
  email?: string;
}

/** How long a notice stays when nothing replaces it. */
export const NOTICE_MS = 6 * 3_600_000;

export type AssignOutcome =
  | { kind: "use"; account: string; email: string }
  | { kind: "none"; earliestResetAt: number | null; reason?: NoneReason }
  | { kind: "rejected"; reason: string }
  | { kind: "needs_login" }
  | { kind: "failed" }
  | { kind: "offline" }
  | { kind: "timeout" };

export const HEARTBEAT_MS = 15_000;
export const REFRESHING_MS = 10_000;
export const REQUEST_BUDGET_MS = 20_000;
/** How long a request for a fresh login waits for Core's answer. */
export const FRESH_LOGIN_BUDGET_MS = 30_000;
/** How often the tools' own stores are looked at. */
export const STORE_WATCH_MS = 60_000;
const BACKOFF_START_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
const REVOKED_CLOSE = 4403;
const REPLACED_CLOSE = 4000;

type Frame = Record<string, unknown> & { type: string };

/** Core's one answer to a capture message of the channel. */
export interface CaptureResultFrame {
  type: "capture-result";
  request_id: string;
  status: number;
  code?: string;
  data?: unknown;
}
interface UseMessage {
  tool: Tool;
  account: string;
  email: string;
  version: number;
  delivery_id?: string;
  request_id?: string;
}
interface RefreshMessage {
  account: string;
  version: number;
  lease_id: string;
  /** Used for this one provider call, in memory: never stored, journalled or logged. */
  refresh_token?: string;
  /** Sent for an agy account: used for this one call, never stored or logged. */
  oauth_client?: { client_id: string; client_secret: string };
}

export function createAccountSync(deps: AccountSyncDeps) {
  let sock: Sock | null = null;
  /** Capture messages ride this socket; the transport owns the answers. A capture answer skips the account lock below. */
  let onCaptureResult: ((frame: CaptureResultFrame) => void) | undefined;
  let onCaptureClosed: (() => void) | undefined;
  /** A capture message was written and no capture answer has come since. */
  let captureOut = false;
  let stopped = true;
  let synced = false;
  /** The last attempt to open the channel failed or closed before Core answered. */
  let failed = false;
  /** There is a device key to connect with. */
  let loggedIn = false;
  let backoff = BACKOFF_START_MS;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let watchTimer: ReturnType<typeof setInterval> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let syncRequestId = "";
  /** Bumped by a wipe: a provider call that started before it must not write anything afterwards. */
  let generation = 0;
  // Bumped by every stop: an open() that was waiting on `connect` across a stop and a start is stale.
  let channel = 0;
  let queue: Promise<unknown> = Promise.resolve();
  const syncWaiters = new Set<(ok: boolean) => void>();
  const waiters = new Map<string, (outcome: AssignOutcome) => void>();
  /** Per tool, the one use that waits for its login, with every request that asked for it. A newer use ends the older one. */
  const waitingUse = new Map<Tool, { msg: UseMessage; requestIds: string[] }>();
  const waitingRefresh = new Map<string, RefreshMessage>();
  /** A refresh command that came while a result of the same account still waits for its ack. */
  const deferredRefresh = new Map<string, RefreshMessage>();
  /** Accounts whose refresh is calling the provider now: no other result for them is queued meanwhile. */
  const inFlight = new Set<string>();
  /** The results Core has not confirmed (memory only, by lease). */
  const results = new Map<string, PendingResult>();
  /** Callers that wait for a login to change (see `freshLogin`). */
  const freshWaiters = new Set<() => void>();
  /** One request for a fresh login per account at a time. */
  const askedFresh = new Map<string, Promise<LoginBlob | null>>();
  /** The tools the start pass already asked Core about on this connection: one ask per tool, so an answer of none is not asked again. */
  const askedAtStart = new Set<Tool>();
  /** The installed tools of the last heartbeat, to see when the list changes. */
  let installedKey = "";
  /** What the user is told per tool (memory only: a restart of the plugin asks Core again at the first session). */
  const notices = new Map<Tool, AccountNotice & { at: number }>();
  /** Tools whose refusal was reported and whose move has not come yet: the move that follows asks for a restart. */
  const refusedTools = new Set<Tool>();
  /** A refusal that could not be sent: one per tool, sent after the next sync when the account is still the applied one. */
  const waitingRefusals = new Map<Tool, { account: string; reason: RefusalReason }>();
  /** Tools whose refused pool login still has to leave the store: a failed removal is tried again by the store watch. */
  const removals = new Set<Tool>();
  /**
   * Per tool, the last pool login a store write put in (memory only). A later write that fails leaves this one in the store,
   * in whole or in part (the newer one may be in some places), so a refused account's cleanup removes both.
   */
  const written = new Map<Tool, { account: string; blob: LoginBlob }>();
  /** Writes a pool login of `account` into the tool's store and remembers it once the write worked. */
  const writeStore = async (tool: Tool, account: string, blob: LoginBlob) => {
    await deps.stores[tool].write(blob);
    written.set(tool, { account, blob });
  };
  const setNotice = (notice: AccountNotice) => void notices.set(notice.tool, { ...notice, at: deps.now() });

  // Every state change runs one at a time, so two messages never write over each other.
  const locked = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn);
    queue = run.catch(() => undefined);
    return run;
  };
  /** False when there is no socket or it refused the frame (a socket that is still connecting throws). */
  const send = (message: Frame): boolean => {
    if (!sock) return false;
    try {
      sock.send(JSON.stringify(message));
      return true;
    } catch {
      deps.log("device channel send failed");
      return false;
    }
  };
  const captureEnded = () => {
    captureOut = false;
    onCaptureClosed?.();
  };
  const notifyFresh = () => {
    for (const wake of [...freshWaiters]) wake();
  };

  const settle = (requestId: string | undefined, outcome: AssignOutcome) => {
    if (!requestId) return;
    const resolve = waiters.get(requestId);
    if (resolve) {
      waiters.delete(requestId);
      resolve(outcome);
    }
  };

  function request(message: Frame): Promise<AssignOutcome> {
    if (!sock) return Promise.resolve({ kind: "offline" });
    const requestId = randomUUID().slice(0, 32);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        waiters.delete(requestId);
        resolve({ kind: "timeout" });
      }, REQUEST_BUDGET_MS);
      waiters.set(requestId, (outcome) => {
        clearTimeout(timer);
        resolve(outcome);
      });
      send({ ...message, request_id: requestId });
    });
  }

  /**
   * Asks Core for an account for every installed tool that has none yet. A tool whose provider refuses to start without a
   * login never reaches the session open hook, so this is the only way such a tool gets its first login. It does nothing
   * without the installed-tools list, and it runs only on a synced channel.
   */
  async function assignMissing() {
    if (!synced || !sock || !deps.tools) return;
    const installed = await deps.tools().catch(() => [] as Tool[]);
    const state = await deps.state.read();
    for (const tool of installed) {
      if (!synced || !sock) return;
      if (state.applied[tool] || askedAtStart.has(tool)) continue;
      askedAtStart.add(tool);
      void request({ type: "assign", tool }).then((outcome) => {
        if (outcome.kind !== "use") deps.log(`${tool} got no account at start (${outcome.kind})`);
      });
    }
  }
  const assignMissingSafe = () => void assignMissing().catch(() => deps.log("start assign failed"));

  /** The pending results of an account, in the order they were made. */
  const resultsOf = (account: string) => [...results.values()].filter((r) => r.account === account);

  /** The newest login the plugin has, without a refresh token: a result that waits for its ack is newer than the cached copy. */
  const latestBlob = (state: AgentState, account: string): LoginBlob | undefined => {
    const pending = resultsOf(account).at(-1);
    const held = state.accounts[account];
    const blob = pending?.blob ?? held?.blob;
    return blob && held ? withoutRefreshToken(held.tool, blob) : blob;
  };

  /** At most one result per account waits for Core: an ack names an account and a version, not a result. */
  const hasPending = (account: string) => resultsOf(account).length > 0 || inFlight.has(account);

  // ---- messages from Core ------------------------------------------------------------------------

  async function onLogin(msg: { account: string; version: number; blob: LoginBlob }) {
    const state = await deps.state.read();
    const tool = state.accounts[msg.account]?.tool ?? toolOfBlob(msg.blob);
    if (!tool) return void deps.log("login of an unknown tool ignored");
    // A refresh token is never kept: the login is held, and written to the store, with an empty one.
    const blob = withoutRefreshToken(tool, msg.blob);
    const check = checkLogin(tool, blob);
    if (!check.ok) return void deps.log(`login refused (${check.reason})`);
    const held = state.accounts[msg.account];
    if (held && held.version >= msg.version) return;
    // The store of a tool that uses this account holds the cached login (also when it was applied before a restart): it is
    // remembered before the cache is replaced, so a refusal cleanup after a failed write still removes it. A refresh result
    // that waits for its ack is not taken: when its write worked, `written` already holds it; when it failed, the store
    // still holds the cached login.
    if (held && state.applied[tool]?.account === msg.account && written.get(tool)?.account !== msg.account) {
      written.set(tool, { account: msg.account, blob: withoutRefreshToken(tool, held.blob) });
    }
    state.accounts[msg.account] = { tool, email: held?.email ?? "", version: msg.version, blob };
    state.needsLogin = state.needsLogin.filter((id) => id !== msg.account);
    // Core holds a newer version than the base of a result this machine still keeps: that result is settled (Core took it,
    // or another machine's refresh won), and it must not wait for an ack that may never come.
    const settled = resultsOf(msg.account).filter((r) => r.baseVersion < msg.version);
    for (const result of settled) results.delete(result.leaseId);
    const applied = state.applied[tool];
    let acked = true;
    if (applied?.account === msg.account) {
      try {
        await writeStore(tool, msg.account, blob);
        applied.version = msg.version;
        delete state.needsApply[tool];
      } catch {
        // Not acked: the login is held, but the tool does not have it. The watch writes it again.
        deps.log(`${tool} store write failed; it is tried again`);
        state.needsApply[tool] = { account: msg.account };
        acked = false;
      }
    }
    await deps.state.write(state);
    if (acked) send({ type: "ack", account: msg.account, version: msg.version });
    notifyFresh();
    const pendingUse = waitingUse.get(tool);
    if (pendingUse && pendingUse.msg.account === msg.account && msg.version >= pendingUse.msg.version) {
      waitingUse.delete(tool);
      await applyUse(pendingUse.msg, pendingUse.requestIds);
    }
    for (const lease of leasesOf(waitingRefresh, msg.account)) {
      if (msg.version < lease.version) continue;
      waitingRefresh.delete(lease.lease_id);
      void runRefresh(lease);
    }
    if (settled.length > 0) releaseDeferred(state, msg.account);
  }

  /** The pending refresh commands of an account, oldest first. They are kept per lease, never one per account. */
  const leasesOf = (pending: Map<string, RefreshMessage>, account: string) => [...pending.values()].filter((m) => m.account === account);

  const endLease = (leaseId: string) => send({ type: "refresh-failed", lease_id: leaseId, reason: "error" });

  /**
   * A newer command for an account makes the older ones that still wait (for a login, or behind a result) dead: Core
   * only issues a new lease after the old one timed out. Each of them is ended now, not overwritten and forgotten.
   */
  function supersedePending(account: string, keep: string) {
    for (const pending of [waitingRefresh, deferredRefresh]) {
      for (const lease of leasesOf(pending, account)) {
        if (lease.lease_id === keep) continue;
        pending.delete(lease.lease_id);
        deps.log(`refresh lease ${lease.lease_id} superseded by ${keep}`);
        endLease(lease.lease_id);
      }
    }
  }

  async function onUse(msg: UseMessage) {
    const state = await deps.state.read();
    const held = state.accounts[msg.account];
    const waiting = waitingUse.get(msg.tool);
    // The newest use of a tool decides. An older use of another account that still waits for its login must not apply
    // when the login arrives, so its requests end now; a use of the same account shares the one wait.
    if (waiting && waiting.msg.account !== msg.account) {
      waitingUse.delete(msg.tool);
      for (const id of waiting.requestIds) settle(id, { kind: "failed" });
    }
    const sameAccount = waiting && waiting.msg.account === msg.account ? waiting.requestIds : [];
    if (!held || held.version < msg.version) {
      // `use` carries no login: ask for it, and apply when it arrives.
      const newest = waiting && waiting.msg.account === msg.account && waiting.msg.version > msg.version ? waiting.msg : msg;
      waitingUse.set(msg.tool, { msg: newest, requestIds: [...sameAccount, ...(msg.request_id ? [msg.request_id] : [])] });
      send({ type: "sync", versions: { [msg.account]: held?.version ?? 0 } });
      return;
    }
    waitingUse.delete(msg.tool);
    await applyUse(msg, sameAccount);
  }

  async function applyUse(msg: UseMessage, waitingIds: string[] = []) {
    const state = await deps.state.read();
    const held = state.accounts[msg.account];
    // Every request that asked for this use gets the same answer.
    const settleAll = (outcome: AssignOutcome) => [...(msg.request_id ? [msg.request_id] : []), ...waitingIds].forEach((id) => settle(id, outcome));
    if (!held) return settleAll({ kind: "failed" });
    const applied = state.applied[msg.tool];
    const ack = () => send({ type: "ack", account: msg.account, version: held.version, tool: msg.tool, delivery_id: msg.delivery_id });
    if (applied?.account === msg.account && msg.delivery_id && applied.deliveryId === msg.delivery_id && applied.version >= msg.version) {
      ack();
      return settleAll({ kind: "use", account: msg.account, email: msg.email });
    }
    const before = applied?.account;
    const toWrite = latestBlob(state, msg.account) ?? held.blob;
    const check = checkLogin(msg.tool, toWrite);
    if (!check.ok) {
      deps.log(`use refused (${check.reason})`);
      return settleAll({ kind: "failed" });
    }
    try {
      await writeStore(msg.tool, msg.account, toWrite);
    } catch {
      deps.log(`${msg.tool} store write failed`);
      return settleAll({ kind: "failed" });
    }
    held.email = held.email || msg.email;
    state.applied[msg.tool] = {
      account: msg.account,
      email: msg.email,
      version: held.version,
      ...(msg.delivery_id ? { deliveryId: msg.delivery_id } : {}),
      ...(msg.tool === "codex" ? { runningSessionsKeepOldAccount: true } : {}),
    };
    delete state.needsApply[msg.tool];
    removals.delete(msg.tool);
    if (msg.delivery_id) state.appliedDeliveries[msg.tool] = msg.delivery_id;
    await deps.state.write(state);
    if (notices.get(msg.tool)?.kind === "no-account" || before !== msg.account) notices.delete(msg.tool);
    if (refusedTools.delete(msg.tool) && before && before !== msg.account) setNotice({ tool: msg.tool, kind: "restart", email: msg.email });
    ack();
    notifyFresh();
    deps.onApplied?.(msg.tool, msg.account);
    settleAll({ kind: "use", account: msg.account, email: msg.email });
  }

  async function onRefreshNow(msg: RefreshMessage) {
    supersedePending(msg.account, msg.lease_id);
    const state = await deps.state.read();
    const held = state.accounts[msg.account];
    if (!held || held.version < msg.version) {
      waitingRefresh.set(msg.lease_id, msg);
      send({ type: "sync", versions: { [msg.account]: held?.version ?? 0 } });
      return;
    }
    void runRefresh(msg);
  }

  /** What the store holds against the login the plugin gave it. It reports; nothing is uploaded, and no other login is written over. */
  async function markForeign(state: AgentState, tool: Tool) {
    const applied = state.applied[tool];
    const held = applied ? state.accounts[applied.account] : undefined;
    if (!applied || !held) return;
    const store = deps.stores[tool];
    let live: LoginBlob | null;
    let file: LoginBlob | null | undefined;
    try {
      live = await store.read();
      file = await store.mirror?.read();
    } catch {
      return;
    }
    type Reason = "mismatch" | "unidentified" | "invalid";
    const judge = async (found: LoginBlob): Promise<Reason | null> => {
      if (sameLogin(tool, found, held.blob)) return null;
      if (!checkLogin(tool, found).ok) return "invalid";
      const who = identityMatches(tool, await deps.identify(tool, found).catch(() => null), { email: applied.email, blob: held.blob });
      return who === "match" ? null : who === "mismatch" ? "mismatch" : "unidentified";
    };
    // The keychain item and the login file next to it are two stores of one tool: either one can hold another login.
    const reason = (live ? await judge(live) : null) ?? (file ? await judge(file) : null);
    if (reason) {
      if (state.foreign[tool]?.reason !== reason || state.foreign[tool]?.account !== applied.account) {
        deps.log(`foreign login in the ${tool} store (account ${applied.account}, ${reason}); the next push replaces it`);
      }
      state.foreign[tool] = { account: applied.account, reason };
      return;
    }
    if (live || file) delete state.foreign[tool];
    // A file that lost the login while the keychain item still holds it gets it again (a tool or a cleanup removed it;
    // a first run after an upgrade has none). With no login in the keychain either, the person logged the tool out
    // and it stays so. A foreign login in the keychain is not covered up: nothing is written over until the next push.
    if (file === null && live && store.mirror) {
      const blob = latestBlob(state, applied.account);
      if (blob) await store.mirror.write(blob).catch(() => deps.log(`${tool} login file write failed; it is tried again`));
    }
  }

  /** Puts the assigned account's login back into the tool's store. */
  async function restoreAssigned(state: AgentState, tool: Tool) {
    const applied = state.applied[tool]!;
    const blob = latestBlob(state, applied.account);
    if (!blob) return;
    try {
      await writeStore(tool, applied.account, blob);
      delete state.needsApply[tool];
    } catch {
      deps.log(`${tool} store write failed; it is tried again`);
      state.needsApply[tool] = { account: applied.account };
    }
  }

  /** Writes again the logins that a store refused, and tells Core the version once it is in. */
  async function retryApply(state: AgentState) {
    for (const tool of Object.keys(state.needsApply) as Tool[]) {
      if (removals.has(tool)) continue;
      const pending = state.needsApply[tool]!;
      const applied = state.applied[tool];
      if (applied?.account !== pending.account) {
        delete state.needsApply[tool];
        continue;
      }
      await restoreAssigned(state, tool);
      if (state.needsApply[tool]) continue;
      const held = state.accounts[pending.account]!;
      applied.version = held.version;
      send({ type: "ack", account: pending.account, version: held.version });
    }
  }

  async function watchStores() {
    const state = await deps.state.read();
    const before = JSON.stringify([state.foreign, state.needsApply, state.applied]);
    for (const tool of [...removals]) await dropRefused(state, tool);
    // A tool whose refused login still has to leave the store gets nothing written back: that would put the refused
    // credential again in a place that was already cleaned.
    await retryApply(state);
    for (const tool of Object.keys(state.applied) as Tool[]) {
      // A store that still has to be written holds the old login: it says nothing about what the tool did.
      if (state.needsApply[tool] || removals.has(tool)) continue;
      await markForeign(state, tool);
    }
    if (JSON.stringify([state.foreign, state.needsApply, state.applied]) !== before) await deps.state.write(state);
  }

  async function runRefresh(msg: RefreshMessage) {
    const started = generation;
    // Every refresh command ends once: with a refresh-done or a refresh-failed. The one case that ends later is a
    // command deferred behind a result that waits for its ack; `releaseDeferred` runs it or fails it.
    const held = await locked(async () => {
      // A wipe or a stop that ran first leaves nothing to refresh: the provider is not asked after a log out.
      if (stopped || started !== generation) return null;
      const state = await deps.state.read();
      const found = state.accounts[msg.account];
      if (!found) {
        endLease(msg.lease_id);
        return null;
      }
      if (hasPending(msg.account)) {
        // A result of this account still waits for its ack: a second one would make the ack ambiguous.
        deferredRefresh.set(msg.lease_id, msg);
        return null;
      }
      if (!msg.refresh_token) {
        deps.log("refresh command without a refresh token");
        endLease(msg.lease_id);
        return null;
      }
      inFlight.add(msg.account);
      return found;
    });
    if (!held) return;
    const pings = setInterval(() => send({ type: "refreshing", lease_id: msg.lease_id }), REFRESHING_MS);
    let fresh: LoginBlob;
    try {
      // The refresh token exists here, in this copy, for this one call.
      fresh = await deps.refresh(held.tool, withRefreshToken(held.tool, held.blob, msg.refresh_token!), msg.oauth_client);
      const check = checkLogin(held.tool, fresh);
      if (!check.ok) throw Object.assign(new Error(check.reason), { reason: "error" });
    } catch (error) {
      clearInterval(pings);
      const reason = (error as RefreshFailure).reason === "invalid_grant" ? "invalid_grant" : "error";
      await locked(async () => {
        inFlight.delete(msg.account);
        if (started !== generation) return;
        deps.log(`refresh failed (${reason})`);
        send({ type: "refresh-failed", lease_id: msg.lease_id, reason });
        releaseDeferred(await deps.state.read(), msg.account);
      });
      return;
    }
    clearInterval(pings);
    await locked(async () => {
      inFlight.delete(msg.account);
      // A wipe (log out, revoke) came while the provider call ran: the result is dropped, not stored or sent.
      if (started !== generation) return;
      // Kept in memory until Core's ack; sent again after a reconnect.
      results.set(msg.lease_id, { account: msg.account, baseVersion: msg.version, leaseId: msg.lease_id, blob: fresh });
      send({ type: "refresh-done", lease_id: msg.lease_id, base_version: msg.version, blob: fresh });
      // Core pushes a result to the other devices only, so this machine's store is written here, without the refresh token.
      const state = await deps.state.read();
      const applied = state.applied[held.tool];
      if (applied?.account === msg.account) {
        try {
          await writeStore(held.tool, msg.account, withoutRefreshToken(held.tool, fresh));
        } catch {
          deps.log(`${held.tool} store write failed; it is tried again`);
          state.needsApply[held.tool] = { account: msg.account };
          await deps.state.write(state);
        }
      }
      notifyFresh();
    });
  }

  async function onAck(msg: { account?: string; version: number }) {
    if (!msg.account) return;
    const done = resultsOf(msg.account).filter((r) => r.baseVersion < msg.version);
    if (done.length === 0) return;
    const latest = done.at(-1)!;
    for (const result of done) results.delete(result.leaseId);
    const state = await deps.state.read();
    const held = state.accounts[msg.account];
    if (held) {
      const blob = withoutRefreshToken(held.tool, latest.blob);
      state.accounts[msg.account] = { ...held, version: msg.version, blob };
      for (const applied of Object.values(state.applied)) if (applied?.account === msg.account) applied.version = msg.version;
      // The store of a tool that uses this account gets the acked login now.
      if (state.applied[held.tool]?.account === msg.account) {
        try {
          await writeStore(held.tool, msg.account, blob);
          delete state.needsApply[held.tool];
        } catch {
          deps.log(`${held.tool} store write failed; it is tried again`);
          state.needsApply[held.tool] = { account: msg.account };
        }
      }
      await deps.state.write(state);
    }
    notifyFresh();
    releaseDeferred(state, msg.account);
  }

  /** A refresh command that waited for the ack runs when it is still current; after a new version its lease is dead. */
  function releaseDeferred(state: AgentState, account: string) {
    const waiting = leasesOf(deferredRefresh, account);
    if (waiting.length === 0 || hasPending(account)) return;
    // Only the newest can still be answered; any older one is dead. Every one gets an ending.
    waiting.forEach((lease, index) => {
      deferredRefresh.delete(lease.lease_id);
      if (index === waiting.length - 1 && state.accounts[account]?.version === lease.version) void runRefresh(lease);
      else endLease(lease.lease_id);
    });
  }

  async function onRejected(msg: { account: string; reason: string; current_version?: number }) {
    const rejected = resultsOf(msg.account);
    if (rejected.length === 0) return;
    // Core holds another version of the account: the result is dead, and Core's login is adopted.
    for (const result of rejected) results.delete(result.leaseId);
    const state = await deps.state.read();
    send({ type: "sync", versions: { [msg.account]: state.accounts[msg.account]?.version ?? 0 } });
    releaseDeferred(state, msg.account);
  }

  function resendResults() {
    for (const result of results.values()) {
      send({ type: "refresh-done", lease_id: result.leaseId, base_version: result.baseVersion, blob: result.blob });
    }
  }

  /**
   * Core has no account for the tool. An answer to a question settles that question. The user is told only when the tool has
   * (or, after a refusal report, just had) a pool account here. A frame with no request id and the reason `refused` is Core
   * taking the device off an account the provider refused: the pool login in the tool's store goes, and so does the
   * assignment; a login that is not the pool's (a personal one) stays. For any other reason (or none) the login and the
   * assignment stay: an exhausted account is usable again when its quota resets.
   */
  async function onAssignNone(frame: Frame) {
    const tool = frame.tool;
    if (tool !== "claude" && tool !== "codex" && tool !== "agy") return;
    const reason = NONE_REASONS.find((known) => known === frame.reason);
    const requestId = typeof frame.request_id === "string" ? frame.request_id : undefined;
    settle(requestId, { kind: "none", earliestResetAt: (frame.earliest_reset_at as number | null) ?? null, ...(reason ? { reason } : {}) });
    const state = await deps.state.read();
    const applied = state.applied[tool];
    if (applied || refusedTools.has(tool)) setNotice({ tool, kind: "no-account", ...(reason ? { reason } : {}) });
    refusedTools.delete(tool);
    if (requestId || reason !== "refused") return;
    // Core's newest word for the tool is "none": a use that still waits for its login must not put an account back.
    const waiting = waitingUse.get(tool);
    if (waiting) {
      waitingUse.delete(tool);
      for (const id of waiting.requestIds) settle(id, { kind: "none", earliestResetAt: null, reason });
    }
    if (!applied) return;
    removals.add(tool);
    if (await dropRefused(state, tool)) await deps.state.write(state);
  }

  /**
   * Takes the refused pool login of a tool out of its store and ends the assignment. Only a login equal to the recorded pool
   * login is removed, in each place the store keeps one; a personal login stays. When the store cannot be read or written the
   * assignment stays, so the removal is tried again. Returns true when the assignment is gone (the caller writes the state).
   */
  async function dropRefused(state: AgentState, tool: Tool): Promise<boolean> {
    const applied = state.applied[tool];
    if (!applied) {
      removals.delete(tool);
      return false;
    }
    const pool = latestBlob(state, applied.account);
    // A newer login that could not be written leaves the one written before it in the store: that one goes too.
    const last = written.get(tool);
    const earlier = last?.account === applied.account ? last.blob : undefined;
    if (pool || earlier) {
      try {
        await deps.stores[tool].remove((found) => (!!pool && sameLogin(tool, found, pool)) || (!!earlier && sameLogin(tool, found, earlier)));
      } catch {
        deps.log(`${tool} pool login of ${applied.account} could not be removed; it is tried again`);
        return false;
      }
    }
    removals.delete(tool);
    written.delete(tool);
    delete state.applied[tool];
    delete state.needsApply[tool];
    delete state.foreign[tool];
    delete state.appliedDeliveries[tool];
    deps.log(`${tool} account ${applied.account} taken off the device (refused)`);
    return true;
  }

  /** The refusals that waited for the channel go out now, when their account is still the one the tool uses. */
  async function sendWaitingRefusals() {
    if (waitingRefusals.size === 0) return;
    const state = await deps.state.read();
    for (const [tool, waiting] of [...waitingRefusals]) {
      // The report is still true only while the store holds the pool login recorded for that account.
      const pool = state.applied[tool]?.account === waiting.account ? latestBlob(state, waiting.account) : undefined;
      // Every place the tool keeps a login must hold the pool login or nothing: a personal login anywhere (the file next to the
      // keychain item) means Core's replacement would overwrite it. A place that cannot be read keeps the report and the notice.
      let logins: LoginBlob[] = [];
      if (pool) {
        try {
          const store = deps.stores[tool];
          logins = store.readAll ? await store.readAll() : [await store.read()].filter((login): login is LoginBlob => login !== null);
        } catch {
          deps.log(`${tool} stores could not be read; the refusal report waits`);
          continue;
        }
      }
      if (!pool || logins.length === 0 || !logins.every((login) => sameLogin(tool, login, pool))) {
        waitingRefusals.delete(tool);
        refusedTools.delete(tool);
        if (notices.get(tool)?.reason === "offline") notices.delete(tool);
        continue;
      }
      // A frame the socket refuses stays queued for the next sync.
      if (!send({ type: "token-rejected", account: waiting.account, tool, reason: waiting.reason })) continue;
      waitingRefusals.delete(tool);
      if (notices.get(tool)?.reason === "offline") notices.delete(tool);
    }
  }

  async function handle(frame: Frame) {
    switch (frame.type) {
      case "login":
        return onLogin(frame as unknown as { account: string; version: number; blob: LoginBlob });
      case "use":
        return onUse(frame as unknown as UseMessage);
      case "refresh-now":
        return onRefreshNow(frame as unknown as RefreshMessage);
      case "ack":
        return onAck(frame as unknown as { account?: string; version: number });
      case "rejected":
        return onRejected(frame as unknown as { account: string; reason: string; current_version?: number });
      case "error":
        return void deps.log(`device channel error (${String(frame.reason)})`);
      case "account-state": {
        const account = String(frame.account);
        const state = await deps.state.read();
        if (!state.needsLogin.includes(account)) state.needsLogin.push(account);
        await deps.state.write(state);
        const waitingIds: string[] = [];
        for (const [tool, waiting] of waitingUse) {
          if (waiting.msg.account !== account) continue;
          waitingUse.delete(tool);
          waitingIds.push(...waiting.requestIds);
        }
        // The login cannot be had: the commands that waited for it are failed, not left hanging.
        for (const lease of leasesOf(waitingRefresh, account)) {
          waitingRefresh.delete(lease.lease_id);
          endLease(lease.lease_id);
        }
        for (const id of waitingIds) settle(id, { kind: "needs_login" });
        return;
      }
      case "assign-none":
        return onAssignNone(frame);
      case "move-rejected":
        return settle(frame.request_id as string | undefined, { kind: "rejected", reason: String(frame.reason) });
      case "current-result":
        if (frame.request_id === syncRequestId && !synced) {
          synced = true;
          deps.onSynced?.();
          failed = false;
          await sendWaitingRefusals();
          assignMissingSafe();
          for (const resolve of syncWaiters) resolve(true);
          syncWaiters.clear();
        }
        return;
      case "reassign": {
        const state = await deps.state.read();
        const tool = frame.tool as Tool;
        if (state.applied[tool]?.account === frame.account) void request({ type: "assign", tool });
        return;
      }
    }
  }

  // ---- channel ------------------------------------------------------------------------------------

  async function heartbeat() {
    const state = await deps.state.read();
    const accounts: Partial<Record<Tool, string>> = {};
    for (const [tool, applied] of Object.entries(state.applied) as [Tool, AppliedAccount][]) accounts[tool] = applied.account;
    const tools = deps.tools ? await deps.tools().catch(() => [] as Tool[]) : undefined;
    const key = tools ? [...tools].sort().join(",") : "";
    const listChanged = key !== installedKey;
    installedKey = key;
    send({
      type: "heartbeat",
      os: deps.os,
      accounts,
      device_now: deps.now(),
      applied_deliveries: state.appliedDeliveries,
      ...(tools ? { tools } : {}),
      ...(deps.sessions ? { sessions: deps.sessions() } : {}),
    });
    if (listChanged) assignMissingSafe();
  }

  async function onOpen() {
    backoff = BACKOFF_START_MS;
    await locked(async () => {
      await heartbeat();
      const state = await deps.state.read();
      send({ type: "sync", versions: Object.fromEntries(Object.entries(state.accounts).map(([id, a]) => [id, a.version])) });
      syncRequestId = randomUUID().slice(0, 32);
      send({ type: "current", request_id: syncRequestId });
      resendResults();
    });
    heartbeatTimer = setInterval(() => void locked(heartbeat).catch(() => undefined), HEARTBEAT_MS);
    watchTimer = setInterval(() => void locked(watchStores).catch(() => deps.log("store watch failed")), deps.watchMs ?? STORE_WATCH_MS);
    deps.onSkillCopies?.("open");
  }

  /** A moved socket answers nothing: the commands that wait for Core end now as offline, not after their budget. */
  function settleWaiters() {
    for (const resolve of [...waiters.values()]) resolve({ kind: "offline" });
    waiters.clear();
    for (const { requestIds } of waitingUse.values()) for (const id of requestIds) settle(id, { kind: "offline" });
  }

  function onClose(code: number) {
    sock = null;
    captureEnded();
    askedAtStart.clear();
    failed = !synced;
    synced = false;
    clearInterval(heartbeatTimer);
    clearInterval(watchTimer);
    settleWaiters();
    waitingUse.clear();
    waitingRefresh.clear();
    if (stopped) return;
    if (code === REVOKED_CLOSE) {
      stopped = true;
      void wipe().finally(() => deps.onRevoked());
      return;
    }
    // A second plugin instance took the channel over: wait long, so the two do not fight for it.
    const delay = code === REPLACED_CLOSE ? BACKOFF_MAX_MS : backoff;
    backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
    retryTimer = setTimeout(() => void open(), delay);
  }

  async function open() {
    if (stopped) return;
    const opened = channel;
    let target: Awaited<ReturnType<AccountSyncDeps["connect"]>>;
    try {
      target = await deps.connect();
    } catch {
      target = null;
    }
    if (stopped || opened !== channel) return;
    loggedIn = target !== null;
    if (!target) {
      // Logged out or the address is not set: look again later, quietly.
      retryTimer = setTimeout(() => void open(), BACKOFF_MAX_MS);
      return;
    }
    const next = deps.openSocket(target.url, target.headers);
    sock = next;
    next.on("open", () => void onOpen().catch(() => deps.log("device channel open failed")));
    next.on("message", (data) => {
      // A frame that arrives after the socket was dropped (a wipe) is ignored.
      if (sock !== next) return;
      let frame: Frame;
      try {
        frame = JSON.parse(data) as Frame;
      } catch {
        return;
      }
      if (typeof frame.type !== "string") return;
      if (frame.type === "capture-result") {
        captureOut = false;
        onCaptureResult?.(frame as unknown as CaptureResultFrame);
        return;
      }
      if (frame.type === "skill-copies") {
        // Outside the account lock: a slow skill upload never holds up a login frame.
        deps.onSkillCopies?.("nudge");
        return;
      }
      void locked(() => handle(frame)).catch(() => deps.log(`device channel message failed (${frame.type})`));
    });
    next.on("close", (code) => {
      if (sock === next) onClose(code);
    });
    next.on("error", () => deps.log("device channel socket error"));
  }

  /** Stops the channel first, so nothing arrives while the state is cleared. A new login starts it again. */
  function halt() {
    stopped = true;
    channel++;
    synced = false;
    askedAtStart.clear();
    installedKey = "";
    clearInterval(heartbeatTimer);
    clearInterval(watchTimer);
    clearTimeout(retryTimer);
    settleWaiters();
    for (const done of [...syncWaiters]) done(false);
    waitingUse.clear();
    waitingRefresh.clear();
    deferredRefresh.clear();
    inFlight.clear();
    results.clear();
    notifyFresh();
    const old = sock;
    sock = null;
    captureEnded();
    old?.close();
  }

  async function wipe() {
    generation++;
    halt();
    notices.clear();
    refusedTools.clear();
    waitingRefusals.clear();
    removals.clear();
    written.clear();
    await locked(async () => {
      await deps.state.clear();
      await deps.removeLogins?.();
    });
  }

  /** The login of the account a tool uses, and that account's id; null when the tool has none. */
  async function heldFor(tool: Tool): Promise<{ account: string; blob: LoginBlob } | null> {
    const state = await deps.state.read();
    const applied = state.applied[tool];
    const blob = applied ? latestBlob(state, applied.account) : undefined;
    return applied && blob ? { account: applied.account, blob } : null;
  }

  /**
   * The login a tool can use now. When the access token has ended, Core is asked to refresh through a machine that has
   * a session (`need-refresh`), and the answer is the login that arrives, or null after the budget. One ask per account
   * runs at a time; every caller of it gets the same answer. `marginMs` counts a login that ends within that time as ended.
   */
  async function freshLogin(tool: Tool, budgetMs = FRESH_LOGIN_BUDGET_MS, marginMs = 0): Promise<LoginBlob | null> {
    const first = await heldFor(tool);
    if (!first) return null;
    if (!accessEnded(tool, first.blob, deps.now() + marginMs)) return first.blob;
    const running = askedFresh.get(first.account);
    if (running) return running;
    if (!sock || !synced) return null;
    const ask = (async () => {
      send({ type: "need-refresh", account: first.account, tool });
      const deadline = Date.now() + budgetMs;
      for (;;) {
        const now = await heldFor(tool);
        if (now && now.account === first.account && !accessEnded(tool, now.blob, deps.now() + marginMs)) return now.blob;
        const left = deadline - Date.now();
        if (left <= 0 || stopped) return null;
        await new Promise<void>((resolve) => {
          const wake = () => {
            clearTimeout(timer);
            freshWaiters.delete(wake);
            resolve();
          };
          const timer = setTimeout(wake, left);
          freshWaiters.add(wake);
        });
      }
    })().finally(() => askedFresh.delete(first.account));
    askedFresh.set(first.account, ask);
    return ask;
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      void open();
    },
    stop: halt,
    /** True when Core answered after the sync, so every pending login push has been applied. */
    whenSynced(budgetMs: number): Promise<boolean> {
      if (synced) return Promise.resolve(true);
      // A channel that is down or never came up does not make a session wait.
      if (failed || !sock) return Promise.resolve(false);
      return new Promise((resolve) => {
        const done = (ok: boolean) => {
          clearTimeout(timer);
          syncWaiters.delete(done);
          resolve(ok);
        };
        const timer = setTimeout(() => done(false), budgetMs);
        syncWaiters.add(done);
      });
    },
    /** Core assigns an account only for a Client Type that is installed here; for another one nothing is asked. */
    async assign(tool: Tool): Promise<AssignOutcome> {
      if (deps.tools && !(await deps.tools().catch(() => [] as Tool[])).includes(tool)) return { kind: "none", earliestResetAt: null };
      return request({ type: "assign", tool });
    },
    /** Tells Core now that the live-process count of a Client Type went from none to some or back; every heartbeat carries the counts too. */
    reportSessions(counts: SessionCounts): boolean {
      if (!sock) return false;
      send({ type: "sessions", counts });
      return true;
    },
    freshLogin,
    /**
     * Writes one capture message on the channel. `busy`: bytes written earlier (an account frame, for one) are not out yet, or the
     * runtime reports no byte count and the last capture message has no answer. An account frame is never held for this: it is
     * written the moment it is made, so it is ahead of the next capture message.
     */
    sendCapture(frame: Uint8Array): "sent" | "offline" | "busy" {
      if (!sock) return "offline";
      const buffered = sock.bufferedAmount?.() ?? null;
      if (buffered !== 0 && (buffered !== null || captureOut)) return "busy";
      try {
        sock.send(frame);
      } catch {
        deps.log("device channel capture send failed");
        return "offline";
      }
      captureOut = true;
      return "sent";
    },
    onCaptureResult(cb: (frame: CaptureResultFrame) => void) {
      onCaptureResult = cb;
    },
    /** The socket closed or the channel stopped: every capture message in flight is lost and is sent again. */
    onCaptureClosed(cb: () => void) {
      onCaptureClosed = cb;
    },
    /** Closes the socket with a normal code; the usual reconnect follows. */
    dropChannel() {
      sock?.close(1000);
    },
    /** The account a tool uses and its recorded login, from one state read. */
    appliedLogin: heldFor,
    /**
     * The provider refused the access token of this account (401). Core checks the token itself and decides; the device
     * never says the token is bad. An older Core answers `invalid_message`, which the channel logs. False when the channel is
     * down or the frame was not sent (a socket still connecting), so the caller does not count it as reported.
     */
    reportRefusal(report: { account: string; tool: Tool; reason: RefusalReason }): boolean {
      if (send({ type: "token-rejected", account: report.account, tool: report.tool, reason: report.reason })) {
        refusedTools.add(report.tool);
        return true;
      }
      // Logged out: there is nothing to move. Otherwise the channel is down: the user is told at once, and Core after the next sync.
      if (stopped || !loggedIn) return false;
      refusedTools.add(report.tool);
      waitingRefusals.set(report.tool, { account: report.account, reason: report.reason });
      setNotice({ tool: report.tool, kind: "no-account", reason: "offline" });
      return true;
    },
    /** What the user is told now, per tool. A notice older than `NOTICE_MS` is gone. */
    notices(): AccountNotice[] {
      const now = deps.now();
      return [...notices.values()].filter((n) => now - n.at < NOTICE_MS).map(({ at: _at, ...notice }) => notice);
    },
    /**
     * What the provider said about an account's quota (from the recorder). `observedAt` is this device's time of that reply;
     * Core ignores a report older than the newest one it has. False when the channel is down and nothing was sent.
     */
    reportQuota(report: { account: string; tool: Tool; state: "exhausted" | "ok"; resetAt?: number; observedAt: number }): boolean {
      if (!sock) return false;
      send({
        type: "quota",
        account: report.account,
        tool: report.tool,
        state: report.state,
        ...(report.state === "exhausted" && report.resetAt ? { reset_at: report.resetAt } : {}),
        observed_at: report.observedAt,
      });
      return true;
    },
    move: (tool: Tool, email: string) => request({ type: "move", tool, email }),
    /** What this machine uses now, per tool. */
    async applied(): Promise<AgentState["applied"]> {
      return (await deps.state.read()).applied;
    },
    wipe,
    /**
     * `off`: stopped or logged out. `connecting`: a socket is up and Core has not answered yet.
     * `unavailable`: the last attempt closed before Core answered (for example Core's device feature is off).
     */
    state(): "off" | "connecting" | "synced" | "unavailable" {
      if (stopped || !loggedIn) return "off";
      if (synced) return "synced";
      return failed || !sock ? "unavailable" : "connecting";
    },
  };
}

export type AccountSync = ReturnType<typeof createAccountSync>;
