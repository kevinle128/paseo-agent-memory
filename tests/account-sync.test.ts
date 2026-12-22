import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createAccountSync,
  emptyState,
  HEARTBEAT_MS,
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

// A login as this machine holds it: the refresh token field is there and empty. `withRefresh` is what Core keeps and the provider returns.
const claudeBlob = (token: string, expiresAt = 1_900_000_000_000): LoginBlob => ({
  claudeAiOauth: { accessToken: token, refreshToken: "", expiresAt, scopes: [] },
});
const claudeWithRefresh = (token: string, refreshToken = `r-${token}`, expiresAt = 1_900_000_000_000): LoginBlob => ({
  claudeAiOauth: { accessToken: token, refreshToken, expiresAt, scopes: [] },
});
const jwt = (expSeconds: number) => `h.${Buffer.from(JSON.stringify({ exp: expSeconds })).toString("base64url")}.s`;
const codexFor = (accountId: string, token: string, expSeconds = 1_900_000_000): LoginBlob => ({
  OPENAI_API_KEY: null,
  tokens: { access_token: jwt(expSeconds), refresh_token: "", id_token: `i-${token}`, account_id: accountId },
});
const codexBlob = (token: string): LoginBlob => ({
  OPENAI_API_KEY: null,
  tokens: { access_token: token, refresh_token: "", id_token: "i", account_id: "acc" },
});

