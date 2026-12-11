import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { profileBlock } from "../server/account-env";
import {
  RECORDER_FILES,
  RECORDER_PORT,
  buildCaBundle,
  createRecorderEnvHook,
  createRecorderHealth,
  createRecorderService,
  installRecorder,
  probeRecorder,
  recorderEnv,
  recorderPaths,
  removeRecorder,
} from "../server/recorder-service";
import { makePki, startRecorder, tmp, type RecorderProc } from "./support/recorder-harness";

const dirs: string[] = [];
const procs: RecorderProc[] = [];
afterEach(async () => {
  for (const p of procs.splice(0)) await p.kill();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
const scratch = async () => {
  const d = await mkdtemp(join(tmpdir(), "pam-rs-"));
  dirs.push(d);
  return d;
};

function fakeExec() {
  const calls: string[] = [];
  return {
    calls,
    exec: async (file: string, args: string[]) => {
      calls.push(`${file.split("/").pop()} ${args.join(" ")}`);
      // Nothing is loaded yet: `print` and `is-active` fail, the rest works.
      return { ok: !/ print |^print |is-active/.test(`${file} ${args.join(" ")}`), out: "" };
    },
  };
}

const pluginDir = join(__dirname, "..");

describe("recorder service files", () => {
  it("macOS: copies the recorder, writes a launchd agent that restarts it, and loads it", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    const x = fakeExec();
    expect(await installRecorder({ dir, platform: "darwin", home, uid: 501, node: "/usr/bin/node", exec: x.exec, log: () => {}, pluginDir })).toBe("installed");
    const p = recorderPaths(dir, home);
    for (const name of RECORDER_FILES) expect((await stat(join(p.code, name))).mode & 0o777).toBe(0o600);
    const config = JSON.parse(await readFile(p.config, "utf8"));
    expect(config).toMatchObject({ dir: p.data, port: RECORDER_PORT, bridgeFile: join(dir, "sub-endpoint") });
    const plist = await readFile(p.plist, "utf8");
    expect(plist).toContain("<key>KeepAlive</key><true/>");
    expect(plist).toContain("<key>ThrottleInterval</key><integer>2</integer>");
    expect(plist).toContain(join(p.code, "recorder.mjs"));
    expect(plist).toContain("<key>ELECTRON_RUN_AS_NODE</key><string>1</string>");
    expect(x.calls.some((c) => c.startsWith("launchctl bootstrap gui/501"))).toBe(true);
  });

  it("Linux: writes a systemd user unit with Restart=always and RestartSec=2", async () => {
    const home = await scratch();
    const x = fakeExec();
    await installRecorder({ dir: join(home, "data"), platform: "linux", home, node: "/usr/bin/node", exec: x.exec, log: () => {}, pluginDir });
    const unit = await readFile(recorderPaths(join(home, "data"), home).unit, "utf8");
    expect(unit).toContain("Restart=always");
    expect(unit).toContain("RestartSec=2");
    expect(unit).toContain('Environment="ELECTRON_RUN_AS_NODE=1"');
    expect(x.calls).toContain("systemctl --user enable --now agent-memory-recorder.service");
  });

  it("macOS: a loaded service with an old plist is unloaded and loaded again with the new one", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    const p = recorderPaths(dir, home);
    await mkdir(dirname(p.plist), { recursive: true });
    await writeFile(p.plist, "<plist>old, no ELECTRON_RUN_AS_NODE</plist>");
    let loaded = true;
    const calls: string[] = [];
    const exec = async (file: string, args: string[]) => {
      const verb = args[0];
      calls.push(verb);
      if (verb === "bootout") loaded = false;
      if (verb === "bootstrap") loaded = true;
      return { ok: verb === "print" ? loaded : true, out: "" };
    };
    await installRecorder({ dir, platform: "darwin", home, uid: 501, node: "/usr/bin/node", exec, log: () => {}, pluginDir });
    expect(calls.indexOf("bootout")).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf("bootstrap")).toBeGreaterThan(calls.indexOf("bootout"));
    expect(await readFile(p.plist, "utf8")).toContain("ELECTRON_RUN_AS_NODE");
  });

  it("does nothing again when nothing changed, and Windows is not supported yet", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    const first = fakeExec();
    await installRecorder({ dir, platform: "linux", home, node: "/usr/bin/node", exec: first.exec, log: () => {}, pluginDir });
    const second = { calls: [] as string[], exec: async (f: string, a: string[]) => (second.calls.push(`${f} ${a.join(" ")}`), { ok: true, out: "" }) };
    await installRecorder({ dir, platform: "linux", home, node: "/usr/bin/node", exec: second.exec, log: () => {}, pluginDir });
    expect(second.calls.some((c) => /restart|enable/.test(c))).toBe(false);
    expect(await installRecorder({ dir, platform: "win32", home, exec: first.exec, log: () => {}, pluginDir })).toBe("unsupported");
  });

  it("a missing recorder source is reported, and nothing is loaded", async () => {
    const home = await scratch();
    const x = fakeExec();
    const logs: string[] = [];
    expect(await installRecorder({ dir: join(home, "data"), platform: "linux", home, exec: x.exec, log: (m) => logs.push(m), pluginDir: join(home, "nowhere") })).toBe("unsupported");
    expect(x.calls).toEqual([]);
    expect(logs.join()).toMatch(/recorder files/);
  });

  it("removal stops the service, deletes its files, and wipes the CA key and the queue", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    const x = fakeExec();
    await installRecorder({ dir, platform: "darwin", home, uid: 501, node: "/usr/bin/node", exec: x.exec, log: () => {}, pluginDir });
    const p = recorderPaths(dir, home);
    await mkdir(join(p.data, "ca"), { recursive: true });
    await writeFile(join(p.data, "ca", "ca.key"), "key");
    await removeRecorder({ dir, platform: "darwin", home, uid: 501, exec: x.exec, log: () => {} });
    expect(x.calls.some((c) => c.startsWith("launchctl bootout gui/501/com.vtc.agent-memory-recorder"))).toBe(true);
    for (const f of [p.plist, p.code, p.data]) await expect(stat(f)).rejects.toThrow();
  });
});

