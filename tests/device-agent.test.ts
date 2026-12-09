import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Sock } from "../server/account-sync";
import { createDeviceAgent } from "../server/device-agent";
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
    answerSync() {
      const request = sock.sent.find((m) => m.type === "current");
      for (const cb of handlers.message ?? []) cb(JSON.stringify({ type: "current-result", accounts: {}, request_id: request?.request_id }));
    },
  };
  return sock as unknown as FakeSock;
}

async function setup(env: NodeJS.ProcessEnv = {}) {
  const home = await mkdtemp(join(tmpdir(), "pam-agent-"));
  dirs.push(home);
  const dir = join(home, "data");
  await ensureDataDir(dir);
  const store = createStore(dir);
  const credential: CredentialFile = {
    version: 1,
    origin: "https://am.example.net",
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
    readSettingsOrigin: async () => credential.origin,
    now: Date.now,
    log: () => {},
    openSocket: (url, headers) => {
      const sock = fakeSock();
      opened.push({ url, headers, sock });
      return sock;
    },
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
    expect(opened[0]!.headers).toEqual({ "x-tdai-user-key": "fake-key-value-for-tests", "x-tdai-service-id": "default" });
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
});
