import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCaptureTransport } from "../../server/capture-transport";
import { createCaptureUploader, type CaptureBatchBody, type CaptureUploader } from "../../server/capture-uploader";
import { findCliBinary, resolvePaths } from "../../server/harness-paths";
import { createInjectionLog } from "../../server/injection";
import { recorderEnv } from "../../server/recorder-service";
import { createSubEndpoint } from "../../server/sub-endpoint";
import { connectVia, makePki, rawExchange, sleep, startRecorder, startStub, type Pki, type RecorderProc, type Stub } from "../support/recorder-harness";

/**
 * Opt-in end-to-end run of the capture on a test machine: Core's capture side from its branch (a harness process with the real
 * device gateway, the sealed history and the SQLite L0 store), the recorder, the real Claude Code and Codex against loopback
 * providers, a native-style agy exchange, the real uploader and the real turn-end hook script. No real account is used.
 *   PAM_E2E=1 PAM_E2E_CORE_DIR=<Agent-Memory checkout> npx vitest run tests/e2e/capture.e2e.test.ts
 */
const E2E = process.env.PAM_E2E === "1" && !!process.env.PAM_E2E_CORE_DIR;
const HOME = homedir();
const PATH = `/opt/homebrew/bin:${HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin`;
const RECALL = "<tdai_recalled_l1_memories>\n- the user likes tea\n</tdai_recalled_l1_memories>";

