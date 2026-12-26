import { appendFileSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createDeflateRaw, deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { tmp } from "./support/recorder-harness";
// @ts-expect-error plain ESM without types: the recorder runs as its own service
import { classifyHttp, classifyWsFrame, resetFrom, usageSignal } from "../recorder/quota.mjs";
import { openQueue } from "../server/recorder-queue.mjs";
import { lastSeq, readQueue } from "../server/queue-reader";
// @ts-expect-error plain ESM without types
import { pidFromLsof, pidFromNetstat } from "../recorder/netstat.mjs";
// @ts-expect-error plain ESM without types
import { WsDecoder } from "../recorder/ws.mjs";
// @ts-expect-error plain ESM without types
import { HttpParser, dechunk } from "../recorder/http-parser.mjs";

const NOW = Date.parse("2026-12-09T04:00:00Z");

describe("quota detection", () => {
  it("Claude: 429 with unified status rejected is quota; the reset time comes from the unified header", () => {
    const reset = Math.floor(NOW / 1000) + 5 * 3600;
    const r = classifyHttp("claude", { status: 429, headers: { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(reset) }, body: "{}" }, NOW);
    expect(r).toEqual({ kind: "quota", resetAt: reset * 1000 });
  });
  it("Claude: a real weekly-limit reply seen on 2026-12-09 is quota, with the reset time from its header", () => {
    const real = JSON.parse(readFileSync(join(__dirname, "fixtures", "claude-quota-429.json"), "utf8")) as { status: number; headers: Record<string, string>; body: string };
    const verdict = classifyHttp("claude", real, NOW);
    expect(verdict.kind).toBe("quota");
    expect(verdict.resetAt).toBe(Number(real.headers["anthropic-ratelimit-unified-reset"]) * 1000);
  });
  it("Claude: other replies are not quota", () => {
    expect(classifyHttp("claude", { status: 429, headers: { "anthropic-ratelimit-unified-status": "allowed_warning" }, body: "{}" }, NOW).kind).toBe("other");
    expect(classifyHttp("claude", { status: 404, headers: {}, body: '{"error":{"message":"thread_not_found"}}' }, NOW).kind).toBe("other");
    expect(classifyHttp("claude", { status: 200, headers: { "anthropic-ratelimit-unified-status": "rejected" }, body: "" }, NOW).kind).toBe("other");
  });
  it("Codex: usage_limit_reached in an HTTP 429 body, with resets_at in seconds", () => {
    const body = JSON.stringify({ error: { type: "usage_limit_reached", resets_at: 1796891788, resets_in_seconds: 236337 } });
    expect(classifyHttp("codex", { status: 429, headers: {}, body }, NOW)).toEqual({ kind: "quota", resetAt: 1796891788 * 1000 });
    expect(classifyHttp("codex", { status: 503, headers: {}, body: '{"error":{"type":"server_is_overloaded"}}' }, NOW).kind).toBe("other");
  });
  it("Codex: frames", () => {
    const quota = JSON.stringify({ type: "error", status_code: 429, error: { type: "usage_limit_reached", resets_in_seconds: 60 } });
    expect(classifyWsFrame(quota, NOW)).toEqual({ kind: "quota", resetAt: NOW + 60_000 });
    expect(classifyWsFrame(JSON.stringify({ type: "response.failed", response: { error: { code: "usage_limit_reached" } } }), NOW).kind).toBe("quota");
    expect(classifyWsFrame(JSON.stringify({ type: "error", status_code: 503, error: { type: "server_is_overloaded" } }), NOW).kind).toBe("other");
    expect(classifyWsFrame("not json usage_limit_reached", NOW).kind).toBe("other");
  });
  it("agy: RESOURCE_EXHAUSTED with QUOTA_EXHAUSTED; reset from RetryInfo; 503 capacity is not quota", () => {
    const body = JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", details: [{ reason: "QUOTA_EXHAUSTED", metadata: { quotaResetDelay: "165h28m11.445096818s" } }, { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "595691.445096818s" }] } });
    const r = classifyHttp("agy", { status: 429, headers: {}, body }, NOW);
    expect(r.kind).toBe("quota");
    expect(r.resetAt - NOW).toBe(595691_445);
    expect(classifyHttp("agy", { status: 503, headers: {}, body: '{"error":{"details":[{"reason":"MODEL_CAPACITY_EXHAUSTED"}]}}' }, NOW).kind).toBe("other");
    expect(classifyHttp("agy", { status: 429, headers: {}, body: '{"error":{"status":"RESOURCE_EXHAUSTED","message":"rate"}}' }, NOW).kind).toBe("quota");
  });
  it("falls back to one hour when the provider gives no reset time", () => {
    expect(resetFrom("claude", { status: 429, headers: {}, body: "{}" }, NOW)).toBe(NOW + 3600_000);
  });
  it("Claude: an allowed reply is a usage signal", () => {
    expect(usageSignal("claude", { "anthropic-ratelimit-unified-status": "allowed" })).toEqual({ state: "ok" });
    expect(usageSignal("claude", { "anthropic-ratelimit-unified-status": "rejected" })).toBeNull();
    expect(usageSignal("claude", {})).toBeNull();
  });
});

describe("record queue", () => {
  it("appends numbered lines, reads from a sequence, and keeps files private", () => {
    const dir = tmp("queue-");
    const q = openQueue(dir);
    expect(q.append({ kind: "req" })).toBe(1);
    expect(q.append({ kind: "res" })).toBe(2);
    q.close();
    expect(statSync(join(dir, "queue")).mode & 0o777).toBe(0o700);
    const file = join(dir, "queue", readdirSync(join(dir, "queue"))[0]!);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readQueue(dir, 0, 10).rows.map((r: { seq: number }) => r.seq)).toEqual([1, 2]);
    expect(readQueue(dir, 1, 10).rows.map((r: { seq: number }) => r.seq)).toEqual([2]);
    expect(readQueue(dir, 0, 1).rows).toHaveLength(1);
  });
  it("continues the numbers after a restart and cuts a half-written last line", () => {
    const dir = tmp("queue-");
    const q = openQueue(dir);
    q.append({ kind: "req" });
    q.close();
    const file = join(dir, "queue", readdirSync(join(dir, "queue"))[0]!);
    appendFileSync(file, '{"seq":2,"kind":"re');
    const q2 = openQueue(dir);
    expect(q2.append({ kind: "res" })).toBe(2);
    q2.close();
    expect(readQueue(dir, 0, 10).rows.map((r: { seq: number; kind: string }) => `${r.seq}${r.kind}`)).toEqual(["1req", "2res"]);
  });
  it("starts a new file when the old one is full, and reads across files", () => {
    const dir = tmp("queue-");
    const q = openQueue(dir, { segmentBytes: 200 });
    for (let i = 0; i < 10; i++) q.append({ kind: "req", pad: "x".repeat(60) });
    q.close();
    expect(readdirSync(join(dir, "queue")).filter((n) => n.endsWith(".jsonl")).length).toBeGreaterThan(1);
    expect(readQueue(dir, 0, 100).rows).toHaveLength(10);
    expect(readQueue(dir, 7, 100).rows.map((r: { seq: number }) => r.seq)).toEqual([8, 9, 10]);
  });
  it("a failed append leaves no gap in the numbers", () => {
    const dir = tmp("queue-");
    const fault = join(dir, "fault");
    const q = openQueue(dir, { faultFile: fault });
    q.append({ kind: "req" });
    writeFileSync(fault, "ENOSPC");
    expect(() => q.append({ kind: "res" })).toThrow(/ENOSPC/);
    rmSync(fault);
    expect(q.append({ kind: "res" })).toBe(2);
    q.close();
    expect(readQueue(dir, 0, 10).rows.map((r: { seq: number }) => r.seq)).toEqual([1, 2]);
  });
  it("a segment that cannot be read stops the read and returns the rows before it", () => {
    const dir = tmp("queue-");
    const q = openQueue(dir, { segmentBytes: 200 });
    for (let i = 0; i < 10; i++) q.append({ kind: "req", pad: "x".repeat(60) });
    q.close();
    const files = readdirSync(join(dir, "queue")).sort();
    // A directory in place of the segment fails to read for every user, root included.
    const seg = join(dir, "queue", files[1]!);
    renameSync(seg, `${seg}.away`);
    mkdirSync(seg);
    const stopped = readQueue(dir, 0, 100);
    rmSync(seg, { recursive: true });
    renameSync(`${seg}.away`, seg);
    expect(stopped.stalled).toMatchObject({ file: files[1] });
    expect(stopped.rows.length).toBeGreaterThan(0);
    expect(stopped.rows.map((r: { seq: number }) => r.seq)).toEqual(Array.from({ length: stopped.rows.length }, (_, i) => i + 1));
    const whole = readQueue(dir, 0, 100);
    expect(whole.stalled).toBeNull();
    expect(whole.rows).toHaveLength(10);
  });
  it("a read that goes on from the last one gives the same rows as one from the start, also after a new file took the place of the old", () => {
    const dir = tmp("rq-");
    const fill = (tag: string, rows: number) => {
      const q = openQueue(dir, { segmentBytes: 3 << 20 });
      for (let i = 0; i < rows; i++) q.append({ kind: "req", raw: `${tag}é`.repeat(1 + ((i * 7919) % 9000)) });
      q.close();
    };
    const steps = () => {
      const out = [];
      for (let after = 0, rows; (rows = readQueue(dir, after, 37).rows).length > 0; after = rows.at(-1)!.seq) out.push(...rows);
      return out;
    };
    fill("a", 500);
    expect(steps()).toEqual(readQueue(dir, 0, 1e6).rows);
    expect(steps()).toHaveLength(500);
    expect(readQueue(dir, 3, 2).rows.map((r) => r.seq)).toEqual([4, 5]);
    fill("b", 40);
    expect(readQueue(dir, 500, 1e6).rows.map((r) => r.seq)).toEqual(Array.from({ length: 40 }, (_, i) => 501 + i));
    readQueue(dir, 100, 5);
    rmSync(join(dir, "queue"), { recursive: true });
    fill("c", 200);
    expect(readQueue(dir, 100, 1e6).rows).toHaveLength(100);
  });

  it("finds the last number behind a cut line and in a row larger than the first look", () => {
    const dir = tmp("rq-");
    expect(lastSeq(dir)).toBe(0);
    const q = openQueue(dir);
    q.append({ kind: "req" });
    q.append({ kind: "req", inner: { seq: 7 }, raw: "x".repeat(700_000) });
    q.close();
    expect(lastSeq(dir)).toBe(2);
    appendFileSync(join(dir, "queue", readdirSync(join(dir, "queue"))[0]!), `{"seq":3,"raw":"${"y".repeat(90_000)}`);
    expect(lastSeq(dir)).toBe(2);
  });

  it("a malformed line is skipped and reported with its segment and line number", () => {
    const dir = tmp("queue-");
    const q = openQueue(dir);
    q.append({ kind: "req" });
    const file = join(dir, "queue", readdirSync(join(dir, "queue"))[0]!);
    appendFileSync(file, "not json\n");
    q.append({ kind: "res" });
    q.close();
    const told: string[] = [];
    expect(readQueue(dir, 0, 10, (l: string) => told.push(l)).rows.map((r: { seq: number }) => r.seq)).toEqual([1, 2]);
    expect(told).toEqual([expect.stringContaining("line 2 in seg-")]);
  });
  it("refuses a directory it cannot write", () => {
    const dir = tmp("queue-");
    const blocker = join(dir, "queue");
    writeFileSync(blocker, "not a directory");
    expect(() => openQueue(dir)).toThrow();
    void mkdirSync;
  });
});

