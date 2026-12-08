import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OBSERVED_TRIES, createAccountSync, type Sock } from "../server/account-sync";
import { ensureDataDir } from "../server/data-dir";
import type { LoginBlob, LoginStore } from "../server/login-store";
import { createStore } from "../server/store";

const A = "codex:a@x.com";
const B = "codex:b@x.com";
const jwt = (exp: number) => `h.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.s`;
const codex = (accountId: string, tag: string, exp = 1_900_000_000): LoginBlob => ({
  OPENAI_API_KEY: null,
  tokens: { access_token: jwt(exp), refresh_token: `r-${tag}`, id_token: `i-${tag}`, account_id: accountId },
});

let dir: string;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval", "Date"] });
  dir = join(await mkdtemp(join(tmpdir(), "pam-cap-")), "data");
  await ensureDataDir(dir);
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(join(dir, ".."), { recursive: true, force: true });
});

class Wire implements Sock {
  opened = false;
  sent: Record<string, unknown>[] = [];
  private handlers: Record<string, ((arg?: any) => void)[]> = {}; // eslint-disable-line @typescript-eslint/no-explicit-any
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() {}
  on(event: string, cb: (arg?: any) => void) { this.opened = true; (this.handlers[event] ??= []).push(cb); } // eslint-disable-line @typescript-eslint/no-explicit-any
  emit(event: string, arg?: unknown) { for (const cb of this.handlers[event] ?? []) cb(arg); }
  push(message: Record<string, unknown>) { this.emit("message", JSON.stringify(message)); }
  uploads() { return this.sent.filter((m) => m.type === "upload"); }
}

describe("a protected token that Core keeps refusing, with the real store", () => {
  it("is tried OBSERVED_TRIES times in all, stays on disk with its counter, and is reported by id and count only", async () => {
    const store = createStore(dir);
    const A2 = codex("acc-a", "a2-secret-token", 1_960_000_000);
    await store.writeAgentState({
      accounts: {
        [A]: { tool: "codex", email: "a@x.com", version: 4, blob: codex("acc-a", "a-old") },
        [B]: { tool: "codex", email: "b@x.com", version: 7, blob: codex("acc-b", "b-cached") },
      },
      applied: { codex: { account: B, email: "b@x.com", version: 7 } },
      appliedDeliveries: {},
      journal: [],
      needsLogin: [],
      foreign: {},
      needsApply: {},
      observed: { [A]: { tool: "codex", variants: [{ blob: A2 }] } },
      superseded: {},
    });
    const wire = new Wire();
    const logs: string[] = [];
    const live: LoginStore = { read: async () => codex("acc-b", "b-cached"), write: async () => {} };
    const sync = createAccountSync({
      state: { read: () => store.readAgentState(), write: (state) => store.writeAgentState(state), clear: () => store.deleteAgentState() },
      stores: { claude: live, codex: live, agy: live },
      connect: async () => ({ url: "wss://core.test/v1/devices/connect", headers: {} }),
      openSocket: () => wire,
      refresh: async (_t, blob) => blob,
      identify: async () => null,
      os: "linux",
      now: () => Date.now(),
      log: (m) => logs.push(m),
      onRevoked: () => {},
    });
    // The state file is real, so work needs real turns of the event loop; wait on conditions, never on a fixed count.
    const until = async (check: () => Promise<boolean> | boolean, what: string) => {
      const end = performance.now() + 5_000;
      while (!(await check())) {
        if (performance.now() > end) throw new Error(`timeout waiting for ${what}`);
        await new Promise((resolve) => setImmediate(resolve));
        await vi.advanceTimersByTimeAsync(0);
      }
    };
    try {
      sync.start();
      await until(() => wire.opened, "the socket");
      wire.emit("open");
      await until(() => wire.sent.some((m) => m.type === "current"), "the sync request");
      wire.push({ type: "current-result", accounts: {}, request_id: (wire.sent.find((m) => m.type === "current") as { request_id: string }).request_id });
      await until(() => wire.uploads().length === 1, "the first upload");
      for (let sent = 1; sent < OBSERVED_TRIES; sent++) {
        // Core refuses it for a reason other than a stale version; the next pass tries again.
        wire.push({ type: "rejected", account: A, reason: "needs_new_login" });
        await until(async () => (await store.readAgentState()).journal.length === 0, "the refusal");
        await vi.advanceTimersByTimeAsync(60_000);
        await until(() => wire.uploads().length === sent + 1, `upload ${sent + 1}`);
      }
      wire.push({ type: "rejected", account: A, reason: "needs_new_login" });
      await until(async () => (await store.readAgentState()).journal.length === 0, "the last refusal");
      for (let pass = 0; pass < 4; pass++) await vi.advanceTimersByTimeAsync(60_000);
      await until(() => logs.some((m) => m.includes("stopped")), "the report");
      expect(wire.uploads()).toHaveLength(OBSERVED_TRIES);
    const onDisk = await store.readAgentState();
    expect(onDisk.observed[A]!.variants[0]).toMatchObject({ tries: OBSERVED_TRIES });
    expect(JSON.stringify(onDisk.observed[A]!.variants[0]!.blob)).toContain("a2-secret-token");
    const stuckLogs = logs.filter((m) => m.includes("stopped"));
    expect(stuckLogs).toHaveLength(1);
    expect(stuckLogs[0]).toContain(A);
    expect(stuckLogs[0]).toContain(String(OBSERVED_TRIES));
    expect(logs.join("\n")).not.toContain("a2-secret-token");
    // The counter survives a restart: a fresh engine on the same file does not start the tries again.
    const raw = JSON.parse(await readFile(join(dir, "device-agent.json"), "utf8"));
    expect(raw.observed[A].variants[0].tries).toBe(OBSERVED_TRIES);
    } finally {
      sync.stop();
      await new Promise((resolve) => setImmediate(resolve));
    }
  });
});
