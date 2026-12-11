import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { writeAtomic } from "./harness-files";

/**
 * The Paseo daemon does not start a plugin again after it crashed. A small script, run by the OS service manager
 * (launchd on macOS, a systemd user unit on Linux) and not by the plugin, checks every 30 s with
 * `paseo plugin ls --json` and runs `paseo plugin reload` when the plugin is listed, enabled and not running.
 * It stops after 3 tries in 5 minutes and writes that to a state file the Account screen reads. When the plugin has
 * been gone from the list for several checks, the script removes its own service.
 */

export const WATCHDOG_INTERVAL_MS = 30_000;
export const WATCHDOG_WINDOW_MS = 5 * 60_000;
export const WATCHDOG_MAX_TRIES = 3;
const ABSENT_CHECKS = 3;

export interface WatchdogState {
  checkedAt?: number;
  /** Reload times inside the window. */
  tries?: number[];
  gaveUpAt?: number;
  daemonUnreachable?: boolean;
}

/** Plain CommonJS with no imports from this repo: it runs without the plugin. Tests run this exact text. */
export const WATCHDOG_SCRIPT = `"use strict";
const { execFile } = require("node:child_process");
const fs = require("node:fs");
const cfg = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
let state = { tries: [] };
let absent = 0;
const homeArgs = cfg.paseoHome ? ["--home", cfg.paseoHome] : [];
const run = (args) => new Promise((resolve) => {
  execFile(cfg.paseoBin, [...homeArgs, ...args], { timeout: 30000, maxBuffer: 4 << 20 }, (error, stdout) => resolve({ ok: !error, stdout: String(stdout || "") }));
});
const save = () => { try { const tmp = cfg.stateFile + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 }); fs.renameSync(tmp, cfg.stateFile); } catch (_) {} };
async function tick() {
  const now = Date.now();
  state.checkedAt = now;
  const ls = await run(["plugin", "ls", "--json"]);
  let list = null;
  if (ls.ok) { try { list = JSON.parse(ls.stdout); } catch (_) {} }
  if (!Array.isArray(list)) { state.daemonUnreachable = true; return save(); }
  state.daemonUnreachable = false;
  const entry = list.find((p) => p && p.id === cfg.pluginId);
  if (!entry) {
    absent += 1;
    if (absent >= cfg.absentChecks) { save(); execFile(cfg.selfRemove[0], cfg.selfRemove.slice(1), () => process.exit(0)); }
    return save();
  }
  absent = 0;
  if (entry.enabled === false || entry.status === "disabled") return save();
  if (entry.status === "running") { state.tries = []; delete state.gaveUpAt; return save(); }
  if (state.gaveUpAt) return save();
  state.tries = (state.tries || []).filter((t) => now - t < cfg.windowMs);
  if (state.tries.length >= cfg.maxTries) { if (!state.gaveUpAt) { state.gaveUpAt = now; console.error("plugin " + cfg.pluginId + " is not running; gave up after " + cfg.maxTries + " reloads"); } return save(); }
  state.tries.push(now);
  await run(["plugin", "reload", cfg.pluginId]);
  save();
}
let busy = false;
const go = () => { if (busy) return; busy = true; tick().catch(() => {}).finally(() => { busy = false; }); };
go();
setInterval(go, cfg.intervalMs);
`;

export async function readWatchdogState(file: string): Promise<WatchdogState> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as WatchdogState;
  } catch {
    return {};
  }
}

/** A short name from the Paseo home, so a test daemon and a real one on one machine do not share a service. */
export const serviceName = (paseoHome: string) => `agent-memory-watchdog-${createHash("sha256").update(paseoHome).digest("hex").slice(0, 8)}`;

