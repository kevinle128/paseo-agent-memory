import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pairFingerprint } from "../server/login-check";
import {
  createAccountSync,
  emptyState,
  type AgentState,
  type Sock,
  type StateStore,
} from "../server/account-sync";
import type { LoginBlob, LoginStore, Tool } from "../server/login-store";

// The one clock of these tests: every expiry and age below is computed from it, never from the day the suite runs on.
const T0 = Date.parse("2026-12-08T01:00:00Z");

const ACC = "claude:a@x.com";
const ACC2 = "claude:b@x.com";
const CODEX = "codex:c@x.com";

const claudeBlob = (token: string, expiresAt = 1_900_000_000_000): LoginBlob => ({
  claudeAiOauth: { accessToken: token, refreshToken: `r-${token}`, expiresAt, scopes: [] },
});
const jwt = (expSeconds: number) => `h.${Buffer.from(JSON.stringify({ exp: expSeconds })).toString("base64url")}.s`;
const codexFor = (accountId: string, token: string, expSeconds = 1_900_000_000): LoginBlob => ({
  OPENAI_API_KEY: null,
  tokens: { access_token: jwt(expSeconds), refresh_token: `r-${token}`, id_token: `i-${token}`, account_id: accountId },
});
const codexBlob = (token: string): LoginBlob => ({
  OPENAI_API_KEY: null,
  tokens: { access_token: token, refresh_token: `r-${token}`, id_token: "i", account_id: "acc" },
});

class FakeSock implements Sock {
  sent: Record<string, unknown>[] = [];
  closed = false;
  private handlers: Record<string, ((arg?: any) => void)[]> = {}; // eslint-disable-line @typescript-eslint/no-explicit-any
  constructor(readonly url: string, readonly headers: Record<string, string>) {}
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.closed = true;
  }
  on(event: string, cb: (arg?: any) => void) { // eslint-disable-line @typescript-eslint/no-explicit-any
    (this.handlers[event] ??= []).push(cb);
  }
  emit(event: string, arg?: unknown) {
    for (const cb of this.handlers[event] ?? []) cb(arg);
  }
  open() {
    this.emit("open");
  }
  push(message: Record<string, unknown>) {
    this.emit("message", JSON.stringify(message));
  }
  of(type: string) {
    return this.sent.filter((m) => m.type === type);
  }
  last(type: string) {
    return this.of(type).at(-1);
  }
}

class MemoryState implements StateStore {
  value: AgentState = emptyState();
  writes: AgentState[] = [];
  async read() {
    return structuredClone(this.value);
  }
  async write(state: AgentState) {
    this.value = structuredClone(state);
    this.writes.push(structuredClone(state));
  }
  async clear() {
    this.value = emptyState();
  }
}

function fakeStore(): LoginStore & { writes: LoginBlob[]; failWrite: boolean; live: LoginBlob | null | undefined } {
  const store = {
    writes: [] as LoginBlob[],
    failWrite: false,
    /** What the tool holds now, when it changed the store by itself. */
    live: undefined as LoginBlob | null | undefined,
    async read() {
      return store.live !== undefined ? store.live : (store.writes.at(-1) ?? null);
    },
    async write(blob: LoginBlob) {
      if (store.failWrite) throw new Error("store_failed");
      store.writes.push(blob);
    },
  };
  return store;
}

async function flush() {
  await vi.advanceTimersByTimeAsync(0);
}

const identities: Record<string, { email?: string; id?: string } | null> = {};

function setup(over: { refresh?: (tool: Tool, blob: LoginBlob, client?: { client_id: string; client_secret: string }) => Promise<LoginBlob>; connectNull?: boolean } = {}) {
  const onSynced = vi.fn();
  const state = new MemoryState();
  const stores = { claude: fakeStore(), codex: fakeStore(), agy: fakeStore() };
  const sockets: FakeSock[] = [];
  const revoked = vi.fn();
  const logs: string[] = [];
  const refresh = over.refresh ?? (async (_tool: Tool, blob: LoginBlob) => blob);
  const sync = createAccountSync({
    state,
    stores,
    connect: async () => (over.connectNull ? null : { url: "wss://core.test/v1/devices/connect", headers: { "x-tdai-user-key": "key-1", "x-tdai-service-id": "default" } }),
    openSocket: (url, headers) => {
      const sock = new FakeSock(url, headers);
      sockets.push(sock);
      return sock;
    },
    refresh,
    os: "darwin",
    now: () => Date.now(),
    log: (m) => logs.push(m),
    onRevoked: revoked,
    onSynced,
    identify: async (tool) => (tool in identities ? identities[tool]! : { email: "a@x.com" }),
  });
  const connect = async () => {
    sync.start();
    await flush();
    const sock = sockets.at(-1)!;
    sock.open();
    await flush();
    return sock;
  };
  return { state, stores, sockets, sync, connect, revoked, logs, onSynced };
}

beforeEach(() => {
  for (const key of Object.keys(identities)) delete identities[key];
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval", "Date"] });
  vi.setSystemTime(new Date(T0));
});
afterEach(() => vi.useRealTimers());

describe("channel", () => {
  it("connects with the device key, then sends heartbeat, sync and current in that order", async () => {
    const { connect, state } = setup();
    state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 3, blob: claudeBlob("a") };
    state.value.applied.claude = { account: ACC, email: "a@x.com", version: 3 };
    const sock = await connect();
    expect(sock.url).toBe("wss://core.test/v1/devices/connect");
    expect(sock.headers["x-tdai-user-key"]).toBe("key-1");
    expect(sock.sent.map((m) => m.type)).toEqual(["heartbeat", "sync", "current"]);
    expect(sock.sent[0]).toMatchObject({ type: "heartbeat", os: "darwin", accounts: { claude: ACC }, device_now: Date.now() });
    expect(sock.sent[1]).toEqual({ type: "sync", versions: { [ACC]: 3 } });
  });

  it("does not connect while logged out", async () => {
    const { sync, sockets } = setup({ connectNull: true });
    sync.start();
    await flush();
    expect(sockets).toHaveLength(0);
  });

  it("is synced once current-result arrives, not before", async () => {
    const { connect, sync } = setup();
    const sock = await connect();
    let done = false;
    void sync.whenSynced(5000).then((ok) => (done = ok));
    await flush();
    expect(done).toBe(false);
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    expect(done).toBe(true);
  });

  it("tells the owner of the channel when Core answers, once per connection", async () => {
    const { connect, onSynced } = setup();
    const sock = await connect();
    expect(onSynced).not.toHaveBeenCalled();
    const reply = { type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id };
    sock.push(reply);
    await flush();
    sock.push(reply);
    await flush();
    expect(onSynced).toHaveBeenCalledTimes(1);
  });

  it("whenSynced gives false after the budget", async () => {
    const { connect, sync } = setup();
    await connect();
    const result = sync.whenSynced(20_000);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await result).toBe(false);
  });

  it("sends a heartbeat every 15 s", async () => {
    const { connect } = setup();
    const sock = await connect();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sock.of("heartbeat")).toHaveLength(3);
  });

  it("reconnects with backoff after the socket closes", async () => {
    const { connect, sockets } = setup();
    const sock = await connect();
    sock.emit("close", 1006);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(sockets).toHaveLength(2);
    sockets[1]!.emit("close", 1006);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(sockets).toHaveLength(3);
  });

  it("wipes and stops when the device is revoked", async () => {
    const { connect, sockets, revoked } = setup();
    const sock = await connect();
    sock.emit("close", 4403);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(revoked).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(1);
  });
});

describe("channel state", () => {
  it("is off before start and while logged out", async () => {
    const { sync } = setup({ connectNull: true });
    expect(sync.state()).toBe("off");
    sync.start();
    await flush();
    expect(sync.state()).toBe("off");
  });

  it("is connecting until Core answers, then synced", async () => {
    const { connect, sync } = setup();
    const sock = await connect();
    expect(sync.state()).toBe("connecting");
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    expect(sync.state()).toBe("synced");
  });

  it("is unavailable when the channel closes before it ever synced (Core feature off)", async () => {
    const { connect, sync } = setup();
    const sock = await connect();
    sock.emit("close", 1006);
    expect(sync.state()).toBe("unavailable");
  });

  it("fails the sync wait at once when unavailable", async () => {
    const { connect, sync } = setup();
    const sock = await connect();
    sock.emit("close", 1006);
    expect(await sync.whenSynced(20_000)).toBe(false);
  });
});

describe("login push", () => {
  it("writes a newer login of the account in use and acks it", async () => {
    const { connect, state, stores } = setup();
    state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 1, blob: claudeBlob("old") };
    state.value.applied.claude = { account: ACC, email: "a@x.com", version: 1 };
    const sock = await connect();
    sock.push({ type: "login", account: ACC, version: 2, blob: claudeBlob("new") });
    await flush();
    expect(stores.claude.writes).toEqual([claudeBlob("new")]);
    expect(sock.last("ack")).toEqual({ type: "ack", account: ACC, version: 2 });
    expect(state.value.accounts[ACC]).toMatchObject({ version: 2, blob: claudeBlob("new") });
    expect(state.value.applied.claude).toMatchObject({ version: 2 });
  });

  it("sends the observed login of the store with the version of the login Core just pushed", async () => {
    const h = setup();
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 1, blob: claudeBlob("old") };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 1 };
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    // An old process of the tool refreshed the login in the store; then Core pushes its own newer one.
    h.stores.claude.live = claudeBlob("tool-refreshed", 1_950_000_000_000);
    sock.push({ type: "login", account: ACC, version: 2, blob: claudeBlob("core-new") });
    await flush();
    expect(sock.of("upload").map((m) => m.base_version)).toEqual([2]);
  });

  it("caches the login of an account that is not in use without touching the store", async () => {
    const { connect, state, stores } = setup();
    const sock = await connect();
    sock.push({ type: "login", account: ACC2, version: 4, blob: claudeBlob("b") });
    await flush();
    expect(stores.claude.writes).toEqual([]);
    expect(state.value.accounts[ACC2]).toMatchObject({ tool: "claude", version: 4 });
  });

  it("ignores a login that is not newer", async () => {
    const { connect, state, stores } = setup();
    state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 5, blob: claudeBlob("cur") };
    state.value.applied.claude = { account: ACC, email: "a@x.com", version: 5 };
    const sock = await connect();
    sock.push({ type: "login", account: ACC, version: 5, blob: claudeBlob("same") });
    await flush();
    expect(stores.claude.writes).toEqual([]);
    expect(state.value.accounts[ACC]!.version).toBe(5);
  });

  it("refuses an API-key login: no store write, no cache, no ack", async () => {
    const { connect, state, stores, logs } = setup();
    const sock = await connect();
    sock.push({ type: "login", account: ACC, version: 1, blob: { claudeAiOauth: { accessToken: "sk-ant-api03-zzz", refreshToken: "r" } } });
    await flush();
    expect(stores.claude.writes).toEqual([]);
    expect(state.value.accounts[ACC]).toBeUndefined();
    expect(sock.of("ack")).toEqual([]);
    expect(logs.join("\n")).not.toContain("sk-ant");
  });
});

