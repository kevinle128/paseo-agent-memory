import { execFile } from "node:child_process";
import { createHmac } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import net from "node:net";
import { dirname, join } from "node:path";
import tls from "node:tls";
import type { RecorderProfile } from "./account-env";
import { pluginInstallDir } from "./data-dir";
import { writeAtomic } from "./harness-files";
import type { Tool } from "./login-store";
import { launchdPlist, systemdUnit } from "./watchdog";

/**
 * The recorder is a separate OS service (launchd agent or systemd user unit) so that a crash of the plugin or of Paseo
 * does not take the network of the tools down. The plugin copies its files, keeps the service installed, checks that it
 * answers, and decides per tool whether the tool is sent through it. The recorder itself is plain JavaScript in
 * `recorder/` and has no dependency on this code.
 */

/** One fixed port per machine, so the proxy address in a session's environment stays valid across restarts. */
export const RECORDER_PORT = 18463;
/**
 * Tell the running recorder which account was applied to a tool, so it stops moving requests off that account. The proof
 * is derived from the token of the plugin's local endpoint, which the recorder also reads for its quota calls; the token
 * itself never goes to the fixed port, whose listener may be any local process. The proof signs the exact body and the
 * time it was sent, so a captured proof cannot carry another event and expires. Never throws: a recorder that is down
 * has no move to forget, and it starts without one.
 */
export const recorderAppliedProof = (token: string, at: number, payload: string): string =>
  createHmac("sha256", token).update(`recorder-applied\n${at}\n${payload}`).digest("hex");
export async function notifyRecorderApplied(o: { dir: string; port?: number; tool: Tool; account: string; log(message: string): void }): Promise<void> {
  // The apply time, taken before any wait, so the recorder can order events that arrive out of order.
  const at = Date.now();
  try {
    const token = /^token=(\S+)/m.exec(await readFile(join(o.dir, "sub-endpoint"), "utf8"))?.[1];
    if (!token) return o.log(`recorder not told about the ${o.tool} account: no local endpoint`);
    const payload = JSON.stringify({ tool: o.tool, account: o.account });
    await new Promise<void>((resolve) => {
      const req = http.request(
        { host: "127.0.0.1", port: o.port ?? RECORDER_PORT, path: "/applied", method: "POST", timeout: 3000, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload), "x-pam-applied": recorderAppliedProof(token, at, payload), "x-pam-applied-at": String(at) } },
        (res) => {
          res.resume();
          res.on("end", () => {
            if (res.statusCode !== 204) o.log(`recorder not told about the ${o.tool} account: status ${res.statusCode}`);
            resolve();
          });
        },
      );
      req.on("timeout", () => req.destroy());
      req.on("error", () => {
        o.log(`recorder not told about the ${o.tool} account: not reachable`);
        resolve();
      });
      req.end(payload);
    });
  } catch {
    o.log(`recorder not told about the ${o.tool} account: no local endpoint`);
  }
}

export const RECORDER_FILES = ["recorder.mjs", "http-parser.mjs", "pki.mjs", "quota.mjs", "rewrite.mjs", "ws.mjs"] as const;
/**
 * The queue module, shared by the recorder and the uploader. It lives in `server/` (the plugin compiler takes no other
 * folder for code the server imports); the recorder reaches it as `../server/recorder-queue.mjs`, so the installed copy
 * keeps that place relative to `recorder/`.
 */
export const QUEUE_FILE = "recorder-queue.mjs";
export const HEALTH_EVERY_MS = 15_000;
export const HEALTH_FAIL_LIMIT = 3;
const LABEL = "com.vtc.agent-memory-recorder";
const UNIT = "agent-memory-recorder";
const PROBE_HOST = "probe.agent-memory.invalid";
const TOOLS: readonly Tool[] = ["claude", "codex", "agy"];
const PROVIDER_TOOL: Record<string, Tool> = { claude: "claude", codex: "codex", antigravity: "agy" };