class FakeSock implements Sock {
  sent: Record<string, unknown>[] = [];
  /** Binary frames: capture messages. */
  binary: Uint8Array[] = [];
  /** What the platform reports as not yet written; null when it reports nothing. */
  buffered: number | null = 0;
  closeCode: number | undefined;
  closed = false;
  private handlers: Record<string, ((arg?: any) => void)[]> = {}; // eslint-disable-line @typescript-eslint/no-explicit-any
  constructor(readonly url: string, readonly headers: Record<string, string>) {}
  send(data: string | Uint8Array) {
    if (typeof data !== "string") return void this.binary.push(data);
    this.sent.push(JSON.parse(data));
  }
  bufferedAmount() {
    return this.buffered;
  }
  close(code?: number) {
    this.closed = true;
    this.closeCode = code;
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

type FakeStore = LoginStore & { extra: LoginBlob[]; removed: number; writes: LoginBlob[]; failWrite: boolean; failRemove: boolean; failRead: boolean; live: LoginBlob | null | undefined };

/** A store with a login file next to it (macOS): `file.value` is what the file holds, `file.writes` what the plugin put in it. */
function withFile(store: FakeStore) {
  const file = { value: null as LoginBlob | null, writes: [] as LoginBlob[], failWrite: false };
  store.mirror = {
    async read() {
      return file.value;
    },
    async write(blob) {
      if (file.failWrite) throw new Error("file_failed");
      file.writes.push(blob);
      file.value = blob;
    },
  };
  return file;
}

function fakeStore(): FakeStore {
  const store = {
    writes: [] as LoginBlob[],
    failWrite: false,
    /** What the tool holds now, when it changed the store by itself. */
    live: undefined as LoginBlob | null | undefined,
    async read() {
      if (store.failRead) throw new Error("read_failed");
      return store.live !== undefined ? store.live : (store.writes.at(-1) ?? null);
    },
    async write(blob: LoginBlob) {
      if (store.failWrite) throw new Error("store_failed");
      store.writes.push(blob);
    },
    removed: 0,
    /** Logins in other places the tool keeps one (a file next to the keychain item). */
    extra: [] as LoginBlob[],
    async readAll() {
      const first = await store.read();
      return [...(first ? [first] : []), ...store.extra];
    },
    failRemove: false,
    failRead: false,
    /** With `match`, only a login that satisfies it is removed, as the real stores do for each item they keep. */
    async remove(match?: (blob: LoginBlob) => boolean) {
      if (store.failRemove) throw new Error("remove_failed");
      if (match) {
        const found = await store.read();
        if (!found || !match(found)) return;
      }
      store.removed++;
    },
  };
  return store;
}

async function flush() {
  await vi.advanceTimersByTimeAsync(0);
}

const identities: Record<string, { email?: string; id?: string } | null> = {};

function setup(
  over: {
    refresh?: (tool: Tool, blob: LoginBlob, client?: { client_id: string; client_secret: string }) => Promise<LoginBlob>;
    connectNull?: boolean;
    tools?: () => Promise<Tool[]>;
    sessions?: () => Partial<Record<Tool, number>>;
    onApplied?: (tool: Tool, account: string) => void;
    onSkillCopies?: (cause: "nudge" | "open") => void;
  } = {},
) {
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
    tools: over.tools,
    sessions: over.sessions,
    onApplied: over.onApplied,
    onSkillCopies: over.onSkillCopies,
    removeLogins: async () => {
      for (const tool of ["claude", "codex", "agy"] as const) await stores[tool].remove();
    },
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
    sock.push({ type: "login", account: ACC, version: 1, blob: { claudeAiOauth: { accessToken: "sk-ant-api03-zzz", refreshToken: "" } } });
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

  it("tells its owner which account was applied only after the store and the state were written", async () => {
    const seen: { tool: Tool; account: string; writes: number; recorded: string | undefined }[] = [];
    let stateOf: () => string | undefined = () => undefined;
    let writesOf: () => number = () => 0;
    const { connect, state, stores } = setup({ onApplied: (tool, account) => seen.push({ tool, account, writes: writesOf(), recorded: stateOf() }) });
    stateOf = () => state.value.applied.claude?.account;
    writesOf = () => stores.claude.writes.length;
    state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 2, blob: claudeBlob("a") };
    const sock = await connect();
    sock.push({ type: "use", tool: "claude", account: ACC, email: "a@x.com", version: 2, delivery_id: "d-1" });
    await flush();
    expect(seen).toEqual([{ tool: "claude", account: ACC, writes: 1, recorded: ACC }]);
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

  it("tells the owner when a tool now uses an account, once the store is written and not when the write failed", async () => {
    const applied: Tool[] = [];
    const h = setup({ onApplied: (tool) => void applied.push(tool) });
    h.state.value.accounts[CODEX] = { tool: "codex", email: "c@x.com", version: 1, blob: codexBlob("c") };
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 1, blob: claudeBlob("a") };
    h.stores.claude.failWrite = true;
    const sock = await h.connect();
    sock.push({ type: "use", tool: "claude", account: ACC, email: "a@x.com", version: 1, delivery_id: "d-1" });
    await flush();
    expect(applied).toEqual([]);
    sock.push({ type: "use", tool: "codex", account: CODEX, email: "c@x.com", version: 1, delivery_id: "d-2" });
    await flush();
    expect(applied).toEqual(["codex"]);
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

describe("assign at start", () => {
  const synced = async (h: ReturnType<typeof setup>) => {
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    return sock;
  };

  it("asks Core for each installed tool that has no account, once the channel is synced", async () => {
    const h = setup({ tools: async () => ["claude", "agy"] });
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 1 };
    const sock = await synced(h);
    expect(sock.of("assign")).toEqual([expect.objectContaining({ type: "assign", tool: "agy" })]);
  });

  it("asks for nothing before Core has answered the sync", async () => {
    const h = setup({ tools: async () => ["agy"] });
    const sock = await h.connect();
    expect(sock.of("assign")).toHaveLength(0);
  });

  it("does not ask again after an answer of none, and asks again on a new connection", async () => {
    const h = setup({ tools: async () => ["agy"] });
    const sock = await synced(h);
    const first = sock.last("assign") as { request_id: string };
    sock.push({ type: "assign-none", tool: "agy", earliest_reset_at: null, request_id: first.request_id });
    await flush();
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS * 3);
    expect(sock.of("assign")).toHaveLength(1);
    sock.emit("close", 1006);
    await vi.advanceTimersByTimeAsync(1000);
    const second = h.sockets.at(-1)!;
    second.open();
    await flush();
    second.push({ type: "current-result", accounts: {}, request_id: (second.last("current") as { request_id: string }).request_id });
    await flush();
    expect(second.of("assign")).toHaveLength(1);
  });

  it("asks for a tool that appears in the installed list later", async () => {
    let installed: Tool[] = ["claude"];
    const h = setup({ tools: async () => installed });
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 1 };
    const sock = await synced(h);
    expect(sock.of("assign")).toHaveLength(0);
    installed = ["claude", "agy"];
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
    expect(sock.of("assign")).toEqual([expect.objectContaining({ tool: "agy" })]);
  });

  it("asks for nothing when the installed tools are not known", async () => {
    const h = setup();
    const sock = await synced(h);
    expect(sock.of("assign")).toHaveLength(0);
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

  it("a stop ends the waiting moves and the sync waiters", async () => {
    const h = setup();
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    const move = h.sync.assign("claude");
    await flush();
    h.sync.stop();
    await flush();
    expect(await move).toEqual({ kind: "offline" });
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
  const lease = { type: "refresh-now", account: ACC, version: 2, lease_id: "L1", refresh_token: "r-from-core" };
  const synced = async (sock: FakeSock) => {
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
  };

  async function withAccount(refresh?: (tool: Tool, blob: LoginBlob) => Promise<LoginBlob>) {
    const h = setup({ refresh });
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 2, blob: claudeBlob("old") };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 2 };
    const sock = await h.connect();
    return { ...h, sock };
  }

  it("calls the provider with the refresh token of the command, in a copy, and answers with the new login", async () => {
    const seen: LoginBlob[] = [];
    const h = await withAccount(async (_tool, blob) => (seen.push(structuredClone(blob)), claudeWithRefresh("fresh", "r-new")));
    h.sock.push(lease);
    await flush();
    expect(seen).toEqual([claudeWithRefresh("old", "r-from-core")]);
    expect(h.sock.last("refresh-done")).toEqual({ type: "refresh-done", lease_id: "L1", base_version: 2, blob: claudeWithRefresh("fresh", "r-new") });
  });

  it("never writes a refresh token to the state, a store or the log, through the whole refresh and its ack", async () => {
    const h = await withAccount(async () => claudeWithRefresh("fresh", "r-new-secret"));
    h.sock.push({ ...lease, refresh_token: "r-core-secret" });
    await flush();
    h.sock.push({ type: "ack", account: ACC, version: 3 });
    await flush();
    const everything = JSON.stringify([h.state.writes, h.state.value, h.stores.claude.writes, h.stores.codex.writes, h.stores.agy.writes, h.logs]);
    expect(everything).not.toContain("r-core-secret");
    expect(everything).not.toContain("r-new-secret");
    // One write when the refresh finished here, one when Core confirmed it: both without a refresh token.
    expect(h.stores.claude.writes).toEqual([claudeBlob("fresh"), claudeBlob("fresh")]);
    expect(h.state.value.accounts[ACC]).toMatchObject({ version: 3, blob: claudeBlob("fresh") });
    expect(h.state.value.applied.claude).toMatchObject({ version: 3 });
  });

  it("writes the new login to this machine's store too, since Core pushes only to other devices", async () => {
    const h = await withAccount(async () => claudeWithRefresh("fresh"));
    h.sock.push(lease);
    await flush();
    expect(h.stores.claude.writes).toEqual([claudeBlob("fresh")]);
  });

  it("sends refreshing every 10 s while the provider call runs", async () => {
    let release!: (blob: LoginBlob) => void;
    const h = await withAccount(() => new Promise<LoginBlob>((resolve) => (release = resolve)));
    h.sock.push(lease);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(h.sock.of("refreshing")).toHaveLength(2);
    expect(h.sock.of("refreshing")[0]).toEqual({ type: "refreshing", lease_id: "L1" });
    release(claudeWithRefresh("fresh"));
    await flush();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.sock.of("refreshing")).toHaveLength(2);
  });

  it("hands the OAuth app of an agy refresh to the call and keeps it out of the state and the log", async () => {
    const seen: unknown[] = [];
    const h = setup({
      refresh: async (_tool, _blob, client) => {
        seen.push(client);
        return claudeWithRefresh("fresh");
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

  it("sends refresh-failed invalid_grant when the provider refuses the token, and holds no result", async () => {
    const h = await withAccount(async () => {
      throw Object.assign(new Error("refresh failed"), { reason: "invalid_grant" });
    });
    h.sock.push(lease);
    await flush();
    expect(h.sock.last("refresh-failed")).toEqual({ type: "refresh-failed", lease_id: "L1", reason: "invalid_grant" });
    expect(h.stores.claude.writes).toEqual([]);
    h.sock.push({ type: "ack", account: ACC, version: 3 });
    await flush();
    expect(h.state.value.accounts[ACC]!.version).toBe(2);
  });

  it("sends refresh-failed error for any other failure", async () => {
    const h = await withAccount(async () => {
      throw new Error("network");
    });
    h.sock.push(lease);
    await flush();
    expect(h.sock.last("refresh-failed")).toEqual({ type: "refresh-failed", lease_id: "L1", reason: "error" });
  });

  it("ends a command that carries no refresh token with refresh-failed, without a provider call", async () => {
    const calls: unknown[] = [];
    const h = await withAccount(async (...args) => (calls.push(args), claudeWithRefresh("fresh")));
    h.sock.push({ type: "refresh-now", account: ACC, version: 2, lease_id: "L1" });
    await flush();
    expect(calls).toEqual([]);
    expect(h.sock.of("refresh-failed")).toEqual([{ type: "refresh-failed", lease_id: "L1", reason: "error" }]);
  });

  it("fetches the login first when it holds an older version", async () => {
    const h = await withAccount(async (_tool, blob) => {
      expect(blob).toEqual(claudeWithRefresh("newer", "r-from-core"));
      return claudeWithRefresh("fresh");
    });
    h.sock.push({ ...lease, version: 3 });
    await flush();
    expect(h.sock.last("sync")).toEqual({ type: "sync", versions: { [ACC]: 2 } });
    expect(h.sock.of("refresh-done")).toEqual([]);
    h.sock.push({ type: "login", account: ACC, version: 3, blob: claudeBlob("newer") });
    await flush();
    expect(h.sock.last("refresh-done")).toMatchObject({ lease_id: "L1", base_version: 3 });
  });

  it("clears a refresh token that Core sends inside a pushed login, before it is held or written", async () => {
    const h = await withAccount();
    h.sock.push({ type: "login", account: ACC, version: 3, blob: claudeWithRefresh("newer", "r-leaked") });
    await flush();
    expect(h.stores.claude.writes).toEqual([claudeBlob("newer")]);
    expect(h.state.value.accounts[ACC]!.blob).toEqual(claudeBlob("newer"));
    expect(JSON.stringify([h.state.writes, h.stores.claude.writes])).not.toContain("r-leaked");
  });

  it("lets go of its own result when Core pushes a newer version instead of an ack, so the next command is not held up", async () => {
    const h = await withAccount(async () => claudeWithRefresh("fresh", "r-new"));
    h.sock.push(lease);
    await flush();
    h.sock.push({ type: "refresh-now", account: ACC, version: 2, lease_id: "L2", refresh_token: "r-l2" });
    await flush();
    expect(h.sock.of("refresh-done")).toHaveLength(1);
    h.sock.push({ type: "login", account: ACC, version: 3, blob: claudeBlob("fresh") });
    await flush();
    // The waiting command is dead (the version moved on) and ends once; the result is not sent again after a reconnect.
    expect(h.sock.of("refresh-failed")).toEqual([{ type: "refresh-failed", lease_id: "L2", reason: "error" }]);
    h.sock.emit("close", 1006);
    await vi.advanceTimersByTimeAsync(1_100);
    const second = h.sockets.at(-1)!;
    second.open();
    await flush();
    expect(second.of("refresh-done")).toEqual([]);
  });

  it("accepts a pushed login that has no refresh token field at all", async () => {
    const h = await withAccount();
    h.sock.push({ type: "login", account: ACC, version: 3, blob: { claudeAiOauth: { accessToken: "newer", expiresAt: 1_900_000_000_000, scopes: [] } } });
    await flush();
    expect(h.stores.claude.writes).toEqual([claudeBlob("newer")]);
    expect(h.sock.last("ack")).toEqual({ type: "ack", account: ACC, version: 3 });
  });

  describe("a lost ack", () => {
    async function lost() {
      const h = await withAccount(async () => claudeWithRefresh("fresh", "r-new"));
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

    it("sends the result again after the reconnect, from memory", async () => {
      const h = await lost();
      expect(h.second.of("refresh-done")).toEqual([{ type: "refresh-done", lease_id: "L1", base_version: 2, blob: claudeWithRefresh("fresh", "r-new") }]);
      expect(JSON.stringify(h.state.writes)).not.toContain("r-new");
    });

    it("sends no upload at any time: a refused result is dropped and Core's login is fetched", async () => {
      const h = await lost();
      h.second.push({ type: "rejected", account: ACC, reason: "version_conflict", current_version: 5 });
      await flush();
      expect(h.second.last("sync")).toEqual({ type: "sync", versions: { [ACC]: 2 } });
      expect(h.sock.of("upload")).toEqual([]);
      expect(h.second.of("upload")).toEqual([]);
      // Dropped: a later reconnect has nothing to send again.
      h.second.emit("close", 1006);
      await vi.advanceTimersByTimeAsync(2_100);
      expect(h.sockets.at(-1)!.of("refresh-done")).toEqual([]);
    });

    it("keeps the result when Core says it does not know the lease, and sends no upload", async () => {
      const h = await lost();
      h.second.push({ type: "error", reason: "unknown_lease" });
      await flush();
      expect(h.second.of("upload")).toEqual([]);
      h.second.push({ type: "ack", account: ACC, version: 3 });
      await flush();
      expect(h.state.value.accounts[ACC]).toMatchObject({ version: 3, blob: claudeBlob("fresh") });
    });
  });
});

describe("the tool's own store", () => {
  async function inUse() {
    const h = setup();
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 2, blob: claudeBlob("cached") };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 2 };
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    return { ...h, sock };
  }

  it("sends nothing and writes nothing for a login the tool made by itself, even of the assigned account", async () => {
    const h = await inUse();
    // A login with a refresh token of the same account (a person logged in with the CLI): it is not read as a new login.
    h.stores.claude.live = claudeWithRefresh("self-made", "r-self");
    await vi.advanceTimersByTimeAsync(180_000);
    expect(h.sock.of("upload")).toEqual([]);
    expect(h.stores.claude.writes).toEqual([]);
    expect(h.state.value.foreign).toEqual({});
    expect(JSON.stringify(h.state.writes)).not.toContain("r-self");
  });

  it("does nothing while the store holds what the plugin wrote", async () => {
    const h = await inUse();
    h.stores.claude.live = claudeBlob("cached");
    await vi.advanceTimersByTimeAsync(180_000);
    expect(h.sock.of("upload")).toEqual([]);
    expect(h.state.value.foreign).toEqual({});
  });

  it("records a foreign login of another account, and leaves the store alone", async () => {
    const h = await inUse();
    identities.claude = { email: "someone-else@x.com" };
    h.stores.claude.live = claudeBlob("other-person");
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

  it("records a login it cannot identify", async () => {
    const h = await inUse();
    identities.claude = null;
    h.stores.claude.live = claudeBlob("who-knows");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.state.value.foreign).toEqual({ claude: { account: ACC, reason: "unidentified" } });
  });

  it("records an API-key login as invalid", async () => {
    const h = await inUse();
    h.stores.claude.live = { claudeAiOauth: { accessToken: "sk-ant-api03-zzz", refreshToken: "r", expiresAt: 1_950_000_000_000 } };
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.state.value.foreign).toEqual({ claude: { account: ACC, reason: "invalid" } });
  });

  it("clears the foreign mark when the store holds the assigned login again", async () => {
    const h = await inUse();
    identities.claude = { email: "someone-else@x.com" };
    h.stores.claude.live = claudeBlob("other-person");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.state.value.foreign.claude).toBeDefined();
    h.stores.claude.live = claudeBlob("cached");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.state.value.foreign).toEqual({});
  });
});

const agyLogin = (token: string): LoginBlob => ({
  token: { access_token: token, token_type: "Bearer", refresh_token: "", expiry: "2027-01-01T00:00:00Z" },
  auth_method: "consumer",
  id_token_email: "a@x.com",
});

describe.each([
  { tool: "claude" as const, login: claudeBlob },
  { tool: "agy" as const, login: agyLogin },
])("the login file next to the $tool keychain item", ({ tool, login }) => {
  async function inUse() {
    const h = setup();
    h.state.value.accounts[ACC] = { tool, email: "a@x.com", version: 2, blob: login("cached") };
    h.state.value.applied[tool] = { account: ACC, email: "a@x.com", version: 2 };
    const file = withFile(h.stores[tool]);
    h.stores[tool].live = login("cached");
    file.value = login("cached");
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    return { ...h, sock, file, store: h.stores[tool] };
  }

  it("does nothing while both hold the assigned login", async () => {
    const h = await inUse();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(h.file.writes).toEqual([]);
    expect(h.state.value.foreign).toEqual({});
  });

  it("records a file that holds another account's login as foreign and leaves it alone", async () => {
    const h = await inUse();
    identities[tool] = { email: "someone-else@x.com" };
    h.file.value = login("other-person");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.state.value.foreign).toEqual({ [tool]: { account: ACC, reason: "mismatch" } });
    expect(h.file.writes).toEqual([]);
    expect(h.store.writes).toEqual([]);
    expect(h.logs.join("\n")).not.toContain("other-person");
  });

  it("writes the login into a file that lost it, and not into the keychain", async () => {
    const h = await inUse();
    h.file.value = null;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.file.writes).toEqual([login("cached")]);
    expect(h.store.writes).toEqual([]);
    expect(h.state.value.foreign).toEqual({});
  });

  it("tries a file that cannot be written again on the next pass", async () => {
    const h = await inUse();
    h.file.value = null;
    h.file.failWrite = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.file.writes).toEqual([]);
    expect(h.logs.join("\n")).toContain("login file write failed");
    h.file.failWrite = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.file.writes).toEqual([login("cached")]);
  });

  it("does not cover a foreign keychain login with the pool login in the file", async () => {
    const h = await inUse();
    identities[tool] = { email: "someone-else@x.com" };
    h.store.live = login("other-person");
    h.file.value = null;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.state.value.foreign).toEqual({ [tool]: { account: ACC, reason: "mismatch" } });
    expect(h.file.writes).toEqual([]);
  });

  it("leaves an empty file alone when the keychain holds no login either: the person logged the tool out", async () => {
    const h = await inUse();
    h.store.live = null;
    h.file.value = null;
    await vi.advanceTimersByTimeAsync(180_000);
    expect(h.file.writes).toEqual([]);
  });
});

