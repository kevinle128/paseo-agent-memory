// The recorder: one local forward proxy per machine, run by the OS service manager (not by the plugin).
// Claude Code, Codex and agy reach it through HTTPS_PROXY. It decrypts only the provider hosts below with a local CA,
// forwards every byte unchanged, records each exchange to the disk queue, and tunnels every other host untouched.
// When a provider says "out of quota" it hides that error, asks the plugin for the next account, and sends the request
// again with only the account-bound fields changed. Usage: node recorder.mjs <config.json>
import { execFile } from "node:child_process";
import { randomBytes, createHash, createHmac, timingSafeEqual } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join } from "node:path";
import tls from "node:tls";
import { HttpParser, parseHeaders } from "./http-parser.mjs";
import { pidFromNetstat } from "./netstat.mjs";
import { createPki } from "./pki.mjs";
import { classifyHttp, classifyWsFrame, usageSignal } from "./quota.mjs";
import { openQueue } from "../server/recorder-queue.mjs";
import { carriesOldLogin, isOrgRefusal, newOlds, replyText, rewriteRequest } from "./rewrite.mjs";
import { WsDecoder } from "./ws.mjs";

const cfg = JSON.parse(readFileSync(process.argv[2], "utf8"));
const DIR = cfg.dir;
const BOOT = randomBytes(3).toString("hex");
const TOOL_OF_HOST = { "api.anthropic.com": "claude", "chatgpt.com": "codex", "daily-cloudcode-pa.googleapis.com": "agy", "cloudcode-pa.googleapis.com": "agy" };
/** The plugin's capability check talks to this name: the recorder answers it itself, no provider is called. */
const PROBE_HOST = "probe.agent-memory.invalid";
const OK_TO_REPORT_EVERY_MS = 60_000;
/** Only an answer to a model call says the account still has quota; a profile or usage call does not. */
const INFERENCE_PATH = { claude: /^\/v1\/messages(\?|$)/, codex: /^\/backend-api\/codex\/responses(\?|$)/, agy: /:(stream)?[gG]enerateContent(\?|$)/ };
const NO_ACCOUNT_BACKOFF_MS = 15_000;
/**
 * Codex asks this once per login, before any model call, and goes on only when the answer lists the account it holds
 * (the one in its own auth file). It is never moved to another account and never treated as a quota answer.
 */
const isRoutingDiscovery = (tool, path) => tool === "codex" && /^\/backend-api\/wham\/accounts\/check(\?|$)/.test(path);
/** A request body that the plugin's apply event can carry is small. */
const APPLIED_BODY_LIMIT = 4096;
/** How far an apply event's send time may be from now. A proof past it is refused, and one is accepted only once. */
const APPLIED_FRESH_MS = 30_000;
const HOLD_LIMIT = 1024 * 1024;
const KEEP_LIMIT = 64 * 1024 * 1024;
/** A provider error body is small; a larger 403 is not decoded. */
const ORG_REFUSED_BODY_LIMIT = 64 * 1024;
const MOVE_BUDGET_MS = 25_000;
const EMPTY = Buffer.alloc(0);
/** Tools whose request waits for the plugin when its access token has ended. Codex has its own refresh endpoint. */
const RENEWED_TOOLS = new Set(["claude", "agy"]);
/** The plugin waits up to MOVE_BUDGET_MS for Core; the call may take a little longer than that. */
const RENEW_CALL_MS = MOVE_BUDGET_MS + 5_000;
/** A token the plugin has judged is not asked about again for this long. */
const RENEW_RECHECK_MS = 30_000;

/** Lines of JSON about what happened. A request, a reply or a login never goes into a log line. */
const log = (ev, o = {}) => process.stdout.write(`${JSON.stringify({ t: Date.now(), ev, ...o })}\n`);

let pki;
let queue;
try {
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  pki = createPki(join(DIR, "ca"));
  queue = openQueue(DIR, { faultFile: cfg.queueFaultFile });
  for (const host of [...Object.keys(TOOL_OF_HOST), PROBE_HOST]) pki.leaf(host);
} catch (error) {
  // Fail closed: a recorder that cannot keep its CA key or its queue does not run.
  console.error(`recorder cannot start: ${error.code ?? String(error.message).split("\n")[0]}`);
  process.exit(1);
}

// Nothing leaves unrecorded. When a row cannot be written (a full disk, a lost permission) the recorder stops serving provider
// traffic: the exchange in hand is not forwarded, new provider connections get 503, and /healthz says why. It serves again
// at the first write that works; a plain tunnel to any other host is not affected.
let fault = null;
let lastRecovery = 0;
function appendRow(row) {
  try {
    const seq = queue.append(row);
    fault = null;
    return seq;
  } catch (error) {
    if (!fault) log("queue-fault", { code: error.code ?? "EIO" });
    fault = error.code ?? "EIO";
    return 0;
  }
}
// Looks at the disk without writing a row, and clears a fault with the first row that can be written.
function recover() {
  if (Date.now() - lastRecovery < 1000) return;
  lastRecovery = Date.now();
  try {
    queue.probe();
  } catch (error) {
    fault = error.code ?? "EIO";
    return;
  }
  if (fault) appendRow({ kind: "recovered" });
}