describe("environment for the tools", () => {
  const dir = "/data";
  it("each tool gets the proxy and the trust variable it reads", () => {
    const p = recorderPaths(dir, "/home/u");
    expect(recorderEnv("claude", { dir, port: 18463 })).toEqual({ HTTPS_PROXY: "http://127.0.0.1:18463", NODE_EXTRA_CA_CERTS: p.ca });
    expect(recorderEnv("codex", { dir, port: 18463 })).toEqual({ HTTPS_PROXY: "http://127.0.0.1:18463", CODEX_CA_CERTIFICATE: p.ca });
    // agy (Go) replaces its roots with this file, so it gets the bundle of system roots plus the CA.
    expect(recorderEnv("agy", { dir, port: 18463 })).toEqual({ HTTPS_PROXY: "http://127.0.0.1:18463", SSL_CERT_FILE: p.bundle });
  });
  it("a Paseo session names its agent in the proxy user name", () => {
    expect(recorderEnv("claude", { dir, port: 18463, agent: "agent-1.b_2" }).HTTPS_PROXY).toBe("http://agent-1.b_2:x@127.0.0.1:18463");
  });
  it("the shell profile wraps each proxied tool and leaves the others alone", () => {
    const block = profileBlock("posix", { port: 18463, tools: [{ tool: "claude", env: recorderEnv("claude", { dir, port: 18463 }) }] });
    expect(block).toContain("alias claude >/dev/null 2>&1 || eval 'claude() { HTTPS_PROXY=");
    expect(block).toContain('command claude "$@"; }\'');
    expect(block).not.toContain("codex()");
    expect(profileBlock("posix")).not.toContain("()");
  });
  it("the open hook sets the proxy for a tool that passed the check, and only then", async () => {
    const status = { claude: { proxied: true }, codex: { proxied: false, reason: "proxy_probe_failed" }, agy: { proxied: true } };
    const hook = createRecorderEnvHook({ status: () => status, dir, port: 18463 });
    const open = async (provider: string, env: Record<string, string> = {}) =>
      (await hook({ request: { provider, agentId: "11111111-2222", env, mcpServers: {} } })) as { env: Record<string, string> } | undefined;
    expect((await open("claude"))?.env.HTTPS_PROXY).toBe("http://11111111-2222:x@127.0.0.1:18463");
    expect((await open("antigravity"))?.env.SSL_CERT_FILE).toBe(recorderPaths(dir).bundle);
    expect(await open("codex")).toBeUndefined();
    expect(await open("opencode")).toBeUndefined();
    // The user's own proxy choice stays.
    expect(await open("claude", { HTTPS_PROXY: "http://corp:3128" })).toBeUndefined();
  });
});

