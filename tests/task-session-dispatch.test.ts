import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureDataDir } from "../server/data-dir";
import { createStore } from "../server/store";
import { createTaskSessionReporter } from "../server/task-session";

type Handler = (payload: never, context: never) => Promise<void> | void;

/**
 * The dispatch rule of the Paseo plugin host: the handlers of one invocation are awaited in order, separate
 * invocations of one hook run at the same time.
 */
function dispatcher() {
  const handlers = new Map<string, Handler[]>();
  return {
    add(name: string, handler: Handler) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    async fire(name: string, payload: unknown) {
      for (const handler of handlers.get(name) ?? []) await handler(payload as never, {} as never);
    },
  };
}

const agent = {
  id: "a1",
  provider: "claude",
  cwd: "/w",
  background: false,
  metadata: { plane: { host: "https://plane.example.com", workspace_slug: "vtc", project_id: "p", work_item_id: "w1", key: "VTC-1", title: "T", url: "https://plane.example.com/vtc/browse/VTC-1" } },
};

let dir: string;
beforeEach(async () => {
  vi.useFakeTimers();
  dir = join(await mkdtemp(join(tmpdir(), "pam-dispatch-")), "data");
  await ensureDataDir(dir);
  await createStore(dir).writeCredential({
    version: 1, origin: "https://panel.example", instanceId: "default", installId: "i", keyId: "k1", key: "fake-key-value",
    expiresAt: "2027-01-01T00:00:00.000Z", account: { userId: "u1", username: "an" }, teams: [], deviceName: "d", savedAt: "2026-12-14T00:00:00.000Z",
  });
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(join(dir, ".."), { recursive: true, force: true });
});

function build() {
  const states: unknown[] = [];
  const reporter = createTaskSessionReporter({
    store: createStore(dir),
    api: {
      upsertTask: async () => ({ ok: true }),
      bindSession: async () => ({ ok: true }),
      updateSession: async (_o, _i, _k, body) => {
        states.push(body.state);
        return { ok: true };
      },
    },
    readSettingsOrigin: async () => "https://panel.example",
    now: Date.now,
    log: () => undefined,
  });
  const slowCapture: Handler = () => new Promise<void>((resolve) => setTimeout(resolve, 2_000));
  return { reporter, states, slowCapture };
}

describe("overlapping hook invocations with a slow capture handler", () => {
  it("registered first, the reporter is not delayed and the second turn ends up active", async () => {
    const { reporter, states, slowCapture } = build();
    const host = dispatcher();
    host.add("agent.turn.before", reporter.turnBefore as Handler);
    host.add("agent.turn.after", reporter.turnAfter as Handler);
    host.add("agent.turn.after", slowCapture);

    await host.fire("agent.turn.before", { agent, turnId: "t1" });
    await reporter.idle();
    const firstEnd = host.fire("agent.turn.after", { agent, turnId: "t1", outcome: { kind: "completed" } });
    await vi.advanceTimersByTimeAsync(100);
    await reporter.idle();
    // The slow handler still holds the invocation, yet the reporter has already sent the turn end.
    expect(states).toEqual(["active", "idle"]);
    await host.fire("agent.turn.before", { agent, turnId: "t2" });
    await reporter.idle();
    await vi.advanceTimersByTimeAsync(2_000);
    await firstEnd;
    await reporter.idle();
    await reporter.stop();
    expect(states).toEqual(["active", "idle", "active"]);
    // The reporter handled the first end at once, and a send carries the newest snapshot: the last one is the second turn.
    expect(states.at(-1)).toBe("active");
    expect((await createStore(dir).readTaskSessions())!.sessions.a1).toMatchObject({ state: "active", currentTurnId: "t2", turns: 2 });
  });

  it("registered behind the slow handler, an older turn end that arrives late does not make the session idle", async () => {
    const { reporter, states, slowCapture } = build();
    const host = dispatcher();
    host.add("agent.turn.before", reporter.turnBefore as Handler);
    host.add("agent.turn.after", slowCapture);
    host.add("agent.turn.after", reporter.turnAfter as Handler);

    await host.fire("agent.turn.before", { agent, turnId: "t1" });
    await reporter.idle();
    const firstEnd = host.fire("agent.turn.after", { agent, turnId: "t1", outcome: { kind: "completed" } });
    await vi.advanceTimersByTimeAsync(100);
    await host.fire("agent.turn.before", { agent, turnId: "t2" });
    await reporter.idle();
    await vi.advanceTimersByTimeAsync(2_000);
    await firstEnd;
    await reporter.idle();
    await reporter.stop();
    expect(states).toEqual(["active", "active"]);
    expect((await createStore(dir).readTaskSessions())!.sessions.a1).toMatchObject({ state: "active", currentTurnId: "t2", turns: 2 });
  });
});
