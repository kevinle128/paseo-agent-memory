import { randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CaptureResultFrame } from "../server/account-sync";
import { createCaptureTurnHook, createCaptureTurnStartHook } from "../server/capture-hook";
import { CAPTURE_MESSAGE_BYTES, captureTimeoutMs, createCaptureTransport, type CaptureChannel } from "../server/capture-transport";
import { CaptureBusy } from "../server/capture-uploader";
import { createSubEndpoint } from "../server/sub-endpoint";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const batch = { batch_id: "s:1-3", stream_id: "s", from_seq: 1, to_seq: 3, rows: [], turns: [] };
const part = { stream_id: "s", seq: 4, upload_id: "u1", sha256: "a".repeat(64), total: 2, index: 1, data: "abc" };

/** The device channel as capture sees it: it keeps every frame, and a test answers a frame by its request id. */
class FakeChannel implements CaptureChannel {
  frames: Buffer[] = [];
  result?: (frame: CaptureResultFrame) => void;
  closed?: () => void;
  /** What `sendCapture` answers instead of taking the frame. */
  refuse: "offline" | "busy" | null = null;
  dropped = 0;
  sendCapture(frame: Uint8Array) {
    if (this.refuse) return this.refuse;
    this.frames.push(Buffer.from(frame));
    return "sent" as const;
  }
  onCaptureResult(cb: (frame: CaptureResultFrame) => void) {
    this.result = cb;
  }
  onCaptureClosed(cb: () => void) {
    this.closed = cb;
  }
  dropChannel() {
    this.dropped += 1;
  }
  idOf = (n = this.frames.length - 1) => this.frames[n]!.toString("latin1", 2, 34);
  bodyOf = (n = this.frames.length - 1) => JSON.parse(gunzipSync(this.frames[n]!.subarray(34)).toString("utf8")) as Record<string, unknown>;
  answer(status: number, data?: unknown, code?: string, n = this.frames.length - 1) {
    this.result!({ type: "capture-result", request_id: this.idOf(n), status, ...(code ? { code } : {}), ...(data !== undefined ? { data } : {}) });
  }
  /** Waits until the transport has written its next frame. */
  async written(count: number) {
    for (let i = 0; i < 200 && this.frames.length < count; i++) await new Promise((r) => setTimeout(r, 5));
    expect(this.frames.length).toBeGreaterThanOrEqual(count);
  }
}

const ack = { ack: true, batch_id: "s:1-3", duplicate: false, through: 3, stored_through: 3, gaps: [], buffered: 0, resend: [] };