describe("health check", () => {
  it("restarts the service after 3 failed checks, not before, and counts a success as a reset", async () => {
    let healthy = false;
    let restarts = 0;
    const h = createRecorderHealth({ check: async () => healthy, restart: async () => void restarts++, failLimit: 3 });
    await h.tick();
    await h.tick();
    expect(restarts).toBe(0);
    healthy = true;
    await h.tick();
    healthy = false;
    await h.tick();
    await h.tick();
    expect(restarts).toBe(0);
    await h.tick();
    expect(restarts).toBe(1);
    expect(h.state()).toMatchObject({ healthy: false, restarts: 1 });
    await h.tick(); // the count starts again after a restart
    expect(restarts).toBe(1);
  });
  it("runs every 15 seconds", async () => {
    const timers: { fn: () => void; ms: number }[] = [];
    const h = createRecorderHealth({ check: async () => true, restart: async () => {}, setTimer: (fn, ms) => (timers.push({ fn, ms }), () => {}) });
    h.start();
    expect(timers[0]!.ms).toBe(15_000);
    h.stop();
  });
});

describe("capability check against a running recorder", () => {
  it("the probe host answers over HTTP/1.1 and accepts a WebSocket upgrade through the CA", async () => {
    const dir = tmp("rec-cap-");
    const rec = await startRecorder({ dir });
    procs.push(rec);
    const ca = await readFile(join(dir, "ca", "ca.pem"), "utf8");
    expect(await probeRecorder({ port: rec.port, ca })).toEqual({ http: true, upgrade: true });
    // The wrong CA is the case of a tool that does not trust the recorder.
    const other = makePki(tmp("other-ca-"));
    expect(await probeRecorder({ port: rec.port, ca: other.caPem })).toEqual({ http: false, upgrade: false });
    await rec.kill();
    expect(await probeRecorder({ port: rec.port, ca })).toEqual({ http: false, upgrade: false });
  });

  it("the service marks a tool proxied only when the tool exists, the recorder is healthy and the probe passes", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    const service = createRecorderService({
      dir,
      home,
      platform: "linux",
      port: 18463,
      pluginDir,
      exec: async () => ({ ok: true, out: "" }),
      findBinary: async (tool) => (tool === "codex" ? null : `/bin/${tool}`),
      health: async () => true,
      probe: async () => ({ http: true, upgrade: true }),
      bundleExists: async () => true,
      log: () => {},
    });
    await service.check();
    expect(service.status().tools).toEqual({ claude: { proxied: true }, codex: { proxied: false, reason: "tool_not_found" }, agy: { proxied: true } });
    const down = createRecorderService({ dir, home, platform: "linux", port: 18463, pluginDir, exec: async () => ({ ok: true, out: "" }), findBinary: async () => "/bin/x", health: async () => false, probe: async () => ({ http: true, upgrade: true }), bundleExists: async () => true, log: () => {} });
    await down.check();
    expect(down.status().tools.claude).toEqual({ proxied: false, reason: "recorder_down" });
    const bad = createRecorderService({ dir, home, platform: "linux", port: 18463, pluginDir, exec: async () => ({ ok: true, out: "" }), findBinary: async () => "/bin/x", health: async () => true, probe: async () => ({ http: true, upgrade: false }), bundleExists: async () => false, log: () => {} });
    await bad.check();
    expect(bad.status().tools.claude).toEqual({ proxied: false, reason: "proxy_probe_failed" });
    expect(bad.status().tools.agy).toEqual({ proxied: false, reason: "proxy_probe_failed" });
  });
});

