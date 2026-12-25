import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, gunzipSync, gzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { recorderAppliedProof } from "../server/recorder-service";
import {
  connectDirect,
  connectVia,
  makePki,
  rawExchange,
  readQueueFiles,
  sleep,
  startBridge,
  startRecorder,
  startStub,
  tmp,
  type Bridge,
  type Pki,
  type RecorderProc,
  type Stub,
} from "./support/recorder-harness";

let pki: Pki;
let stub: Stub;
const running: RecorderProc[] = [];
const bridges: Bridge[] = [];

beforeAll(async () => {
  pki = makePki(tmp("stub-pki-"));
  stub = await startStub(pki);
});
afterAll(async () => {
  await stub.close();
});
afterEach(async () => {
  for (const r of running.splice(0)) await r.kill();
  for (const b of bridges.splice(0)) await b.close();
  stub.onHttp = () => undefined;
  stub.onWs = () => undefined;
});

async function boot(extra: Record<string, unknown> = {}, withBridge = true) {
  const dir = tmp("rec-");
  const bridge = withBridge ? await startBridge(dir) : undefined;
  if (bridge) bridges.push(bridge);
  const rec = await startRecorder({ dir, stubPort: stub.port, stubCa: pki.caPem, bridgeFile: bridge?.file, extra: JSON.parse(JSON.stringify(extra).replaceAll("__DIR__", dir)) });
  running.push(rec);
  const ca = readFileSync(join(dir, "ca", "ca.pem"), "utf8");
  return { dir, rec, ca, bridge: bridge as Bridge };
}

const claudeRequest = (token: string, body = '{"model":"m","messages":[{"role":"user","content":"hi"}]}') =>
  Buffer.from(
    `POST /v1/messages?beta=true HTTP/1.1\r\nhost: api.anthropic.com\r\nX-Odd-Case: Keep-This\r\nauthorization: Bearer ${token}\r\nanthropic-version: 2023-06-01\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
const bodyOf = (raw: Buffer) => raw.subarray(raw.indexOf("\r\n\r\n") + 4).toString();
const statusOf = (raw: Buffer) => Number(/^HTTP\/1\.1 (\d{3})/.exec(raw.toString("latin1"))?.[1]);

describe("recorder service", () => {
  it("answers /healthz and refuses to start when its directory cannot be used", async () => {
    const { rec } = await boot({}, false);
    const res = await fetch(`http://127.0.0.1:${rec.port}/healthz`);
    expect(res.status).toBe(200);
    // Fail closed: a recorder that cannot record must not run.
    const blocked = tmp("rec-blocked-");
    writeFileSync(join(blocked, "ca"), "a file where the CA directory should be");
    await expect(startRecorder({ dir: blocked, stubPort: stub.port, stubCa: pki.caPem })).rejects.toThrow(/exited/);
  });

  it("keeps the CA key and the queue private to the user", async () => {
    const { dir, ca, rec } = await boot({}, false);
    const sock = await connectVia(rec.port, "api.anthropic.com", ca);
    await rawExchange(sock, claudeRequest("tokA"));
    sock.destroy();
    expect(statSync(join(dir, "ca", "ca.key")).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "queue")).mode & 0o777).toBe(0o700);
    for (const name of ["recorder.json"]) expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600);
    const seg = join(dir, "queue", readQueueSegmentName(dir));
    expect(statSync(seg).mode & 0o777).toBe(0o600);
    expect(rec.output()).not.toContain("tokA");
  });

  it("tunnels a host that is not a provider host without touching it", async () => {
    const { rec } = await boot({}, false);
    const target = await startStubTcpEcho();
    const sock = await new Promise<import("node:net").Socket>((resolve, reject) => {
      const net = require("node:net") as typeof import("node:net");
      const s = net.connect(rec.port, "127.0.0.1", () => s.write(`CONNECT 127.0.0.1:${target.port} HTTP/1.1\r\n\r\n`));
      s.once("data", (d) => (/200/.test(d.toString()) ? resolve(s) : reject(new Error("refused"))));
      s.once("error", reject);
    });
    const echoed = await new Promise<string>((r) => {
      sock.once("data", (d) => r(d.toString()));
      sock.write("plain-bytes");
    });
    expect(echoed).toBe("plain-bytes");
    sock.destroy();
    target.server.close();
    expect(readQueueFiles(rec.dir)).toHaveLength(0);
  });
});

function readQueueSegmentName(dir: string) {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return (require("node:fs") as typeof import("node:fs")).readdirSync(join(dir, "queue")).filter((n) => n.endsWith(".jsonl"))[0]!;
}
async function startStubTcpEcho() {
  const net = require("node:net") as typeof import("node:net"); // eslint-disable-line @typescript-eslint/no-require-imports
  const server = net.createServer((s) => s.on("data", (d) => s.write(d)));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, port: (server.address() as import("node:net").AddressInfo).port };
}

describe("byte-exact forwarding", () => {
  it("Claude HTTP: the stub receives the same bytes with and without the recorder, and the client gets the same reply bytes", async () => {
    stub.onHttp = () => ({ status: 200, headers: { "content-type": "application/json", "x-reply-case": "As-Sent" }, body: '{"id":"msg_1"}' });
    const direct = await connectDirect(stub.port, "api.anthropic.com", pki.caPem);
    const baseline = await rawExchange(direct, claudeRequest("tokA"));
    direct.destroy();
    const { rec, ca } = await boot({}, false);
    const via = await connectVia(rec.port, "api.anthropic.com", ca);
    const got = await rawExchange(via, claudeRequest("tokA"));
    via.destroy();
    const [a, b] = stub.requests.slice(-2);
    expect(a!.raw.length).toBeGreaterThan(100);
    expect(b!.raw.equals(a!.raw)).toBe(true);
    // The Date header differs between two replies; everything else is the same bytes.
    const strip = (r: Buffer) => r.toString("latin1").replace(/^date:.*\r\n/im, "");
    expect(strip(got)).toBe(strip(baseline));
  });

  it("agy: a request and its binary body reach the stub unchanged", async () => {
    const body = gzipSync(Buffer.from('{"project":"projaaaaaaaaaaaa1","request":{"contents":[]}}'));
    const head = Buffer.from(
      `POST /v1internal:streamGenerateContent?alt=sse HTTP/1.1\r\nHost: daily-cloudcode-pa.googleapis.com\r\nAuthorization: Bearer ya29.A\r\nContent-Encoding: gzip\r\nContent-Length: ${body.length}\r\n\r\n`,
    );
    const req = Buffer.concat([head, body]);
    const direct = await connectDirect(stub.port, "daily-cloudcode-pa.googleapis.com", pki.caPem);
    await rawExchange(direct, req);
    direct.destroy();
    const { rec, ca } = await boot({}, false);
    const via = await connectVia(rec.port, "daily-cloudcode-pa.googleapis.com", ca);
    await rawExchange(via, req);
    via.destroy();
    const [a, b] = stub.requests.slice(-2);
    expect(a!.raw.length).toBeGreaterThan(body.length);
    expect(b!.raw.equals(a!.raw)).toBe(true);
  });

  it("Codex WebSocket: the upgrade request and the frames reach the stub unchanged", async () => {
    const frames: Buffer[] = [];
    stub.onWs = (ws) => {
      ws.on("message", (m) => {
        frames.push(Buffer.from(m as Buffer));
        ws.send(JSON.stringify({ type: "response.completed" }));
      });
    };
    const { rec, ca, dir } = await boot({}, false);
    const sock = await connectVia(rec.port, "chatgpt.com", ca);
    const key = "dGhlIHNhbXBsZSBub25jZQ==";
    const upgrade = `GET /backend-api/codex/responses HTTP/1.1\r\nHost: chatgpt.com\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${key}\r\nAuthorization: Bearer cdxA\r\nchatgpt-account-id: acct-a\r\n\r\n`;
    sock.write(upgrade);
    await new Promise<void>((r) => sock.once("data", () => r()));
    const mask = Buffer.from([1, 2, 3, 4]);
    const payload = Buffer.from('{"type":"response.create"}');
    const frame = Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, Buffer.from(payload.map((b, i) => b ^ mask[i % 4]!))]);
    sock.write(frame);
    await sleep(300);
    sock.destroy();
    const seen = Buffer.concat(stub.conns.at(-1)!.raw);
    expect(seen.subarray(0, upgrade.length).toString("latin1")).toBe(upgrade);
    expect(seen.subarray(upgrade.length).equals(frame)).toBe(true);
    expect(frames.at(-1)!.toString()).toBe('{"type":"response.create"}');
    const msgs = readQueueFiles(dir).filter((r) => r.kind === "ws-msg");
    expect(msgs).toMatchObject([{ dir: "c2s", op: 1 }, { dir: "s2c", op: 1 }]);
    expect(Buffer.from(String(msgs[0]!.raw), "base64").toString()).toBe('{"type":"response.create"}');
    expect(Buffer.from(String(msgs[1]!.raw), "base64").toString()).toBe('{"type":"response.completed"}');
  });
  it("Codex WebSocket: a message above the keep limit is stored cut to it and marked truncated, and still reaches the client whole", async () => {
    const keep = 64 * 1024 * 1024;
    const big = Buffer.alloc(keep + 10, 0x61);
    stub.onWs = (ws) => ws.on("message", () => ws.send(big, { binary: true }));
    const { rec, ca, dir } = await boot({}, false);
    const tunnel = await connectVia(rec.port, "chatgpt.com", ca);
    const ws = new WebSocket("wss://chatgpt.com/backend-api/codex/responses", { createConnection: () => tunnel, headers: { Authorization: "Bearer cdxA", "chatgpt-account-id": "a" }, maxPayload: keep * 2 });
    const back: number[] = [];
    ws.on("message", (m) => back.push((m as Buffer).length));
    await new Promise<void>((r) => ws.once("open", () => r()));
    ws.send("go");
    await until(() => back.length > 0, 20_000);
    ws.close();
    await sleep(300);
    expect(back).toEqual([keep + 10]);
    const row = readQueueFiles(dir).find((r) => r.kind === "ws-msg" && r.dir === "s2c")!;
    expect(row.truncated).toBe(true);
    expect(Buffer.from(String(row.raw), "base64").length).toBe(keep);
  }, 60_000);
});