describe("capture transport", () => {
  const make = (channel: FakeChannel | undefined, over: Partial<Parameters<typeof createCaptureTransport>[0]> = {}) => createCaptureTransport({ channel: () => channel, ...over });

  it("writes one binary message: a 34 byte header with the version, the kind and a 32 character request id, then the gzip of the body", async () => {
    const channel = new FakeChannel();
    const { post, postPart } = make(channel);
    const sent = post(batch);
    await channel.written(1);
    expect(channel.frames[0]![0]).toBe(1);
    expect(channel.frames[0]![1]).toBe(1);
    expect(channel.idOf(0)).toMatch(/^[\x21-\x7e]{32}$/);
    expect(channel.bodyOf(0)).toEqual(batch);
    channel.answer(200, ack);
    await sent;
    const second = postPart(part);
    await channel.written(2);
    expect(channel.frames[1]![1]).toBe(2);
    expect(channel.bodyOf(1)).toEqual(part);
    expect(channel.idOf(1)).not.toBe(channel.idOf(0));
    channel.answer(200, { ack: true });
    expect(await second).toEqual({ status: 200 });
  });

  it("reads Core's ack: both cursors, the ranges it waits for, the buffer and the notice", async () => {
    const channel = new FakeChannel();
    const sent = make(channel).post(batch);
    await channel.written(1);
    channel.answer(202, { ...ack, duplicate: true, through: 2, stored_through: 1, gaps: [{ from: 2, to: 2 }, { from: "x" }], buffered: 6, resend: [{ from: 9, to: 9 }], missing: [{ from: 3, to: 4 }], packs: true });
    expect(await sent).toEqual({ status: 202, duplicate: true, through: 2, storedThrough: 1, gaps: [{ from: 2, to: 2 }], buffered: 6, resend: [{ from: 9, to: 9 }], missing: [{ from: 3, to: 4 }], packs: true });
  });

  it("reads a refusal as its status and code, with the part numbers or the restart that Core names", async () => {
    const channel = new FakeChannel();
    const t = make(channel);
    const cases: [number, unknown, string | undefined, object][] = [
      [409, { missing: [1, 3, "x"] }, "parts_missing", { status: 409, code: "parts_missing", partsMissing: [1, 3] }],
      [409, { restart: true }, "parts_missing", { status: 409, code: "parts_missing", restart: true }],
      [409, { seq: 2 }, "conflict", { status: 409, code: "conflict" }],
      [400, undefined, "invalid_batch", { status: 400, code: "invalid_batch" }],
      [413, undefined, "too_large", { status: 413, code: "too_large" }],
      [500, undefined, "internal_error", { status: 500, code: "internal_error" }],
    ];
    for (const [i, [status, data, code, want]] of cases.entries()) {
      const sent = t.post(batch);
      await channel.written(i + 1);
      channel.answer(status, data, code);
      expect(await sent).toEqual(want);
    }
  });

  it("throws on an answer that is no ack, so the message is sent again", async () => {
    const channel = new FakeChannel();
    const t = make(channel);
    const bad: unknown[] = [undefined, {}, { ack: false }, { ack: true }, { ack: true, through: 3 }, { ack: true, through: "3", stored_through: 3 }];
    for (const [i, data] of bad.entries()) {
      const sent = t.post(batch);
      await channel.written(i + 1);
      channel.answer(200, data);
      await expect(sent).rejects.toThrow(/invalid capture ack/);
    }
  });

  it("a message above the size limit is not sent, for a batch and for a part alike", async () => {
    const channel = new FakeChannel();
    const { post, postPart } = make(channel);
    const noise = randomBytes(CAPTURE_MESSAGE_BYTES).toString("base64");
    expect(await post({ ...batch, rows: [{ seq: 1, t: 1, kind: "req", raw: noise }] })).toEqual({ status: 413, code: "too_large_local" });
    expect(await postPart({ ...part, data: noise })).toEqual({ status: 413, code: "too_large_local" });
    expect(channel.frames).toHaveLength(0);
    expect(CAPTURE_MESSAGE_BYTES).toBe(64 * 1024);
  });

  it("throws when there is no channel or it is offline, and a busy channel gives CaptureBusy after the wait with nothing sent", async () => {
    await expect(make(undefined).post(batch)).rejects.toThrow(/channel/);
    const channel = new FakeChannel();
    channel.refuse = "offline";
    await expect(make(channel).post(batch)).rejects.toThrow(/offline/);
    channel.refuse = "busy";
    await expect(make(channel, { busyWaitMs: 40, busyPollMs: 5 }).post(batch)).rejects.toBeInstanceOf(CaptureBusy);
    expect(channel.frames).toHaveLength(0);
  });

  it("a channel that is busy for a short time takes the message when it is free", async () => {
    const channel = new FakeChannel();
    channel.refuse = "busy";
    const sent = make(channel, { busyWaitMs: 2_000, busyPollMs: 5 }).post(batch);
    await new Promise((r) => setTimeout(r, 30));
    expect(channel.frames).toHaveLength(0);
    channel.refuse = null;
    await channel.written(1);
    channel.answer(200, ack);
    expect((await sent).status).toBe(200);
  });

  it("a closed channel fails the message in flight, and the next one is sent under a new id", async () => {
    const channel = new FakeChannel();
    const t = make(channel);
    const lost = t.post(batch);
    await channel.written(1);
    channel.closed!();
    await expect(lost).rejects.toThrow(/closed/);
    const again = t.post(batch);
    await channel.written(2);
    expect(channel.idOf(1)).not.toBe(channel.idOf(0));
    channel.answer(200, ack);
    expect((await again).status).toBe(200);
  });

  it("a message that times out throws; its answer that comes late is ignored and logged once, and the same range goes again", async () => {
    const channel = new FakeChannel();
    const logs: string[] = [];
    const t = make(channel, { timeoutMs: 20, log: (l) => logs.push(l) });
    await expect(t.post(batch)).rejects.toThrow(/timeout/);
    expect(logs.some((l) => /timed out/.test(l))).toBe(true);
    // Core stored it and answers now: nobody waits for that id.
    channel.answer(200, ack, undefined, 0);
    expect(logs.filter((l) => /came after its time/.test(l))).toHaveLength(1);
    const again = t.post(batch);
    await channel.written(2);
    channel.answer(200, { ...ack, duplicate: true });
    expect(await again).toMatchObject({ status: 200, duplicate: true, through: 3 });
  });

  it("a timed out message keeps the slot: while the channel stays busy one more timeout, the channel is closed; an answer or a close frees it first", async () => {
    const channel = new FakeChannel();
    const t = make(channel, { timeoutMs: 20, busyWaitMs: 60, busyPollMs: 5 });
    await expect(t.post(batch)).rejects.toThrow(/timeout/);
    channel.refuse = "busy";
    await expect(t.post(batch)).rejects.toBeInstanceOf(CaptureBusy);
    expect(channel.dropped).toBe(1);
    // After an answer that came late, a busy channel is no sign of a stuck slot.
    const other = new FakeChannel();
    const u = make(other, { timeoutMs: 20, busyWaitMs: 60, busyPollMs: 5 });
    await expect(u.post(batch)).rejects.toThrow(/timeout/);
    other.answer(200, ack, undefined, 0);
    other.refuse = "busy";
    await expect(u.post(batch)).rejects.toBeInstanceOf(CaptureBusy);
    expect(other.dropped).toBe(0);
  });

  it("uses the channel the owner has by the time of the send, and never writes a key or a login in its log", async () => {
    const channel = new FakeChannel();
    const logs: string[] = [];
    let current: FakeChannel | undefined;
    const t = createCaptureTransport({ channel: () => current, log: (l) => logs.push(l), timeoutMs: 10 });
    await expect(t.post(batch)).rejects.toThrow();
    current = channel;
    const sent = t.post(batch);
    await channel.written(1);
    channel.answer(500, undefined, "internal_error");
    await sent;
    expect(logs.join("\n")).toMatch(/capture: post 1-3 rows=0 marks=0 bytes=\d+ ms=\d+ status=500 internal_error/);
  });

  it("the timeout allows 60 s per MiB: about 34 s for the largest message and 270 s for 4 MiB", () => {
    expect(captureTimeoutMs(CAPTURE_MESSAGE_BYTES)).toBe(30_000 + 3_750);
    expect(captureTimeoutMs(4 * 1024 * 1024)).toBe(270_000);
    expect(captureTimeoutMs(1024)).toBeLessThan(captureTimeoutMs(4 * 1024 * 1024));
  });
});

