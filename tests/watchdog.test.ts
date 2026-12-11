import { chmod, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { spawn, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WATCHDOG_SCRIPT, launchdPlist, systemdUnit, readWatchdogState, serviceName } from "../server/watchdog";

const children: ChildProcess[] = [];
afterEach(() => {
  for (const c of children.splice(0)) c.kill("SIGKILL");
});

/** A stand-in for the paseo CLI: `ls` prints what the test says, `reload` is logged. */
async function rig(ls: { status?: string; enabled?: boolean; absent?: boolean; fail?: boolean }, over: Record<string, unknown> = {}) {
  const root = await mkdtemp(join(tmpdir(), "pam-wd-"));
  const lsJson = JSON.stringify(ls.absent ? [{ id: "other", enabled: true, status: "running" }] : [{ id: "paseo-agent-memory", enabled: ls.enabled ?? true, status: ls.status ?? "running" }]);
  await writeFile(
    join(root, "paseo"),
    `#!/bin/sh\ncase "$*" in\n  *"plugin ls"*) ${ls.fail ? "echo no daemon >&2; exit 1" : `echo '${lsJson}'`} ;;\n  *"plugin reload"*) echo "$*" >> "${root}/reloads" ;;\nesac\n`,
  );
  await chmod(join(root, "paseo"), 0o755);
  const config = { paseoBin: join(root, "paseo"), paseoHome: join(root, "home"), pluginId: "paseo-agent-memory", intervalMs: 40, windowMs: 60_000, maxTries: 3, absentChecks: 3, stateFile: join(root, "state.json"), selfRemove: ["/bin/sh", "-c", `touch "${root}/removed"`], ...over };
  await writeFile(join(root, "config.json"), JSON.stringify(config));
  await writeFile(join(root, "watchdog.cjs"), WATCHDOG_SCRIPT);
  const child = spawn(process.execPath, [join(root, "watchdog.cjs"), join(root, "config.json")], { stdio: "ignore" });
  children.push(child);
  const reloads = async () => (await readFile(join(root, "reloads"), "utf8").catch(() => "")).split("\n").filter(Boolean);
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  return { root, reloads, wait, config };
}

describe("watchdog script", () => {
  it("does nothing while the plugin runs", async () => {
    const r = await rig({ status: "running" });
    await r.wait(900);
    expect(await r.reloads()).toEqual([]);
  });

  it("reloads a plugin that failed, with the daemon home", async () => {
    const r = await rig({ status: "failed" });
    await r.wait(900);
    const reloads = await r.reloads();
    expect(reloads[0]).toBe(`--home ${r.config.paseoHome} plugin reload paseo-agent-memory`);
  });

  it("stops after three tries in the window and records that it gave up", async () => {
    const r = await rig({ status: "failed" });
    await r.wait(1500);
    expect(await r.reloads()).toHaveLength(3);
    const state = await readWatchdogState(r.config.stateFile);
    expect(state.gaveUpAt).toEqual(expect.any(Number));
  });

  it("does not reload when the daemon cannot be reached, or the plugin is disabled", async () => {
    const down = await rig({ fail: true });
    const off = await rig({ status: "disabled", enabled: false });
    await down.wait(900);
    expect(await down.reloads()).toEqual([]);
    expect(await off.reloads()).toEqual([]);
    expect((await readWatchdogState(down.config.stateFile)).daemonUnreachable).toBe(true);
  });

  it("removes its own service once the plugin has been gone for several checks", async () => {
    const r = await rig({ absent: true });
    await r.wait(1500);
    expect(await readdir(r.root)).toContain("removed");
    expect(await r.reloads()).toEqual([]);
  });
});

describe("service files", () => {
  it("names the service from the Paseo home so a test daemon never collides with a real one", () => {
    expect(serviceName("/a/.paseo")).not.toBe(serviceName("/b/.paseo"));
  });
  it("runs an Electron helper as plain node, in the plist and in the unit", () => {
    expect(launchdPlist({ label: "x", node: "/n", script: "/s", config: "/c", log: "/l", path: "/p" })).toContain("<key>ELECTRON_RUN_AS_NODE</key><string>1</string>");
    expect(systemdUnit({ node: "/n", script: "/s", config: "/c", path: "/p" })).toContain('Environment="ELECTRON_RUN_AS_NODE=1"');
  });
  it("restarts the watchdog by itself", () => {
    expect(launchdPlist({ label: "x", node: "/n", script: "/s", config: "/c", log: "/l", path: "/p/bin:/usr/bin" })).toContain("<key>PATH</key><string>/p/bin:/usr/bin</string>");
    expect(launchdPlist({ label: "x", node: "/n", script: "/s", config: "/c", log: "/l", path: "/p/bin:/usr/bin" })).toContain("<key>KeepAlive</key>");
    expect(systemdUnit({ node: "/n", script: "/s", config: "/c", path: "/p/bin" })).toMatch(/Restart=always[\s\S]*RestartSec=/);
  });
});

describe("installWatchdog", () => {
  const setup = async (platform: NodeJS.Platform) => {
    const root = await mkdtemp(join(tmpdir(), "pam-wdi-"));
    const calls: string[] = [];
    const { installWatchdog, removeWatchdog } = await import("../server/watchdog");
    const deps = {
      dir: join(root, "data"), platform, home: join(root, "home"), paseoBin: "/bin/paseo", paseoHome: "/h/.paseo", pluginId: "paseo-agent-memory", uid: 501,
      exec: async (file: string, args: string[]) => { calls.push(`${file} ${args.join(" ")}`); return { ok: !(args[0] === "print" || args[1] === "is-active"), out: "" }; },
      log: () => undefined,
    };
    return { root, calls, deps, installWatchdog, removeWatchdog };
  };

  it("writes the script and a launchd agent and loads it once", async () => {
    const s = await setup("darwin");
    expect(await s.installWatchdog(s.deps)).toBe("installed");
    const files = await readdir(join(s.root, "home", "Library", "LaunchAgents"));
    expect(files).toHaveLength(1);
    expect(s.calls.some((c) => c.includes("launchctl bootstrap gui/501"))).toBe(true);
    expect((await readdir(join(s.root, "data"))).sort()).toEqual(["watchdog.cjs", "watchdog.json"]);
    await s.removeWatchdog(s.deps);
    expect(await readdir(join(s.root, "home", "Library", "LaunchAgents"))).toEqual([]);
    expect(await readdir(join(s.root, "data"))).toEqual([]);
  });

  it("writes a systemd user unit and enables it on Linux", async () => {
    const s = await setup("linux");
    await s.installWatchdog(s.deps);
    expect(s.calls.some((c) => c.includes("systemctl --user enable --now agent-memory-watchdog-"))).toBe(true);
    expect(await readdir(join(s.root, "home", ".config", "systemd", "user"))).toHaveLength(1);
  });

  it("does nothing on Windows", async () => {
    const s = await setup("win32");
    expect(await s.installWatchdog(s.deps)).toBe("unsupported");
    expect(s.calls).toEqual([]);
  });
});