describe("in-flight account move", () => {
  const exhaustedClaude = () => ({
    status: 429,
    headers: {
      "content-type": "application/json",
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-reset": String(Math.floor(Date.now() / 1000) + 3600),
      "retry-after": "3600",
    },
    body: '{"type":"error","error":{"type":"rate_limit_error","message":"limit"}}',
  });

  it("Claude: hides the 429, resends the same bytes with the next account's token, and keeps rewriting the old token", async () => {
    stub.onHttp = (r) => (r.headers.authorization === "Bearer tokA" ? exhaustedClaude() : { status: 200, body: '{"served":"B"}' });
    const { rec, ca, bridge, dir } = await boot();
    bridge.reply = (b) => (b.state === "exhausted" ? { ok: true, account: "acct-b", from: {}, to: { authorization: "Bearer tokB" } } : { ok: true });
    const mark = stub.requests.length;
    const sock = await connectVia(rec.port, "api.anthropic.com", ca);
    const first = await rawExchange(sock, claudeRequest("tokA"));
    expect(statusOf(first)).toBe(200);
    expect(bodyOf(first)).toBe('{"served":"B"}');
    const seen = stub.requests.slice(mark);
    expect(seen).toHaveLength(2);
    // `raw` is everything the stub received on that connection so far: the resend is the tail after the first request.
    const sent = seen[0]!.raw.toString();
    expect(seen[1]!.raw.toString().slice(sent.length)).toBe(sent.replace("Bearer tokA", "Bearer tokB"));
    const quota = bridge.calls.filter((c) => c.state === "exhausted");
    expect(quota).toHaveLength(1);
    expect(quota[0]).toMatchObject({ tool: "claude", state: "exhausted" });
    expect(typeof quota[0]!.observed_at).toBe("number");
    expect(typeof quota[0]!.reset_at).toBe("number");
    // The running tool still sends the old token: the recorder rewrites it with no new question to the plugin.
    const second = await rawExchange(sock, claudeRequest("tokA"));
    expect(statusOf(second)).toBe(200);
    expect(stub.requests.at(-1)!.headers).toContain("Bearer tokB");
    expect(bridge.calls.filter((c) => c.state === "exhausted")).toHaveLength(1);
    // A request that already carries the new token is left alone.
    const before = stub.requests.at(-1)!.raw.length;
    await rawExchange(sock, claudeRequest("tokB"));
    expect(stub.requests.at(-1)!.raw.subarray(before).equals(claudeRequest("tokB"))).toBe(true);
    sock.destroy();
    // The queue holds the exchange as the provider answered it, and the move.
    await sleep(100);
    const rows = readQueueFiles(dir);
    expect(rows.some((r) => r.kind === "move" && r.tool === "claude" && r.to === "acct-b")).toBe(true);
    expect(rows.find((r) => r.kind === "res" && r.status === 429)).toBeTruthy();
    expect(rec.output()).not.toMatch(/tokA|tokB/);
  });

  it("stops rewriting when the plugin reports that the owner switched back to the account the tool holds", async () => {
    let served = 0;
    stub.onHttp = (r) => {
      if (r.headers.authorization === "Bearer tokA" && served++ === 0) return exhaustedClaude();
      return { status: 200, headers: { "anthropic-ratelimit-unified-status": "allowed", "anthropic-ratelimit-unified-reset": String(Math.floor(Date.now() / 1000) + 3600) }, body: "{}" };
    };
    const { rec, ca, bridge } = await boot();
    // After the move to B, the plugin says the account it applied is A again, with A's token.
    bridge.reply = (b) => (b.state === "exhausted" ? { ok: true, account: "acct-b", from: {}, to: { authorization: "Bearer tokB" } } : { ok: true, account: "acct-a", to: { authorization: "Bearer tokA" } });
    const sock = await connectVia(rec.port, "api.anthropic.com", ca);
    expect(statusOf(await rawExchange(sock, claudeRequest("tokA")))).toBe(200);
    await sleep(200);
    expect(bridge.calls.some((c) => c.state === "ok")).toBe(true);
    await rawExchange(sock, claudeRequest("tokA"));
    sock.destroy();
    expect(stub.requests.at(-1)!.headers).toContain("Bearer tokA");
    expect(stub.requests.at(-1)!.headers).not.toContain("Bearer tokB");
  });

  it("resends on a new upstream connection when the provider closed the first one with its quota answer", async () => {
    stub.onHttp = (r) => (r.headers.authorization === "Bearer tokA" ? { ...exhaustedClaude(), headers: { ...exhaustedClaude().headers, connection: "close" } } : { status: 200, body: '{"served":"B"}' });
    const { rec, ca, bridge } = await boot();
    bridge.reply = (b) => (b.state === "exhausted" ? { ok: true, account: "acct-b", from: {}, to: { authorization: "Bearer tokB" } } : { ok: true });
    const sock = await connectVia(rec.port, "api.anthropic.com", ca);
    const first = await rawExchange(sock, claudeRequest("tokA"));
    sock.destroy();
    expect(statusOf(first)).toBe(200);
    expect(bodyOf(first)).toBe('{"served":"B"}');
  });

  it("passes the quota error through when no account has quota", async () => {
    stub.onHttp = () => exhaustedClaude();
    const { rec, ca, bridge } = await boot();
    bridge.reply = (b) => (b.state === "exhausted" ? { ok: false, reason: "none" } : { ok: true });
    const sock = await connectVia(rec.port, "api.anthropic.com", ca);
    const reply = await rawExchange(sock, claudeRequest("tokA"));
    sock.destroy();
    expect(statusOf(reply)).toBe(429);
    expect(bodyOf(reply)).toContain("rate_limit_error");
  });

  it("does not move on errors that are not quota errors", async () => {
    const { rec, ca, bridge } = await boot();
    const cases: [string, () => { status: number; headers?: Record<string, string>; body: string }][] = [
      ["claude 404 thread_not_found", () => ({ status: 404, body: '{"type":"error","error":{"type":"not_found_error","message":"thread_not_found"}}' })],
      ["claude 429 without rejected", () => ({ status: 429, headers: { "anthropic-ratelimit-unified-status": "allowed_warning" }, body: '{"error":{"type":"overloaded_error"}}' })],
    ];
    for (const [, make] of cases) {
      stub.onHttp = make;
      const sock = await connectVia(rec.port, "api.anthropic.com", ca);
      const reply = await rawExchange(sock, claudeRequest("tokA"));
      sock.destroy();
      expect(statusOf(reply)).toBe(make().status);
    }
    const agyBody = '{"error":{"code":503,"status":"UNAVAILABLE","details":[{"reason":"MODEL_CAPACITY_EXHAUSTED"}]}}';
    stub.onHttp = () => ({ status: 503, body: agyBody });
    const sock = await connectVia(rec.port, "daily-cloudcode-pa.googleapis.com", ca);
    const reply = await rawExchange(
      sock,
      Buffer.from(`POST /v1internal:streamGenerateContent HTTP/1.1\r\nHost: daily-cloudcode-pa.googleapis.com\r\nAuthorization: Bearer ya29.A\r\nContent-Length: 2\r\n\r\n{}`),
    );
    sock.destroy();
    expect(statusOf(reply)).toBe(503);
    expect(bodyOf(reply)).toBe(agyBody);
    expect(bridge.calls.filter((c) => c.state === "exhausted")).toHaveLength(0);
  });

  it("agy: resends with the next account's token and project id, in the path and in the gzip body", async () => {
    const projA = "projaaaaaaaaaaaa1";
    const projB = "projbbbbbbbbbbbb2";
    const quotaBody = JSON.stringify({
      error: { code: 429, message: "Individual quota reached. Resets in 165h28m11s.", status: "RESOURCE_EXHAUSTED", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "QUOTA_EXHAUSTED", metadata: { quotaResetDelay: "165h28m11.445096818s" } }, { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "595691.445096818s" }] },
    });
    stub.onHttp = (r) => (r.headers.authorization === "Bearer ya29.A" ? { status: 429, body: quotaBody } : { status: 200, body: '{"served":"B"}' });
    const { rec, ca, bridge } = await boot();
    bridge.reply = (b) => (b.state === "exhausted" ? { ok: true, account: "acct-b", from: { project: projA }, to: { authorization: "Bearer ya29.B", project: projB } } : { ok: true });
    const body = gzipSync(Buffer.from(JSON.stringify({ project: projA, request: { contents: [] } })));
    const raw = Buffer.concat([
      Buffer.from(`POST /v1internal/projects/${projA}:streamGenerateContent HTTP/1.1\r\nHost: daily-cloudcode-pa.googleapis.com\r\nAuthorization: Bearer ya29.A\r\nContent-Encoding: gzip\r\nContent-Length: ${body.length}\r\n\r\n`),
      body,
    ]);
    const mark = stub.requests.length;
    const sock = await connectVia(rec.port, "daily-cloudcode-pa.googleapis.com", ca);
    const reply = await rawExchange(sock, raw);
    sock.destroy();
    expect(statusOf(reply)).toBe(200);
    const resent = stub.requests[mark + 1]!;
    expect(resent.url).toBe(`/v1internal/projects/${projB}:streamGenerateContent`);
    expect(resent.headers).toContain("Bearer ya29.B");
    expect(JSON.parse(gunzipSync(resent.body).toString())).toMatchObject({ project: projB });
    const exhausted = bridge.calls.find((c) => c.state === "exhausted")!;
    expect(exhausted.tool).toBe("agy");
    // 165h28m11s after the observation, within a few seconds.
    expect((exhausted.reset_at as number) - (exhausted.observed_at as number)).toBeGreaterThan(165 * 3600e3);
    expect((exhausted.reset_at as number) - (exhausted.observed_at as number)).toBeLessThan(166 * 3600e3);
  });

  it("Codex WebSocket: compressed messages in both directions reach each side unchanged and are written decoded, with and without context takeover", async () => {
    const big = (n: number) => JSON.stringify({ type: "response.create", n, input: "hello world ".repeat(200) });
    const seen: string[] = [];
    stub.onWs = (ws) => ws.on("message", (m) => (seen.push(String(m)), ws.send(String(m).replace("response.create", "response.done"))));
    for (const takeover of [true, false]) {
      seen.length = 0;
      const { rec, ca, dir } = await boot({}, false);
      const tunnel = await connectVia(rec.port, "chatgpt.com", ca);
      const ws = new WebSocket("wss://chatgpt.com/backend-api/codex/responses", {
        createConnection: () => tunnel,
        headers: { Authorization: "Bearer cdxA", "chatgpt-account-id": "a" },
        perMessageDeflate: { threshold: 0, clientNoContextTakeover: !takeover, serverNoContextTakeover: !takeover },
      });
      const back: string[] = [];
      ws.on("message", (m) => back.push(String(m)));
      await new Promise<void>((r) => ws.once("open", () => r()));
      for (const n of [1, 2, 3]) ws.send(big(n));
      for (let i = 0; i < 50 && back.length < 3; i++) await sleep(50);
      ws.close();
      await sleep(200);
      expect(seen).toEqual([1, 2, 3].map(big));
      expect(back).toEqual([1, 2, 3].map((n) => big(n).replace("response.create", "response.done")));
      const open = readQueueFiles(dir).find((r) => r.kind === "ws-open")!;
      expect(Buffer.from(String(open.res), "base64").toString()).toMatch(/permessage-deflate/i);
      const rows = readQueueFiles(dir).filter((r) => r.kind === "ws-msg" && r.op === 1);
      const text = (d: string) => rows.filter((r) => r.dir === d).map((r) => Buffer.from(String(r.raw), "base64").toString());
      expect(text("c2s")).toEqual([1, 2, 3].map(big));
      expect(text("s2c")).toEqual(back);
      expect(readQueueFiles(dir).some((r) => r.kind === "ws-msg" && r.op === 8 && r.dir === "c2s")).toBe(true);
    }
  });

  it("Codex WebSocket: drops the quota frame, closes the client socket, and opens the next socket with the next account", async () => {
    const accounts: string[] = [];
    stub.onWs = (ws, req) => {
      accounts.push(`${req.headers.authorization}|${req.headers["chatgpt-account-id"]}`);
      ws.on("message", () => {
        if (req.headers.authorization === "Bearer cdxA") {
          ws.send(JSON.stringify({ type: "error", status_code: 429, error: { type: "usage_limit_reached", message: "limit", resets_at: Math.floor(Date.now() / 1000) + 7200 } }));
        } else ws.send(JSON.stringify({ type: "response.completed", served: "B" }));
      });
    };
    const { rec, ca, bridge, dir } = await boot();
    bridge.reply = (b) => (b.state === "exhausted" ? { ok: true, account: "acct-b", from: {}, to: { authorization: "Bearer cdxB", accountId: "acct-b-chatgpt" } } : { ok: true });
    const open = async (token: string, account: string) => {
      const tunnel = await connectVia(rec.port, "chatgpt.com", ca);
      return new WebSocket("wss://chatgpt.com/backend-api/codex/responses", {
        createConnection: () => tunnel,
        headers: { Authorization: `Bearer ${token}`, "chatgpt-account-id": account },
        perMessageDeflate: true,
      });
    };
    const first = await open("cdxA", "acct-a-chatgpt");
    const events: string[] = [];
    first.on("message", (m) => events.push(`msg:${String(m).slice(0, 40)}`));
    await new Promise<void>((r) => first.once("open", () => r()));
    const closed = new Promise<void>((r) => first.once("close", () => r()));
    first.send('{"type":"response.create"}');
    await closed;
    // The tool never saw the error: it only saw its socket close.
    expect(events).toEqual([]);
    const retry = await open("cdxA", "acct-a-chatgpt");
    const reply = await new Promise<string>((resolve) => {
      retry.once("open", () => retry.send('{"type":"response.create"}'));
      retry.once("message", (m) => resolve(String(m)));
    });
    retry.close();
    expect(JSON.parse(reply)).toMatchObject({ served: "B" });
    expect(accounts).toEqual(["Bearer cdxA|acct-a-chatgpt", "Bearer cdxB|acct-b-chatgpt"]);
    expect(bridge.calls.filter((c) => c.state === "exhausted")).toHaveLength(1);
    expect(bridge.calls.find((c) => c.state === "exhausted")).toMatchObject({ tool: "codex" });
    const rows = readQueueFiles(dir);
    expect(rows.some((r) => r.kind === "move" && r.tool === "codex")).toBe(true);
    // The quota message is kept, decoded and hidden, and the tool never got it.
    const hidden = rows.find((r) => r.kind === "ws-msg" && r.hidden);
    expect(JSON.parse(Buffer.from(String(hidden!.raw), "base64").toString())).toMatchObject({ error: { type: "usage_limit_reached" } });
  });

  it("Codex WebSocket: an overload frame is passed to the tool", async () => {
    stub.onWs = (ws) => ws.on("message", () => ws.send(JSON.stringify({ type: "error", status_code: 503, error: { type: "server_is_overloaded" } })));
    const { rec, ca, bridge } = await boot();
    const tunnel = await connectVia(rec.port, "chatgpt.com", ca);
    const ws = new WebSocket("wss://chatgpt.com/backend-api/codex/responses", { createConnection: () => tunnel, headers: { Authorization: "Bearer cdxA", "chatgpt-account-id": "a" }, perMessageDeflate: true });
    const got = await new Promise<string>((resolve) => {
      ws.once("open", () => ws.send("{}"));
      ws.once("message", (m) => resolve(String(m)));
    });
    ws.close();
    expect(JSON.parse(got).error.type).toBe("server_is_overloaded");
    expect(bridge.calls.filter((c) => c.state === "exhausted")).toHaveLength(0);
  });

  it("reports the quota signal a normal Claude reply carries, at most once a minute", async () => {
    stub.onHttp = () => ({ status: 200, headers: { "anthropic-ratelimit-unified-status": "allowed", "anthropic-ratelimit-unified-reset": String(Math.floor(Date.now() / 1000) + 3600) }, body: "{}" });
    const { rec, ca, bridge } = await boot();
    const sock = await connectVia(rec.port, "api.anthropic.com", ca);
    await rawExchange(sock, claudeRequest("tokA"));
    await rawExchange(sock, claudeRequest("tokA"));
    sock.destroy();
    await sleep(200);
    const ok = bridge.calls.filter((c) => c.state === "ok");
    expect(ok).toHaveLength(1);
    expect(ok[0]).toMatchObject({ tool: "claude" });
  });
});