describe("one pending result per account", () => {
  const lease = (id: string) => ({ type: "refresh-now", account: ACC, version: 2, lease_id: id, refresh_token: `r-${id}` });

  async function pending() {
    const calls: string[] = [];
    const h = setup({ refresh: async () => (calls.push("refresh"), claudeWithRefresh("fresh", "r-new")) });
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 2, blob: claudeBlob("cached") };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 2 };
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    sock.push(lease("L1"));
    await flush();
    return { ...h, sock, calls };
  }

  it("makes a second refresh command wait: no provider call and no second result while the first is unconfirmed", async () => {
    const h = await pending();
    h.sock.push(lease("L2"));
    await flush();
    expect(h.calls).toHaveLength(1);
    expect(h.sock.of("refresh-done")).toHaveLength(1);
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
    expect(h.calls).toHaveLength(2);
    expect(h.sock.of("refresh-done").filter((m) => m.lease_id === "L2")).toHaveLength(1);
    expect(h.sock.of("upload")).toEqual([]);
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

  it("does not keep a refresh that finishes after the wipe, and does not send its result", async () => {
    let release!: (blob: LoginBlob) => void;
    const h = setup({ refresh: () => new Promise<LoginBlob>((resolve) => (release = resolve)) });
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 2, blob: claudeBlob("old") };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 2 };
    const sock = await h.connect();
    sock.push({ type: "refresh-now", account: ACC, version: 2, lease_id: "L1", refresh_token: "r-1" });
    await flush();
    await h.sync.wipe();
    release(claudeWithRefresh("fresh"));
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
  it("wipes the held state and removes the logins from the tool stores", async () => {
    const h = setup();
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 1, blob: claudeBlob("a") };
    await h.connect();
    await h.sync.wipe();
    expect(h.state.value).toEqual(emptyState());
    expect([h.stores.claude.removed, h.stores.codex.removed, h.stores.agy.removed]).toEqual([1, 1, 1]);
  });
});