const contexts = new Map();
const contextFor = (host) => {
  const leaf = pki.leaf(host);
  const hit = contexts.get(host);
  if (hit?.leaf === leaf) return hit.ctx;
  const ctx = tls.createSecureContext(leaf);
  contexts.set(host, { leaf, ctx });
  return ctx;
};

/** Not a secret: a digest of a folder path. */
const recorderTag = (dir) => createHash("sha256").update(dir).digest("hex").slice(0, 16);
const fingerprint = (value) => (value ? createHash("sha256").update(value).digest("hex").slice(0, 12) : null);
const headersOfHead = (raw) => {
  const end = raw.indexOf("\r\n\r\n");
  return parseHeaders((end < 0 ? raw : raw.subarray(0, end)).toString("latin1").split("\r\n").slice(1));
};

// ---------------------------------------------------------------------------------------------------
// The plugin. It sends `quota` and `assign` to Core, applies `use`, and answers with the new login.

function bridgeCall(body, timeoutMs) {
  return new Promise((resolve) => {
    let file;
    try {
      file = readFileSync(cfg.bridgeFile, "utf8");
    } catch {
      return resolve({ ok: false, reason: "no_bridge" });
    }
    const port = /^port=(\d+)/m.exec(file)?.[1];
    const token = /^token=(\S+)/m.exec(file)?.[1];
    if (!port || !token) return resolve({ ok: false, reason: "no_bridge" });
    const payload = JSON.stringify(body);
    const req = http.request(
      { host: "127.0.0.1", port: Number(port), path: "/recorder/quota", method: "POST", timeout: timeoutMs, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload), "x-pam-token": token } },
      (res) => {
        const parts = [];
        res.on("data", (c) => parts.push(c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(parts).toString("utf8")));
          } catch {
            resolve({ ok: false, reason: "bad_reply" });
          }
        });
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve({ ok: false, reason: "bridge_error" }));
    req.end(payload);
  });
}

/**
 * A request whose access token ended is held until the plugin has a new login from Core; the new token then replaces the
 * old one in the request, and later requests of the same tool that still carry the old token get the same swap (through
 * `moves`). Returns a promise to wait for, or null when this token needs no question. A token is never logged or stored
 * beyond this process's memory.
 */
const renewSeen = {};
const renewing = {};
function renewalOf(tool, auth) {
  if (!RENEWED_TOOLS.has(tool) || !cfg.bridgeFile || !/^Bearer \S/i.test(auth ?? "")) return null;
  const seen = renewSeen[tool];
  if (seen?.auth === auth && Date.now() - seen.at < RENEW_RECHECK_MS) return null;
  if (renewing[tool]?.auth === auth) return renewing[tool].promise;
  // The account this login is known to belong to: only one this recorder put on the wire. `lastAccount` is not proof, as an
  // apply event may still be on its way; a login of unknown owner stays unknown and the plugin resolves it to the applied one.
  const owner = wireAccounts[tool]?.get(auth);
  const promise = (async () => {
    const reply = await bridgeCall({ tool, state: "renew", authorization: auth }, RENEW_CALL_MS);
    renewSeen[tool] = { auth, at: Date.now() };
    const next = reply?.ok ? reply.to?.authorization : null;
    if (!next || next === auth) return;
    const st = (moves[tool] ??= { olds: newOlds(), to: null });
    st.olds.auth.add(auth);
    if (st.to?.authorization) st.olds.auth.add(st.to.authorization);
    st.olds.auth.delete(next);
    st.to = { ...(st.to ?? {}), authorization: next };
    // A quota answer to a request sent with the renewed login is about the same account, also after the move is dropped.
    rememberWireAccount(tool, next, owner);
    renewSeen[tool] = { auth: next, at: Date.now() };
    log("renewed", { tool });
  })()
    .catch(() => undefined)
    .finally(() => {
      if (renewing[tool]?.promise === promise) delete renewing[tool];
    });
  renewing[tool] = { auth, promise };
  return promise;
}

/** Per tool: the logins the tool must no longer use, and the account its requests move to. Memory only. */
const moves = {};
const lastAccount = {};
const inflight = {};
const noAccountUntil = {};
const lastOk = {};
const lastRejected = {};
/**
 * Per tool: the account of each login this recorder put on the wire in a move. A socket opened during a move keeps that
 * login after the move is dropped, and a quota answer on it is about that account, not the one applied now.
 */
const wireAccounts = {};
const WIRE_ACCOUNTS_LIMIT = 16;
function rememberWireAccount(tool, auth, account) {
  if (!auth || !account) return;
  const m = (wireAccounts[tool] ??= new Map());
  m.delete(auth);
  m.set(auth, account);
  if (m.size > WIRE_ACCOUNTS_LIMIT) m.delete(m.keys().next().value);
}

