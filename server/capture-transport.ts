import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { CaptureResultFrame } from "./account-sync";
import { GIT_MESSAGE_BYTES } from "./capture-git";
import { CaptureBusy, type CaptureBatchBody, type CapturePart, type CaptureReply, type Range } from "./capture-uploader";

/** The part of the device channel that capture needs. */
export interface CaptureChannel {
  sendCapture(frame: Uint8Array): "sent" | "offline" | "busy";
  onCaptureResult(cb: (frame: CaptureResultFrame) => void): void;
  onCaptureClosed(cb: () => void): void;
  dropChannel(): void;
}

export interface CaptureTransportDeps {
  /** The channel is made after the uploader, so it is asked for at each send. Without one nothing is sent. */
  channel(): CaptureChannel | undefined;
  /** The time allowed before the body size is added; see `captureTimeoutMs`. */
  timeoutMs?: number;
  /** How long a send waits for the channel to be free, and how often it looks. */
  busyWaitMs?: number;
  busyPollMs?: number;
  now?(): number;
  log?(message: string): void;
}

const gzipAsync = promisify(gzip);
const SLOW_POST_MS = 10_000;
/**
 * One capture message (its header and its gzip) is at most this big. It is a chunk size and no limit on data: a bigger row goes up
 * as parts. At 10 KB/s one message takes about 6.5 s, so an account frame written behind it still meets its 20 s budget.
 */
export const CAPTURE_MESSAGE_BYTES = 64 * 1024;
const FRAME_VERSION = 1;
const HEADER_BYTES = 34;

/** 30 s plus 60 s per MiB of body on the wire: the public route can be as slow as 17 KB/s, and a fixed limit would fail again at every try. */
export function captureTimeoutMs(wireBytes: number, baseMs = 30_000): number {
  return baseMs + Math.ceil((wireBytes / (1024 * 1024)) * 60_000);
}

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const asObject = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const ranges = (v: unknown): Range[] =>
  Array.isArray(v) ? v.flatMap((r) => (isInt(asObject(r).from) && isInt(asObject(r).to) && (r as Range).to >= (r as Range).from ? [{ from: (r as Range).from, to: (r as Range).to }] : [])) : [];

/** One git value Core lacks chunks of: the chunk numbers it lists, or `restart` when the staged chunks cannot be right. */
function blobMissing(v: unknown): NonNullable<CaptureReply["blobsMissing"]> {
  const b = asObject(v);
  if (typeof b.sha256 !== "string") return [];
  return [{ sha256: b.sha256, ...(Array.isArray(b.missing) ? { missing: b.missing.filter(isInt) } : {}), ...(b.restart === true ? { restart: true } : {}) }];
}

/** Core's answer as the uploader reads it. An ack that does not carry what the uploader moves its cursors by is no ack: it throws, and the message is sent again. */
function toReply(f: CaptureResultFrame, kind: 1 | 2): CaptureReply {
  if (!isInt(f.status)) throw new Error("invalid capture answer");
  const data = asObject(f.data);
  const code = typeof f.code === "string" ? f.code : undefined;
  if (f.status === 200 || f.status === 202) {
    if (data.ack !== true) throw new Error("invalid capture ack");
    if (kind === 2) return { status: 200 };
    if (!isInt(data.through) || !isInt(data.stored_through)) throw new Error("invalid capture ack");
    return {
      status: f.status,
      duplicate: data.duplicate === true,
      through: data.through,
      storedThrough: data.stored_through,
      gaps: ranges(data.gaps),
      buffered: isInt(data.buffered) ? data.buffered : 0,
      resend: ranges(data.resend),
      missing: ranges(data.missing),
    };
  }
  return {
    status: f.status,
    ...(code ? { code } : {}),
    ...(isInt(data.through) ? { through: data.through } : {}),
    ...(Array.isArray(data.missing) ? { partsMissing: data.missing.filter(isInt) } : {}),
    ...(data.restart === true ? { restart: true } : {}),
    ...(Array.isArray(data.blobs) ? { blobsMissing: data.blobs.flatMap(blobMissing) } : {}),
  };
}

/**
 * Sends capture messages on the device channel and matches each answer to its request id. A message is a 34 byte header (version,
 * kind 1 for a batch or 2 for a part, a 32 character request id) and the gzip of the JSON body; the id sits outside the gzip so
 * that Core can answer even a body it cannot read. One message is out at a time. A lost connection, a timeout or an answer that is
 * no ack throws, which the uploader treats as "not delivered, send it again"; a channel that cannot take a message now throws
 * `CaptureBusy`, which counts as nothing.
 *
 * A message that timed out keeps the slot: its answer may still come (and is ignored). If neither that answer nor a close nor a
 * byte count of nothing waiting frees the slot within one more timeout, the channel is closed so that the reconnect starts clean.
 */
