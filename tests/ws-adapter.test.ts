import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { ERROR_CLOSE_GRACE_MS, OPEN_TIMEOUT_MS, channelUrl, openWebSocket } from "../server/ws-adapter";

const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

describe("channelUrl", () => {
  it("turns an http origin into the device channel address", () => {
    expect(channelUrl("https://core.example.net:8420")).toBe("wss://core.example.net:8420/v1/devices/connect");
    expect(channelUrl("http://127.0.0.1:18420/")).toBe("ws://127.0.0.1:18420/v1/devices/connect");
  });
});

describe("openWebSocket", () => {
  it("sends the headers, delivers text frames and reports the close code", async () => {
    const server = http.createServer();
    const wss = new WebSocketServer({ server });
    let seen = "";
    wss.on("connection", (socket, request) => {
      seen = String(request.headers["x-tdai-user-key"]);
      // Answer, then close: the order is fixed by the server, so no timer decides whether the echo is seen.
      socket.on("message", (data) => {
        socket.send(`echo:${data.toString()}`);
        socket.close(4403, "revoked");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closers.push(() => {
      wss.close();
      server.close();
    });
    const port = (server.address() as AddressInfo).port;
    const sock = openWebSocket(`ws://127.0.0.1:${port}/v1/devices/connect`, { "x-tdai-user-key": "k1" });
    const frames: string[] = [];
    const opened = new Promise<void>((resolve) => sock.on("open", resolve));
    sock.on("message", (data) => frames.push(data));
    const closed = new Promise<number>((resolve) => sock.on("close", resolve));
    await opened;
    sock.send("hello");
    expect(await closed).toBe(4403);
    expect(seen).toBe("k1");
    expect(frames).toEqual(["echo:hello"]);
  });

  it("reports a refused upgrade as an error and a close", async () => {
    const server = http.createServer();
    server.on("upgrade", (_req, socket) => {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closers.push(() => server.close());
    const port = (server.address() as AddressInfo).port;
    const sock = openWebSocket(`ws://127.0.0.1:${port}/v1/devices/connect`, {});
    const errored = new Promise<void>((resolve) => sock.on("error", resolve));
    const closed = new Promise<number>((resolve) => sock.on("close", resolve));
    await errored;
    expect(await closed).toBeGreaterThan(0);
  });
});

describe("openWebSocket without a platform close", () => {
  type Listener = (event: { code?: number }) => void;
  class FakeSocket {
    static last: FakeSocket;
    listeners = new Map<string, Listener[]>();
    closed = 0;
    readyState = 0;
    sent: string[] = [];
    constructor() {
      FakeSocket.last = this;
    }
    addEventListener(event: string, cb: Listener) {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), cb]);
    }
    emit(event: string, payload: { code?: number } = {}) {
      for (const cb of this.listeners.get(event) ?? []) cb(payload);
    }
    send(data: string) {
      // Like the platform: nothing is transmitted unless open, and only a connecting socket throws.
      if (this.readyState === 0) throw new Error("InvalidStateError");
      if (this.readyState === 1) this.sent.push(data);
    }
    close() {
      this.closed++;
    }
  }
  const original = (globalThis as { WebSocket?: unknown }).WebSocket;
  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as { WebSocket?: unknown }).WebSocket = FakeSocket;
  });
  afterEach(() => {
    vi.useRealTimers();
    (globalThis as { WebSocket?: unknown }).WebSocket = original;
  });

  it("closes with 1006 when neither open nor close arrives", () => {
    const sock = openWebSocket("ws://x/", {});
    const codes: number[] = [];
    sock.on("close", (code) => codes.push(code));
    vi.advanceTimersByTime(OPEN_TIMEOUT_MS - 1);
    expect(codes).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(codes).toEqual([1006]);
    expect(FakeSocket.last.closed).toBe(1);
  });

  it("closes once with 1006 when an error comes and the platform never closes", () => {
    const sock = openWebSocket("ws://x/", {});
    const codes: number[] = [];
    sock.on("close", (code) => codes.push(code));
    FakeSocket.last.emit("error");
    vi.advanceTimersByTime(ERROR_CLOSE_GRACE_MS);
    vi.advanceTimersByTime(OPEN_TIMEOUT_MS);
    expect(codes).toEqual([1006]);
  });

  it("keeps the platform close code and reports one close when error and close both come", () => {
    const sock = openWebSocket("ws://x/", {});
    const codes: number[] = [];
    sock.on("close", (code) => codes.push(code));
    FakeSocket.last.emit("error");
    FakeSocket.last.emit("close", { code: 4403 });
    vi.advanceTimersByTime(OPEN_TIMEOUT_MS);
    expect(codes).toEqual([4403]);
  });

  it("does not time out an open connection", () => {
    const sock = openWebSocket("ws://x/", {});
    const codes: number[] = [];
    sock.on("close", (code) => codes.push(code));
    FakeSocket.last.emit("open");
    vi.advanceTimersByTime(OPEN_TIMEOUT_MS * 2);
    expect(codes).toEqual([]);
  });

  it("refuses a frame while the socket is closing, which the platform would drop silently", () => {
    const sock = openWebSocket("ws://x/", {});
    FakeSocket.last.readyState = 1;
    sock.send("first");
    FakeSocket.last.readyState = 2;
    expect(() => sock.send("second")).toThrow();
    FakeSocket.last.readyState = 3;
    expect(() => sock.send("third")).toThrow();
    expect(FakeSocket.last.sent).toEqual(["first"]);
  });
});
