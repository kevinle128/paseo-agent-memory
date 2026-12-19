import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createCaptureTransport } from "../../server/capture-transport";
import { redactRow } from "../../server/capture-redact";
import { createCaptureUploader, type CaptureUploader } from "../../server/capture-uploader";
import { createInjectionLog } from "../../server/injection";
import { lastSeq, openQueue, readQueue } from "../../server/recorder-queue.mjs";
import { sleep } from "../support/recorder-harness";
import { startThrottleProxy } from "./support/throttle-proxy";

/**
 * Opt-in end-to-end runs of the capture upload over a slow or cutting route, against the capture harness of a real Core:
 *   PAM_E2E=1 PAM_E2E_CORE_DIR=<MemoryCore folder of the branch> [PAM_E2E_OLD_CORE_DIR=<MemoryCore folder of an older revision>] \
 *     npx vitest run tests/e2e/capture-slow-link.e2e.test.ts
 * The old-Core cases need the second folder (a revision with no part route); they are skipped without it.
 */
const E2E = process.env.PAM_E2E === "1" && !!process.env.PAM_E2E_CORE_DIR;
const OLD = E2E && !!process.env.PAM_E2E_OLD_CORE_DIR;
const PATH = `/opt/homebrew/bin:${homedir()}/.local/bin:/usr/local/bin:/usr/bin:/bin`;
const KiB = 1024;
const AGENT = "e2e-agent";

const coreDirOf = (dir: string) => (existsSync(join(dir, "MemoryCore")) ? join(dir, "MemoryCore") : dir);