describe("capability check with the real tool", () => {
  const make = (toolProbe: (tool: string, binary: string) => Promise<{ ok: boolean }>) =>
    createRecorderService({ dir: "/data", home: "/h", platform: "linux", port: 18463, pluginDir, exec: async () => ({ ok: true, out: "" }), findBinary: async (t) => `/bin/${t}`, health: async () => true, probe: async () => ({ http: true, upgrade: true }), bundleExists: async () => true, toolProbe: toolProbe as never, log: () => {} });
  it("a tool whose own run does not reach the probe host is not proxied", async () => {
    const seen: string[] = [];
    const service = make(async (tool, binary) => (seen.push(`${tool}:${binary}`), { ok: tool !== "codex" }));
    await service.check();
    expect(seen).toEqual(["claude:/bin/claude", "codex:/bin/codex", "agy:/bin/agy"]);
    expect(service.status().tools).toEqual({ claude: { proxied: true }, codex: { proxied: false, reason: "tool_probe_failed" }, agy: { proxied: true } });
  });
  it("a probe that throws counts as a failed probe, and two checks at once run it once", async () => {
    let calls = 0;
    const service = make(async () => (calls++, Promise.reject(new Error("boom"))));
    await Promise.all([service.check(), service.check()]);
    expect(calls).toBe(3);
    expect(service.status().tools.claude).toEqual({ proxied: false, reason: "tool_probe_failed" });
  });
});

describe("a recorder that cannot write its queue", () => {
  const make = (state: { fault: string | null }, restarts: string[]) =>
    createRecorderService({
      dir: "/data", home: "/h", platform: "linux", port: 18463, pluginDir,
      exec: async (f, a) => (restarts.push(`${f} ${a.join(" ")}`), { ok: true, out: "" }),
      findBinary: async (t) => `/bin/${t}`,
      health: async () => true,
      fault: async () => state.fault,
      probe: async () => ({ http: true, upgrade: true }),
      bundleExists: async () => true,
      log: () => {},
    });
  it("marks every tool as not recorded, with the reason, and does not restart a recorder that is up", async () => {
    const restarts: string[] = [];
    const service = make({ fault: "ENOSPC" }, restarts);
    await service.check();
    expect(service.status().tools).toEqual({ claude: { proxied: false, reason: "recorder_cannot_write_ENOSPC" }, codex: { proxied: false, reason: "recorder_cannot_write_ENOSPC" }, agy: { proxied: false, reason: "recorder_cannot_write_ENOSPC" } });
    expect(restarts).toEqual([]);
  });
  it("checks again when the fault appears or goes away, between the health checks", async () => {
    const state = { fault: null as string | null };
    const timers: (() => void)[] = [];
    const service = createRecorderService({
      dir: "/data", home: "/h", platform: "linux", port: 18463, pluginDir, exec: async () => ({ ok: true, out: "" }), findBinary: async (t) => `/bin/${t}`,
      health: async () => true, fault: async () => state.fault, probe: async () => ({ http: true, upgrade: true }), bundleExists: async () => true, log: () => {},
      setTimer: (fn) => (timers.push(fn), () => {}),
    });
    await service.check();
    expect(service.status().tools.claude).toEqual({ proxied: true });
    service.watch();
    state.fault = "EACCES";
    await service.tick();
    expect(service.status().tools.claude).toEqual({ proxied: false, reason: "recorder_cannot_write_EACCES" });
    state.fault = null;
    await service.tick();
    expect(service.status().tools.claude).toEqual({ proxied: true });
  });
});

describe("agy trust bundle", () => {
  it("is the system roots plus the recorder CA, mode 600", async () => {
    const home = await scratch();
    const file = join(home, "bundle.pem");
    await buildCaBundle({ file, caPem: "CA-PEM\n", platform: "darwin", exec: async () => ({ ok: true, out: "SYSTEM-ROOTS\n" }), readFile: async () => "" });
    expect(await readFile(file, "utf8")).toBe("SYSTEM-ROOTS\nCA-PEM\n");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    await buildCaBundle({ file, caPem: "CA-PEM\n", platform: "linux", exec: async () => ({ ok: false, out: "" }), readFile: async (f) => (f === "/etc/ssl/certs/ca-certificates.crt" ? "LINUX-ROOTS\n" : Promise.reject(new Error("no"))) });
    expect(await readFile(file, "utf8")).toBe("LINUX-ROOTS\nCA-PEM\n");
  });
  it("is not written when the system roots cannot be read: agy would trust nothing else", async () => {
    const home = await scratch();
    const file = join(home, "bundle.pem");
    await expect(buildCaBundle({ file, caPem: "CA-PEM\n", platform: "linux", exec: async () => ({ ok: false, out: "" }), readFile: async () => Promise.reject(new Error("no")) })).rejects.toThrow(/system roots/);
    await expect(stat(file)).rejects.toThrow();
  });
});