async function ensureMove(tool, ctx) {
  const st = moves[tool];
  // A reply about a login we already moved off (it left before the move): no new question.
  if (st && ctx.auth && st.olds.auth.has(ctx.auth)) return { ok: true };
  if (inflight[tool]) return inflight[tool];
  if ((noAccountUntil[tool] ?? 0) > Date.now()) return { ok: false };
  // Only a login whose account this recorder confirmed (a move or a sync put it on the wire) is known to be that account's.
  // Any other, a renewed login of unknown owner included, is resolved by the plugin to the account applied to the tool.
  const wireAccount = ctx.auth ? wireAccounts[tool]?.get(ctx.auth) : undefined;
  inflight[tool] = (async () => {
    const reply = await bridgeCall({ tool, state: "exhausted", reset_at: ctx.resetAt, observed_at: Date.now(), ...(wireAccount ? { account: wireAccount } : {}) }, MOVE_BUDGET_MS);
    // The plugin may name the account that just ran out (nothing else has quota): that is no move.
    if (!reply?.ok || !reply.to?.authorization || reply.to.authorization === ctx.auth) {
      noAccountUntil[tool] = Date.now() + NO_ACCOUNT_BACKOFF_MS;
      log("move-none", { tool, reason: String(reply?.reason ?? "none").slice(0, 40) });
      return { ok: false };
    }
    const next = (moves[tool] ??= { olds: newOlds(), to: null });
    const add = (set, v) => v && set.add(v);
    add(next.olds.auth, ctx.auth);
    add(next.olds.accountIds, ctx.accountId);
    if (next.to) {
      add(next.olds.auth, next.to.authorization);
      add(next.olds.accountIds, next.to.accountId);
      add(next.olds.projects, next.to.project);
    }
    add(next.olds.projects, reply.from?.project);
    next.olds.auth.delete(reply.to.authorization);
    next.to = { authorization: reply.to.authorization, accountId: reply.to.accountId, project: reply.to.project };
    const before = lastAccount[tool] ?? null;
    lastAccount[tool] = reply.account ?? null;
    rememberWireAccount(tool, next.to.authorization, lastAccount[tool]);
    appendRow({ kind: "move", tool, from: before, to: lastAccount[tool], reset_at: ctx.resetAt });
    log("move", { tool });
    return { ok: true };
  })().finally(() => {
    delete inflight[tool];
  });
  return inflight[tool];
}

/** A reply that was served says the account still has quota; Core clears an `exhausted` mark with it. At most once a minute. */
function reportOk(tool) {
  if (!cfg.bridgeFile || Date.now() - (lastOk[tool] ?? 0) < OK_TO_REPORT_EVERY_MS) return;
  lastOk[tool] = Date.now();
  void bridgeCall({ tool, state: "ok", observed_at: Date.now() }, 5000).then((r) => {
    if (!r?.account) return;
    syncMove(tool, r);
    lastAccount[tool] = r.account;
  });
}

/**
 * The provider refused the access token this request carried (`unauthorized`: 401, `org-refused`: 403 for an organisation
 * that is not allowed). The plugin decides whether that login is the applied pool account's and tells Core, which checks
 * the token itself. Fire and forget; the reply to the client is unchanged. The header goes only to the local plugin,
 * once a minute per login.
 */
function reportRejected(tool, authorization, reason) {
  if (!cfg.bridgeFile || !/^Bearer \S/i.test(authorization ?? "")) return;
  const key = fingerprint(authorization);
  if (Date.now() - (lastRejected[`${tool}:${key}`] ?? 0) < OK_TO_REPORT_EVERY_MS) return;
  lastRejected[`${tool}:${key}`] = Date.now();
  void bridgeCall({ tool, state: "rejected", authorization, reason }, 5000);
}

/** The plugin's applied account is the truth: a move to another account is dropped, a refreshed token replaces the old one. */
function syncMove(tool, reply) {
  const st = moves[tool];
  if (!st) return;
  if (lastAccount[tool] && reply.account !== lastAccount[tool]) {
    delete moves[tool];
    return;
  }
  const now = reply.to;
  if (!now?.authorization || !st.to || now.authorization === st.to.authorization) return;
  if (st.to.authorization) st.olds.auth.add(st.to.authorization);
  st.olds.auth.delete(now.authorization);
  st.to = { authorization: now.authorization, accountId: now.accountId ?? st.to.accountId, project: now.project ?? st.to.project };
  rememberWireAccount(tool, now.authorization, reply.account);
}

/**
 * The plugin applied an account to a tool's store (an owner's choice, Core's order, or the answer to our own move).
 * A move to a different account is then stale: the tool will send the applied login and it must not be moved off it.
 * A move in flight is waited for first: its own apply produces this event too, and its reply may still install the move,
 * so only the settled `lastAccount` can say whether the event is about a different account.
 */
