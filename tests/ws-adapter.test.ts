import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { channelUrl, openWebSocket } from "../server/ws-adapter";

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
