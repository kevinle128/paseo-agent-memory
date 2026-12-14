import { spawn, type ChildProcess } from "node:child_process";
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { WebSocketServer, type WebSocket } from "ws";
// @ts-expect-error plain ESM without types: the recorder runs as its own service
import { createPki } from "../../recorder/pki.mjs";

export const RECORDER_MAIN = join(__dirname, "..", "..", "recorder", "recorder.mjs");
export const tmp = (prefix = "rec-") => mkdtempSync(join(tmpdir(), prefix));
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface Pki {
  caPem: string;
  caFile: string;
  leaf(host: string): { key: Buffer; cert: Buffer };
}
export const makePki = (dir: string): Pki => createPki(dir);

export interface StubConn {
  /** Every byte the stub received on this connection, before any parsing. */
  raw: Buffer[];
  host: string;
}
export interface Stub {
  port: number;
  conns: StubConn[];
  requests: { host: string; method: string; url: string; headers: string[]; body: Buffer; raw: Buffer }[];
  /** Replies for HTTP requests. Default: 200 with an empty JSON body. */
  onHttp: (req: { host: string; method: string; url: string; headers: IncomingMessage["headers"]; rawHeaders: string[]; body: Buffer }) => { status: number; headers?: Record<string, string>; body?: string | Buffer } | undefined;
  /** Called for a WebSocket on the stub. */
  onWs: (ws: WebSocket, req: IncomingMessage) => void;
  upgrades: { host: string; url: string; headers: IncomingMessage["headers"]; raw: Buffer }[];
  /** The open reply of the `/slow` path: one chunk is sent, the rest waits for the test. */
  slow?: ServerResponse;
  close(): Promise<void>;
}

/** A loopback provider: a TLS server that answers for several host names with certificates from its own CA. */
export async function startStub(pki: Pki): Promise<Stub> {
  const stub: Stub = {
    port: 0,
    conns: [],
    requests: [],
    upgrades: [],
    onHttp: () => undefined,
    onWs: () => undefined,
    close: async () => undefined,
  };
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: true });
  const http: HttpServer = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const host = String(req.headers.host ?? "");
      const conn = (req.socket as unknown as { __conn: StubConn }).__conn;
      stub.requests.push({ host, method: req.method ?? "", url: req.url ?? "", headers: req.rawHeaders, body, raw: Buffer.concat(conn.raw) });
      if (req.url === "/slow") {
        res.writeHead(200, { "transfer-encoding": "chunked", "content-type": "text/event-stream" });
        res.write("first-chunk\n");
        stub.slow = res;
        return;
      }
      const reply = stub.onHttp({ host, method: req.method ?? "", url: req.url ?? "", headers: req.headers, rawHeaders: req.rawHeaders, body }) ?? { status: 200, headers: { "content-type": "application/json" }, body: "{}" };
      const payload = typeof reply.body === "string" ? Buffer.from(reply.body) : (reply.body ?? Buffer.alloc(0));
      res.writeHead(reply.status, { "content-length": String(payload.length), ...(reply.headers ?? {}) });
      res.end(payload);
    });
  });
  http.on("upgrade", (req, socket, head) => {
    const conn = (socket as unknown as { __conn: StubConn }).__conn;
    stub.upgrades.push({ host: String(req.headers.host ?? ""), url: req.url ?? "", headers: req.headers, raw: Buffer.concat(conn.raw) });
    wss.handleUpgrade(req, socket, head, (ws) => stub.onWs(ws, req));
  });
  // The HTTP server reads a TLS socket natively, which would hide the bytes from a tap. So the TLS socket is piped to a
  // plain loopback socket and the tap sits on that pipe: `raw` is what arrived, before any parsing.
  const waiting: StubConn[] = [];
  const inner = net.createServer((sock) => {
    (sock as unknown as { __conn: StubConn }).__conn = waiting.shift()!;
    http.emit("connection", sock);
  });
  await new Promise<void>((r) => inner.listen(0, "127.0.0.1", r));
  const innerPort = (inner.address() as net.AddressInfo).port;
  const server = tls.createServer(
    {
      ALPNProtocols: ["http/1.1"],
      SNICallback: (name, cb) => cb(null, tls.createSecureContext(pki.leaf(name))),
    },
    (sock) => {
      const conn: StubConn = { raw: [], host: String(sock.servername || "") };
      stub.conns.push(conn);
      waiting.push(conn);
      const pipe = net.connect(innerPort, "127.0.0.1");
      pipe.on("data", (c) => sock.write(c));
      sock.on("data", (c) => {
        conn.raw.push(Buffer.from(c));
        pipe.write(c);
      });
      sock.on("end", () => pipe.end());
      sock.on("close", () => pipe.destroy());
      pipe.on("close", () => sock.destroy());
      pipe.on("error", () => sock.destroy());
      sock.on("error", () => pipe.destroy());
    },
  );
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  stub.port = (server.address() as net.AddressInfo).port;
  stub.close = () =>
    new Promise<void>((r) => {
      for (const c of stub.conns) void c;
      wss.close();
      inner.close();
      server.close(() => r());
    });
  return stub;
}

/** What the fake plugin endpoint received and what it answers. */
export interface Bridge {
  calls: Record<string, unknown>[];
  /** May return a promise: the answer waits for it, so a test can hold a reply back. */
  reply: (body: Record<string, unknown>) => Record<string, unknown> | Promise<Record<string, unknown>>;
  file: string;
  close(): Promise<void>;
}