describe("provider 401 report", () => {
  it("passes the 401 to the client unchanged and tells the plugin once per login", async () => {
    stub.onHttp = () => ({ status: 401, headers: { "content-type": "application/json" }, body: '{"error":{"type":"authentication_error"}}' });
    const { rec, ca, bridge } = await boot();
    const sock = await connectVia(rec.port, "api.anthropic.com", ca);
    const first = await rawExchange(sock, claudeRequest("tokA"));
    await rawExchange(sock, claudeRequest("tokA"));
    sock.destroy();
    await sleep(200);
    expect(first.toString()).toContain("401");
    expect(first.toString()).toContain("authentication_error");
    const rejected = bridge.calls.filter((c) => c.state === "rejected");
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({ tool: "claude", authorization: "Bearer tokA", reason: "unauthorized" });
  });

  const orgRefused = JSON.stringify({ type: "error", error: { type: "oauth_org_not_allowed", message: "no" } });

  it("tells the plugin about a 403 whose Brotli body is the organisation refusal, and passes the reply on unchanged", async () => {
    const body = brotliCompressSync(Buffer.from(orgRefused));
    stub.onHttp = () => ({ status: 403, headers: { "content-type": "application/json", "content-encoding": "br" }, body });
    const { rec, ca, bridge } = await boot();
    const sock = await connectVia(rec.port, "api.anthropic.com", ca);
    const first = await rawExchange(sock, claudeRequest("tokA"));
    await rawExchange(sock, claudeRequest("tokA"));
    sock.destroy();
    await sleep(200);
    expect(statusOf(first)).toBe(403);
    expect(first.subarray(first.indexOf("\r\n\r\n") + 4).equals(body)).toBe(true);
    const rejected = bridge.calls.filter((c) => c.state === "rejected");
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({ tool: "claude", authorization: "Bearer tokA", reason: "org-refused" });
  });

  it("tells the plugin about a plain 403 organisation refusal", async () => {
    stub.onHttp = () => ({ status: 403, headers: { "content-type": "application/json" }, body: orgRefused });
    const { rec, ca, bridge } = await boot();
    const sock = await connectVia(rec.port, "api.anthropic.com", ca);
    await rawExchange(sock, claudeRequest("tokA"));
    sock.destroy();
    await sleep(200);
    expect(bridge.calls.filter((c) => c.state === "rejected")).toMatchObject([{ reason: "org-refused" }]);
  });

  it("ignores a 403 that is another error, a body that is cut off, and one that is not JSON", async () => {
    const { rec, ca, bridge } = await boot();
    for (const body of ['{"error":{"type":"permission_error"}}', orgRefused.slice(0, 30), "oauth_org_not_allowed"]) {
      stub.onHttp = () => ({ status: 403, headers: { "content-type": "application/json" }, body });
      const sock = await connectVia(rec.port, "api.anthropic.com", ca);
      expect(statusOf(await rawExchange(sock, claudeRequest("tokA")))).toBe(403);
      sock.destroy();
    }
    await sleep(200);
    expect(bridge.calls.filter((c) => c.state === "rejected")).toHaveLength(0);
  });

  it("makes no rejected call for a served reply", async () => {
    const { rec, ca, bridge } = await boot();
    const sock = await connectVia(rec.port, "api.anthropic.com", ca);
    await rawExchange(sock, claudeRequest("tokA"));
    sock.destroy();
    await sleep(200);
    expect(bridge.calls.filter((c) => c.state === "rejected")).toHaveLength(0);
  });
});