describe("WebSocket frame decoder", () => {
  const TAIL = Buffer.from([0, 0, 0xff, 0xff]);
  /** One frame as the wire carries it; a masked frame is a client frame. */
  const frame = (payload: Buffer, o: { rsv1?: boolean; fin?: boolean; op?: number; mask?: boolean } = {}) => {
    const { rsv1 = false, fin = true, op = 1, mask = false } = o;
    const len = payload.length < 126 ? [payload.length | (mask ? 0x80 : 0)] : [126 | (mask ? 0x80 : 0), payload.length >> 8, payload.length & 255];
    const key = Buffer.from([9, 8, 7, 6]);
    const body = mask ? Buffer.from(payload.map((b, i) => b ^ key[i % 4]!)) : payload;
    return Buffer.concat([Buffer.from([(fin ? 0x80 : 0) | (rsv1 ? 0x40 : 0) | op, ...len]), mask ? key : Buffer.alloc(0), body]);
  };
  /** A deflate context for one direction: with context takeover it is kept across messages. */
  const deflater = (noTakeover = false) => {
    let z = createDeflateRaw();
    return async (text: string) => {
      if (noTakeover) z = createDeflateRaw();
      const out: Buffer[] = [];
      z.on("data", (d: Buffer) => out.push(d));
      z.write(text);
      await new Promise<void>((ok) => z.flush(2 /* Z_SYNC_FLUSH */, () => ok()));
      z.removeAllListeners("data");
      const all = Buffer.concat(out);
      return all.subarray(0, all.length - TAIL.length);
    };
  };
  type Item = { raw: Buffer; rows: { op?: number; data?: Buffer; raw?: Buffer; undecoded?: boolean }[]; late?: boolean; failed?: boolean };
  const decoded = (items: Item[]) => items.flatMap((i) => i.rows.map((r) => (r.data ? `${r.op}:${r.data.toString()}` : "raw")));
  const msg = '{"type":"response.create","input":"hello hello hello hello"}';

  it("a compressed client message is written decoded", async () => {
    const z = deflater();
    const wire = frame(await z(msg), { rsv1: true, mask: true });
    const items: Item[] = await new WsDecoder({ deflate: true }).feed(wire);
    expect(decoded(items)).toEqual([`1:${msg}`]);
    expect(items[0].raw.equals(wire)).toBe(true);
  });

  it("a compressed server message is written decoded, split at any byte", async () => {
    const z = deflater();
    const wire = Buffer.concat([frame(await z(msg), { rsv1: true }), frame(Buffer.from("plain"))]);
    const dec = new WsDecoder({ deflate: true });
    const got: Item[] = [];
    for (let i = 0; i < wire.length; i += 5) got.push(...(await dec.feed(wire.subarray(i, i + 5))));
    expect(decoded(got)).toEqual([`1:${msg}`, "1:plain"]);
    expect(Buffer.concat(got.map((g) => g.raw)).equals(wire)).toBe(true);
  });

  it("a message in several frames is written once, whole, on its last frame", async () => {
    const z = deflater();
    const packed = await z(msg);
    const wire = [frame(packed.subarray(0, 10), { rsv1: true, fin: false }), frame(packed.subarray(10), { op: 0 })];
    const items: Item[] = await new WsDecoder({ deflate: true }).feed(Buffer.concat(wire));
    expect(items.map((i) => i.raw.equals(wire[items.indexOf(i)]!))).toEqual([true, true]);
    expect(decoded(items)).toEqual([`1:${msg}`]);
    expect(items[0].rows).toEqual([]);
    expect(items[1].late).toBe(true);
  });

  it("context takeover across messages decodes each message", async () => {
    const z = deflater();
    const dec = new WsDecoder({ deflate: true });
    for (const m of [msg, msg, `${msg} again`]) expect(decoded(await dec.feed(frame(await z(m), { rsv1: true })))).toEqual([`1:${m}`]);
  });

  it("context takeover over messages that each end with a final deflate block decodes every message", async () => {
    const dec = new WsDecoder({ deflate: true });
    const first = deflateRawSync(Buffer.from("abc"));
    const second = deflateRawSync(Buffer.from("def"));
    // The third message refers back into the window that the earlier messages left.
    const window = Buffer.from("abcdef");
    const third = deflateRawSync(Buffer.from(`abcdef ${msg}`), { dictionary: window });
    const big = "x".repeat(70_000) + msg;
    const fourth = deflateRawSync(Buffer.from(big), { dictionary: Buffer.from(`abcdef ${msg}`) });
    const items: Item[] = await dec.feed(Buffer.concat([first, second, third].map((p) => frame(p, { rsv1: true }))));
    expect(decoded(items)).toEqual(["1:abc", "1:def", `1:abcdef ${msg}`]);
    expect(items.some((i) => i.failed)).toBe(false);
    const last: Item[] = await dec.feed(frame(fourth, { rsv1: true }));
    expect(decoded(last)).toEqual([`1:${big}`]);
    expect(decoded(await dec.feed(frame(await deflater()(msg), { rsv1: true })))).toEqual([`1:${msg}`]);
  });

  it("a final deflate block followed by an empty stored block decodes, and the next message uses its window", async () => {
    const dec = new WsDecoder({ deflate: true });
    // RFC 7692 7.2.3.3: "Hello" in a final block, then the header byte of an empty stored block.
    const hello = Buffer.from([0xf3, 0x48, 0xcd, 0xc9, 0xc9, 0x07, 0x00, 0x00]);
    const next = deflateRawSync(Buffer.from(`Hello ${msg}`), { dictionary: Buffer.from("Hello") });
    const items: Item[] = await dec.feed(Buffer.concat([frame(hello, { rsv1: true }), frame(next, { rsv1: true })]));
    expect(decoded(items)).toEqual(["1:Hello", `1:Hello ${msg}`]);
    expect(items.some((i) => i.failed)).toBe(false);
    const extra: Item[] = await new WsDecoder({ deflate: true }).feed(frame(Buffer.concat([hello, Buffer.from([1])]), { rsv1: true }));
    expect(extra[0].failed).toBe(true);
  });

  it("client_no_context_takeover and server_no_context_takeover decode each message", async () => {
    const z = deflater(true);
    const dec = new WsDecoder({ deflate: true, noTakeover: true });
    for (const m of [msg, msg]) expect(decoded(await dec.feed(frame(await z(m), { rsv1: true, mask: true })))).toEqual([`1:${m}`]);
  });

  it("an uncompressed socket writes decoded rows, binary included", async () => {
    const dec = new WsDecoder({ deflate: false });
    const items: Item[] = await dec.feed(Buffer.concat([frame(Buffer.from("a b"), { mask: true }), frame(Buffer.from([1, 2, 3]), { op: 2 })]));
    expect(items.flatMap((i) => i.rows.map((r) => `${r.op}:${r.data!.toString("hex")}`))).toEqual([`1:${Buffer.from("a b").toString("hex")}`, "2:010203"]);
  });

  it("a failed message after decoded messages with context takeover writes all its fragments raw, and later compressed messages of that direction raw", async () => {
    const z = deflater();
    const dec = new WsDecoder({ deflate: true });
    expect(decoded(await dec.feed(frame(await z(msg), { rsv1: true })))).toEqual([`1:${msg}`]);
    const bad = [frame(Buffer.from("garbage-not-deflate"), { rsv1: true, fin: false }), frame(Buffer.from("more garbage"), { op: 0 })];
    const items: Item[] = await dec.feed(Buffer.concat(bad));
    expect(items[0].rows).toEqual([]);
    expect(items[1].failed).toBe(true);
    expect(items[1].rows.map((r) => r.raw!.equals(bad[items[1].rows.indexOf(r)]!))).toEqual([true, true]);
    expect(items[1].rows.every((r) => r.undecoded)).toBe(true);
    const later: Item[] = await dec.feed(frame(await z(msg), { rsv1: true }));
    expect(later[0].failed).toBe(false);
    expect(later[0].rows).toMatchObject([{ undecoded: true }]);
    expect(decoded(await dec.feed(frame(Buffer.from("not compressed"))))).toEqual(["1:not compressed"]);
  });

  it("a failed message without context takeover writes it raw and decodes the next message", async () => {
    const z = deflater(true);
    const dec = new WsDecoder({ deflate: true, noTakeover: true });
    const failed: Item[] = await dec.feed(frame(Buffer.from("garbage-not-deflate"), { rsv1: true }));
    expect(failed[0]).toMatchObject({ failed: true, rows: [{ undecoded: true }] });
    expect(decoded(await dec.feed(frame(await z(msg), { rsv1: true })))).toEqual([`1:${msg}`]);
  });

  it("a close frame is written; ping and pong are not", async () => {
    const dec = new WsDecoder({ deflate: true });
    const items: Item[] = await dec.feed(Buffer.concat([frame(Buffer.from("hi"), { op: 9 }), frame(Buffer.from("hi"), { op: 10 }), frame(Buffer.from([0x03, 0xe8]), { op: 8 })]));
    expect(decoded(items)).toEqual([`8:${Buffer.from([0x03, 0xe8]).toString()}`]);
    expect(items[0].rows).toEqual([]);
  });
});

