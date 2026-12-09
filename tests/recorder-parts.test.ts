import { appendFileSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { tmp } from "./support/recorder-harness";
// @ts-expect-error plain ESM without types: the recorder runs as its own service
import { classifyHttp, classifyWsFrame, resetFrom, usageSignal } from "../recorder/quota.mjs";
import { openQueue, readQueue } from "../server/recorder-queue.mjs";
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
    expect(readQueue(dir, 0, 10).map((r: { seq: number }) => r.seq)).toEqual([1, 2]);
    expect(readQueue(dir, 1, 10).map((r: { seq: number }) => r.seq)).toEqual([2]);
    expect(readQueue(dir, 0, 1)).toHaveLength(1);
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
    expect(readQueue(dir, 0, 10).map((r: { seq: number; kind: string }) => `${r.seq}${r.kind}`)).toEqual(["1req", "2res"]);
  });
  it("starts a new file when the old one is full, and reads across files", () => {
    const dir = tmp("queue-");
    const q = openQueue(dir, { segmentBytes: 200 });
    for (let i = 0; i < 10; i++) q.append({ kind: "req", pad: "x".repeat(60) });
    q.close();
    expect(readdirSync(join(dir, "queue")).filter((n) => n.endsWith(".jsonl")).length).toBeGreaterThan(1);
    expect(readQueue(dir, 0, 100)).toHaveLength(10);
    expect(readQueue(dir, 7, 100).map((r: { seq: number }) => r.seq)).toEqual([8, 9, 10]);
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
    expect(readQueue(dir, 0, 10).map((r: { seq: number }) => r.seq)).toEqual([1, 2]);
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
  const frame = (payload: Buffer, rsv1: boolean, fin = true, op = 1) => Buffer.concat([Buffer.from([(fin ? 0x80 : 0) | (rsv1 ? 0x40 : 0) | op, payload.length]), payload]);
  it("reads compressed text frames split at any byte, and keeps raw bytes", async () => {
    const msg = '{"type":"error","error":{"type":"usage_limit_reached"}}';
    const z = deflateRawSync(Buffer.from(msg), { finishFlush: 2 /* Z_SYNC_FLUSH */ });
    const wire = Buffer.concat([frame(z.subarray(0, z.length - 4), true), frame(Buffer.from("plain"), false)]);
    const dec = new WsDecoder(false);
    const got: { raw: Buffer; text: string | null }[] = [];
    for (let i = 0; i < wire.length; i += 5) got.push(...(await dec.feed(wire.subarray(i, i + 5))));
    expect(got.map((g) => g.text)).toEqual([msg, "plain"]);
    expect(Buffer.concat(got.map((g) => g.raw)).equals(wire)).toBe(true);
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