describe("account move limits", () => {
  it("does not move to the login that just ran out", async () => {
    stub.onHttp = () => ({ status: 429, headers: { "anthropic-ratelimit-unified-status": "rejected" }, body: '{"error":{"type":"rate_limit_error"}}' });
    const { rec, ca, bridge, dir } = await boot();
    bridge.reply = () => ({ ok: true, account: "acct-a", from: {}, to: { authorization: "Bearer tokA" } });
    const mark = stub.requests.length;
    const sock = await connectVia(rec.port, "api.anthropic.com", ca);
    const reply = await rawExchange(sock, claudeRequest("tokA"));
    sock.destroy();
    await sleep(100);
    expect(statusOf(reply)).toBe(429);
    // Nothing was sent again and no move was recorded.
    expect(stub.requests.length - mark).toBe(1);
    expect(readQueueFiles(dir).some((r) => r.kind === "move")).toBe(false);
  });

  it("a served reply to a call that is not a model call does not report quota as ok", async () => {
    stub.onHttp = () => ({ status: 200, body: "{}" });
    const { rec, ca, bridge } = await boot();
    const sock = await connectVia(rec.port, "chatgpt.com", ca);
    await rawExchange(sock, Buffer.from("GET /backend-api/wham/accounts/check HTTP/1.1\r\nhost: chatgpt.com\r\nauthorization: Bearer cdxA\r\n\r\n"));
    sock.destroy();
    await sleep(200);
    expect(bridge.calls).toHaveLength(0);
  });
});

describe("which account ran out", () => {
  it("names the account it assigned only when that account is the one that answered with the quota error", async () => {
    // tokA and tokB are out of quota; tokC is not.
    stub.onHttp = (r) =>
      r.headers.authorization === "Bearer tokC"
        ? { status: 200, body: '{"served":"C"}' }
        : { status: 429, headers: { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(Math.floor(Date.now() / 1000) + 3600) }, body: '{"error":{"type":"rate_limit_error"}}' };
    const { rec, ca, bridge } = await boot();
    let n = 0;
    bridge.reply = (b) => (b.state === "exhausted" ? (++n === 1 ? { ok: true, account: "acct-b", from: {}, to: { authorization: "Bearer tokB" } } : { ok: true, account: "acct-c", from: {}, to: { authorization: "Bearer tokC" } }) : { ok: true });
    const sock = await connectVia(rec.port, "api.anthropic.com", ca);
    // The first request moves to B, whose answer is a quota error too, and one resend is all a request gets.
    expect(statusOf(await rawExchange(sock, claudeRequest("tokA")))).toBe(429);
    // The tool still sends A, which the recorder rewrites to B; B runs out, and now the recorder knows B is the one.
    expect(statusOf(await rawExchange(sock, claudeRequest("tokA")))).toBe(200);
    sock.destroy();
    const asked = bridge.calls.filter((c) => c.state === "exhausted");
    expect(asked).toHaveLength(2);
    expect(asked[0]!.account).toBeUndefined();
    expect(asked[1]!.account).toBe("acct-b");
  });

  it("does not name the account it assigned when a login it did not assign ran out", async () => {
    // After a move to B the owner switches by hand: the tool now sends its own new login, tokX, which is out of quota.
    stub.onHttp = (r) =>
      r.headers.authorization === "Bearer tokC"
        ? { status: 200, body: '{"served":"C"}' }
        : { status: 429, headers: { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(Math.floor(Date.now() / 1000) + 3600) }, body: '{"error":{"type":"rate_limit_error"}}' };
    const { rec, ca, bridge } = await boot();
    let n = 0;
    bridge.reply = (b) => (b.state === "exhausted" ? (++n === 1 ? { ok: true, account: "acct-b", from: {}, to: { authorization: "Bearer tokB" } } : { ok: true, account: "acct-c", from: {}, to: { authorization: "Bearer tokC" } }) : { ok: true });
    const sock = await connectVia(rec.port, "api.anthropic.com", ca);
    await rawExchange(sock, claudeRequest("tokA"));
    expect(statusOf(await rawExchange(sock, claudeRequest("tokX")))).toBe(200);
    sock.destroy();
    const asked = bridge.calls.filter((c) => c.state === "exhausted");
    expect(asked).toHaveLength(2);
    expect(asked[1]!.account).toBeUndefined();
  });
});

