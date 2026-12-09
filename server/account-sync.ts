import { randomUUID } from "node:crypto";
import { accessEnded, checkLogin, loginOnly, pairFingerprint, sameLogin, toolOfBlob } from "./login-check";
import { identityMatches, type Identity } from "./login-identity";
import type { LoginBlob, LoginStore, Tool } from "./login-store";

// ---------------------------------------------------------------------------------------------------
// Local state: what this machine holds of the accounts. It holds login secrets, so it lives in a file
// with mode 600 (see the store) and a logout deletes it.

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

/** A result that Core has not confirmed yet. It stays here until the `ack`. */
export interface JournalEntry {
  id: string;
  kind: "refresh" | "upload";
  account: string;
  baseVersion: number;
  leaseId?: string;
  blob: LoginBlob;
  /** Set for the first login of an account Core may not have: Core needs the tool and e-mail on every send of it. */
  newAccount?: { provider: Tool; email: string; retried?: boolean };
}

/** One login found for an account, with how many times it was sent. A login is its (access token, refresh token) pair. */
export interface ObservedVariant {
  blob: LoginBlob;
  tries?: number;
}

export interface AgentState {
  accounts: Record<string, HeldAccount>;
  applied: Partial<Record<Tool, AppliedAccount>>;
  /** Per tool, the delivery id of the last `use` this machine applied. */
  appliedDeliveries: Partial<Record<Tool, string>>;
  journal: JournalEntry[];
  needsLogin: string[];
  /**
   * A login in the tool's store that is not the account assigned to the tool (or cannot be told). It is never
   * uploaded or overwritten; only the tool, the assigned account id and the reason are kept.
   */
  foreign: Partial<Record<Tool, { account: string; reason: "mismatch" | "unidentified" | "invalid" }>>;
  /**
   * A tool whose store could not be written with the assigned account's login. It is retried on its own, whatever
   * version arrives next, and Core is told the login was applied only after a write worked.
   */
  needsApply: Partial<Record<Tool, { account: string }>>;
  /**
   * The logins of an account that were found and have to reach Core, every distinct (access token, refresh token)
   * pair in arrival order. They are saved here, on disk, before a store is written over, and every upload comes from
   * here, newest first. It holds logins, so the file is private like the rest of the state.
   */
  observed: Record<string, { tool: Tool; variants: ObservedVariant[] }>;
  /**
   * Per account, the fingerprints (SHA-256 of the access and refresh token, never the tokens) of the logins that a
   * later one has replaced. A login in this set is dead: it is never seen as a new login, never recorded, never
   * uploaded. Each fingerprint is kept for SUPERSEDED_KEEP_MS from the moment it was replaced, which is longer than any
   * access token lives, and then dropped.
   */
  superseded: Record<string, { fingerprint: string; at: number }[]>;
}

export const emptyState = (): AgentState => ({ accounts: {}, applied: {}, appliedDeliveries: {}, journal: [], needsLogin: [], foreign: {}, needsApply: {}, observed: {}, superseded: {} });

export interface StateStore {
  read(): Promise<AgentState>;
  write(state: AgentState): Promise<void>;
  clear(): Promise<void>;
}

// ---------------------------------------------------------------------------------------------------

export interface Sock {
  send(data: string): void;
  close(code?: number): void;
  on(event: "open" | "error", cb: () => void): void;
  on(event: "message", cb: (data: string) => void): void;
  on(event: "close", cb: (code: number) => void): void;
}

/** A refresh that failed. `invalid_grant` means the provider refused the refresh token. */
export interface RefreshFailure extends Error {
  reason?: "invalid_grant" | "error";
}

export type AddResult = { ok: true; account: string; version: number } | { ok: false; reason: string };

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
  os: string;
  now(): number;
  log(message: string): void;
  /** Core closed the channel because the device was revoked. */
  onRevoked(): void;
  /** How often the tools' own stores are looked at. Defaults to a minute; tests shorten it. */
  watchMs?: number;
  /** Core answered after the sync of a new connection. The files that only make sense once Core works are written here. */
  onSynced?(): void;
  /** Deletes the previous-login backups; a logout and a revoke call it. */
  wipeBackups?(): Promise<void>;
}

export type AssignOutcome =
  | { kind: "use"; account: string; email: string }
  | { kind: "none"; earliestResetAt: number | null }
  | { kind: "rejected"; reason: string }
  | { kind: "needs_login" }
  | { kind: "failed" }
  | { kind: "offline" }
  | { kind: "timeout" };

export const HEARTBEAT_MS = 15_000;
export const REFRESHING_MS = 10_000;
export const REQUEST_BUDGET_MS = 20_000;
/** How often the tools' own stores are looked at for a login the tool refreshed by itself. */
export const STORE_WATCH_MS = 60_000;
/** An observed login that Core keeps refusing for another reason than a stale version is tried this many times. */
export const OBSERVED_TRIES = 5;
/** A replaced login is remembered for 30 days (the longest access token lives 240 hours). */
export const SUPERSEDED_KEEP_MS = 30 * 24 * 3600_000;
const BACKOFF_START_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
const REVOKED_CLOSE = 4403;
const REPLACED_CLOSE = 4000;
const REFRESH_RETRY_REASONS = new Set(["lease_expired", "base_version_mismatch", "not_lease_holder", "unknown_lease"]);

