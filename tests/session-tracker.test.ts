import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openQueue } from "../server/recorder-queue.mjs";
import { AGENT_IDLE_MS, createSessionTracker } from "../server/session-tracker";

const dirs: string[] = [];
let queue: ReturnType<typeof openQueue>;
let dir: string;
let now = 1_800_000_000_000;
const alive = new Set<number>();
const changes: Record<string, number | undefined>[] = [];
const logs: string[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pam-sessions-"));
  dirs.push(dir);
  queue = openQueue(dir);
  now = 1_800_000_000_000;
  alive.clear();
  changes.length = 0;
  logs.length = 0;
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});
afterEach(async () => {
  vi.useRealTimers();
  queue.close();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const tracker = () =>
  createSessionTracker({
    queueDir: dir,
    now: () => now,
    isAlive: (pid) => alive.has(pid),
    onChange: (counts) => void changes.push({ ...counts }),
    log: (m) => logs.push(m),
  });

const request = (extra: Record<string, unknown>) => queue.append({ kind: "req", ex: "e1", ...extra });

describe("session tracker", () => {
  it("counts a process that sent a provider request, per Client Type, and tells the owner when the count leaves zero", () => {
    const t = tracker();
    t.start();
    alive.add(100).add(200);
    request({ tool: "claude", pid: 100 });
    request({ tool: "codex", pid: 200 });
    request({ tool: "claude", pid: 100 });
    expect(t.counts()).toEqual({ claude: 1, codex: 1, agy: 0 });
    expect(changes).toEqual([{ claude: 1, codex: 1, agy: 0 }]);
    // More processes of a tool that already has one: the count moves, but not from or to zero.
    alive.add(101);
    request({ tool: "claude", pid: 101 });
    expect(t.counts().claude).toBe(2);
    expect(changes).toHaveLength(1);
    t.stop();
  });

  it("counts a websocket open as a request, and ignores other rows, other tools and rows without a process", () => {
    const t = tracker();
    t.start();
    alive.add(5).add(6).add(7);
    queue.append({ kind: "ws-open", tool: "codex", pid: 5 });
    queue.append({ kind: "res", tool: "claude", pid: 6, status: 200 });
    queue.append({ kind: "req", tool: "other", pid: 7 });
    queue.append({ kind: "req", tool: "claude", pid: null });
    queue.append({ kind: "req", tool: "claude" });
    expect(t.counts()).toEqual({ claude: 0, codex: 1, agy: 0 });
    t.stop();
  });

  it("drops a process that has ended, and tells the owner when the count returns to zero", () => {
    const t = tracker();
    t.start();
    alive.add(100);
    request({ tool: "agy", pid: 100 });
    expect(t.counts().agy).toBe(1);
    alive.delete(100);
    expect(t.counts().agy).toBe(0);
    expect(changes).toEqual([{ claude: 0, codex: 0, agy: 1 }, { claude: 0, codex: 0, agy: 0 }]);
    t.stop();
  });

  it("looks at the queue and the processes on its own timer, so a change is reported without a heartbeat", () => {
    const t = tracker();
    t.start();
    alive.add(100);
    request({ tool: "claude", pid: 100 });
    vi.advanceTimersByTime(5_000);
    expect(changes).toEqual([{ claude: 1, codex: 0, agy: 0 }]);
    alive.delete(100);
    vi.advanceTimersByTime(5_000);
    expect(changes.at(-1)).toEqual({ claude: 0, codex: 0, agy: 0 });
    t.stop();
  });

  it("starts at the end of the queue: a request made before it started says nothing about what runs now", () => {
    alive.add(100);
    request({ tool: "claude", pid: 100 });
    const t = tracker();
    t.start();
    expect(t.counts().claude).toBe(0);
    request({ tool: "claude", pid: 100 });
    expect(t.counts().claude).toBe(1);
    t.stop();
  });

  it("counts a Paseo agent, which has no process id, until it is closed", () => {
    const t = tracker();
    t.start();
    request({ tool: "claude", pid: null, agent: "agent-1" });
    request({ tool: "claude", pid: null, agent: "agent-1" });
    request({ tool: "codex", pid: null, agent: "agent-2" });
    expect(t.counts()).toEqual({ claude: 1, codex: 1, agy: 0 });
    t.agentEnded("agent-1");
    expect(t.counts()).toEqual({ claude: 0, codex: 1, agy: 0 });
    expect(changes.at(-1)).toEqual({ claude: 0, codex: 1, agy: 0 });
    t.stop();
  });

  it("stops counting a Paseo agent that was never closed after it has been silent for the idle window", () => {
    const t = tracker();
    t.start();
    request({ tool: "agy", pid: null, agent: "agent-9" });
    expect(t.counts().agy).toBe(1);
    now += AGENT_IDLE_MS - 1;
    expect(t.counts().agy).toBe(1);
    now += 2;
    expect(t.counts().agy).toBe(0);
    // A new request makes it count again.
    request({ tool: "agy", pid: null, agent: "agent-9" });
    expect(t.counts().agy).toBe(1);
    t.stop();
  });

  it("reads all of a long queue, not just the first batch", () => {
    const t = tracker();
    t.start();
    for (let pid = 1; pid <= 620; pid++) {
      alive.add(pid);
      request({ tool: "claude", pid });
    }
    expect(t.counts().claude).toBe(620);
    t.stop();
  });

  it("follows the queue into a new segment, and across several segments in one look", () => {
    queue.close();
    queue = openQueue(dir, { segmentBytes: 600 });
    const t = tracker();
    t.start();
    for (let pid = 1; pid <= 40; pid++) {
      alive.add(pid);
      request({ tool: pid % 2 ? "claude" : "codex", pid, pad: "x".repeat(100) });
    }
    expect(t.counts()).toEqual({ claude: 20, codex: 20, agy: 0 });
    alive.add(99);
    request({ tool: "agy", pid: 99, pad: "x".repeat(100) });
    expect(t.counts().agy).toBe(1);
    t.stop();
  });

  it("does not read what it has read before: a row it already counted is not counted again after its process ends", () => {
    const t = tracker();
    t.start();
    alive.add(100);
    request({ tool: "claude", pid: 100 });
    expect(t.counts().claude).toBe(1);
    alive.delete(100);
    expect(t.counts().claude).toBe(0);
    // Nothing new was written: the old row does not bring the process back.
    expect(t.counts().claude).toBe(0);
    t.stop();
  });

  it("reports nothing before it starts and after it stops", () => {
    const t = tracker();
    alive.add(1);
    request({ tool: "claude", pid: 1 });
    expect(t.counts()).toEqual({ claude: 0, codex: 0, agy: 0 });
    t.start();
    request({ tool: "claude", pid: 1 });
    expect(t.counts().claude).toBe(1);
    t.stop();
    expect(t.counts()).toEqual({ claude: 0, codex: 0, agy: 0 });
  });

  it("reads an empty or missing queue as no sessions", () => {
    const t = createSessionTracker({ queueDir: join(dir, "nothing-here"), now: () => now, onChange: () => undefined, log: (m) => logs.push(m) });
    t.start();
    expect(t.counts()).toEqual({ claude: 0, codex: 0, agy: 0 });
    t.stop();
  });

  it("treats a process of another user (EPERM) as alive and a missing one (ESRCH) as ended, with the real check", () => {
    const t = createSessionTracker({ queueDir: dir, now: () => now, onChange: () => undefined, log: () => undefined });
    t.start();
    request({ tool: "claude", pid: process.pid });
    request({ tool: "codex", pid: 2_147_483_000 });
    expect(t.counts()).toEqual({ claude: 1, codex: 0, agy: 0 });
    t.stop();
  });
});