export function recorderPaths(dir: string, home = homedir()) {
  const data = join(dir, "recorder-data");
  return {
    code: join(dir, "recorder"),
    /** Where the queue module goes: beside `recorder/`, as in the plugin folder. */
    shared: join(dir, "server"),
    data,
    config: join(dir, "recorder", "config.json"),
    ca: join(data, "ca", "ca.pem"),
    bundle: join(data, "ca-bundle.pem"),
    log: join(dir, "recorder.log"),
    plist: join(home, "Library", "LaunchAgents", `${LABEL}.plist`),
    unit: join(home, ".config", "systemd", "user", `${UNIT}.service`),
  };
}

export type Exec = (file: string, args: string[]) => Promise<{ ok: boolean; out: string }>;
const defaultExec: Exec = (file, args) => new Promise((resolve) => execFile(file, args, { timeout: 20_000, maxBuffer: 8 << 20 }, (error, stdout, stderr) => resolve({ ok: !error, out: `${stdout}${stderr}` })));

export interface RecorderInstallDeps {
  /** The plugin's private data directory. */
  dir: string;
  platform: NodeJS.Platform;
  home?: string;
  uid?: number;
  node?: string;
  port?: number;
  /** The plugin folder that holds `recorder/` and `server/`. Without it, the folder in the daemon config is used. */
  pluginDir?: string;
  env?: NodeJS.ProcessEnv;
  exec?: Exec;
  log(message: string): void;
}

const target = (d: RecorderInstallDeps) => `gui/${d.uid ?? process.getuid?.() ?? 501}`;

/**
 * Copies the recorder, writes its config and its service file, and loads the service. It is called again at every start:
 * a changed file restarts a running service, and an unchanged install does nothing.
 */