describe("use (account move)", () => {
  it("applies a cached login, records it, and acks with the delivery id", async () => {
    const { connect, state, stores } = setup();
    state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 2, blob: claudeBlob("a") };
    const sock = await connect();
    sock.push({ type: "use", tool: "claude", account: ACC, email: "a@x.com", version: 2, delivery_id: "d-1" });
    await flush();
    expect(stores.claude.writes).toEqual([claudeBlob("a")]);
    expect(sock.last("ack")).toEqual({ type: "ack", account: ACC, version: 2, tool: "claude", delivery_id: "d-1" });
    expect(state.value.applied.claude).toMatchObject({ account: ACC, version: 2, deliveryId: "d-1" });
    expect(state.value.appliedDeliveries.claude).toBe("d-1");
  });

  it("asks for the login first when it does not hold it, then applies it", async () => {
    const { connect, stores } = setup();
    const sock = await connect();
    sock.push({ type: "use", tool: "claude", account: ACC, email: "a@x.com", version: 2, delivery_id: "d-2" });
    await flush();
    expect(sock.last("sync")).toEqual({ type: "sync", versions: { [ACC]: 0 } });
    expect(stores.claude.writes).toEqual([]);
    expect(sock.of("ack").filter((a) => a.delivery_id)).toEqual([]);
    sock.push({ type: "login", account: ACC, version: 2, blob: claudeBlob("a") });
    await flush();
    expect(stores.claude.writes).toEqual([claudeBlob("a")]);
    expect(sock.last("ack")).toEqual({ type: "ack", account: ACC, version: 2, tool: "claude", delivery_id: "d-2" });
  });

  it("does not ack when the store cannot be written", async () => {
    const { connect, state, stores } = setup();
    state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 2, blob: claudeBlob("a") };
    stores.claude.failWrite = true;
    const sock = await connect();
    sock.push({ type: "use", tool: "claude", account: ACC, email: "a@x.com", version: 2, delivery_id: "d-3" });
    await flush();
    expect(sock.of("ack")).toEqual([]);
    expect(state.value.applied.claude).toBeUndefined();
    expect(state.value.appliedDeliveries.claude).toBeUndefined();
  });

  it("acks a repeated delivery again without a second store write", async () => {
    const { connect, state, stores } = setup();
    state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 2, blob: claudeBlob("a") };
    const sock = await connect();
    const use = { type: "use", tool: "claude", account: ACC, email: "a@x.com", version: 2, delivery_id: "d-4" };
    sock.push(use);
    await flush();
    sock.push(use);
    await flush();
    expect(stores.claude.writes).toHaveLength(1);
    expect(sock.of("ack").filter((a) => a.delivery_id === "d-4")).toHaveLength(2);
  });

  it("reports the applied delivery and account in the next heartbeat", async () => {
    const { connect, state } = setup();
    state.value.accounts[CODEX] = { tool: "codex", email: "c@x.com", version: 1, blob: codexBlob("c") };
    const sock = await connect();
    sock.push({ type: "use", tool: "codex", account: CODEX, email: "c@x.com", version: 1, delivery_id: "d-5" });
    await flush();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sock.last("heartbeat")).toMatchObject({ accounts: { codex: CODEX }, applied_deliveries: { codex: "d-5" } });
  });

  it("records that a running Codex keeps the old account until it restarts", async () => {
    const { connect, state } = setup();
    state.value.accounts[CODEX] = { tool: "codex", email: "c@x.com", version: 1, blob: codexBlob("c") };
    const sock = await connect();
    sock.push({ type: "use", tool: "codex", account: CODEX, email: "c@x.com", version: 1, delivery_id: "d-6" });
    await flush();
    expect(state.value.applied.codex).toMatchObject({ runningSessionsKeepOldAccount: true });
  });
});

describe("assign and move", () => {
  it("assign sends one request and resolves with the use", async () => {
    const h = setup();
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 1, blob: claudeBlob("a") };
    const sock = await h.connect();
    const promise = h.sync.assign("claude");
    await flush();
    const request = sock.last("assign") as { request_id: string };
    expect(request).toMatchObject({ type: "assign", tool: "claude" });
    sock.push({ type: "use", tool: "claude", account: ACC, email: "a@x.com", version: 1, delivery_id: "d-7", request_id: request.request_id });
    await flush();
    expect(await promise).toEqual({ kind: "use", account: ACC, email: "a@x.com" });
  });

  it("assign resolves none when no account has quota", async () => {
    const h = setup();
    const sock = await h.connect();
    const promise = h.sync.assign("claude");
    await flush();
    const request = sock.last("assign") as { request_id: string };
    sock.push({ type: "assign-none", tool: "claude", earliest_reset_at: 123, request_id: request.request_id });
    await flush();
    expect(await promise).toEqual({ kind: "none", earliestResetAt: 123 });
  });

  it("move resolves rejected with the reason, matched by request id", async () => {
    const h = setup();
    const sock = await h.connect();
    const promise = h.sync.move("codex", "who@x.com");
    await flush();
    const request = sock.last("move") as { request_id: string };
    expect(request).toMatchObject({ type: "move", tool: "codex", email: "who@x.com" });
    sock.push({ type: "move-rejected", tool: "codex", reason: "account_not_found", request_id: "other" });
    await flush();
    sock.push({ type: "move-rejected", tool: "codex", reason: "account_not_found", request_id: request.request_id });
    await flush();
    expect(await promise).toEqual({ kind: "rejected", reason: "account_not_found" });
  });

  it("gives up after the budget", async () => {
    const h = setup();
    await h.connect();
    const promise = h.sync.assign("claude");
    await vi.advanceTimersByTimeAsync(21_000);
    expect(await promise).toEqual({ kind: "timeout" });
  });

  it("a use that waits for its login does not apply after a newer use of the same tool, and its request is ended", async () => {
    const h = setup();
    h.state.value.accounts[ACC2] = { tool: "claude", email: "b@x.com", version: 1, blob: claudeBlob("b") };
    const sock = await h.connect();
    const first = h.sync.assign("claude");
    await flush();
    const r1 = (sock.last("assign") as { request_id: string }).request_id;
    // The first use names an account whose login this machine does not hold yet; the second one is applied at once.
    sock.push({ type: "use", tool: "claude", account: ACC, email: "a@x.com", version: 1, delivery_id: "d-1", request_id: r1 });
    await flush();
    sock.push({ type: "use", tool: "claude", account: ACC2, email: "b@x.com", version: 1, delivery_id: "d-2" });
    await flush();
    sock.push({ type: "login", account: ACC, version: 1, blob: claudeBlob("a") });
    await flush();
    expect(h.stores.claude.writes).toEqual([claudeBlob("b")]);
    expect(h.state.value.applied.claude).toMatchObject({ account: ACC2 });
    expect(await first).toEqual({ kind: "failed" });
  });

  it("two assigns that wait for the same login are both answered when it arrives", async () => {
    const h = setup();
    const sock = await h.connect();
    const first = h.sync.assign("claude");
    await flush();
    const r1 = (sock.last("assign") as { request_id: string }).request_id;
    const second = h.sync.assign("claude");
    await flush();
    const r2 = (sock.last("assign") as { request_id: string }).request_id;
    sock.push({ type: "use", tool: "claude", account: ACC, email: "a@x.com", version: 1, delivery_id: "d-1", request_id: r1 });
    await flush();
    sock.push({ type: "use", tool: "claude", account: ACC, email: "a@x.com", version: 1, delivery_id: "d-1", request_id: r2 });
    await flush();
    sock.push({ type: "login", account: ACC, version: 1, blob: claudeBlob("a") });
    await flush();
    expect(await first).toEqual({ kind: "use", account: ACC, email: "a@x.com" });
    expect(await second).toEqual({ kind: "use", account: ACC, email: "a@x.com" });
  });

  it("a quota move that waits for Core gets offline at once when the socket drops, not after the budget", async () => {
    const h = setup();
    const sock = await h.connect();
    const promise = h.sync.assign("claude");
    await flush();
    sock.emit("close", 1006);
    await flush();
    expect(await promise).toEqual({ kind: "offline" });
  });

  it("a stop ends the waiting moves, the sync waiters and the add waiters", async () => {
    const h = setup();
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    const move = h.sync.assign("claude");
    const add = h.sync.addAccount({ tool: "claude", email: "n@x.com", blob: claudeBlob("n") });
    await flush();
    h.sync.stop();
    await flush();
    expect(await move).toEqual({ kind: "offline" });
    expect(await add).toEqual({ ok: false, reason: "offline" });
  });

  it("asks assign again when Core says the account in use is exhausted", async () => {
    const h = setup();
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 1, blob: claudeBlob("a") };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 1 };
    const sock = await h.connect();
    sock.push({ type: "reassign", tool: "claude", account: ACC, reset_at: Date.now() + 60_000 });
    await flush();
    expect(sock.of("assign")).toHaveLength(1);
  });
});

describe("refresh", () => {
  const lease = { type: "refresh-now", account: ACC, version: 2, lease_id: "L1" };

  async function withAccount(refresh?: (tool: Tool, blob: LoginBlob) => Promise<LoginBlob>) {
    const h = setup({ refresh });
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 2, blob: claudeBlob("old") };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 2 };
    const sock = await h.connect();
    return { ...h, sock };
  }

  it("journals the result before it sends refresh-done", async () => {
    let journalAtSend: AgentState["journal"] | undefined;
    const h = await withAccount(async () => claudeBlob("fresh"));
    const original = h.sock.send.bind(h.sock);
    h.sock.send = (data: string) => {
      if (JSON.parse(data).type === "refresh-done") journalAtSend = structuredClone(h.state.value.journal);
      original(data);
    };
    h.sock.push(lease);
    await flush();
    expect(journalAtSend).toEqual([{ id: "L1", kind: "refresh", account: ACC, baseVersion: 2, leaseId: "L1", blob: claudeBlob("fresh") }]);
    expect(h.sock.last("refresh-done")).toEqual({ type: "refresh-done", lease_id: "L1", base_version: 2, blob: claudeBlob("fresh") });
  });

  it("writes the new login to this machine's store too, since Core pushes only to other devices", async () => {
    const h = await withAccount(async () => claudeBlob("fresh"));
    h.sock.push(lease);
    await flush();
    expect(h.stores.claude.writes).toEqual([claudeBlob("fresh")]);
  });

  it("keeps the journal entry until the ack, then drops it and records the version", async () => {
    const h = await withAccount(async () => claudeBlob("fresh"));
    h.sock.push(lease);
    await flush();
    expect(h.state.value.journal).toHaveLength(1);
    h.sock.push({ type: "ack", account: ACC, version: 3 });
    await flush();
    expect(h.state.value.journal).toEqual([]);
    expect(h.state.value.accounts[ACC]).toMatchObject({ version: 3, blob: claudeBlob("fresh") });
    expect(h.state.value.applied.claude).toMatchObject({ version: 3 });
  });

  it("sends refreshing every 10 s while the provider call runs", async () => {
    let release!: (blob: LoginBlob) => void;
    const h = await withAccount(() => new Promise<LoginBlob>((resolve) => (release = resolve)));
    h.sock.push(lease);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(h.sock.of("refreshing")).toHaveLength(2);
    expect(h.sock.of("refreshing")[0]).toEqual({ type: "refreshing", lease_id: "L1" });
    release(claudeBlob("fresh"));
    await flush();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.sock.of("refreshing")).toHaveLength(2);
  });

  it("hands the OAuth app of an agy refresh to the call and keeps it out of the state, the journal and the log", async () => {
    const seen: unknown[] = [];
    const h = setup({
      refresh: async (_tool, _blob, client) => {
        seen.push(client);
        return claudeBlob("fresh");
      },
    });
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 2, blob: claudeBlob("old") };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 2 };
    const sock = await h.connect();
    sock.push({ ...lease, oauth_client: { client_id: "cid-x", client_secret: "secret-x" } });
    await flush();
    expect(seen).toEqual([{ client_id: "cid-x", client_secret: "secret-x" }]);
    expect(JSON.stringify(h.state.value)).not.toContain("secret-x");
    expect(h.logs.join("\n")).not.toContain("secret-x");
    expect(JSON.stringify(sock.sent)).not.toContain("secret-x");
  });

  it("sends refresh-failed invalid_grant when the provider refuses the token, and journals nothing", async () => {
    const h = await withAccount(async () => {
      throw Object.assign(new Error("refresh failed"), { reason: "invalid_grant" });
    });
    h.sock.push(lease);
    await flush();
    expect(h.sock.last("refresh-failed")).toEqual({ type: "refresh-failed", lease_id: "L1", reason: "invalid_grant" });
    expect(h.state.value.journal).toEqual([]);
    expect(h.stores.claude.writes).toEqual([]);
  });

  it("sends refresh-failed error for any other failure", async () => {
    const h = await withAccount(async () => {
      throw new Error("network");
    });
    h.sock.push(lease);
    await flush();
    expect(h.sock.last("refresh-failed")).toEqual({ type: "refresh-failed", lease_id: "L1", reason: "error" });
  });

  it("fetches the login first when it holds an older version", async () => {
    const h = await withAccount(async (_tool, blob) => {
      expect(blob).toEqual(claudeBlob("newer"));
      return claudeBlob("fresh");
    });
    h.sock.push({ ...lease, version: 3 });
    await flush();
    expect(h.sock.last("sync")).toEqual({ type: "sync", versions: { [ACC]: 2 } });
    expect(h.sock.of("refresh-done")).toEqual([]);
    h.sock.push({ type: "login", account: ACC, version: 3, blob: claudeBlob("newer") });
    await flush();
    expect(h.sock.last("refresh-done")).toMatchObject({ lease_id: "L1", base_version: 3 });
  });

  describe("a lost ack", () => {
    async function lost() {
      const h = await withAccount(async () => claudeBlob("fresh"));
      h.sock.push(lease);
      await flush();
      // The socket drops before the ack arrives.
      h.sock.emit("close", 1006);
      await vi.advanceTimersByTimeAsync(1_100);
      const second = h.sockets.at(-1)!;
      second.open();
      await flush();
      return { ...h, second };
    }

    it("sends the journalled refresh-done again after the reconnect", async () => {
      const h = await lost();
      expect(h.second.of("refresh-done")).toEqual([{ type: "refresh-done", lease_id: "L1", base_version: 2, blob: claudeBlob("fresh") }]);
    });

    it("turns it into an upload when the lease is gone, with the same base version", async () => {
      const h = await lost();
      h.second.push({ type: "rejected", account: ACC, reason: "lease_expired" });
      await flush();
      expect(h.second.last("upload")).toEqual({ type: "upload", account: ACC, base_version: 2, blob: claudeBlob("fresh") });
      expect(h.state.value.journal[0]).toMatchObject({ kind: "upload" });
      h.second.push({ type: "ack", account: ACC, version: 3 });
      await flush();
      expect(h.state.value.journal).toEqual([]);
    });

    it("drops the entry and fetches the current login when the version moved on", async () => {
      const h = await lost();
      h.second.push({ type: "rejected", account: ACC, reason: "version_conflict", current_version: 5 });
      await flush();
      expect(h.state.value.journal).toEqual([]);
      expect(h.second.last("sync")).toEqual({ type: "sync", versions: { [ACC]: 2 } });
    });

    it("tries an upload when Core no longer knows the lease at all", async () => {
      const h = await lost();
      h.second.push({ type: "error", reason: "unknown_lease" });
      await flush();
      expect(h.second.last("upload")).toMatchObject({ account: ACC, base_version: 2 });
    });
  });
});