async function onAppliedEvent(tool, account, at) {
  while (inflight[tool]) await inflight[tool].catch(() => undefined);
  // A later apply arrived while this one waited: it is the one in the tool's store.
  if (appliedLatest[tool] !== at) return;
  const stale = moves[tool] && lastAccount[tool] !== account;
  // The applied account names the tool's own login from now on, with or without a move to drop.
  lastAccount[tool] = account;
  if (!stale) return;
  delete moves[tool];
  delete renewSeen[tool];
  log("move-dropped", { tool });
}

// ---------------------------------------------------------------------------------------------------
// Who is calling. A Paseo session puts its agent token in the proxy user name; a native session has none, and the
// client process is found from its local port.

const agentOf = (header) => {
  const m = /^Basic\s+(\S+)/i.exec(header ?? "");
  if (!m) return null;
  const user = Buffer.from(m[1], "base64").toString("utf8").split(":")[0];
  return /^[A-Za-z0-9._:-]{1,128}$/.test(user) ? user : null;
};

// lsof lives in /usr/sbin on macOS, which a service's short PATH does not have.
const LSOF = ["/usr/sbin/lsof", "/usr/bin/lsof", "lsof"];

function pidOfPort(port, which = 0) {
  return new Promise((resolve) => {
    if (process.platform === "win32") {
      return execFile("netstat.exe", ["-ano", "-p", "tcp"], { timeout: 1500, windowsHide: true, maxBuffer: 8 << 20 }, (error, stdout) => {
        resolve(error ? null : pidFromNetstat(stdout, port, server.address()?.port, process.pid));
      });
    }
    if (which >= LSOF.length) return resolve(null);
    execFile(LSOF[which], ["-nP", `-iTCP:${port}`, "-sTCP:ESTABLISHED", "-Fp"], { timeout: 1500 }, (error, stdout) => {
      if (error?.code === "ENOENT") return resolve(pidOfPort(port, which + 1));
      if (error && !stdout) return resolve(null);
      const pids = [...String(stdout).matchAll(/^p(\d+)$/gm)].map((m) => Number(m[1])).filter((p) => p !== process.pid);
      resolve(pids[0] ?? null);
    });
  });
}

// ---------------------------------------------------------------------------------------------------
// One decrypted connection between a tool and a provider host.

let counter = 0;
let captured = 0;

