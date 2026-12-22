import { execFile } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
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
const TASK = "AgentMemoryRecorder";
const PROBE_HOST = "probe.agent-memory.invalid";
const TOOLS: readonly Tool[] = ["claude", "codex", "agy"];
/** One tool's own probe runs 25 s; the check never waits longer than this for it. */
const TOOL_CHECK_MS = 45_000;
/** After a restart or a rebuild the recorder gets this long to answer /healthz. */
const RECOVER_WAIT_MS = 8000;
/** One health call never holds a check longer than this, whatever the listener does. */
const HEALTH_CALL_MS = 5000;
const PROVIDER_TOOL: Record<string, Tool> = { claude: "claude", codex: "codex", antigravity: "agy" };

/**
 * What names one recorder on the machine: the launchd label, the systemd unit, the Scheduled Task and the port. There is one
 * recorder per machine and user, so every Paseo home uses the production identity: a second recorder on another port would
 * write to the same queue folder with its own sequence counter, and old sessions would keep the first port.
 */
export interface RecorderIdentity {
  label: string;
  unit: string;
  task: string;
  port: number;
}
export const PRODUCTION_RECORDER: RecorderIdentity = { label: LABEL, unit: UNIT, task: TASK, port: RECORDER_PORT };
/** Test only: a suite that starts its own plugin sets this to a short word, and its recorder gets names and a port of its own. */
export const RECORDER_ID_ENV = "PASEO_AGENT_MEMORY_RECORDER_ID";

/**
 * The production identity, unless a test gave a suffix. The suffix is added to the label, unit and task name, and the port is
 * derived from it (20000-29999, below the ephemeral ranges). A suffix that is not a plain word is refused rather than
 * ignored, because ignoring it would point a test at the live recorder.
 */
export function recorderIdentity(suffix?: string): RecorderIdentity {
  if (!suffix) return PRODUCTION_RECORDER;
  if (!/^[A-Za-z0-9]{1,24}$/.test(suffix)) throw new Error(`${RECORDER_ID_ENV} must be 1 to 24 letters or digits`);
  const digest = createHash("sha256").update(suffix).digest();
  return { label: `${LABEL}-${suffix}`, unit: `${UNIT}-${suffix}`, task: `${TASK}${suffix}`, port: 20_000 + (digest.readUInt16BE(0) % 10_000) };
}

export function recorderPaths(dir: string, home = homedir(), id: RecorderIdentity = PRODUCTION_RECORDER) {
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
    plist: join(home, "Library", "LaunchAgents", `${id.label}.plist`),
    unit: join(home, ".config", "systemd", "user", `${id.unit}.service`),
    /** Windows: the script that registers the Scheduled Task, and the file in which the recorder writes its pid. */
    task: join(dir, "recorder-task.ps1"),
    /** Windows: the batch file that the task runs; it starts the recorder. */
    run: join(dir, "recorder-run.cmd"),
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
  /** The names of this recorder's service. Without it the machine's production recorder is meant. */
  identity?: RecorderIdentity;
  /** Build the service again even when it looks loaded and unchanged (a recorder that is loaded but does not answer). */
  force?: boolean;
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

/**
 * What launchctl says when this job is not loaded: that is the state a bootout wants, not a failure. Other "could not find"
 * answers (a missing domain, a bad target) are failures.
 */
export const JOB_ABSENT = /no such process|could not find specified service|could not find service "[^"]*" in domain/i;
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
 * The batch file that starts the recorder: it sets the variables the recorder needs and appends its output to the log.
 * The paths live here and not in the task's command line, because conhost --headless parses that line again and drops
 * nested quotes, which splits a path with a space (C:\Program Files\...) into two arguments. cmd reads a batch file in
 * the console code page, so the file switches to UTF-8 first and is written as UTF-8 without a byte order mark.
 */
function winRunCmd(o: { exe: string; script: string; config: string; log: string; openssl: string | null }): string {
  const v = (value: string) => value.replace(/%/g, "%%");
  return [
    "@echo off",
    "chcp 65001 >nul",
    'set "ELECTRON_RUN_AS_NODE=1"',
    ...(o.openssl ? [`set "OPENSSL_BIN=${v(o.openssl)}"`] : []),
    `"${v(o.exe)}" "${v(o.script)}" "${v(o.config)}" >> "${v(o.log)}" 2>&1`,
    "",
  ].join("\r\n");
}