describe("every lease ends exactly once, whatever the provider does", () => {
  const lease = (id: string) => ({ type: "refresh-now", account: ACC, version: 2, lease_id: id, refresh_token: `r-${id}` });
  const endings = (sock: { sent: Record<string, unknown>[] }, id: string) =>
    sock.sent.filter((m) => (m.type === "refresh-done" || m.type === "refresh-failed") && m.lease_id === id).length;

  async function run(outcomes: ("ok" | "fail")[]) {
    const queue = [...outcomes];
    const releases: (() => void)[] = [];
    const h = setup({
      refresh: () =>
        new Promise<LoginBlob>((resolve, reject) => {
          const next = queue.shift() ?? "ok";
          releases.push(() => (next === "ok" ? resolve(claudeWithRefresh(`fresh-${releases.length}`)) : reject(new Error("network"))));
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
  const lease = (id: string, version = 2) => ({ type: "refresh-now", account: ACC, version, lease_id: id, refresh_token: `r-${id}` });
  const endings = (sock: { sent: Record<string, unknown>[] }, id: string) =>
    sock.sent.filter((m) => (m.type === "refresh-done" || m.type === "refresh-failed") && m.lease_id === id).length;

  async function inFlight(outcomes: ("ok" | "fail")[]) {
    const queue = [...outcomes];
    const releases: (() => void)[] = [];
    const h = setup({
      refresh: () =>
        new Promise<LoginBlob>((resolve, reject) => {
          const next = queue.shift() ?? "ok";
          releases.push(() => (next === "ok" ? resolve(claudeWithRefresh(`fresh-${releases.length}`)) : reject(new Error("network"))));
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
    const h = setup({ refresh: async () => (calls.push("provider"), claudeWithRefresh("fresh")) });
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

describe("installed Client Types and live sessions", () => {
  it("sends the installed tools and the session counts in the first heartbeat and in every later one", async () => {
    let counts: Partial<Record<Tool, number>> = { claude: 0, codex: 0, agy: 0 };
    const h = setup({ tools: async () => ["claude", "codex"], sessions: () => counts });
    const sock = await h.connect();
    expect(sock.sent[0]).toMatchObject({ type: "heartbeat", tools: ["claude", "codex"], sessions: { claude: 0, codex: 0, agy: 0 } });
    counts = { claude: 2, codex: 0, agy: 1 };
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sock.last("heartbeat")).toMatchObject({ tools: ["claude", "codex"], sessions: { claude: 2, codex: 0, agy: 1 } });
  });

  it("sends an empty tool list, not a missing one, when no tool is installed", async () => {
    const h = setup({ tools: async () => [] });
    const sock = await h.connect();
    expect(sock.sent[0]!.tools).toEqual([]);
  });

  it("sends no tools field when the owner gives no way to tell", async () => {
    const h = setup();
    const sock = await h.connect();
    expect("tools" in sock.sent[0]!).toBe(false);
    expect("sessions" in sock.sent[0]!).toBe(false);
  });

  it("reports session counts at once as a sessions message", async () => {
    const h = setup();
    const sock = await h.connect();
    expect(h.sync.reportSessions({ claude: 1, codex: 0, agy: 0 })).toBe(true);
    expect(sock.last("sessions")).toEqual({ type: "sessions", counts: { claude: 1, codex: 0, agy: 0 } });
  });

  it("says so when the channel is down and nothing was sent", async () => {
    const h = setup({ connectNull: true });
    h.sync.start();
    await flush();
    expect(h.sync.reportSessions({ claude: 1 })).toBe(false);
  });

  it("asks for an account only for an installed tool", async () => {
    const h = setup({ tools: async () => ["codex"] });
    const sock = await h.connect();
    expect(await h.sync.assign("claude")).toEqual({ kind: "none", earliestResetAt: null });
    expect(sock.of("assign")).toEqual([]);
    void h.sync.assign("codex");
    await flush();
    expect(sock.of("assign")).toHaveLength(1);
  });

  it("shows no_permission as the reason of a rejected account switch", async () => {
    const h = setup();
    const sock = await h.connect();
    const promise = h.sync.move("claude", "b@x.com");
    await flush();
    const request = sock.last("move") as { request_id: string };
    sock.push({ type: "move-rejected", tool: "claude", reason: "no_permission", request_id: request.request_id });
    await flush();
    expect(await promise).toEqual({ kind: "rejected", reason: "no_permission" });
  });
});

describe("a login that is wanted while its access token has ended", () => {
  const ended = 1_000_000_000_000;
  async function expired() {
    const h = setup();
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 2, blob: claudeBlob("old", ended) };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 2 };
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    return { ...h, sock };
  }

  it("returns the held login at once while it lives, and sends no need-refresh", async () => {
    const h = setup();
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 2, blob: claudeBlob("live") };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 2 };
    const sock = await h.connect();
    expect(await h.sync.freshLogin("claude")).toEqual(claudeBlob("live"));
    expect(sock.of("need-refresh")).toEqual([]);
  });

  it("returns null for a tool without an account", async () => {
    const h = await expired();
    expect(await h.sync.freshLogin("codex")).toBeNull();
  });

  it("sends need-refresh once, whoever asks, and answers every caller with the login that arrives", async () => {
    const h = await expired();
    const first = h.sync.freshLogin("claude");
    const second = h.sync.freshLogin("claude");
    await flush();
    expect(h.sock.of("need-refresh")).toEqual([{ type: "need-refresh", account: ACC, tool: "claude" }]);
    h.sock.push({ type: "login", account: ACC, version: 3, blob: claudeBlob("fresh") });
    await flush();
    expect(await first).toEqual(claudeBlob("fresh"));
    expect(await second).toEqual(claudeBlob("fresh"));
  });

  it("a second call for the same session after the new login arrived sends no second need-refresh", async () => {
    const h = await expired();
    const first = h.sync.freshLogin("claude", 30_000, 5 * 60_000);
    await flush();
    h.sock.push({ type: "login", account: ACC, version: 3, blob: claudeBlob("fresh", T0 + 3_600_000) });
    await flush();
    expect(await first).toEqual(claudeBlob("fresh", T0 + 3_600_000));
    expect(await h.sync.freshLogin("claude", 30_000, 5 * 60_000)).toEqual(claudeBlob("fresh", T0 + 3_600_000));
    expect(h.sock.of("need-refresh")).toHaveLength(1);
  });

  it("counts a login that ends within the margin as ended", async () => {
    const h = setup();
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 2, blob: claudeBlob("soon", T0 + 60_000) };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 2 };
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    void h.sync.freshLogin("claude", 1_000, 5 * 60_000);
    await flush();
    expect(sock.of("need-refresh")).toHaveLength(1);
    void h.sync.freshLogin("claude", 1_000, 30_000);
    await flush();
    expect(sock.of("need-refresh")).toHaveLength(1);
  });

  it("is answered by the refresh this machine did itself, before Core's ack", async () => {
    const h = setup({ refresh: async () => claudeWithRefresh("fresh", "r-new") });
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 2, blob: claudeBlob("old", ended) };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 2 };
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    const wanted = h.sync.freshLogin("claude");
    await flush();
    sock.push({ type: "refresh-now", account: ACC, version: 2, lease_id: "L1", refresh_token: "r-old" });
    await flush();
    expect(await wanted).toEqual(claudeBlob("fresh"));
  });

  it("gives null after the budget when no fresh login comes", async () => {
    const h = await expired();
    const wanted = h.sync.freshLogin("claude", 30_000);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(await wanted).toBeNull();
    // The next ask sends need-refresh again.
    void h.sync.freshLogin("claude", 1_000);
    await flush();
    expect(h.sock.of("need-refresh")).toHaveLength(2);
  });

  it("does not ask Core while the channel has not answered", async () => {
    const h = setup();
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 2, blob: claudeBlob("old", ended) };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 2 };
    const sock = await h.connect();
    expect(await h.sync.freshLogin("claude")).toBeNull();
    expect(sock.of("need-refresh")).toEqual([]);
  });
});

describe("token refusal report", () => {
  it("sends the account, tool and reason with no token", async () => {
    const h = setup();
    const sock = await h.connect();
    expect(h.sync.reportRefusal({ account: ACC, tool: "claude", reason: "org-refused" })).toBe(true);
    expect(sock.last("token-rejected")).toEqual({ type: "token-rejected", account: ACC, tool: "claude", reason: "org-refused" });
  });

  it("says false while logged out: there is nothing to move", async () => {
    const h = setup({ connectNull: true });
    h.sync.start();
    await flush();
    expect(h.sync.reportRefusal({ account: ACC, tool: "claude", reason: "unauthorized" })).toBe(false);
    expect(h.sync.notices()).toEqual([]);
  });

  it("warns at once and sends after the next sync while the channel is down", async () => {
    const h = setup();
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 1, blob: claudeBlob("tok") };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 1 };
    h.stores.claude.live = claudeBlob("tok");
    h.sync.start();
    await flush();
    const sock = h.sockets.at(-1)!;
    sock.send = () => {
      throw new Error("InvalidStateError");
    };
    expect(h.sync.reportRefusal({ account: ACC, tool: "claude", reason: "org-refused" })).toBe(true);
    expect(h.sync.notices()).toEqual([{ tool: "claude", kind: "no-account", reason: "offline" }]);
    const next = await (async () => {
      sock.close();
      sock.emit("close", 1006);
      await vi.advanceTimersByTimeAsync(1_100);
      const reopened = h.sockets.at(-1)!;
      reopened.open();
      await flush();
      return reopened;
    })();
    expect(next.of("token-rejected")).toEqual([]);
    next.push({ type: "current-result", accounts: {}, request_id: (next.last("current") as { request_id: string }).request_id });
    await flush();
    expect(next.of("token-rejected")).toEqual([{ type: "token-rejected", account: ACC, tool: "claude", reason: "org-refused" }]);
    expect(h.sync.notices()).toEqual([]);
  });

  async function queued() {
    const h = setup();
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 1, blob: claudeBlob("pool-tok") };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 1 };
    h.stores.claude.live = claudeBlob("pool-tok");
    h.sync.start();
    await flush();
    let sock = h.sockets.at(-1)!;
    sock.send = () => {
      throw new Error("InvalidStateError");
    };
    h.sync.reportRefusal({ account: ACC, tool: "claude", reason: "org-refused" });
    const reconnect = async (prepare?: (next: FakeSock) => void) => {
      sock.emit("close", 1006);
      await vi.advanceTimersByTimeAsync(31_000);
      sock = h.sockets.at(-1)!;
      sock.open();
      await flush();
      prepare?.(sock);
      sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
      await flush();
      return sock;
    };
    return { h, reconnect };
  }

  it("does not send a waiting report when the store holds another login by then", async () => {
    const { h, reconnect } = await queued();
    h.stores.claude.live = claudeBlob("personal-tok");
    const next = await reconnect();
    expect(next.of("token-rejected")).toEqual([]);
    expect(h.sync.notices()).toEqual([]);
  });

  it("does not send a waiting report when another place holds a personal login, though the main one is the pool login", async () => {
    const { h, reconnect } = await queued();
    h.stores.claude.extra = [claudeBlob("personal-file")];
    const next = await reconnect();
    expect(next.of("token-rejected")).toEqual([]);
    expect(h.sync.notices()).toEqual([]);
  });

  it("sends a waiting report when every place holds the pool login", async () => {
    const { h, reconnect } = await queued();
    h.stores.claude.extra = [claudeBlob("pool-tok")];
    const next = await reconnect();
    expect(next.of("token-rejected")).toHaveLength(1);
  });

  it("keeps the report and its notice when a store cannot be read, and sends it once it can", async () => {
    const { h, reconnect } = await queued();
    h.stores.claude.failRead = true;
    const first = await reconnect();
    expect(first.of("token-rejected")).toEqual([]);
    expect(h.sync.notices()).toEqual([{ tool: "claude", kind: "no-account", reason: "offline" }]);
    h.stores.claude.failRead = false;
    const second = await reconnect();
    expect(second.of("token-rejected")).toHaveLength(1);
  });

  it("keeps a waiting report when the socket refuses the frame, and sends it at the next sync", async () => {
    const { h, reconnect } = await queued();
    const first = await reconnect((sock) => {
      sock.send = () => {
        throw new Error("InvalidStateError");
      };
    });
    expect(first.of("token-rejected")).toEqual([]);
    expect(h.sync.notices()).toEqual([{ tool: "claude", kind: "no-account", reason: "offline" }]);
    const second = await reconnect();
    expect(second.of("token-rejected")).toEqual([{ type: "token-rejected", account: ACC, tool: "claude", reason: "org-refused" }]);
  });

  it("drops a waiting report when the tool uses another account by then", async () => {
    const h = setup();
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 1, blob: claudeBlob("tok") };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 1 };
    h.sync.start();
    await flush();
    const sock = h.sockets.at(-1)!;
    sock.send = () => {
      throw new Error("InvalidStateError");
    };
    h.sync.reportRefusal({ account: ACC, tool: "claude", reason: "unauthorized" });
    h.state.value.applied.claude = { account: ACC2, email: "b@x.com", version: 1 };
    sock.emit("close", 1006);
    await vi.advanceTimersByTimeAsync(1_100);
    const next = h.sockets.at(-1)!;
    next.open();
    await flush();
    next.push({ type: "current-result", accounts: {}, request_id: (next.last("current") as { request_id: string }).request_id });
    await flush();
    expect(next.of("token-rejected")).toEqual([]);
    expect(h.sync.notices()).toEqual([]);
  });

  it("names the applied account and its recorded login from one state read", async () => {
    const h = setup();
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 1, blob: claudeBlob("tok") };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 1 };
    expect(await h.sync.appliedLogin("claude")).toEqual({ account: ACC, blob: claudeBlob("tok") });
    expect(await h.sync.appliedLogin("codex")).toBeNull();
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

