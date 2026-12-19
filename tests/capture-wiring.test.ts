import { randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCaptureTurnHook, createCaptureTurnStartHook } from "../server/capture-hook";
import { captureTimeoutMs, createCaptureTransport } from "../server/capture-transport";
import { createSubEndpoint } from "../server/sub-endpoint";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

const batch = { batch_id: "s:1-3", stream_id: "s", from_seq: 1, to_seq: 3, rows: [], turns: [] };

async function fakeCore(handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void) {
  const seen: { url: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => (body = (req.headers["content-encoding"] === "gzip" ? gunzipSync(Buffer.concat(chunks)) : Buffer.concat(chunks)).toString("utf8"), seen.push({ url: req.url ?? "", headers: req.headers, body }), handler(req, body, res)));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise<void>((r) => (server.close(() => r()), server.closeAllConnections())));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

const envelope = (res: http.ServerResponse, status: number, body: unknown) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(body)));

describe("capture transport", () => {
  const credential = (origin: string) => async () => ({ origin, key: "device-key-value", instanceId: "default", installId: "install-1234" });

  it("posts the batch with the device key and reads Core's ack", async () => {
    const core = await fakeCore((_r, _b, res) => envelope(res, 200, { code: 0, message: "ok", data: { ack: true, duplicate: true, through: 3 } }));
    const { post } = createCaptureTransport({ readCredential: credential(core.url), env: {} });
    expect(await post(batch)).toEqual({ status: 200, duplicate: true, through: 3 });
    expect(core.seen[0]!.url).toBe("/v1/devices/capture");
    expect(core.seen[0]!.headers["x-tdai-user-key"]).toBe("device-key-value");
    expect(core.seen[0]!.headers["x-tdai-service-id"]).toBe("default");
    expect(core.seen[0]!.headers["x-tdai-install-id"]).toBe("install-1234");
    expect(JSON.parse(core.seen[0]!.body)).toEqual(batch);
  });

  it("a capture post is gzip with content-encoding gzip", async () => {
    const core = await fakeCore((_r, _b, res) => envelope(res, 200, { code: 0, message: "ok", data: { ack: true } }));
    await createCaptureTransport({ readCredential: credential(core.url), env: {} }).post(batch);
    expect(core.seen[0]!.headers["content-encoding"]).toBe("gzip");
  });

  it("the timeout allows 60 s per MiB: about 47 s for the largest request and 270 s for 4 MiB", () => {
    expect(captureTimeoutMs(300_000)).toBe(30_000 + 17_167);
    expect(captureTimeoutMs(4 * 1024 * 1024)).toBe(270_000);
    expect(captureTimeoutMs(1024)).toBeLessThan(captureTimeoutMs(4 * 1024 * 1024));
  });

  it("a failed post logs its range, rows, marks, bytes and time, and no secret", async () => {
    const lines: string[] = [];
    const core = await fakeCore((_r, _b, res) => envelope(res, 503, { code: 503, message: "core_unavailable: x", data: null }));
    await createCaptureTransport({ readCredential: credential(core.url), env: {}, log: (l) => lines.push(l) }).post(batch);
    expect(lines[0]).toMatch(/post 1-3 rows=0 marks=0 bytes=\d+ ms=\d+ status=503/);
    expect(lines.join()).not.toContain("device-key-value");
  });

  it("reads a gap answer with the number Core holds, and any other error as its status", async () => {
    const core = await fakeCore((_r, _b, res) => envelope(res, 409, { code: 409, message: "gap: rows are missing before this batch", data: { through: 7 } }));
    const { post } = createCaptureTransport({ readCredential: credential(core.url), env: {} });
    expect(await post(batch)).toEqual({ status: 409, code: "gap", through: 7 });
    const other = await fakeCore((_r, _b, res) => envelope(res, 503, { code: 503, message: "core_unavailable: x", data: null }));
    expect(await createCaptureTransport({ readCredential: credential(other.url), env: {} }).post(batch)).toEqual({ status: 503, code: "core_unavailable" });
  });

  it("throws on a 200 that is not Core's ack, and reads a JSON null error as its status", async () => {
    for (const body of [{}, [], null, { code: 500, data: null }, { data: {} }, { code: 0, data: {} }, { data: { ack: true } }]) {
      const core = await fakeCore((_r, _b, res) => envelope(res, 200, body));
      await expect(createCaptureTransport({ readCredential: credential(core.url), env: {} }).post(batch)).rejects.toThrow(/invalid capture ack/);
    }
    const bad = await fakeCore((_r, _b, res) => envelope(res, 400, null));
    expect(await createCaptureTransport({ readCredential: credential(bad.url), env: {} }).post(batch)).toEqual({ status: 400 });
  });

  it("posts a part to the part route with gzip and the device headers, and takes only Core's ack", async () => {
    const part = { stream_id: "s", seq: 4, upload_id: "u1", sha256: "a".repeat(64), total: 2, index: 1, data: "abc" };
    const core = await fakeCore((_r, _b, res) => envelope(res, 200, { code: 0, message: "ok", data: { ack: true } }));
    const { postPart } = createCaptureTransport({ readCredential: credential(core.url), env: {} });
    expect(await postPart(part)).toMatchObject({ status: 200 });
    expect(core.seen[0]!.url).toBe("/v1/devices/capture/part");
    expect(core.seen[0]!.headers["content-encoding"]).toBe("gzip");
    expect(core.seen[0]!.headers["x-tdai-user-key"]).toBe("device-key-value");
    expect(JSON.parse(core.seen[0]!.body)).toEqual(part);
    const noAck = await fakeCore((_r, _b, res) => envelope(res, 200, { code: 0, data: {} }));
    await expect(createCaptureTransport({ readCredential: credential(noAck.url), env: {} }).postPart(part)).rejects.toThrow(/invalid capture ack/);
    const gone = await fakeCore((_r, _b, res) => envelope(res, 403, { code: 403, message: "forbidden: route", data: null }));
    expect(await createCaptureTransport({ readCredential: credential(gone.url), env: {} }).postPart(part)).toEqual({ status: 403, code: "forbidden" });
  });

  it("a request whose gzip body is above 300,000 bytes is not sent, for a batch and for a part alike", async () => {
    const doFetch = vi.fn();
    const { post, postPart } = createCaptureTransport({ readCredential: credential("http://127.0.0.1:1"), env: {}, fetch: doFetch as never });
    const noise = randomBytes(330_000).toString("base64");
    expect(await post({ ...batch, rows: [{ seq: 1, t: 1, kind: "req", raw: noise }] })).toEqual({ status: 413, code: "too_large_local" });
    expect(await postPart({ stream_id: "s", seq: 1, upload_id: "u", sha256: "a".repeat(64), total: 1, index: 0, data: noise })).toEqual({ status: 413, code: "too_large_local" });
    expect(doFetch).not.toHaveBeenCalled();
  });

  it("uses AGENT_MEMORY_CORE_URL instead of the address of the login, and throws when there is no login or no answer", async () => {
    const core = await fakeCore((_r, _b, res) => envelope(res, 200, { code: 0, message: "ok", data: { ack: true } }));
    const { post } = createCaptureTransport({ readCredential: credential("http://127.0.0.1:1"), env: { AGENT_MEMORY_CORE_URL: core.url } });
    expect((await post(batch)).status).toBe(200);
    await expect(createCaptureTransport({ readCredential: async () => null, env: {} }).post(batch)).rejects.toThrow(/login/);
    await expect(createCaptureTransport({ readCredential: credential("http://127.0.0.1:1"), env: {} }).post(batch)).rejects.toThrow();
    const hang = await fakeCore(() => undefined);
    await expect(createCaptureTransport({ readCredential: credential(hang.url), env: {}, timeoutMs: 100 }).post(batch)).rejects.toThrow();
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
