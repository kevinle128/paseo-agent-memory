import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRecorderService, recorderEnv, recorderIdentity, recorderPaths, type RecorderIdentity, type RecorderService } from "../../server/recorder-service";
import { fetchProbeHits, probeTool, removeScratch, runTool as probeRun, writePrivate } from "../../server/tool-probe";
import { createSubEndpoint } from "../../server/sub-endpoint";
import { findCliBinary, resolvePaths } from "../../server/harness-paths";
import { liveRecorderPid } from "./support/live-recorder";
import { removeIsolatedRecorder, removeRunDir } from "./support/isolated-recorder";
import { connectVia, makePki, readQueueFiles, sleep, startStub, type Pki, type Stub } from "../support/recorder-harness";

/**
 * Opt-in end-to-end run of the recorder as a real OS service (launchd on a Mac, a systemd user unit on Ubuntu) with the
 * real tools, against a loopback provider that answers quota errors with the bodies seen in the field. The logins are
 * made-up values, so no real account is used; the owner's real logins are never read or changed.
 *   PAM_E2E=1 npx vitest run tests/e2e/recorder.e2e.test.ts
 * It installs the service under a label and port of its own (derived from a throw-away Paseo home), so the machine's live
 * recorder is never replaced, restarted or removed; it removes only that service at the end.
 */
const run = promisify(execFile);
const E2E = process.env.PAM_E2E === "1";
const HOME = homedir();
const PATH = `/opt/homebrew/bin:${HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin`;
const HOSTS = ["api.anthropic.com", "chatgpt.com", "daily-cloudcode-pa.googleapis.com", "cloudcode-pa.googleapis.com"];

const SSE = (text: string) =>
  [
    ["message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } }],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }],
    ["message_stop", { type: "message_stop" }],
  ]
    .map(([event, data]) => `event: ${event as string}\ndata: ${JSON.stringify(data)}\n\n`)
    .join("");

/**
 * Codex 0.174 can leave a daemon behind for a CODEX_HOME. The teardown only reports processes that appeared during the run and
 * have no parent left; it never ends one, because the test cannot prove it started them.
 */
async function codexProcesses() {
  const { stdout } = await run("ps", ["-Ao", "pid=,ppid=,command="]);
  return stdout
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter((m): m is RegExpExecArray => !!m && /codex/i.test(m[3]!) && !/ps -Ao/.test(m[3]!))
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]) }));
}