describe("chunked body", () => {
  it("stops at a chunk size too large to count", () => {
    expect(dechunk(Buffer.from("3\r\nabc\r\n" + "f".repeat(300) + "\r\nrest of the body\r\n0\r\n\r\n")).toString()).toBe("abc");
    expect(dechunk(Buffer.from("3\r\nabc\r\n20000000000000\r\nxyz\r\n0\r\n\r\n")).toString()).toBe("abc");
  });

  it("marks a stream broken when a chunk size is too large to count", () => {
    const parser = new HttpParser("response");
    parser.feed(Buffer.from("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n" + "f".repeat(300) + "\r\nxyz"));
    expect(parser.broken).toBe(true);
  });
});

describe("calling process on Windows (netstat)", () => {
  const out = [
    "Active Connections",
    "",
    "  Proto  Local Address          Foreign Address        State           PID",
    "  TCP    127.0.0.1:18463        0.0.0.0:0              LISTENING       4321",
    "  TCP    127.0.0.1:51234        127.0.0.1:18463        ESTABLISHED     7788",
    "  TCP    127.0.0.1:18463        127.0.0.1:51234        ESTABLISHED     4321",
    "  TCP    127.0.0.1:51300        127.0.0.1:9229         ESTABLISHED     9001",
    "  TCP    127.0.0.1:51301        127.0.0.1:18463        TIME_WAIT       0",
    "  TCP    127.0.0.1:51302        127.0.0.1:18463        HERGESTELLT     5566",
    "",
  ].join("\r\n");
  it("finds the client's pid on the line of its own local port, whatever language the state word is in", () => {
    expect(pidFromNetstat(out, 51234, 18463, 4321)).toBe(7788);
    expect(pidFromNetstat(out, 51302, 18463, 4321)).toBe(5566);
  });
  it("answers nothing for the recorder's own pid, a closing socket, another recorder port or an unknown port", () => {
    expect(pidFromNetstat(out, 18463, 51234, 4321)).toBeNull();
    expect(pidFromNetstat(out, 51301, 18463, 4321)).toBeNull();
    expect(pidFromNetstat(out, 51300, 18463, 4321)).toBeNull();
    expect(pidFromNetstat(out, 60000, 18463, 4321)).toBeNull();
    expect(pidFromNetstat("", 51234, 18463, 4321)).toBeNull();
  });
});

