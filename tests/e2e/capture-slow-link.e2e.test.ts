import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { appendFileSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { redactRow } from "../../server/capture-redact";
import { CAPTURE_MESSAGE_BYTES } from "../../server/capture-transport";
import { createCaptureUploader, type CaptureUploader } from "../../server/capture-uploader";
import { createInjectionLog } from "../../server/injection";
import { lastSeq, openQueue, readQueue } from "../../server/recorder-queue.mjs";
import { sleep } from "../support/recorder-harness";
import { openCaptureChannel } from "./support/capture-channel";
import { startThrottleProxy } from "./support/throttle-proxy";

/**
 * Opt-in end-to-end runs of the capture upload over the device channel, through a TCP proxy that holds the bytes up to Core at a
 * chosen speed and cuts the connection, against the capture harness of a real Core:
 *   PAM_E2E=1 PAM_E2E_CORE_DIR=<MemoryCore folder of the branch> npx vitest run tests/e2e/capture-slow-link.e2e.test.ts
 */
const E2E = process.env.PAM_E2E === "1" && !!process.env.PAM_E2E_CORE_DIR;
const PATH = `/opt/homebrew/bin:${homedir()}/.local/bin:/usr/local/bin:/usr/bin:/bin`;
const KiB = 1024;
const AGENT = "e2e-agent";

const coreDirOf = (dir: string) => (existsSync(join(dir, "MemoryCore")) ? join(dir, "MemoryCore") : dir);

describe.skipIf(!E2E)("capture over the device channel on a slow or cutting route", () => {
  const cleanups: (() => Promise<void>)[] = [];
  let nextPort = 18_480;
  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => undefined);
  });

  interface Core {
    port: number;
    work: string;
    /** What Core printed, line by line: its receive and processing log. */
    logs: string[];
    info: () => Promise<{ port: number; bearer: string; deviceKey: string; ownerKey: string }>;
    stop: () => Promise<void>;
  }
  /** Starts the capture harness of a Core on `work` (a folder with earlier data keeps its owner and keys) on a fixed port. */
  async function startCore(coreDir: string, work: string, port: number): Promise<Core> {
    const logs: string[] = [];
    const child: ChildProcess = spawn("npx", ["tsx", "src/device-capture/e2e-server.ts", work], { cwd: coreDirOf(coreDir), env: { ...process.env, PATH, E2E_CORE_PORT: String(port) }, stdio: ["ignore", "pipe", "ignore"] });
    let carry = "";
    child.stdout!.on("data", (c: Buffer) => {
      const lines = (carry + c.toString("utf8")).split("\n");
      carry = lines.pop() ?? "";
      logs.push(...lines);
    });
    const stop = async () => {
      if (child.exitCode !== null) return;
      const exited = new Promise((r) => child.once("exit", r));
      child.kill("SIGTERM");
      await exited;
    };
    cleanups.push(stop);
    for (let i = 0; i < 600; i++) {
      try {
        if ((await fetch(`http://127.0.0.1:${port}/_e2e/counts`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).ok) break;
      } catch {
        await sleep(100);
      }
      if (i === 599) throw new Error("Core harness did not start");
    }
    return { port, work, logs, info: async () => JSON.parse(await readFile(join(work, "core.json"), "utf8")), stop };
  }

  /** Every turn of the export, every page read. */
  async function exportedTurns(core: Core) {
    const info = await core.info();
    const turns: { turn_id: string; rows: Record<string, unknown>[] }[] = [];
    for (let offset: number | null = 0; offset !== null; ) {
      const res: Response = await fetch(`http://127.0.0.1:${core.port}/v1/devices/export`, { method: "POST", headers: { "content-type": "application/json", "x-tdai-service-id": "default", "x-tdai-user-key": info.ownerKey, authorization: info.bearer }, body: JSON.stringify({ offset }) });
      const json = (await res.json()) as { data: { lines: string[]; next_offset: number | null } };
      turns.push(...json.data.lines.map((l) => JSON.parse(l) as { turn_id: string; rows: Record<string, unknown>[] }));
      offset = json.data.next_offset;
    }
    return turns;
  }
  const exportedRows = async (core: Core) => (await exportedTurns(core)).flatMap((t) => t.rows);

  async function workspace() {
    const root = await mkdtemp(join(homedir(), "am-slow-link-e2e-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const queueDir = join(root, "rec");
    return { root, queueDir, queue: openQueue(queueDir), work: join(root, "core") };
  }

  const row = (queue: { append(r: object): number }, ex: string, raw: string) => queue.append({ kind: "req", ex, tool: "claude", host: "api.anthropic.com", agent: AGENT, pid: null, raw });
  const small = (queue: { append(r: object): number }, n: number, tag: string) => {
    for (let i = 0; i < n; i++) row(queue, `${tag}-${i}`, Buffer.from(`POST /v1/messages HTTP/1.1\r\nauthorization: Bearer SECRET\r\n\r\n{"n":${i}}`).toString("base64"));
  };
  const random = (bytes: number) => randomBytes(bytes).toString("base64");

  /** The uploader over the real channel, through `port` (a proxy, or Core itself). */
  async function uploaderFor(root: string, queueDir: string, port: number, key: string, o: { batchRows?: number; timeoutMs?: number } = {}) {
    const channel = await openCaptureChannel({ port, key, timeoutMs: o.timeoutMs });
    cleanups.push(async () => channel.close());
    await channel.waitSynced();
    const logs: string[] = [];
    const up = createCaptureUploader({ dir: root, queueDir, post: channel.transport.post, postPart: channel.transport.postPart, injections: createInjectionLog({ dir: root }), now: Date.now, settleMs: 0, batchRows: o.batchRows, log: (l) => logs.push(l) });
    return { up, logs, channel };
  }

  async function drain(up: CaptureUploader, queueDir: string, ms: number) {
    await up.start();
    const end = Date.now() + ms;
    while (Date.now() < end) {
      await up.tick();
      const s = up.status();
      if (s.cursor >= (lastSeq(queueDir) ?? 0) && s.pendingMarks === 0) return true;
      await sleep(300);
    }
    return false;
  }

  /** The stored form of every queue row that Core exports must equal the redacted row the plugin read (the digest is Core's own column). */
  const sameRow = (rows: Record<string, unknown>[], queueDir: string, seq: number) => {
    const got = rows.find((r) => r.seq === seq);
    expect(got).toBeDefined();
    const { d: _d, ...stored } = got!;
    expect(JSON.stringify(stored) === JSON.stringify(redactRow(readQueue(queueDir, seq - 1, 1).rows[0]!))).toBe(true);
  };
  /** Every queue number is in Core exactly once, and the rows of each turn are in queue order. */
  const everyRowOnce = async (core: Core, queueDir: string) => {
    const turns = await exportedTurns(core);
    const seqs = turns.flatMap((t) => t.rows.map((r) => r.seq as number));
    expect([...seqs].sort((a, b) => a - b)).toEqual(Array.from({ length: lastSeq(queueDir) ?? 0 }, (_, i) => i + 1));
    for (const t of turns) expect(t.rows.map((r) => r.seq as number)).toEqual([...t.rows.map((r) => r.seq as number)].sort((a, b) => a - b));
  };
  /** The ranges of Core's receive log, in the order Core stored them. A batch of turn ends alone holds no number (its range ends before it starts), so it is left out. */
  const receiveOrder = (core: Core) =>
    core.logs.flatMap((l) => {
      const [from, to] = /device-capture: stored batch .* range=(\d+)-(\d+) /.exec(l)?.slice(1, 3).map(Number) ?? [];
      return from !== undefined && to !== undefined && from <= to ? [from, to] : [];
    });

  it("a 5 MB row goes up as parts over a 64 KiB/s route, every message within 64 KiB, and every row is in Core once, in queue order", async () => {
    const w = await workspace();
    const core = await startCore(process.env.PAM_E2E_CORE_DIR!, w.work, nextPort++);
    const proxy = await startThrottleProxy({ target: core.port, bytesPerSecond: 64 * KiB });
    cleanups.push(proxy.close);
    const info = await core.info();
    small(w.queue, 20, "a");
    const big = row(w.queue, "incident", random(5_265_984));
    small(w.queue, 20, "b");
    const { up, channel } = await uploaderFor(w.root, w.queueDir, proxy.port, info.deviceKey);
    await up.noteTurnEnd({ tool: "claude", session: AGENT, agent: AGENT });
    expect(await drain(up, w.queueDir, 280_000)).toBe(true);
    expect(Math.max(...channel.sizes)).toBeLessThanOrEqual(CAPTURE_MESSAGE_BYTES);
    expect(channel.sizes.length).toBeGreaterThan(100);
    expect(proxy.connections).toBe(1);
    sameRow(await exportedRows(core), w.queueDir, big);
    await everyRowOnce(core, w.queueDir);
    // Core stored the batches in the order of the queue.
    const order = receiveOrder(core);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  }, 400_000);

  it("a growing conversation goes up with each part of it once, and Core holds every request exactly", async () => {
    const w = await workspace();
    const core = await startCore(process.env.PAM_E2E_CORE_DIR!, w.work, nextPort++);
    const info = await core.info();
    const { up, channel, logs } = await uploaderFor(w.root, w.queueDir, core.port, info.deviceKey);
    small(w.queue, 1, "a");
    expect(await drain(up, w.queueDir, 60_000)).toBe(true);
    const said: string[] = [];
    // The 20th message is large, so that its new bytes alone need parts.
    for (let i = 0; i < 40; i++) {
      said.push(random(i === 20 ? 300 * KiB : 4 * KiB));
      row(w.queue, `talk-${i}`, Buffer.from(`POST /v1/messages HTTP/1.1\r\nauthorization: Bearer SECRET\r\nx-id: ${random(9)}\r\n\r\n${JSON.stringify({ messages: said })}`).toString("base64"));
    }
    await up.noteTurnEnd({ tool: "claude", session: AGENT, agent: AGENT });
    expect(await drain(up, w.queueDir, 120_000)).toBe(true);
    const rows = await exportedRows(core);
    for (let seq = 1; seq <= lastSeq(w.queueDir)!; seq++) sameRow(rows, w.queueDir, seq);
    await everyRowOnce(core, w.queueDir);
    expect(logs.filter((l) => l.includes("refused"))).toEqual([]);
    // 460 KiB of new bytes; whole requests would be more than 9 MB.
    expect(channel.sizes.reduce((a, b) => a + b, 0)).toBeLessThan(800 * KiB);
  }, 240_000);

  it("a heartbeat and an account request are answered while a big row goes up at 10 KiB/s, and the channel is never closed", async () => {
    const w = await workspace();
    const core = await startCore(process.env.PAM_E2E_CORE_DIR!, w.work, nextPort++);
    const proxy = await startThrottleProxy({ target: core.port, bytesPerSecond: 10 * KiB });
    cleanups.push(proxy.close);
    const info = await core.info();
    small(w.queue, 3, "a");
    const big = row(w.queue, "incident", random(240 * KiB));
    small(w.queue, 3, "b");
    const { up, channel, logs } = await uploaderFor(w.root, w.queueDir, proxy.port, info.deviceKey);
    await up.noteTurnEnd({ tool: "claude", session: AGENT, agent: AGENT });
    const draining = drain(up, w.queueDir, 280_000);
    // Wait until a part is on its way: the route is busy with it.
    for (let i = 0; i < 400 && proxy.up.bytes < 30 * KiB; i++) await sleep(100);
    expect(proxy.up.bytes).toBeGreaterThan(30 * KiB);
    const waits: number[] = [];
    for (let i = 0; i < 3; i++) {
      const started = Date.now();
      const outcome = await channel.sync.assign("claude");
      waits.push(Date.now() - started);
      expect(["timeout", "offline"]).not.toContain(outcome.kind);
      await sleep(1_000);
    }
    // One capture message (64 KiB at the most) can be ahead of an account frame: about 6.5 s at 10 KiB/s, inside the 20 s budget.
    expect(Math.max(...waits)).toBeLessThan(20_000);
    expect(await draining).toBe(true);
    // The run is longer than the heartbeat interval: Core heard the channel the whole time, and it never reconnected.
    expect(proxy.connections).toBe(1);
    expect(channel.sync.state()).toBe("synced");
    expect(logs.join("\n")).not.toContain("device channel socket error");
    sameRow(await exportedRows(core), w.queueDir, big);
  }, 400_000);

  it("a connection cut in the middle of a batch, and again in the middle of a part, is repaired: every row is in Core once", async () => {
    const w = await workspace();
    const core = await startCore(process.env.PAM_E2E_CORE_DIR!, w.work, nextPort++);
    const proxy = await startThrottleProxy({ target: core.port, bytesPerSecond: 256 * KiB });
    cleanups.push(proxy.close);
    const info = await core.info();
    for (let i = 0; i < 30; i++) row(w.queue, `p${i}`, random(8 * KiB));
    const big = row(w.queue, "mid", random(600 * KiB));
    small(w.queue, 10, "after");
    const { up } = await uploaderFor(w.root, w.queueDir, proxy.port, info.deviceKey);
    await up.noteTurnEnd({ tool: "claude", session: AGENT, agent: AGENT });
    const cuts = proxy.connections;
    // First cut: inside the first batch of rows. The second one comes after the parts began.
    proxy.cutAfter(30 * KiB);
    const draining = drain(up, w.queueDir, 150_000);
    for (let i = 0; i < 300 && proxy.connections < cuts + 1; i++) await sleep(100);
    // The rows before the big one are about 180 KiB of gzip: past 300 KiB the parts of the big row are on their way.
    for (let i = 0; i < 600 && proxy.up.bytes < 300 * KiB; i++) await sleep(50);
    proxy.cutAfter(60 * KiB);
    expect(await draining).toBe(true);
    expect(proxy.connections).toBeGreaterThanOrEqual(3);
    sameRow(await exportedRows(core), w.queueDir, big);
    await everyRowOnce(core, w.queueDir);
    const counts = (await (await fetch(`http://127.0.0.1:${core.port}/_e2e/counts`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json()) as { rows: number };
    expect(counts.rows).toBe(lastSeq(w.queueDir));
  }, 240_000);

  it("Core restarts in the middle of an upload on the same data: the channel comes back and every row is in Core once", async () => {
    const w = await workspace();
    const port = nextPort++;
    let core = await startCore(process.env.PAM_E2E_CORE_DIR!, w.work, port);
    const proxy = await startThrottleProxy({ target: port, bytesPerSecond: 128 * KiB });
    cleanups.push(proxy.close);
    const info = await core.info();
    for (let i = 0; i < 40; i++) row(w.queue, `p${i}`, random(8 * KiB));
    const big = row(w.queue, "mid", random(500 * KiB));
    small(w.queue, 10, "after");
    const { up } = await uploaderFor(w.root, w.queueDir, proxy.port, info.deviceKey);
    await up.noteTurnEnd({ tool: "claude", session: AGENT, agent: AGENT });
    const draining = drain(up, w.queueDir, 200_000);
    for (let i = 0; i < 300 && proxy.up.bytes < 200 * KiB; i++) await sleep(100);
    await core.stop();
    await sleep(1_000);
    core = await startCore(process.env.PAM_E2E_CORE_DIR!, w.work, port);
    expect(await draining).toBe(true);
    sameRow(await exportedRows(core), w.queueDir, big);
    await everyRowOnce(core, w.queueDir);
  }, 300_000);

  it("a damaged line in the queue shows as a missing gap in the history, and the rows around it arrive", async () => {
    const w = await workspace();
    const core = await startCore(process.env.PAM_E2E_CORE_DIR!, w.work, nextPort++);
    const info = await core.info();
    small(w.queue, 8, "x");
    const file = join(w.queueDir, "queue", readdirSync(join(w.queueDir, "queue")).find((f) => f.startsWith("seg-"))!);
    const lines = readFileSync(file, "utf8").split("\n");
    lines[3] = "{this line is damaged";
    writeFileSync(file, lines.join("\n"));
    appendFileSync(file, "");
    const { up } = await uploaderFor(w.root, w.queueDir, core.port, info.deviceKey);
    await up.noteTurnEnd({ tool: "claude", session: AGENT, agent: AGENT });
    expect(await drain(up, w.queueDir, 60_000)).toBe(true);
    const turns = await exportedTurns(core);
    expect(turns.flatMap((t) => t.rows.map((r) => r.seq as number))).toEqual([1, 2, 3, 5, 6, 7, 8]);
    const history = await fetch(`http://127.0.0.1:${core.port}/v1/devices/history`, { method: "POST", headers: { "content-type": "application/json", "x-tdai-service-id": "default", "x-tdai-user-key": info.ownerKey, authorization: info.bearer }, body: JSON.stringify({ limit: 20 }) });
    const items = ((await history.json()) as { data: { turns: { items: { status?: string }[] }[] } }).data.turns.flatMap((t) => t.items);
    expect(items.some((i) => i.status === "gap_missing")).toBe(true);
  }, 120_000);
  it("the account frames are written ahead of a capture message: a refusal report and an account request go through while a part is on its way, and after a capture message timed out", async () => {
    const w = await workspace();
    const core = await startCore(process.env.PAM_E2E_CORE_DIR!, w.work, nextPort++);
    const proxy = await startThrottleProxy({ target: core.port, bytesPerSecond: 8 * KiB });
    cleanups.push(proxy.close);
    const info = await core.info();
    row(w.queue, "big", random(120 * KiB));
    // The transport gives up on a message after 3 s here, long before the route has carried it.
    const { up, channel } = await uploaderFor(w.root, w.queueDir, proxy.port, info.deviceKey, { timeoutMs: 1_000 });
    await up.noteTurnEnd({ tool: "claude", session: AGENT, agent: AGENT });
    await up.start();
    expect(await up.tick()).toBe("failed");
    console.log(channel.logs.find((l) => l.startsWith("e2e: the runtime reports bufferedAmount as")));
    expect(channel.logs.some((l) => l.startsWith("e2e: the runtime reports bufferedAmount as"))).toBe(true);
    expect(channel.logs.some((l) => /timed out/.test(l))).toBe(true);
    // The timed out message is still on the route (8 KiB/s). An account request and a refusal report are written at once and answered.
    const started = Date.now();
    expect(channel.sync.reportRefusal({ account: "claude:nobody@example.invalid", tool: "claude", reason: "unauthorized" })).toBe(true);
    const outcome = await channel.sync.assign("claude");
    expect(["timeout", "offline"]).not.toContain(outcome.kind);
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(channel.sync.state()).toBe("synced");
    expect(proxy.connections).toBe(1);
  }, 120_000);

  it("three agents' turns arrive in queue order: each turn holds its own rows, and Core stored the batches in queue order", async () => {
    const w = await workspace();
    const core = await startCore(process.env.PAM_E2E_CORE_DIR!, w.work, nextPort++);
    const proxy = await startThrottleProxy({ target: core.port, bytesPerSecond: 128 * KiB });
    cleanups.push(proxy.close);
    const info = await core.info();
    const agents = ["agent-a", "agent-b", "agent-c"];
    const { up } = await uploaderFor(w.root, w.queueDir, proxy.port, info.deviceKey, { batchRows: 7 });
    await up.start();
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < 12; i++) {
        for (const agent of agents) w.queue.append({ kind: "req", ex: `${agent}-${round}-${i}`, tool: "claude", host: "api.anthropic.com", agent, pid: null, raw: random(3 * KiB) });
      }
      for (const agent of agents) await up.noteTurnEnd({ tool: "claude", session: agent, agent });
      expect(await drain(up, w.queueDir, 60_000)).toBe(true);
    }
    const turns = await exportedTurns(core);
    expect(turns).toHaveLength(6);
    for (const t of turns) {
      expect(new Set(t.rows.map((r) => r.agent)).size).toBe(1);
      expect(t.rows.map((r) => r.seq as number)).toEqual([...t.rows.map((r) => r.seq as number)].sort((a, b) => a - b));
      expect(t.rows).toHaveLength(12);
    }
    await everyRowOnce(core, w.queueDir);
    const order = receiveOrder(core);
    expect(order.length).toBeGreaterThan(6);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(core.logs.some((l) => l.includes("device-capture: drain finished"))).toBe(true);
  }, 240_000);

  it("a lost state file: the plugin asks Core where the stream stands, sends nothing again, and the history shows no gap", async () => {
    const root = await mkdtemp(join(homedir(), "am-lost-state-e2e-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const queueDir = join(root, "rec");
    const queue = openQueue(queueDir, { segmentBytes: 1_500 });
    const core = await startCore(process.env.PAM_E2E_CORE_DIR!, join(root, "core"), nextPort++);
    const info = await core.info();
    small(queue, 40, "l");
    const first = await uploaderFor(root, queueDir, core.port, info.deviceKey);
    await first.up.noteTurnEnd({ tool: "claude", session: AGENT, agent: AGENT });
    expect(await drain(first.up, queueDir, 60_000)).toBe(true);
    // What Core holds is pruned from the queue; then the state file is lost.
    expect(readdirSync(join(queueDir, "queue")).filter((f) => f.startsWith("seg-")).length).toBeLessThan(3);
    const stream = first.up.status().streamId;
    first.channel.close();
    rmSync(join(root, "capture-state.json"));
    const second = await uploaderFor(root, queueDir, core.port, info.deviceKey);
    expect(await drain(second.up, queueDir, 60_000)).toBe(true);
    expect(second.up.status()).toMatchObject({ streamId: stream, cursor: 40, through: 40 });
    // One message went up: the empty batch that asks for the cursors.
    expect(second.channel.sizes).toHaveLength(1);
    const counts = (await (await fetch(`http://127.0.0.1:${core.port}/_e2e/counts`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json()) as { rows: number; turns: number };
    expect(counts).toMatchObject({ rows: 40, turns: 1 });
    const history = await fetch(`http://127.0.0.1:${core.port}/v1/devices/history`, { method: "POST", headers: { "content-type": "application/json", "x-tdai-service-id": "default", "x-tdai-user-key": info.ownerKey, authorization: info.bearer }, body: JSON.stringify({ limit: 20 }) });
    const items = ((await history.json()) as { data: { turns: { items: { status?: string }[] }[] } }).data.turns.flatMap((t) => t.items);
    expect(items.filter((i) => String(i.status).startsWith("gap"))).toEqual([]);
  }, 120_000);

  // The route of the acceptance run: one 5 MB row at 10 KiB/s takes about nine minutes, so it runs only when asked for.
  it.skipIf(process.env.PAM_E2E_SLOW !== "1")("a 5 MB row goes up as parts at 10 KiB/s, every message within 64 KiB, and every row is in Core once", async () => {
    const w = await workspace();
    const core = await startCore(process.env.PAM_E2E_CORE_DIR!, w.work, nextPort++);
    const proxy = await startThrottleProxy({ target: core.port, bytesPerSecond: 10 * KiB });
    cleanups.push(proxy.close);
    const info = await core.info();
    small(w.queue, 5, "a");
    const big = row(w.queue, "incident", random(5_265_984));
    small(w.queue, 5, "b");
    const { up, channel } = await uploaderFor(w.root, w.queueDir, proxy.port, info.deviceKey);
    await up.noteTurnEnd({ tool: "claude", session: AGENT, agent: AGENT });
    expect(await drain(up, w.queueDir, 1_000_000)).toBe(true);
    expect(Math.max(...channel.sizes)).toBeLessThanOrEqual(CAPTURE_MESSAGE_BYTES);
    expect(proxy.connections).toBe(1);
    sameRow(await exportedRows(core), w.queueDir, big);
    await everyRowOnce(core, w.queueDir);
  }, 1_200_000);
});
