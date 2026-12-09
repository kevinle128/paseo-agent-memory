// Real tools against the real providers, through the recorder, with a capturing tap behind it. Run on the Mac mini:
//   node tests/e2e/real-tools.mjs <rows.json> <work dir> claude | codex | agy-prepare | compare | stop
// The logins in rows.json are test accounts. No value is printed: only counts, statuses and file names.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { HttpParser } from "../../recorder/http-parser.mjs";
import { createPki } from "../../recorder/pki.mjs";
import { replyText } from "../../recorder/rewrite.mjs";

const [rowsFile, work, cmd] = process.argv.slice(2);
const HERE = fileURLToPath(new URL(".", import.meta.url));
const RECORDER = join(HERE, "..", "..", "recorder", "recorder.mjs");
const HOSTS = ["api.anthropic.com", "chatgpt.com", "daily-cloudcode-pa.googleapis.com", "cloudcode-pa.googleapis.com"];
const REC_PORT = 18572;
const TAP_PORT = 18573;
const HOME = process.env.HOME;
const PATH = `/opt/homebrew/bin:${HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin`;
const dirs = { rec: join(work, "rec"), tap: join(work, "tap"), cap: join(work, "client"), tools: join(work, "tools") };
for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true, mode: 0o700 });
const rowOf = (provider) => JSON.parse(readFileSync(rowsFile, "utf8")).find((r) => r.provider === provider);
const sha = (b) => createHash("sha256").update(b).digest("hex").slice(0, 12);
const say = (...a) => console.log(...a);
const jwtClaims = (token) => JSON.parse(Buffer.from(String(token).split(".")[1], "base64url").toString("utf8"));

// ---- the tap: a TLS server the recorder uses as its upstream; it forwards to the real host and records both directions
async function serve() {
  const tapPki = createPki(join(work, "tap-pki"));
  let n = 0;
  const server = tls.createServer({ SNICallback: (name, cb) => cb(null, tls.createSecureContext(tapPki.leaf(name))), ALPNProtocols: ["http/1.1"] }, (cli) => {
    const id = ++n;
    const host = cli.servername;
    writeFileSync(join(dirs.tap, `${id}.host`), host, { mode: 0o600 });
    const up = tls.connect({ host, port: 443, servername: host, ALPNProtocols: ["http/1.1"] });
    cli.on("data", (d) => (appendFileSync(join(dirs.tap, `${id}.c2s`), d, { mode: 0o600 }), up.write(d)));
    up.on("data", (d) => (appendFileSync(join(dirs.tap, `${id}.s2c`), d, { mode: 0o600 }), cli.write(d)));
    cli.on("close", () => up.destroy());
    up.on("close", () => cli.destroy());
    cli.on("error", () => up.destroy());
    up.on("error", () => cli.destroy());
  });
  await new Promise((r) => server.listen(TAP_PORT, "127.0.0.1", r));
  writeFileSync(join(work, "recorder-config.json"), JSON.stringify({ dir: dirs.rec, port: REC_PORT, captureDir: dirs.cap, upstreams: Object.fromEntries(HOSTS.map((h) => [h, { host: "127.0.0.1", port: TAP_PORT, ca: tapPki.caPem }])) }), { mode: 0o600 });
  const rec = spawn(process.execPath, [RECORDER, join(work, "recorder-config.json")], { stdio: "ignore" });
  for (let i = 0; i < 80 && !existsSync(join(dirs.rec, "recorder.json")); i++) await new Promise((r) => setTimeout(r, 100));
  writeFileSync(join(work, "infra.json"), JSON.stringify({ pid: process.pid, recorder: rec.pid }), { mode: 0o600 });
  process.on("SIGTERM", () => (rec.kill(), process.exit(0)));
}

async function ensureInfra() {
  if (existsSync(join(work, "infra.json"))) return;
  spawn(process.execPath, [fileURLToPath(import.meta.url), rowsFile, work, "serve"], { detached: true, stdio: "ignore" }).unref();
  for (let i = 0; i < 100 && !existsSync(join(work, "infra.json")); i++) await new Promise((r) => setTimeout(r, 100));
  if (!existsSync(join(work, "infra.json"))) throw new Error("the tap and the recorder did not start");
}

const caFile = () => join(dirs.rec, "ca", "ca.pem");
const bundle = () => {
  const f = join(work, "bundle.pem");
  if (!existsSync(f)) writeFileSync(f, readFileSync("/etc/ssl/cert.pem", "utf8") + readFileSync(caFile(), "utf8"), { mode: 0o600 });
  return f;
};
const proxyVars = (tool) => ({ HTTPS_PROXY: `http://127.0.0.1:${REC_PORT}`, ...(tool === "claude" ? { NODE_EXTRA_CA_CERTS: caFile() } : tool === "codex" ? { CODEX_CA_CERTIFICATE: caFile() } : { SSL_CERT_FILE: bundle() }) });