function handle(cli, host, agent, pid) {
  const tool = TOOL_OF_HOST[host];
  const upstream = cfg.upstreams?.[host];
  const dial = () =>
    tls.connect(
      upstream
        ? { host: upstream.host, port: upstream.port, servername: host, ca: upstream.ca, ALPNProtocols: ["http/1.1"] }
        : { host, port: 443, servername: host, ALPNProtocols: ["http/1.1"] },
    );
  // Replaced by a new connection when the provider closed this one while a quota move waited for the plugin.
  let up = dial();
  const conn = { mode: "http", pending: [], reqP: new HttpParser("request"), resP: new HttpParser("response"), interim: false, sdec: null, cdec: null };

  const send = (dst, src, data) => {
    if (dst.destroyed || !data.length) return;
    if (!dst.write(data)) {
      src.pause();
      dst.once("drain", () => src.resume());
    }
  };
  // Test only (`captureDir` in the config, never set by the plugin): the bytes of each direction as this side saw them,
  // for a byte comparison against a second capture at the provider. The files hold secrets and are the test's to delete.
  const capId = cfg.captureDir ? `${BOOT}-${++captured}` : null;
  const cap = (dir, data) => {
    if (capId) appendFileSync(join(cfg.captureDir, `${capId}.${dir}`), data, { mode: 0o600 });
  };
  if (capId) writeFileSync(join(cfg.captureDir, `${capId}.host`), host, { mode: 0o600 });
  const toUp = (data) => send(up, cli, data);
  const toCli = (data) => (cap("s2c", data), send(cli, up, data));

  const abort = () => {
    cli.destroy();
    up.destroy();
  };
  // Written at once, before anything later can happen to the process: a request killed in flight is a row without a reply.
  // A row that cannot be written ends the connection; the caller must not forward what the row is about.
  const rec = (row, withWho = true) => {
    if (appendRow({ ...row, ...(withWho ? { tool, host, agent, pid } : {}) })) return true;
    abort();
    return false;
  };

  // ----- client to provider
  let wsFrames = Promise.resolve();
  cli.on("data", (chunk) => {
    cap("c2s", chunk);
    if (conn.mode === "ws") {
      // The rows of a message are recorded when its last frame is in, then that frame is forwarded as it came (earlier
      // frames of the message are already on their way); a row that cannot be written ends the connection.
      wsFrames = wsFrames.then(async () => {
        for (const f of await conn.cdec.feed(chunk)) {
          if (!recWs(f, "c2s")) return;
          toUp(f.raw);
        }
      });
      return;
    }
    for (const ev of conn.reqP.feed(chunk)) {
      if (ev.t === "head") onReqHead(ev);
      else if (ev.t === "body") onReqBody(ev.data);
      else if (ev.t === "end") onReqEnd();
      else if (ev.t === "raw") toUp(ev.data);
    }
  });

  function onReqHead(ev) {
    const watched = tool === "codex" ? /^\/backend-api\/(codex|wham)\//.test(ev.path) : true;
    const exempt = isRoutingDiscovery(tool, ev.path);
    const x = { ex: `${BOOT}-${++counter}`, watched, exempt, tool, path: ev.path, auth: ev.headers.authorization, upgrade: /websocket/i.test(ev.headers.upgrade ?? ""), raws: [], size: 0, truncated: false, hold: null, retried: false, res: null, wire: ev.headers };
    conn.pending.push(x);
    conn.curReq = x;
    // The disk is proved writable before the first byte of the request goes on.
    if (watched && !rec({ kind: "open", ex: x.ex })) return;
    let head = ev.raw;
    const st = moves[tool];
    const movedAway = watched && !exempt && st?.to && carriesOldLogin(ev.headers, st.olds);
    // The token this request would carry after a move; the plugin is asked about that one.
    const renewal = watched ? renewalOf(tool, movedAway ? st.to.authorization : ev.headers.authorization) : null;
    if (renewal) x.hold = [ev.raw];
    else if (movedAway) {
      const bodyFollows = Number(ev.headers["content-length"]) > 0 || /chunked/i.test(ev.headers["transfer-encoding"] ?? "");
      if (tool === "agy" && st.to.project && st.olds.projects.size && bodyFollows) x.hold = [ev.raw];
      else head = rewriteRequest(ev.raw, st.olds, st.to);
    }
    if (renewal) x.renew = renewal;
    if (!x.hold) {
      x.wire = headersOfHead(head);
      keep(x, head);
      toUp(head);
    }
  }
  function keep(x, data) {
    x.size += data.length;
    if (x.size > KEEP_LIMIT) {
      x.truncated = true;
      x.raws = [];
    } else if (!x.truncated) x.raws.push(data);
  }
  function onReqBody(data) {
    const x = conn.curReq;
    if (!x) return toUp(data);
    if (x.hold) return void x.hold.push(data);
    keep(x, data);
    toUp(data);
  }
  function onReqEnd() {
    const x = conn.curReq;
    if (!x) return;
    conn.curReq = null;
    if (!x.hold) return finishRequest(x);
    // The request waits for the plugin when its token ended. The client sends the next request only after the reply.
    const held = Buffer.concat(x.hold);
    x.hold = null;
    (x.renew ?? Promise.resolve()).then(() => {
      const st = moves[tool];
      const whole = st?.to && !x.exempt ? rewriteRequest(held, st.olds, st.to) : held;
      x.wire = headersOfHead(whole);
      keep(x, whole);
      toUp(whole);
      finishRequest(x);
    });
  }
  // A request that kept a login the recorder moves off went out as that old account, whose name the recorder does not know.
  const accountOf = (x) => (x.exempt && moves[tool] && carriesOldLogin(x.wire, moves[tool].olds) ? null : (lastAccount[tool] ?? null));
  function finishRequest(x) {
    if (x.watched) rec({ kind: "req", ex: x.ex, login: fingerprint(x.wire.authorization), account: accountOf(x), raw: Buffer.concat(x.raws).toString("base64"), ...(x.truncated ? { truncated: true } : {}) }, true);
  }

  // ----- provider to client. One at a time, so a reply that waits for the plugin keeps its order.
  let chain = Promise.resolve();
  // A connection that was replaced no longer speaks for the exchange: its late events are ignored.
  const wireUp = (u) => {
    u.on("data", (d) => {
      if (u !== up) return;
      chain = chain.then(() => onUp(d)).catch((e) => log("error", { err: String(e?.code ?? e?.message ?? e).slice(0, 60) }));
    });
    u.on("close", () => {
      chain = chain
        .then(async () => {
          if (u !== up) return;
          if (conn.mode === "http") for (const ev of conn.resP.finish()) await onResEvent(ev);
        })
        .catch(() => undefined)
        .then(() => {
          if (u !== up) return;
          if (!cli.destroyed) cli.end();
          setTimeout(() => cli.destroy(), 2000).unref();
        });
    });
    u.on("error", (e) => {
      if (u !== up) return;
      log("upstream-error", { host, err: e.code ?? "error" });
      // While a quota move waits, the reply it holds can still be sent, or the request resent on a new connection.
      if (conn.moving) return;
      cli.destroy();
    });
  };
  wireUp(up);

  async function onUp(d) {
    if (conn.mode === "ws") return onWsUp(d);
    for (const ev of conn.resP.feed(d)) await onResEvent(ev);
  }

  async function onResEvent(ev) {
    if (ev.t === "raw") return conn.mode === "ws" ? onWsUp(ev.data) : toCli(ev.data);
    const x = conn.pending[0];
    if (ev.t === "head") {
      if (ev.status === 101 && x?.upgrade) return startWs(x, ev);
      if (ev.interim) {
        conn.interim = true;
        return toCli(ev.raw);
      }
      if (!x) {
        conn.orphan = true;
        return toCli(ev.raw);
      }
      x.res = { status: ev.status, headers: ev.headers, chunks: [ev.raw], size: ev.raw.length, held: false, truncated: false };
      if (x.watched && !x.exempt && ev.status === 429 && !x.retried && cfg.bridgeFile) x.res.held = true;
      else toCli(ev.raw);
      return;
    }
    if (ev.t === "body") {
      if (conn.orphan || !x?.res) return toCli(ev.data);
      const r = x.res;
      r.size += ev.data.length;
      if (r.size <= KEEP_LIMIT) r.chunks.push(ev.data);
      else r.truncated = true;
      if (r.held && r.size > HOLD_LIMIT) {
        // Too large to be a quota notice: let it through.
        r.held = false;
        for (const c of r.chunks) toCli(c);
      } else if (!r.held) toCli(ev.data);
      return;
    }
    if (ev.t === "end") {
      if (conn.interim) {
        conn.interim = false;
        return;
      }
      if (conn.orphan) {
        conn.orphan = false;
        return;
      }
      if (x?.res) await finishReply(x);
    }
  }

  const recordRes = (x, extra = {}) => {
    const raw = Buffer.concat(x.res.chunks);
    rec({ kind: "res", ex: x.ex, status: x.res.status, raw: raw.toString("base64"), ...(x.res.truncated ? { truncated: true } : {}), ...extra });
  };

  /** A small Claude 403 whose decoded body is the provider's `oauth_org_not_allowed` error. A body that is cut off, too large or not JSON is not. */
  function orgRefused(r) {
    if (tool !== "claude" || r.truncated || r.size > ORG_REFUSED_BODY_LIMIT) return false;
    const raw = Buffer.concat(r.chunks);
    return isOrgRefusal(r.headers, raw.subarray(raw.indexOf("\r\n\r\n") + 4));
  }

  async function finishReply(x) {
    const r = x.res;
    if (r.held) {
      const raw = Buffer.concat(r.chunks);
      const text = replyText(r.headers, raw.subarray(raw.indexOf("\r\n\r\n") + 4));
      const verdict = classifyHttp(tool, { status: r.status, headers: r.headers, body: text }, Date.now());
      if (verdict.kind === "quota") {
        const wire = x.wire;
        conn.moving = true;
        const moved = await ensureMove(tool, { auth: wire.authorization, accountId: wire["chatgpt-account-id"], resetAt: verdict.resetAt }).finally(() => {
          conn.moving = false;
        });
        // The plugin may have applied another account while this move waited; the move is then gone and the answer is the
        // provider's own.
        const st = moves[tool];
        if (moved.ok && st && !x.truncated && !x.exempt) {
          recordRes(x, { hidden: true });
          const again = rewriteRequest(Buffer.concat(x.raws), st.olds, st.to);
          x.retried = true;
          x.res = null;
          x.wire = headersOfHead(again);
          x.raws = [again];
          rec({ kind: "req", ex: x.ex, retry: true, login: fingerprint(x.wire.authorization), account: lastAccount[tool] ?? null, raw: again.toString("base64") }, true);
          // The provider may have closed the connection while the plugin was asked (its answer said `Connection: close`).
          if (up.destroyed || !up.writable || /close/i.test(r.headers.connection ?? "")) {
            const old = up;
            up = dial();
            wireUp(up);
            conn.resP = new HttpParser("response");
            old.destroy();
          }
          toUp(again);
          return;
        }
      }
      toCli(raw);
    }
    recordRes(x);
    if (x.watched && !x.exempt && r.status === 401) reportRejected(tool, x.wire.authorization, "unauthorized");
    else if (x.watched && !x.exempt && r.status === 403 && orgRefused(r)) reportRejected(tool, x.wire.authorization, "org-refused");
    if (x.watched && r.status < 300 && INFERENCE_PATH[tool].test(x.path) && (tool !== "claude" || usageSignal(tool, r.headers))) reportOk(tool);
    conn.pending.shift();
  }

  // ----- WebSocket
  function startWs(x, ev) {
    conn.mode = "ws";
    conn.wsEx = x.ex;
    const ext = ev.headers["sec-websocket-extensions"] ?? "";
    const deflate = /permessage-deflate/i.test(ext);
    conn.sdec = new WsDecoder({ deflate, noTakeover: /server_no_context_takeover/i.test(ext) });
    conn.cdec = new WsDecoder({ deflate, noTakeover: /client_no_context_takeover/i.test(ext) });
    conn.pending.shift();
    conn.wireOf = x.wire;
    if (rec({ kind: "ws-open", ex: x.ex, login: fingerprint(x.wire.authorization), account: lastAccount[tool] ?? null, req: Buffer.concat(x.raws).toString("base64"), res: ev.raw.toString("base64") }, true)) toCli(ev.raw);
  }

  // One row per whole message, decoded; the raw frames of a message that could not be inflated.
  function recWs(f, dir, extra = {}) {
    if (f.failed) log("ws-undecoded", { ex: conn.wsEx, dir });
    for (const r of f.rows) {
      // A message has no size limit on the wire; the queue keeps the first KEEP_LIMIT bytes of it, as it does of an HTTP body.
      const keep = (buf) => ({ raw: buf.subarray(0, KEEP_LIMIT).toString("base64"), ...(buf.length > KEEP_LIMIT ? { truncated: true } : {}) });
      const row = r.undecoded ? { kind: "ws-frame", ex: conn.wsEx, dir, undecoded: true, ...keep(r.raw), ...extra } : { kind: "ws-msg", ex: conn.wsEx, dir, op: r.op, ...keep(r.data), ...extra };
      if (!rec(row)) return false;
    }
    return true;
  }

  async function onWsUp(d) {
    for (const f of await conn.sdec.feed(d)) {
      const msg = f.rows[0];
      if (msg?.op === 1 && !f.late) {
        const v = classifyWsFrame(msg.data.toString(), Date.now());
        if (v.kind === "ok") reportOk(tool);
        if (v.kind === "quota") {
          const moved = await ensureMove(tool, { auth: conn.wireOf.authorization, accountId: conn.wireOf["chatgpt-account-id"], resetAt: v.resetAt });
          if (moved.ok) {
            // Not passed on. The tool sees its socket close, sends the whole history on a new socket, and that
            // socket opens with the new account.
            recWs(f, "s2c", { hidden: true });
            cli.destroy();
            up.destroy();
            return;
          }
        }
      }
      if (!recWs(f, "s2c")) return;
      toCli(f.raw);
    }
  }

  // ----- ends
  cli.on("close", () => up.destroy());
  cli.on("error", () => up.destroy());
}

