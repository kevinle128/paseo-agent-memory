import { execFile } from "node:child_process";
import { createHmac } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import net from "node:net";
import { dirname, join, win32 } from "node:path";
import tls from "node:tls";
import type { RecorderProfile } from "./account-env";
import { pluginInstallDir } from "./data-dir";
import { writeAtomic } from "./harness-files";
import { gitForWindowsRoots } from "./harness-paths";
import { taskkillExe } from "./hooks-installer";
import type { Tool } from "./login-store";
import { launchdPlist, systemdUnit } from "./watchdog";

/**
 * The recorder is a separate OS service (launchd agent, systemd user unit or Windows Scheduled Task) so that a crash of the plugin or of Paseo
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

export const RECORDER_FILES = ["recorder.mjs", "http-parser.mjs", "netstat.mjs", "pki.mjs", "quota.mjs", "rewrite.mjs", "ws.mjs"] as const;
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
/** One tool's own probe runs 25 s; the check never waits longer than this for it. */
const TOOL_CHECK_MS = 45_000;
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
    /** Windows: the script that registers the Scheduled Task, and the file in which the recorder writes its pid. */
    task: join(dir, "recorder-task.ps1"),
    pidFile: join(data, "recorder.json"),
  };
}

export type Exec = (file: string, args: string[]) => Promise<{ ok: boolean; out: string }>;
const defaultExec: Exec = (file, args) => new Promise((resolve) => execFile(file, args, { timeout: 20_000, maxBuffer: 8 << 20, windowsHide: true }, (error, stdout, stderr) => resolve({ ok: !error, out: `${stdout}${stderr}` })));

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
  /** Windows: does this file exist (Git's openssl). Tests give an answer. */
  exists?(file: string): boolean;
  /** Windows: the wait between two looks at a recorder process that is ending. */
  settleMs?: number;
  log(message: string): void;
}

// ---------------------------------------------------------------------------------------------------
// Windows: the recorder is a Scheduled Task. A logon trigger plus a trigger that repeats every minute replace KeepAlive and
// Restart=always (the task setting RestartCount does not restart it); IgnoreNew keeps one copy running.

const TASK = "AgentMemoryRecorder";
const q = (value: string) => value.replace(/'/g, "''");
const psArgs = (script: string) => ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script];
/** PowerShell 5.1 reads a script without a byte order mark as ANSI, which breaks a profile path with non-ASCII letters. */
const BOM = "\uFEFF";

/** The first openssl.exe of Git for Windows (it is the only openssl a Windows machine is likely to have). */
function opensslBin(vars: NodeJS.ProcessEnv, exists: (file: string) => boolean): string | null {
  for (const root of gitForWindowsRoots(vars)) {
    for (const sub of [["usr", "bin"], ["mingw64", "bin"]]) {
      const file = win32.join(root, ...sub, "openssl.exe");
      if (exists(file)) return file;
    }
  }
  return null;
}

/**
 * conhost --headless hides the console window. The task runs cmd, which sets the variables the recorder needs and appends its
 * output to the log.
 */
function winTaskScript(o: { exe: string; script: string; config: string; log: string; openssl: string | null }): string {
  const set = (name: string, value: string) => `set "${name}=${value}"&& `;
  const cmd = `/d /s /c "${set("ELECTRON_RUN_AS_NODE", "1")}${o.openssl ? set("OPENSSL_BIN", o.openssl) : ""}"${o.exe}" "${o.script}" "${o.config}" >> "${o.log}" 2>&1"`;
  return [
    `$a=New-ScheduledTaskAction -Execute 'conhost.exe' -Argument '--headless cmd.exe ${q(cmd)}'`,
    `$t=@((New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME),(New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650)))`,
    `$s=New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries`,
    `$p=New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited`,
    `Register-ScheduledTask -TaskName ${TASK} -Action $a -Trigger $t -Settings $s -Principal $p -Force|Out-Null`,
    `Start-ScheduledTask -TaskName ${TASK}`,
    "",
  ].join("\r\n");
}