describe("the tool's own store", () => {
  const NEWER = 1_950_000_000_000;

  async function inUse() {
    const h = setup();
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 2, blob: claudeBlob("cached") };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 2 };
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    return { ...h, sock };
  }

  it("uploads a login the tool refreshed by itself, with the base version, when it is the assigned account", async () => {
    const h = await inUse();
    h.stores.claude.live = claudeBlob("self-refreshed", NEWER);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sock.last("upload")).toEqual({ type: "upload", account: ACC, base_version: 2, blob: claudeBlob("self-refreshed", NEWER) });
    expect(h.state.value.journal[0]).toMatchObject({ kind: "upload", account: ACC, baseVersion: 2 });
    h.sock.push({ type: "ack", account: ACC, version: 3 });
    await flush();
    expect(h.state.value.accounts[ACC]).toMatchObject({ version: 3, blob: claudeBlob("self-refreshed", NEWER) });
    expect(h.state.value.journal).toEqual([]);
  });

  it("does nothing while the store holds what the plugin wrote", async () => {
    const h = await inUse();
    h.stores.claude.live = claudeBlob("cached");
    await vi.advanceTimersByTimeAsync(180_000);
    expect(h.sock.of("upload")).toEqual([]);
    expect(h.state.value.foreign).toEqual({});
  });

  it("a login is its (access token, refresh token) pair: one that ends earlier, or at the same time, is still a different login and is kept and uploaded", async () => {
    const h = await inUse();
    h.stores.claude.live = claudeBlob("different-pair", 1_800_000_000_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sock.of("upload")).toEqual([{ type: "upload", account: ACC, base_version: 2, blob: claudeBlob("different-pair", 1_800_000_000_000) }]);
    expect(h.state.value.observed[ACC]).toMatchObject({ variants: [{ blob: claudeBlob("different-pair", 1_800_000_000_000) }] });
  });

  it("never uploads a login of another account: it keeps the assignment and records a foreign login", async () => {
    const h = await inUse();
    identities.claude = { email: "someone-else@x.com" };
    h.stores.claude.live = claudeBlob("other-person", NEWER);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sock.of("upload")).toEqual([]);
    expect(h.state.value.foreign).toEqual({ claude: { account: ACC, reason: "mismatch" } });
    expect(h.state.value.applied.claude).toMatchObject({ account: ACC });
    expect(h.stores.claude.writes).toEqual([]);
    const text = h.logs.join("\n");
    expect(text).toContain("foreign");
    expect(text).not.toContain("other-person");
    expect(text).not.toContain("someone-else");
  });

  it("never uploads a login it cannot identify", async () => {
    const h = await inUse();
    identities.claude = null;
    h.stores.claude.live = claudeBlob("who-knows", NEWER);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sock.of("upload")).toEqual([]);
    expect(h.state.value.foreign).toEqual({ claude: { account: ACC, reason: "unidentified" } });
  });

  it("never uploads an API-key login", async () => {
    const h = await inUse();
    h.stores.claude.live = { claudeAiOauth: { accessToken: "sk-ant-api03-zzz", refreshToken: "r", expiresAt: NEWER } };
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sock.of("upload")).toEqual([]);
    expect(h.state.value.foreign).toEqual({ claude: { account: ACC, reason: "invalid" } });
  });

  it("clears the foreign mark when the store holds the assigned login again", async () => {
    const h = await inUse();
    identities.claude = { email: "someone-else@x.com" };
    h.stores.claude.live = claudeBlob("other-person", NEWER);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.state.value.foreign.claude).toBeDefined();
    h.stores.claude.live = claudeBlob("cached");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.state.value.foreign).toEqual({});
  });

  it("before a refresh, uploads a newer login of the tool instead of using the stale token", async () => {
    const calls: unknown[] = [];
    const h = setup({ refresh: async (...args) => (calls.push(args), claudeBlob("fresh")) });
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 2, blob: claudeBlob("stale") };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 2 };
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    h.stores.claude.live = claudeBlob("tool-refreshed", NEWER);
    sock.push({ type: "refresh-now", account: ACC, version: 2, lease_id: "L1" });
    await flush();
    expect(calls).toEqual([]);
    // The lease is answered with the login the tool made, instead of calling the provider with the stale token.
    expect(sock.of("refresh-done")).toEqual([{ type: "refresh-done", lease_id: "L1", base_version: 2, blob: claudeBlob("tool-refreshed", NEWER) }]);
    expect(sock.of("refresh-failed")).toEqual([]);
    expect(sock.of("upload")).toEqual([]);
  });

  it("before a refresh, uses the cached login when the store holds nothing newer", async () => {
    const calls: unknown[] = [];
    const h = setup({ refresh: async (...args) => (calls.push(args), claudeBlob("fresh")) });
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 2, blob: claudeBlob("cached") };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 2 };
    const sock = await h.connect();
    sock.push({ type: "refresh-now", account: ACC, version: 2, lease_id: "L1" });
    await flush();
    expect(calls).toHaveLength(1);
    expect(sock.of("refresh-done")).toHaveLength(1);
  });
});

describe("one pending result per account", () => {
  const NEWER = 1_950_000_000_000;
  const lease = (id: string) => ({ type: "refresh-now", account: ACC, version: 2, lease_id: id });

  async function pending() {
    const calls: string[] = [];
    const h = setup({ refresh: async () => (calls.push("refresh"), claudeBlob("fresh")) });
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 2, blob: claudeBlob("cached") };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 2 };
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    sock.push(lease("L1"));
    await flush();
    return { ...h, sock, calls };
  }

  it("does not add a store upload while the result of a refresh waits for its ack, and the ack confirms that one", async () => {
    const h = await pending();
    expect(h.state.value.journal).toHaveLength(1);
    h.stores.claude.live = claudeBlob("tool-refreshed", NEWER);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sock.of("upload")).toEqual([]);
    expect(h.state.value.journal).toHaveLength(1);
    h.sock.push({ type: "ack", account: ACC, version: 3 });
    await flush();
    // The ack confirmed the refresh result; the login the tool made is then uploaded with the new version.
    expect(h.state.value.accounts[ACC]!.blob).toEqual(claudeBlob("fresh"));
    expect(h.sock.of("upload")).toEqual([{ type: "upload", account: ACC, base_version: 3, blob: claudeBlob("tool-refreshed", NEWER) }]);
    expect(h.state.value.journal).toHaveLength(1);
    h.sock.push({ type: "ack", account: ACC, version: 4 });
    await flush();
    expect(h.state.value.journal).toEqual([]);
    expect(h.state.value.observed).toEqual({});
  });

  it("does not queue a store upload while a refresh of the account is still calling the provider", async () => {
    let release!: (blob: LoginBlob) => void;
    const h = setup({ refresh: () => new Promise<LoginBlob>((resolve) => (release = resolve)) });
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 2, blob: claudeBlob("cached") };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 2 };
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    sock.push(lease("L1"));
    await flush();
    h.stores.claude.live = claudeBlob("tool-refreshed", NEWER);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sock.of("upload")).toEqual([]);
    release(claudeBlob("fresh"));
    await flush();
    expect(h.state.value.journal).toHaveLength(1);
    expect(sock.of("refresh-done")).toHaveLength(1);
  });

  it("makes a second refresh command wait: no provider call and no second result while the first is unconfirmed", async () => {
    const h = await pending();
    h.sock.push(lease("L2"));
    await flush();
    expect(h.calls).toHaveLength(1);
    expect(h.sock.of("refresh-done")).toHaveLength(1);
    expect(h.state.value.journal).toHaveLength(1);
  });

  it("drops the waiting command when the ack moves the version on, since its lease is dead", async () => {
    const h = await pending();
    h.sock.push(lease("L2"));
    await flush();
    h.sock.push({ type: "ack", account: ACC, version: 3 });
    await flush();
    expect(h.calls).toHaveLength(1);
    expect(h.sock.of("refresh-done")).toHaveLength(1);
    // The dead lease is still answered, once: nothing is left without an end.
    expect(h.sock.of("refresh-failed")).toEqual([{ type: "refresh-failed", lease_id: "L2", reason: "error" }]);
  });

  it("runs the waiting command when the first result was rejected and the version did not move", async () => {
    const h = await pending();
    h.sock.push(lease("L2"));
    await flush();
    h.sock.push({ type: "rejected", account: ACC, reason: "lease_expired" });
    await flush();
    expect(h.sock.of("upload")).toHaveLength(1);
    expect(h.calls).toHaveLength(1);
    h.sock.push({ type: "rejected", account: ACC, reason: "version_conflict", current_version: 2 });
    await flush();
    // The store holds the login that the first command produced, a different pair from the cached one: the second
    // command is answered with it, and the provider is not asked again.
    expect(h.calls).toHaveLength(1);
    expect(h.sock.of("refresh-done").filter((m) => m.lease_id === "L2")).toEqual([{ type: "refresh-done", lease_id: "L2", base_version: 2, blob: claudeBlob("fresh") }]);
    expect(h.state.value.journal.filter((e) => e.leaseId === "L2" || e.id === "L2")).toHaveLength(1);
  });
});