// ---------------------------------------------------------------------------------------------------
// The listener

// The plugin's capability check runs each real tool against this host. The hits tell which request reached it, and whether
// a WebSocket upgrade did, so the check shows that the tool uses the proxy and trusts the CA. No provider is called.
const probeHits = [];
const noteProbe = (req, upgrade) => {
  probeHits.push({ t: Date.now(), path: String(req.url).split("?")[0].slice(0, 80), ua: String(req.headers["user-agent"] ?? "").slice(0, 80), upgrade });
  if (probeHits.length > 100) probeHits.shift();
};
// Codex asks `wham/accounts/check` before it opens its socket, and goes on only when the answer lists the account it holds.
const PROBE_ACCOUNT = "probe-account";
const probeAccounts = { accounts: [{ id: PROBE_ACCOUNT, account_user_role: "account-owner", structure: "personal", plan_type: "plus", is_zdr: false, can_access_with_session: true, enable_account_switching: false, is_deactivated: false, workspace_backend_origin: "NO_CONSTRAINT", account_routing_override: "NO_CONSTRAINT" }], default_account_id: PROBE_ACCOUNT, account_ordering: [PROBE_ACCOUNT] };
const probe = http.createServer((req, res) => {
  noteProbe(req, false);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(String(req.url).includes("/accounts/check") ? probeAccounts : { probe: "ok", httpVersion: req.httpVersion }));
});
probe.on("upgrade", (req, socket) => {
  noteProbe(req, true);
  socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
});

