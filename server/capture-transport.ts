import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { CaptureBatchBody, CapturePart, CaptureReply } from "./capture-uploader";

export interface CaptureTransportDeps {
  readCredential(): Promise<{ origin: string; key: string; instanceId: string; installId: string } | null>;
  env: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  /** The time allowed before the body size is added; see `captureTimeoutMs`. */
  timeoutMs?: number;
  log?(message: string): void;
}

const gzipAsync = promisify(gzip);
const SLOW_POST_MS = 10_000;
/** No request is sent with a larger gzip body: a slow route cannot carry more than this in the time it allows. */
export const REQUEST_WIRE_BYTES = 300_000;

/** 30 s plus 60 s per MiB of body on the wire: the public route can be as slow as 17 KB/s, and a fixed limit would fail again at every try. */
export function captureTimeoutMs(wireBytes: number, baseMs = 30_000): number {
  return baseMs + Math.ceil((wireBytes / (1024 * 1024)) * 60_000);
}

/**
 * The posts to Core with the device key alone (as the other device routes): a batch to `/v1/devices/capture` and one part of a
 * big row to `/v1/devices/capture/part`. The answer is the standard envelope; a gap carries the number Core holds. A network
 * failure or a timeout throws, which the uploader treats as "not delivered, send it again". A body whose gzip is above
 * `REQUEST_WIRE_BYTES` is not sent: the reply is a local 413.
 */
export function createCaptureTransport(deps: CaptureTransportDeps) {
  const doFetch = deps.fetch ?? fetch;
  async function send(path: string, payload: unknown, label: string): Promise<CaptureReply> {
    const credential = await deps.readCredential();
    if (!credential) throw new Error("no login");
    const base = (deps.env.AGENT_MEMORY_CORE_URL || credential.origin).replace(/\/+$/, "");
    // Gzip cuts the upload of text and base64 rows a lot; Core inflates it before it reads the body.
    const body = await gzipAsync(JSON.stringify(payload));
    const started = Date.now();
    const describe = (outcome: string) => `capture: post ${label} bytes=${body.length} ms=${Date.now() - started} ${outcome}`;
    if (body.length > REQUEST_WIRE_BYTES) {
      deps.log?.(describe("not sent, above the request limit"));
      return { status: 413, code: "too_large_local" };
    }
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), captureTimeoutMs(body.length, deps.timeoutMs));
    try {
      const res = await doFetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "content-encoding": "gzip", "x-tdai-user-key": credential.key, "x-tdai-service-id": credential.instanceId, "x-tdai-install-id": credential.installId },
        body,
        signal: abort.signal,
        redirect: "error",
      });
      // On a 200 a body that cannot be read or parsed is not a delivery: throwing makes the uploader send it again.
      const raw: unknown = res.status === 200 ? await res.json() : await res.json().catch(() => ({}));
      const json = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as { code?: unknown; message?: unknown; data?: unknown }) : null;
      const data = json && typeof json.data === "object" && json.data !== null && !Array.isArray(json.data) ? (json.data as { ack?: unknown; duplicate?: unknown; through?: unknown }) : null;
      if (res.status === 200) {
        // Only Core's ack lets the uploader drop the rows: any other 200 body is sent again.
        if (json?.code !== 0 || data?.ack !== true) throw new Error("invalid capture ack");
        if (Date.now() - started > SLOW_POST_MS) deps.log?.(describe("slow"));
        return { status: 200, duplicate: data.duplicate === true, through: typeof data.through === "number" ? data.through : undefined };
      }
      deps.log?.(describe(`status=${res.status}`));
      const code = typeof json?.message === "string" ? /^([a-z_]+):/.exec(json.message)?.[1] : undefined;
      return { status: res.status, ...(code ? { code } : {}), ...(typeof data?.through === "number" ? { through: data.through } : {}) };
    } catch (error) {
      deps.log?.(describe(`failed (${(error as Error).message.slice(0, 40)})`));
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    post: (batch: CaptureBatchBody) => send("/v1/devices/capture", batch, `${batch.from_seq}-${batch.to_seq} rows=${batch.rows.length} marks=${batch.turns.length}`),
    postPart: (part: CapturePart) => send("/v1/devices/capture/part", part, `part seq=${part.seq} ${part.index + 1}/${part.total}`),
  };
}