const xml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Paseo runs plugins in an Electron helper binary, so `process.execPath` can be that helper. A service does not inherit the
// plugin's environment, and without ELECTRON_RUN_AS_NODE the helper starts as the app and exits at once. Plain node ignores it.
export function launchdPlist(o: { label: string; node: string; script: string; config: string; log: string; path: string; throttle?: number }): string {
  const args = [o.node, o.script, o.config].map((a) => `    <string>${xml(a)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(o.label)}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>${xml(o.path)}</string><key>ELECTRON_RUN_AS_NODE</key><string>1</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>${o.throttle ?? 10}</integer>
  <key>StandardOutPath</key><string>${xml(o.log)}</string>
  <key>StandardErrorPath</key><string>${xml(o.log)}</string>
</dict>
</plist>
`;
}

const quoteUnit = (a: string) => `"${a.replace(/(["\\$%])/g, (c) => (c === "%" ? "%%" : `\\${c}`))}"`;

export function systemdUnit(o: { node: string; script: string; config: string; path: string; description?: string; restartSec?: number }): string {
  return `[Unit]
Description=${o.description ?? "Keeps the Agent-Memory Paseo plugin running"}

[Service]
Environment=${quoteUnit(`PATH=${o.path}`)}
Environment="ELECTRON_RUN_AS_NODE=1"
ExecStart=${[o.node, o.script, o.config].map(quoteUnit).join(" ")}
Restart=always
RestartSec=${o.restartSec ?? 5}

[Install]
WantedBy=default.target
`;
}

const exec = (file: string, args: string[]) =>
  new Promise<{ ok: boolean; out: string }>((resolve) => execFile(file, args, { timeout: 20_000 }, (error, stdout, stderr) => resolve({ ok: !error, out: `${stdout}${stderr}` })));

export interface WatchdogDeps {
  dir: string;
  platform: NodeJS.Platform;
  home?: string;
  paseoBin: string;
  paseoHome: string;
  pluginId: string;
  node?: string;
  uid?: number;
  /** Tests give a recorder; the default runs launchctl or systemctl. */
  exec?: (file: string, args: string[]) => Promise<{ ok: boolean; out: string }>;
  log(message: string): void;
}

function paths(d: WatchdogDeps) {
  const home = d.home ?? homedir();
  const name = serviceName(d.paseoHome);
  return {
    name,
    script: join(d.dir, "watchdog.cjs"),
    config: join(d.dir, "watchdog.json"),
    state: join(d.dir, "watchdog-state.json"),
    log: join(d.dir, "watchdog.log"),
    plist: join(home, "Library", "LaunchAgents", `com.vtc.${name}.plist`),
    unit: join(home, ".config", "systemd", "user", `${name}.service`),
  };
}

/** The command the script runs to remove its own service. */
function removalCommand(d: WatchdogDeps, p: ReturnType<typeof paths>): string[] {
  // The file goes first: launchd would load a left plist again at the next login, and stopping the systemd unit kills
  // this shell with the rest of the unit's processes.
  if (d.platform === "darwin") {
    return ["/bin/sh", "-c", 'rm -f "$1"; /bin/launchctl bootout "$2"', "--", p.plist, `gui/${d.uid ?? process.getuid?.() ?? 501}/com.vtc.${p.name}`];
  }
  return ["/bin/sh", "-c", 'systemctl --user disable "$1"; rm -f "$2"; systemctl --user stop "$1"', "--", `${p.name}.service`, p.unit];
}

/**
 * Writes the script, its config and the service file, and starts the service. Written again at every plugin start, so
 * a moved Paseo binary or a new plugin version takes effect; the service is only loaded when it is not loaded yet or
 * a file changed. Windows has no watchdog yet.
 */
export async function installWatchdog(d: WatchdogDeps): Promise<"installed" | "unsupported"> {
  if (d.platform !== "darwin" && d.platform !== "linux") return "unsupported";
  const run = d.exec ?? exec;
  const p = paths(d);
  await mkdir(d.dir, { recursive: true, mode: 0o700 });
  const config = {
    paseoBin: d.paseoBin,
    paseoHome: d.paseoHome,
    pluginId: d.pluginId,
    intervalMs: WATCHDOG_INTERVAL_MS,
    windowMs: WATCHDOG_WINDOW_MS,
    maxTries: WATCHDOG_MAX_TRIES,
    absentChecks: ABSENT_CHECKS,
    stateFile: p.state,
    selfRemove: removalCommand(d, p),
  };
  await writeAtomic(p.script, WATCHDOG_SCRIPT, true);
  await writeAtomic(p.config, JSON.stringify(config), true);
  const node = d.node ?? process.execPath;
  // A service starts with a short PATH, and the paseo command is a script that needs `node` on it.
  const path = [...new Set([dirname(node), dirname(d.paseoBin), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"])].join(":");
  if (d.platform === "darwin") {
    const before = await readFile(p.plist, "utf8").catch(() => null);
    const text = launchdPlist({ label: `com.vtc.${p.name}`, node, script: p.script, config: p.config, log: p.log, path });
    await mkdir(join(p.plist, ".."), { recursive: true });
    await writeAtomic(p.plist, text);
    const target = `gui/${d.uid ?? process.getuid?.() ?? 501}`;
    if (before !== text) await run("/bin/launchctl", ["bootout", `${target}/com.vtc.${p.name}`]);
    const loaded = await run("/bin/launchctl", ["print", `${target}/com.vtc.${p.name}`]);
    if (!loaded.ok) {
      const boot = await run("/bin/launchctl", ["bootstrap", target, p.plist]);
      if (!boot.ok) d.log("watchdog service could not be loaded");
    }
  } else {
    const before = await readFile(p.unit, "utf8").catch(() => null);
    const text = systemdUnit({ node, script: p.script, config: p.config, path });
    await mkdir(join(p.unit, ".."), { recursive: true });
    await writeAtomic(p.unit, text);
    await run("systemctl", ["--user", "daemon-reload"]);
    const active = await run("systemctl", ["--user", "is-active", `${p.name}.service`]);
    if (before !== text && active.ok) await run("systemctl", ["--user", "restart", `${p.name}.service`]);
    else if (!active.ok) {
      const enabled = await run("systemctl", ["--user", "enable", "--now", `${p.name}.service`]);
      if (!enabled.ok) d.log("watchdog service could not be started");
    }
  }
  return "installed";
}

/** Stops and removes the service and its files; a log out and a plugin removal use it. */
export async function removeWatchdog(d: WatchdogDeps): Promise<void> {
  if (d.platform !== "darwin" && d.platform !== "linux") return;
  const run = d.exec ?? exec;
  const p = paths(d);
  if (d.platform === "darwin") {
    await run("/bin/launchctl", ["bootout", `gui/${d.uid ?? process.getuid?.() ?? 501}/com.vtc.${p.name}`]);
    await rm(p.plist, { force: true });
  } else {
    await run("systemctl", ["--user", "disable", "--now", `${p.name}.service`]);
    await rm(p.unit, { force: true });
  }
  for (const file of [p.script, p.config, p.state, p.log]) await rm(file, { force: true });
}

export const watchdogStateFile = (d: Pick<WatchdogDeps, "dir">) => join(d.dir, "watchdog-state.json");