describe("turn end from Paseo", () => {
  it("the Paseo hook notes the end for the agent's tool, and skips a provider the plugin does not record", async () => {
    const noted = vi.fn(async () => undefined);
    const hook = createCaptureTurnHook({ noteTurnEnd: noted });
    await hook({ agent: { id: "agent-1", provider: "claude", cwd: "/work/one" }, turnId: "t1" } as never, {} as never);
    await hook({ agent: { id: "agent-2", provider: "antigravity", cwd: "/work/two" }, turnId: "t2" } as never, {} as never);
    await hook({ agent: { id: "agent-3", provider: "opencode" }, turnId: "t3" } as never, {} as never);
    expect(noted.mock.calls).toEqual([
      [{ tool: "claude", session: "agent-1", agent: "agent-1", cwd: "/work/one", task: null }],
      [{ tool: "agy", session: "agent-2", agent: "agent-2", cwd: "/work/two", task: null }],
    ]);
  });
});

describe("turn end task", () => {
  const link = { host: "https://plane.example.com", workspace_slug: "w", work_item_id: "wi-1", key: "ABC-1", url: "https://plane.example.com/w/ABC-1", title: "t" };
  const taskOf = async (metadata: unknown) => {
    const noted = vi.fn(async () => undefined);
    await createCaptureTurnHook({ noteTurnEnd: noted })({ agent: { id: "a", provider: "claude", cwd: "/w", metadata }, turnId: "t" } as never, {} as never);
    return (noted.mock.calls[0] as unknown as [{ task?: string | null }])[0].task;
  };

  it("a pane linked to a Plane task reports the work item id", async () => {
    expect(await taskOf({ plane: link })).toBe("wi-1");
  });

  it("a pane without a valid Plane link reports an explicit null", async () => {
    expect(await taskOf(undefined)).toBeNull();
    expect(await taskOf({ plane: { host: "x" } })).toBeNull();
  });

  it("a turn start tells the uploader which agent began, and a failure never reaches Paseo", async () => {
    const started = vi.fn(async (_agent: string) => undefined);
    await createCaptureTurnStartHook({ noteTurnStart: started })({ agent: { id: "a1" }, turnId: "t" } as never, {} as never);
    expect(started).toHaveBeenCalledWith("a1");
    const linkedStart = vi.fn(async () => undefined);
    await createCaptureTurnStartHook({ noteTurnStart: linkedStart })({ agent: { id: "a2", cwd: "/work/t", metadata: { plane: { work_item_id: "wi-1", host: "https://plane.example.com", workspace_slug: "w", key: "NT-1", url: "https://plane.example.com/w/browse/NT-1", title: "t" } } }, turnId: "t" } as never, {} as never);
    expect(linkedStart).toHaveBeenCalledWith("a2", { cwd: "/work/t", task: "wi-1" });
    await expect(createCaptureTurnStartHook({ noteTurnStart: async () => { throw new Error("x"); } })({ agent: { id: "a1" } } as never, {} as never)).resolves.toBeUndefined();
  });
});