/**
 * Who listens on the port, and every process that runs a recorder.mjs (not its cmd, conhost or PowerShell wrapper), with the
 * start time in epoch ms. `ok` is false when the listeners or the process list could not be read (only Get-NetTCPConnection's
 * own no-match error, CmdletizationQuery_NotFound, is an empty read; a missing command, also ObjectNotFound, is not), and
 * `hidden` names the listeners whose command line could not be read: in these cases the inventory cannot prove that no
 * recorder runs.
 */
const OWNER_SCRIPT = (port: number) =>
  [
    `$ok=$true`,
    `$l=@()`,
    `try{$l=@(Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort ${port} -State Listen -ErrorAction Stop|ForEach-Object{[int]$_.OwningProcess})}catch{if($_.FullyQualifiedErrorId -notlike 'CmdletizationQuery_NotFound*'){$ok=$false}}`,
    `$all=@()`,
    `try{$all=@(Get-CimInstance Win32_Process -ErrorAction Stop)}catch{$ok=$false}`,
    `$p=@($all|Where-Object{$_.CommandLine -like '*recorder.mjs*' -and $_.Name -notmatch '^(cmd|conhost|powershell|pwsh)\\.exe$'}|ForEach-Object{[pscustomobject]@{pid=[int]$_.ProcessId;created=[int64]([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds();cmd=$_.CommandLine}})`,
    `$h=@($l|Where-Object{$id=$_;$c=@($all|Where-Object{[int]$_.ProcessId -eq $id});$c.Count -eq 0 -or -not $c[0].CommandLine})`,
    `[pscustomobject]@{ok=$ok;listen=$l;procs=$p;hidden=$h}|ConvertTo-Json -Compress -Depth 4`,
  ].join(";");

/** The recorder writes its start time after it made its CA, so its process is older than the file says, never younger. */
const STARTED_BEFORE_MS = 120_000;
const STARTED_AFTER_MS = 5_000;

export type RecorderOwner = { state: "ours"; pid: number } | { state: "none" } | { state: "unsure" };
const list = <T>(value: T | T[] | null | undefined): T[] => (value == null ? [] : Array.isArray(value) ? value : [value]);

/**
 * The one check before the plugin stops a recorder process. The pid in `recorder.json` is the recorder only when it
 * listens on the recorder's port, started when the file says, and runs this plugin's recorder.mjs with this plugin's
 * config.json. A recorder process that this does not prove (still starting, a stale file, a reused pid) is "unsure", and
 * nothing is stopped. "none" means no process of the plugin's recorder exists.
 */
export async function ownsRecorder(run: Exec, p: ReturnType<typeof recorderPaths>, port: number): Promise<RecorderOwner> {
  const got = await run("powershell.exe", psArgs(OWNER_SCRIPT(port)));
  const line = got.out.split(/\r?\n/).reverse().find((l) => l.startsWith("{"));
  if (!got.ok || !line) return { state: "unsure" };
  type Proc = { pid: number; created: number; cmd: string };
  let seen: { ok?: boolean; listen?: number | number[]; procs?: Proc | Proc[]; hidden?: number | number[] };
  try {
    seen = JSON.parse(line);
  } catch {
    return { state: "unsure" };
  }
  // A listener or process list that could not be read, or a listener whose command line is hidden, proves nothing.
  if (seen.ok === false || list(seen.hidden).length > 0) return { state: "unsure" };
  const config = p.config.toLowerCase();
  const mine = list(seen.procs).filter((proc) => proc.cmd.toLowerCase().includes(config) && proc.cmd.toLowerCase().includes("recorder.mjs"));
  if (mine.length === 0) return { state: "none" };
  const file = await readFile(p.pidFile, "utf8").then((text) => JSON.parse(text) as { pid?: number; port?: number; startedAt?: number }, () => null);
  const only = mine[0]!;
  const proven =
    mine.length === 1 &&
    file?.pid === only.pid &&
    file.port === port &&
    typeof file.startedAt === "number" &&
    list(seen.listen).includes(only.pid) &&
    only.created <= file.startedAt + STARTED_AFTER_MS &&
    only.created >= file.startedAt - STARTED_BEFORE_MS;
  return proven ? { state: "ours", pid: only.pid } : { state: "unsure" };
}

