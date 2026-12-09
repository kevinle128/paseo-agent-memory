import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { chainOpenSteps } from "../../server/agy-gateway-env";
import { STRIPPED_ENV_VARS } from "../../server/account-env";
import { createDeviceAgent, type DeviceAgent } from "../../server/device-agent";
import { ensureDataDir } from "../../server/data-dir";
import type { Keychain } from "../../server/login-store";
import { createStore, type Store } from "../../server/store";

/**
 * Opt-in end-to-end run of the device agent against a real Core built from the device-login branch.
 *   PAM_E2E_CORE_DIR=<checkout of MemoryCore, dependencies installed>  npx vitest run tests/e2e/device-agent.e2e.test.ts
 * Core runs on its own port and data directory; the plugin runs on a temporary home with a fake keychain, a file
 * login store and a stub token endpoint, so no real login, keychain item or provider account is touched.
 */
const CORE_DIR = process.env.PAM_E2E_CORE_DIR ?? "";
const PORT = Number(process.env.PAM_E2E_PORT ?? 18461);
const exec = promisify(execFile);

const farFuture = () => Date.now() + 8 * 3600_000;
const claudeLogin = (name: string, expiresAt = farFuture()) => ({
  claudeAiOauth: { accessToken: `${name}-token`, refreshToken: `${name}-refresh`, expiresAt, scopes: ["user:inference"], subscriptionType: "max" },
});
const jwt = (expSeconds: number) => `h.${Buffer.from(JSON.stringify({ exp: expSeconds })).toString("base64url")}.s`;
const codexLogin = (name: string, hours = 8, tag = "") => ({
  OPENAI_API_KEY: null,
  tokens: { access_token: jwt(Math.floor(Date.now() / 1000) + hours * 3600), refresh_token: `${name}-refresh${tag}`, id_token: `${name}-id`, account_id: `acc-${name}` },
});