describe("turn end from a native tool", () => {
  async function start(captureTurnEnd?: (b: Record<string, unknown>) => Promise<Record<string, unknown>>) {
    const dir = await mkdtemp(join(tmpdir(), "pam-cap-"));
    const endpoint = await createSubEndpoint({
      dir, applied: async () => ({}), needsLogin: async () => [], foreign: async () => ({}),
      move: async () => ({ kind: "none", earliestResetAt: null }), captureTurnEnd,
    });
    closers.push(async () => (await endpoint.close(), await rm(dir, { recursive: true, force: true })));
    const info = Object.fromEntries((await readFile(join(dir, "sub-endpoint"), "utf8")).trim().split("\n").map((l) => l.split("=") as [string, string]));
    const call = (body: unknown, headers: Record<string, string> = { "x-pam-token": info.token! }) =>
      new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port: Number(info.port), path: "/capture/turn-end", method: "POST", headers: { "content-type": "application/json", ...headers } }, (res) => {
          let raw = "";
          res.on("data", (c) => (raw += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(raw || "{}") }));
        });
        req.on("error", reject);
        req.end(JSON.stringify(body));
      });
    return { call };
  }

  it("hands a well formed end to the uploader, behind the token", async () => {
    const got: Record<string, unknown>[] = [];
    const { call } = await start(async (b) => (got.push(b), { ok: true }));
    expect((await call({ tool: "claude", session: "sess-9", pid: 4242 }, {})).status).toBe(401);
    const ok = await call({ tool: "codex", session: "sess-9", pid: 4242 });
    expect(ok).toMatchObject({ status: 200, json: { ok: true } });
    expect(got).toEqual([{ tool: "codex", session: "sess-9", pid: 4242 }]);
    // The folder of the session goes on to the uploader; a value that is not a path string is dropped.
    await call({ tool: "claude", session: "sess-9", pid: 4242, cwd: "/work/demo" });
    await call({ tool: "claude", session: "sess-9", pid: 4242, cwd: 12 });
    await call({ tool: "claude", session: "sess-9", pid: 4242, cwd: "x".repeat(5000) });
    expect(got.slice(1)).toEqual([
      { tool: "claude", session: "sess-9", pid: 4242, cwd: "/work/demo" },
      { tool: "claude", session: "sess-9", pid: 4242 },
      { tool: "claude", session: "sess-9", pid: 4242 },
    ]);
  });

  it("the hook script of a native tool posts the session of its payload and the process id of the tool", async () => {
    const got: Record<string, unknown>[] = [];
    const dir = await mkdtemp(join(tmpdir(), "pam-cap-"));
    const endpoint = await createSubEndpoint({
      dir, applied: async () => ({}), needsLogin: async () => [], foreign: async () => ({}),
      move: async () => ({ kind: "none", earliestResetAt: null }), captureTurnEnd: async (b) => (got.push(b), { ok: true }),
    });
    closers.push(async () => (await endpoint.close(), await rm(dir, { recursive: true, force: true })));
    const run = (tool: string, payload: string) =>
      new Promise<number | null>((resolve) => {
        const child = spawn("sh", [join(dir, "turn-end.sh"), tool], { stdio: ["pipe", "ignore", "ignore"] });
        child.stdin.end(payload);
        child.on("close", resolve);
      });
    expect(await run("claude", '{"hook_event_name":"Stop","session_id":"abc-123","cwd":"/x"}')).toBe(0);
    expect(got).toEqual([{ tool: "claude", session: "abc-123", pid: process.pid, cwd: "/x" }]);
    // A folder with a quote or a backslash cannot go into the request safely: the end is sent without it.
    expect(await run("claude", '{"session_id":"abc-124","cwd":"/a\\"b"}')).toBe(0);
    expect(got.at(-1)).toEqual({ tool: "claude", session: "abc-124", pid: process.pid });
    got.pop();
    // A payload without a session, or one with odd characters, does nothing and still exits 0 (a hook must not break the tool).
    expect(await run("codex", '{"nothing":true}')).toBe(0);
    expect(await run("codex", '{"session_id":"a b;rm -rf"}')).toBe(0);
    expect(got).toHaveLength(1);
  });

  it("refuses a bad tool, a session that is empty or too long, and a pid that is not a number", async () => {
    const { call } = await start(async () => ({ ok: true }));
    for (const body of [{ tool: "gpt", session: "s", pid: 1 }, { tool: "claude", session: "", pid: 1 }, { tool: "claude", session: "x".repeat(300), pid: 1 }, { tool: "claude", session: "s", pid: "1" }, { tool: "claude", session: "s" }]) {
      expect((await call(body)).json).toEqual({ ok: false, reason: "bad_request" });
    }
  });
});