/**
 * Ends the recorder process and waits until it is gone. `conhost --headless` leaves the recorder alive when the task stops,
 * so it is ended by its pid, and only when `ownsRecorder` proves it is the recorder. Returns false when a recorder process is
 * left that was not stopped or did not end: the caller keeps the files it would have deleted.
 */
async function stopRecorder(d: { run: Exec; paths: ReturnType<typeof recorderPaths>; port: number; vars?: NodeJS.ProcessEnv; settleMs?: number; log(message: string): void }, tries = 4): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    const owner = await ownsRecorder(d.run, d.paths, d.port);
    if (owner.state === "none") return true;
    if (owner.state === "ours") await d.run(taskkillExe(d.vars ?? process.env), ["/PID", String(owner.pid), "/T", "/F"]);
    else if (i === 0) d.log("a recorder process could not be identified as the plugin's own; it is not stopped");
    await new Promise((r) => setTimeout(r, d.settleMs ?? 1000));
  }
  return false;
}

const target = (d: RecorderInstallDeps) => `gui/${d.uid ?? process.getuid?.() ?? 501}`;

/**
 * Copies the recorder, writes its config and its service file, and loads the service. It is called again at every start:
 * a changed file restarts a running service, and an unchanged install does nothing.
 */
export async function installRecorder(d: RecorderInstallDeps): Promise<"installed" | "unsupported"> {
  if (d.platform !== "darwin" && d.platform !== "linux" && d.platform !== "win32") return "unsupported";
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
  } else if (d.platform === "win32") {
    const openssl = opensslBin(d.env ?? process.env, d.exists ?? existsSync);
    // Without it the recorder cannot make its CA and stops; the tools then show recorder_down and go direct.
    if (!openssl) d.log("openssl of Git for Windows was not found; the recorder cannot start");
    const before = await readFile(p.task, "utf8").catch(() => null);
    const text = BOM + winTaskScript({ exe: node, script, config: p.config, log: p.log, openssl });
    await writeAtomic(p.task, text);
    const registered = (await run("powershell.exe", psArgs(`Get-ScheduledTask -TaskName ${TASK} -ErrorAction Stop|Out-Null`))).ok;
    if (!registered || before !== text || changed) {
      if (registered) await stopRecorder({ run, paths: p, port: d.port ?? RECORDER_PORT, vars: d.env, settleMs: d.settleMs, log: d.log });
      if (!(await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", p.task])).ok) d.log("recorder task could not be registered");
    }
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
export async function removeRecorder(d: Omit<RecorderInstallDeps, "pluginDir" | "node" | "port">): Promise<void> {
  if (d.platform !== "darwin" && d.platform !== "linux" && d.platform !== "win32") return;
  const run = d.exec ?? defaultExec;
  const p = recorderPaths(d.dir, d.home);
  if (d.platform === "darwin") {
    await run("/bin/launchctl", ["bootout", `${target(d)}/${LABEL}`]);
    await rm(p.plist, { force: true });
  } else if (d.platform === "win32") {
    // The task goes first, so its repeat trigger cannot start a new recorder while this one is stopped. Nothing is deleted
    // under a recorder that is still running: its queue and its files stay until a later removal finds it ended.
    await run("powershell.exe", psArgs(`Unregister-ScheduledTask -TaskName ${TASK} -Confirm:$false -ErrorAction SilentlyContinue`));
    if (!(await stopRecorder({ run, paths: p, port: RECORDER_PORT, vars: d.env, settleMs: d.settleMs, log: d.log }, 15))) {
      d.log("the recorder is still running; its files are kept");
      throw new Error("recorder_still_running");
    }
    await rm(p.task, { force: true });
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
  if (o.platform === "win32") {
    // Node reads the Windows certificate store itself; a Node without the call gets the Mozilla roots.
    const t = tls as unknown as { getCACertificates?: (type: string) => string[] };
    try {
      roots = (t.getCACertificates?.("system") ?? tls.rootCertificates).join("\n");
    } catch {
      roots = tls.rootCertificates.join("\n");
    }
  } else if (o.platform === "darwin") {
    const got = await o.exec("security", ["find-certificate", "-a", "-p", "/System/Library/Keychains/SystemRootCertificates.keychain", "/Library/Keychains/System.keychain"]);
    if (got.ok) roots = got.out;
  }
  for (const file of roots || o.platform === "win32" ? [] : LINUX_ROOT_FILES) {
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
  let halted = false;
  let current: Promise<void> | undefined;
  async function step() {
    const ok = await deps.check().catch(() => false);
    // After halt() nothing restarts the recorder or runs a check: a log out is removing it.
    if (halted) return;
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
    if (!halted) await deps.extra?.().catch(() => undefined);
  }
  function tick() {
    if (busy || halted) return Promise.resolve();
    busy = true;
    current = step().finally(() => {
      busy = false;
    });
    return current;
  }
  return {
    tick,
    /** Stops the timer, forbids any later tick until start(), and waits for the tick that is running. */
    async halt() {
      halted = true;
      stopTimer?.();
      stopTimer = undefined;
      await current?.catch(() => undefined);
    },
    start() {
      halted = false;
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
  toolProbe?(tool: Tool, binary: string, signal?: AbortSignal): Promise<{ ok: boolean }>;
  /** The longest the check waits for one tool's probe before it counts as failed. */
  probeLimitMs?: number;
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
  let supported = deps.platform === "darwin" || deps.platform === "linux" || deps.platform === "win32";
  let lastHealthy: boolean | null = null;
  const listeners = new Set<() => void>();
  // A log out that could not remove the recorder's queue (Windows, recorder still running): its rows belong to the old
  // login, so nothing is uploaded and no recorder is installed until a later removal succeeds. The file survives a restart.
  const pendingFile = join(deps.dir, "recorder-removal-pending");
  let removalPending = existsSync(pendingFile);

  // One controller per run between a start and the next log out. A log out aborts it: the probes stop, and a check or a
  // start that began before it neither publishes nor starts anything afterwards.
  let life = new AbortController();
  let starting: Promise<void> | null = null;
  let checking: Promise<void> | null = null;
  const check = () => (checking ??= doCheck(life.signal).finally(() => (checking = null)));

  /** The probe's answer, or `fallback` when it does not come within the limit or the run is cancelled. */
  const within = <T>(work: Promise<T>, signal: AbortSignal, fallback: T) =>
    new Promise<T>((resolve) => {
      const done = (value: T) => (clearTimeout(timer), signal.removeEventListener("abort", cancel), resolve(value));
      const cancel = () => done(fallback);
      const timer = setTimeout(cancel, deps.probeLimitMs ?? TOOL_CHECK_MS);
      timer.unref?.();
      signal.addEventListener("abort", cancel, { once: true });
      work.then(done, () => done(fallback));
    });

  async function capabilityOf(tool: Tool, healthy: boolean, probed: { http: boolean; upgrade: boolean }, signal: AbortSignal): Promise<ToolCapability> {
    const binary = await deps.findBinary(tool);
    if (!binary) return { proxied: false, reason: "tool_not_found" };
    if (!healthy) return { proxied: false, reason: "recorder_down" };
    // Up, but it cannot write its queue, so it serves no provider traffic: a restart would not help.
    if (lastFault) return { proxied: false, reason: `recorder_cannot_write_${lastFault}` };
    if (!probed.http || !probed.upgrade) return { proxied: false, reason: "proxy_probe_failed" };
    if (!(await bundleExists())) return { proxied: false, reason: "bundle_missing" };
    // The tool itself must get through: its own proxy and trust handling is what a Node client cannot show.
    if (deps.toolProbe && !(await within(deps.toolProbe(tool, binary, signal), signal, { ok: false })).ok) return { proxied: false, reason: "tool_probe_failed" };
    return { proxied: true };
  }

  async function doCheck(signal: AbortSignal) {
    const healthy = await health().catch(() => false);
    if (signal.aborted) return;
    lastHealthy = healthy;
    lastFault = healthy ? await faultOf().catch(() => null) : null;
    const probed = healthy ? await probe().catch(() => ({ http: false, upgrade: false })) : { http: false, upgrade: false };
    // The tools are probed at the same time and each answer is published when it arrives, so a tool whose probe hangs
    // never holds the others back.
    await Promise.all(
      TOOLS.map(async (tool) => {
        const answer = await capabilityOf(tool, healthy, probed, signal).catch((): ToolCapability => ({ proxied: false, reason: "tool_probe_failed" }));
        if (signal.aborted) return;
        const changed = JSON.stringify(answer) !== JSON.stringify(tools[tool]);
        tools = { ...tools, [tool]: answer };
        if (changed) for (const cb of listeners) cb();
      }),
    );
  }

  const restart = async () => {
    if (deps.platform === "darwin") await run("/bin/launchctl", ["kickstart", "-k", `${target(deps)}/${LABEL}`]);
    else if (deps.platform === "win32") {
      await stopRecorder({ run, paths, port, vars: deps.env, settleMs: deps.settleMs, log: deps.log });
      await run("powershell.exe", psArgs(`Start-ScheduledTask -TaskName ${TASK}`));
    } else await run("systemctl", ["--user", "restart", `${UNIT}.service`]);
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

  async function waitFor(ok: () => Promise<boolean>, ms: number, signal: AbortSignal) {
    const end = Date.now() + ms;
    while (Date.now() < end && !signal.aborted) {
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
      if (life.signal.aborted) life = new AbortController();
      if (removalPending) {
        if (!(await removeRecorder(deps).then(() => true, () => false))) return;
        await rm(pendingFile, { force: true });
        removalPending = false;
      }
      const { signal } = life;
      // A log out while this runs aborts the signal: every wait ends, and nothing is started after the abort.
      const work = (async () => {
        const result = await installRecorder(deps);
        if (signal.aborted) return;
        supported = result === "installed";
        if (!supported) return;
        if (await waitFor(() => stat(paths.ca).then(() => true, () => false), 8000, signal)) {
          const caPem = await readFile(paths.ca, "utf8");
          if (signal.aborted) return;
          await buildCaBundle({ file: paths.bundle, caPem, platform: deps.platform, exec: run, readFile: (f) => readFile(f, "utf8") }).catch(() => deps.log("the trust bundle could not be built"));
        }
        await waitFor(health, 5000, signal);
        if (signal.aborted) return;
        await check();
        if (signal.aborted) return;
        monitor.start();
      })();
      starting = work;
      try {
        await work;
      } finally {
        if (starting === work) starting = null;
      }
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
    /** True while the queue of an earlier login may still be on disk: capture uploads wait. */
    removalPending: () => removalPending,
    async wipe() {
      // Cancel what is running and wait for it, so nothing starts or publishes after the files are gone.
      life.abort();
      await monitor.halt();
      await starting?.catch(() => undefined);
      await checking?.catch(() => undefined);
      try {
        await removeRecorder(deps);
      } catch (error) {
        removalPending = true;
        await writeFile(pendingFile, "").catch(() => deps.log("the pending recorder removal could not be noted"));
        throw error;
      }
      // A removal that worked leaves nothing of an earlier login, whatever an earlier failed one noted.
      await rm(pendingFile, { force: true });
      removalPending = false;
      tools = Object.fromEntries(TOOLS.map((t) => [t, { proxied: false, reason: "not_installed" } as ToolCapability])) as Record<Tool, ToolCapability>;
      lastHealthy = null;
    },
  };
}

export type RecorderService = ReturnType<typeof createRecorderService>;