const sse = (events: [string, unknown][]) => events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
const claudeAnswer = (text: string) =>
  sse([
    ["message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } }],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }],
    ["message_stop", { type: "message_stop" }],
  ]);

function runTool(file: string, args: string[], vars: Record<string, string>, ms: number) {
  return new Promise<{ code: number | null; out: string }>((resolve) => {
    const child = spawn(file, args, { env: { PATH, ...vars }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    const timer = setTimeout(() => child.kill("SIGKILL"), ms);
    child.on("close", (code) => (clearTimeout(timer), resolve({ code, out })));
  });
}

describe.skipIf(!E2E)("capture: recorder queue to Core, L0 and retention", () => {
  let root = "";
  let core: ChildProcess;
  let info: { port: number; bearer: string; deviceKey: string; ownerKey: string; team: string };
  let pki: Pki;
  let stub: Stub;
  let recorder: RecorderProc;
  let uploader: CaptureUploader;
  let endpoint: Awaited<ReturnType<typeof createSubEndpoint>>;
  const posted: CaptureBatchBody[] = [];
  const base = () => `http://127.0.0.1:${info.port}`;

  const coreCall = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base()}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-tdai-service-id": "default", ...headers }, body: JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as { data?: Record<string, any>; rows?: any[]; [k: string]: any } };
  };
  const l0Of = async (session: string) => (await coreCall("/_e2e/l0", { session_key: session })).json.rows ?? [];
  /** Waits for the L0 rows of a session; returns how long after `since` they were there. */
  async function awaitL0(session: string, since: number, want: number) {
    for (let i = 0; i < 100; i++) {
      const rows = await l0Of(session);
      if (rows.length >= want) return { rows, ms: Date.now() - since };
      await sleep(100);
    }
    return { rows: await l0Of(session), ms: Date.now() - since };
  }

  beforeAll(async () => {
    root = await mkdtemp(join(HOME, "am-capture-e2e-"));
    const coreWork = join(root, "core");
    // The other e2e files take the MemoryCore folder itself; a checkout that holds it is accepted too.
    const coreDir = existsSync(join(process.env.PAM_E2E_CORE_DIR!, "MemoryCore")) ? join(process.env.PAM_E2E_CORE_DIR!, "MemoryCore") : process.env.PAM_E2E_CORE_DIR!;
    core = spawn("npx", ["tsx", "src/device-capture/e2e-server.ts", coreWork], { cwd: coreDir, env: { ...process.env, PATH }, stdio: "ignore" });
    let spawnError = "";
    core.on("error", (e) => (spawnError = e.message));
    for (let i = 0; i < 300; i++) {
      try {
        info = JSON.parse(await readFile(join(coreWork, "core.json"), "utf8"));
        break;
      } catch {
        await sleep(100);
      }
    }
    if (!info) throw new Error(`Core harness did not start${spawnError ? `: ${spawnError}` : ""}`);
    pki = makePki(join(root, "stub-pki"));
    stub = await startStub(pki);
    await mkdir(join(root, "recorder-data"), { recursive: true });
    recorder = await startRecorder({ dir: join(root, "recorder-data"), stubPort: stub.port, stubCa: pki.caPem });
    const transport = createCaptureTransport({ readCredential: async () => ({ origin: base(), key: info.deviceKey, instanceId: "default", installId: "install-1234" }), env: {} });
    uploader = createCaptureUploader({
      dir: root,
      queueDir: join(root, "recorder-data"),
      post: async (batch) => (posted.push(batch), transport.post(batch)),
      postPart: transport.postPart,
      injections: createInjectionLog({ dir: root }),
      now: Date.now,
      settleMs: 0,
      log: () => {},
    });
    await uploader.start();
    endpoint = await createSubEndpoint({
      dir: root, applied: async () => ({}), needsLogin: async () => [], foreign: async () => ({}),
      move: async () => ({ kind: "none", earliestResetAt: null }),
      captureTurnEnd: async (b) => (await uploader.noteTurnEnd({ tool: b.tool as "agy", session: String(b.session), ...(typeof b.pid === "number" ? { pid: b.pid } : {}) }), { ok: true }),
    });
  }, 120_000);

  afterAll(async () => {
    await endpoint?.close();
    await recorder?.kill("SIGTERM");
    await stub?.close();
    core?.kill("SIGTERM");
    await sleep(300);
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("Claude Code: one real turn through the recorder reaches Core, and its L0 is there within 10 s of the turn end", async () => {
    stub.onHttp = (r) => (r.url.startsWith("/v1/messages") ? { status: 200, headers: { "content-type": "text/event-stream" }, body: claudeAnswer("pelicans eat fish") } : { status: 200, headers: { "content-type": "application/json" }, body: "{}" });
    const agent = "e2e-claude-1";
    const home = join(root, "claude-home");
    await mkdir(home, { recursive: true });
    const vars = { HOME: home, CLAUDE_CODE_OAUTH_TOKEN: "fake-oauth-token", ...recorderEnv("claude", { dir: root, port: recorder.port, agent, home: HOME }) };
    const claude = await findCliBinary("claude", { ...process.env, PATH }, resolvePaths());
    const result = await runTool(claude!, ["-p", "what do pelicans eat?", "--output-format", "text"], vars, 90_000);
    expect(result.code).toBe(0);
    const endedAt = Date.now();
    await uploader.noteTurnEnd({ tool: "claude", session: agent, agent });
    await uploader.tick();
    const { rows, ms } = await awaitL0(agent, endedAt, 2);
    console.log(`claude: L0 rows ${rows.length} after ${ms} ms`);
    expect(ms).toBeLessThan(10_000);
    expect(rows.map((r: any) => `${r.role}:${r.text}`).sort()).toEqual(["assistant:pelicans eat fish", "user:what do pelicans eat?"]);
    expect(rows[0]).toMatchObject({ team: info.team });
  }, 150_000);

  it("Codex: a real turn over the WebSocket reaches Core and gives an L0 pair", async () => {
    const fixture = JSON.parse(await readFile(join(__dirname, "..", "fixtures", "codex-accounts-check.json"), "utf8")) as { accounts: Record<string, unknown>[] };
    const entry = JSON.parse(JSON.stringify(fixture.accounts[0]).replaceAll("__ACCOUNT_ID__", "acct-e2e"));
    stub.onHttp = (r) => ({ status: 200, headers: { "content-type": "application/json" }, body: r.url.includes("/accounts/check") ? JSON.stringify({ accounts: [entry], default_account_id: "acct-e2e", account_ordering: ["acct-e2e"] }) : r.url.includes("/codex/models") ? '{"models":[]}' : "{}" });
    const answer = [
      { type: "response.created", response: { id: "resp_1" } },
      { type: "response.output_item.added", output_index: 0, item: { type: "message", role: "assistant", id: "m1", content: [] } },
      { type: "response.output_item.done", output_index: 0, item: { type: "message", role: "assistant", id: "m1", content: [{ type: "output_text", text: "owls hunt at night" }] } },
      { type: "response.completed", response: { id: "resp_1", usage: { input_tokens: 1, output_tokens: 3, total_tokens: 4 } } },
    ];
    stub.onWs = (ws) => ws.on("message", () => answer.forEach((f) => ws.send(JSON.stringify(f))));
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const exp = Math.floor(Date.now() / 1000) + 86_400;
    const token = `${b64({ alg: "none" })}.${b64({ exp, iat: exp - 3600, email: "e@example.invalid", "https://api.openai.com/auth": { chatgpt_account_id: "acct-e2e", chatgpt_plan_type: "plus", chatgpt_user_id: "u" } })}.unsigned`;
    const codexHome = join(root, "codex-home");
    await mkdir(codexHome, { recursive: true });
    await writeFile(join(codexHome, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: { id_token: token, access_token: token, refresh_token: "", account_id: "acct-e2e" }, last_refresh: new Date().toISOString() }), { mode: 0o600 });
    const agent = "e2e-codex-1";
    const vars = { HOME: join(root, "codex-user"), CODEX_HOME: codexHome, ...recorderEnv("codex", { dir: root, port: recorder.port, agent, home: HOME }) };
    await mkdir(vars.HOME, { recursive: true });
    const codex = await findCliBinary("codex", { ...process.env, PATH }, resolvePaths());
    const result = await runTool(codex!, ["exec", "--skip-git-repo-check", "when do owls hunt?"], vars, 90_000);
    expect(result.out).toContain("owls hunt at night");
    const endedAt = Date.now();
    await uploader.noteTurnEnd({ tool: "codex", session: agent, agent });
    await uploader.tick();
    const { rows, ms } = await awaitL0(agent, endedAt, 2);
    console.log(`codex: L0 rows ${rows.length} after ${ms} ms`);
    expect(ms).toBeLessThan(10_000);
    expect(rows.map((r: any) => `${r.role}:${r.text}`).sort()).toEqual(["assistant:owls hunt at night", "user:when do owls hunt?"]);
  }, 180_000);

  it("agy (a native session named by its process id): the injected recall is not in L0, and the turn end comes from the hook script", async () => {
    const session = "agy-session-1";
    const log = createInjectionLog({ dir: root });
    await log.append({ session, tool: "agy", text: RECALL, position: "hook-context" });
    const body = gzipSync(Buffer.from(JSON.stringify({ project: "p", model: "m", request: { contents: [{ role: "user", parts: [{ text: `how do whales sleep?\n${RECALL}` }] }] } })));
    const request = Buffer.concat([
      Buffer.from(`POST /v1internal:streamGenerateContent?alt=sse HTTP/1.1\r\nHost: daily-cloudcode-pa.googleapis.com\r\nAuthorization: Bearer ya29.SECRET-AGY\r\nContent-Encoding: gzip\r\nContent-Length: ${body.length}\r\n\r\n`),
      body,
    ]);
    const chunk = (parts: unknown[]) => ({ response: { candidates: [{ content: { role: "model", parts } }] } });
    stub.onHttp = () => ({ status: 200, headers: { "content-type": "text/event-stream" }, body: [chunk([{ text: "hidden thought", thought: true }]), chunk([{ text: "Half the brain " }]), chunk([{ text: "stays awake." }])].map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") });
    const sock = await connectVia(recorder.port, "daily-cloudcode-pa.googleapis.com", await readFile(join(root, "recorder-data", "ca", "ca.pem"), "utf8"));
    await rawExchange(sock, request);
    sock.destroy();
    await sleep(150);
    const endedAt = Date.now();
    // The hook of a native tool: its script, run by this process (its parent), with the payload on stdin.
    await new Promise<void>((resolve) => {
      const child = spawn("sh", [join(root, "turn-end.sh"), "agy"], { stdio: ["pipe", "ignore", "ignore"] });
      child.stdin.end(JSON.stringify({ hook_event_name: "Stop", session_id: session }));
      child.on("close", () => resolve());
    });
    await sleep(100);
    await uploader.tick();
    const { rows, ms } = await awaitL0(session, endedAt, 2);
    console.log(`agy: L0 rows ${rows.length} after ${ms} ms`);
    expect(ms).toBeLessThan(10_000);
    expect(rows.map((r: any) => `${r.role}:${r.text}`).sort()).toEqual(["assistant:Half the brain stays awake.", "user:how do whales sleep?"]);
    expect(JSON.stringify(rows)).not.toContain("the user likes tea");
  }, 60_000);

  it("no login or cookie left the machine, and the history holds what the providers saw", async () => {
    const sent = posted.flatMap((b) => b.rows).map((r) => Buffer.from(String(r.raw ?? r.req ?? ""), "base64").toString("latin1")).join("\n");
    expect(sent).not.toContain("ya29.SECRET-AGY");
    expect(sent).not.toContain("fake-oauth-token");
    expect(sent).toMatch(/authorization: \[redacted\]/i);
    const history = await coreCall("/v1/devices/history", { limit: 10 }, { "x-tdai-user-key": info.ownerKey, authorization: info.bearer });
    expect(history.status).toBe(200);
    const turns = history.json.data!.turns;
    expect(turns.length).toBeGreaterThanOrEqual(3);
    // History carries the timeline items only; the raw rows come from export.
    for (const t of turns) {
      expect(t.items.length).toBeGreaterThan(0);
      expect(t.rows).toBeUndefined();
    }
    const exported = await coreCall("/v1/devices/export", {}, { "x-tdai-user-key": info.ownerKey, authorization: info.bearer });
    expect(exported.status).toBe(200);
    const exportedTurns = exported.json.data!.lines.map((l: string) => JSON.parse(l));
    expect(exportedTurns.length).toBe(turns.length);
    for (const t of exportedTurns) expect(t.rows.length).toBeGreaterThan(0);
  });

  it("a batch sent again is acked as a duplicate and makes no new rows", async () => {
    const before = (await coreCall("/_e2e/counts", {})).json;
    const again = await coreCall("/v1/devices/capture", posted.at(-1), { "x-tdai-user-key": info.deviceKey, "x-tdai-install-id": "install-1234" });
    expect(again.json.data).toMatchObject({ ack: true, duplicate: true, stored: 0 });
    expect((await coreCall("/_e2e/counts", {})).json).toEqual(before);
  });

  it("retention: five months later every turn, its rows and its L0 are gone", async () => {
    const before = (await coreCall("/_e2e/counts", {})).json;
    expect(before.turns).toBeGreaterThanOrEqual(3);
    await coreCall("/_e2e/clock", { offset_days: 150 });
    const out = (await coreCall("/_e2e/retention", {})).json;
    expect(out).toMatchObject({ ok: true });
    const after = (await coreCall("/_e2e/counts", {})).json;
    expect(after).toMatchObject({ rows: 0, turns: 0, turnL0: 0, l0: 0 });
    const info2 = await coreCall("/v1/devices/history-info", {}, { "x-tdai-user-key": info.ownerKey, authorization: info.bearer });
    expect(info2.json.data).toEqual({ oldest_turn_at: null });
  });
});

