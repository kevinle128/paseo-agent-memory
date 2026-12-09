import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { AgentState, AssignOutcome } from "./account-sync";
import { writeAtomic } from "./harness-files";
import type { NativeRecallBody } from "./injection";
import type { Tool } from "./login-store";

const TOOLS: readonly string[] = ["claude", "codex", "agy"];
const EMAIL = /^[^\s@]{1,128}@[^\s@]{1,190}$/;
// A recall body carries the prompt, which the proxy accepts up to 20 000 characters.
const MAX_BODY = 65_536;

export interface SubEndpointDeps {
  /** The directory of the plugin's private files. */
  dir: string;
  applied(): Promise<AgentState["applied"]>;
  needsLogin(): Promise<string[]>;
  /** Tools whose store holds a login that is not the assigned account (ids and reasons only). */
  foreign(): Promise<AgentState["foreign"]>;
  /** Protected logins that Core kept refusing and that stay on disk: account ids and counts only. */
  stuckObserved(): Promise<{ account: string; tries: number }[]>;
  move(tool: Tool, email: string): Promise<AssignOutcome>;
  /** The recorder's report of a quota answer, and its request for the next account. The reply holds login fields. */
  recorderQuota?(body: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** A native tool's end-of-turn hook: a turn ended for this session and process. */
  captureTurnEnd?(body: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** The recall for a native tool's hook: the object the hook prints, or null for nothing. */
  recall?(body: NativeRecallBody): Promise<object | null>;
}

/**
 * The `/sub` command's side on this machine: a small HTTP server on 127.0.0.1 that shows the account per
 * tool and switches it. A call must carry the token from the private file next to the plugin's data and
 * must name the loopback address as its Host, so a web page cannot reach it. The port and token are
 * written to `sub-endpoint` (mode 600) and the helper `sub.sh` reads them; a command file holds neither.
 */
export async function createSubEndpoint(deps: SubEndpointDeps): Promise<{ port: number; close(): Promise<void> }> {
  const token = randomBytes(24).toString("base64url");
  const tokenBuffer = Buffer.from(token);
  let port = 0;

  const server = http.createServer((req, res) => {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const host = req.headers.host ?? "";
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return reply(403, { ok: false, reason: "forbidden_host" });
    const sent = Buffer.from(String(req.headers["x-pam-token"] ?? ""));
    if (sent.length !== tokenBuffer.length || !timingSafeEqual(sent, tokenBuffer)) return reply(401, { ok: false, reason: "unauthorized" });
    req.setEncoding("utf8");
    let raw = "";
    req.on("data", (chunk: string) => {
      raw += chunk;
      if (raw.length > MAX_BODY) req.destroy();
    });
    req.on("end", () => {
      void (async () => {
        let body: Record<string, unknown> = {};
        try {
          const parsed: unknown = raw ? JSON.parse(raw) : {};
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return reply(400, { ok: false, reason: "bad_json" });
          body = parsed as Record<string, unknown>;
        } catch {
          return reply(400, { ok: false, reason: "bad_json" });
        }
        if (req.url === "/sub/show") return reply(200, await show());
        if (req.url === "/sub/switch") return switchAccount(body, reply);
        if (req.url === "/recorder/quota" && deps.recorderQuota) return reply(200, await deps.recorderQuota(body));
        if (req.url === "/capture/turn-end" && deps.captureTurnEnd) {
          const tool = typeof body.tool === "string" ? body.tool : "";
          const session = typeof body.session === "string" ? body.session : "";
          const pid = body.pid;
          const agent = body.agent;
          const named = (typeof pid === "number" && Number.isInteger(pid) && pid > 0) || (typeof agent === "string" && agent.length > 0 && agent.length <= 200);
          if (!TOOLS.includes(tool) || session.length === 0 || session.length > 200 || !named) return reply(200, { ok: false, reason: "bad_request" });
          const cwd = typeof body.cwd === "string" && body.cwd.length > 0 && body.cwd.length <= 4096 ? body.cwd : null;
          return reply(200, await deps.captureTurnEnd({ tool, session, ...(typeof pid === "number" ? { pid } : {}), ...(typeof agent === "string" ? { agent } : {}), ...(cwd ? { cwd } : {}) }));
        }
        if (req.url === "/recall") return recall(body, reply);
        if (req.url === "/recall/hook") return recallHook(body, res);
        return reply(404, { ok: false, reason: "not_found" });
      })().catch(() => reply(500, { ok: false, reason: "internal_error" }));
    });
  });

  async function show() {
    const applied = await deps.applied();
    const accounts: Record<string, { email: string; account: string; version: number; note?: string }> = {};
    for (const [tool, a] of Object.entries(applied)) {
      if (!a) continue;
      accounts[tool] = {
        email: a.email,
        account: a.account,
        version: a.version,
        ...(a.runningSessionsKeepOldAccount ? { note: "Codex sessions that are already running keep their account until they restart." } : {}),
      };
    }
    return { ok: true, accounts, needsLogin: await deps.needsLogin(), foreign: await deps.foreign(), stuckObserved: await deps.stuckObserved() };
  }

  async function recall(body: Record<string, unknown>, reply: (status: number, body: unknown) => void) {
    const { client, session_id, cwd, prompt } = body;
    if ([client, session_id, cwd, prompt].some((value) => typeof value !== "string")) return reply(400, { ok: false, reason: "bad_body" });
    const output = (await deps.recall?.({ client, session_id, cwd, prompt } as NativeRecallBody)) ?? null;
    return reply(200, { ok: true, output });
  }

  /** For the hook script: the line the tool's hook prints as plain text, or 204 when there is none. */
  async function recallHook(body: Record<string, unknown>, res: http.ServerResponse) {
    const { client, session_id, cwd, prompt } = body;
    if ([client, session_id, cwd, prompt].some((value) => typeof value !== "string")) {
      res.writeHead(400, { "content-type": "application/json" });
      return res.end(JSON.stringify({ ok: false, reason: "bad_body" }));
    }
    const output = await deps.recall?.({ client, session_id, cwd, prompt } as NativeRecallBody);
    if (!output) {
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(JSON.stringify(output));
  }

  async function switchAccount(body: Record<string, unknown>, reply: (status: number, body: unknown) => void) {
    const tool = typeof body.tool === "string" ? body.tool : "";
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!TOOLS.includes(tool)) return reply(400, { ok: false, reason: "bad_tool" });
    if (!EMAIL.test(email)) return reply(400, { ok: false, reason: "bad_email" });
    const outcome = await deps.move(tool as Tool, email);
    if (outcome.kind === "use") return reply(200, { ok: true, tool, email: outcome.email });
    if (outcome.kind === "rejected") return reply(200, { ok: false, reason: outcome.reason });
    return reply(200, { ok: false, reason: outcome.kind === "none" ? "no_account_with_quota" : outcome.kind });
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  port = (server.address() as AddressInfo).port;

  await mkdir(deps.dir, { recursive: true, mode: 0o700 });
  // Whole files moved into place, private to the user (the helper is run with `sh`, so it needs no execute bit).
  await writeAtomic(join(deps.dir, "sub-endpoint"), `port=${port}\ntoken=${token}\n`, true);
  await writeAtomic(join(deps.dir, "sub.sh"), SUB_SCRIPT, true);
  await writeAtomic(join(deps.dir, "turn-end.sh"), TURN_END_SCRIPT, true);

  return {
    port,
    // The file goes with the endpoint, so the hook script never aims at a port that nobody listens on.
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(join(deps.dir, "sub-endpoint"), { force: true });
    },
  };
}

// usage: sub.sh <tool> [email]. The e-mail is checked here before it goes into the JSON text.
const SUB_SCRIPT = `#!/bin/sh
here=$(cd "$(dirname "$0")" && pwd)
. "$here/sub-endpoint"
tool=$1
email=$2
case "$tool" in claude|codex|agy) ;; *) echo '{"ok":false,"reason":"bad_tool"}'; exit 2 ;; esac
if [ -z "$email" ]; then
  exec curl -sS -X POST "http://127.0.0.1:$port/sub/show" -H "x-pam-token: $token" -H 'content-type: application/json' -d '{}'
fi
case "$email" in *[!A-Za-z0-9._%+@-]*) echo '{"ok":false,"reason":"bad_email"}'; exit 2 ;; esac
exec curl -sS -X POST "http://127.0.0.1:$port/sub/switch" -H "x-pam-token: $token" -H 'content-type: application/json' -d "{\\"tool\\":\\"$tool\\",\\"email\\":\\"$email\\"}"
`;

// usage: turn-end.sh <claude|codex|agy>, with the hook payload (JSON) on stdin. The tool's own process is the parent of this
// script, so $PPID names the process whose recorded requests make up the turn. It always exits 0: a hook must not break a tool.
const TURN_END_SCRIPT = `#!/bin/sh
here=$(cd "$(dirname "$0")" && pwd)
. "$here/sub-endpoint" 2>/dev/null || exit 0
tool=$1
case "$tool" in claude|codex|agy) ;; *) exit 0 ;; esac
payload=$(cat)
session=$(printf '%s' "$payload" | sed -n 's/.*"session_id"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' | head -n 1)
[ -n "$session" ] || exit 0
case "$session" in *[!A-Za-z0-9._:-]*) exit 0 ;; esac
# The folder of the session. A value with a quote, a backslash or a control character cannot go into the JSON safely: the end is then sent without it.
cwd=$(printf '%s' "$payload" | sed -n 's/.*"cwd"[[:space:]]*:[[:space:]]*"\\([^"\\]*\\)".*/\\1/p' | head -n 1)
case "$cwd" in /*) ;; *) cwd="" ;; esac
case "$cwd" in *[[:cntrl:]]*) cwd="" ;; esac
extra=""
[ -z "$cwd" ] || extra=",\\"cwd\\":\\"$cwd\\""
curl -sS -m 5 -X POST "http://127.0.0.1:$port/capture/turn-end" -H "x-pam-token: $token" -H 'content-type: application/json' -d "{\\"tool\\":\\"$tool\\",\\"session\\":\\"$session\\",\\"pid\\":$PPID$extra}" >/dev/null 2>&1
exit 0
`;