describe("a known account's login found in the store", () => {
  const A = "codex:a@x.com";
  const B = "codex:b@x.com";

  async function twoAccounts() {
    const h = setup();
    h.state.value.accounts[A] = { tool: "codex", email: "a@x.com", version: 4, blob: codexFor("acc-a", "a-old", 1_900_000_000) };
    h.state.value.accounts[B] = { tool: "codex", email: "b@x.com", version: 7, blob: codexFor("acc-b", "b-cached", 1_900_000_000) };
    h.state.value.applied.codex = { account: B, email: "b@x.com", version: 7 };
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    return { ...h, sock };
  }

  it("after a move, uploads the old account's refreshed login for that account, then puts the assigned account back", async () => {
    const h = await twoAccounts();
    const order: string[] = [];
    const write = h.stores.codex.write.bind(h.stores.codex);
    h.stores.codex.write = async (blob) => {
      order.push(`store-write:journal=${h.state.value.journal.map((e) => e.account).join(",")}`);
      await write(blob);
    };
    const refreshedA = codexFor("acc-a", "a-new", 1_950_000_000);
    h.stores.codex.live = refreshedA;
    identities.codex = { id: "acc-a" };
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sock.of("upload")).toEqual([{ type: "upload", account: A, base_version: 4, blob: refreshedA }]);
    expect(h.state.value.journal).toMatchObject([{ account: A, kind: "upload", baseVersion: 4 }]);
    expect(h.stores.codex.writes).toEqual([codexFor("acc-b", "b-cached", 1_900_000_000)]);
    // The upload is journalled before the store is overwritten, so the rotated tokens cannot be lost.
    expect(order).toEqual([`store-write:journal=${A}`]);
    expect(h.state.value.foreign).toEqual({});
    expect(h.state.value.applied.codex).toMatchObject({ account: B });
    h.sock.push({ type: "ack", account: A, version: 5 });
    await flush();
    expect(h.state.value.accounts[A]).toMatchObject({ version: 5, blob: refreshedA });
    expect(h.state.value.accounts[B]!.version).toBe(7);
  });

  it("leaves a login of an unknown account alone: no upload, no overwrite, foreign", async () => {
    const h = await twoAccounts();
    h.stores.codex.live = codexFor("acc-zzz", "stranger", 1_950_000_000);
    identities.codex = { id: "acc-zzz" };
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sock.of("upload")).toEqual([]);
    expect(h.stores.codex.writes).toEqual([]);
    expect(h.state.value.foreign).toEqual({ codex: { account: B, reason: "mismatch" } });
  });

  it("does not overwrite the store while that account already has a result waiting for its ack", async () => {
    const h = await twoAccounts();
    h.state.value.journal.push({ id: "x", kind: "upload", account: A, baseVersion: 4, blob: codexFor("acc-a", "a-pending", 1_940_000_000) });
    h.stores.codex.live = codexFor("acc-a", "a-new", 1_950_000_000);
    identities.codex = { id: "acc-a" };
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sock.of("upload")).toEqual([]);
    expect(h.stores.codex.writes).toEqual([]);
  });

  it("does not treat a Claude login as a known account's: the identity file can lag a move", async () => {
    const h = setup();
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 2, blob: claudeBlob("a-old") };
    h.state.value.accounts[ACC2] = { tool: "claude", email: "b@x.com", version: 3, blob: claudeBlob("b-cached") };
    h.state.value.applied.claude = { account: ACC2, email: "b@x.com", version: 3 };
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    identities.claude = { email: "a@x.com" };
    h.stores.claude.live = claudeBlob("b-refreshed-by-tool", 1_950_000_000_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sock.of("upload")).toEqual([]);
    expect(h.state.value.foreign.claude?.reason).toBe("mismatch");
  });
});

describe("a known account's newer login is protected before any store write", () => {
  const A = "codex:a@x.com";
  const B = "codex:b@x.com";
  const A2 = () => codexFor("acc-a", "a2-by-old-process", 1_960_000_000);

  /** A has a result waiting for its ack (A1); B is assigned; an old process wrote a newer A2 into the store. */
  async function scenario(over: Parameters<typeof setup>[0] = {}) {
    const h = setup(over);
    h.state.value.accounts[A] = { tool: "codex", email: "a@x.com", version: 4, blob: codexFor("acc-a", "a-old", 1_900_000_000) };
    h.state.value.accounts[B] = { tool: "codex", email: "b@x.com", version: 7, blob: codexFor("acc-b", "b-cached", 1_900_000_000) };
    h.state.value.applied.codex = { account: B, email: "b@x.com", version: 7 };
    h.state.value.journal.push({ id: "A1", kind: "upload", account: A, baseVersion: 4, blob: codexFor("acc-a", "a1", 1_940_000_000) });
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    sock.sent.length = 0;
    identities.codex = { id: "acc-a" };
    h.stores.codex.live = A2();
    return { ...h, sock };
  }

  it("a refresh of the assigned account records A2 before it writes its result over the store", async () => {
    const h = await scenario({ refresh: async () => codexFor("acc-b", "b-fresh", 1_970_000_000) });
    const atWrite: unknown[] = [];
    const write = h.stores.codex.write.bind(h.stores.codex);
    h.stores.codex.write = async (blob) => {
      atWrite.push(JSON.stringify(h.state.value.observed[A]?.variants.at(-1)?.blob ?? null));
      await write(blob);
    };
    h.sock.push({ type: "refresh-now", account: B, version: 7, lease_id: "LB" });
    await flush();
    // The observed login is on disk when the store is written.
    expect(atWrite).toEqual([JSON.stringify(A2())]);
    expect(h.stores.codex.writes).toEqual([codexFor("acc-b", "b-fresh", 1_970_000_000)]);
    expect(h.state.value.observed[A]).toMatchObject({ tool: "codex", variants: [{ blob: A2() }] });
    // A has a result waiting, so nothing is uploaded for it yet.
    expect(h.sock.of("upload")).toEqual([]);
  });

  it("uploads the observed login for A once the pending result is acked, with the version the ack made current, and keeps it until Core accepts it", async () => {
    const h = await scenario({ refresh: async () => codexFor("acc-b", "b-fresh", 1_970_000_000) });
    h.sock.push({ type: "refresh-now", account: B, version: 7, lease_id: "LB" });
    await flush();
    h.sock.push({ type: "ack", account: A, version: 5 });
    await flush();
    expect(h.sock.of("upload")).toEqual([{ type: "upload", account: A, base_version: 5, blob: A2() }]);
    expect(h.state.value.observed[A]).toMatchObject({ variants: [{ blob: A2() }] });
    expect(h.state.value.journal.filter((e) => e.account === A)).toHaveLength(1);
    h.sock.push({ type: "ack", account: A, version: 6 });
    await flush();
    expect(h.state.value.observed[A]).toBeUndefined();
    expect(h.state.value.journal.filter((e) => e.account === A)).toEqual([]);
  });

  describe("a version conflict", () => {
    it("keeps the observed login and uploads it only after Core's current version is known", async () => {
      const h = await scenario();
      h.sock.push({ type: "refresh-now", account: B, version: 7, lease_id: "LB" });
      await flush();
      expect(h.state.value.observed[A]).toBeDefined();
      h.sock.sent.length = 0;
      h.sock.push({ type: "rejected", account: A, reason: "version_conflict", current_version: 5 });
      await flush();
      // Core's version 5 has not arrived: nothing is uploaded with the stale version 4.
      expect(h.sock.of("upload")).toEqual([]);
      expect(h.state.value.observed[A]).toMatchObject({ variants: [{ blob: A2() }] });
      expect(h.sock.last("sync")).toEqual({ type: "sync", versions: { [A]: 4 } });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(h.sock.of("upload")).toEqual([]);
      h.sock.push({ type: "login", account: A, version: 5, blob: codexFor("acc-a", "core-v5", 1_920_000_000) });
      await flush();
      expect(h.sock.of("upload")).toEqual([{ type: "upload", account: A, base_version: 5, blob: A2() }]);
      expect(h.state.value.observed[A]).toBeDefined();
    });

    it("drops it when the login Core holds has the identical refresh token", async () => {
      const h = await scenario();
      h.sock.push({ type: "refresh-now", account: B, version: 7, lease_id: "LB" });
      await flush();
      h.sock.push({ type: "rejected", account: A, reason: "version_conflict", current_version: 5 });
      await flush();
      h.sock.push({ type: "login", account: A, version: 5, blob: A2() });
      await flush();
      expect(h.sock.of("upload")).toEqual([]);
      expect(h.state.value.observed[A]).toBeUndefined();
    });

    it("does not drop it for a later expiry alone: another refresh token is another token", async () => {
      const h = await scenario();
      h.sock.push({ type: "refresh-now", account: B, version: 7, lease_id: "LB" });
      await flush();
      h.sock.push({ type: "rejected", account: A, reason: "version_conflict", current_version: 5 });
      await flush();
      h.sock.push({ type: "login", account: A, version: 5, blob: codexFor("acc-a", "core-newer-expiry", 1_990_000_000) });
      await flush();
      expect(h.sock.of("upload")).toEqual([{ type: "upload", account: A, base_version: 5, blob: A2() }]);
      expect(h.state.value.observed[A]).toBeDefined();
    });

    it("does not drop it for an equal expiry either", async () => {
      const h = await scenario();
      h.sock.push({ type: "refresh-now", account: B, version: 7, lease_id: "LB" });
      await flush();
      h.sock.push({ type: "rejected", account: A, reason: "version_conflict", current_version: 5 });
      await flush();
      h.sock.push({ type: "login", account: A, version: 5, blob: codexFor("acc-a", "same-expiry-other-token", 1_960_000_000) });
      await flush();
      expect(h.sock.of("upload")).toHaveLength(1);
      expect(h.state.value.observed[A]).toBeDefined();
    });
  });

  it("after a reconnect waits for the sync reply before it uploads, and then uses the version that arrived", async () => {
    const h = await scenario();
    h.sock.push({ type: "refresh-now", account: B, version: 7, lease_id: "LB" });
    await flush();
    // The waiting result is acked while connected; the observed login is uploaded, then the link drops.
    h.state.value.journal = [];
    h.sock.emit("close", 1006);
    await vi.advanceTimersByTimeAsync(1_100);
    const second = h.sockets.at(-1)!;
    second.open();
    await flush();
    expect(second.of("upload")).toEqual([]);
    second.push({ type: "login", account: A, version: 6, blob: codexFor("acc-a", "core-v6", 1_920_000_000) });
    await flush();
    expect(second.of("upload")).toEqual([]);
    second.push({ type: "current-result", accounts: {}, request_id: (second.last("current") as { request_id: string }).request_id });
    await flush();
    expect(second.of("upload")).toEqual([{ type: "upload", account: A, base_version: 6, blob: A2() }]);
  });

  it("drains an observed login on the 60 s pass, so nothing stays stuck", async () => {
    const h = await scenario();
    h.state.value.journal = [];
    h.state.value.observed[A] = { tool: "codex", variants: [{ blob: A2() }] };
    h.stores.codex.live = codexFor("acc-b", "b-cached", 1_900_000_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sock.of("upload")).toEqual([{ type: "upload", account: A, base_version: 4, blob: A2() }]);
  });

  it("stops after a few refusals that are not a version conflict, and keeps the login on disk", async () => {
    const h = await scenario();
    h.state.value.journal = [];
    h.state.value.observed[A] = { tool: "codex", variants: [{ blob: A2() }] };
    h.stores.codex.live = codexFor("acc-b", "b-cached", 1_900_000_000);
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(60_000);
      h.sock.push({ type: "rejected", account: A, reason: "needs_new_login" });
      await flush();
    }
    expect(h.sock.of("upload").length).toBeLessThanOrEqual(5);
    expect(h.state.value.observed[A]).toBeDefined();
  });

  it("an account move (use) protects the old account's newer login before it replaces the store", async () => {
    const h = await scenario();
    h.state.value.accounts["codex:c@x.com"] = { tool: "codex", email: "c@x.com", version: 1, blob: codexFor("acc-c", "c", 1_900_000_000) };
    h.sock.push({ type: "use", tool: "codex", account: "codex:c@x.com", email: "c@x.com", version: 1, delivery_id: "d1" });
    await flush();
    expect(h.state.value.observed[A]).toMatchObject({ variants: [{ blob: A2() }] });
    expect(h.stores.codex.writes).toEqual([codexFor("acc-c", "c", 1_900_000_000)]);
  });

  it("a push of the assigned account's login protects it too", async () => {
    const h = await scenario();
    h.sock.push({ type: "login", account: B, version: 8, blob: codexFor("acc-b", "b-v8", 1_950_000_000) });
    await flush();
    expect(h.state.value.observed[A]).toMatchObject({ variants: [{ blob: A2() }] });
    expect(h.stores.codex.writes).toEqual([codexFor("acc-b", "b-v8", 1_950_000_000)]);
  });

  it("a retry of a failed write protects it as well", async () => {
    const h = await scenario();
    h.state.value.needsApply.codex = { account: B };
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.state.value.observed[A]).toMatchObject({ variants: [{ blob: A2() }] });
    expect(h.stores.codex.writes).toEqual([codexFor("acc-b", "b-cached", 1_900_000_000)]);
  });

  it("flushes a record of the refreshed account when its provider call fails", async () => {
    let fail!: () => void;
    const h = await scenario({ refresh: () => new Promise<LoginBlob>((_resolve, reject) => (fail = () => reject(new Error("network")))) });
    h.state.value.journal = [];
    h.sock.push({ type: "refresh-now", account: B, version: 7, lease_id: "LB" });
    await flush();
    h.sock.sent.length = 0;
    // While B's provider call runs, the tool refreshes B itself: the login is recorded, not queued.
    identities.codex = { id: "acc-b" };
    h.stores.codex.live = codexFor("acc-b", "b-by-tool", 1_980_000_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.state.value.observed[B]).toBeDefined();
    expect(h.sock.of("upload")).toEqual([]);
    fail();
    await flush();
    expect(h.sock.of("refresh-failed")).toHaveLength(1);
    expect(h.sock.of("upload")).toEqual([{ type: "upload", account: B, base_version: 7, blob: codexFor("acc-b", "b-by-tool", 1_980_000_000) }]);
  });

  it("the direct path keeps the token too: a version conflict does not lose it", async () => {
    const h = await scenario();
    h.state.value.journal = [];
    h.sock.push({ type: "login", account: B, version: 8, blob: codexFor("acc-b", "b-v8", 1_950_000_000) });
    await flush();
    expect(h.sock.of("upload")).toEqual([{ type: "upload", account: A, base_version: 4, blob: A2() }]);
    h.sock.sent.length = 0;
    h.sock.push({ type: "rejected", account: A, reason: "version_conflict", current_version: 5 });
    await flush();
    expect(h.state.value.journal.filter((e) => e.account === A)).toEqual([]);
    expect(h.state.value.observed[A]).toMatchObject({ variants: [{ blob: A2() }] });
    expect(h.sock.of("upload")).toEqual([]);
    h.sock.push({ type: "login", account: A, version: 5, blob: codexFor("acc-a", "core-v5", 1_920_000_000) });
    await flush();
    expect(h.sock.of("upload")).toEqual([{ type: "upload", account: A, base_version: 5, blob: A2() }]);
    h.sock.push({ type: "ack", account: A, version: 6 });
    await flush();
    expect(h.state.value.observed[A]).toBeUndefined();
    expect(h.state.value.accounts[A]).toMatchObject({ version: 6, blob: A2() });
  });

  it("uploads at once, not later, when the account has nothing waiting", async () => {
    const h = await scenario();
    h.state.value.journal = [];
    h.sock.push({ type: "login", account: B, version: 8, blob: codexFor("acc-b", "b-v8", 1_950_000_000) });
    await flush();
    expect(h.sock.of("upload")).toEqual([{ type: "upload", account: A, base_version: 4, blob: A2() }]);
    // Even the direct path keeps the token on disk until Core accepts it.
    expect(h.state.value.observed[A]).toMatchObject({ variants: [{ blob: A2() }] });
  });

  it("does not record a login that is the very pair Core's copy holds", async () => {
    const h = await scenario();
    h.stores.codex.live = codexFor("acc-a", "a-old", 1_900_000_000);
    h.sock.push({ type: "login", account: B, version: 8, blob: codexFor("acc-b", "b-v8", 1_950_000_000) });
    await flush();
    expect(h.state.value.observed).toEqual({});
  });
});