const server = http.createServer((req, res) => {
  if (req.method === "GET" && req.url === "/healthz") {
    recover();
    // The tag names this recorder's data folder, so the plugin can tell its own recorder from any other listener on the port.
    res.writeHead(fault ? 503 : 200, { "content-type": "text/plain", "x-pam-recorder": recorderTag(DIR) });
    return res.end(fault ? `queue_unwritable ${fault}` : "ok");
  }
  if (req.method === "GET" && req.url === "/probe-hits") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ hits: probeHits }));
  }
  if (req.method === "POST" && req.url === "/applied") return onAppliedRoute(req, res);
  res.writeHead(404).end();
});

/**
 * The plugin tells the recorder which account it just applied to a tool. The proof is derived from the quota bridge's
 * secret, never the secret itself: whatever listens on the fixed port must not learn the plugin's endpoint token. It
 * signs the exact body and its send time, so a proof captured by such a listener cannot carry another event, expires
 * after `APPLIED_FRESH_MS`, and is accepted only once.
 */
const appliedProof = (token, at, body) => createHmac("sha256", token).update(`recorder-applied\n${at}\n${body}`).digest("hex");
/** Accepted proofs until their send time leaves the window. */
const appliedSeen = new Map();
/** Per tool: the send time of the newest accepted apply event. The plugin posts them without waiting, so they can arrive out of order. */
const appliedLatest = {};
function onAppliedRoute(req, res) {
  const parts = [];
  let size = 0;
  req.on("data", (c) => {
    size += c.length;
    if (size > APPLIED_BODY_LIMIT) req.destroy();
    else parts.push(c);
  });
  req.on("end", () => {
    const raw = Buffer.concat(parts).toString("utf8");
    const sent = String(req.headers["x-pam-applied"] ?? "");
    const atText = String(req.headers["x-pam-applied-at"] ?? "");
    const at = /^\d{1,16}$/.test(atText) ? Number(atText) : NaN;
    let known = "";
    try {
      known = /^token=(\S+)/m.exec(readFileSync(cfg.bridgeFile ?? "", "utf8"))?.[1] ?? "";
    } catch {
      // No bridge file: nobody can prove who they are.
    }
    const now = Date.now();
    for (const [p, t] of appliedSeen) if (now - t > APPLIED_FRESH_MS) appliedSeen.delete(p);
    const want = Buffer.from(known && Number.isFinite(at) ? appliedProof(known, at, raw) : "");
    const got = Buffer.from(sent);
    if (!want.length || got.length !== want.length || !timingSafeEqual(got, want)) return void res.writeHead(401).end();
    if (Math.abs(now - at) > APPLIED_FRESH_MS || appliedSeen.has(sent)) return void res.writeHead(401).end();
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return void res.writeHead(400).end();
    }
    const { tool, account } = body ?? {};
    if (!Object.values(TOOL_OF_HOST).includes(tool) || typeof account !== "string" || !account || account.length > 256) return void res.writeHead(400).end();
    appliedSeen.set(sent, at);
    // Answered at once: the plugin must not wait for a move in flight, because that move waits for the plugin.
    res.writeHead(204).end();
    // An event older than one already accepted for the tool names an account that is no longer applied.
    if (at < (appliedLatest[tool] ?? 0)) return void log("applied-stale", { tool });
    appliedLatest[tool] = at;
    void onAppliedEvent(tool, account, at);
  });
}

