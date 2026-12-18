import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { CaptureBatchBody, CaptureReply } from "./capture-uploader";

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

/** 30 s plus 15 s per MiB of body on the wire: a big batch needs time to upload, and a fixed limit would fail it again at every try. */
export function captureTimeoutMs(wireBytes: number, baseMs = 30_000): number {
  return baseMs + Math.ceil((wireBytes / (1024 * 1024)) * 15_000);
}

/**
 * The post of one batch to Core: `POST /v1/devices/capture` with the device key alone (as the other device routes). The
 * answer is the standard envelope; a gap carries the number Core holds. A network failure or a timeout throws, which the
 * uploader treats as "not delivered, send the same batch again".
 */
export function createCapturePost(deps: CaptureTransportDeps) {
  const doFetch = deps.fetch ?? fetch;
  return async (batch: CaptureBatchBody): Promise<CaptureReply> => {
    const credential = await deps.readCredential();
    if (!credential) throw new Error("no login");
    const base = (deps.env.AGENT_MEMORY_CORE_URL || credential.origin).replace(/\/+$/, "");
    // Gzip cuts the upload of text and base64 rows a lot; Core inflates it before it reads the batch.
    const body = await gzipAsync(JSON.stringify(batch));
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), captureTimeoutMs(body.length, deps.timeoutMs));
    const started = Date.now();
    const describe = (outcome: string) =>
      `capture: post ${batch.from_seq}-${batch.to_seq} rows=${batch.rows.length} marks=${batch.turns.length} bytes=${body.length} ms=${Date.now() - started} ${outcome}`;
    try {
      const res = await doFetch(`${base}/v1/devices/capture`, {
        method: "POST",
        headers: { "content-type": "application/json", "content-encoding": "gzip", "x-tdai-user-key": credential.key, "x-tdai-service-id": credential.instanceId, "x-tdai-install-id": credential.installId },
        body,
        signal: abort.signal,
        redirect: "error",
      });
      // On a 200 a body that cannot be read or parsed is not a delivery: throwing makes the uploader send the batch again.
      const raw: unknown = res.status === 200 ? await res.json() : await res.json().catch(() => ({}));
      const json = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as { code?: unknown; message?: unknown; data?: unknown }) : null;
      const data = json && typeof json.data === "object" && json.data !== null && !Array.isArray(json.data) ? (json.data as { ack?: unknown; duplicate?: unknown; through?: unknown }) : null;
      if (res.status === 200) {
        // Only Core's ack lets the uploader drop the rows: any other 200 body is sent again.
        if (!json || json.code !== 0 || data?.ack !== true) throw new Error("invalid capture ack");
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
  };
}