describe("a login is the pair (access token, refresh token)", () => {
  const A = "codex:a@x.com";
  const B = "codex:b@x.com";
  const E = 1_960_000_000;

  async function scenario() {
    const h = setup();
    h.state.value.accounts[A] = { tool: "codex", email: "a@x.com", version: 4, blob: codexFor("acc-a", "a-old", 1_900_000_000) };
    h.state.value.accounts[B] = { tool: "codex", email: "b@x.com", version: 7, blob: codexFor("acc-b", "b-cached", 1_900_000_000) };
    h.state.value.applied.codex = { account: B, email: "b@x.com", version: 7 };
    h.state.value.journal.push({ id: "A1", kind: "upload", account: A, baseVersion: 4, blob: codexFor("acc-a", "a1", 1_940_000_000) });
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    sock.sent.length = 0;
    identities.codex = { id: "acc-a" };
    return { ...h, sock };
  }

  it("keeps every distinct variant in arrival order, even when they end together, and uploads the newest first", async () => {
    const h = await scenario();
    h.stores.codex.live = codexFor("acc-a", "a2", E);
    await vi.advanceTimersByTimeAsync(60_000);
    h.stores.codex.live = codexFor("acc-a", "a3", E);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.state.value.observed[A]!.variants.map((v) => (v.blob.tokens as { refresh_token: string }).refresh_token)).toEqual(["r-a2", "r-a3"]);
    expect(h.sock.of("upload")).toEqual([]);
    h.sock.push({ type: "ack", account: A, version: 5 });
    await flush();
    expect(h.sock.of("upload")).toEqual([{ type: "upload", account: A, base_version: 5, blob: codexFor("acc-a", "a3", E) }]);
  });

  it("drops older variants only when Core acks a newer one", async () => {
    const h = await scenario();
    for (const tag of ["a2", "a3", "a4"]) {
      h.stores.codex.live = codexFor("acc-a", tag, E);
      await vi.advanceTimersByTimeAsync(60_000);
    }
    h.sock.push({ type: "ack", account: A, version: 5 });
    await flush();
    // a4, the newest, is on its way; a2 and a3 wait until it is acked.
    expect(h.sock.last("upload")).toMatchObject({ blob: codexFor("acc-a", "a4", E) });
    expect(h.state.value.observed[A]!.variants).toHaveLength(3);
    h.sock.push({ type: "ack", account: A, version: 6 });
    await flush();
    expect(h.state.value.observed[A]).toBeUndefined();
  });

  it("a variant that arrives after the upload started stays, and goes next", async () => {
    const h = await scenario();
    h.stores.codex.live = codexFor("acc-a", "a2", E);
    await vi.advanceTimersByTimeAsync(60_000);
    h.sock.push({ type: "ack", account: A, version: 5 });
    await flush();
    expect(h.sock.last("upload")).toMatchObject({ blob: codexFor("acc-a", "a2", E) });
    h.stores.codex.live = codexFor("acc-a", "a3", E);
    await vi.advanceTimersByTimeAsync(60_000);
    h.sock.push({ type: "ack", account: A, version: 6 });
    await flush();
    expect(h.state.value.observed[A]!.variants).toHaveLength(1);
    expect(h.sock.last("upload")).toMatchObject({ base_version: 6, blob: codexFor("acc-a", "a3", E) });
  });

  describe("agy: Google keeps the refresh token, so a new access token is a new login", () => {
    const G = "agy:g@x.com";
    const agyLogin = (access: string, expiry = "2027-01-01T00:00:00Z") => ({
      token: { access_token: access, token_type: "Bearer", refresh_token: "same-refresh", expiry },
      auth_method: "consumer",
      id_token_email: "g@x.com",
    });

    async function agyScenario(over: Parameters<typeof setup>[0] = {}) {
      const h = setup(over);
      h.state.value.accounts[G] = { tool: "agy", email: "g@x.com", version: 3, blob: agyLogin("ya29.cached") };
      h.state.value.applied.agy = { account: G, email: "g@x.com", version: 3 };
      const sock = await h.connect();
      sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
      await flush();
      sock.sent.length = 0;
      identities.agy = { email: "g@x.com" };
      return { ...h, sock };
    }

    it("the watch keeps and uploads a self-refreshed login with the same refresh token", async () => {
      const h = await agyScenario();
      h.stores.agy.live = agyLogin("ya29.refreshed-by-agy");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.sock.of("upload")).toEqual([{ type: "upload", account: G, base_version: 3, blob: agyLogin("ya29.refreshed-by-agy") }]);
      expect(h.state.value.observed[G]).toBeDefined();
    });

    it("keeps an observed agy login whose refresh token Core already holds, because the access token differs", async () => {
      const h = await agyScenario();
      h.state.value.observed[G] = { tool: "agy", variants: [{ blob: agyLogin("ya29.other") }] };
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.sock.of("upload")).toEqual([{ type: "upload", account: G, base_version: 3, blob: agyLogin("ya29.other") }]);
    });

    it("a refresh-now ends with exactly one refresh-done, with the self-refreshed login, and no provider call", async () => {
      const calls: unknown[] = [];
      const h = await agyScenario({ refresh: async (...args) => (calls.push(args), agyLogin("ya29.from-provider")) });
      h.stores.agy.live = agyLogin("ya29.refreshed-by-agy");
      h.sock.push({ type: "refresh-now", account: G, version: 3, lease_id: "LG" });
      await flush();
      expect(calls).toEqual([]);
      expect(h.sock.of("refresh-done")).toEqual([{ type: "refresh-done", lease_id: "LG", base_version: 3, blob: agyLogin("ya29.refreshed-by-agy") }]);
      expect(h.sock.of("refresh-failed")).toEqual([]);
      h.sock.push({ type: "ack", account: G, version: 4 });
      await flush();
      expect(h.state.value.observed[G]).toBeUndefined();
      expect(h.state.value.journal).toEqual([]);
    });
  });

  describe("every refresh-now ends with exactly one refresh-done or refresh-failed", () => {
    const ends = (sock: { sent: Record<string, unknown>[] }, lease: string) =>
      sock.sent.filter((m) => (m.type === "refresh-done" || m.type === "refresh-failed") && m.lease_id === lease).length;

    it("when the plugin holds a newer observed login, it answers with that login instead of calling the provider", async () => {
      const calls: unknown[] = [];
      const h = setup({ refresh: async (...args) => (calls.push(args), codexFor("acc-b", "from-provider", E)) });
      h.state.value.accounts[B] = { tool: "codex", email: "b@x.com", version: 7, blob: codexFor("acc-b", "b-cached", 1_900_000_000) };
      h.state.value.applied.codex = { account: B, email: "b@x.com", version: 7 };
      const sock = await h.connect();
      sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
      await flush();
      // Found after the sync (a variant that is not on its way yet).
      h.state.value.observed[B] = { tool: "codex", variants: [{ blob: codexFor("acc-b", "b-seen", E) }] };
      sock.sent.length = 0;
      sock.push({ type: "refresh-now", account: B, version: 7, lease_id: "LB" });
      await flush();
      expect(calls).toEqual([]);
      expect(sock.of("refresh-done")).toEqual([{ type: "refresh-done", lease_id: "LB", base_version: 7, blob: codexFor("acc-b", "b-seen", E) }]);
      expect(ends(sock, "LB")).toBe(1);
    });

    it("when the account's login is not held and Core says it needs a new login, the waiting command is failed", async () => {
      const h = setup();
      const sock = await h.connect();
      sock.push({ type: "refresh-now", account: "codex:z@x.com", version: 2, lease_id: "LZ" });
      await flush();
      expect(ends(sock, "LZ")).toBe(0);
      sock.push({ type: "account-state", account: "codex:z@x.com", state: "needs_login" });
      await flush();
      expect(sock.of("refresh-failed")).toEqual([{ type: "refresh-failed", lease_id: "LZ", reason: "error" }]);
      expect(ends(sock, "LZ")).toBe(1);
    });

    it("a normal refresh, a failing one and a deferred one each end once", async () => {
      const h = setup({ refresh: async () => { throw new Error("network"); } });
      h.state.value.accounts[B] = { tool: "codex", email: "b@x.com", version: 7, blob: codexFor("acc-b", "b-cached", 1_900_000_000) };
      h.state.value.applied.codex = { account: B, email: "b@x.com", version: 7 };
      const sock = await h.connect();
      sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
      await flush();
      sock.push({ type: "refresh-now", account: B, version: 7, lease_id: "L1" });
      await flush();
      expect(ends(sock, "L1")).toBe(1);
      expect(sock.of("refresh-failed")).toHaveLength(1);
    });
  });
});

