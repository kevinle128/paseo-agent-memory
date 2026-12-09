import type { Sock } from "./account-sync";
import { DEVICE_CHANNEL_PATH } from "../shared/constants";

/** The device channel address of a Core (or a Panel that forwards it): the http origin with the socket scheme. */
export function channelUrl(origin: string): string {
  const url = new URL(origin);
  url.protocol = url.protocol === "https:" || url.protocol === "wss:" ? "wss:" : "ws:";
  url.pathname = DEVICE_CHANNEL_PATH;
  url.search = "";
  url.hash = "";
  return url.toString();
}

interface WebSocketLike {
  send(data: string): void;
  close(code?: number): void;
  addEventListener(event: string, cb: (event: { data?: unknown; code?: number }) => void): void;
}

/**
 * The platform WebSocket (Node 22+ and Bun both take `headers` in the second argument). A refused
 * upgrade gives an `error` and then a `close`, which the channel treats as unavailable.
 */
export function openWebSocket(url: string, headers: Record<string, string>): Sock {
  const Ctor = (globalThis as unknown as { WebSocket: new (url: string, init: { headers: Record<string, string> }) => WebSocketLike }).WebSocket;
  const ws = new Ctor(url, { headers });
  return {
    send: (data) => ws.send(data),
    close: (code) => ws.close(code),
    on(event: string, cb: (arg?: never) => void) {
      const call = cb as (arg: unknown) => void;
      if (event === "message") ws.addEventListener("message", (e) => call(typeof e.data === "string" ? e.data : String(e.data)));
      else if (event === "close") ws.addEventListener("close", (e) => call(e.code ?? 1006));
      else ws.addEventListener(event, () => call(undefined));
    },
  } as Sock;
}