export async function startBridge(dir: string): Promise<Bridge> {
  const token = "bridge-token-for-tests";
  const bridge: Bridge = { calls: [], reply: () => ({ ok: true }), file: join(dir, "sub-endpoint"), close: async () => undefined };
  const server = createHttpServer((req, res) => {
    if (req.headers["x-pam-token"] !== token || req.url !== "/recorder/quota") {
      res.writeHead(401).end("{}");
      return;
    }
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      bridge.calls.push(body);
      void Promise.resolve(bridge.reply(body)).then((answer) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(answer));
      });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as net.AddressInfo).port;
  writeFileSync(bridge.file, `port=${port}\ntoken=${token}\n`, { mode: 0o600 });
  bridge.close = () => new Promise<void>((r) => (server.close(() => r()), server.closeAllConnections()));
  return bridge;
}

export interface RecorderProc {
  port: number;
  pid: number;
  proc: ChildProcess;
  dir: string;
  output(): string;
  kill(signal?: NodeJS.Signals): Promise<void>;
}

export interface RecorderOptions {
  dir: string;
  stubPort?: number;
  stubCa?: string;
  bridgeFile?: string;
  port?: number;
  extra?: Record<string, unknown>;
}

export async function startRecorder(o: RecorderOptions): Promise<RecorderProc> {
  const hosts = ["api.anthropic.com", "chatgpt.com", "daily-cloudcode-pa.googleapis.com", "cloudcode-pa.googleapis.com"];
  const upstreams = o.stubPort ? Object.fromEntries(hosts.map((h) => [h, { host: "127.0.0.1", port: o.stubPort, ca: o.stubCa }])) : undefined;
  const config = { dir: o.dir, port: o.port ?? 0, bridgeFile: o.bridgeFile, upstreams, ...(o.extra ?? {}) };
  const configFile = join(o.dir, "recorder-config.json");
  writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
  const proc = spawn(process.execPath, [RECORDER_MAIN, configFile], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  proc.stdout?.on("data", (c) => (out += c));
  proc.stderr?.on("data", (c) => (out += c));
  const info = join(o.dir, "recorder.json");
  const started = Date.now();
  for (;;) {
    if (proc.exitCode !== null || proc.signalCode !== null) throw new Error(`recorder exited ${proc.exitCode ?? proc.signalCode}: ${out.slice(0, 500)}`);
    try {
      const j = JSON.parse(readFileSync(info, "utf8")) as { pid: number; port: number };
      if (j.pid === proc.pid) {
        return {
          port: j.port,
          pid: j.pid,
          proc,
          dir: o.dir,
          output: () => out,
          kill: async (signal = "SIGKILL") => {
            if (proc.exitCode !== null || proc.signalCode !== null) return;
            proc.kill(signal);
            await new Promise((r) => proc.once("exit", r));
          },
        };
      }
    } catch {
      // not written yet
    }
    if (Date.now() - started > 8000) {
      proc.kill("SIGKILL");
      throw new Error(`recorder did not start: ${out.slice(0, 500)}`);
    }
    await sleep(25);
  }
}

/** CONNECT through the recorder, then TLS to `host` trusting `ca`. Resolves with the secure socket. */
export function connectVia(recorderPort: number, host: string, ca: string, proxyAuth?: string): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(recorderPort, "127.0.0.1");
    sock.once("error", reject);
    sock.once("connect", () => {
      const auth = proxyAuth ? `Proxy-Authorization: Basic ${Buffer.from(proxyAuth).toString("base64")}\r\n` : "";
      sock.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n${auth}\r\n`);
    });
    let head = "";
    const onData = (c: Buffer) => {
      head += c.toString("latin1");
      if (!head.includes("\r\n\r\n")) return;
      sock.off("data", onData);
      if (!/^HTTP\/1\.1 200/.test(head)) return reject(new Error(`CONNECT refused: ${head.split("\r\n")[0]}`));
      const secure = tls.connect({ socket: sock, servername: host, ca, ALPNProtocols: ["http/1.1"] });
      secure.once("secureConnect", () => resolve(secure));
      secure.once("error", reject);
    };
    sock.on("data", onData);
  });
}

/** The same, straight to the stub (no recorder): the baseline of the byte-exact checks. */
export function connectDirect(stubPort: number, host: string, ca: string): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const secure = tls.connect({ host: "127.0.0.1", port: stubPort, servername: host, ca, ALPNProtocols: ["http/1.1"] });
    secure.once("secureConnect", () => resolve(secure));
    secure.once("error", reject);
  });
}

/** Writes raw request bytes and reads until the reply is complete (content-length). Returns the raw reply. */
export async function rawExchange(sock: tls.TLSSocket, request: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const done = () => {
      const all = Buffer.concat(chunks);
      const end = all.indexOf("\r\n\r\n");
      if (end < 0) return false;
      const m = /content-length:\s*(\d+)/i.exec(all.subarray(0, end).toString("latin1"));
      if (!m) return false;
      return all.length >= end + 4 + Number(m[1]);
    };
    sock.on("data", (c) => {
      chunks.push(Buffer.from(c));
      if (done()) resolve(Buffer.concat(chunks));
    });
    sock.once("error", reject);
    sock.once("close", () => reject(new Error(`closed after ${Buffer.concat(chunks).length} bytes`)));
    sock.write(request);
  });
}

export function readQueueFiles(dir: string): Record<string, unknown>[] {
  // The queue's own reader is under test elsewhere; this one only parses lines.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require("node:fs") as typeof import("node:fs");
  const qdir = join(dir, "queue");
  const rows: Record<string, unknown>[] = [];
  for (const name of fs.readdirSync(qdir).filter((n) => n.endsWith(".jsonl")).sort()) {
    for (const line of fs.readFileSync(join(qdir, name), "utf8").split("\n")) if (line) rows.push(JSON.parse(line) as Record<string, unknown>);
  }
  return rows;
}