describe("calling process on macOS and Linux (lsof -Fpn)", () => {
  /** `p<pid>` starts a process; each `f<fd>` and `n<local>-><remote>` pair below it is one connection. */
  const lsof = (...processes: [number, ...string[]][]) => processes.map(([pid, ...names]) => [`p${pid}`, ...names.flatMap((name, i) => [`f${i + 10}`, `n${name}`])].join("\n")).join("\n") + "\n";
  const recorder: [number, ...string[]] = [4321, "127.0.0.1:18463->127.0.0.1:51234"];
  const client: [number, ...string[]] = [7788, "127.0.0.1:51234->127.0.0.1:18463"];

  it("finds the process of the client's own connection, also when another process with the same port number is listed first", () => {
    const other: [number, ...string[]] = [2071, "[::1]:51234->[::1]:40000", "10.0.0.5:51234->10.0.0.9:443"];
    expect(pidFromLsof(lsof(other, recorder, client), 51234, 18463, 4321)).toBe(7788);
    expect(pidFromLsof(lsof([7788, "127.0.0.1:50000->127.0.0.1:9229", client[1]!]), 51234, 18463, 4321)).toBe(7788);
  });

  it("answers nothing when the port number is on the remote side, or the other end is not the recorder", () => {
    const toPort: [number, ...string[]] = [2071, "127.0.0.1:60001->127.0.0.1:51234", "127.0.0.1:51234->127.0.0.1:60001"];
    expect(pidFromLsof(lsof(toPort, recorder), 51234, 18463, 4321)).toBeNull();
    expect(pidFromLsof(lsof([2071, "127.0.0.1:51234->127.0.0.1:184630"], [2072, "127.0.0.1:151234->127.0.0.1:18463"]), 51234, 18463, 4321)).toBeNull();
  });

  it("answers nothing for the recorder's own connection", () => {
    expect(pidFromLsof(lsof(recorder), 51234, 18463, 4321)).toBeNull();
    expect(pidFromLsof(lsof([4321, client[1]!]), 51234, 18463, 4321)).toBeNull();
  });

  it("answers nothing when there is no name line", () => {
    expect(pidFromLsof("", 51234, 18463, 4321)).toBeNull();
    expect(pidFromLsof("p7788\nf12\np4321\nf16\n", 51234, 18463, 4321)).toBeNull();
  });
});