/** conhost --headless hides the console window. The task's command line holds one quoted path only: the batch file. */
function winTaskScript(o: { task: string; run: string }): string {
  return [
    `$a=New-ScheduledTaskAction -Execute 'conhost.exe' -Argument '--headless cmd.exe /d /c "${q(o.run)}"'`,
    `$t=@((New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME),(New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650)))`,
    `$s=New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries`,
    `$p=New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited`,
    `Register-ScheduledTask -TaskName ${o.task} -Action $a -Trigger $t -Settings $s -Principal $p -Force|Out-Null`,
    `Start-ScheduledTask -TaskName ${o.task}`,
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
 * a changed file restarts a running service, and an unchanged install does nothing (with `force`, the service is built
 * again). The answer is "not_loaded" when the files are in place but the OS did not load or start the service.
 */
export async function installRecorder(d: RecorderInstallDeps): Promise<"installed" | "not_loaded" | "unsupported"> {
  if (d.platform !== "darwin" && d.platform !== "linux" && d.platform !== "win32") return "unsupported";
  const run = d.exec ?? defaultExec;
  const id = d.identity ?? PRODUCTION_RECORDER;
  const p = recorderPaths(d.dir, d.home, id);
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
  await put(p.config, JSON.stringify({ dir: p.data, port: d.port ?? id.port, bridgeFile: join(d.dir, "sub-endpoint") }));
  const node = d.node ?? process.execPath;
  const script = join(p.code, "recorder.mjs");
  const path = [...new Set([dirname(node), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"])].join(":");
  let loadedOk = true;
  if (d.platform === "darwin") {
    const before = await readFile(p.plist, "utf8").catch(() => null);
    const text = launchdPlist({ label: id.label, node, script, config: p.config, log: p.log, path, throttle: 2 });
    await mkdir(dirname(p.plist), { recursive: true });
    await writeAtomic(p.plist, text);
    // A job that is not loaded is the normal case for bootout; any other failure leaves the old job in place, and loading on top of it would not replace it.
    const out = before !== text || d.force ? await run("/bin/launchctl", ["bootout", `${target(d)}/${id.label}`]) : { ok: true, out: "" };
    if (!out.ok && !JOB_ABSENT.test(out.out)) {
      loadedOk = false;
      d.log("recorder service could not be unloaded");
    } else {
      const loaded = await run("/bin/launchctl", ["print", `${target(d)}/${id.label}`]);
      if (!loaded.ok) {
        loadedOk = (await run("/bin/launchctl", ["bootstrap", target(d), p.plist])).ok;
        if (!loadedOk) d.log("recorder service could not be loaded");
      } else if (changed && before === text) {
        loadedOk = (await run("/bin/launchctl", ["kickstart", "-k", `${target(d)}/${id.label}`])).ok;
        if (!loadedOk) d.log("recorder service could not be restarted");
      }
    }
  } else if (d.platform === "win32") {
    const openssl = opensslBin(d.env ?? process.env, d.exists ?? existsSync);
    // Without it the recorder cannot make its CA and stops; the tools then show recorder_down and go direct.
    if (!openssl) d.log("openssl of Git for Windows was not found; the recorder cannot start");
    // A changed batch file (Paseo moved, Git's openssl found) counts as a change, so the running recorder is replaced.
    await put(p.run, winRunCmd({ exe: node, script, config: p.config, log: p.log, openssl }));
    const before = await readFile(p.task, "utf8").catch(() => null);
    const text = BOM + winTaskScript({ task: id.task, run: p.run });
    await writeAtomic(p.task, text);
    const registered = (await run("powershell.exe", psArgs(`Get-ScheduledTask -TaskName ${id.task} -ErrorAction Stop|Out-Null`))).ok;
    if (!registered || before !== text || changed || d.force) {
      const stopped = !registered || (await stopRecorder({ run, paths: p, port: d.port ?? id.port, vars: d.env, settleMs: d.settleMs, log: d.log }));
      const done = (await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", p.task])).ok;
      if (!done) d.log("recorder task could not be registered");
      loadedOk = stopped && done;
    }
  } else {
    const before = await readFile(p.unit, "utf8").catch(() => null);
    const text = systemdUnit({ node, script, config: p.config, path, description: "Agent-Memory recorder: sits between the coding tools and their providers", restartSec: 2 });
    await mkdir(dirname(p.unit), { recursive: true });
    await writeAtomic(p.unit, text);
    // Without the reload systemd runs the old unit text, so the service is not what was installed.
    if (!(await run("systemctl", ["--user", "daemon-reload"])).ok) {
      loadedOk = false;
      d.log("recorder service could not be reloaded");
    }
    const active = await run("systemctl", ["--user", "is-active", `${id.unit}.service`]);
    let started = true;
    if ((before !== text || changed || d.force) && active.ok) started = (await run("systemctl", ["--user", "restart", `${id.unit}.service`])).ok;
    else if (!active.ok) started = (await run("systemctl", ["--user", "enable", "--now", `${id.unit}.service`])).ok;
    if (!started) d.log("recorder service could not be started");
    loadedOk = loadedOk && started;
  }
  return loadedOk ? "installed" : "not_loaded";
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
  const id = d.identity ?? PRODUCTION_RECORDER;
  const p = recorderPaths(d.dir, d.home, id);
  if (d.platform === "darwin") {
    await run("/bin/launchctl", ["bootout", `${target(d)}/${id.label}`]);
    await rm(p.plist, { force: true });
  } else if (d.platform === "win32") {
    // The task goes first, so its repeat trigger cannot start a new recorder while this one is stopped. Nothing is deleted
    // under a recorder that is still running: its queue and its files stay until a later removal finds it ended.
    await run("powershell.exe", psArgs(`Unregister-ScheduledTask -TaskName ${id.task} -Confirm:$false -ErrorAction SilentlyContinue`));
    if (!(await stopRecorder({ run, paths: p, port: id.port, vars: d.env, settleMs: d.settleMs, log: d.log }, 15))) {
      d.log("the recorder is still running; its files are kept");
      throw new Error("recorder_still_running");
    }
    await rm(p.task, { force: true });
    await rm(p.run, { force: true });
  } else {
    await run("systemctl", ["--user", "disable", "--now", `${id.unit}.service`]);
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
  /** True after the service was restarted and built again and the recorder still does not answer; clears when it answers. */
  recoveryFailed: boolean;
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

/** After a failed recovery the next tries wait 1, 2, 4 and then 8 ticks, so a recorder that cannot start is not hammered. */
const MAX_BACKOFF_TICKS = 8;

export interface HealthDeps {
  check(): Promise<boolean>;
  /** Brings the recorder back; true only when it answers afterwards. */
  restart(): Promise<boolean>;
  failLimit?: number;
  intervalMs?: number;
  setTimer?(fn: () => void, ms: number): () => void;
  onChange?(healthy: boolean): void;
  /** Runs after every check (for example to look at a fault the recorder reports while it is up). */
  extra?(): Promise<void>;
}

/** Checks the recorder every 15 s and runs a recovery after 3 failed checks in a row, with a growing wait after a failed one. */
export function createRecorderHealth(deps: HealthDeps) {
  const limit = deps.failLimit ?? HEALTH_FAIL_LIMIT;
  let failures = 0;
  let healthy: boolean | null = null;
  let restarts = 0;
  let stopTimer: (() => void) | undefined;
  let busy = false;
  let halted = false;
  let current: Promise<void> | undefined;
  let failedRecoveries = 0;
  let waitTicks = 0;
  async function step() {
    const ok = await deps.check().catch(() => false);
    // After halt() nothing restarts the recorder or runs a check: a log out is removing it.
    if (halted) return;
    failures = ok ? 0 : failures + 1;
    if (ok) {
      failedRecoveries = 0;
      waitTicks = 0;
    } else if (failures >= limit) {
      if (waitTicks > 0) waitTicks -= 1;
      else {
        restarts += 1;
        const back = await deps.restart().catch(() => false);
        if (halted) return;
        if (back) {
          failures = 0;
          failedRecoveries = 0;
        } else {
          failedRecoveries += 1;
          waitTicks = Math.min(2 ** (failedRecoveries - 1), MAX_BACKOFF_TICKS);
        }
      }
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
  /** The tag of the recorder that answers on the port (another Paseo home's recorder has a tag of its own), or null. */
  owner?(): Promise<string | null>;
  setTimer?(fn: () => void, ms: number): () => void;
  /** The longest a recovery step waits for the recorder to answer. */
  recoverWaitMs?: number;
  /** The longest one health call may take before it counts as failed. */
  healthLimitMs?: number;
}

/**
 * The tag the recorder puts in its /healthz answer: a digest of its data folder (not a secret). It tells this plugin's recorder
 * from any other process that listens on the port and answers 200.
 */
export const recorderTag = (dataDir: string) => createHash("sha256").update(dataDir).digest("hex").slice(0, 16);

/**
 * The recorder's /healthz: up at all (200, or 503 when it cannot write its queue), as this plugin's recorder, the reason for a
 * 503, and the tag of whichever recorder answered.
 */
const healthz = (port: number, tag: string) =>
  new Promise<{ alive: boolean; fault: string | null; owner: string | null }>((resolve) => {
    let settled = false;
    const finish = (value: { alive: boolean; fault: string | null; owner: string | null }) => {
      if (settled) return;
      settled = true;
      clearTimeout(limit);
      resolve(value);
    };
    const down = { alive: false, fault: null, owner: null };
    // An absolute limit: the request's own timeout counts idle time only, so a listener that trickles bytes would hold it.
    const limit = setTimeout(() => (req.destroy(), finish(down)), 3000);
    limit.unref?.();
    const req = http.get({ host: "127.0.0.1", port, path: "/healthz" }, (res) => {
      let text = "";
      res.on("data", (c: Buffer) => {
        if (text.length < 4096) text += c;
      });
      // A response that ends early (aborted, reset) is not an answer, whatever its status line said.
      res.on("end", () => {
        const owner = res.headers["x-pam-recorder"];
        if (!res.complete || typeof owner !== "string") return finish(down);
        if (owner !== tag) return finish({ ...down, owner });
        finish({ alive: res.statusCode === 200 || res.statusCode === 503, fault: res.statusCode === 503 ? (/^queue_unwritable (\S+)/.exec(text)?.[1] ?? "unknown") : null, owner });
      });
      res.on("error", () => finish(down));
      res.on("close", () => finish(down));
    });
    req.on("error", () => finish(down));
  });

/** Install, health, capability check and the per-tool answer, in one place. */
export function createRecorderService(deps: RecorderServiceDeps) {
  const id = deps.identity ?? PRODUCTION_RECORDER;
  const port = deps.port ?? id.port;
  const paths = recorderPaths(deps.dir, deps.home, id);
  const run = deps.exec ?? defaultExec;
  const tag = recorderTag(paths.data);
  const health = deps.health ?? (async () => (await healthz(port, tag)).alive);
  const faultOf = deps.fault ?? (async () => (await healthz(port, tag)).fault);
  // A test that gives its own health answer never asks the real port.
  const ownerOf = deps.owner ?? (deps.health ? async () => null : async () => (await healthz(port, tag)).owner);
  let lastFault: string | null = null;
  const probe = deps.probe ?? (async () => probeRecorder({ port, ca: await readFile(paths.ca, "utf8").catch(() => "") }));
  /** The bundle is usable when it holds certificates and the recorder's CA; an empty or cut file is as bad as none. */
  const bundleExists =
    deps.bundleExists ??
    (async () => {
      const [bundle, ca] = await Promise.all([readFile(paths.bundle, "utf8").catch(() => ""), readFile(paths.ca, "utf8").catch(() => "")]);
      return bundle.includes("BEGIN CERTIFICATE") && ca.trim() !== "" && bundle.includes(ca.trim());
    });
  let tools = Object.fromEntries(TOOLS.map((t) => [t, { proxied: false, reason: "not_checked" } as ToolCapability])) as Record<Tool, ToolCapability>;
  let supported = deps.platform === "darwin" || deps.platform === "linux" || deps.platform === "win32";
  let lastHealthy: boolean | null = null;
  let recoveryFailed = false;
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
  const within = <T>(work: Promise<T>, signal: AbortSignal, fallback: T, ms = deps.probeLimitMs ?? TOOL_CHECK_MS) =>
    new Promise<T>((resolve) => {
      const done = (value: T) => (clearTimeout(timer), signal.removeEventListener("abort", cancel), resolve(value));
      const cancel = () => done(fallback);
      const timer = setTimeout(cancel, ms);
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
    const healthy = await within(health(), signal, false, deps.healthLimitMs ?? HEALTH_CALL_MS);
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

  /** Asks the OS to restart the service. False when the command failed (a job that is not loaded cannot be restarted). */
  const restartService = async (): Promise<boolean> => {
    if (deps.platform === "darwin") return (await run("/bin/launchctl", ["kickstart", "-k", `${target(deps)}/${id.label}`])).ok;
    if (deps.platform === "win32") {
      // The task is started even when the old process could not be identified (IgnoreNew keeps one copy), but the restart
      // does not count as done: a recorder that was not ended has not been restarted.
      const stopped = await stopRecorder({ run, paths, port, vars: deps.env, settleMs: deps.settleMs, log: deps.log });
      return (await run("powershell.exe", psArgs(`Start-ScheduledTask -TaskName ${id.task}`))).ok && stopped;
    }
    return (await run("systemctl", ["--user", "restart", `${id.unit}.service`])).ok;
  };
  const note = (step: string, result: "ok" | "failed") => deps.log(`recorder recovery: ${step} ${result} (${deps.platform})`);

  /**
   * Brings a recorder that stopped answering back: first a restart of the service, then, when that fails or the recorder
   * still does not answer, the service is built again. Reports success only when the recorder answers. A log out cancels
   * it between the steps, so a rebuild never starts after the removal began.
   */
  async function recover(): Promise<boolean> {
    const signal = life.signal;
    const wait = deps.recoverWaitMs ?? RECOVER_WAIT_MS;
    const answered = async () => {
      if (!(await waitFor(health, wait, signal))) return false;
      if (await ensureBundle(signal, wait)) return true;
      if (!signal.aborted) deps.log("recorder recovery: the trust bundle is not usable");
      return false;
    };
    const caExists = () => stat(paths.ca).then(() => true, () => false);
    /** True when the recorder that answers on the port is another Paseo home's: it is left alone. */
    const foreign = async () => {
      const owner = await within(ownerOf(), signal, null, deps.healthLimitMs ?? HEALTH_CALL_MS).catch(() => null);
      if (!owner || owner === tag) return false;
      deps.log("recorder recovery: the port is held by the recorder of another Paseo home; it is not replaced");
      return true;
    };
    try {
      // The recorder answers and only the bundle is unusable: building the bundle is enough, nothing is restarted.
      let restart = true;
      if (await within(health(), signal, false, deps.healthLimitMs ?? HEALTH_CALL_MS)) {
        if (await ensureBundle(signal, wait)) return (recoveryFailed = false), true;
        if (signal.aborted) return false;
        // A recorder that answers and has its CA is not restarted: a restart cannot read the system roots or write the file.
        // The bundle is tried again after the back-off. Only a missing CA needs the recorder to start again.
        if (await caExists()) {
          deps.log("recorder recovery: the trust bundle could not be built");
          restart = false;
        }
      } else if (await foreign()) {
        // Every Paseo home shares the service name and the port: a recorder that answers with another home's tag belongs to
        // that home and is left alone, or the two homes would replace each other's recorder for ever.
        restart = false;
      }
      // A stop or a log out during the calls above starts nothing.
      if (signal.aborted) return false;
      if (restart) {
        const restarted = await restartService();
        note("restart", restarted ? "ok" : "failed");
        if (restarted && (await answered())) return (recoveryFailed = false), true;
        if (signal.aborted) return false;
        // After the restart the same two cases are left alone: a recorder of ours that answers and has its CA (only the bundle
        // failed, a rebuild cannot fix that), and another home's recorder that the restart brought up on the shared port.
        // On Windows the recorder is checked even when the restart reported a failure: the task is started although the old
        // process could not be stopped, and a recorder of ours that answers then must not be replaced by a forced rebuild.
        // Elsewhere a failed restart means the service is not loaded, and a recorder that answers outside it is rebuilt.
        // The task was just started and the recorder needs a moment to bind its port, so a Windows check after a failed stop waits
        // for it within the same bound as the other waits; one call right after the restart would miss a recorder that is coming up.
        const ours = restarted ? await within(health(), signal, false, deps.healthLimitMs ?? HEALTH_CALL_MS) : deps.platform === "win32" && (await waitFor(health, wait, signal));
        if (signal.aborted) return false;
        if (ours && !restarted && (await ensureBundle(signal, wait))) return (recoveryFailed = false), true;
        if (signal.aborted) return false;
        const leave = ours ? await caExists() : await foreign();
        if (ours && leave) deps.log("recorder recovery: the trust bundle could not be built");
        if (signal.aborted) return false;
        if (!leave) {
          const built = await installRecorder({ ...deps, identity: id, force: true });
          note("rebuild", built === "installed" ? "ok" : "failed");
          if (built === "installed" && !signal.aborted && (await answered())) return (recoveryFailed = false), true;
        }
      }
    } catch (error) {
      // Only the kind of error is logged: a message can carry a path or command output.
      deps.log(`recorder recovery: error (${(error as NodeJS.ErrnoException)?.code ?? "unknown"})`);
    }
    if (!signal.aborted) {
      if (!recoveryFailed) deps.log("the recorder is down and could not be brought back");
      recoveryFailed = true;
    }
    return false;
  }
  const monitor = createRecorderHealth({
    // Up means answering as our recorder and holding a usable trust bundle: an answer alone must not end a recovery that is
    // still waiting for the bundle, or the retry after the back-off would never come.
    check: async () => (await within(health(), life.signal, false, deps.healthLimitMs ?? HEALTH_CALL_MS)) && (await bundleExists().catch(() => false)),
    restart: recover,
    setTimer: deps.setTimer,
    onChange: (ok) => {
      if (ok) recoveryFailed = false;
      void check().catch(() => undefined);
    },
    extra: async () => {
      const now = lastHealthy ? await faultOf().catch(() => null) : null;
      if (now !== lastFault) await check();
    },
  });

  async function waitFor(ok: () => Promise<boolean>, ms: number, signal: AbortSignal) {
    const end = Date.now() + ms;
    while (Date.now() < end && !signal.aborted) {
      // A call that never answers ends with the wait, so a stalled listener cannot hold a recovery or a log out.
      if (await within(ok(), signal, false, Math.max(end - Date.now(), 1))) return true;
      await new Promise((r) => setTimeout(r, 150));
    }
    return false;
  }

  /** Builds the trust bundle once the recorder has made its CA. A tool that reads only SSL_CERT_FILE needs it. */
  async function buildBundle(signal: AbortSignal, caWaitMs: number) {
    if (!(await waitFor(() => stat(paths.ca).then(() => true, () => false), caWaitMs, signal))) return;
    const caPem = await readFile(paths.ca, "utf8");
    if (signal.aborted) return;
    await buildCaBundle({ file: paths.bundle, caPem, platform: deps.platform, exec: run, readFile: (f) => readFile(f, "utf8") }).catch(() => deps.log("the trust bundle could not be built"));
  }
  /** After a recovery: the bundle file may be gone (the removal deletes it), and without it every tool stays direct. */
  /** True when a usable bundle is in place afterwards. A CA that never appears, or a build that fails, is false. */
  async function ensureBundle(signal: AbortSignal, caWaitMs: number): Promise<boolean> {
    if (signal.aborted) return false;
    if (await bundleExists().catch(() => false)) return true;
    await buildBundle(signal, caWaitMs);
    return !signal.aborted && (await bundleExists().catch(() => false));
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
      return { supported, healthy: lastHealthy, recoveryFailed, restarts: monitor.state().restarts, tools };
    },
    /** Starts the periodic health check (start() does this too) and runs one round now: for tests. */
    watch: () => monitor.start(),
    tick: () => monitor.tick(),
    /** Installs the service, builds the trust bundle once the recorder has made its CA, checks the tools, and starts watching. */
    async start() {
      if (life.signal.aborted) life = new AbortController();
      const { signal } = life;
      // The run is tracked before its first wait, so a stop or a log out that comes while a removal is still pending finds it
      // and waits for it. A log out aborts the signal: every wait ends, and nothing is started after the abort.
      const work = (async () => {
        if (removalPending) {
          if (!(await removeRecorder(deps).then(() => true, () => false))) return;
          await rm(pendingFile, { force: true });
          removalPending = false;
        }
        if (signal.aborted) return;
        const result = await installRecorder(deps);
        if (signal.aborted) return;
        supported = result !== "unsupported";
        if (!supported) return;
        await buildBundle(signal, 8000);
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
    /**
     * Stops watching, cancels a recovery that is running and waits for it, so nothing reinstalls the service once the plugin
     * stops or a removal begins. A later start() makes a new run.
     */
    async stop() {
      life.abort();
      await monitor.halt();
      await starting?.catch(() => undefined);
      await checking?.catch(() => undefined);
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
      recoveryFailed = false;
    },
  };
}

export type RecorderService = ReturnType<typeof createRecorderService>;
