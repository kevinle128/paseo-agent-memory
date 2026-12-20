import net from "node:net";
import type { AddressInfo } from "node:net";

/**
 * A TCP proxy that behaves like a slow or cutting route to Core: it holds the bytes that go up to Core at a fixed speed (what Core
 * says on the way back passes freely), cuts the connection after a number of bytes or on demand, and records every burst it
 * passed. It knows nothing of HTTP or WebSocket, so it carries the device channel as it carries any other connection.
 */
export interface ThrottleOptions {
  /** The port of the real Core. */
  target: number;
  /** Speed of the bytes that go up to Core; unlimited when absent. Changeable while running. */
  bytesPerSecond?: number;
}

const SLICE_MS = 50;

export async function startThrottleProxy(options: ThrottleOptions) {
  let rate = options.bytesPerSecond;
  /** Bytes that went up to Core, and every burst with its time. */
  const up = { bytes: 0, bursts: [] as { at: number; bytes: number }[] };
  const sockets = new Set<net.Socket>();
  let cutAt: number | null = null;
  let connections = 0;

  const cutAll = () => {
    for (const s of sockets) s.destroy();
    sockets.clear();
  };

  const server = net.createServer((client) => {
    connections += 1;
    const upstream = net.connect(options.target, "127.0.0.1");
    sockets.add(client);
    sockets.add(upstream);
    const queue: Buffer[] = [];
    let queued = 0;
    let timer: ReturnType<typeof setInterval> | null = null;
    const pass = (chunk: Buffer) => {
      up.bytes += chunk.length;
      up.bursts.push({ at: Date.now(), bytes: chunk.length });
      if (cutAt !== null && up.bytes >= cutAt) {
        // The slice that crosses the line is lost with the connection: Core sees a message that stops in the middle.
        cutAt = null;
        cutAll();
        return;
      }
      upstream.write(chunk);
    };
    const drain = () => {
      if (!rate) {
        while (queue.length) pass(queue.shift()!);
        queued = 0;
        return;
      }
      let budget = Math.max(1, Math.round((rate * SLICE_MS) / 1000));
      while (budget > 0 && queue.length) {
        const head = queue[0]!;
        const take = head.subarray(0, budget);
        queue[0] = head.subarray(take.length);
        if (queue[0]!.length === 0) queue.shift();
        queued -= take.length;
        budget -= take.length;
        pass(Buffer.from(take));
      }
      if (queued < 128 * 1024) client.resume();
    };
    client.on("data", (chunk) => {
      queue.push(chunk);
      queued += chunk.length;
      if (!rate) return drain();
      // The sender is held back as a slow link would hold it: the buffer here stays small.
      if (queued > 256 * 1024) client.pause();
      timer ??= setInterval(drain, SLICE_MS);
    });
    upstream.on("data", (chunk) => client.write(chunk));
    const end = () => {
      if (timer) clearInterval(timer);
      timer = null;
      client.destroy();
      upstream.destroy();
      sockets.delete(client);
      sockets.delete(upstream);
    };
    client.on("close", end);
    upstream.on("close", end);
    client.on("error", () => undefined);
    upstream.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    up,
    get connections() {
      return connections;
    },
    setRate: (bytesPerSecond: number | undefined) => void (rate = bytesPerSecond),
    /** Cuts every connection now. */
    cut: cutAll,
    /** Cuts the connection once `bytes` more bytes went up to Core. */
    cutAfter: (bytes: number) => void (cutAt = up.bytes + bytes),
    close: () =>
      new Promise<void>((resolve) => {
        cutAll();
        server.close(() => resolve());
      }),
  };
}