describe("a store write that failed", () => {
  it("is not acked, is remembered, and is retried until it works, then acked", async () => {
    const h = setup();
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 2, blob: claudeBlob("old") };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 2 };
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    h.stores.claude.failWrite = true;
    sock.push({ type: "login", account: ACC, version: 3, blob: claudeBlob("new") });
    await flush();
    expect(sock.of("ack")).toEqual([]);
    expect(h.state.value.needsApply).toEqual({ claude: { account: ACC } });
    expect(h.state.value.applied.claude).toMatchObject({ version: 2 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sock.of("ack")).toEqual([]);
    h.stores.claude.failWrite = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.stores.claude.writes).toEqual([claudeBlob("new")]);
    expect(sock.last("ack")).toEqual({ type: "ack", account: ACC, version: 3 });
    expect(h.state.value.needsApply).toEqual({});
    expect(h.state.value.applied.claude).toMatchObject({ version: 3 });
  });

  it("retries with the newest login it holds, not the version that failed", async () => {
    const h = setup();
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 2, blob: claudeBlob("old") };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 2 };
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    h.stores.claude.failWrite = true;
    sock.push({ type: "login", account: ACC, version: 3, blob: claudeBlob("v3") });
    await flush();
    sock.push({ type: "login", account: ACC, version: 4, blob: claudeBlob("v4") });
    await flush();
    h.stores.claude.failWrite = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.stores.claude.writes).toEqual([claudeBlob("v4")]);
    expect(sock.last("ack")).toEqual({ type: "ack", account: ACC, version: 4 });
  });

  it("does not look at a store that still has to be written", async () => {
    const h = setup();
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 2, blob: claudeBlob("old") };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 2 };
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    h.stores.claude.failWrite = true;
    sock.push({ type: "login", account: ACC, version: 3, blob: claudeBlob("new") });
    await flush();
    h.stores.claude.live = claudeBlob("old", 1_990_000_000_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sock.of("upload")).toEqual([]);
  });
});

describe("account needing a login", () => {
  it("records it and fails a waiting move", async () => {
    const h = setup();
    const sock = await h.connect();
    sock.push({ type: "use", tool: "claude", account: ACC, email: "a@x.com", version: 2, delivery_id: "d-9" });
    await flush();
    sock.push({ type: "account-state", account: ACC, state: "needs_login" });
    await flush();
    expect(h.state.value.needsLogin).toContain(ACC);
    expect(sock.of("ack").filter((a) => a.delivery_id)).toEqual([]);
  });
});

describe("logout and revoke", () => {
  it("closes the channel before it clears, so a push cannot put a login back", async () => {
    const h = setup();
    const sock = await h.connect();
    await h.sync.wipe();
    expect(sock.closed).toBe(true);
    sock.push({ type: "login", account: ACC, version: 1, blob: claudeBlob("late") });
    await flush();
    expect(h.state.value).toEqual(emptyState());
    expect(h.stores.claude.writes).toEqual([]);
    expect(h.sync.state()).toBe("off");
  });

  it("does not journal a refresh that finishes after the wipe, and does not send its result", async () => {
    let release!: (blob: LoginBlob) => void;
    const h = setup({ refresh: () => new Promise<LoginBlob>((resolve) => (release = resolve)) });
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 2, blob: claudeBlob("old") };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 2 };
    const sock = await h.connect();
    sock.push({ type: "refresh-now", account: ACC, version: 2, lease_id: "L1" });
    await flush();
    await h.sync.wipe();
    release(claudeBlob("fresh"));
    await flush();
    expect(h.state.value).toEqual(emptyState());
    expect(sock.of("refresh-done")).toEqual([]);
    expect(h.stores.claude.writes).toEqual([]);
  });

  it("connects again after a revoke once a new login starts it", async () => {
    const h = setup();
    const first = await h.connect();
    first.emit("close", 4403);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sockets).toHaveLength(1);
    h.sync.start();
    await flush();
    expect(h.sockets).toHaveLength(2);
  });

  it("drops an open that was waiting on connect across a stop and a start", async () => {
    const h = setup();
    h.sync.start();
    h.sync.stop();
    h.sync.start();
    await flush();
    expect(h.sockets).toHaveLength(1);
  });

  it("connects again after a logout once a new login starts it", async () => {
    const h = setup();
    await h.connect();
    await h.sync.wipe();
    h.sync.start();
    await flush();
    expect(h.sockets).toHaveLength(2);
  });
});

describe("logout", () => {
  it("wipes the held logins, the journal and the backups", async () => {
    const h = setup();
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 1, blob: claudeBlob("a") };
    h.state.value.journal.push({ id: "L9", kind: "refresh", account: ACC, baseVersion: 1, leaseId: "L9", blob: claudeBlob("a") });
    await h.connect();
    await h.sync.wipe();
    expect(h.state.value).toEqual(emptyState());
  });
});

describe("superseded pairs are remembered, so an old pair is never learned again as new", () => {
  const A = "codex:a@x.com";
  const B = "codex:b@x.com";
  const E = 1_960_000_000;
  const fp = (blob: LoginBlob) => pairFingerprint("codex", blob);
  const fps = (list: { fingerprint: string }[] | undefined) => (list ?? []).map((e) => e.fingerprint);
  const a = (tag: string) => codexFor("acc-a", tag, E);

  async function base(extra: (h: ReturnType<typeof setup>) => void = () => {}) {
    const h = setup();
    h.state.value.accounts[A] = { tool: "codex", email: "a@x.com", version: 4, blob: codexFor("acc-a", "a-old", 1_900_000_000) };
    h.state.value.accounts[B] = { tool: "codex", email: "b@x.com", version: 7, blob: codexFor("acc-b", "b-cached", 1_900_000_000) };
    h.state.value.applied.codex = { account: B, email: "b@x.com", version: 7 };
    extra(h);
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    sock.sent.length = 0;
    identities.codex = { id: "acc-a" };
    return { ...h, sock };
  }

  describe("when Core is seen holding a later-arrived variant", () => {
    it("drops it and every variant that arrived before it, and uploads none of them", async () => {
      const h = await base();
      h.state.value.observed[A] = { tool: "codex", variants: [{ blob: a("a1") }, { blob: a("a2") }] };
      h.sock.push({ type: "login", account: A, version: 5, blob: a("a2") });
      await flush();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(h.sock.of("upload")).toEqual([]);
      expect(h.state.value.observed[A]).toBeUndefined();
      expect(fps(h.state.value.superseded[A])).toContain(fp(a("a1")));
      expect(fps(h.state.value.superseded[A])).toContain(fp(codexFor("acc-a", "a-old", 1_900_000_000)));
    });

    it("keeps a variant that arrived after the one Core holds, and uploads it with the version Core has", async () => {
      const h = await base();
      h.state.value.observed[A] = { tool: "codex", variants: [{ blob: a("a1") }, { blob: a("a2") }, { blob: a("a3") }] };
      h.sock.push({ type: "login", account: A, version: 5, blob: a("a2") });
      await flush();
      expect(h.sock.of("upload")).toEqual([{ type: "upload", account: A, base_version: 5, blob: a("a3") }]);
      expect(h.state.value.observed[A]!.variants.map((v) => fp(v.blob))).toEqual([fp(a("a3"))]);
    });

    it("does so when the sync reply after a reconnect brings that login, too", async () => {
      const h = await base();
      h.state.value.observed[A] = { tool: "codex", variants: [{ blob: a("a1") }, { blob: a("a2") }] };
      h.sock.emit("close", 1006);
      await vi.advanceTimersByTimeAsync(1_100);
      const second = h.sockets.at(-1)!;
      second.open();
      await flush();
      second.push({ type: "login", account: A, version: 5, blob: a("a2") });
      await flush();
      second.push({ type: "current-result", accounts: {}, request_id: (second.last("current") as { request_id: string }).request_id });
      await flush();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(second.of("upload")).toEqual([]);
      expect(h.state.value.observed[A]).toBeUndefined();
    });
  });

  describe("a pair that is superseded is never a new login", () => {
    it("is not recorded when it shows up in the store again", async () => {
      const h = await base();
      h.state.value.superseded[A] = [{ fingerprint: fp(a("dead")), at: Date.now() }];
      h.stores.codex.live = a("dead");
      await vi.advanceTimersByTimeAsync(120_000);
      expect(h.sock.of("upload")).toEqual([]);
      expect(h.state.value.observed).toEqual({});
    });

    it("is replaced in the store by the assigned account's current login, not uploaded", async () => {
      const h = setup();
      h.state.value.accounts[A] = { tool: "codex", email: "a@x.com", version: 4, blob: a("a-current") };
      h.state.value.applied.codex = { account: A, email: "a@x.com", version: 4 };
      h.state.value.superseded[A] = [{ fingerprint: fp(a("a-dead")), at: Date.now() }];
      const sock = await h.connect();
      sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
      await flush();
      identities.codex = { id: "acc-a" };
      h.stores.codex.live = a("a-dead");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sock.of("upload")).toEqual([]);
      expect(h.stores.codex.writes).toEqual([a("a-current")]);
    });

    it("is not offered to a refresh command as a newer login", async () => {
      const calls: unknown[] = [];
      const h = await base();
      h.state.value.superseded[B] = [{ fingerprint: fp(codexFor("acc-b", "b-dead", E)), at: Date.now() }];
      h.state.value.observed[B] = { tool: "codex", variants: [{ blob: codexFor("acc-b", "b-dead", E) }] };
      h.sock.push({ type: "refresh-now", account: B, version: 7, lease_id: "LB" });
      await flush();
      expect(h.sock.of("refresh-done")[0]?.blob).not.toEqual(codexFor("acc-b", "b-dead", E));
      void calls;
    });

    it("has no count cap: forty replacements keep every one of them", async () => {
      const h = await base();
      for (let v = 5; v < 45; v++) {
        h.sock.push({ type: "login", account: A, version: v, blob: a(`gen-${v}`) });
        await flush();
      }
      const kept = fps(h.state.value.superseded[A]);
      expect(kept).toHaveLength(40);
      expect(kept).toContain(fp(codexFor("acc-a", "a-old", 1_900_000_000)));
      expect(kept).toContain(fp(a("gen-43")));
    });

    it("an old process that rewrites the very first replaced pair after many replacements is still not new", async () => {
      const h = await base();
      for (let v = 5; v < 45; v++) {
        h.sock.push({ type: "login", account: A, version: v, blob: a(`gen-${v}`) });
        await flush();
      }
      h.sock.sent.length = 0;
      h.stores.codex.live = codexFor("acc-a", "a-old", 1_900_000_000);
      h.state.value.applied.codex = { account: A, email: "a@x.com", version: 44 };
      await vi.advanceTimersByTimeAsync(120_000);
      expect(h.sock.of("upload")).toEqual([]);
      expect(h.state.value.observed).toEqual({});
    });

    it("forgets a fingerprint 30 days after it was replaced, and not before", async () => {
      const DAY = 24 * 3600_000;
      const h = await base();
      const now = Date.now();
      h.state.value.superseded[A] = [
        { fingerprint: fp(a("very-old")), at: now - 31 * DAY },
        { fingerprint: fp(a("recent")), at: now - 29 * DAY },
      ];
      h.sock.push({ type: "login", account: A, version: 5, blob: a("gen-5") });
      await flush();
      const kept = fps(h.state.value.superseded[A]);
      expect(kept).not.toContain(fp(a("very-old")));
      expect(kept).toContain(fp(a("recent")));
      expect(kept).toContain(fp(codexFor("acc-a", "a-old", 1_900_000_000)));
    });

    it("also prunes on the 60 s pass, with nothing else happening", async () => {
      const DAY = 24 * 3600_000;
      const h = await base();
      h.state.value.superseded[A] = [{ fingerprint: fp(a("very-old")), at: Date.now() - 31 * DAY }];
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.state.value.superseded[A]).toBeUndefined();
    });
  });

  describe("an ack makes the old cached pair superseded and puts the acked pair in the store", () => {
    it("the assigned account's store gets the acked pair before the watcher can upload the old one", async () => {
      const h = setup();
      const old = a("a-old");
      const fresh = a("a-new");
      h.state.value.accounts[A] = { tool: "codex", email: "a@x.com", version: 4, blob: old };
      h.state.value.applied.codex = { account: A, email: "a@x.com", version: 4 };
      h.state.value.journal.push({ id: "N", kind: "upload", account: A, baseVersion: 4, blob: fresh });
      const sock = await h.connect();
      sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
      await flush();
      sock.sent.length = 0;
      identities.codex = { id: "acc-a" };
      h.stores.codex.live = old;
      sock.push({ type: "ack", account: A, version: 5 });
      await flush();
      expect(h.stores.codex.writes).toEqual([fresh]);
      expect(fps(h.state.value.superseded[A])).toContain(fp(old));
      h.stores.codex.live = old; // the store still shows the old pair, as if the write had not landed
      await vi.advanceTimersByTimeAsync(180_000);
      expect(sock.of("upload")).toEqual([]);
    });

    it("a move to the account while its new login waits writes the newest login, not the cached one", async () => {
      const h = await base();
      const fresh = a("a-new");
      h.state.value.journal.push({ id: "N", kind: "upload", account: A, baseVersion: 4, blob: fresh });
      h.sock.push({ type: "use", tool: "codex", account: A, email: "a@x.com", version: 4, delivery_id: "d9" });
      await flush();
      expect(h.stores.codex.writes.at(-1)).toEqual(fresh);
      h.stores.codex.live = fresh;
      h.sock.push({ type: "ack", account: A, version: 5 });
      await flush();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(h.sock.of("upload")).toEqual([]);
    });
  });
});