export async function installRecorder(d: RecorderInstallDeps): Promise<"installed" | "unsupported"> {
  if (d.platform !== "darwin" && d.platform !== "linux") return "unsupported";
  const run = d.exec ?? defaultExec;
  const p = recorderPaths(d.dir, d.home);
  const root = d.pluginDir ?? (await pluginInstallDir(d.env));
  if (!root) {
    d.log("plugin folder not found in the Paseo config; the recorder is not installed");
    return "unsupported";
  }
  const files: { dir: string; name: string; text: string }[] = [];
  try {
    for (const name of RECORDER_FILES) files.push({ dir: p.code, name, text: await readFile(join(root, "recorder", name), "utf8") });
    files.push({ dir: p.shared, name: QUEUE_FILE, text: await readFile(join(root, "server", QUEUE_FILE), "utf8") });
  } catch {
    d.log("recorder files not found in the plugin folder; the recorder is not installed");
    return "unsupported";
  }
  await mkdir(p.data, { recursive: true, mode: 0o700 });
  await mkdir(p.code, { recursive: true, mode: 0o700 });
  await mkdir(p.shared, { recursive: true, mode: 0o700 });
  let changed = false;
  const put = async (file: string, text: string) => {
    if ((await readFile(file, "utf8").catch(() => null)) === text) return;
    changed = true;
    await writeAtomic(file, text, true);
  };
  for (const f of files) await put(join(f.dir, f.name), f.text);
  await put(p.config, JSON.stringify({ dir: p.data, port: d.port ?? RECORDER_PORT, bridgeFile: join(d.dir, "sub-endpoint") }));
  const node = d.node ?? process.execPath;
  const script = join(p.code, "recorder.mjs");
  const path = [...new Set([dirname(node), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"])].join(":");
  if (d.platform === "darwin") {
    const before = await readFile(p.plist, "utf8").catch(() => null);
    const text = launchdPlist({ label: LABEL, node, script, config: p.config, log: p.log, path, throttle: 2 });
    await mkdir(dirname(p.plist), { recursive: true });
    await writeAtomic(p.plist, text);
    if (before !== text) await run("/bin/launchctl", ["bootout", `${target(d)}/${LABEL}`]);
    const loaded = await run("/bin/launchctl", ["print", `${target(d)}/${LABEL}`]);
    if (!loaded.ok) {
      if (!(await run("/bin/launchctl", ["bootstrap", target(d), p.plist])).ok) d.log("recorder service could not be loaded");
    } else if (changed && before === text) await run("/bin/launchctl", ["kickstart", "-k", `${target(d)}/${LABEL}`]);
  } else {
    const before = await readFile(p.unit, "utf8").catch(() => null);
    const text = systemdUnit({ node, script, config: p.config, path, description: "Agent-Memory recorder: sits between the coding tools and their providers", restartSec: 2 });
    await mkdir(dirname(p.unit), { recursive: true });
    await writeAtomic(p.unit, text);
    await run("systemctl", ["--user", "daemon-reload"]);
    const active = await run("systemctl", ["--user", "is-active", `${UNIT}.service`]);
    if ((before !== text || changed) && active.ok) await run("systemctl", ["--user", "restart", `${UNIT}.service`]);
    else if (!active.ok && !(await run("systemctl", ["--user", "enable", "--now", `${UNIT}.service`])).ok) d.log("recorder service could not be started");
  }
  return "installed";
}

/**
 * Stops the service and deletes its files. A log out also deletes the queue, the leaf keys and every other file of the
 * data folder that holds recorded or secret data, but it keeps the CA (`ca/ca.pem` and `ca/ca.key`).
 *
 * Why the CA stays: a session reads its trusted CA once, at its start (NODE_EXTRA_CA_CERTS). If the next log in made a new
 * CA, every session that began before it would still trust the old one and fail with UNABLE_TO_VERIFY_LEAF_SIGNATURE
 * until it is restarted. The key lives only in this plugin's private data folder (mode 600) and is trusted only by
 * sessions that Paseo starts with this CA in their environment, so keeping it adds little exposure. The trust bundle is
 * not kept: the next start builds it again with the same CA.
 */
export async function removeRecorder(d: Omit<RecorderInstallDeps, "pluginDir" | "env" | "node" | "port">): Promise<void> {
  if (d.platform !== "darwin" && d.platform !== "linux") return;
  const run = d.exec ?? defaultExec;
  const p = recorderPaths(d.dir, d.home);
  if (d.platform === "darwin") {
    await run("/bin/launchctl", ["bootout", `${target(d)}/${LABEL}`]);
    await rm(p.plist, { force: true });
  } else {
    await run("systemctl", ["--user", "disable", "--now", `${UNIT}.service`]);
    await rm(p.unit, { force: true });
  }
  for (const path of [p.code, p.shared, p.log]) await rm(path, { recursive: true, force: true });
  await removeAllBut(p.data, new Map([["ca", new Set(["ca.pem", "ca.key"])]]));
}

/**
 * Deletes everything under `root` except the files listed per sub-folder. Only real directories are walked: a symlink
 * (the root, a kept sub-folder or any entry) is removed as a link, so the cleanup never deletes files in its target.
 * Every other entry is removed before the kept sub-folders are looked at, and the first error is thrown only after all
 * deletions were tried, so a broken CA folder cannot leave the queue on disk.
 */
async function removeAllBut(root: string, keep: Map<string, Set<string>>): Promise<void> {
  const info = await lstat(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!info) return;
  if (!info.isDirectory()) {
    await rm(root, { force: true });
    return;
  }
  const entries = await readdir(root, { withFileTypes: true });
  const kept = entries.filter((e) => e.isDirectory() && keep.has(e.name));
  const errors: unknown[] = [];
  const attempt = async (step: () => Promise<unknown>) => {
    try {
      await step();
    } catch (error) {
      errors.push(error);
    }
  };
  for (const e of entries) if (!kept.includes(e)) await attempt(() => rm(join(root, e.name), { recursive: true, force: true }));
  for (const e of kept) {
    const inside = keep.get(e.name)!;
    await attempt(async () => {
      for (const child of await readdir(join(root, e.name), { withFileTypes: true })) {
        if (inside.has(child.name) && child.isFile()) continue;
        await attempt(() => rm(join(root, e.name, child.name), { recursive: true, force: true }));
      }
    });
  }
  if (errors.length) throw errors[0];
}

/** Where a macOS or Linux machine keeps its trusted roots. OpenSSL and Go clients (agy) use a file given in SSL_CERT_FILE instead of them. */
const LINUX_ROOT_FILES = ["/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/cert.pem"];

export async function buildCaBundle(o: {
  file: string;
  caPem: string;
  platform: NodeJS.Platform;
  exec: Exec;
  readFile(file: string): Promise<string>;
}): Promise<void> {
  let roots = "";
  if (o.platform === "darwin") {
    const got = await o.exec("security", ["find-certificate", "-a", "-p", "/System/Library/Keychains/SystemRootCertificates.keychain", "/Library/Keychains/System.keychain"]);
    if (got.ok) roots = got.out;
  }
  for (const file of roots ? [] : LINUX_ROOT_FILES) {
    roots = await o.readFile(file).catch(() => "");
    if (roots) break;
  }
  // Without the system roots a tool that reads only this file would trust nothing else, so no bundle is better.
  if (!roots.trim()) throw new Error("the system roots could not be read");
  await writeAtomic(o.file, `${roots.endsWith("\n") ? roots : `${roots}\n`}${o.caPem}`, true);
}

/**
 * The proxy and the trust variables. A child process inherits HTTPS_PROXY whatever tool it is, so every session gets the
 * variable of each tool (Node, Codex, Go and OpenSSL clients), not only the one of its own tool. A Paseo session passes
 * its agent id, which names the caller in the queue.
 */
export function recorderEnv(tool: Tool, o: { dir: string; port: number; agent?: string; home?: string }): Record<string, string> {
  const p = recorderPaths(o.dir, o.home);
  const proxy = o.agent ? `http://${o.agent}:x@127.0.0.1:${o.port}` : `http://127.0.0.1:${o.port}`;
  return { HTTPS_PROXY: proxy, NODE_EXTRA_CA_CERTS: p.ca, CODEX_CA_CERTIFICATE: p.ca, SSL_CERT_FILE: p.bundle };
}

let bundleMissingLogged = false;

/**
 * The environment to hand to a session, or undefined when the trust bundle file is missing. OpenSSL and Go clients read only
 * SSL_CERT_FILE and treat a missing file as "no roots", so a proxy without a valid bundle would break their HTTPS; the
 * session then goes direct and is not recorded. Checked when the environment is handed out, not once at start, because the
 * file can vanish later. The log line appears once per gap.
 */
export function recorderEnvIfReady(tool: Tool, o: { dir: string; port: number; agent?: string; home?: string }, log?: (message: string) => void): Record<string, string> | undefined {
  if (!existsSync(recorderPaths(o.dir, o.home).bundle)) {
    if (!bundleMissingLogged) log?.("sessions are not recorded: the trust bundle file is missing");
    bundleMissingLogged = true;
    return undefined;
  }
  bundleMissingLogged = false;
  return recorderEnv(tool, o);
}

export type ToolCapability = { proxied: true } | { proxied: false; reason: string };
export interface RecorderStatus {
  supported: boolean;
  healthy: boolean | null;
  restarts: number;
  tools: Record<Tool, ToolCapability>;
}

interface EnvHookDeps {
  status(): Record<string, { proxied: boolean }>;
  dir: string;
  port: number;
  home?: string;
  log?(message: string): void;
}

/** The agent open hook: a session of a tool that passed the check gets the proxy and the trust variables. */
export function createRecorderEnvHook(deps: EnvHookDeps) {
  return async <Request extends { provider: string; env: Record<string, string> }>({ request }: { request: Request }): Promise<Request | undefined> => {
    const tool = PROVIDER_TOOL[request.provider];
    if (!tool || !deps.status()[tool]?.proxied) return undefined;
    // A proxy the user set for this launch is their choice.
    if (request.env.HTTPS_PROXY || request.env.https_proxy) return undefined;
    const id = (request as { agentId?: string }).agentId ?? "";
    const agent = /^[A-Za-z0-9._-]{1,100}$/.test(id) ? id : undefined;
    const env = recorderEnvIfReady(tool, { dir: deps.dir, port: deps.port, agent, home: deps.home }, deps.log);
    return env ? { ...request, env: { ...request.env, ...env } } : undefined;
  };
}

// ---------------------------------------------------------------------------------------------------

export interface HealthDeps {
  check(): Promise<boolean>;
  restart(): Promise<void>;
  failLimit?: number;
  intervalMs?: number;
  setTimer?(fn: () => void, ms: number): () => void;
  onChange?(healthy: boolean): void;
  /** Runs after every check (for example to look at a fault the recorder reports while it is up). */
  extra?(): Promise<void>;
}

/** Checks the recorder every 15 s and restarts its service after 3 failed checks in a row. */
export function createRecorderHealth(deps: HealthDeps) {
  const limit = deps.failLimit ?? HEALTH_FAIL_LIMIT;
  let failures = 0;
  let healthy: boolean | null = null;
  let restarts = 0;
  let stopTimer: (() => void) | undefined;
  let busy = false;
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const ok = await deps.check().catch(() => false);
      failures = ok ? 0 : failures + 1;
      if (!ok && failures >= limit) {
        failures = 0;
        restarts += 1;
        await deps.restart().catch(() => undefined);
      }
      if (healthy !== ok) {
        healthy = ok;
        deps.onChange?.(ok);
      }
      await deps.extra?.().catch(() => undefined);
    } finally {
      busy = false;
    }
  }
  return {
    tick,
    start() {
      stopTimer?.();
      const set = deps.setTimer ?? ((fn, ms) => {
        const id = setInterval(fn, ms);
        id.unref?.();
        return () => clearInterval(id);
      });
      stopTimer = set(() => void tick(), deps.intervalMs ?? HEALTH_EVERY_MS);
    },
    stop() {
      stopTimer?.();
      stopTimer = undefined;
    },
    state: () => ({ healthy, restarts }),
  };
}

/**
 * Does a client that trusts `ca` get through the recorder with HTTP/1.1, and does a WebSocket upgrade pass? It talks to the
 * recorder's own probe host, so no provider is called. A tool's own trust variable is checked by the end-to-end test.
 */
export async function probeRecorder(o: { port: number; ca: string; timeoutMs?: number }): Promise<{ http: boolean; upgrade: boolean }> {
  const timeoutMs = o.timeoutMs ?? 4000;
  const tunnel = () =>
    new Promise<tls.TLSSocket>((resolve, reject) => {
      const sock = net.connect(o.port, "127.0.0.1");
      const timer = setTimeout(() => (sock.destroy(), reject(new Error("timeout"))), timeoutMs);
      sock.once("error", (e) => (clearTimeout(timer), reject(e)));
      sock.once("connect", () => sock.write(`CONNECT ${PROBE_HOST}:443 HTTP/1.1\r\nHost: ${PROBE_HOST}:443\r\n\r\n`));
      let head = "";
      const onData = (c: Buffer) => {
        head += c.toString("latin1");
        if (!head.includes("\r\n\r\n")) return;
        sock.off("data", onData);
        if (!/^HTTP\/1\.1 200/.test(head)) return reject(new Error("refused"));
        const secure = tls.connect({ socket: sock, servername: PROBE_HOST, ca: o.ca, ALPNProtocols: ["http/1.1"] });
        secure.once("secureConnect", () => (clearTimeout(timer), resolve(secure)));
        secure.once("error", (e) => (clearTimeout(timer), reject(e)));
      };
      sock.on("data", onData);
    });
  const exchange = (request: string, done: (text: string) => boolean) =>
    tunnel().then(
      (secure) =>
        new Promise<string>((resolve) => {
          let text = "";
          const timer = setTimeout(() => (secure.destroy(), resolve(text)), timeoutMs);
          secure.on("data", (c) => {
            text += c.toString("latin1");
            if (done(text)) (clearTimeout(timer), secure.destroy(), resolve(text));
          });
          secure.on("close", () => (clearTimeout(timer), resolve(text)));
          secure.on("error", () => undefined);
          secure.write(request);
        }),
      () => "",
    );
  const [h, u] = await Promise.all([
    exchange(`GET /probe HTTP/1.1\r\nHost: ${PROBE_HOST}\r\nConnection: close\r\n\r\n`, (t) => t.includes('"probe"')),
    exchange(`GET /ws HTTP/1.1\r\nHost: ${PROBE_HOST}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`, (t) => t.includes("\r\n\r\n")),
  ]);
  return { http: /^HTTP\/1\.1 200/.test(h) && h.includes('"probe":"ok"'), upgrade: /^HTTP\/1\.1 101/.test(u) };
}

export interface RecorderServiceDeps extends RecorderInstallDeps {
  findBinary(tool: Tool): Promise<string | null>;
  /** Tests give answers; the default asks /healthz, runs the probe, and looks for the bundle file. */
  health?(): Promise<boolean>;
  probe?(): Promise<{ http: boolean; upgrade: boolean }>;
  bundleExists?(): Promise<boolean>;
  /** Runs the real tool against the recorder's probe host (no login, no provider). Without it only the generic probe runs. */
  toolProbe?(tool: Tool, binary: string): Promise<{ ok: boolean }>;
  /** The reason the recorder gives when it is up but cannot write its queue (for example ENOSPC), or null. */
  fault?(): Promise<string | null>;
  setTimer?(fn: () => void, ms: number): () => void;
}

/** The recorder's /healthz: up at all (200, or 503 when it cannot write its queue), and the reason for a 503. */
const healthz = (port: number) =>
  new Promise<{ alive: boolean; fault: string | null }>((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/healthz", timeout: 3000 }, (res) => {
      let text = "";
      res.on("data", (c: Buffer) => (text += c));
      res.on("end", () => resolve({ alive: res.statusCode === 200 || res.statusCode === 503, fault: res.statusCode === 503 ? (/^queue_unwritable (\S+)/.exec(text)?.[1] ?? "unknown") : null }));
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve({ alive: false, fault: null }));
  });