describe("a refused account leaves the device", () => {
  async function applied(over: { live?: LoginBlob | null } = {}) {
    const h = setup();
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 1, blob: claudeBlob("pool-tok") };
    h.state.value.accounts[ACC2] = { tool: "claude", email: "b@x.com", version: 1, blob: claudeBlob("pool-tok-2") };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 1, deliveryId: "d1" };
    h.state.value.appliedDeliveries.claude = "d1";
    h.stores.claude.live = over.live === undefined ? claudeBlob("pool-tok") : over.live;
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    return { h, sock };
  }

  it("an unsolicited assign-none removes the pool login and the assignment of that tool only", async () => {
    const { h, sock } = await applied();
    h.state.value.applied.codex = { account: CODEX, email: "c@x.com", version: 1 };
    sock.push({ type: "assign-none", tool: "claude", earliest_reset_at: null, reason: "refused" });
    await flush();
    expect(h.stores.claude.removed).toBe(1);
    expect(h.stores.codex.removed).toBe(0);
    expect(h.state.value.applied.claude).toBeUndefined();
    expect(h.state.value.appliedDeliveries.claude).toBeUndefined();
    expect(h.state.value.applied.codex).toBeDefined();
    expect(h.sync.notices()).toEqual([{ tool: "claude", kind: "no-account", reason: "refused" }]);
  });

  it("keeps a personal login in the store and still drops the assignment when refused", async () => {
    const { h, sock } = await applied({ live: claudeBlob("personal-tok") });
    sock.push({ type: "assign-none", tool: "claude", earliest_reset_at: null, reason: "refused" });
    await flush();
    expect(h.stores.claude.removed).toBe(0);
    expect(h.state.value.applied.claude).toBeUndefined();
    expect(h.sync.notices()).toEqual([{ tool: "claude", kind: "no-account", reason: "refused" }]);
  });

  it.each([["exhausted"], ["none_usable"], ["something-else"], [undefined]])("an unsolicited assign-none with reason %s keeps the login and the assignment and tells the user", async (reason) => {
    const { h, sock } = await applied();
    sock.push({ type: "assign-none", tool: "claude", earliest_reset_at: null, ...(reason ? { reason } : {}) });
    await flush();
    expect(h.stores.claude.removed).toBe(0);
    expect(h.state.value.applied.claude?.account).toBe(ACC);
    const known = reason === "exhausted" || reason === "none_usable";
    expect(h.sync.notices()).toEqual([{ tool: "claude", kind: "no-account", ...(known ? { reason } : {}) }]);
  });

  it("a tool that never had a pool account shows no notice, for either kind of assign-none", async () => {
    const { h, sock } = await applied();
    const pending = h.sync.assign("codex");
    await flush();
    sock.push({ type: "assign-none", tool: "codex", earliest_reset_at: null, reason: "none_usable", request_id: (sock.last("assign") as { request_id: string }).request_id });
    sock.push({ type: "assign-none", tool: "agy", earliest_reset_at: null, reason: "refused" });
    await flush();
    expect(await pending).toMatchObject({ kind: "none" });
    expect(h.sync.notices()).toEqual([]);
    expect(h.stores.agy.removed).toBe(0);
  });

  it.each([["remove", "failRemove"], ["read", "failRead"]] as const)("keeps the assignment and tries again when the store %s fails", async (_name, flag) => {
    const { h, sock } = await applied();
    h.stores.claude[flag] = true;
    sock.push({ type: "assign-none", tool: "claude", earliest_reset_at: null, reason: "refused" });
    await flush();
    expect(h.state.value.applied.claude?.account).toBe(ACC);
    expect(h.stores.claude.removed).toBe(0);
    expect(h.logs.join("\n")).not.toMatch(/taken off the device/);
    expect(h.logs.join("\n")).toMatch(/could not be removed; it is tried again/);
    h.stores.claude[flag] = false;
    await vi.advanceTimersByTimeAsync(61_000);
    expect(h.stores.claude.removed).toBe(1);
    expect(h.state.value.applied.claude).toBeUndefined();
    expect(h.logs.join("\n")).toMatch(/taken off the device/);
  });

  it("the watcher writes nothing back for a tool whose refused login is still being removed, and the retry still runs", async () => {
    const { h, sock } = await applied();
    const file = withFile(h.stores.claude);
    file.value = claudeBlob("pool-tok");
    let deleteWorks = false;
    // The keychain item cannot be deleted, the file is cleaned: what a failed removal leaves behind.
    h.stores.claude.remove = async () => {
      file.value = null;
      if (!deleteWorks) throw new Error("delete_failed");
      h.stores.claude.live = null;
    };
    sock.push({ type: "assign-none", tool: "claude", earliest_reset_at: null, reason: "refused" });
    await flush();
    expect(h.state.value.applied.claude?.account).toBe(ACC);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(file.writes).toEqual([]);
    expect(file.value).toBeNull();
    expect(h.state.value.applied.claude?.account).toBe(ACC);
    deleteWorks = true;
    await vi.advanceTimersByTimeAsync(61_000);
    expect(file.writes).toEqual([]);
    expect(h.state.value.applied.claude).toBeUndefined();
  });

  it("a use that still waits for its login does not put an account back after a refusal", async () => {
    const { h, sock } = await applied();
    sock.push({ type: "use", tool: "claude", account: ACC2, email: "b@x.com", version: 2, delivery_id: "d2" });
    await flush();
    sock.push({ type: "assign-none", tool: "claude", earliest_reset_at: null, reason: "refused" });
    await flush();
    expect(h.state.value.applied.claude).toBeUndefined();
    sock.push({ type: "login", account: ACC2, version: 2, blob: claudeBlob("pool-tok-2b") });
    await flush();
    expect(h.state.value.applied.claude).toBeUndefined();
    expect(h.stores.claude.writes).toEqual([]);
  });

  it("removes the pool login left in the store when a newer login of the account could not be written", async () => {
    const { h, sock } = await applied();
    h.stores.claude.live = undefined;
    sock.push({ type: "use", tool: "claude", account: ACC2, email: "b@x.com", version: 1, delivery_id: "d2" });
    await flush();
    expect(h.state.value.applied.claude?.account).toBe(ACC2);
    h.stores.claude.failWrite = true;
    sock.push({ type: "login", account: ACC2, version: 2, blob: claudeBlob("pool-tok-2b") });
    await flush();
    expect(h.state.value.needsApply.claude).toEqual({ account: ACC2 });
    sock.push({ type: "assign-none", tool: "claude", earliest_reset_at: null, reason: "refused" });
    await flush();
    expect(h.stores.claude.removed).toBe(1);
    expect(h.state.value.applied.claude).toBeUndefined();
  });

  it("removes the pool login applied before a restart when the first newer login could not be written", async () => {
    const { h, sock } = await applied();
    h.stores.claude.live = undefined;
    h.stores.claude.writes.push(claudeBlob("pool-tok"));
    h.stores.claude.failWrite = true;
    sock.push({ type: "login", account: ACC, version: 2, blob: claudeBlob("pool-tok-b") });
    await flush();
    expect(h.state.value.needsApply.claude).toEqual({ account: ACC });
    sock.push({ type: "assign-none", tool: "claude", earliest_reset_at: null, reason: "refused" });
    await flush();
    expect(h.stores.claude.removed).toBe(1);
    expect(h.state.value.applied.claude).toBeUndefined();
  });

  it("removes the pool login applied before a restart when a refresh result and a newer login could not be written", async () => {
    const h = setup({ refresh: async () => claudeWithRefresh("pool-tok-b", "r-new") });
    h.state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 1, blob: claudeBlob("pool-tok") };
    h.state.value.applied.claude = { account: ACC, email: "a@x.com", version: 1, deliveryId: "d1" };
    h.state.value.appliedDeliveries.claude = "d1";
    h.stores.claude.writes.push(claudeBlob("pool-tok"));
    const sock = await h.connect();
    sock.push({ type: "current-result", accounts: {}, request_id: (sock.last("current") as { request_id: string }).request_id });
    await flush();
    h.stores.claude.failWrite = true;
    sock.push({ type: "refresh-now", account: ACC, version: 1, lease_id: "L1", refresh_token: "r-1" });
    await flush();
    expect(sock.of("refresh-done")).toHaveLength(1);
    sock.push({ type: "login", account: ACC, version: 2, blob: claudeBlob("pool-tok-c") });
    await flush();
    expect(h.state.value.needsApply.claude).toEqual({ account: ACC });
    sock.push({ type: "assign-none", tool: "claude", earliest_reset_at: null, reason: "refused" });
    await flush();
    expect(h.stores.claude.removed).toBe(1);
    expect(h.state.value.applied.claude).toBeUndefined();
  });

  it("a use that arrives before the retry cancels the removal", async () => {
    const { h, sock } = await applied();
    h.stores.claude.failRemove = true;
    sock.push({ type: "assign-none", tool: "claude", earliest_reset_at: null, reason: "refused" });
    await flush();
    sock.push({ type: "use", tool: "claude", account: ACC2, email: "b@x.com", version: 1, delivery_id: "d2" });
    await flush();
    h.stores.claude.failRemove = false;
    await vi.advanceTimersByTimeAsync(61_000);
    expect(h.stores.claude.removed).toBe(0);
    expect(h.state.value.applied.claude?.account).toBe(ACC2);
  });

  it("an answer to a question keeps the login and the assignment, and still tells the user", async () => {
    const { h, sock } = await applied();
    const pending = h.sync.assign("claude");
    await flush();
    const asked = sock.last("assign") as { request_id: string };
    sock.push({ type: "assign-none", tool: "claude", earliest_reset_at: 99, reason: "exhausted", request_id: asked.request_id });
    await flush();
    expect(await pending).toEqual({ kind: "none", earliestResetAt: 99, reason: "exhausted" });
    expect(h.stores.claude.removed).toBe(0);
    expect(h.state.value.applied.claude?.account).toBe(ACC);
    expect(h.sync.notices()).toEqual([{ tool: "claude", kind: "no-account", reason: "exhausted" }]);
  });

  it("shows no reason that is not in the fixed list", async () => {
    const { h, sock } = await applied();
    sock.push({ type: "assign-none", tool: "claude", earliest_reset_at: null, reason: "<b>sk-leak</b>" });
    await flush();
    expect(h.sync.notices()).toEqual([{ tool: "claude", kind: "no-account" }]);
    expect(h.state.value.applied.claude?.account).toBe(ACC);
  });

  it("a use after a refusal clears the notice and asks to restart the sessions", async () => {
    const { h, sock } = await applied();
    expect(h.sync.reportRefusal({ account: ACC, tool: "claude", reason: "org-refused" })).toBe(true);
    sock.push({ type: "use", tool: "claude", account: ACC2, email: "b@x.com", version: 1, delivery_id: "d2" });
    await flush();
    expect(h.state.value.applied.claude?.account).toBe(ACC2);
    expect(h.sync.notices()).toEqual([{ tool: "claude", kind: "restart", email: "b@x.com" }]);
  });

  it("a move that no refusal caused asks for no restart", async () => {
    const { h, sock } = await applied();
    sock.push({ type: "use", tool: "claude", account: ACC2, email: "b@x.com", version: 1, delivery_id: "d2" });
    await flush();
    expect(h.sync.notices()).toEqual([]);
  });

  it("a notice ends after its time", async () => {
    const { h, sock } = await applied();
    sock.push({ type: "assign-none", tool: "claude", earliest_reset_at: null, reason: "refused" });
    await flush();
    await vi.advanceTimersByTimeAsync(6 * 3_600_000 + 1);
    expect(h.sync.notices()).toEqual([]);
  });

  it("frames and logs of a refusal carry no login material", async () => {
    const { h, sock } = await applied();
    h.sync.reportRefusal({ account: ACC, tool: "claude", reason: "org-refused" });
    sock.push({ type: "assign-none", tool: "claude", earliest_reset_at: null, reason: "refused" });
    await flush();
    const text = JSON.stringify(sock.sent) + h.logs.join("\n") + JSON.stringify(h.sync.notices());
    expect(text).not.toContain("pool-tok");
    expect(text).not.toContain("personal-tok");
    expect(text).not.toContain("Bearer");
  });
});

