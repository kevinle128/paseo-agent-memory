import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { dirname, join } from "node:path";
import { envValue } from "./harness-paths";
import { shimSpawn, taskkillExe, WINDOWS_ENV } from "./hooks-installer";
import type { Tool } from "./login-store";
import { recorderEnv } from "./recorder-service";

/**
 * Runs the real tool once against the recorder's own probe host, with no login and no provider call, and asks the
 * recorder what reached that host. A request from the tool shows that it uses the proxy and trusts the recorder's CA; for
 * Codex a WebSocket upgrade must arrive too, because its socket is a different client from its HTTP calls.
 */

const PROBE_URL = "https://probe.agent-memory.invalid";
const RUN_MS = 25_000;
const AGENT = { claude: /claude-cli/i, codex: /codex/i, agy: /antigravity/i } as const;

export interface ProbeHit {
  t: number;
  path: string;
  ua: string;
  upgrade: boolean;
}

export interface ToolProbeDeps {
  /** The plugin's private data directory (the recorder's CA and bundle live below it). */
  dir: string;
  port: number;
  home?: string;
  /** A fresh folder for the tool's HOME and config; the caller removes it. */
  scratch: string;
  /** Ends the run (the child is stopped, the promise settles) when the signal aborts. */
  signal?: AbortSignal;
  run(file: string, args: string[], vars: Record<string, string>, input?: string, signal?: AbortSignal): Promise<void>;
  hits(): Promise<ProbeHit[]>;
  writeFile(file: string, text: string): Promise<void>;
  log(message: string): void;
}

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

export async function probeTool(tool: Tool, binary: string, d: ToolProbeDeps): Promise<{ ok: boolean }> {
  const trust = recorderEnv(tool, { dir: d.dir, port: d.port, home: d.home });
  const started = Date.now();
  if (tool === "claude") {
    await d.run(binary, ["-p", "x", "--max-turns", "1"], { HOME: d.scratch, ANTHROPIC_BASE_URL: PROBE_URL, ANTHROPIC_API_KEY: "probe-key", ...trust }, undefined, d.signal);
  } else if (tool === "codex") {
    // A made-up ChatGPT login that is never sent anywhere but the probe host.
    const id = b64({ exp: Math.floor(Date.now() / 1000) + 3600, email: "probe@example.invalid", "https://api.openai.com/auth": { chatgpt_account_id: "probe-account", chatgpt_plan_type: "plus" } });
    const token = `${b64({ alg: "none", typ: "JWT" })}.${id}.unsigned`;
    const codexHome = join(d.scratch, "codex");
    await d.writeFile(join(codexHome, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: { id_token: token, access_token: token, refresh_token: "", account_id: "probe-account" }, last_refresh: new Date().toISOString() }));
    await d.run(binary, ["exec", "--skip-git-repo-check", "-c", `chatgpt_base_url="${PROBE_URL}/backend-api"`, "x"], { HOME: d.scratch, CODEX_HOME: codexHome, ...trust }, undefined, d.signal);
  } else {
    const gemini = `--gemini_dir=${join(d.scratch, "gemini")}`;
    await d.run(binary, [gemini, "--input-format", "stream-json", "--output-format", "stream-json", "--add-dir", d.scratch, "--disable-slash-commands", "--dangerously-skip-permissions"], { HOME: d.scratch, AGY_LLM_GATEWAY_URL: PROBE_URL, ...trust }, `${JSON.stringify({ event: "user", message: { content: "x" } })}\n`, d.signal);
  }
  const hits = (await d.hits().catch(() => [])).filter((h) => h.t >= started && AGENT[tool].test(h.ua));
  const ok = hits.length > 0 && (tool !== "codex" || hits.some((h) => h.upgrade));
  if (!ok) d.log(`${tool} did not reach the recorder's probe host`);
  return { ok };
}

export interface RunOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  spawn?: typeof spawn;
  log?(message: string): void;
  /** How long a stopped child gets to exit before it counts as still alive. */
  graceMs?: number;
}

/**
 * The real run: a short-lived child, stopped when it has not ended by itself or when the signal aborts. The promise always
 * settles at the time limit, whether or not the child obeys the stop, so one tool that hangs never holds up the others. A
 * child that is still alive after its stop is remembered, and the same tool is not started again while it lives.
 */
export function runTool(ms = RUN_MS, path = process.env.PATH ?? "", o: RunOptions = {}) {
  const platform = o.platform ?? process.platform;
  const env = o.env ?? process.env;
  const start = o.spawn ?? spawn;
  const log = o.log ?? (() => undefined);
  const win = platform === "win32";
  const lingering = new Map<string, ChildProcess>();
  const alive = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;
  return (file: string, args: string[], vars: Record<string, string>, input?: string, signal?: AbortSignal) =>
    new Promise<void>((resolve) => {
      const old = lingering.get(file);
      if (old && alive(old)) {
        log("a stopped probe child is still alive; no new probe for this tool");
        return resolve();
      }
      lingering.delete(file);
      if (signal?.aborted) return resolve();
      // Windows: the tool needs the system variables a bare environment lacks, and a probe must not write into the profile.
      const system = win ? Object.fromEntries(WINDOWS_ENV.flatMap((name) => (envValue(env, name) ? [[name, envValue(env, name)!]] : []))) : {};
      const shim = shimSpawn(file, args, platform);
      const child = start(shim.file, shim.args, {
        env: { PATH: path, ...system, ...(win && vars.HOME ? { USERPROFILE: vars.HOME } : {}), ...vars },
        stdio: ["pipe", "ignore", "ignore"],
        detached: !win,
        shell: shim.shell,
        windowsHide: true,
      });
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", stop);
        resolve();
      };
      function stop() {
        if (settled) return;
        try {
          if (win) {
            // A negative pid does not signal a process tree on Windows; taskkill /T ends the shell and what it started.
            const killer = child.pid ? start(taskkillExe(env), ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }) : null;
            killer?.on("error", () => child.kill());
            killer?.unref?.();
          } else if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch {
          // already gone
        }
        settle();
        const check = setTimeout(() => {
          if (!alive(child)) return;
          lingering.set(file, child);
          log("a probe child did not end after it was stopped");
        }, o.graceMs ?? 2000);
        check.unref?.();
      }
      const timer = setTimeout(stop, ms);
      signal?.addEventListener("abort", stop, { once: true });
      child.on("close", () => (settle(), win ? undefined : stopGroup(child)));
      child.on("error", settle);
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(input);
    });
}

/** A tool that ended by itself may have left children in its group. */
function stopGroup(child: ChildProcess) {
  try {
    if (child.pid) process.kill(-child.pid, "SIGKILL");
  } catch {
    // nothing left
  }
}

export const fetchProbeHits = (port: number) =>
  new Promise<ProbeHit[]>((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/probe-hits", timeout: 3000 }, (res) => {
      let text = "";
      res.on("data", (c: Buffer) => (text += c));
      res.on("end", () => {
        try {
          resolve((JSON.parse(text) as { hits: ProbeHit[] }).hits);
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });

export async function writePrivate(file: string, text: string) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, text, { mode: 0o600 });
}

export const removeScratch = (path: string) => rm(path, { recursive: true, force: true });