type Frame = Record<string, unknown> & { type: string };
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
  /** Sent for an agy account: used for this one call, never stored, journalled or logged. */
  oauth_client?: { client_id: string; client_secret: string };
}

export function createAccountSync(deps: AccountSyncDeps) {
  let sock: Sock | null = null;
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
  /** Accounts whose pushed login is being applied: no upload of theirs goes out until the cache holds the new version. */
  const holding = new Set<string>();
  const syncWaiters = new Set<(ok: boolean) => void>();
  const waiters = new Map<string, (outcome: AssignOutcome) => void>();
  /** Per tool, the one use that waits for its login, with every request that asked for it. A newer use ends the older one. */
  const waitingUse = new Map<Tool, { msg: UseMessage; requestIds: string[] }>();
  const waitingRefresh = new Map<string, RefreshMessage>();
  /** A refresh command that came while a result of the same account still waits for its ack. */
  const deferredRefresh = new Map<string, RefreshMessage>();
  /** Accounts whose refresh is calling the provider now: no other result for them is queued meanwhile. */
  const inFlight = new Set<string>();
  /** After a version conflict: the version Core said it holds. An observed login waits until this machine has it. */
  const needVersion = new Map<string, number>();
  /** Accounts whose observed login ran out of tries; reported once each (ids and counts only). */
  const reportedStuck = new Set<string>();
  /** A person who added an account waits here for Core's answer on it. */
  const addWaiters = new Map<string, (result: AddResult) => void>();

  // Every state change runs one at a time, so two messages never write over each other.
  const locked = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn);
    queue = run.catch(() => undefined);
    return run;
  };
  /** The upload frame of a journal entry; the first login of an account also names its tool and e-mail. */
  const uploadFrame = (entry: JournalEntry): Frame => ({
    type: "upload",
    account: entry.account,
    base_version: entry.baseVersion,
    blob: entry.blob,
    ...(entry.newAccount ? { provider: entry.newAccount.provider, email: entry.newAccount.email } : {}),
  });
  const send = (message: Frame) => {
    try {
      sock?.send(JSON.stringify(message));
    } catch {
      deps.log("device channel send failed");
    }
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

  // ---- messages from Core ------------------------------------------------------------------------

  async function onLogin(msg: { account: string; version: number; blob: LoginBlob }) {
    const state = await deps.state.read();
    const tool = state.accounts[msg.account]?.tool ?? toolOfBlob(msg.blob);
    if (!tool) return void deps.log("login of an unknown tool ignored");
    const check = checkLogin(tool, msg.blob);
    if (!check.ok) return void deps.log(`login refused (${check.reason})`);
    const held = state.accounts[msg.account];
    const need = needVersion.get(msg.account);
    if (need !== undefined && Math.max(held?.version ?? 0, msg.version) >= need) needVersion.delete(msg.account);
    if (held && held.version >= msg.version) {
      if (need !== undefined && !needVersion.has(msg.account)) {
        await flushObserved(state, msg.account);
        await deps.state.write(state);
      }
      return;
    }
    // Before the cache moves on: what the store holds is judged against the login the plugin gave it. Nothing is sent
    // in the meantime: an upload would carry the version the cache holds now, and Core has moved on to the pushed one.
    if (state.applied[tool]?.account === msg.account) {
      holding.add(msg.account);
      try {
        await protectStore(state, tool);
      } finally {
        holding.delete(msg.account);
      }
    }
    // The login that Core's newer one replaces is dead.
    if (held && !sameLogin(tool, held.blob, msg.blob)) markSuperseded(state, msg.account, tool, held.blob);
    state.accounts[msg.account] = { tool, email: held?.email ?? "", version: msg.version, blob: msg.blob };
    state.needsLogin = state.needsLogin.filter((id) => id !== msg.account);
    const applied = state.applied[tool];
    let acked = true;
    if (applied?.account === msg.account) {
      try {
        await deps.stores[tool].write(msg.blob);
        applied.version = msg.version;
        delete state.needsApply[tool];
      } catch {
        // Not acked: the login is held, but the tool does not have it. The watch writes it again.
        deps.log(`${tool} store write failed; it is tried again`);
        state.needsApply[tool] = { account: msg.account };
        acked = false;
      }
    }
    await flushObserved(state, msg.account);
    await deps.state.write(state);
    if (acked) send({ type: "ack", account: msg.account, version: msg.version });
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
  }

  const settleAdd = (account: string, result: AddResult) => {
    const resolve = addWaiters.get(account);
    if (resolve) {
      addWaiters.delete(account);
      resolve(result);
    }
  };

  /**
   * The first login of an account the person just added with the tool's own login. It is checked like any login
   * that leaves this machine, written to the journal first, and sent as a new account (or, when Core has the account,
   * as a new version of it). Applying it to a tool is not part of this: the tool keeps the account it has.
   */
  function addAccount(input: { tool: Tool; email: string; blob: LoginBlob }): Promise<AddResult> {
    const check = checkLogin(input.tool, input.blob);
    if (!check.ok) return Promise.resolve({ ok: false, reason: check.reason });
    const email = input.email.trim().toLowerCase();
    if (!email) return Promise.resolve({ ok: false, reason: "email_unknown" });
    const account = `${input.tool}:${email}`;
    // The answer is awaited outside the queue: the ack that settles it is handled through the same queue.
    return locked(async (): Promise<AddResult | { answer: Promise<AddResult> }> => {
      if (!synced || !sock) return { ok: false, reason: "not_synced" };
      if (addWaiters.has(account)) return { ok: false, reason: "already_adding" };
      const state = await deps.state.read();
      // Core's ack names only the account and version, so a second pending result of the account would be ambiguous.
      if (hasPending(state, account)) return { ok: false, reason: "already_adding" };
      const login = loginOnly(input.tool, input.blob);
      state.journal.push({
        id: `add-${randomUUID()}`,
        kind: "upload",
        account,
        baseVersion: state.accounts[account]?.version ?? 0,
        blob: login,
        newAccount: { provider: input.tool, email },
      });
      await deps.state.write(state);
      const answer = new Promise<AddResult>((resolve) => {
        const timer = setTimeout(() => {
          addWaiters.delete(account);
          resolve({ ok: false, reason: "timeout" });
        }, REQUEST_BUDGET_MS);
        addWaiters.set(account, (result) => {
          clearTimeout(timer);
          resolve(result);
        });
      });
      send(uploadFrame(state.journal.at(-1)!));
      return { answer };
    }).then((started) => ("answer" in started ? started.answer : started));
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
    // The newest login the plugin has: a result that waits for its ack is newer than the cached copy.
    const toWrite = latestBlob(state, msg.account) ?? held.blob;
    const check = checkLogin(msg.tool, toWrite);
    if (!check.ok) {
      deps.log(`use refused (${check.reason})`);
      return settleAll({ kind: "failed" });
    }
    try {
      await protectedWrite(state, msg.tool, toWrite);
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
    if (msg.delivery_id) state.appliedDeliveries[msg.tool] = msg.delivery_id;
    await deps.state.write(state);
    ack();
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

  type Inspection =
    | { kind: "none" | "same" | "foreign" | "stale" }
    | { kind: "newer"; live: LoginBlob }
    /** The store holds the login of another account this machine has a copy of (an old process refreshed it). */
    | { kind: "known"; account: string; live: LoginBlob; newer: boolean };

  /** The newest login the plugin has for an account: a result waiting for its ack is newer than the cached copy. */
  const latestBlob = (state: AgentState, account: string): LoginBlob | undefined =>
    state.journal.filter((e) => e.account === account).at(-1)?.blob ?? state.accounts[account]?.blob;

  /** At most one result per account waits for Core: an ack names an account and a version, not a result. */
  const hasPending = (state: AgentState, account: string) => state.journal.some((e) => e.account === account) || inFlight.has(account);

  /**
   * Compares the login the tool holds with the one the plugin gave it. Only a login that belongs to the assigned
   * account and ends later counts as new. A login that names another account this machine holds a copy of is
   * `known` (Codex and Antigravity only: their login says who it is). Anything else (an unknown account, an API key,
   * a Claude login whose identity file may lag a move) is marked `foreign` and is never uploaded or written over.
   */
  async function inspect(state: AgentState, tool: Tool): Promise<Inspection> {
    const applied = state.applied[tool];
    const held = applied ? state.accounts[applied.account] : undefined;
    if (!applied || !held) return { kind: "none" };
    let live: LoginBlob | null;
    try {
      live = await deps.stores[tool].read();
    } catch {
      return { kind: "none" };
    }
    if (!live) return { kind: "none" };
    if (sameLogin(tool, live, held.blob)) {
      delete state.foreign[tool];
      return { kind: "same" };
    }
    const mark = (reason: "mismatch" | "unidentified" | "invalid"): Inspection => {
      if (state.foreign[tool]?.reason !== reason || state.foreign[tool]?.account !== applied.account) {
        deps.log(`foreign login in the ${tool} store (account ${applied.account}, ${reason}); it is left as it is`);
      }
      state.foreign[tool] = { account: applied.account, reason };
      return { kind: "foreign" };
    };
    if (!checkLogin(tool, live).ok) return mark("invalid");
    const found = await deps.identify(tool, live).catch(() => null);
    const who = identityMatches(tool, found, { email: applied.email, blob: held.blob });
    if (who === "mismatch" && tool !== "claude") {
      for (const [id, other] of Object.entries(state.accounts)) {
        if (id === applied.account || other.tool !== tool) continue;
        if (identityMatches(tool, found, { email: other.email, blob: other.blob }) !== "match") continue;
        delete state.foreign[tool];
        if (accessEnded(tool, live, deps.now())) noteStale(id, tool, live);
        return { kind: "known", account: id, live: loginOnly(tool, live), newer: !sameLogin(tool, live, other.blob) && !isSuperseded(state, id, tool, live) && !accessEnded(tool, live, deps.now()) };
      }
    }
    if (who !== "match") return mark(who === "mismatch" ? "mismatch" : "unidentified");
    delete state.foreign[tool];
    // A login the assigned account has moved past is dead: it is replaced, not uploaded. So is one whose access token
    // has ended (an old backup put back): Core would refuse it.
    if (isSuperseded(state, applied.account, tool, live)) return { kind: "stale" };
    if (accessEnded(tool, live, deps.now())) {
      noteStale(applied.account, tool, live);
      return { kind: "stale" };
    }
    // A different pair of the assigned account is a login to keep, whatever its expiry.
    return { kind: "newer", live: loginOnly(tool, live) };
  }

  /** Sends a login the plugin did not make to Core, with the version it holds. False when a result already waits. */
  function queueUpload(state: AgentState, account: string, live: LoginBlob): boolean {
    const held = state.accounts[account];
    if (!held || hasPending(state, account)) return false;
    if (accessEnded(held.tool, live, deps.now())) {
      noteStale(account, held.tool, live);
      return false;
    }
    state.journal.push({ id: `store-${deps.now()}`, kind: "upload", account, baseVersion: held.version, blob: live });
    send({ type: "upload", account, base_version: held.version, blob: live });
    return true;
  }

  /**
   * The one rule for a login the plugin has to keep safe: it goes into `observed` on disk first, and every upload of
   * it comes from there. A login is the pair (access token, refresh token): another pair is another login whatever
   * its expiry, so every distinct pair is kept, in arrival order. A variant leaves only when Core acked exactly it
   * (or a newer-arrived one: that also drops the older ones), or Core's own login is that same pair.
   */
  const isSuperseded = (state: AgentState, account: string, tool: Tool, blob: LoginBlob) => {
    const fingerprint = pairFingerprint(tool, blob);
    return (state.superseded[account] ?? []).some((e) => e.fingerprint === fingerprint);
  };

  /** Drops the fingerprints that were replaced more than SUPERSEDED_KEEP_MS ago. Nothing else removes one. */
  function pruneSuperseded(state: AgentState) {
    const cutoff = deps.now() - SUPERSEDED_KEEP_MS;
    for (const [account, list] of Object.entries(state.superseded)) {
      const kept = list.filter((e) => e.at >= cutoff);
      if (kept.length === 0) delete state.superseded[account];
      else if (kept.length !== list.length) state.superseded[account] = kept;
    }
  }

  /** The login is replaced by a later one: remember it as dead, with the time it was replaced. */
  function markSuperseded(state: AgentState, account: string, tool: Tool, blob: LoginBlob) {
    pruneSuperseded(state);
    const fingerprint = pairFingerprint(tool, blob);
    const list = (state.superseded[account] ??= []).filter((e) => e.fingerprint !== fingerprint);
    list.push({ fingerprint, at: deps.now() });
    state.superseded[account] = list;
  }

  /** One log line per ended login (account id only, never a token). */
  const loggedStale = new Set<string>();
  function noteStale(account: string, tool: Tool, blob: LoginBlob) {
    const key = `${account}:${pairFingerprint(tool, blob)}`;
    if (loggedStale.has(key)) return;
    loggedStale.add(key);
    deps.log(`stale ${tool} login for ${account}: its access token has ended; it is not sent and not kept`);
  }

  function record(state: AgentState, account: string, live: LoginBlob): boolean {
    const held = state.accounts[account];
    if (!held) return false;
    const tool = held.tool;
    // An old copy (a restored backup): Core would refuse it, and sending it must never be tried.
    if (accessEnded(tool, live, deps.now())) {
      noteStale(account, tool, live);
      return false;
    }
    // This very pair is on its way to Core already, or Core holds it.
    if (state.journal.some((e) => e.account === account && sameLogin(tool, e.blob, live))) return false;
    if (sameLogin(tool, held.blob, live)) return false;
    // A login that a later one has replaced is dead: it is not learned again as new.
    if (isSuperseded(state, account, tool, live)) return false;
    const entry = (state.observed[account] ??= { tool, variants: [] });
    if (!entry.variants.some((v) => sameLogin(tool, v.blob, live))) entry.variants.push({ blob: live, tries: 0 });
    return true;
  }

  function protect(state: AgentState, account: string, live: LoginBlob) {
    if (record(state, account, live)) sendObserved(state, account);
  }

  /** The newest-arrived variant that is worth showing Core: a valid login that is not the one Core holds. */
  function newestVariant(state: AgentState, account: string, includeEnded = false): ObservedVariant | undefined {
    const entry = state.observed[account];
    const held = state.accounts[account];
    if (!entry || !held) return undefined;
    return [...entry.variants]
      .reverse()
      .find(
        (v) =>
          checkLogin(entry.tool, v.blob).ok &&
          (includeEnded || !accessEnded(entry.tool, v.blob, deps.now())) &&
          !sameLogin(entry.tool, v.blob, held.blob) &&
          !isSuperseded(state, account, entry.tool, v.blob),
      );
  }

  /** The only place a protected login is sent: the newest-arrived variant, with the version this machine holds, counted per variant. */
  function sendObserved(state: AgentState, account: string): boolean {
    const entry = state.observed[account];
    if (!entry || !eligible(state, account)) return false;
    const held = state.accounts[account];
    // When Core holds one of the variants, that one and every variant that arrived before it are done; the earlier
    // ones are dead now (Core moved past them) and must never be uploaded over Core's login.
    const heldAt = held ? entry.variants.findLastIndex((v) => sameLogin(entry.tool, v.blob, held.blob)) : -1;
    if (heldAt >= 0) {
      for (const v of entry.variants.slice(0, heldAt)) markSuperseded(state, account, entry.tool, v.blob);
      entry.variants = entry.variants.slice(heldAt + 1);
    }
    entry.variants = entry.variants.filter((v) => !isSuperseded(state, account, entry.tool, v.blob));
    if (entry.variants.length === 0) {
      delete state.observed[account];
      return false;
    }
    const pick = [...entry.variants].reverse().find((v) => (v.tries ?? 0) < OBSERVED_TRIES);
    if (!pick) {
      if (!reportedStuck.has(account)) {
        reportedStuck.add(account);
        deps.log(`observed ${entry.tool} logins for ${account} stopped after ${OBSERVED_TRIES} tries each (${entry.variants.length} kept); they stay on disk`);
      }
      return false;
    }
    // Its access token ended while it waited. It is never dropped for that: the variant holds a refresh token that
    // may be the only live one (the tool rotated it), so it is refreshed with its own token first.
    if (accessEnded(entry.tool, pick.blob, deps.now())) {
      refreshObserved(account, entry.tool, pick.blob);
      return false;
    }
    if (!queueUpload(state, account, pick.blob)) return false;
    pick.tries = (pick.tries ?? 0) + 1;
    return true;
  }

  const refreshingObserved = new Set<string>();

  /**
   * Refreshes an observed variant whose access token ended, with that variant's own refresh token, off the lock.
   * The fresh login takes the variant's place and goes out like any other; the variant is dropped only when the
   * provider says its refresh token is invalid. Any other failure keeps it for the next pass.
   */
  function refreshObserved(account: string, tool: Tool, blob: LoginBlob) {
    if (refreshingObserved.has(account)) return;
    refreshingObserved.add(account);
    inFlight.add(account);
    const fingerprint = pairFingerprint(tool, blob);
    const started = generation;
    void (async () => {
      let outcome: { fresh?: LoginBlob; invalid?: boolean } = {};
      try {
        const fresh = await deps.refresh(tool, blob);
        if (!checkLogin(tool, fresh).ok || accessEnded(tool, fresh, deps.now())) throw new Error("bad_result");
        outcome = { fresh };
      } catch (error) {
        outcome = { invalid: (error as RefreshFailure).reason === "invalid_grant" };
      }
      await locked(async () => {
        refreshingObserved.delete(account);
        inFlight.delete(account);
        if (started !== generation) return;
        const state = await deps.state.read();
        const entry = state.observed[account];
        const at = entry ? entry.variants.findIndex((v) => pairFingerprint(tool, v.blob) === fingerprint) : -1;
        // A failure other than a refused token waits for the next 60 s pass: asking again at once would loop.
        let failedForNow = false;
        if (entry && at >= 0) {
          if (outcome.fresh) entry.variants[at] = { blob: outcome.fresh, tries: 0 };
          else if (outcome.invalid) {
            deps.log(`observed ${tool} login for ${account} dropped: the provider refused its refresh token`);
            entry.variants.splice(at, 1);
            if (entry.variants.length === 0) delete state.observed[account];
          } else {
            failedForNow = true;
            deps.log(`observed ${tool} login for ${account} could not be refreshed now; it is kept and tried again`);
          }
        }
        if (!failedForNow) sendObserved(state, account);
        await deps.state.write(state);
        releaseDeferred(state, account);
      });
    })().catch(() => deps.log("observed login refresh failed"));
  }

  /**
   * Looks at the store right before it is written: the assigned account's own newer login, or a newer login of
   * another known account, is protected first and the state is on disk before the caller writes.
   */
  async function protectStore(state: AgentState, tool: Tool) {
    const applied = state.applied[tool];
    if (applied && state.accounts[applied.account]) {
      const result = await inspect(state, tool);
      // A store that still has to be written holds the login the plugin gave it before, which is not the tool's own
      // refresh; only another account's login there is the tool's doing.
      if (result.kind === "newer" && !state.needsApply[tool]) protect(state, applied.account, result.live);
      else if (result.kind === "known" && result.newer) protect(state, result.account, result.live);
    }
    await deps.state.write(state);
  }

  /** Every write of a login into a tool's store goes through here. */
  async function protectedWrite(state: AgentState, tool: Tool, blob: LoginBlob) {
    await protectStore(state, tool);
    await deps.stores[tool].write(blob);
  }

  /** An observed login can go to Core when the channel has synced, Core's current version of the account is known, and nothing of the account waits. */
  const eligible = (state: AgentState, account: string) => synced && !needVersion.has(account) && !holding.has(account) && !hasPending(state, account);

  /** Sends the observed logins that can go now. A variant stays until Core accepts it or holds exactly that pair. */
  async function flushObserved(state: AgentState, only?: string) {
    for (const [account, entry] of Object.entries(state.observed)) {
      if (only && account !== only) continue;
      sendObserved(state, account);
      // A login may still sit in the store over the assigned account's: once it is on its way, the store is put right.
      const applied = state.applied[entry.tool];
      if (!applied || applied.account === account) continue;
      const live = await deps.stores[entry.tool].read().catch(() => null);
      if (live && state.journal.some((e) => e.account === account && sameLogin(entry.tool, e.blob, live))) {
        await restoreAssigned(state, entry.tool);
      }
    }
  }

  /** Puts the assigned account's login back into the tool's store. */
  async function restoreAssigned(state: AgentState, tool: Tool) {
    const applied = state.applied[tool]!;
    const blob = latestBlob(state, applied.account);
    if (!blob) return;
    try {
      await protectedWrite(state, tool, blob);
      delete state.needsApply[tool];
    } catch {
      deps.log(`${tool} store write failed; it is tried again`);
      state.needsApply[tool] = { account: applied.account };
    }
  }

  /**
   * An old process of the tool refreshed another known account and wrote it into the store. That login is sent to
   * Core for its own account first (its refresh token rotated, so it exists nowhere else), and only then is the
   * assigned account written back. While a result of that account waits for its ack the store is left alone.
   */
  async function handleKnown(state: AgentState, tool: Tool, result: Extract<Inspection, { kind: "known" }>) {
    if (result.newer) protect(state, result.account, result.live);
    await deps.state.write(state);
    // The newer login is only safe to write over once it is on its way to Core (or Core has it); until then the store
    // is left as it is.
    const onItsWay = state.journal.some((e) => e.account === result.account && sameLogin(tool, e.blob, result.live));
    if (result.newer && !onItsWay) return false;
    await restoreAssigned(state, tool);
    return true;
  }

  /** Writes again the logins that a store refused, and tells Core the version once it is in. */
  async function retryApply(state: AgentState) {
    for (const tool of Object.keys(state.needsApply) as Tool[]) {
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
    const before = JSON.stringify([state.foreign, state.journal, state.needsApply, state.applied, state.observed, state.superseded]);
    pruneSuperseded(state);
    await retryApply(state);
    await flushObserved(state);
    for (const tool of Object.keys(state.applied) as Tool[]) {
      // A store that still has to be written holds the old login: it says nothing about what the tool did.
      if (state.needsApply[tool]) continue;
      const result = await inspect(state, tool);
      if (result.kind === "newer") protect(state, state.applied[tool]!.account, result.live);
      else if (result.kind === "known") await handleKnown(state, tool, result);
      else if (result.kind === "stale") await restoreAssigned(state, tool);
    }
    if (JSON.stringify([state.foreign, state.journal, state.needsApply, state.applied, state.observed, state.superseded]) !== before) await deps.state.write(state);
  }

  async function runRefresh(msg: RefreshMessage) {
    const started = generation;
    // Every refresh command ends once: with a refresh-done (the provider's result, or a newer login the plugin
    // already holds) or with a refresh-failed. The one case that ends later is a command deferred behind a result
    // that waits for its ack; `releaseDeferred` runs it or fails it.
    const prepared = await locked(async () => {
      // A wipe or a stop that ran first leaves nothing to refresh: the provider is not asked after a log out.
      if (stopped || started !== generation) return null;
      const state = await deps.state.read();
      const found = state.accounts[msg.account];
      if (!found) {
        send({ type: "refresh-failed", lease_id: msg.lease_id, reason: "error" });
        return null;
      }
      if (hasPending(state, msg.account)) {
        // A result of this account still waits for its ack: a second one would make the ack ambiguous.
        deferredRefresh.set(msg.lease_id, msg);
        return null;
      }
      if (state.applied[found.tool]?.account === msg.account && !state.needsApply[found.tool]) {
        const result = await inspect(state, found.tool);
        if (result.kind === "newer") record(state, msg.account, result.live);
        // Another known account's newer login sits in the store: it is saved to Core and the store is put right
        // before this refresh writes the result over it.
        if (result.kind === "known") await handleKnown(state, found.tool, result);
      }
      // The plugin already holds a newer valid login of this account (made by the tool, or found earlier): that
      // answers the command, and the provider is not asked with a token that may be stale.
      const newest = newestVariant(state, msg.account, true);
      if (newest && !accessEnded(found.tool, newest.blob, deps.now())) {
        state.journal.push({ id: msg.lease_id, kind: "refresh", account: msg.account, baseVersion: msg.version, leaseId: msg.lease_id, blob: newest.blob });
        await deps.state.write(state);
        send({ type: "refresh-done", lease_id: msg.lease_id, base_version: msg.version, blob: newest.blob });
        return null;
      }
      await deps.state.write(state);
      // Its access token ended, but its refresh token may be the only live one: the provider is asked with that
      // one first, and with the cached login only if the provider refuses it.
      return { found, variant: newest?.blob };
    });
    if (!prepared) return;
    const held = prepared.found;
    inFlight.add(msg.account);
    const pings = setInterval(() => send({ type: "refreshing", lease_id: msg.lease_id }), REFRESHING_MS);
    let fresh: LoginBlob;
    let usedVariant: string | undefined;
    try {
      const bases = prepared.variant ? [prepared.variant, held.blob] : [held.blob];
      let result: LoginBlob | undefined;
      for (const [index, base] of bases.entries()) {
        try {
          result = await deps.refresh(held.tool, base, msg.oauth_client);
          const check = checkLogin(held.tool, result);
          if (!check.ok) throw Object.assign(new Error(check.reason), { reason: "error" });
          if (prepared.variant && index === 0) usedVariant = pairFingerprint(held.tool, base);
          break;
        } catch (error) {
          result = undefined;
          const isVariant = prepared.variant !== undefined && index === 0;
          if (!isVariant || (error as RefreshFailure).reason !== "invalid_grant") throw error;
          // The provider refused the variant's own refresh token: only now is the variant dropped.
          const fingerprint = pairFingerprint(held.tool, base);
          await locked(async () => {
            const state = await deps.state.read();
            const entry = state.observed[msg.account];
            if (entry) entry.variants = entry.variants.filter((v) => pairFingerprint(held.tool, v.blob) !== fingerprint);
            if (entry && entry.variants.length === 0) delete state.observed[msg.account];
            await deps.state.write(state);
          });
          deps.log(`observed ${held.tool} login for ${msg.account} dropped: the provider refused its refresh token`);
        }
      }
      if (!result) throw Object.assign(new Error("no_result"), { reason: "error" });
      fresh = result;
    } catch (error) {
      clearInterval(pings);
      const reason = (error as RefreshFailure).reason === "invalid_grant" ? "invalid_grant" : "error";
      await locked(async () => {
        inFlight.delete(msg.account);
        if (started !== generation) return;
        deps.log(`refresh failed (${reason})`);
        send({ type: "refresh-failed", lease_id: msg.lease_id, reason });
        // The account is free again: a login observed meanwhile can go, and a command that waited behind this
        // call runs or is ended.
        const state = await deps.state.read();
        await flushObserved(state, msg.account);
        await deps.state.write(state);
        releaseDeferred(state, msg.account);
      });
      return;
    }
    clearInterval(pings);
    await locked(async () => {
      inFlight.delete(msg.account);
      // A wipe (log out, revoke) came while the provider call ran: the result is dropped, not stored or sent.
      if (started !== generation) return;
      const state = await deps.state.read();
      // The journal entry is on disk before Core hears the result: a lost reply is retried after a restart.
      state.journal.push({ id: msg.lease_id, kind: "refresh", account: msg.account, baseVersion: msg.version, leaseId: msg.lease_id, blob: fresh });
      // A result made from an observed variant takes that variant's place, so the ack of it clears the record.
      const entry = state.observed[msg.account];
      const slot = usedVariant && entry ? entry.variants.findIndex((v) => pairFingerprint(held.tool, v.blob) === usedVariant) : -1;
      if (entry && slot >= 0) entry.variants[slot] = { blob: fresh, tries: 0 };
      await deps.state.write(state);
      send({ type: "refresh-done", lease_id: msg.lease_id, base_version: msg.version, blob: fresh });
      // Core pushes a result to the other devices only, so this machine's store is written here.
      const applied = state.applied[held.tool];
      if (applied?.account === msg.account) {
        try {
          await protectedWrite(state, held.tool, fresh);
        } catch {
          deps.log(`${held.tool} store write failed; it is tried again`);
          state.needsApply[held.tool] = { account: msg.account };
          await deps.state.write(state);
        }
      }
    });
  }

  async function onAck(msg: { account?: string; version: number }) {
    if (!msg.account) return;
    const state = await deps.state.read();
    const done = state.journal.filter((e) => e.account === msg.account && e.baseVersion < msg.version);
    if (done.length === 0) return;
    const latest = done.at(-1)!;
    const held = state.accounts[msg.account];
    // A login of an account this machine did not hold: Core now holds it, and so does this machine.
    if (!held && latest.newAccount) {
      state.accounts[msg.account] = { tool: latest.newAccount.provider, email: latest.newAccount.email, version: msg.version, blob: latest.blob };
    }
    if (held) {
      // The cached login is replaced by the acked one: the old pair is dead.
      if (!sameLogin(held.tool, held.blob, latest.blob)) markSuperseded(state, msg.account, held.tool, held.blob);
      state.accounts[msg.account] = { ...held, version: msg.version, blob: latest.blob };
    }
    for (const applied of Object.values(state.applied)) if (applied?.account === msg.account) applied.version = msg.version;
    state.journal = state.journal.filter((e) => !done.includes(e));
    // Core accepted what was sent: that exact login, and the variants that arrived before it, are no longer needed.
    const seen = state.observed[msg.account];
    if (seen) {
      let last = -1;
      seen.variants.forEach((v, i) => {
        if (done.some((e) => sameLogin(seen.tool, e.blob, v.blob))) last = i;
      });
      if (last >= 0) {
        for (const v of seen.variants.slice(0, last)) markSuperseded(state, msg.account, seen.tool, v.blob);
        seen.variants = seen.variants.slice(last + 1);
      }
      if (seen.variants.length === 0) delete state.observed[msg.account];
    }
    // The store of a tool that uses this account gets the acked login now, before anything can look at the old one.
    if (held && state.applied[held.tool]?.account === msg.account) {
      try {
        await protectedWrite(state, held.tool, latest.blob);
        delete state.needsApply[held.tool];
      } catch {
        deps.log(`${held.tool} store write failed; it is tried again`);
        state.needsApply[held.tool] = { account: msg.account };
      }
    }
    await flushObserved(state, msg.account);
    await deps.state.write(state);
    if (latest.newAccount) settleAdd(msg.account, { ok: true, account: msg.account, version: msg.version });
    releaseDeferred(state, msg.account);
  }

  /** A refresh command that waited for the ack runs when it is still current; after a new version its lease is dead. */
  function releaseDeferred(state: AgentState, account: string) {
    const waiting = leasesOf(deferredRefresh, account);
    if (waiting.length === 0 || hasPending(state, account)) return;
    // Only the newest can still be answered; any older one is dead. Every one gets an ending.
    waiting.forEach((lease, index) => {
      deferredRefresh.delete(lease.lease_id);
      if (index === waiting.length - 1 && state.accounts[account]?.version === lease.version) void runRefresh(lease);
      else endLease(lease.lease_id);
    });
  }

  async function onRejected(msg: { account: string; reason: string; current_version?: number }) {
    const state = await deps.state.read();
    const entries = state.journal.filter((e) => e.account === msg.account);
    if (entries.length === 0) return;
    // The first login of an account: Core already holds the account when the version is off, so it is sent once
    // more on the version Core names (a new login of the same account); any other answer ends it.
    const adds = entries.filter((e) => e.newAccount);
    for (const entry of adds) {
      if (msg.reason === "version_conflict" && typeof msg.current_version === "number" && !entry.newAccount!.retried) {
        entry.newAccount!.retried = true;
        entry.baseVersion = msg.current_version;
        send(uploadFrame(entry));
      } else {
        state.journal = state.journal.filter((e) => e !== entry);
        settleAdd(msg.account, { ok: false, reason: msg.reason });
      }
    }
    const rest = entries.filter((e) => !e.newAccount);
    if (rest.length === 0) return void (await deps.state.write(state));
    const retry = rest.filter((e) => e.kind === "refresh" && REFRESH_RETRY_REASONS.has(msg.reason));
    for (const entry of retry) {
      entry.kind = "upload";
      send(uploadFrame(entry));
    }
    const dropped = rest.filter((e) => !retry.includes(e));
    if (dropped.length > 0) {
      state.journal = state.journal.filter((e) => !dropped.includes(e));
      // Core holds a newer login: adopt it.
      send({ type: "sync", versions: { [msg.account]: state.accounts[msg.account]?.version ?? 0 } });
    }
    // After a version conflict the observed login waits for Core's current version: it is uploaded with the version
    // it arrives with, not the stale one that was just refused.
    const known = state.accounts[msg.account];
    if (msg.reason === "version_conflict" && known) {
      const current = typeof msg.current_version === "number" ? msg.current_version : known.version + 1;
      if (current > known.version) needVersion.set(msg.account, current);
    }
    await deps.state.write(state);
    releaseDeferred(state, msg.account);
  }

  async function resendJournal() {
    const state = await deps.state.read();
    for (const entry of state.journal) {
      if (entry.kind === "refresh" && entry.leaseId) {
        send({ type: "refresh-done", lease_id: entry.leaseId, base_version: entry.baseVersion, blob: entry.blob });
      } else {
        send(uploadFrame(entry));
      }
    }
  }

  async function onError(reason: unknown) {
    deps.log(`device channel error (${String(reason)})`);
    if (reason !== "unknown_lease") return;
    const state = await deps.state.read();
    for (const entry of state.journal.filter((e) => e.kind === "refresh")) {
      entry.kind = "upload";
      send(uploadFrame(entry));
    }
    await deps.state.write(state);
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
        return onError(frame.reason);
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
        return settle(frame.request_id as string | undefined, { kind: "none", earliestResetAt: (frame.earliest_reset_at as number | null) ?? null });
      case "move-rejected":
        return settle(frame.request_id as string | undefined, { kind: "rejected", reason: String(frame.reason) });
      case "current-result":
        if (frame.request_id === syncRequestId && !synced) {
          synced = true;
          deps.onSynced?.();
          // The sync reply (any newer login) was handled before this answer: observed logins can go now.
          const latest = await deps.state.read();
          if (Object.keys(latest.observed).length > 0) {
            await flushObserved(latest);
            await deps.state.write(latest);
          }
          failed = false;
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
    send({ type: "heartbeat", os: deps.os, accounts, device_now: deps.now(), applied_deliveries: state.appliedDeliveries });
  }

  async function onOpen() {
    backoff = BACKOFF_START_MS;
    await locked(async () => {
      await heartbeat();
      const state = await deps.state.read();
      send({ type: "sync", versions: Object.fromEntries(Object.entries(state.accounts).map(([id, a]) => [id, a.version])) });
      syncRequestId = randomUUID().slice(0, 32);
      send({ type: "current", request_id: syncRequestId });
      await resendJournal();
    });
    heartbeatTimer = setInterval(() => void locked(heartbeat).catch(() => undefined), HEARTBEAT_MS);
    watchTimer = setInterval(() => void locked(watchStores).catch(() => deps.log("store watch failed")), deps.watchMs ?? STORE_WATCH_MS);
  }

  /** A moved socket answers nothing: the commands that wait for Core end now as offline, not after their budget. */
  function settleWaiters() {
    for (const resolve of [...waiters.values()]) resolve({ kind: "offline" });
    waiters.clear();
    for (const { requestIds } of waitingUse.values()) for (const id of requestIds) settle(id, { kind: "offline" });
  }

  function onClose(code: number) {
    sock = null;
    failed = !synced;
    synced = false;
    clearInterval(heartbeatTimer);
    clearInterval(watchTimer);
    settleWaiters();
    waitingUse.clear();
    waitingRefresh.clear();
    needVersion.clear();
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
    clearInterval(heartbeatTimer);
    clearInterval(watchTimer);
    clearTimeout(retryTimer);
    settleWaiters();
    for (const done of [...syncWaiters]) done(false);
    for (const resolve of [...addWaiters.values()]) resolve({ ok: false, reason: "offline" });
    addWaiters.clear();
    waitingUse.clear();
    waitingRefresh.clear();
    deferredRefresh.clear();
    inFlight.clear();
    needVersion.clear();
    refreshingObserved.clear();
    const old = sock;
    sock = null;
    old?.close();
  }

  async function wipe() {
    generation++;
    halt();
    await locked(async () => {
      await deps.state.clear();
      await deps.wipeBackups?.();
    });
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
    addAccount,
    assign: (tool: Tool) => request({ type: "assign", tool }),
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