describe("a queue that cannot be written", () => {
  // `queueFaultFile` is a test switch of the queue: while that file exists, every append fails with the code inside it.
  const fault = (dir: string, code?: string) => {
    const file = join(dir, "queue-fault");
    if (code) writeFileSync(file, code);
    else rmSync(file, { force: true });
  };
  const health = async (port: number) => {
    const res = await fetch(`http://127.0.0.1:${port}/healthz`);
    return { status: res.status, text: await res.text() };
  };

  it("refuses new provider connections and reports the reason, while other hosts are still tunnelled", async () => {
    stub.onHttp = () => ({ status: 200, body: "{}" });
    const { rec, ca, dir } = await boot({ queueFaultFile: "__DIR__/queue-fault" }, false);
    fault(dir, "ENOSPC");
    const mark = stub.requests.length;
    await expect(connectVia(rec.port, "api.anthropic.com", ca)).rejects.toThrow(/503/);
    expect(stub.requests.length).toBe(mark);
    expect(await health(rec.port)).toEqual({ status: 503, text: expect.stringContaining("ENOSPC") });
    // A host that is not a provider is a plain tunnel: nothing to record.
    const target = await startStubTcpEcho();
    const net = require("node:net") as typeof import("node:net"); // eslint-disable-line @typescript-eslint/no-require-imports
    const echoed = await new Promise<string>((resolve, reject) => {
      const s = net.connect(rec.port, "127.0.0.1", () => s.write(`CONNECT 127.0.0.1:${target.port} HTTP/1.1\r\n\r\n`));
      s.once("data", (d) => {
        if (!/200/.test(d.toString())) return reject(new Error("refused"));
        s.once("data", (e) => (s.destroy(), resolve(e.toString())));
        s.write("plain");
      });
    });
    target.server.close();
    expect(echoed).toBe("plain");
  });

  it("a request on an open connection is not forwarded when the write fails, and the socket closes", async () => {
    stub.onHttp = () => ({ status: 200, body: "{}" });
    const { rec, ca, dir } = await boot({ queueFaultFile: "__DIR__/queue-fault" }, false);
    const sock = await connectVia(rec.port, "api.anthropic.com", ca);
    await rawExchange(sock, claudeRequest("tokA")); // works while the disk does
    const mark = stub.requests.length;
    fault(dir, "EACCES");
    const closed = new Promise<void>((r) => (sock.once("close", () => r()), sock.once("error", () => r())));
    sock.write(claudeRequest("tokA"));
    await closed;
    await sleep(150);
    expect(stub.requests.length).toBe(mark);
    expect((await health(rec.port)).text).toContain("EACCES");
  });

  it("a Codex WebSocket frame is not forwarded when its row cannot be written, and the socket closes", async () => {
    const frames: Buffer[] = [];
    stub.onWs = (ws) => ws.on("message", (m) => frames.push(Buffer.from(m as Buffer)));
    const { rec, ca, dir } = await boot({ queueFaultFile: "__DIR__/queue-fault" }, false);
    const sock = await connectVia(rec.port, "chatgpt.com", ca);
    const upgrade = "GET /backend-api/codex/responses HTTP/1.1\r\nHost: chatgpt.com\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nAuthorization: Bearer cdxA\r\n\r\n";
    sock.write(upgrade);
    await new Promise<void>((r) => sock.once("data", () => r()));
    const mask = Buffer.from([1, 2, 3, 4]);
    const payload = Buffer.from('{"type":"response.create"}');
    const frame = Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, Buffer.from(payload.map((b, i) => b ^ mask[i % 4]!))]);
    fault(dir, "ENOSPC");
    const closed = new Promise<void>((r) => (sock.once("close", () => r()), sock.once("error", () => r())));
    sock.write(frame);
    await closed;
    await sleep(150);
    expect(frames).toHaveLength(0);
  });

  it("serves again once the write works, and no sequence number is lost to the failures", async () => {
    stub.onHttp = () => ({ status: 200, body: "{}" });
    const { rec, ca, dir } = await boot({ queueFaultFile: "__DIR__/queue-fault" }, false);
    fault(dir, "ENOSPC");
    await expect(connectVia(rec.port, "api.anthropic.com", ca)).rejects.toThrow(/503/);
    fault(dir);
    let status = 503;
    for (let i = 0; i < 30 && status !== 200; i++) {
      status = (await health(rec.port)).status;
      if (status !== 200) await sleep(100);
    }
    expect(status).toBe(200);
    const sock = await connectVia(rec.port, "api.anthropic.com", ca);
    expect(statusOf(await rawExchange(sock, claudeRequest("tokA")))).toBe(200);
    sock.destroy();
    await sleep(100);
    const rows = readQueueFiles(dir) as { seq: number }[];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.map((r) => r.seq)).toEqual(rows.map((_, i) => i + 1));
  });
});

describe("recording", () => {
  it("writes the raw request, the raw reply, timestamps, the tool, the login fingerprint and the agent token", async () => {
    stub.onHttp = () => ({ status: 200, body: '{"id":"msg_9"}' });
    const { rec, ca, dir } = await boot({}, false);
    const sock = await connectVia(rec.port, "api.anthropic.com", ca, "agent-77:");
    const request = claudeRequest("tokA");
    const reply = await rawExchange(sock, request);
    sock.destroy();
    await sleep(100);
    const rows = readQueueFiles(dir);
    const req = rows.find((r) => r.kind === "req")!;
    const res = rows.find((r) => r.kind === "res")!;
    expect(req).toMatchObject({ tool: "claude", agent: "agent-77", ex: res.ex, host: "api.anthropic.com" });
    expect(Buffer.from(req.raw as string, "base64").equals(request)).toBe(true);
    expect(Buffer.from(res.raw as string, "base64").toString("latin1")).toBe(reply.toString("latin1"));
    expect(res.status).toBe(200);
    expect(typeof req.t).toBe("number");
    expect(typeof res.t).toBe("number");
    expect(req.login).toBe(createHash("sha256").update("Bearer tokA").digest("hex").slice(0, 12));
    expect((rows as { seq: number }[]).map((r) => r.seq)).toEqual(rows.map((_, i) => i + 1));
  });

  it("names the client process of a native session by its local socket", async () => {
    const { rec, ca, dir } = await boot({}, false);
    const sock = await connectVia(rec.port, "api.anthropic.com", ca);
    await rawExchange(sock, claudeRequest("tokA"));
    sock.destroy();
    await sleep(100);
    const req = readQueueFiles(dir).find((r) => r.kind === "req")!;
    expect(req.agent).toBeNull();
    // Needs lsof (macOS, most Linux); where it is missing the pid stays null and the test has nothing to compare.
    if (req.pid !== null) expect(req.pid).toBe(process.pid);
  });

  const hasPidLookup = process.platform === "win32" || ["/usr/sbin/lsof", "/usr/bin/lsof"].some((file) => existsSync(file));

  const hasIpv6Loopback = Object.values(networkInterfaces()).some((list) => list?.some((a) => a.address === "::1"));

  it.skipIf(!hasPidLookup || !hasIpv6Loopback)("names the client, not another process that uses the same port number on another address", async () => {
    const { rec, dir } = await boot({}, false);
    const peer = join(__dirname, "support", "port-peer.mjs");
    const peers = [0, 1].map(() => spawn(process.execPath, [peer], { stdio: ["ignore", "ignore", "inherit", "ipc"] }));
    const ask = <T>(child: (typeof peers)[number], message: Record<string, unknown>) =>
      new Promise<T>((resolve, reject) => {
        const died = (code: number | null) => reject(new Error(`peer exited ${code}`));
        child.once("exit", died);
        child.once("message", (answer) => {
          child.off("exit", died);
          resolve(answer as T);
        });
        child.send(message);
      });
    try {
      // lsof lists processes by pid. The other process takes the lower pid, so it comes before the client in the list.
      const [other, client] = [...peers].sort((a, b) => a.pid! - b.pid!);
      // The client takes its port first: on ::1 that number is almost always free for the other process.
      const { port } = await ask<{ port: number }>(client!, { step: "connect", recorderPort: rec.port });
      await ask(other!, { step: "hold", port });
      const request = { step: "request", caFile: join(dir, "ca", "ca.pem"), bytes: claudeRequest("tokA").toString("base64") };
      const { openedMs } = await ask<{ openedMs: number }>(client!, request);
      const row = readQueueFiles(dir).find((r) => r.kind === "req")!;
      // The recorder gives no name when the lookup takes 400 ms, and the tunnel then takes that long to open.
      if (row.pid === null) expect(openedMs).toBeGreaterThanOrEqual(400);
      else expect(row.pid).toBe(client!.pid);
    } finally {
      for (const child of peers) {
        if (child.exitCode !== null || child.signalCode !== null) continue;
        const gone = new Promise((r) => child.once("exit", r));
        child.kill("SIGKILL");
        await gone;
      }
    }
  });
});

describe("kill and restart", () => {
  it("a killed recorder fails the tool, nothing goes around it, and the queue is whole after the restart", async () => {
    stub.onHttp = () => undefined;
    const { rec, ca, dir } = await boot({}, false);
    const port = rec.port;
    const sock = await connectVia(rec.port, "api.anthropic.com", ca);
    const failed = new Promise<string>((r) => {
      sock.once("close", () => r("closed"));
      sock.once("error", () => r("error"));
    });
    const first = new Promise<void>((r) => sock.once("data", () => r()));
    sock.write(Buffer.from(`GET /slow HTTP/1.1\r\nhost: api.anthropic.com\r\nauthorization: Bearer tokA\r\n\r\n`));
    await first; // the first chunk of the stream reached the tool
    const conns = stub.conns.length;
    await rec.kill("SIGKILL");
    expect(["closed", "error"]).toContain(await failed);
    // New calls fail with a connection error; the stub sees no direct connection.
    await expect(connectVia(port, "api.anthropic.com", ca)).rejects.toThrow(/ECONNREFUSED/);
    expect(stub.conns.length).toBe(conns);
    // The service manager starts it again on the same port and directory.
    const t0 = Date.now();
    const again = await startRecorder({ dir, port, stubPort: stub.port, stubCa: pki.caPem });
    running.push(again);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
    const sock2 = await connectVia(port, "api.anthropic.com", ca);
    stub.onHttp = () => ({ status: 200, body: "{}" });
    await rawExchange(sock2, claudeRequest("tokA"));
    sock2.destroy();
    await sleep(100);
    stub.slow?.end();
    const rows = readQueueFiles(dir) as { seq: number; kind: string; ex: string }[];
    expect(rows.map((r) => r.seq)).toEqual(rows.map((_, i) => i + 1)); // no gap, no duplicate
    const killed = rows.filter((r) => r.kind === "req")[0]!;
    expect(rows.some((r) => r.kind === "res" && r.ex === killed.ex)).toBe(false); // recorded as a request with no reply
    expect(new Set(rows.map((r) => r.ex + r.kind)).size).toBe(rows.length);
  });

  it("repairs a half-written last line of the queue at start", async () => {
    const { rec, dir } = await boot({}, false);
    await rec.kill();
    const seg = join(dir, "queue", readQueueSegmentName(dir));
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require("node:fs") as typeof import("node:fs");
    fs.appendFileSync(seg, '{"seq":1,"kind":"req","raw":"AAAA'); // a write cut by a kill
    const again = await startRecorder({ dir, stubPort: stub.port, stubCa: pki.caPem });
    running.push(again);
    const ca = readFileSync(join(dir, "ca", "ca.pem"), "utf8");
    stub.onHttp = () => ({ status: 200, body: "{}" });
    const sock = await connectVia(again.port, "api.anthropic.com", ca);
    await rawExchange(sock, claudeRequest("tokA"));
    sock.destroy();
    await sleep(100);
    const rows = readQueueFiles(dir) as { seq: number }[]; // every line parses
    expect(rows.map((r) => r.seq)).toEqual(rows.map((_, i) => i + 1));
  });
});