describe("every lease ends exactly once, whatever the provider does", () => {
  const lease = (id: string) => ({ type: "refresh-now", account: ACC, version: 2, lease_id: id });
  const endings = (sock: { sent: Record<string, unknown>[] }, id: string) =>
    sock.sent.filter((m) => (m.type === "refresh-done" || m.type === "refresh-failed") && m.lease_id === id).length;

  async function run(outcomes: ("ok" | "fail")[]) {
    const queue = [...outcomes];
    const releases: (() => void)[] = [];
    const h = setup({
      refresh: () =>
        new Promise<LoginBlob>((resolve, reject) => {
          const next = queue.shift() ?? "ok";
          releases.push(() => (next === "ok" ? resolve(claudeBlob(`fresh-${releases.length}`)) : reject(new Error("network"))));
        }),
    });
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 2, blob: claudeBlob("cached") };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 2 };
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    sock.push(lease("L1"));
    await flush();
    sock.push(lease("L2"));
    await flush();
    return { ...h, sock, releases };
  }

  it("L1 fails: the deferred L2 is run, and each lease ends once", async () => {
    const h = await run(["fail", "ok"]);
    h.releases[0]!();
    await flush();
    h.releases[1]?.();
    await flush();
    expect(endings(h.sock, "L1")).toBe(1);
    expect(endings(h.sock, "L2")).toBe(1);
    expect(h.sock.of("refresh-failed").map((m) => m.lease_id)).toEqual(["L1"]);
    expect(h.sock.of("refresh-done").map((m) => m.lease_id)).toEqual(["L2"]);
  });

  it("both fail: each lease ends once, with a refresh-failed", async () => {
    const h = await run(["fail", "fail"]);
    h.releases[0]!();
    await flush();
    h.releases[1]?.();
    await flush();
    expect(endings(h.sock, "L1")).toBe(1);
    expect(endings(h.sock, "L2")).toBe(1);
    expect(h.sock.of("refresh-failed")).toHaveLength(2);
  });

  it("L1 succeeds: the deferred L2 is ended when the ack moves the version on", async () => {
    const h = await run(["ok"]);
    h.releases[0]!();
    await flush();
    expect(endings(h.sock, "L2")).toBe(0);
    h.sock.push({ type: "ack", account: ACC, version: 3 });
    await flush();
    expect(endings(h.sock, "L1")).toBe(1);
    expect(endings(h.sock, "L2")).toBe(1);
  });

  it("L1 succeeds and its result is refused with the version unchanged: L2 runs and ends once", async () => {
    const h = await run(["ok", "ok"]);
    h.releases[0]!();
    await flush();
    h.sock.push({ type: "rejected", account: ACC, reason: "version_conflict", current_version: 2 });
    await flush();
    h.releases[1]?.();
    await flush();
    expect(endings(h.sock, "L1")).toBe(1);
    expect(endings(h.sock, "L2")).toBe(1);
  });
});

describe("pending refresh leases are kept per lease, and each one ends once", () => {
  const lease = (id: string, version = 2) => ({ type: "refresh-now", account: ACC, version, lease_id: id });
  const endings = (sock: { sent: Record<string, unknown>[] }, id: string) =>
    sock.sent.filter((m) => (m.type === "refresh-done" || m.type === "refresh-failed") && m.lease_id === id).length;

  async function inFlight(outcomes: ("ok" | "fail")[]) {
    const queue = [...outcomes];
    const releases: (() => void)[] = [];
    const h = setup({
      refresh: () =>
        new Promise<LoginBlob>((resolve, reject) => {
          const next = queue.shift() ?? "ok";
          releases.push(() => (next === "ok" ? resolve(claudeBlob(`fresh-${releases.length}`)) : reject(new Error("network"))));
        }),
    });
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 2, blob: claudeBlob("cached") };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 2 };
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    sock.push(lease("L1"));
    await flush();
    return { ...h, sock, releases };
  }

  it("L1 in flight, L2 and L3 deferred: L3 supersedes L2, which is ended at once; L1 and L3 end once each", async () => {
    const h = await inFlight(["fail", "ok"]);
    h.sock.push(lease("L2"));
    await flush();
    h.sock.push(lease("L3"));
    await flush();
    expect(h.sock.of("refresh-failed").filter((m) => m.lease_id === "L2")).toEqual([{ type: "refresh-failed", lease_id: "L2", reason: "error" }]);
    h.releases[0]!();
    await flush();
    h.releases[1]?.();
    await flush();
    for (const id of ["L1", "L2", "L3"]) expect(endings(h.sock, id), id).toBe(1);
    expect(h.sock.of("refresh-done").map((m) => m.lease_id)).toEqual(["L3"]);
  });

  it("the same when L1 succeeds: the ack ends the newest waiting lease, nothing is left over", async () => {
    const h = await inFlight(["ok"]);
    h.sock.push(lease("L2"));
    await flush();
    h.sock.push(lease("L3"));
    await flush();
    h.releases[0]!();
    await flush();
    h.sock.push({ type: "ack", account: ACC, version: 3 });
    await flush();
    for (const id of ["L1", "L2", "L3"]) expect(endings(h.sock, id), id).toBe(1);
  });

  it("leases that wait for a login are kept per lease too: a newer one ends the older, and the login runs the newer", async () => {
    const calls: string[] = [];
    const h = setup({ refresh: async () => (calls.push("provider"), claudeBlob("fresh")) });
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 2, blob: claudeBlob("cached") };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 2 };
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    sock.push(lease("W2", 5));
    await flush();
    sock.push(lease("W3", 5));
    await flush();
    expect(sock.of("refresh-failed").map((m) => m.lease_id)).toEqual(["W2"]);
    sock.push({ type: "login", account: ACC, version: 5, blob: claudeBlob("core-v5") });
    await flush();
    expect(calls).toHaveLength(1);
    for (const id of ["W2", "W3"]) expect(endings(sock, id), id).toBe(1);
  });
});