describe("capture on the channel", () => {
  const frame = new Uint8Array([1, 1, 2, 3]);
  const answer = (id: string) => ({ type: "capture-result", request_id: id, status: 200, data: { ack: true } });

  it("writes a capture message as a binary frame and hands its answer to the owner without the account lock", async () => {
    const { connect, sync } = setup();
    const got: unknown[] = [];
    sync.onCaptureResult((f) => got.push(f));
    const sock = await connect();
    expect(sync.sendCapture(frame)).toBe("sent");
    expect(sock.binary).toEqual([frame]);
    sock.push(answer("r1"));
    // No flush: the answer is delivered at once, before any account handler could run.
    expect(got).toEqual([answer("r1")]);
  });

  it("an answer arrives while a slow account handler holds the lock", async () => {
    const { connect, sync, state, stores } = setup();
    state.value.accounts[ACC] = { tool: "claude", email: "a@x.com", version: 2, blob: claudeBlob("a") };
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    stores.claude.write = async () => void (await gate);
    const got: unknown[] = [];
    sync.onCaptureResult((f) => got.push(f));
    const sock = await connect();
    sock.push({ type: "use", tool: "claude", account: ACC, email: "a@x.com", version: 2, delivery_id: "d-1" });
    await flush();
    expect(sock.of("ack")).toEqual([]);
    sock.push(answer("r1"));
    await flush();
    expect(got).toHaveLength(1);
    expect(sock.of("ack")).toEqual([]);
    release();
    await flush();
    expect(sock.of("ack")).toHaveLength(1);
  });

  it("is offline without a socket, and when the socket refuses the frame", async () => {
    const { connect, sync } = setup();
    expect(sync.sendCapture(frame)).toBe("offline");
    const sock = await connect();
    sock.send = () => {
      throw new Error("not open");
    };
    expect(sync.sendCapture(frame)).toBe("offline");
  });

  it("is busy while bytes written before it are not out, and an account frame is written at once, ahead of the next capture message", async () => {
    const { connect, sync } = setup();
    const sock = await connect();
    expect(sync.sendCapture(frame)).toBe("sent");
    // 60,000 bytes of the message are still in the platform's buffer.
    sock.buffered = 60_000;
    expect(sync.sendCapture(frame)).toBe("busy");
    const before = sock.of("assign").length;
    void sync.assign("claude");
    await flush();
    expect(sock.of("assign")).toHaveLength(before + 1);
    expect(sock.binary).toHaveLength(1);
    sock.buffered = 0;
    expect(sync.sendCapture(frame)).toBe("sent");
    expect(sock.binary).toHaveLength(2);
  });

  it("a runtime that reports no byte count is never taken as nothing waiting: a message without an answer holds the slot", async () => {
    const { connect, sync } = setup();
    const sock = await connect();
    sock.buffered = null;
    expect(sync.sendCapture(frame)).toBe("sent");
    expect(sync.sendCapture(frame)).toBe("busy");
    // Any capture answer frees the slot, also the answer of an older message.
    sock.push(answer("late"));
    expect(sync.sendCapture(frame)).toBe("sent");
    expect(sync.sendCapture(frame)).toBe("busy");
    // A known byte count of nothing frees it as well (the message is written, only its answer is missing).
    sock.buffered = 0;
    expect(sync.sendCapture(frame)).toBe("sent");
  });

  it("a close and a stop fail what is in flight, and a new socket starts with a free slot", async () => {
    const { connect, sync, sockets } = setup();
    const closed = vi.fn();
    sync.onCaptureClosed(closed);
    const sock = await connect();
    sock.buffered = null;
    expect(sync.sendCapture(frame)).toBe("sent");
    sock.emit("close", 1006);
    expect(closed).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_000);
    const next = sockets.at(-1)!;
    expect(next).not.toBe(sock);
    next.buffered = null;
    next.open();
    await flush();
    expect(sync.sendCapture(frame)).toBe("sent");
    sync.stop();
    expect(closed).toHaveBeenCalledTimes(2);
  });

  it("drops the channel with a normal close code, and the usual reconnect follows", async () => {
    const { connect, sync, sockets } = setup();
    const sock = await connect();
    sync.dropChannel();
    expect(sock.closeCode).toBe(1000);
    sock.emit("close", 1000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sockets).toHaveLength(2);
  });
});

describe("skill copies over the device channel", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts a run on each open and on each nudge, and a slow run does not hold up a login frame", async () => {
    const causes: string[] = [];
    // A run that never ends, as a large upload on a slow link would.
    const onSkillCopies = (cause: "nudge" | "open") => {
      causes.push(cause);
      return new Promise<void>(() => {});
    };
    const { connect, onSynced } = setup({ onSkillCopies });
    const sock = await connect();
    expect(causes).toEqual(["open"]);

    sock.push({ type: "skill-copies" });
    sock.push({ type: "current-result", accounts: {}, request_id: sock.last("current")!.request_id });
    await flush();

    expect(causes).toEqual(["open", "nudge"]);
    expect(onSynced).toHaveBeenCalledTimes(1);
  });
});