async function healthy(port: number) {
  try {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 1500);
    try {
      return (await fetch(`http://127.0.0.1:${port}/healthz`, { signal: abort.signal })).status === 200;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
}

/** Runs a command to its end and returns what it printed, never longer than `ms`. */
function runTool(file: string, args: string[], env: Record<string, string>, ms: number) {
  return new Promise<{ code: number | null; out: string }>((resolve) => {
    const child = spawn(file, args, { env: { ...env, PATH }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    const timer = setTimeout(() => child.kill("SIGKILL"), ms);
    child.on("close", (code) => (clearTimeout(timer), resolve({ code, out })));
  });
}

/** The name every folder of a run starts with; the teardown deletes only a folder under the temp folder with this name. */
const RUN_PREFIX = "am-recorder-e2e-run-";

describe.skipIf(!E2E)("recorder as an OS service with the real tools", () => {
  let root = "";
  let dir = "";
  let pki: Pki;
  let stub: Stub;
  let service: RecorderService;
  let identity: RecorderIdentity;
  /** Set only when the setup passed its checks; the teardown does nothing without it. */
  let isolated: RecorderIdentity | undefined;
  let endpoint: Awaited<ReturnType<typeof createSubEndpoint>>;
  const moves: Record<string, unknown>[] = [];
  const platform = process.platform;
  let caPem = "";
  let codexBefore: Set<number> | undefined;
  /** Set when the machine already runs a recorder: nothing was installed, so nothing is removed or stopped. */
  let refused = false;
  /** The pid of the machine's live recorder job before the run; the run must leave it as it is. */
  let liveBefore = "absent";

  const patchConfig = async () => {
    const config = JSON.parse(await readFile(service.paths.config, "utf8")) as Record<string, unknown>;
    config.upstreams = Object.fromEntries(HOSTS.map((h) => [h, { host: "127.0.0.1", port: stub.port, ca: pki.caPem }]));
    await writeFile(service.paths.config, JSON.stringify(config), { mode: 0o600 });
  };
  const restart = async () => {
    if (platform === "darwin") await run("/bin/launchctl", ["kickstart", "-k", `gui/${process.getuid?.() ?? 501}/${identity.label}`]);
    else await run("systemctl", ["--user", "restart", `${identity.unit}.service`]);
    for (let i = 0; i < 40 && !(await healthy(identity.port)); i++) await sleep(250);
  };

  beforeAll(async () => {
    // The service gets a label, a unit and a port of its own for this run, so the live recorder (its label, its port, its
    // files) is never touched. The run is refused only when its own names are somehow taken.
    liveBefore = await liveRecorderPid();
    identity = recorderIdentity(`e2e${process.pid}x${Date.now().toString(36)}`);
    const unit = recorderPaths(join(HOME, "unused"), HOME, identity)[platform === "darwin" ? "plist" : "unit"];
    const installed = await readFile(unit, "utf8").then(() => true, () => false);
    if (installed || (await healthy(identity.port))) {
      refused = true;
      throw new Error(`the test recorder identity ${identity.label} is already installed or its port ${identity.port} is taken; run again`);
    }
    isolated = identity;
    codexBefore = new Set((await codexProcesses()).map((p) => p.pid));
    root = await mkdtemp(join(tmpdir(), RUN_PREFIX));
    dir = join(root, "data");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    pki = makePki(join(root, "stub-pki"));
    stub = await startStub(pki);
    endpoint = await createSubEndpoint({
      dir,
      applied: async () => ({}),
      needsLogin: async () => [],
      foreign: async () => ({}),
     
      move: async () => ({ kind: "none", earliestResetAt: null }),
      recorderQuota: async (body) => {
        moves.push(body);
        if (body.state !== "exhausted") return { ok: true };
        const tool = String(body.tool);
        if (tool === "claude") return { ok: true, account: "acct-b", from: {}, to: { authorization: "Bearer fake-oauth-token-B" } };
        if (tool === "codex") return { ok: true, account: "acct-b", from: {}, to: { authorization: "Bearer fake-codex-token-B", accountId: "acct-b-chatgpt" } };
        return { ok: true, account: "acct-b", from: { project: "projaaaaaaaaaaaa1" }, to: { authorization: "Bearer ya29.fake-B", project: "projbbbbbbbbbbbb2" } };
      },
    });
    const paths = resolvePaths();
    service = createRecorderService({ dir, identity, platform, home: HOME, pluginDir: join(__dirname, "..", ".."), findBinary: (tool) => findCliBinary(tool, { ...process.env, PATH }, paths),
      // The real tools, each run once against the recorder's probe host.
      toolProbe: async (tool, binary) => {
        const scratch = join(root, `probe-${tool}`);
        try {
          return await probeTool(tool, binary, { dir, port: identity.port, home: HOME, scratch, run: probeRun(25_000, PATH), hits: () => fetchProbeHits(identity.port), writeFile: writePrivate, log: (m) => console.log(m) });
        } finally {
          await removeScratch(scratch);
        }
      },
      log: () => {},
    });
    await service.start();
    await patchConfig();
    await restart();
    caPem = await readFile(service.paths.ca, "utf8");
  }, 120_000);

  afterAll(async () => {
    // Nothing destructive unless the setup got as far as taking an isolated identity and a snapshot of the running processes.
    if (refused || !isolated || !codexBefore) return;
    const left = (await codexProcesses()).filter((p) => !codexBefore!.has(p.pid) && p.ppid === 1).map((p) => p.pid);
    if (left.length) console.log(`codex processes left behind and not ended by this test: ${left.join(", ")}`);
    await service?.stop();
    await removeIsolatedRecorder({ dir, identity: isolated, platform, home: HOME, log: () => {} }).catch(() => undefined);
    await endpoint?.close();
    await stub?.close();
    if (root) await removeRunDir(root, RUN_PREFIX);
    expect(await liveRecorderPid(), "the live recorder job was not touched").toBe(liveBefore);
  });

  it("the service is up, the per-tool check passes, and the agy bundle holds the system roots and the CA", async () => {
    await service.check();
    const status = service.status();
    expect(status.healthy).toBe(true);
    for (const tool of ["claude", "codex", "agy"] as const) expect(status.tools[tool], tool).toEqual({ proxied: true });
    const bundle = await readFile(service.paths.bundle, "utf8");
    expect(bundle).toContain(caPem.trim());
    expect((bundle.match(/BEGIN CERTIFICATE/g) ?? []).length).toBeGreaterThan(50);
  }, 150_000);

  it("after kill -9 the service manager brings it back within seconds, and nothing reaches the provider meanwhile", async () => {
    const before = JSON.parse(await readFile(join(service.paths.data, "recorder.json"), "utf8")) as { pid: number };
    const conns = stub.conns.length;
    process.kill(before.pid, "SIGKILL");
    const t0 = Date.now();
    // The tool's side while it is down is a connection error. launchd may start the next copy within a fraction of a second
    // (its throttle only holds back a copy that died soon after it started), so the gap is not always long enough to hit.
    const gap = await connectVia(identity.port, "api.anthropic.com", caPem).then((s) => (s.destroy(), "served"), (e: Error) => e.message.slice(0, 40));
    console.log(`a connection in the gap: ${gap}`);
    while (!(await healthy(identity.port))) {
      if (Date.now() - t0 > 15_000) throw new Error("the recorder did not come back");
      await sleep(100);
    }
    const seconds = (Date.now() - t0) / 1000;
    const after = JSON.parse(await readFile(join(service.paths.data, "recorder.json"), "utf8")) as { pid: number };
    console.log(`recorder back after ${seconds.toFixed(1)} s`);
    expect(after.pid).not.toBe(before.pid);
    expect(seconds).toBeLessThan(6);
    // Nothing reached the provider by another way: the stub (the provider here) saw no connection but the recorder's own.
    expect(stub.conns.length).toBe(conns);
    const rows = readQueueFiles(service.paths.data) as { seq: number }[];
    expect(rows.map((r) => r.seq)).toEqual(rows.map((_, i) => i + 1));
  }, 60_000);

  it("Claude Code through the recorder: the quota answer is hidden and the turn ends on the next account", async () => {
    stub.requests.length = 0;
    moves.length = 0;
    stub.onHttp = (r): { status: number; headers: Record<string, string>; body: string } => {
      if (!r.url.startsWith("/v1/messages")) return { status: 200, headers: { "content-type": "application/json" }, body: "{}" };
      if (String(r.headers.authorization).includes("fake-oauth-token-A")) {
        return {
          status: 429,
          headers: { "content-type": "application/json", "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(Math.floor(Date.now() / 1000) + 3600), "retry-after": "3600" },
          body: '{"type":"error","error":{"type":"rate_limit_error","message":"limit"}}',
        };
      }
      return { status: 200, headers: { "content-type": "text/event-stream" }, body: SSE("hello from the second account") };
    };
    const home = join(root, "claude-home");
    await mkdir(home, { recursive: true });
    // A Paseo session: the agent id is in the proxy user name.
    const env = { HOME: home, CLAUDE_CODE_OAUTH_TOKEN: "fake-oauth-token-A", ...recorderEnv("claude", { dir, port: identity.port, agent: "e2e-agent-1", home: HOME }) };
    const claude = await findCliBinary("claude", { ...process.env, PATH }, resolvePaths());
    expect(claude).toBeTruthy();
    const result = await runTool(claude!, ["-p", "say hello", "--output-format", "text"], env, 90_000);
    const messages = stub.requests.filter((r) => r.url.startsWith("/v1/messages"));
    const auths = messages.map((r) => r.headers.find((h) => /^Bearer fake-/.test(h)));
    console.log(`claude exit ${result.code}; /v1/messages auths ${JSON.stringify(auths)}; moves ${moves.filter((m) => m.state === "exhausted").length}`);
    expect(auths.slice(0, 2)).toEqual(["Bearer fake-oauth-token-A", "Bearer fake-oauth-token-B"]);
    expect(moves.filter((m) => m.state === "exhausted")).toHaveLength(1);
    // The tool never saw the quota error: it ended the turn with the second account's answer.
    expect(result.out).toContain("hello from the second account");
    expect(result.out).not.toMatch(/rate.?limit|usage limit/i);
    expect(result.code).toBe(0);
    const rows = readQueueFiles(service.paths.data) as { kind: string; tool?: string; agent?: string | null; status?: number; hidden?: boolean }[];
    expect(rows.some((r) => r.kind === "req" && r.tool === "claude" && r.agent === "e2e-agent-1")).toBe(true);
    expect(rows.some((r) => r.kind === "res" && r.status === 429 && r.hidden)).toBe(true);
  }, 120_000);

  /** The first Codex test needs no socket: the real binary honours the proxy, trusts the CA and talks HTTP/1.1 through it. */
  it("Codex trusts the recorder's CA and its requests reach the provider through the recorder", async () => {
    stub.requests.length = 0;
    const jwt = (claims: Record<string, unknown>) => `${Buffer.from('{"alg":"none","typ":"JWT"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
    const exp = Math.floor(Date.now() / 1000) + 86_400;
    const claims = { exp, iat: exp - 3600, email: "a@example.com", "https://api.openai.com/auth": { chatgpt_account_id: "acct-a-chatgpt", chatgpt_plan_type: "plus", chatgpt_user_id: "user-a" } };
    const codexHome = join(root, "codex-home");
    await mkdir(codexHome, { recursive: true });
    await writeFile(join(codexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: null, tokens: { id_token: jwt(claims), access_token: jwt(claims), refresh_token: "fake-refresh", account_id: "acct-a-chatgpt" }, last_refresh: new Date().toISOString() }), { mode: 0o600 });
    stub.onHttp = () => ({ status: 200, headers: { "content-type": "application/json" }, body: "{}" });
    const codex = await findCliBinary("codex", { ...process.env, PATH }, resolvePaths());
    expect(codex).toBeTruthy();
    const env = { HOME: join(root, "codex-user"), CODEX_HOME: codexHome, ...recorderEnv("codex", { dir, port: identity.port, home: HOME }) };
    await mkdir(env.HOME, { recursive: true });
    await runTool(codex!, ["exec", "--skip-git-repo-check", "say hello"], env, 60_000);
    const urls = stub.requests.map((r) => r.url.split("?")[0]);
    console.log(`codex requests through the recorder: ${urls.length}`);
    expect(urls).toContain("/backend-api/codex/models");
    expect(urls).toContain("/backend-api/wham/accounts/check");
    const rows = readQueueFiles(service.paths.data) as { kind: string; tool?: string; host?: string; agent?: string | null; pid?: number | null }[];
    // A native session has no agent token: it is named by the process that opened the connection.
    const mine = rows.filter((r) => r.kind === "req" && r.tool === "codex" && r.host === "chatgpt.com") ;
    expect(mine.length).toBeGreaterThan(0);
    expect(mine[0]!.agent).toBeNull();
    expect(typeof mine[0]!.pid).toBe("number");
  }, 120_000);

  it("Codex through the recorder, real binary: the quota frame is dropped, the socket closes, and Codex opens the next one on the next account", async () => {
    stub.upgrades.length = 0;
    stub.requests.length = 0;
    moves.length = 0;
    // The answer of `wham/accounts/check` is a real one (tests/fixtures), with the account ids replaced. As at the provider, it
    // lists only the account that owns the token it was asked with.
    const fixture = JSON.parse(await readFile(join(__dirname, "..", "fixtures", "codex-accounts-check.json"), "utf8")) as { accounts: Record<string, unknown>[] };
    const entry = (id: string) => JSON.parse(JSON.stringify(fixture.accounts[0]).replaceAll("__ACCOUNT_ID__", id)) as Record<string, unknown>;
    const accountsCheckFor = (authorization: unknown) => {
      const id = String(authorization).includes("fake-codex-token-B") ? "acct-b-chatgpt" : "acct-a-chatgpt";
      return { accounts: [entry(id)], default_account_id: id, account_ordering: [id] };
    };
    const jwt = (claims: Record<string, unknown>) => `${Buffer.from('{"alg":"none","typ":"JWT"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.unsigned`;
    const exp = Math.floor(Date.now() / 1000) + 86_400;
    const claims = { exp, iat: exp - 3600, email: "a@example.invalid", "https://api.openai.com/auth": { chatgpt_account_id: "acct-a-chatgpt", chatgpt_plan_type: "plus", chatgpt_user_id: "user-a" } };
    const codexHome = join(root, "codex-home-ws");
    await mkdir(codexHome, { recursive: true });
    await writeFile(join(codexHome, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: { id_token: jwt(claims), access_token: jwt(claims), refresh_token: "", account_id: "acct-a-chatgpt" }, last_refresh: new Date().toISOString() }), { mode: 0o600 });
    const quotaFrame = { type: "error", status_code: 429, error: { type: "usage_limit_reached", message: "The usage limit has been reached", plan_type: "plus", resets_at: exp, resets_in_seconds: 3600 } };
    const answer = [
      { type: "response.created", response: { id: "resp_1" } },
      { type: "response.output_item.added", output_index: 0, item: { type: "message", role: "assistant", id: "m1", content: [] } },
      { type: "response.output_item.done", output_index: 0, item: { type: "message", role: "assistant", id: "m1", content: [{ type: "output_text", text: "hello from the second account" }] } },
      { type: "response.completed", response: { id: "resp_1", usage: { input_tokens: 1, output_tokens: 3, total_tokens: 4 } } },
    ];
    stub.onWs = (ws, req) => {
      ws.on("message", () => {
        if (req.headers["chatgpt-account-id"] === "acct-a-chatgpt") ws.send(JSON.stringify(quotaFrame));
        else for (const frame of answer) ws.send(JSON.stringify(frame));
      });
    };
    stub.onHttp = (r) => ({ status: 200, headers: { "content-type": "application/json" }, body: r.url.includes("/accounts/check") ? JSON.stringify(accountsCheckFor(r.headers.authorization)) : r.url.includes("/codex/models") ? '{"models":[]}' : "{}" });
    const codex = await findCliBinary("codex", { ...process.env, PATH }, resolvePaths());
    console.log(`codex binary: ${codex}`);
    const env = { HOME: join(root, "codex-user-ws"), CODEX_HOME: codexHome, ...recorderEnv("codex", { dir, port: identity.port, home: HOME }) };
    await mkdir(env.HOME, { recursive: true });
    const result = await runTool(codex!, ["exec", "--skip-git-repo-check", "say hello"], env, 90_000);
    const seen = stub.upgrades.map((u) => `${String(u.headers.authorization).includes("fake-codex-token-B") ? "B" : "A"}:${String(u.headers["chatgpt-account-id"])}`);
    console.log(`codex exit ${result.code}; sockets ${JSON.stringify(seen)}; moves ${moves.filter((m) => m.state === "exhausted").length}; requests ${stub.requests.length}`);
    expect(seen[0]).toBe("A:acct-a-chatgpt");
    expect(seen).toContain("B:acct-b-chatgpt");
    expect(moves.filter((m) => m.state === "exhausted")).toHaveLength(1);
    expect(result.out).toContain("hello from the second account");
    expect(result.out).not.toMatch(/usage limit/i);
    // A new Codex process (no routing cached from the first) while the move to B stands: its discovery is answered for A, the
    // account in its own auth file, and its model call still goes out as B.
    stub.upgrades.length = 0;
    stub.requests.length = 0;
    const again = await runTool(codex!, ["exec", "--skip-git-repo-check", "say hello"], env, 90_000);
    const discovery = stub.requests.filter((r) => r.url.includes("/accounts/check"));
    console.log(`second codex exit ${again.code}; discovery requests ${discovery.length}; sockets ${stub.upgrades.length}`);
    expect(discovery.length).toBeGreaterThan(0);
    for (const d of discovery) expect(d.headers.join("\n")).not.toContain("fake-codex-token-B");
    expect(again.out).not.toMatch(/routing discovery/i);
    expect(stub.upgrades.some((u) => String(u.headers.authorization).includes("fake-codex-token-B") && u.headers["chatgpt-account-id"] === "acct-b-chatgpt")).toBe(true);
    expect(again.out).toContain("hello from the second account");
  }, 240_000);

  it("with the service stopped a tool fails with a connection error and does not go to the provider directly", async () => {
    // A bypass would reach the real api.anthropic.com with a made-up token and come back as an authentication error.
    await service.stop();
    await removeIsolatedRecorder({ dir, identity: isolated, platform, home: HOME, log: () => {} });
    for (let i = 0; i < 40 && (await healthy(identity.port)); i++) await sleep(250);
    expect(await healthy(identity.port)).toBe(false);
    const home = join(root, "claude-home-down");
    await mkdir(home, { recursive: true });
    const env = { HOME: home, CLAUDE_CODE_OAUTH_TOKEN: "fake-oauth-token-A", ...recorderEnv("claude", { dir, port: identity.port, home: HOME }) };
    const claude = await findCliBinary("claude", { ...process.env, PATH }, resolvePaths());
    // Claude Code retries a connection error for a while, so the run is cut after 25 s (exit null). A direct call would
    // have come back within seconds, as an authentication error.
    const result = await runTool(claude!, ["-p", "say hello", "--output-format", "text"], env, 25_000);
    console.log(`claude with the recorder down: exit ${result.code}`);
    expect(result.code).not.toBe(0);
    expect(result.out).not.toMatch(/401|invalid.*(key|token)|authentication|unauthorized|hello/i);
    if (result.code !== null) expect(result.out).toMatch(/ECONNREFUSED|Unable to connect|connect/i);
  }, 60_000);
});
