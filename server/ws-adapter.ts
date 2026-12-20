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
  readonly readyState: number;
  readonly bufferedAmount?: number;
  send(data: string | Uint8Array): void;
  close(code?: number): void;
  addEventListener(event: string, cb: (event: { data?: unknown; code?: number }) => void): void;
}

/** `WebSocket.OPEN`: the only state in which the platform socket transmits a frame. */
const OPEN = 1;

/** No `open` or `close` within this time: the connect is given up and reported as a close. */
export const OPEN_TIMEOUT_MS = 8_000;
/** After an `error`, how long a real `close` may take before the adapter reports it. */
export const ERROR_CLOSE_GRACE_MS = 250;
/** After the plugin closes the socket, how long the peer may take to answer the close frame before the adapter reports the close itself. */
export const CLOSE_TIMEOUT_MS = 5_000;

/**
 * The platform WebSocket (Node 22+ and Bun both take `headers` in the second argument). The channel
 * gets exactly one `close`: Node 22 gives only an `error` for a refused upgrade and never a `close`,
 * and a stalled connect gives neither, so the adapter reports close code 1006 itself in both cases.
 */
export function openWebSocket(url: string, headers: Record<string, string>): Sock {
  const Ctor = (globalThis as unknown as { WebSocket: new (url: string, init: { headers: Record<string, string> }) => WebSocketLike }).WebSocket;
  const ws = new Ctor(url, { headers });
  const closeListeners: ((code: number) => void)[] = [];
  let done = false;
  let errorTimer: ReturnType<typeof setTimeout> | undefined;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  const finish = (code: number) => {
    if (done) return;
    done = true;
    clearTimeout(openTimer);
    clearTimeout(errorTimer);
    clearTimeout(closeTimer);
    for (const cb of closeListeners) cb(code);
  };
  const giveUp = () => {
    try {
      ws.close();
    } catch {
      // The socket is already gone or never existed.
    }
    finish(1006);
  };
  const openTimer = setTimeout(giveUp, OPEN_TIMEOUT_MS);
  ws.addEventListener("open", () => clearTimeout(openTimer));
  ws.addEventListener("close", (e) => finish(e.code ?? 1006));
  ws.addEventListener("error", () => {
    errorTimer ??= setTimeout(giveUp, ERROR_CLOSE_GRACE_MS);
  });
  return {
    // The platform drops a frame silently while CLOSING or CLOSED: refuse it, so the caller knows it was not sent.
    send: (data) => {
      if (ws.readyState !== OPEN) throw new Error(`device channel socket not open (state ${ws.readyState})`);
      ws.send(data);
    },
    // Not every runtime reports it: null is "unknown" and is never read as nothing waiting.
    bufferedAmount: () => (typeof ws.bufferedAmount === "number" ? ws.bufferedAmount : null),
    // A peer that never answers the close frame would leave the socket closing for good: the close is then reported after a wait.
    close: (code) => {
      ws.close(code);
      closeTimer ??= setTimeout(giveUp, CLOSE_TIMEOUT_MS);
    },
    on(event: string, cb: (arg?: never) => void) {
      const call = cb as (arg: unknown) => void;
      if (event === "message") ws.addEventListener("message", (e) => call(typeof e.data === "string" ? e.data : String(e.data)));
      else if (event === "close") closeListeners.push(call);
      else ws.addEventListener(event, () => call(undefined));
    },
  } as Sock;
}