export function createCaptureTransport(deps: CaptureTransportDeps) {
  const now = deps.now ?? Date.now;
  const waiters = new Map<string, { resolve(f: CaptureResultFrame): void; reject(e: Error): void }>();
  let stale: { until: number } | null = null;
  let wired: CaptureChannel | undefined;

  function wire(channel: CaptureChannel) {
    if (wired === channel) return;
    wired = channel;
    channel.onCaptureResult((frame) => {
      stale = null;
      const waiter = waiters.get(frame.request_id);
      if (!waiter) return void deps.log?.(`capture: the answer to message ${String(frame.request_id).slice(0, 8)} came after its time and is ignored`);
      waiters.delete(frame.request_id);
      waiter.resolve(frame);
    });
    channel.onCaptureClosed(() => {
      stale = null;
      for (const waiter of waiters.values()) waiter.reject(new Error("device channel closed"));
      waiters.clear();
    });
  }

  async function send(kind: 1 | 2, body: unknown, label: string, limit = CAPTURE_MESSAGE_BYTES): Promise<CaptureReply> {
    const channel = deps.channel();
    if (!channel) throw new Error("no device channel");
    wire(channel);
    const id = randomUUID().replaceAll("-", "");
    const payload = await gzipAsync(JSON.stringify(body));
    const header = Buffer.alloc(HEADER_BYTES);
    header[0] = FRAME_VERSION;
    header[1] = kind;
    header.write(id, 2, "latin1");
    const frame = Buffer.concat([header, payload]);
    const started = now();
    const describe = (outcome: string) => `capture: post ${label} bytes=${frame.length} ms=${now() - started} ${outcome}`;
    if (frame.length > limit) {
      deps.log?.(describe("not sent, above the message limit"));
      return { status: 413, code: "too_large_local" };
    }
    const timeoutMs = captureTimeoutMs(frame.length, deps.timeoutMs);
    // Registered before the write: an answer may come as soon as the frame is out.
    let settle!: { resolve(f: CaptureResultFrame): void; reject(e: Error): void };
    const answer = new Promise<CaptureResultFrame>((resolve, reject) => (settle = { resolve, reject }));
    answer.catch(() => undefined);
    waiters.set(id, settle);
    const busyUntil = now() + (deps.busyWaitMs ?? 5_000);
    for (;;) {
      const out = channel.sendCapture(frame);
      if (out === "sent") break;
      if (out === "offline") {
        waiters.delete(id);
        throw new Error("device channel offline");
      }
      if (now() >= busyUntil) {
        waiters.delete(id);
        if (stale && now() >= stale.until) {
          deps.log?.("capture: the channel is still held by a message that timed out; it is closed");
          stale = null;
          channel.dropChannel();
        }
        throw new CaptureBusy();
      }
      await new Promise((r) => setTimeout(r, deps.busyPollMs ?? 100));
    }
    const timer = setTimeout(() => {
      if (waiters.delete(id)) {
        stale = { until: now() + timeoutMs };
        deps.log?.(describe(`timed out after ${timeoutMs} ms`));
        settle.reject(new Error("capture timeout"));
      }
    }, timeoutMs);
    timer.unref?.();
    try {
      const result = toReply(await answer, kind);
      if (now() - started > SLOW_POST_MS) deps.log?.(describe("slow"));
      if (result.status !== 200 && result.status !== 202) deps.log?.(describe(`status=${result.status}${result.code ? ` ${result.code}` : ""}`));
      return result;
    } catch (error) {
      deps.log?.(describe(`failed (${(error as Error).message.slice(0, 40)})`));
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    // A batch that carries git state may be bigger: the list of untracked files of a busy repo is a few hundred KiB.
    post: (batch: CaptureBatchBody) => send(1, batch, `${batch.from_seq}-${batch.to_seq} rows=${batch.rows.length} marks=${batch.turns.length}`, batch.turns.some((m) => m.git) ? GIT_MESSAGE_BYTES : CAPTURE_MESSAGE_BYTES),
    postPart: (part: CapturePart) => send(2, part, `part seq=${part.seq} ${part.index + 1}/${part.total}`),
  };
}