server.on("connect", async (req, sock, head) => {
  sock.on("error", () => {});
  const target = String(req.url ?? "");
  // `host:port`, `host` (443), `[v6]:port` or `[v6]`. Anything else, or a port outside 1..65535, is refused here:
  // `net.connect` would throw on a bad port inside this async listener.
  const bracket = target.startsWith("[") ? target.indexOf("]") : -1;
  const colon = target.lastIndexOf(":");
  const hasPort = colon > bracket && (bracket < 0 || colon === bracket + 1);
  const rawHost = hasPort ? target.slice(0, colon) : target;
  const host = bracket >= 0 ? rawHost.slice(1, bracket) : rawHost;
  const portText = hasPort ? target.slice(colon + 1) : "443";
  const port = /^\d{1,5}$/.test(portText) ? Number(portText) : 0;
  if (!host || (bracket >= 0 ? rawHost.length !== bracket + 1 : target.startsWith("[") || host.includes(":")) || port < 1 || port > 65535) {
    sock.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    return;
  }
  const intercept = port === 443 && (host in TOOL_OF_HOST || host === PROBE_HOST);
  if (intercept && host !== PROBE_HOST) {
    recover();
    if (fault) {
      sock.end("HTTP/1.1 503 Service Unavailable\r\n\r\n");
      return;
    }
  }
  if (intercept) {
    const agent = agentOf(req.headers["proxy-authorization"]);
    // A native session is named by its process id. The answer comes before the tunnel opens, so even the first
    // exchange of a connection has it (a slow lookup gives null after 400 ms).
    const pid = agent || host === PROBE_HOST ? null : await Promise.race([pidOfPort(sock.remotePort), new Promise((r) => setTimeout(() => r(null), 400))]);
    sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) sock.unshift(head);
    const cli = new tls.TLSSocket(sock, { isServer: true, secureContext: contextFor(host), ALPNProtocols: ["http/1.1"] });
    cli.on("error", () => cli.destroy());
    if (host === PROBE_HOST) return void probe.emit("connection", cli);
    return handle(cli, host, agent, pid);
  }
  // Every other host, OAuth endpoints included, is a plain byte tunnel.
  const out = net.connect(port, host, () => {
    sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) out.write(head);
    out.pipe(sock);
    sock.pipe(out);
  });
  out.on("error", () => {
    if (!sock.writableEnded) sock.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    sock.destroy();
  });
  sock.on("close", () => out.destroy());
});

server.listen(cfg.port ?? 0, "127.0.0.1", () => {
  const port = server.address().port;
  writeFileSync(join(DIR, "recorder.json"), JSON.stringify({ pid: process.pid, port, boot: BOOT, startedAt: Date.now() }), { mode: 0o600 });
  log("listening", { port });
});
server.on("error", (e) => {
  console.error(`recorder cannot listen: ${e.code ?? "error"}`);
  process.exit(1);
});

const stop = () => {
  server.close();
  queue.close();
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
