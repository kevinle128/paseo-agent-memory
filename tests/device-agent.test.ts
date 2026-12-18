import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Sock } from "../server/account-sync";
import { createDeviceAgent } from "../server/device-agent";
import { recorderAppliedProof } from "../server/recorder-service";
import { ensureDataDir } from "../server/data-dir";
import { createStore, type CredentialFile } from "../server/store";

const dirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

type FakeSock = Sock & {
  closed: boolean;
  sent: Record<string, unknown>[];
  open(): void;
  /** Core answers the `current` request that ends the sync. */
  answerSync(): void;
  /** A message from Core. */
  push(message: Record<string, unknown>): void;
};

function fakeSock(): FakeSock {
  const handlers: Record<string, ((arg?: unknown) => void)[]> = {};
  const sock = {
    closed: false,
    sent: [] as Record<string, unknown>[],
    send(data: string) { sock.sent.push(JSON.parse(data)); },
    close() { sock.closed = true; },
    on(event: string, cb: (arg?: unknown) => void) { (handlers[event] ??= []).push(cb); },
    open() { for (const cb of handlers.open ?? []) cb(); },
    push(message: Record<string, unknown>) {
      for (const cb of handlers.message ?? []) cb(JSON.stringify(message));
    },
    answerSync() {
      const request = sock.sent.find((m) => m.type === "current");
      for (const cb of handlers.message ?? []) cb(JSON.stringify({ type: "current-result", accounts: {}, request_id: request?.request_id }));
    },
  };
  return sock as unknown as FakeSock;
}

