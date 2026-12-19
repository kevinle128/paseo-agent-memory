import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * An HTTP proxy that behaves like a slow route to Core: it takes a request body at a fixed speed (the client's upload is
 * held back the same way), cuts a request that has no answer within a limit, and can answer a chosen status to any request
 * whose body is above a size without passing it on. It records every request it saw.
 */
export interface ThrottleOptions {
  /** The port of the real Core. */
  target: number;
  /** Body speed in bytes per second; unlimited when absent. */
  bytesPerSecond?: number;
  /** A request that has had no answer this long after it began is cut (the socket is destroyed). */
  cutAfterMs?: number;
  /** A request whose body is above `bytes` is answered with `status` and never reaches Core. */
  refuseAbove?: { bytes: number; status: number };
}

export interface SeenRequest {
  url: string;
  /** Bytes of the body that arrived (the gzip body on the wire). */
  bytes: number;
  cut: boolean;
  /** The status given back, 0 when the request was cut. */
  status: number;
}

export async function startThrottleProxy(options: ThrottleOptions) {
  const seen: SeenRequest[] = [];
  const server = http.createServer((req, res) => {
    const entry: SeenRequest = { url: req.url ?? "", bytes: 0, cut: false, status: 0 };
    seen.push(entry);
    const chunks: Buffer[] = [];
    const timer = options.cutAfterMs
      ? setTimeout(() => {
          entry.cut = true;
          req.destroy();
          res.destroy();
        }, options.cutAfterMs)
      : null;
    const finish = (status: number, body: Buffer, headers: http.OutgoingHttpHeaders = { "content-type": "application/json" }) => {
      if (entry.cut) return;
      if (timer) clearTimeout(timer);
      entry.status = status;
      res.writeHead(status, headers);
      res.end(body);
    };
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      entry.bytes += chunk.length;
      if (options.bytesPerSecond) {
        req.pause();
        setTimeout(() => req.resume(), (chunk.length / options.bytesPerSecond) * 1000);
      }
    });
    req.on("end", () => {
      if (entry.cut) return;
      if (options.refuseAbove && entry.bytes > options.refuseAbove.bytes) {
        return finish(options.refuseAbove.status, Buffer.from(JSON.stringify({ code: options.refuseAbove.status, message: "proxy: body too large", data: null })));
      }
      const forward = http.request({ host: "127.0.0.1", port: options.target, path: req.url, method: req.method, headers: req.headers }, (answer) => {
        const parts: Buffer[] = [];
        answer.on("data", (c: Buffer) => parts.push(c));
        answer.on("end", () => finish(answer.statusCode ?? 502, Buffer.concat(parts), answer.headers));
      });
      forward.on("error", () => finish(502, Buffer.from("{}")));
      forward.end(Buffer.concat(chunks));
    });
    req.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    seen,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