/** Install, health, capability check and the per-tool answer, in one place. */
export function createRecorderService(deps: RecorderServiceDeps) {
  const port = deps.port ?? RECORDER_PORT;
  const paths = recorderPaths(deps.dir, deps.home);
  const run = deps.exec ?? defaultExec;
  const health = deps.health ?? (async () => (await healthz(port)).alive);
  const faultOf = deps.fault ?? (async () => (await healthz(port)).fault);
  let lastFault: string | null = null;
  const probe = deps.probe ?? (async () => probeRecorder({ port, ca: await readFile(paths.ca, "utf8").catch(() => "") }));
  const bundleExists = deps.bundleExists ?? (() => stat(paths.bundle).then(() => true, () => false));
  let tools = Object.fromEntries(TOOLS.map((t) => [t, { proxied: false, reason: "not_checked" } as ToolCapability])) as Record<Tool, ToolCapability>;
  let supported = deps.platform === "darwin" || deps.platform === "linux";
  let lastHealthy: boolean | null = null;
  const listeners = new Set<() => void>();

  let checking: Promise<void> | null = null;
  const check = () => (checking ??= doCheck().finally(() => (checking = null)));

  async function doCheck() {
    const healthy = await health().catch(() => false);
    lastHealthy = healthy;
    lastFault = healthy ? await faultOf().catch(() => null) : null;
    const probed = healthy ? await probe().catch(() => ({ http: false, upgrade: false })) : { http: false, upgrade: false };
    const next = {} as Record<Tool, ToolCapability>;
    for (const tool of TOOLS) {
      const binary = await deps.findBinary(tool);
      if (!binary) next[tool] = { proxied: false, reason: "tool_not_found" };
      else if (!healthy) next[tool] = { proxied: false, reason: "recorder_down" };
      // Up, but it cannot write its queue, so it serves no provider traffic: a restart would not help.
      else if (lastFault) next[tool] = { proxied: false, reason: `recorder_cannot_write_${lastFault}` };
      else if (!probed.http || !probed.upgrade) next[tool] = { proxied: false, reason: "proxy_probe_failed" };
      else if (!(await bundleExists())) next[tool] = { proxied: false, reason: "bundle_missing" };
      // The tool itself must get through: its own proxy and trust handling is what a Node client cannot show.
      else if (deps.toolProbe && !(await deps.toolProbe(tool, binary).catch(() => ({ ok: false }))).ok) next[tool] = { proxied: false, reason: "tool_probe_failed" };
      else next[tool] = { proxied: true };
    }
    const changed = JSON.stringify(next) !== JSON.stringify(tools);
    tools = next;
    if (changed) for (const cb of listeners) cb();
  }

  const restart = async () => {
    if (deps.platform === "darwin") await run("/bin/launchctl", ["kickstart", "-k", `${target(deps)}/${LABEL}`]);
    else await run("systemctl", ["--user", "restart", `${UNIT}.service`]);
  };
  const monitor = createRecorderHealth({
    check: health,
    restart,
    setTimer: deps.setTimer,
    onChange: () => void check().catch(() => undefined),
    extra: async () => {
      const now = lastHealthy ? await faultOf().catch(() => null) : null;
      if (now !== lastFault) await check();
    },
  });

  async function waitFor(ok: () => Promise<boolean>, ms: number) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await ok()) return true;
      await new Promise((r) => setTimeout(r, 150));
    }
    return false;
  }

  return {
    paths,
    port,
    check,
    /** Called when the set of tools that can use the recorder changes. */
    subscribe(cb: () => void) {
      listeners.add(cb);
    },
    status(): RecorderStatus {
      return { supported, healthy: lastHealthy, restarts: monitor.state().restarts, tools };
    },
    /** Starts the periodic health check (start() does this too) and runs one round now: for tests. */
    watch: () => monitor.start(),
    tick: () => monitor.tick(),
    /** Installs the service, builds the trust bundle once the recorder has made its CA, checks the tools, and starts watching. */
    async start() {
      const result = await installRecorder(deps);
      supported = result === "installed";
      if (!supported) return;
      if (await waitFor(() => stat(paths.ca).then(() => true, () => false), 8000)) {
        await buildCaBundle({ file: paths.bundle, caPem: await readFile(paths.ca, "utf8"), platform: deps.platform, exec: run, readFile: (f) => readFile(f, "utf8") }).catch(() => deps.log("the trust bundle could not be built"));
      }
      await waitFor(health, 5000);
      await check();
      monitor.start();
    },
    /** The tools that go through the recorder, for the shell profile. */
    profile(): RecorderProfile {
      const ready: RecorderProfile["tools"] = [];
      for (const tool of TOOLS) {
        const env = tools[tool].proxied ? recorderEnvIfReady(tool, { dir: deps.dir, port, home: deps.home }, deps.log) : undefined;
        if (env) ready.push({ tool, env });
      }
      return { port, tools: ready };
    },
    stop() {
      monitor.stop();
    },
    async wipe() {
      monitor.stop();
      await removeRecorder(deps);
      tools = Object.fromEntries(TOOLS.map((t) => [t, { proxied: false, reason: "not_installed" } as ToolCapability])) as Record<Tool, ToolCapability>;
      lastHealthy = null;
    },
  };
}

export type RecorderService = ReturnType<typeof createRecorderService>;