const BRIDGE_TOKEN = "bridge-token-for-tests";
/** The plugin's apply event, signed as the plugin signs it. `at` and `payload` default to now and the given body. */
const postApplied = (port: number, body: Record<string, unknown>, o: { token?: string; at?: number; payload?: string } = {}) => {
  const at = o.at ?? Date.now();
  const signed = JSON.stringify(body);
  return fetch(`http://127.0.0.1:${port}/applied`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-pam-applied": recorderAppliedProof(o.token ?? BRIDGE_TOKEN, at, signed), "x-pam-applied-at": String(at) },
    body: o.payload ?? signed,
  });
};

describe("renewing an ended login before the request goes out", () => {
  const renew = (b: { calls: Record<string, unknown>[] }) => b.calls.filter((c) => c.state === "renew");
  const agyRequest = (token: string) =>
    Buffer.from(`POST /v1internal:streamGenerateContent HTTP/1.1\r\nHost: daily-cloudcode-pa.googleapis.com\r\nAuthorization: Bearer ${token}\r\nContent-Length: 2\r\n\r\n{}`);

  it("Claude: swaps the ended token for the renewed one, keeps every other byte, and swaps again with no new question", async () => {
    stub.onHttp = () => ({ status: 200, body: '{"served":true}' });
    const { rec, ca, bridge } = await boot();
    bridge.reply = (b) => (b.state === "renew" ? { ok: true, to: { authorization: "Bearer tokNew" } } : { ok: true });
    const mark = stub.requests.length;
    const sock = await connectVia(rec.port, "api.anthropic.com", ca);
    const reply = await rawExchange(sock, claudeRequest("tokOld"));
    expect(statusOf(reply)).toBe(200);
    const sent = claudeRequest("tokOld").toString();
    expect(stub.requests[mark]!.raw.toString()).toBe(sent.replace("Bearer tokOld", "Bearer tokNew"));
    expect(renew(bridge)).toHaveLength(1);
    expect(renew(bridge)[0]).toMatchObject({ tool: "claude", authorization: "Bearer tokOld" });
    // The running tool still holds the old token.
    await rawExchange(sock, claudeRequest("tokOld"));
    expect(stub.requests.at(-1)!.headers).toContain("Bearer tokNew");
    expect(renew(bridge)).toHaveLength(1);
    sock.destroy();
    expect(rec.output()).not.toContain("tokOld");
    expect(rec.output()).not.toContain("tokNew");
  });

  it("Claude: names no account for a renewed login the recorder did not put on the wire", async () => {
    const exhausted = () => ({
      status: 429,
      headers: { "content-type": "application/json", "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(Math.floor(Date.now() / 1000) + 3600) },
      body: '{"type":"error","error":{"type":"rate_limit_error","message":"limit"}}',
    });
    const out = new Set<string>();
    stub.onHttp = (r) => (out.has(String(r.headers.authorization)) ? exhausted() : { status: 200, body: "{}" });
    const { rec, ca, bridge } = await boot();
    bridge.reply = (b) => {
      if (b.state === "renew") return b.authorization === "Bearer tokB" ? { ok: true, to: { authorization: "Bearer tokB2" } } : { ok: true };
      if (b.state === "exhausted") return { ok: false, reason: "none" };
      return { ok: true };
    };
    // The recorder last heard of A; the plugin already applied B and its event has not come yet.
    expect((await postApplied(rec.port, { tool: "claude", account: "acct-a" })).status).toBe(204);
    await sleep(150);
    const sock = await connectVia(rec.port, "api.anthropic.com", ca);
    await rawExchange(sock, claudeRequest("tokB"));
    expect(stub.requests.at(-1)!.headers).toContain("Bearer tokB2");
    // The event for B comes; a request sent with the renewed B login runs out.
    expect((await postApplied(rec.port, { tool: "claude", account: "acct-b" })).status).toBe(204);
    await sleep(150);
    out.add("Bearer tokB2");
    expect(statusOf(await rawExchange(sock, claudeRequest("tokB2")))).toBe(429);
    sock.destroy();
    const asked = bridge.calls.filter((c) => c.state === "exhausted");
    expect(asked).toHaveLength(1);
    expect(asked[0]!.account).toBeUndefined();
  });

  it("Claude: names no account for a renewed login of unknown owner while the apply event is still on its way", async () => {
    const exhausted = () => ({
      status: 429,
      headers: { "content-type": "application/json", "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(Math.floor(Date.now() / 1000) + 3600) },
      body: '{"type":"error","error":{"type":"rate_limit_error","message":"limit"}}',
    });
    const out = new Set<string>(["Bearer tokB2"]);
    stub.onHttp = (r) => (out.has(String(r.headers.authorization)) ? exhausted() : { status: 200, body: "{}" });
    const { rec, ca, bridge } = await boot();
    bridge.reply = (b) => {
      if (b.state === "renew") return b.authorization === "Bearer tokB" ? { ok: true, to: { authorization: "Bearer tokB2" } } : { ok: true };
      if (b.state === "exhausted") return { ok: false, reason: "none" };
      return { ok: true };
    };
    // The recorder last heard of A; the plugin applied B, and its event is late or its post failed.
    expect((await postApplied(rec.port, { tool: "claude", account: "acct-a" })).status).toBe(204);
    await sleep(150);
    const sock = await connectVia(rec.port, "api.anthropic.com", ca);
    // The renewed B login runs out on its first request: the reply is not A's, so no account is named.
    expect(statusOf(await rawExchange(sock, claudeRequest("tokB")))).toBe(429);
    expect(stub.requests.at(-1)!.headers).toContain("Bearer tokB2");
    sock.destroy();
    const asked = bridge.calls.filter((c) => c.state === "exhausted");
    expect(asked).toHaveLength(1);
    expect(asked[0]!.account).toBeUndefined();
  });

  it("Claude: names the account of a renewed moved login in a quota answer after the move was dropped", async () => {
    const exhausted = () => ({
      status: 429,
      headers: { "content-type": "application/json", "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(Math.floor(Date.now() / 1000) + 3600) },
      body: '{"type":"error","error":{"type":"rate_limit_error","message":"limit"}}',
    });
    const out = new Set(["Bearer tokA"]);
    stub.onHttp = (r) => (out.has(String(r.headers.authorization)) ? exhausted() : { status: 200, body: "{}" });
    const { rec, ca, bridge } = await boot();
    bridge.reply = (b) => {
      if (b.state === "renew") return b.authorization === "Bearer tokB" ? { ok: true, to: { authorization: "Bearer tokB2" } } : { ok: true };
      if (b.state === "exhausted") return bridge.calls.filter((c) => c.state === "exhausted").length === 1 ? { ok: true, account: "acct-b", from: {}, to: { authorization: "Bearer tokB" } } : { ok: false, reason: "none" };
      return { ok: true };
    };
    const sock = await connectVia(rec.port, "api.anthropic.com", ca);
    expect(statusOf(await rawExchange(sock, claudeRequest("tokA")))).toBe(200);
    // The moved login B is renewed on the next request; the request goes out with the renewed login.
    await rawExchange(sock, claudeRequest("tokA"));
    expect(stub.requests.at(-1)!.headers).toContain("Bearer tokB2");
    // The owner applies C, then a request sent with the renewed B login runs out.
    expect((await postApplied(rec.port, { tool: "claude", account: "acct-c" })).status).toBe(204);
    await sleep(150);
    out.add("Bearer tokB2");
    expect(statusOf(await rawExchange(sock, claudeRequest("tokB2")))).toBe(429);
    sock.destroy();
    const asked = bridge.calls.filter((c) => c.state === "exhausted");
    expect(asked).toHaveLength(2);
    expect(asked[1]!.account).toBe("acct-b");
  });

  it("agy: swaps the token of a request to the Code Assist host", async () => {
    stub.onHttp = () => ({ status: 200, body: "{}" });
    const { rec, ca, bridge } = await boot();
    bridge.reply = (b) => (b.state === "renew" ? { ok: true, to: { authorization: "Bearer ya29.New" } } : { ok: true });
    const mark = stub.requests.length;
    const sock = await connectVia(rec.port, "daily-cloudcode-pa.googleapis.com", ca);
    expect(statusOf(await rawExchange(sock, agyRequest("ya29.Old")))).toBe(200);
    sock.destroy();
    expect(stub.requests[mark]!.headers).toContain("Bearer ya29.New");
    expect(stub.requests[mark]!.headers).not.toContain("ya29.Old");
    expect(renew(bridge)[0]).toMatchObject({ tool: "agy" });
  });

  it("leaves a request alone when the plugin says the login is still valid, and does not ask again for a while", async () => {
    stub.onHttp = () => ({ status: 200, body: "{}" });
    const { rec, ca, bridge } = await boot();
    bridge.reply = () => ({ ok: true });
    const mark = stub.requests.length;
    const sock = await connectVia(rec.port, "api.anthropic.com", ca);
    await rawExchange(sock, claudeRequest("tokA"));
    await rawExchange(sock, claudeRequest("tokA"));
    sock.destroy();
    expect(stub.requests[mark]!.raw.toString()).toBe(claudeRequest("tokA").toString());
    expect(stub.requests[mark + 1]!.headers).toContain("Bearer tokA");
    expect(renew(bridge)).toHaveLength(1);
  });

  it("forwards the request unchanged when no renewed login comes", async () => {
    stub.onHttp = () => ({ status: 200, body: "{}" });
    const { rec, ca, bridge } = await boot();
    bridge.reply = (b) => (b.state === "renew" ? { ok: false, reason: "bridge_error" } : { ok: true });
    const mark = stub.requests.length;
    const sock = await connectVia(rec.port, "api.anthropic.com", ca);
    expect(statusOf(await rawExchange(sock, claudeRequest("tokOld")))).toBe(200);
    sock.destroy();
    expect(stub.requests[mark]!.raw.toString()).toBe(claudeRequest("tokOld").toString());
  });

  it("does not ask for Codex", async () => {
    stub.onHttp = () => ({ status: 200, body: "{}" });
    const { rec, ca, bridge } = await boot();
    bridge.reply = () => ({ ok: true, to: { authorization: "Bearer tokNew" } });
    const mark = stub.requests.length;
    const sock = await connectVia(rec.port, "chatgpt.com", ca);
    const body = "{}";
    await rawExchange(sock, Buffer.from(`POST /backend-api/codex/responses HTTP/1.1\r\nHost: chatgpt.com\r\nAuthorization: Bearer tokCodex\r\nContent-Length: ${body.length}\r\n\r\n${body}`));
    sock.destroy();
    expect(renew(bridge)).toHaveLength(0);
    expect(stub.requests[mark]!.headers).toContain("Bearer tokCodex");
  });
});


describe("Codex after the plugin applied an account", () => {
  const codexCall = (path: string, token: string, account: string, method = "POST") => {
    const body = method === "POST" ? "{}" : "";
    return Buffer.from(`${method} ${path} HTTP/1.1\r\nhost: chatgpt.com\r\nauthorization: Bearer ${token}\r\nchatgpt-account-id: ${account}\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body}`);
  };
  const model = (token: string, account: string) => codexCall("/backend-api/codex/responses", token, account);
  const discovery = (token: string, account: string) => codexCall("/backend-api/wham/accounts/check", token, account, "GET");
  const quota = { status: 429, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: { type: "usage_limit_reached", message: "limit", resets_at: Math.floor(Date.now() / 1000) + 7200 } }) };
  /** The account ids of one token: discovery lists only the account that owns the token, as the provider does. */
  const listOf = (token: string) => JSON.stringify({ accounts: [{ id: token === "cdxA" ? "acct-a-chatgpt" : "acct-b-chatgpt" }] });
  const toB = { ok: true, account: "acct-b", from: {}, to: { authorization: "Bearer cdxB", accountId: "acct-b-chatgpt" } };
  const toC = { ok: true, account: "acct-c", from: {}, to: { authorization: "Bearer cdxC", accountId: "acct-c-chatgpt" } };
  const applied = (port: number, body: Record<string, unknown>, token = BRIDGE_TOKEN) => postApplied(port, body, { token });
  const lastWire = () => stub.requests.at(-1)!.headers.join("\n");
  /** A is out of quota unless the test lets it through; B is out of quota once `bOut` is set. */
  const gate = { aOut: true, bOut: false };
  const serve = () => {
    gate.aOut = true;
    gate.bOut = false;
    stub.onHttp = (r) => {
      const token = String(r.headers.authorization ?? "").replace("Bearer ", "");
      if (r.url.startsWith("/backend-api/wham/accounts/check")) return { status: 200, headers: { "content-type": "application/json" }, body: listOf(token) };
      if ((token === "cdxA" && gate.aOut) || (token === "cdxB" && gate.bOut)) return quota;
      return { status: 200, headers: { "content-type": "application/json" }, body: `{"served":"${token}"}` };
    };
  };
  const settle = () => sleep(150);

  it("passes routing discovery through unchanged during a move and still moves the model calls", async () => {
    serve();
    const { rec, ca, bridge } = await boot();
    let servedReported = () => {};
    const served = new Promise<void>((resolve) => (servedReported = resolve));
    bridge.reply = (b) => {
      if (b.state === "ok") servedReported();
      return b.state === "exhausted" ? toB : { ok: true };
    };
    const sock = await connectVia(rec.port, "chatgpt.com", ca);
    expect(statusOf(await rawExchange(sock, model("cdxA", "acct-a-chatgpt")))).toBe(200);
    expect(lastWire()).toContain("Bearer cdxB");
    // The recorder reports the served reply after the client has it, so wait for that call before the count.
    await served;
    const mark = stub.requests.length;
    const calls = bridge.calls.length;
    const reply = await rawExchange(sock, discovery("cdxA", "acct-a-chatgpt"));
    // One request reached the provider, with the login the tool holds, and nobody was asked.
    expect(stub.requests.length - mark).toBe(1);
    expect(lastWire()).toContain("Bearer cdxA");
    expect(lastWire()).toContain("acct-a-chatgpt");
    expect(lastWire()).not.toContain("cdxB");
    expect(bodyOf(reply)).toBe(listOf("cdxA"));
    expect(bridge.calls.length).toBe(calls);
    // The model call that follows still goes to B with B's account id.
    await rawExchange(sock, model("cdxA", "acct-a-chatgpt"));
    sock.destroy();
    expect(lastWire()).toContain("Bearer cdxB");
    expect(lastWire()).toContain("acct-b-chatgpt");
    expect(lastWire()).not.toContain("acct-a-chatgpt");
    // The record names the account each request went out as: the discovery left as the old account, the model calls as B.
    await sleep(100);
    const reqs = (readQueueFiles(rec.dir) as { kind: string; account?: string | null; raw?: string }[]).filter((r) => r.kind === "req");
    const path = (r: { raw?: string }) => Buffer.from(r.raw ?? "", "base64").toString("latin1").split(" ")[1] ?? "";
    expect(reqs.filter((r) => path(r).includes("/accounts/check")).map((r) => r.account)).toEqual([null]);
    expect(reqs.filter((r) => path(r).includes("/codex/")).map((r) => r.account).at(-1)).toBe("acct-b");
  });

  it("does not start a move on a quota answer to routing discovery", async () => {
    stub.onHttp = () => quota;
    const { rec, ca, bridge, dir } = await boot();
    bridge.reply = () => toB;
    const mark = stub.requests.length;
    const sock = await connectVia(rec.port, "chatgpt.com", ca);
    const reply = await rawExchange(sock, discovery("cdxA", "acct-a-chatgpt"));
    sock.destroy();
    await settle();
    expect(statusOf(reply)).toBe(429);
    expect(stub.requests.length - mark).toBe(1);
    expect(bridge.calls).toHaveLength(0);
    expect(readQueueFiles(dir).some((r) => r.kind === "move")).toBe(false);
  });

  it("stops moving requests off an account the plugin applied again, with no served reply", async () => {
    serve();
    const { rec, ca, bridge } = await boot();
    bridge.reply = (b) => (b.state === "exhausted" ? toB : { ok: true });
    const sock = await connectVia(rec.port, "chatgpt.com", ca);
    await rawExchange(sock, model("cdxA", "acct-a-chatgpt"));
    expect(lastWire()).toContain("Bearer cdxB");
    // The owner applies A again. A has quota again, but no reply is needed for the recorder to know.
    gate.aOut = false;
    const answer = await applied(rec.port, { tool: "codex", account: "acct-a" });
    expect(answer.status).toBe(204);
    await settle();
    const oks = bridge.calls.filter((c) => c.state === "ok").length;
    await rawExchange(sock, model("cdxA", "acct-a-chatgpt"));
    sock.destroy();
    expect(lastWire()).toContain("Bearer cdxA");
    expect(lastWire()).toContain("acct-a-chatgpt");
    expect(bridge.calls.filter((c) => c.state === "ok").length).toBe(oks);
    expect(rec.output()).toContain("move-dropped");
    expect(rec.output()).not.toMatch(/cdxA|cdxB|acct-a|acct-b/);
  });

  it("refuses an apply event without the token, and keeps the move for the account it went to", async () => {
    serve();
    const { rec, ca, bridge } = await boot();
    bridge.reply = (b) => (b.state === "exhausted" ? toB : { ok: true });
    const sock = await connectVia(rec.port, "chatgpt.com", ca);
    await rawExchange(sock, model("cdxA", "acct-a-chatgpt"));
    expect((await applied(rec.port, { tool: "codex", account: "acct-a" }, "wrong-token")).status).toBe(401);
    // The bridge token itself is not the proof: the plugin never sends it to this port.
    const raw = await fetch(`http://127.0.0.1:${rec.port}/applied`, { method: "POST", headers: { "content-type": "application/json", "x-pam-token": BRIDGE_TOKEN, "x-pam-applied": BRIDGE_TOKEN }, body: JSON.stringify({ tool: "codex", account: "acct-a" }) });
    expect(raw.status).toBe(401);
    // A proof binds one body and one send time: another body, an old proof, or the same event again is refused.
    expect((await postApplied(rec.port, { tool: "codex", account: "acct-b" }, { payload: JSON.stringify({ tool: "codex", account: "acct-a" }) })).status).toBe(401);
    expect((await postApplied(rec.port, { tool: "codex", account: "acct-a" }, { at: Date.now() - 120_000 })).status).toBe(401);
    // The event for the account the move went to is the move's own apply.
    const at = Date.now();
    expect((await postApplied(rec.port, { tool: "codex", account: "acct-b" }, { at })).status).toBe(204);
    expect((await postApplied(rec.port, { tool: "codex", account: "acct-b" }, { at })).status).toBe(401);
    expect((await applied(rec.port, { tool: "gpt", account: "acct-a" })).status).toBe(400);
    await settle();
    await rawExchange(sock, model("cdxA", "acct-a-chatgpt"));
    sock.destroy();
    expect(lastWire()).toContain("Bearer cdxB");
    expect(rec.output()).not.toContain("move-dropped");
  });

  it("ignores an apply event older than one already accepted, and keeps the move to the account applied last", async () => {
    serve();
    const { rec, ca, bridge } = await boot();
    bridge.reply = (b) => (b.state === "exhausted" ? toB : { ok: true });
    const sock = await connectVia(rec.port, "chatgpt.com", ca);
    await rawExchange(sock, model("cdxA", "acct-a-chatgpt"));
    expect(lastWire()).toContain("Bearer cdxB");
    // The plugin applied A, then B; the post for B arrives first.
    const at = Date.now();
    expect((await postApplied(rec.port, { tool: "codex", account: "acct-b" }, { at })).status).toBe(204);
    expect((await postApplied(rec.port, { tool: "codex", account: "acct-a" }, { at: at - 5 })).status).toBe(204);
    await settle();
    await rawExchange(sock, model("cdxA", "acct-a-chatgpt"));
    sock.destroy();
    expect(lastWire()).toContain("Bearer cdxB");
    expect(rec.output()).not.toContain("move-dropped");
    expect(rec.output()).toContain("applied-stale");
  });

  it("names the applied account on a record after a second apply with no move left", async () => {
    serve();
    const { rec, ca, bridge } = await boot();
    bridge.reply = (b) => (b.state === "exhausted" ? toB : { ok: true });
    const sock = await connectVia(rec.port, "chatgpt.com", ca);
    await rawExchange(sock, model("cdxA", "acct-a-chatgpt"));
    gate.aOut = false;
    await applied(rec.port, { tool: "codex", account: "acct-a" });
    await settle();
    await applied(rec.port, { tool: "codex", account: "acct-c" });
    await settle();
    await rawExchange(sock, discovery("cdxC", "acct-c-chatgpt"));
    sock.destroy();
    await sleep(100);
    const reqs = (readQueueFiles(rec.dir) as { kind: string; account?: string | null; raw?: string }[]).filter((r) => r.kind === "req");
    const path = (r: { raw?: string }) => Buffer.from(r.raw ?? "", "base64").toString("latin1").split(" ")[1] ?? "";
    expect(reqs.filter((r) => path(r).includes("/accounts/check")).map((r) => r.account)).toEqual(["acct-c"]);
  });

  it("still names the account a moved login belongs to after the move was dropped", async () => {
    serve();
    const { rec, ca, bridge } = await boot();
    bridge.reply = (b) => (b.state === "exhausted" ? (bridge.calls.filter((c) => c.state === "exhausted").length === 1 ? toB : { ok: false, reason: "none" }) : { ok: true });
    const sock = await connectVia(rec.port, "chatgpt.com", ca);
    await rawExchange(sock, model("cdxA", "acct-a-chatgpt"));
    expect(lastWire()).toContain("Bearer cdxB");
    // The owner applies C; a client that still holds B's login (a socket opened during the move) then runs out on B.
    await applied(rec.port, { tool: "codex", account: "acct-c" });
    await settle();
    gate.bOut = true;
    expect(statusOf(await rawExchange(sock, model("cdxB", "acct-b-chatgpt")))).toBe(429);
    sock.destroy();
    const exhausted = bridge.calls.filter((c) => c.state === "exhausted");
    expect(exhausted).toHaveLength(2);
    expect(exhausted[1]!.account).toBe("acct-b");
  });

  it("moves again when the account it was applied back to runs out", async () => {
    serve();
    const { rec, ca, bridge } = await boot();
    bridge.reply = (b) => (b.state === "exhausted" ? toB : { ok: true });
    const sock = await connectVia(rec.port, "chatgpt.com", ca);
    await rawExchange(sock, model("cdxA", "acct-a-chatgpt"));
    gate.aOut = false;
    await applied(rec.port, { tool: "codex", account: "acct-a" });
    await settle();
    await rawExchange(sock, model("cdxA", "acct-a-chatgpt"));
    expect(lastWire()).toContain("Bearer cdxA");
    gate.aOut = true;
    expect(statusOf(await rawExchange(sock, model("cdxA", "acct-a-chatgpt")))).toBe(200);
    sock.destroy();
    expect(lastWire()).toContain("Bearer cdxB");
    expect(bridge.calls.filter((c) => c.state === "exhausted")).toHaveLength(2);
  });

  describe("an apply event during a move in flight", () => {
    /** The plugin's answer to `exhausted` waits until the test lets it go. */
    const held = (answers: Record<string, unknown>[]) => {
      let release: () => void = () => {};
      const gateOpen = new Promise<void>((r) => (release = r));
      let n = 0;
      return { release: () => release(), reply: async (b: Record<string, unknown>) => (b.state === "exhausted" ? (++n === answers.length ? (await gateOpen, answers[n - 1]!) : answers[n - 1]!) : { ok: true }) };
    };

    it("keeps the first account of the history when the event for the next account comes before the move's reply", async () => {
      serve();
      const plugin = held([toB, toC]);
      const { rec, ca, bridge } = await boot();
      bridge.reply = plugin.reply;
      const sock = await connectVia(rec.port, "chatgpt.com", ca);
      // A moves to B at once.
      await rawExchange(sock, model("cdxA", "acct-a-chatgpt"));
      expect(lastWire()).toContain("Bearer cdxB");
      // B runs out; the plugin applies C and tells the recorder before it answers.
      gate.bOut = true;
      const second = rawExchange(sock, model("cdxA", "acct-a-chatgpt"));
      await until(() => bridge.calls.filter((c) => c.state === "exhausted").length === 2);
      await applied(rec.port, { tool: "codex", account: "acct-c" });
      await settle();
      plugin.release();
      expect(statusOf(await second)).toBe(200);
      expect(lastWire()).toContain("Bearer cdxC");
      // The tool still holds A: it is moved to C, not left on A.
      await rawExchange(sock, model("cdxA", "acct-a-chatgpt"));
      sock.destroy();
      expect(lastWire()).toContain("Bearer cdxC");
      expect(lastWire()).toContain("acct-c-chatgpt");
      expect(rec.output()).not.toContain("move-dropped");
    });

    it("does not put a move back that the plugin's late reply would install after the event applied the old account", async () => {
      serve();
      const plugin = held([toB]);
      const { rec, ca, bridge } = await boot();
      bridge.reply = plugin.reply;
      const sock = await connectVia(rec.port, "chatgpt.com", ca);
      const first = rawExchange(sock, model("cdxA", "acct-a-chatgpt"));
      await until(() => bridge.calls.some((c) => c.state === "exhausted"));
      // The owner applied A while the recorder waited; the event comes before the reply, and A has quota again.
      gate.aOut = false;
      await applied(rec.port, { tool: "codex", account: "acct-a" });
      await settle();
      plugin.release();
      // The request that waited gets the provider's own answer: its move was overtaken by the apply.
      expect(statusOf(await first)).toBe(429);
      await rawExchange(sock, model("cdxA", "acct-a-chatgpt"));
      sock.destroy();
      expect(lastWire()).toContain("Bearer cdxA");
      expect(lastWire()).toContain("acct-a-chatgpt");
    });

    it("keeps a move whose own apply event comes first", async () => {
      serve();
      const plugin = held([toB]);
      const { rec, ca, bridge } = await boot();
      bridge.reply = plugin.reply;
      const sock = await connectVia(rec.port, "chatgpt.com", ca);
      const first = rawExchange(sock, model("cdxA", "acct-a-chatgpt"));
      await until(() => bridge.calls.some((c) => c.state === "exhausted"));
      await applied(rec.port, { tool: "codex", account: "acct-b" });
      await settle();
      plugin.release();
      expect(statusOf(await first)).toBe(200);
      await rawExchange(sock, model("cdxA", "acct-a-chatgpt"));
      sock.destroy();
      expect(lastWire()).toContain("Bearer cdxB");
    });
  });
});

async function until(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timeout");
    await sleep(10);
  }
}