describe("a login whose access token has ended is never sent and never kept as new", () => {
  const A = "codex:a@x.com";
  const B = "codex:b@x.com";
  const DAY = 24 * 3600_000;
  const past = Math.floor((T0 - DAY) / 1000);
  const live = Math.floor((T0 + 8 * 3600_000) / 1000);

  async function base() {
    const h = setup();
    h.state.value.accounts[A] = { tool: "codex", email: "a@x.com", version: 4, blob: codexFor("acc-a", "a-current", live) };
    h.state.value.accounts[B] = { tool: "codex", email: "b@x.com", version: 7, blob: codexFor("acc-b", "b-cached", live) };
    h.state.value.applied.codex = { account: B, email: "b@x.com", version: 7 };
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    sock.sent.length = 0;
    return { ...h, sock };
  }

  it("a restored backup of the assigned account in the store is replaced by the current login, not uploaded", async () => {
    const h = await base();
    identities.codex = { id: "acc-b" };
    h.stores.codex.live = codexFor("acc-b", "b-old-backup", past);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sock.of("upload")).toEqual([]);
    expect(h.state.value.observed).toEqual({});
    expect(h.stores.codex.writes.at(-1)).toEqual(codexFor("acc-b", "b-cached", live));
    const text = h.logs.join("\n");
    expect(text).toContain("stale");
    expect(text).toContain(B);
    expect(text).not.toContain("b-old-backup");
  });

  it("a restored backup of another known account is not uploaded, and the assigned account is put back", async () => {
    const h = await base();
    identities.codex = { id: "acc-a" };
    h.stores.codex.live = codexFor("acc-a", "a-old-backup", past);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sock.of("upload")).toEqual([]);
    expect(h.state.value.observed).toEqual({});
    expect(h.stores.codex.writes.at(-1)).toEqual(codexFor("acc-b", "b-cached", live));
  });

  it("is not recorded after the 30-day memory of replaced logins has forgotten it", async () => {
    const h = await base();
    identities.codex = { id: "acc-a" };
    h.state.value.superseded = {};
    h.stores.codex.live = codexFor("acc-a", "a-from-a-year-ago", past - 300 * DAY / 1000);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(h.sock.of("upload")).toEqual([]);
    expect(h.state.value.observed).toEqual({});
  });

  const refreshWith = (calls: LoginBlob[], answer: (blob: LoginBlob) => LoginBlob | Error) => async (_tool: Tool, blob: LoginBlob) => {
    calls.push(blob);
    const result = answer(blob);
    if (result instanceof Error) throw result;
    return result;
  };
  const refreshToken = (blob: LoginBlob) => (blob.tokens as { refresh_token: string }).refresh_token;

  it("an observed variant is never dropped for an ended access token: it is refreshed with its own refresh token, then uploaded", async () => {
    const calls: LoginBlob[] = [];
    const h = setup({ refresh: refreshWith(calls, () => codexFor("acc-a", "a-rotated", live + 500)) });
    h.state.value.accounts[A] = { tool: "codex", email: "a@x.com", version: 4, blob: codexFor("acc-a", "a-current", live) };
    h.state.value.accounts[B] = { tool: "codex", email: "b@x.com", version: 7, blob: codexFor("acc-b", "b-cached", live) };
    h.state.value.applied.codex = { account: B, email: "b@x.com", version: 7 };
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    sock.sent.length = 0;
    h.state.value.observed[A] = { tool: "codex", variants: [{ blob: codexFor("acc-a", "waited-too-long", past) }] };
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls.map(refreshToken)).toEqual(["r-waited-too-long"]);
    expect(sock.of("upload")).toEqual([{ type: "upload", account: A, base_version: 4, blob: codexFor("acc-a", "a-rotated", live + 500) }]);
    // The variant now holds the fresh login of its own lineage; Core's ack of it clears the record.
    sock.push({ type: "ack", account: A, version: 5 });
    await flush();
    expect(h.state.value.observed[A]).toBeUndefined();
  });

  it("the provider says its refresh token is invalid: only then is the variant dropped", async () => {
    const calls: LoginBlob[] = [];
    const h = setup({ refresh: refreshWith(calls, () => Object.assign(new Error("refused"), { reason: "invalid_grant" })) });
    h.state.value.accounts[A] = { tool: "codex", email: "a@x.com", version: 4, blob: codexFor("acc-a", "a-current", live) };
    h.state.value.applied.codex = { account: A, email: "a@x.com", version: 4 };
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    sock.sent.length = 0;
    h.state.value.observed[A] = { tool: "codex", variants: [{ blob: codexFor("acc-a", "dead-token", past) }] };
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toHaveLength(1);
    expect(sock.of("upload")).toEqual([]);
    expect(h.state.value.observed[A]).toBeUndefined();
  });

  it("any other provider failure keeps the variant and tries again on the next pass", async () => {
    const calls: LoginBlob[] = [];
    let attempt = 0;
    const h = setup({ refresh: refreshWith(calls, () => (++attempt === 1 ? new Error("network") : codexFor("acc-a", "a-rotated", live + 500))) });
    h.state.value.accounts[A] = { tool: "codex", email: "a@x.com", version: 4, blob: codexFor("acc-a", "a-current", live) };
    h.state.value.applied.codex = { account: A, email: "a@x.com", version: 4 };
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    sock.sent.length = 0;
    h.state.value.observed[A] = { tool: "codex", variants: [{ blob: codexFor("acc-a", "waited", past) }] };
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.state.value.observed[A]!.variants).toHaveLength(1);
    expect(sock.of("upload")).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sock.of("upload")).toHaveLength(1);
    expect(calls.map(refreshToken)).toEqual(["r-waited", "r-waited"]);
  });

  it("a variant that still lives goes out first when it arrived last; the one that ended before it waits for the ack", async () => {
    const h = await base();
    h.state.value.observed[A] = { tool: "codex", variants: [{ blob: codexFor("acc-a", "dead", past) }, { blob: codexFor("acc-a", "ok", live + 100) }] };
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sock.of("upload")).toEqual([{ type: "upload", account: A, base_version: 4, blob: codexFor("acc-a", "ok", live + 100) }]);
    expect(h.state.value.observed[A]!.variants).toHaveLength(2);
  });

  it("a refresh command uses the newest observed variant's own refresh token when its access token ended, not the cached one", async () => {
    const calls: LoginBlob[] = [];
    const h = setup({ refresh: refreshWith(calls, () => codexFor("acc-b", "b-rotated", live + 500)) });
    h.state.value.accounts[B] = { tool: "codex", email: "b@x.com", version: 7, blob: codexFor("acc-b", "R-old", live) };
    h.state.value.applied.codex = { account: B, email: "b@x.com", version: 7 };
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    // A self-refreshed login (rotated token R-new) was recorded; its access token ended while Core was out of reach.
    h.state.value.observed[B] = { tool: "codex", variants: [{ blob: codexFor("acc-b", "R-new", past) }] };
    sock.sent.length = 0;
    sock.push({ type: "refresh-now", account: B, version: 7, lease_id: "LB" });
    await flush();
    expect(calls.map(refreshToken)).toEqual(["r-R-new"]);
    expect(sock.of("refresh-done")).toEqual([{ type: "refresh-done", lease_id: "LB", base_version: 7, blob: codexFor("acc-b", "b-rotated", live + 500) }]);
    // The store is not left with the dead cached token, and the variant became the fresh login.
    expect(h.stores.codex.writes.at(-1)).toEqual(codexFor("acc-b", "b-rotated", live + 500));
    sock.push({ type: "ack", account: B, version: 8 });
    await flush();
    expect(h.state.value.observed[B]).toBeUndefined();
  });

  it("a refresh command whose variant's token is refused falls back to the cached login, once", async () => {
    const calls: LoginBlob[] = [];
    const h = setup({
      refresh: refreshWith(calls, (blob) => (refreshToken(blob) === "r-R-new" ? Object.assign(new Error("refused"), { reason: "invalid_grant" }) : codexFor("acc-b", "from-cache", live + 500))),
    });
    h.state.value.accounts[B] = { tool: "codex", email: "b@x.com", version: 7, blob: codexFor("acc-b", "R-old", live) };
    h.state.value.applied.codex = { account: B, email: "b@x.com", version: 7 };
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    h.state.value.observed[B] = { tool: "codex", variants: [{ blob: codexFor("acc-b", "R-new", past) }] };
    sock.sent.length = 0;
    sock.push({ type: "refresh-now", account: B, version: 7, lease_id: "LB" });
    await flush();
    expect(calls.map(refreshToken)).toEqual(["r-R-new", "r-R-old"]);
    expect(sock.of("refresh-done")).toHaveLength(1);
    expect(sock.of("refresh-failed")).toEqual([]);
    expect(h.state.value.observed[B]).toBeUndefined();
  });

  it("the same for a Claude store: a restored old file is not uploaded", async () => {
    const h = setup();
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 2, blob: claudeBlob("current") };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 2 };
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    sock.sent.length = 0;
    h.stores.claude.live = claudeBlob("old-file", Date.now() - DAY);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sock.of("upload")).toEqual([]);
    expect(h.state.value.observed).toEqual({});
  });
});

describe("addAccount", () => {
  const NEW = "claude:new@x.com";
  const synced = async (h: ReturnType<typeof setup>) => {
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    sock.sent.length = 0;
    return sock;
  };

  it("uploads a new account as version 1 with its tool and e-mail, and holds it once Core acks", async () => {
    const h = setup();
    const sock = await synced(h);
    const result = h.sync.addAccount({ tool: "claude", email: "New@X.com", blob: claudeBlob("n") });
    await flush();
    expect(sock.of("upload")).toEqual([{ type: "upload", account: NEW, base_version: 0, blob: claudeBlob("n"), provider: "claude", email: "new@x.com" }]);
    sock.push({ type: "ack", account: NEW, version: 1 });
    await flush();
    expect(await result).toEqual({ ok: true, account: NEW, version: 1 });
    expect(h.state.value.journal).toEqual([]);
    expect(h.state.value.accounts[NEW]).toMatchObject({ tool: "claude", email: "new@x.com", version: 1 });
    // Adding an account does not apply it: the tool keeps the account it has.
    expect(h.state.value.applied.claude).toBeUndefined();
    expect(h.stores.claude.writes).toEqual([]);
  });

  it("does not start while the channel has not answered, so the person never logs in for nothing", async () => {
    const h = setup();
    const sock = await h.connect();
    sock.sent.length = 0;
    expect(await h.sync.addAccount({ tool: "claude", email: "n@x.com", blob: claudeBlob("n") })).toEqual({ ok: false, reason: "not_synced" });
    expect(sock.of("upload")).toEqual([]);
    expect(h.state.value.journal).toEqual([]);
  });

  it("uploads a new login of an account that Core already has on the version Core names", async () => {
    const h = setup();
    const sock = await synced(h);
    const result = h.sync.addAccount({ tool: "claude", email: "new@x.com", blob: claudeBlob("again") });
    await flush();
    sock.push({ type: "rejected", account: NEW, reason: "version_conflict", current_version: 4 });
    await flush();
    expect(sock.of("upload").at(-1)).toMatchObject({ account: NEW, base_version: 4, provider: "claude", email: "new@x.com" });
    sock.push({ type: "ack", account: NEW, version: 5 });
    await flush();
    expect(await result).toEqual({ ok: true, account: NEW, version: 5 });
  });

  it("reports the reason Core gives and keeps nothing for a login it refuses", async () => {
    const h = setup();
    const sock = await synced(h);
    const result = h.sync.addAccount({ tool: "claude", email: "new@x.com", blob: claudeBlob("n") });
    await flush();
    sock.push({ type: "rejected", account: NEW, reason: "stale_login" });
    await flush();
    expect(await result).toEqual({ ok: false, reason: "stale_login" });
    expect(h.state.value.journal).toEqual([]);
    expect(h.state.value.accounts[NEW]).toBeUndefined();
  });

  it("sends the tool and e-mail again when the ack was lost and the channel reconnects", async () => {
    const h = setup();
    const sock = await synced(h);
    void h.sync.addAccount({ tool: "claude", email: "new@x.com", blob: claudeBlob("n") });
    await flush();
    expect(h.state.value.journal).toHaveLength(1);
    sock.emit("close", 1006);
    await vi.advanceTimersByTimeAsync(60_000);
    const second = h.sockets.at(-1)!;
    expect(second).not.toBe(sock);
    second.open();
    await flush();
    expect(second.of("upload")).toEqual([{ type: "upload", account: NEW, base_version: 0, blob: claudeBlob("n"), provider: "claude", email: "new@x.com" }]);
  });

  it("refuses a login that is not a subscription login before anything is sent", async () => {
    const h = setup();
    const sock = await synced(h);
    const result = await h.sync.addAccount({ tool: "codex", email: "k@x.com", blob: { OPENAI_API_KEY: "sk-live", tokens: {} } });
    expect(result).toEqual({ ok: false, reason: "codex_api_key_rejected" });
    expect(sock.of("upload")).toEqual([]);
  });
});

describe("quota report", () => {
  it("sends the quota message with the time the provider answered", async () => {
    const h = setup();
    const sock = await h.connect();
    expect(h.sync.reportQuota({ account: ACC, tool: "claude", state: "exhausted", resetAt: T0 + 3_600_000, observedAt: T0 })).toBe(true);
    expect(sock.last("quota")).toEqual({ type: "quota", account: ACC, tool: "claude", state: "exhausted", reset_at: T0 + 3_600_000, observed_at: T0 });
  });

  it("an ok report has no reset time", async () => {
    const h = setup();
    const sock = await h.connect();
    h.sync.reportQuota({ account: ACC, tool: "codex", state: "ok", observedAt: T0 });
    expect(sock.last("quota")).toEqual({ type: "quota", account: ACC, tool: "codex", state: "ok", observed_at: T0 });
  });

  it("sends nothing and says so while the channel is down", async () => {
    const h = setup({ connectNull: true });
    h.sync.start();
    await flush();
    expect(h.sync.reportQuota({ account: ACC, tool: "claude", state: "ok", observedAt: T0 })).toBe(false);
  });
});