function run(file, args, vars, ms) {
  return new Promise((resolve) => {
    const child = spawn(file, args, { env: { PATH, ...vars }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    const timer = setTimeout(() => child.kill("SIGKILL"), ms);
    child.on("close", (code) => (clearTimeout(timer), resolve({ code, out })));
  });
}
const PROMPT = "reply with the single word: ok";

if (cmd === "serve") await serve();
else if (cmd === "claude") {
  await ensureInfra();
  const row = rowOf("claude");
  const home = join(dirs.tools, "claude-home");
  mkdirSync(home, { recursive: true });
  const r = await run(join(HOME, ".local/bin/claude"), ["-p", PROMPT, "--output-format", "text"], { HOME: home, CLAUDE_CODE_OAUTH_TOKEN: row.access_token, ...proxyVars("claude") }, 120_000);
  say(`claude exit ${r.code}; answered: ${/\bok\b/i.test(r.out)}; output length ${r.out.length}`);
  if (!/\bok\b/i.test(r.out)) say(`claude said: ${r.out.replace(/(sk-|Bearer |eyJ)[A-Za-z0-9._-]+/g, "[redacted]").slice(0, 200)}`);
} else if (cmd === "codex") {
  await ensureInfra();
  const row = rowOf("codex");
  const codexHome = join(dirs.tools, "codex-home");
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  // An ID token has the e-mail at the top; the access token keeps it under the profile claim.
  const claims = jwtClaims(row.access_token);
  claims.email = claims["https://api.openai.com/profile"]?.email ?? "test-account@example.invalid";
  const unsigned = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.unsigned`;
  writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: { id_token: unsigned, access_token: row.access_token, refresh_token: "", account_id: row.provider_account_id }, last_refresh: new Date().toISOString() }), { mode: 0o600 });
  const user = join(dirs.tools, "codex-user");
  mkdirSync(user, { recursive: true });
  const r = await run("/opt/homebrew/bin/codex", ["exec", "--skip-git-repo-check", PROMPT], { HOME: user, CODEX_HOME: codexHome, ...proxyVars("codex"), ...(process.env.CODEX_EXTRA_TRUST ? { SSL_CERT_FILE: bundle() } : {}) }, 150_000);
  say(`codex exit ${r.code}; output length ${r.out.length}`);
  say(`codex stderr lines: ${r.out.split("\n").filter((l) => /ERROR|WARN|failed|certificate|tls|proxy/i.test(l)).map((l) => l.replace(/(sk-|Bearer |eyJ)[A-Za-z0-9._-]+/g, "[redacted]").slice(0, 260)).slice(0, 6).join(" || ")}`);
  say(`codex notes: ${[...new Set(r.out.split("\n").filter((l) => /ERROR|WARN|warning/.test(l)).map((l) => l.replace(/^\S+\s+/, "").slice(0, 90)))].slice(0, 6).join(" | ")}`);
} else if (cmd === "agy-prepare") {
  await ensureInfra();
  const row = rowOf("antigravity");
  const expiry = new Date(Number(row.token_expires_at)).toISOString();
  const email = /@/.test(row.provider_account_id ?? "") ? row.provider_account_id : "test-account@example.invalid";
  const value = `go-keyring-base64:${Buffer.from(JSON.stringify({ token: { access_token: row.access_token, token_type: "Bearer", refresh_token: row.refresh_token, expiry, expires_in: 3600 }, auth_method: "consumer", id_token_email: email, writer_id: createHash("sha256").update(row.account_id).digest("base64url").slice(0, 43) })).toString("base64")}`;
  // The keychain command is read from a file on stdin, so the value is never in argv.
  writeFileSync(join(work, "agy-keychain.cmd"), `add-generic-password -U -s gemini -a antigravity -w "${value}"\n`, { mode: 0o600 });
  const gdir = join(dirs.tools, "agy-gemini");
  const wd = join(dirs.tools, "agy-work");
  mkdirSync(gdir, { recursive: true });
  mkdirSync(wd, { recursive: true });
  const turn = `import { spawn } from "node:child_process";
const child = spawn(process.env.HOME + "/.local/bin/agy", ["--gemini_dir=${gdir}", "--input-format", "stream-json", "--output-format", "stream-json", "--add-dir", "${wd}", "--disable-slash-commands", "--dangerously-skip-permissions", "--model", "gemini-4-hydrogen-low"], { env: process.env, stdio: ["pipe", "pipe", "pipe"] });
let out = "", result = null;
const kill = setTimeout(() => child.kill("SIGKILL"), 150000);
child.stdout.on("data", (c) => { out += c; for (const line of String(c).split("\\n")) { try { const j = JSON.parse(line); if (j.event === "result") { result = j.status; child.stdin.end(); setTimeout(() => child.kill("SIGTERM"), 500); } } catch {} } });
child.stderr.on("data", (c) => { out += c; });
child.stdin.write(JSON.stringify({ event: "user", message: { content: ${JSON.stringify(PROMPT)} } }) + "\\n");
child.on("close", (code) => { clearTimeout(kill); console.log("agy exit " + code + "; result status: " + result + "; answered: " + /\\bok\\b/i.test(out) + "; output length " + out.length); });
`;
  writeFileSync(join(work, "agy-turn.mjs"), turn, { mode: 0o600 });
  const exports = Object.entries(proxyVars("agy")).map(([k, v]) => `export ${k}='${v}'`).join("\n");
  const log = join(work, "agy-job.log");
  writeFileSync(
    join(work, "agy-job.sh"),
    `#!/bin/sh
unset AGY_LLM_GATEWAY_URL
export PATH='${PATH}'
${exports}
# The write below uses -U and the delete below removes the item: a login that already sits there would be lost.
if /usr/bin/security find-generic-password -s gemini -a antigravity > /dev/null 2>&1; then
  echo "a gemini/antigravity keychain item exists already; not touching it" > '${log}'
  echo finished >> '${log}'
  exit 3
fi
/usr/bin/security -i < '${join(work, "agy-keychain.cmd")}' > /dev/null 2>&1; echo "keychain write exit $?" > '${log}'
/opt/homebrew/bin/node '${join(work, "agy-turn.mjs")}' >> '${log}' 2>&1
/usr/bin/security delete-generic-password -s gemini -a antigravity > /dev/null 2>&1; echo "keychain delete exit $?" >> '${log}'
echo finished >> '${log}'
`,
    { mode: 0o700 },
  );
  say("agy job prepared");
} else if (cmd === "compare") say(compare());
else if (cmd === "fixture") say(fixture(process.argv[5], process.argv[6]));
else if (cmd === "stop") {
  try {
    const { pid, recorder } = JSON.parse(readFileSync(join(work, "infra.json"), "utf8"));
    for (const p of [recorder, pid]) {
      try {
        process.kill(p, "SIGTERM");
      } catch {
        // already gone
      }
    }
  } catch {
    // never started
  }
  say("stopped");
}

// ---- compare: what the tool sent against what reached the provider, and the queue against both
function compare() {
  const read = (d, ext) => readdirSync(d).filter((f) => f.endsWith(`.${ext}`)).map((f) => ({ id: f.split(".")[0], buf: readFileSync(join(d, f)) }));
  const hostOf = (d, id) => readFileSync(join(d, `${id}.host`), "utf8");
  const provider = (list, d) => list.filter((c) => HOSTS.includes(hostOf(d, c.id)));
  const client = provider(read(dirs.cap, "c2s"), dirs.cap);
  const clientS = provider(read(dirs.cap, "s2c"), dirs.cap);
  const tap = read(dirs.tap, "c2s");
  const tapS = read(dirs.tap, "s2c");
  const lines = [];
  // A connection the tool closed before the reply was complete holds a prefix of the provider's bytes: counted apart.
  const same = (mine, theirs, d) => {
    const index = new Map(theirs.map((t) => [sha(t.buf), t.buf]));
    const bad = [];
    let ok = 0;
    let cut = 0;
    for (const c of mine) {
      if (index.get(sha(c.buf))?.equals(c.buf)) ok++;
      else if (theirs.some((t) => t.buf.length > c.buf.length && t.buf.subarray(0, c.buf.length).equals(c.buf))) cut++;
      else bad.push(`${hostOf(d, c.id)} ${c.buf.length}B`);
    }
    return `${ok}/${mine.length} connections byte-identical, ${cut} cut short by a close (a true prefix), ${bad.length} different${bad.length ? `: ${bad.join(", ")}` : ""}`;
  };
  lines.push(`tool to recorder against recorder to provider (bytes sent): ${same(client, tap, dirs.cap)}`);
  lines.push(`provider to recorder against recorder to tool (bytes received): ${same(clientS, tapS, dirs.cap)}`);
  const rows = [];
  const qdir = join(dirs.rec, "queue");
  for (const f of readdirSync(qdir).filter((x) => x.endsWith(".jsonl")).sort()) for (const l of readFileSync(join(qdir, f), "utf8").split("\n")) if (l) rows.push(JSON.parse(l));
  const allC = Buffer.concat(client.map((c) => c.buf));
  const allS = Buffer.concat(tapS.map((c) => c.buf));
  const reqs = rows.filter((r) => r.kind === "req" || r.kind === "ws-open");
  const ress = rows.filter((r) => r.kind === "res");
  const frames = rows.filter((r) => r.kind === "ws-frame");
  const byTool = {};
  for (const r of reqs) byTool[r.tool] = (byTool[r.tool] ?? 0) + 1;
  lines.push(`queue: ${rows.length} rows, seq contiguous ${rows.every((r, i) => r.seq === i + 1)}`);
  lines.push(`  requests ${reqs.length} by tool ${JSON.stringify(byTool)}; ${reqs.filter((r) => allC.includes(Buffer.from(r.raw ?? r.req, "base64"))).length} found byte-for-byte in the tool-side capture`);
  lines.push(`  replies ${ress.length}, statuses ${JSON.stringify(ress.reduce((a, r) => ((a[r.status] = (a[r.status] ?? 0) + 1), a), {}))}; ${ress.filter((r) => allS.includes(Buffer.from(r.raw, "base64"))).length} found byte-for-byte in the provider-side capture`);
  lines.push(`  websocket frames ${frames.length} (tool to provider ${frames.filter((f) => f.dir === "c2s").length}, provider to tool ${frames.filter((f) => f.dir === "s2c").length}); agents ${JSON.stringify([...new Set(reqs.map((r) => r.agent))])}; pids set ${reqs.filter((r) => typeof r.pid === "number").length}/${reqs.length}`);
  return lines.join("\n");
}

// ---- fixture: the real answer of one request, with every id, e-mail and name replaced
function answerOf(pathPart) {
  for (const f of readdirSync(dirs.tap).filter((x) => x.endsWith(".c2s"))) {
    const id = f.split(".")[0];
    if (!existsSync(join(dirs.tap, `${id}.s2c`))) continue;
    const reqs = [];
    const q = new HttpParser("request");
    for (const e of q.feed(readFileSync(join(dirs.tap, f)))) if (e.t === "head") reqs.push(e.path);
    const parser = new HttpParser("response");
    let n = -1;
    let head = null;
    const body = [];
    for (const e of parser.feed(readFileSync(join(dirs.tap, `${id}.s2c`)))) {
      if (e.t === "head" && !e.interim) (n++, (head = e), (body.length = 0));
      else if (e.t === "body") body.push(e.data);
      else if (e.t === "end" && head && reqs[n]?.includes(pathPart)) return { status: head.status, text: replyText(head.headers, Buffer.concat(body)) };
    }
  }
  return null;
}

function fixture(pathPart, out) {
  const got = answerOf(pathPart);
  if (!got) return `no answer found for ${pathPart}`;
  const json = JSON.parse(got.text);
  const codex = rowOf("codex");
  const secrets = [codex.provider_account_id, codex.account_id, jwtClaims(codex.access_token)["https://api.openai.com/profile"]?.email, jwtClaims(codex.access_token)["https://api.openai.com/auth"]?.user_id].filter(Boolean);
  const walk = (v, key) => {
    if (Array.isArray(v)) return v.map((x) => walk(x, key));
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [/^[0-9a-f-]{20,}$/i.test(k) || secrets.includes(k) ? "__ACCOUNT_ID__" : k, walk(x, k)]));
    if (typeof v !== "string") return v;
    if (secrets.includes(v)) return "__ACCOUNT_ID__";
    if (/@/.test(v)) return "user@example.invalid";
    if (/^[0-9a-f-]{20,}$/i.test(v) || v.length > 40) return "__ID__";
    if (/^[a-z0-9_.:\/-]+$/i.test(v) && v.length <= 40) return v;
    return "redacted text";
  };
  const clean = walk(json);
  const text = JSON.stringify(clean, null, 2);
  for (const secret of secrets) if (text.includes(secret)) return "fixture still holds a secret value; not written";
  writeFileSync(out, `${text}\n`);
  const shape = (v) => (Array.isArray(v) ? [v.length ? shape(v[0]) : "empty"] : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x)])) : typeof v === "string" ? (v.startsWith("__") || v === "redacted text" ? v : `"${v}"`) : typeof v);
  return `status ${got.status}; written ${text.length} bytes; shape ${JSON.stringify(shape(clean))}`;
}