async function waitFor<T>(what: string, fn: () => Promise<T | false | undefined> | T | false | undefined, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

class FakeKeychain implements Keychain {
  async read() { return null; }
  async write() { throw new Error("User interaction is not allowed"); }
  async remove() {}
}

describe.skipIf(!CORE_DIR)("device agent against a real Core", () => {
  let core: ChildProcess;
  let work: string;
  let keys: { adminKey: string; plugin: { key: string; keyId: string }; seeder: { key: string; keyId: string } };
  let home: string;
  let dir: string;
  let store: Store;
  let agent: DeviceAgent;
  let seeder: WebSocket;
  const seederFrames: Record<string, unknown>[] = [];
  let heartbeat: ReturnType<typeof setInterval>;
  let tokenStub: http.Server;
  const refreshCalls: string[] = [];
  const logs: string[] = [];

  const corePost = async (path: string, body: unknown, key = keys.adminKey) => {
    const response = await fetch(`http://127.0.0.1:${PORT}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-tdai-service-id": "default", "x-tdai-user-key": key },
      body: JSON.stringify(body),
    });
    return (await response.json()) as { code: number; message: string; data: any };
  };
  const seederSend = (message: unknown) => seeder.send(JSON.stringify(message));
  const seederReply = (type: string, since: number) => seederFrames.slice(since).find((f) => f.type === type);

  beforeAll(async () => {
    work = await mkdtemp(join(tmpdir(), "pam-e2e-core-"));
    const keysFile = join(work, "keys.json");
    core = spawn("node", ["--import", "tsx", join(__dirname, "support", "core-launcher.ts")], {
      cwd: CORE_DIR,
      env: { ...process.env, PORT: String(PORT), WORK_DIR: join(work, "data"), KEYS_FILE: keysFile },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let coreOut = "";
    core.stdout!.on("data", (c: Buffer) => (coreOut += c.toString()));
    core.stderr!.on("data", (c: Buffer) => (coreOut += c.toString()));
    await waitFor("core ready", () => coreOut.includes("READY"), 90_000).catch((e) => {
      throw new Error(`${e.message}\n${coreOut.slice(-2000)}`);
    });
    keys = JSON.parse(await readFile(keysFile, "utf8"));
    expect(keys.plugin.key && keys.seeder.key).toBeTruthy();

    // The stub provider endpoint: one new token pair per call.
    tokenStub = http.createServer((req, res) => {
      refreshCalls.push(req.url ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ access_token: `refreshed-${refreshCalls.length}`, refresh_token: `rotated-${refreshCalls.length}`, expires_in: 28800 }));
    });
    await new Promise<void>((r) => tokenStub.listen(0, "127.0.0.1", r));
    const stubPort = (tokenStub.address() as AddressInfo).port;

    home = await mkdtemp(join(tmpdir(), "pam-e2e-home-"));
    dir = join(home, "data");
    await ensureDataDir(dir);
    store = createStore(dir);
    const origin = `http://127.0.0.1:${PORT}`;
    await store.writeCredential({
      version: 1,
      origin,
      instanceId: "default",
      installId: "e2e-install-0001",
      keyId: keys.plugin.keyId,
      key: keys.plugin.key,
      expiresAt: new Date(Date.now() + 30 * 86400_000).toISOString(),
      account: { userId: "e2e", username: "e2e" },
      teams: [],
      deviceName: "e2e",
      savedAt: new Date().toISOString(),
    });
    agent = createDeviceAgent({
      store,
      dir,
      paths: { home, shell: "/bin/zsh" },
      env: { ...process.env, AGENT_MEMORY_CORE_URL: origin, PAM_TOKEN_ENDPOINTS: JSON.stringify({ claude: `http://127.0.0.1:${stubPort}/claude` }) },
      platform: "linux",
      keychain: new FakeKeychain(),
      watchMs: 500,
      readSettingsOrigin: async () => origin,
      now: Date.now,
      log: (m) => logs.push(m),
    });
    seeder = new WebSocket(`ws://127.0.0.1:${PORT}/v1/devices/connect`, { headers: { "x-tdai-user-key": keys.seeder.key, "x-tdai-service-id": "default" } });
    seeder.on("message", (d) => seederFrames.push(JSON.parse(d.toString())));
    await new Promise<void>((resolve, reject) => {
      seeder.once("open", () => resolve());
      seeder.once("error", reject);
    });
    heartbeat = setInterval(() => seederSend({ type: "heartbeat", os: "e2e-seeder", device_now: Date.now() }), 10_000);
    seederSend({ type: "heartbeat", os: "e2e-seeder", device_now: Date.now() });
  }, 120_000);

  afterAll(async () => {
    clearInterval(heartbeat);
    seeder?.close();
    await agent?.stop();
    tokenStub?.close();
    core?.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 500));
    if (core && core.exitCode === null && core.signalCode === null) core.kill("SIGKILL");
    if (work) await rm(work, { recursive: true, force: true });
    if (home) await rm(home, { recursive: true, force: true });
  });

  async function upload(account: string, tool: string, email: string, blob: unknown, base = 0) {
    const since = seederFrames.length;
    seederSend({ type: "upload", account, base_version: base, blob, provider: tool, email, label: email });
    const reply = await waitFor(`upload reply ${account}`, () => seederReply("ack", since) ?? seederReply("rejected", since));
    expect(reply).toMatchObject({ type: "ack", account });
    return (reply as { version: number }).version;
  }

  it("connects with the device key and syncs", async () => {
    await upload("claude:a@x.com", "claude", "a@x.com", claudeLogin("seed-a"));
    await upload("claude:b@x.com", "claude", "b@x.com", claudeLogin("seed-b"));
    await upload("codex:c@x.com", "codex", "c@x.com", codexLogin("seed-c"));
    await agent.start();
    await waitFor("synced", () => agent.sync.state() === "synced");
    const overview = await corePost("/v1/devices/overview", {});
    const online = (overview.data.devices as { online: boolean; os: string }[]).filter((d) => d.online);
    expect(online.length).toBe(2);
  }, 60_000);

  let applied = "";
  let other = "";

  it("opens a session: assign gets a use, the login is written to the store and acked", async () => {
    const hook = chainOpenSteps(agent.sessionOpenHook, agent.stripHook);
    await hook({ request: { provider: "claude", env: {}, mcpServers: {} } });
    const file = join(home, ".claude", ".credentials.json");
    const saved = JSON.parse(await readFile(file, "utf8"));
    expect(saved.claudeAiOauth.accessToken).toMatch(/^seed-[ab]-token$/);
    expect(((await stat(file)).mode & 0o777)).toBe(0o600);
    applied = saved.claudeAiOauth.accessToken === "seed-a-token" ? "claude:a@x.com" : "claude:b@x.com";
    other = applied === "claude:a@x.com" ? "claude:b@x.com" : "claude:a@x.com";
    const current = await corePost("/v1/devices/current", {}, keys.plugin.key);
    expect(current.data.accounts.claude.account).toBe(applied);
    const state = await store.readAgentState();
    expect(state.applied.claude?.account).toBe(applied);
    expect(state.appliedDeliveries.claude).toBeTruthy();

    await hook({ request: { provider: "codex", env: {}, mcpServers: {} } });
    const codexFile = join(home, ".codex", "auth.json");
    expect(JSON.parse(await readFile(codexFile, "utf8")).OPENAI_API_KEY).toBeNull();
    expect(((await stat(codexFile)).mode & 0o777)).toBe(0o600);
    expect((await store.readAgentState()).applied.codex?.runningSessionsKeepOldAccount).toBe(true);
  }, 60_000);

  it("refresh-now: refreshes from this machine, journals, sends refresh-done and clears the journal on ack", async () => {
    // A login that expires inside Core's refresh window makes Core ask the device that uses the account.
    const version = (await store.readAgentState()).accounts[applied]!.version;
    const name = applied === "claude:a@x.com" ? "seed-a" : "seed-b";
    await upload(applied, "claude", applied.split(":")[1]!, claudeLogin(`${name}-near`, Date.now() + 5 * 60_000), version);
    await waitFor("one provider call", () => refreshCalls.length >= 1);
    expect(refreshCalls[0]).toBe("/claude");
    await waitFor("journal cleared after ack", async () => {
      const state = await store.readAgentState();
      return state.journal.length === 0 && state.accounts[applied]!.version >= version + 2 ? state : false;
    });
    const saved = JSON.parse(await readFile(join(home, ".claude", ".credentials.json"), "utf8"));
    expect(saved.claudeAiOauth.accessToken).toBe("refreshed-1");
    expect(saved.claudeAiOauth.refreshToken).toBe("rotated-1");
    const overview = await corePost("/v1/devices/overview", {});
    const account = (overview.data.accounts as { account: string; version: number }[]).find((a) => a.account === applied)!;
    expect(account.version).toBe((await store.readAgentState()).accounts[applied]!.version);
  }, 60_000);

  it("watches the tool's store: uploads a login the tool refreshed itself, and leaves a login of another account alone", async () => {
    const file = join(home, ".claude", ".credentials.json");
    const email = applied.split(":")[1]!;
    const identity = async (who: string) => writeFile(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: who } }));
    const versionBefore = (await store.readAgentState()).accounts[applied]!.version;

    // Another account's login in the store: nothing is uploaded and the assignment stays.
    await identity("someone-else@x.com");
    await writeFile(file, JSON.stringify({ claudeAiOauth: claudeLogin("intruder", Date.now() + 12 * 3600_000).claudeAiOauth }), { mode: 0o600 });
    await waitFor("foreign mark", async () => (await store.readAgentState()).foreign.claude?.reason === "mismatch");
    await new Promise((r) => setTimeout(r, 1500));
    expect((await corePost("/v1/devices/overview", {})).data.accounts.find((a: { account: string }) => a.account === applied).version).toBe(versionBefore);
    expect((await store.readAgentState()).applied.claude?.account).toBe(applied);

    // The assigned account's own login, refreshed by the tool: it is uploaded with the base version.
    await identity(email);
    await writeFile(file, JSON.stringify({ claudeAiOauth: claudeLogin("tool-refreshed", Date.now() + 12 * 3600_000).claudeAiOauth, mcpOAuth: { keep: "me" } }), { mode: 0o600 });
    await waitFor("upload acked", async () => {
      const state = await store.readAgentState();
      return state.journal.length === 0 && state.accounts[applied]!.version === versionBefore + 1 && !state.foreign.claude;
    });
    const stored = (await store.readAgentState()).accounts[applied]!.blob;
    expect(JSON.stringify(stored)).toContain("tool-refreshed-token");
    expect(JSON.stringify(stored)).not.toContain("mcpOAuth");
  }, 60_000);

  it("/sub shows the account and switches it", async () => {
    const script = join(dir, "sub.sh");
    const shown = JSON.parse((await exec("sh", [script, "claude"])).stdout);
    expect(shown).toMatchObject({ ok: true, accounts: { claude: { account: applied } } });
    const email = other.split(":")[1]!;
    const switched = JSON.parse((await exec("sh", [script, "claude", email])).stdout);
    expect(switched).toEqual({ ok: true, tool: "claude", email });
    await waitFor("store holds the other account", async () => {
      const saved = JSON.parse(await readFile(join(home, ".claude", ".credentials.json"), "utf8"));
      return saved.claudeAiOauth.accessToken === (other === "claude:a@x.com" ? "seed-a-token" : "seed-b-token");
    });
    const current = await corePost("/v1/devices/current", {}, keys.plugin.key);
    expect(current.data.accounts.claude.account).toBe(other);
    const refused = JSON.parse((await exec("sh", [script, "claude", "nobody@x.com"])).stdout);
    expect(refused).toMatchObject({ ok: false });
  }, 60_000);

  it("after a move, a login an old Codex process refreshed for the old account is saved to that account and the assigned one is put back", async () => {
    const authFile = join(home, ".codex", "auth.json");
    const accountOnDisk = async () => JSON.parse(await readFile(authFile, "utf8")).tokens.account_id as string;
    const oldAccount = (await store.readAgentState()).applied.codex!.account;
    const oldName = "seed-c";
    await upload("codex:d@x.com", "codex", "d@x.com", codexLogin("seed-d"));
    const switched = JSON.parse((await exec("sh", [join(dir, "sub.sh"), "codex", "d@x.com"])).stdout);
    expect(switched).toMatchObject({ ok: true });
    await waitFor("the store holds D", async () => (await accountOnDisk()) === "acc-seed-d");
    const versionOf = async (account: string) => (await corePost("/v1/devices/overview", {})).data.accounts.find((a: { account: string }) => a.account === account).version as number;
    const before = await versionOf(oldAccount);
    // The old process refreshes C and writes it where D now is.
    await writeFile(authFile, JSON.stringify(codexLogin(oldName, 12, "-by-old-process")), { mode: 0o600 });
    await waitFor("saved to C and D put back", async () => {
      const state = await store.readAgentState();
      return (await accountOnDisk()) === "acc-seed-d" && state.journal.length === 0 && !state.foreign.codex && (await versionOf(oldAccount)) === before + 1;
    });
    expect((await store.readAgentState()).applied.codex?.account).toBe("codex:d@x.com");
  }, 60_000);

  it("strips API keys and base URLs from the session env and writes the unset lines to the shell profile", async () => {
    const hook = chainOpenSteps(agent.sessionOpenHook, agent.stripHook);
    const out = await hook({
      request: { provider: "claude", env: { ANTHROPIC_API_KEY: "k", OPENAI_BASE_URL: "http://x", AGY_LLM_GATEWAY_URL: "http://y", KEEP: "1" }, mcpServers: {} },
    });
    // The machine's own daemon env may hold some of these; they come back blank, never with a value.
    const env: Record<string, string> = out?.env ?? {};
    expect(env.KEEP).toBe("1");
    for (const name of STRIPPED_ENV_VARS) expect(env[name] ?? "").toBe("");
    expect(await readFile(join(home, ".zshrc"), "utf8")).toContain("unset ANTHROPIC_API_KEY");
    expect(await readFile(join(home, ".claude", "commands", "sub.md"), "utf8")).toContain("sub.sh");
  });

  it("revoking the device closes the channel and wipes what the machine holds", async () => {
    // A device key acts for itself only: it cannot revoke another device, nor disable an account.
    expect((await corePost("/v1/devices/revoke", { device_id: keys.seeder.keyId }, keys.plugin.key)).code).toBe(403);
    expect((await corePost("/v1/devices/account", { account: applied, enabled: false }, keys.plugin.key)).code).toBe(403);
    const revoke = await corePost("/v1/devices/revoke", { device_id: keys.plugin.keyId });
    expect(revoke).toMatchObject({ code: 0 });
    await waitFor("channel closed", () => agent.sync.state() === "off", 15_000);
    const state = await store.readAgentState();
    expect(state.accounts).toEqual({});
    expect(state.journal).toEqual([]);
    await expect(stat(join(dir, "login-backups"))).rejects.toThrow();
  }, 60_000);

  it("never printed a token or key to the log", () => {
    const text = logs.join("\n");
    for (const secret of [keys.plugin.key, keys.seeder.key, "seed-a", "seed-b", "refreshed-", "rotated-"]) expect(text).not.toContain(secret);
  });
});