describe.skipIf(!E2E)("capture over a slow route", () => {
  const cleanups: (() => Promise<void>)[] = [];
  let nextPort = 18_480;
  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn().catch(() => undefined);
  });

  interface Core {
    port: number;
    work: string;
    info: () => Promise<{ port: number; bearer: string; deviceKey: string; ownerKey: string }>;
    stop: () => Promise<void>;
  }
  /** Starts the capture harness of a Core on `work` (a folder with earlier data keeps its owner and keys) on a fixed port. */
  async function startCore(coreDir: string, work: string, port: number): Promise<Core> {
    const child: ChildProcess = spawn("npx", ["tsx", "src/device-capture/e2e-server.ts", work], { cwd: coreDirOf(coreDir), env: { ...process.env, PATH, E2E_CORE_PORT: String(port) }, stdio: "ignore" });
    const stop = async () => {
      if (child.exitCode !== null) return;
      const exited = new Promise((r) => child.once("exit", r));
      child.kill("SIGTERM");
      await exited;
    };
    cleanups.push(stop);
    for (let i = 0; i < 300; i++) {
      try {
        if ((await fetch(`http://127.0.0.1:${port}/_e2e/counts`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).ok) break;
      } catch {
        await sleep(100);
      }
      if (i === 299) throw new Error("Core harness did not start");
    }
    return { port, work, info: async () => JSON.parse(await readFile(join(work, "core.json"), "utf8")), stop };
  }

  async function exportedRows(core: Core) {
    const info = await core.info();
    const res = await fetch(`http://127.0.0.1:${core.port}/v1/devices/export`, { method: "POST", headers: { "content-type": "application/json", "x-tdai-service-id": "default", "x-tdai-user-key": info.ownerKey, authorization: info.bearer }, body: "{}" });
    const json = (await res.json()) as { data: { lines: string[] } };
    return json.data.lines.flatMap((l) => (JSON.parse(l) as { rows: Record<string, unknown>[] }).rows);
  }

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

  function uploaderFor(root: string, queueDir: string, origin: string, key: string) {
    const logs: string[] = [];
    const transport = createCaptureTransport({ readCredential: async () => ({ origin, key, instanceId: "default", installId: "install-1234" }), env: {}, log: (l) => logs.push(l) });
    const up = createCaptureUploader({ dir: root, queueDir, post: transport.post, postPart: transport.postPart, injections: createInjectionLog({ dir: root }), now: Date.now, settleMs: 0, log: (l) => logs.push(l) });
    return { up, logs };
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

  /** The stored form of every queue row that Core exports must equal the redacted row the plugin read. */
  const redacted = (queueDir: string, seq: number) => JSON.stringify(redactRow(readQueue(queueDir, seq - 1, 1).rows[0]!));
  const sameRow = (rows: Record<string, unknown>[], queueDir: string, seq: number) => {
    const got = rows.find((r) => r.seq === seq);
    expect(got).toBeDefined();
    expect(JSON.stringify(got)).toBe(redacted(queueDir, seq));
  };

  it("a 5 MB row crosses a 64 KiB/s route that cuts a silent request after 20 s, and the rows around it arrive; the same row whole is cut", async () => {
    const w = await workspace();
    const core = await startCore(process.env.PAM_E2E_CORE_DIR!, w.work, nextPort++);
    const proxy = await startThrottleProxy({ target: core.port, bytesPerSecond: 64 * KiB, cutAfterMs: 20_000 });
    cleanups.push(proxy.close);
    const info = await core.info();
    small(w.queue, 20, "a");
    const big = row(w.queue, "incident", random(5_265_984));
    small(w.queue, 20, "b");
    const { up } = uploaderFor(w.root, w.queueDir, `http://127.0.0.1:${proxy.port}`, info.deviceKey);
    await up.noteTurnEnd({ tool: "claude", session: AGENT, agent: AGENT });
    expect(await drain(up, w.queueDir, 230_000)).toBe(true);
    expect(proxy.seen.every((r) => r.bytes <= 300_000)).toBe(true);
    expect(proxy.seen.some((r) => r.cut)).toBe(false);
    sameRow(await exportedRows(core), w.queueDir, big);

    // The same row sent whole, as the 0.7.2 transport did, never gets through this route.
    const body = gzipSync(JSON.stringify({ batch_id: "control", stream_id: "control", from_seq: 1, to_seq: 1, rows: readQueue(w.queueDir, big - 1, 1).rows.map(redactRow), turns: [] }));
    const before = proxy.seen.length;
    const outcome = await fetch(`http://127.0.0.1:${proxy.port}/v1/devices/capture`, { method: "POST", headers: { "content-type": "application/json", "content-encoding": "gzip", "x-tdai-user-key": info.deviceKey, "x-tdai-service-id": "default" }, body }).then(() => "answered", () => "cut");
    expect(outcome).toBe("cut");
    expect(proxy.seen.slice(before).some((r) => r.cut)).toBe(true);
  }, 400_000);

  it("a route that cuts 256 KiB parts by time but passes 128 KiB parts delivers a 1 MiB row and the rows after it", async () => {
    const w = await workspace();
    const core = await startCore(process.env.PAM_E2E_CORE_DIR!, w.work, nextPort++);
    const proxy = await startThrottleProxy({ target: core.port, bytesPerSecond: 32 * KiB, cutAfterMs: 4_000 });
    cleanups.push(proxy.close);
    const info = await core.info();
    const big = row(w.queue, "mid", random(1024 * KiB));
    small(w.queue, 10, "after");
    const { up } = uploaderFor(w.root, w.queueDir, `http://127.0.0.1:${proxy.port}`, info.deviceKey);
    await up.noteTurnEnd({ tool: "claude", session: AGENT, agent: AGENT });
    expect(await drain(up, w.queueDir, 200_000)).toBe(true);
    expect(proxy.seen.some((r) => r.cut)).toBe(true);
    expect(Math.max(...proxy.seen.filter((r) => r.status === 200 && r.url.endsWith("/part")).map((r) => r.bytes))).toBeLessThanOrEqual(140_000);
    sameRow(await exportedRows(core), w.queueDir, big);
  }, 260_000);

  it("a route that answers 502 to any body above 150,000 bytes delivers a 1 MiB row in smaller parts, and the rows after it", async () => {
    const w = await workspace();
    const core = await startCore(process.env.PAM_E2E_CORE_DIR!, w.work, nextPort++);
    const proxy = await startThrottleProxy({ target: core.port, refuseAbove: { bytes: 150_000, status: 502 } });
    cleanups.push(proxy.close);
    const info = await core.info();
    const big = row(w.queue, "mid", random(1024 * KiB));
    small(w.queue, 10, "after");
    const { up } = uploaderFor(w.root, w.queueDir, `http://127.0.0.1:${proxy.port}`, info.deviceKey);
    await up.noteTurnEnd({ tool: "claude", session: AGENT, agent: AGENT });
    expect(await drain(up, w.queueDir, 120_000)).toBe(true);
    expect(proxy.seen.some((r) => r.status === 502)).toBe(true);
    expect(proxy.seen.filter((r) => r.status === 200).every((r) => r.bytes <= 150_000)).toBe(true);
    sameRow(await exportedRows(core), w.queueDir, big);
  }, 180_000);

  it("a mark with 200,000 CJK characters of recalled text, then a row, arrive with every request under 300,000 bytes", async () => {
    const w = await workspace();
    const core = await startCore(process.env.PAM_E2E_CORE_DIR!, w.work, nextPort++);
    const proxy = await startThrottleProxy({ target: core.port });
    cleanups.push(proxy.close);
    const info = await core.info();
    const text = Array.from({ length: 200_000 }, () => String.fromCodePoint(0x4e00 + Math.floor(Math.random() * 20_000))).join("");
    const injections = createInjectionLog({ dir: w.root });
    await injections.append({ session: AGENT, tool: "claude", text, position: "trailing-text-part" });
    small(w.queue, 3, "m");
    const { up } = uploaderFor(w.root, w.queueDir, `http://127.0.0.1:${proxy.port}`, info.deviceKey);
    await up.noteTurnEnd({ tool: "claude", session: AGENT, agent: AGENT });
    expect(await drain(up, w.queueDir, 60_000)).toBe(true);
    expect(proxy.seen.some((r) => r.url.endsWith("/part"))).toBe(true);
    // A row queued after the mark's boundary arrives too.
    const next = row(w.queue, "next", Buffer.from("POST /v1/messages HTTP/1.1\r\n\r\n{}").toString("base64"));
    expect(await drain(up, w.queueDir, 30_000)).toBe(true);
    expect(proxy.seen.every((r) => r.bytes <= 300_000)).toBe(true);
    sameRow(await exportedRows(core), w.queueDir, next);
  }, 90_000);

  it.skipIf(!OLD)("an old Core with no part route gets a 400 KiB text row whole, because it fits", async () => {
    const w = await workspace();
    const core = await startCore(process.env.PAM_E2E_OLD_CORE_DIR!, w.work, nextPort++);
    const proxy = await startThrottleProxy({ target: core.port });
    cleanups.push(proxy.close);
    const info = await core.info();
    const text = row(w.queue, "text", Buffer.from("hello world ".repeat(35_000)).toString("base64").slice(0, 400 * KiB));
    small(w.queue, 2, "after");
    const { up } = uploaderFor(w.root, w.queueDir, `http://127.0.0.1:${proxy.port}`, info.deviceKey);
    await up.noteTurnEnd({ tool: "claude", session: AGENT, agent: AGENT });
    expect(await drain(up, w.queueDir, 60_000)).toBe(true);
    expect(proxy.seen.find((r) => r.url.endsWith("/part"))?.status).toBe(403);
    sameRow(await exportedRows(core), w.queueDir, text);
  }, 120_000);

  it.skipIf(!OLD)("Core rolled back and restored: the big row waits while Core is old and goes as parts when the new Core is back, in one uploader", async () => {
    const w = await workspace();
    const port = nextPort++;
    let core = await startCore(process.env.PAM_E2E_CORE_DIR!, w.work, port);
    const proxy = await startThrottleProxy({ target: port });
    cleanups.push(proxy.close);
    const info = await core.info();
    small(w.queue, 10, "first");
    const { up } = uploaderFor(w.root, w.queueDir, `http://127.0.0.1:${proxy.port}`, info.deviceKey);
    await up.noteTurnEnd({ tool: "claude", session: AGENT, agent: AGENT });
    expect(await drain(up, w.queueDir, 30_000)).toBe(true);
    const stream = up.status().streamId;

    await core.stop();
    core = await startCore(process.env.PAM_E2E_OLD_CORE_DIR!, w.work, port);
    const big = row(w.queue, "incident", random(5_265_984));
    small(w.queue, 3, "behind");
    await up.noteTurnEnd({ tool: "claude", session: AGENT, agent: AGENT });
    const mark = proxy.seen.length;
    for (let i = 0; i < 6; i++) {
      await up.tick();
      await sleep(1_500);
    }
    expect(up.status().cursor).toBe(10);
    const during = proxy.seen.slice(mark);
    expect(during.some((r) => r.url.endsWith("/part") && r.status === 403)).toBe(true);
    // The whole row cannot fit one request, so none was sent for it.
    expect(during.filter((r) => r.url.endsWith("/capture")).every((r) => r.bytes <= 300_000)).toBe(true);
    expect(during.filter((r) => r.url.endsWith("/capture") && r.bytes > 100_000)).toHaveLength(0);

    await core.stop();
    core = await startCore(process.env.PAM_E2E_CORE_DIR!, w.work, port);
    expect(await drain(up, w.queueDir, 120_000)).toBe(true);
    expect(up.status()).toMatchObject({ streamId: stream, cursor: lastSeq(w.queueDir) });
    sameRow(await exportedRows(core), w.queueDir, big);
  }, 300_000);
});