async function setup(env: NodeJS.ProcessEnv = {}, recorder?: import("../server/device-agent").DeviceAgentDeps["recorder"], captureWipe?: () => Promise<void>, origins?: { credential: string; settings: string }, extra: Partial<import("../server/device-agent").DeviceAgentDeps> = {}) {
  const home = await mkdtemp(join(tmpdir(), "pam-agent-"));
  dirs.push(home);
  const dir = join(home, "data");
  // A machine with the tools installed: the /sub commands go only into the config directories that exist.
  await mkdir(join(home, ".claude"), { recursive: true });
  await mkdir(join(home, ".codex"), { recursive: true });
  await ensureDataDir(dir);
  const store = createStore(dir);
  const credential: CredentialFile = {
    version: 1,
    origin: origins?.credential ?? "https://am.example.net",
    instanceId: "default",
    installId: "11111111-2222-3333-4444-555555555555",
    keyId: "key-abcd",
    key: "fake-key-value-for-tests",
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    account: { userId: "u1", username: "an" },
    teams: [],
    deviceName: "laptop",
    savedAt: new Date().toISOString(),
  };
  await store.writeCredential(credential);
  const opened: { url: string; headers: Record<string, string>; sock: FakeSock }[] = [];
  const agent = createDeviceAgent({
    store,
    dir,
    paths: { home, shell: "/bin/zsh" },
    env,
    platform: "linux",
    recorder,
    captureWipe,
    readSettingsOrigin: async () => origins?.settings ?? credential.origin,
    now: Date.now,
    log: () => {},
    openSocket: (url, headers) => {
      const sock = fakeSock();
      opened.push({ url, headers, sock });
      return sock;
    },
    ...extra,
  });
  return { agent, store, home, dir, opened };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

async function until(check: () => Promise<boolean> | boolean, ms = 3_000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timeout");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("device agent", () => {
  it("connects with the device key to the address of the login, as a socket address", async () => {
    const { agent, opened } = await setup();
    await agent.start();
    await until(() => opened.length === 1);
    expect(opened[0]!.url).toBe("wss://am.example.net/v1/devices/connect");
    expect(opened[0]!.headers).toEqual({
      "x-tdai-user-key": "fake-key-value-for-tests",
      "x-tdai-service-id": "default",
      "x-tdai-install-id": "11111111-2222-3333-4444-555555555555",
    });
    await agent.stop();
  });

  it("keeps the channel open for a login saved with the old default address once the settings use the new default", async () => {
    const { agent, opened } = await setup({}, undefined, undefined, {
      credential: "https://vtc.taildae6a9.ts.net:8126",
      settings: "https://am.vtczone.vn",
    });
    await agent.start();
    await until(() => opened.length === 1);
    expect(opened[0]!.url).toBe("wss://vtc.taildae6a9.ts.net:8126/v1/devices/connect");
    await agent.stop();
  });

  describe("agy as an installed tool", () => {
    const agyFile = (home: string) => join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    async function heartbeatTools(platform: NodeJS.Platform, content?: unknown) {
      const { agent, opened, home } = await setup({}, undefined, undefined, undefined, { platform });
      await mkdir(join(home, ".gemini", "antigravity-cli"), { recursive: true });
      if (content !== undefined) await writeFile(agyFile(home), JSON.stringify(content));
      await agent.start();
      await until(() => opened.length === 1);
      opened[0]!.sock.open();
      await until(() => opened[0]!.sock.sent.some((m) => m.type === "heartbeat"));
      const tools = (opened[0]!.sock.sent.find((m) => m.type === "heartbeat") as { tools: string[] }).tools;
      await agent.stop();
      return tools;
    }

    it("is reported on linux when the agy file holds a token", async () => {
      expect(await heartbeatTools("linux", { token: { access_token: "a" }, auth_method: "consumer" })).toContain("agy");
    });

    it("is not reported on linux when the agy file is missing or has no token", async () => {
      expect(await heartbeatTools("linux")).not.toContain("agy");
      expect(await heartbeatTools("linux", { other: 1 })).not.toContain("agy");
    });

    it("is still reported on linux after a log out removed the token file", async () => {
      let clock = Date.now();
      const { agent, opened, home } = await setup({}, undefined, undefined, undefined, { platform: "linux", now: () => clock });
      await mkdir(join(home, ".gemini", "antigravity-cli"), { recursive: true });
      await writeFile(agyFile(home), JSON.stringify({ token: { access_token: "a" }, auth_method: "consumer" }));
      const toolsOf = async (index: number) => {
        await until(() => opened.length === index + 1);
        opened[index]!.sock.open();
        await until(() => opened[index]!.sock.sent.some((m) => m.type === "heartbeat"));
        return (opened[index]!.sock.sent.find((m) => m.type === "heartbeat") as { tools: string[] }).tools;
      };
      await agent.start();
      expect(await toolsOf(0)).toContain("agy");
      await agent.stop();
      await rm(agyFile(home), { force: true });
      clock += 120_000;
      await agent.start();
      expect(await toolsOf(1)).toContain("agy");
      await agent.stop();
    });

    it("is never reported on win32", async () => {
      expect(await heartbeatTools("win32", { token: { access_token: "a" } })).not.toContain("agy");
    });
  });

  it("reports the installed Client Types and the session counts in its heartbeat", async () => {
    // The test home has the Claude and Codex config directories; omp and agy are not there.
    const { agent, opened } = await setup();
    await agent.start();
    await until(() => opened.length === 1);
    opened[0]!.sock.open();
    await until(() => opened[0]!.sock.sent.some((m) => m.type === "heartbeat"));
    expect(opened[0]!.sock.sent.find((m) => m.type === "heartbeat")).toMatchObject({ tools: ["claude", "codex"], sessions: { claude: 0, codex: 0, agy: 0 } });
    await agent.stop();
  });

  it("does not list Antigravity as installed off macOS: its login can only be written there", async () => {
    const { agent, home, opened } = await setup();
    await mkdir(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    await agent.start();
    await until(() => opened.length === 1);
    opened[0]!.sock.open();
    await until(() => opened[0]!.sock.sent.some((m) => m.type === "heartbeat"));
    expect(opened[0]!.sock.sent.find((m) => m.type === "heartbeat")!.tools).toEqual(["claude", "codex"]);
    await agent.stop();
  });

  it("uses AGENT_MEMORY_CORE_URL when it is set", async () => {
    const { agent, opened } = await setup({ AGENT_MEMORY_CORE_URL: "http://127.0.0.1:18461" });
    await agent.start();
    await until(() => opened.length === 1);
    expect(opened[0]!.url).toBe("ws://127.0.0.1:18461/v1/devices/connect");
    await agent.stop();
  });

  it("writes the profile block and the /sub files only once Core has answered, and wipes them with the logins", async () => {
    const { agent, home, dir, opened } = await setup();
    await agent.start();
    await until(() => opened.length === 1);
    // Core's device feature may be off: nothing outside the plugin's directory changes before it answers.
    await expect(stat(join(home, ".zshrc"))).rejects.toThrow();
    await expect(stat(join(home, ".claude", "commands", "sub.md"))).rejects.toThrow();
    await until(() => opened.length === 1);
    opened[0]!.sock.open();
    await until(() => opened[0]!.sock.sent.some((m) => m.type === "current"));
    opened[0]!.sock.answerSync();
    await until(() => stat(join(home, ".claude", "commands", "sub.md")).then(() => true, () => false));
    expect(await readFile(join(home, ".zshrc"), "utf8")).toContain("unset ANTHROPIC_API_KEY");
    expect(await readFile(join(home, ".claude", "commands", "sub.md"), "utf8")).toContain(join(dir, "sub.sh"));
    await writeFile(join(dir, "injections.jsonl"), "{}\n");
    await agent.wipeLocal();
    await expect(stat(join(dir, "sub-endpoint"))).rejects.toThrow();
    await expect(stat(join(dir, "injections.jsonl"))).rejects.toThrow();
    expect(await readFile(join(home, ".zshrc"), "utf8")).not.toContain("unset ANTHROPIC_API_KEY");
    await expect(stat(join(home, ".claude", "commands", "sub.md"))).rejects.toThrow();
    await agent.stop();
  });

  it("stop waits for the files that the first answer of Core started to write", async () => {
    const { agent, home, opened } = await setup();
    await agent.start();
    await until(() => opened.length === 1);
    opened[0]!.sock.open();
    await until(() => opened[0]!.sock.sent.some((m) => m.type === "current"));
    opened[0]!.sock.answerSync();
    // Stopped at once: when it returns, the install that the answer started has finished, so nothing changes later.
    await until(() => agent.sync.state() === "synced");
    await agent.stop();
    expect((await readFile(join(home, ".claude", "commands", "sub.md"), "utf8")).length).toBeGreaterThan(0);
    expect((await stat(join(home, ".codex", "skills", "sub", "SKILL.md"))).size).toBeGreaterThan(0);
  });

  it("points Codex's token refresh at its local endpoint only while the machine uses a Codex account from Core", async () => {
    const { agent, home, dir, opened } = await setup();
    await agent.start();
    await until(() => opened.length === 1);
    opened[0]!.sock.open();
    await until(() => opened[0]!.sock.sent.some((m) => m.type === "current"));
    const open = (provider: string) => agent.codexRefreshHook({ request: { provider, env: { KEEP: "1" } } });
    // Before Core answered, and with no Codex login from Core: no override for a session, no address on disk.
    expect(await open("codex")).toBeUndefined();
    opened[0]!.sock.answerSync();
    const urlFile = join(dir, "codex-refresh-url");
    await until(async () => (await readFile(join(home, ".zshrc"), "utf8").catch(() => "")).includes("CODEX_REFRESH_TOKEN_URL_OVERRIDE"));
    // The profile reads the address from the private file; the address itself (it holds a secret) is not in the profile.
    const profile = await readFile(join(home, ".zshrc"), "utf8");
    expect(profile).toContain(`if [ -r '${urlFile}' ]; then export CODEX_REFRESH_TOKEN_URL_OVERRIDE="$(cat '${urlFile}')"; fi`);
    expect(profile).not.toContain("/codex/token/");
    await expect(stat(urlFile)).rejects.toThrow();
    // Core gives this machine a Codex account.
    const login = { OPENAI_API_KEY: null, tokens: { access_token: "a.b.c", refresh_token: "", id_token: "i-1", account_id: "acc-1" } };
    opened[0]!.sock.push({ type: "login", account: "codex:c@x.com", version: 1, blob: login });
    opened[0]!.sock.push({ type: "use", tool: "codex", account: "codex:c@x.com", email: "c@x.com", version: 1, delivery_id: "d-1" });
    await until(() => stat(urlFile).then(() => true, () => false));
    const endpointFile = JSON.parse(await readFile(join(dir, "codex-endpoint.json"), "utf8")) as { port: number; secret: string };
    const url = `http://127.0.0.1:${endpointFile.port}/codex/token/${endpointFile.secret}`;
    expect(await readFile(urlFile, "utf8")).toBe(url);
    expect(((await stat(urlFile)).mode & 0o777)).toBe(0o600);
    expect(await open("codex")).toMatchObject({ env: { KEEP: "1", CODEX_REFRESH_TOKEN_URL_OVERRIDE: url } });
    expect(await open("claude")).toBeUndefined();
    await agent.wipeLocal();
    expect(await readFile(join(home, ".zshrc"), "utf8")).not.toContain("CODEX_REFRESH_TOKEN_URL_OVERRIDE");
    await expect(stat(urlFile)).rejects.toThrow();
    await expect(stat(join(dir, "codex-endpoint.json"))).rejects.toThrow();
    await agent.stop();
  });

  describe("telling the recorder about an applied account", () => {
    const login = { OPENAI_API_KEY: null, tokens: { access_token: "a.b.c", refresh_token: "", id_token: "i-1", account_id: "acc-1" } };
    const fakeRecorder = async () => {
      const seen: { url?: string; token?: string; at?: string; body: string }[] = [];
      const server = http.createServer((req, res) => {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          seen.push({ url: req.url, token: String(req.headers["x-pam-applied"]), at: String(req.headers["x-pam-applied-at"]), body });
          res.writeHead(204).end();
        });
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      return { seen, port: (server.address() as { port: number }).port, close: () => new Promise<void>((r) => (server.close(() => r()), server.closeAllConnections())) };
    };

    it("posts the tool and the account to the recorder, with a proof derived from the local endpoint's token, once the account is applied", async () => {
      const recorder = await fakeRecorder();
      const { agent, dir, opened } = await setup({}, undefined, undefined, undefined, { recorderPort: recorder.port });
      await agent.start();
      await until(() => opened.length === 1);
      opened[0]!.sock.open();
      await until(() => opened[0]!.sock.sent.some((m) => m.type === "current"));
      opened[0]!.sock.answerSync();
      // The recorder moves nothing before the endpoint (its secret) exists, so the account is applied after it.
      await until(() => stat(join(dir, "sub-endpoint")).then(() => true, () => false));
      opened[0]!.sock.push({ type: "login", account: "codex:c@x.com", version: 1, blob: login });
      opened[0]!.sock.push({ type: "use", tool: "codex", account: "codex:c@x.com", email: "c@x.com", version: 1, delivery_id: "d-1" });
      await until(() => recorder.seen.length === 1);
      const token = /^token=(\S+)/m.exec(await readFile(join(dir, "sub-endpoint"), "utf8"))?.[1];
      // The endpoint's token itself never goes to the recorder's port.
      // The proof signs this body at the send time it names.
      const body = JSON.stringify({ tool: "codex", account: "codex:c@x.com" });
      const at = recorder.seen[0]!.at!;
      expect(at).toMatch(/^\d+$/);
      expect(recorder.seen[0]).toEqual({ url: "/applied", token: recorderAppliedProof(token!, Number(at), body), at, body });
      expect(recorder.seen[0]!.token).not.toContain(token!);
      await agent.stop();
      await recorder.close();
    });

    it("applies the account and only logs when the recorder cannot be reached", async () => {
      const probe = await fakeRecorder();
      const port = probe.port;
      await probe.close();
      const logs: string[] = [];
      const { agent, opened, home, dir } = await setup({}, undefined, undefined, undefined, { recorderPort: port, log: (m: string) => void logs.push(m) });
      await agent.start();
      await until(() => opened.length === 1);
      opened[0]!.sock.open();
      await until(() => opened[0]!.sock.sent.some((m) => m.type === "current"));
      opened[0]!.sock.answerSync();
      await until(() => stat(join(dir, "sub-endpoint")).then(() => true, () => false));
      opened[0]!.sock.push({ type: "login", account: "codex:c@x.com", version: 1, blob: login });
      opened[0]!.sock.push({ type: "use", tool: "codex", account: "codex:c@x.com", email: "c@x.com", version: 1, delivery_id: "d-1" });
      await until(() => logs.some((m) => m.includes("recorder not told about the codex account: not reachable")));
      expect(JSON.parse(await readFile(join(home, ".codex", "auth.json"), "utf8"))).toMatchObject({ tokens: { account_id: "acc-1" } });
      expect(logs.join("\n")).not.toMatch(/a\.b\.c|x-pam-token/);
      await agent.stop();
    });
  });

  it("closes the channel on a logout and opens it again on the next login", async () => {
    const { agent, opened } = await setup();
    await agent.start();
    await until(() => opened.length === 1);
    opened[0]!.sock.open();
    await until(() => opened[0]!.sock.sent.some((m) => m.type === "current"));
    await agent.wipeLocal();
    expect(opened[0]!.sock.closed).toBe(true);
    await agent.onConnected();
    await until(() => opened.length === 2);
    await agent.stop();
  });

  it("starts the recorder after Core answers, puts the proxied tools in the profile, and wipes the recorder with the logins", async () => {
    const events: string[] = [];
    let proxied = true;
    const listeners: (() => void)[] = [];
    const recorder = {
      start: async () => void events.push("start"),
      stop: () => void events.push("stop"),
      wipe: async () => void events.push("wipe"),
      subscribe: (cb: () => void) => void listeners.push(cb),
      profile: () => ({ port: 18463, tools: proxied ? [{ tool: "claude" as const, env: { HTTPS_PROXY: "http://127.0.0.1:18463" } }] : [] }),
    };
    const { agent, home, opened } = await setup({}, recorder as never);
    await agent.start();
    await until(() => opened.length === 1);
    expect(events).toEqual([]); // nothing before Core answers
    opened[0]!.sock.open();
    await until(() => opened[0]!.sock.sent.some((m) => m.type === "current"));
    opened[0]!.sock.answerSync();
    await until(async () => (await readFile(join(home, ".zshrc"), "utf8").catch(() => "")).includes("command claude"));
    expect(events).toEqual(["start"]);
    // A change in what the recorder can carry rewrites the block.
    proxied = false;
    for (const cb of listeners) cb();
    await until(async () => !(await readFile(join(home, ".zshrc"), "utf8")).includes("command claude"));
    await agent.wipeLocal();
    expect(events).toContain("wipe");
    expect(await readFile(join(home, ".zshrc"), "utf8")).not.toContain("unset ANTHROPIC_API_KEY");
    await agent.stop();
    expect(events.at(-1)).toBe("stop");
  });

  it("wipes the capture upload state with the logins, after the recorder's queue is gone", async () => {
    const events: string[] = [];
    const recorder = { start: async () => undefined, stop: () => undefined, wipe: async () => void events.push("recorder"), subscribe: () => undefined, profile: () => ({ port: 1, tools: [] }) };
    const { agent } = await setup({}, recorder as never, async () => void events.push("capture"));
    await agent.wipeLocal();
    expect(events).toEqual(["recorder", "capture"]);
  });

  it("does not write the profile again when the person logs out while the recorder is still starting", async () => {
    let finishStart: () => void = () => undefined;
    const recorder = {
      start: () => new Promise<void>((resolve) => (finishStart = resolve)),
      stop: () => undefined,
      wipe: async () => undefined,
      subscribe: () => undefined,
      profile: () => ({ port: 18463, tools: [{ tool: "claude" as const, env: { HTTPS_PROXY: "http://127.0.0.1:18463" } }] }),
    };
    const { agent, home, opened } = await setup({}, recorder as never);
    await agent.start();
    await until(() => opened.length === 1);
    opened[0]!.sock.open();
    await until(() => opened[0]!.sock.sent.some((m) => m.type === "current"));
    opened[0]!.sock.answerSync();
    await until(async () => (await readFile(join(home, ".zshrc"), "utf8").catch(() => "")).includes("unset ANTHROPIC_API_KEY"));
    await agent.wipeLocal();
    finishStart();
    await settle();
    await settle();
    expect(await readFile(join(home, ".zshrc"), "utf8").catch(() => "")).not.toContain("command claude");
    expect(await readFile(join(home, ".zshrc"), "utf8").catch(() => "")).not.toContain("unset ANTHROPIC_API_KEY");
    await agent.stop();
  });

  it("a stop waits for the recorder to finish stopping", async () => {
    let release!: () => void;
    const events: string[] = [];
    const recorder = {
      start: async () => undefined,
      stop: () => new Promise<void>((resolve) => (release = () => (events.push("recorder stopped"), resolve()))),
      wipe: async () => undefined,
      subscribe: () => undefined,
      profile: () => ({ port: 18463, tools: [] }),
    };
    const { agent } = await setup({}, recorder as never);
    await agent.start();
    const stopped = agent.stop().then(() => events.push("agent stopped"));
    await settle();
    await settle();
    expect(events).toEqual([]);
    release();
    await stopped;
    expect(events).toEqual(["recorder stopped", "agent stopped"]);
  });

  it("a log out with installs still queued never starts the recorder after its removal", async () => {
    const events: string[] = [];
    const recorder = {
      start: async () => void events.push("start"),
      stop: () => undefined,
      wipe: async () => void events.push("wipe"),
      subscribe: () => undefined,
      profile: () => ({ port: 18463, tools: [] }),
    };
    const { agent, opened } = await setup({}, recorder as never);
    await agent.start();
    await until(() => opened.length === 1);
    opened[0]!.sock.open();
    await until(() => opened[0]!.sock.sent.some((m) => m.type === "current"));
    opened[0]!.sock.answerSync();
    await until(() => events.includes("start"));
    // Two more syncs queue two installs behind the one that ran; the log out comes before they run.
    opened[0]!.sock.answerSync();
    opened[0]!.sock.answerSync();
    await agent.wipeLocal();
    await settle();
    await settle();
    expect(events.slice(events.indexOf("wipe") + 1)).toEqual([]);
    await agent.stop();
  });

  it("answers the recorder's request on the local endpoint", async () => {
    const { agent, dir, opened } = await setup();
    await agent.start();
    await until(() => opened.length === 1);
    opened[0]!.sock.open();
    await until(() => opened[0]!.sock.sent.some((m) => m.type === "current"));
    opened[0]!.sock.answerSync();
    await until(() => stat(join(dir, "sub-endpoint")).then(() => true, () => false));
    const file = await readFile(join(dir, "sub-endpoint"), "utf8");
    const port = /port=(\d+)/.exec(file)![1];
    const token = /token=(\S+)/.exec(file)![1]!;
    const res = await fetch(`http://127.0.0.1:${port}/recorder/quota`, { method: "POST", headers: { "x-pam-token": token, "content-type": "application/json" }, body: JSON.stringify({ tool: "claude", state: "ok", observed_at: Date.now() }) });
    expect(await res.json()).toEqual({ ok: false, reason: "no_account" });
    await agent.stop();
  });
});
