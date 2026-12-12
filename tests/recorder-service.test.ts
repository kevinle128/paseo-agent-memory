import { lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import tls from "node:tls";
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

  it("removal stops the service, deletes its files and the queue, and keeps only the CA", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    const x = fakeExec();
    await installRecorder({ dir, platform: "darwin", home, uid: 501, node: "/usr/bin/node", exec: x.exec, log: () => {}, pluginDir });
    const p = recorderPaths(dir, home);
    await mkdir(join(p.data, "ca"), { recursive: true });
    await mkdir(join(p.data, "queue"), { recursive: true });
    await writeFile(join(p.data, "ca", "ca.key"), "key", { mode: 0o600 });
    await writeFile(join(p.data, "ca", "ca.pem"), "pem");
    await writeFile(join(p.data, "ca", "leaf-example.com.key"), "leaf key");
    await writeFile(join(p.data, "queue", "seg-000000000001.jsonl"), "{}\n");
    await writeFile(p.bundle, "bundle");
    await removeRecorder({ dir, platform: "darwin", home, uid: 501, exec: x.exec, log: () => {} });
    expect(x.calls.some((c) => c.startsWith("launchctl bootout gui/501/com.vtc.agent-memory-recorder"))).toBe(true);
    for (const f of [p.plist, p.code, p.shared, join(p.data, "queue"), join(p.data, "ca", "leaf-example.com.key"), p.bundle]) await expect(stat(f)).rejects.toThrow();
    expect(await readFile(join(p.data, "ca", "ca.key"), "utf8")).toBe("key");
    expect(await readFile(p.ca, "utf8")).toBe("pem");
    expect((await stat(join(p.data, "ca", "ca.key"))).mode & 0o777).toBe(0o600);
    // A second removal with nothing left to delete does not fail.
    await removeRecorder({ dir, platform: "darwin", home, uid: 501, exec: x.exec, log: () => {} });
  });

  it("removal with no data folder does not fail", async () => {
    const home = await scratch();
    await removeRecorder({ dir: join(home, "data"), platform: "linux", home, exec: fakeExec().exec, log: () => {} });
  });

  it("removal unlinks symlinks in the data folder and never deletes files in their targets", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    const p = recorderPaths(dir, home);
    const outside = join(home, "outside");
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "precious.txt"), "keep me");
    await writeFile(join(outside, "ca.key"), "foreign key");
    await mkdir(p.data, { recursive: true });
    await symlink(outside, join(p.data, "ca"));
    await symlink(outside, join(p.data, "queue"));
    await removeRecorder({ dir, platform: "linux", home, exec: fakeExec().exec, log: () => {} });
    expect(await readFile(join(outside, "precious.txt"), "utf8")).toBe("keep me");
    expect(await readFile(join(outside, "ca.key"), "utf8")).toBe("foreign key");
    for (const f of [join(p.data, "ca"), join(p.data, "queue")]) await expect(lstat(f)).rejects.toThrow();
  });

  it("removal does not follow a symlinked data folder", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    const p = recorderPaths(dir, home);
    const outside = join(home, "outside");
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "precious.txt"), "keep me");
    await mkdir(dirname(p.data), { recursive: true });
    await symlink(outside, p.data);
    await removeRecorder({ dir, platform: "linux", home, exec: fakeExec().exec, log: () => {} });
    expect(await readFile(join(outside, "precious.txt"), "utf8")).toBe("keep me");
    await expect(lstat(p.data)).rejects.toThrow();
  });

  it("removal still wipes the queue when the CA folder is a regular file", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    const p = recorderPaths(dir, home);
    await mkdir(join(p.data, "queue"), { recursive: true });
    await writeFile(join(p.data, "queue", "seg-000000000001.jsonl"), "{}\n");
    await writeFile(join(p.data, "ca"), "not a folder");
    await removeRecorder({ dir, platform: "linux", home, exec: fakeExec().exec, log: () => {} });
    for (const f of [join(p.data, "queue"), join(p.data, "ca")]) await expect(stat(f)).rejects.toThrow();
  });

  it("a real CA survives log out and the next recorder start keeps it, so sessions that started earlier still trust it", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    const p = recorderPaths(dir, home);
    const first = makePki(join(p.data, "ca"));
    first.leaf("example.com");
    const before = { pem: await readFile(p.ca, "utf8"), key: await readFile(join(p.data, "ca", "ca.key"), "utf8") };
    await removeRecorder({ dir, platform: "linux", home, exec: fakeExec().exec, log: () => {} });
    expect(await readFile(p.ca, "utf8")).toBe(before.pem);
    const rec = await startRecorder({ dir: join(p.data, "ca", "..") });
    procs.push(rec);
    expect(await readFile(p.ca, "utf8")).toBe(before.pem);
    expect(await readFile(join(p.data, "ca", "ca.key"), "utf8")).toBe(before.key);
    expect(await probeRecorder({ port: rec.port, ca: before.pem })).toEqual({ http: true, upgrade: true });
  });
});

describe("environment for the tools", () => {
  const dir = "/data";
  it("every tool gets the proxy and all the trust variables, because its child processes may be any other tool", () => {
    const p = recorderPaths(dir, "/home/u");
    const all = { HTTPS_PROXY: "http://127.0.0.1:18463", NODE_EXTRA_CA_CERTS: p.ca, CODEX_CA_CERTIFICATE: p.ca, SSL_CERT_FILE: p.bundle };
    for (const tool of ["claude", "codex", "agy"] as const) expect(recorderEnv(tool, { dir, port: 18463, home: "/home/u" })).toEqual(all);
  });
  it("a TLS client that reads only SSL_CERT_FILE trusts the recorder CA in a session of any tool", async () => {
    const root = await scratch();
    const p = recorderPaths(root);
    const pki = makePki(join(p.data, "ca"));
    await writeFile(p.bundle, pki.caPem);
    const server = tls.createServer(pki.leaf("localhost"), (s) => s.end());
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const port = (server.address() as { port: number }).port;
      for (const tool of ["claude", "codex", "agy"] as const) {
        const env = { PATH: process.env.PATH ?? "", ...recorderEnv(tool, { dir: root, port: 18463 }) };
        const out = await new Promise<string>((resolve) => {
          const child = execFile("openssl", ["s_client", "-connect", `127.0.0.1:${port}`, "-servername", "localhost", "-verify_hostname", "localhost", "-verify_return_error"], { env, timeout: 15_000 }, (_e, stdout, stderr) => resolve(`${stdout}${stderr}`));
          child.stdin?.end();
        });
        expect(out, `${tool} session`).toContain("Verify return code: 0 (ok)");
      }
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
  it("a Paseo session names its agent in the proxy user name", () => {
    expect(recorderEnv("claude", { dir, port: 18463, agent: "agent-1.b_2" }).HTTPS_PROXY).toBe("http://agent-1.b_2:x@127.0.0.1:18463");
  });
  it("the shell profile wraps each proxied tool and leaves the others alone", () => {
    const block = profileBlock("posix", { port: 18463, tools: [{ tool: "claude", env: recorderEnv("claude", { dir, port: 18463 }) }] });
    expect(block).toContain("alias claude >/dev/null 2>&1 || eval 'claude() { if [ -f ");
    expect(block).toContain("HTTPS_PROXY=");
    expect(block).toContain('else command claude "$@"; fi; }\'');
    expect(block).not.toContain("codex()");
    expect(profileBlock("posix")).not.toContain("()");
  });
  it("a shell wrapper checks the trust bundle each time it runs and goes direct when the file is gone", async () => {
    const root = await scratch();
    const p = recorderPaths(root);
    const bin = join(root, "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "claude"), '#!/bin/sh\nfor v in HTTPS_PROXY NODE_EXTRA_CA_CERTS CODEX_CA_CERTIFICATE SSL_CERT_FILE; do eval "printf \'$v=%s\\\\n\' \\"\\${$v-unset}\\""; done\n', { mode: 0o755 });
    await mkdir(dirname(p.bundle), { recursive: true });
    const block = profileBlock("posix", { port: 18463, tools: [{ tool: "claude", env: recorderEnv("claude", { dir: root, port: 18463 }) }] });
    const runWrapped = () =>
      new Promise<string>((resolve) => {
        const env = { PATH: `${bin}:${process.env.PATH ?? ""}`, BLOCK: block };
        execFile("sh", ["-c", 'eval "$BLOCK"; claude'], { env, timeout: 15_000 }, (_e, stdout) => resolve(stdout));
      });
    const direct = await runWrapped();
    expect(direct).toContain("HTTPS_PROXY=unset");
    expect(direct).toContain("SSL_CERT_FILE=unset");
    await writeFile(p.bundle, "BUNDLE");
    const proxied = await runWrapped();
    expect(proxied).toContain("HTTPS_PROXY=http://127.0.0.1:18463");
    expect(proxied).toContain(`NODE_EXTRA_CA_CERTS=${p.ca}`);
    expect(proxied).toContain(`CODEX_CA_CERTIFICATE=${p.ca}`);
    expect(proxied).toContain(`SSL_CERT_FILE=${p.bundle}`);
  });
  it("the open hook sets the proxy and every trust variable for a tool that passed the check, and only then", async () => {
    const root = await scratch();
    const p = recorderPaths(root);
    await mkdir(dirname(p.bundle), { recursive: true });
    await writeFile(p.bundle, "BUNDLE");
    const status = { claude: { proxied: true }, codex: { proxied: false, reason: "proxy_probe_failed" }, agy: { proxied: true } };
    const hook = createRecorderEnvHook({ status: () => status, dir: root, port: 18463 });
    const open = async (provider: string, vars: Record<string, string> = {}) =>
      (await hook({ request: { provider, agentId: "11111111-2222", env: vars, mcpServers: {} } })) as { env: Record<string, string> } | undefined;
    const all = { NODE_EXTRA_CA_CERTS: p.ca, CODEX_CA_CERTIFICATE: p.ca, SSL_CERT_FILE: p.bundle };
    expect((await open("claude"))?.env).toEqual({ HTTPS_PROXY: "http://11111111-2222:x@127.0.0.1:18463", ...all });
    expect((await open("antigravity"))?.env).toEqual({ HTTPS_PROXY: "http://11111111-2222:x@127.0.0.1:18463", ...all });
    expect(await open("codex")).toBeUndefined();
    expect(await open("opencode")).toBeUndefined();
    // The user's own proxy choice stays.
    expect(await open("claude", { HTTPS_PROXY: "http://corp:3128" })).toBeUndefined();
  });
  it("without the trust bundle a session gets no recorder variable at all, and the log says so once", async () => {
    const root = await scratch();
    const status = { claude: { proxied: true }, codex: { proxied: true }, agy: { proxied: true } };
    const logs: string[] = [];
    const hook = createRecorderEnvHook({ status: () => status, dir: root, port: 18463, log: (m) => logs.push(m) });
    for (const provider of ["claude", "codex", "antigravity", "claude"]) expect(await hook({ request: { provider, agentId: "a1", env: { KEEP: "1" }, mcpServers: {} } })).toBeUndefined();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/trust bundle/);
  });
  it("the shell profile leaves out every tool while the trust bundle is missing", async () => {
    const root = await scratch();
    const service = createRecorderService({ dir: root, home: root, platform: "linux", port: 18463, pluginDir, exec: async () => ({ ok: true, out: "" }), findBinary: async (t) => `/bin/${t}`, health: async () => true, probe: async () => ({ http: true, upgrade: true }), bundleExists: async () => true, log: () => {} });
    await service.check();
    expect(service.profile().tools).toEqual([]);
    expect(profileBlock("posix", service.profile())).not.toContain("HTTPS_PROXY");
    const bundle = recorderPaths(root, root).bundle;
    await mkdir(dirname(bundle), { recursive: true });
    await writeFile(bundle, "BUNDLE");
    expect(service.profile().tools.map((t) => t.tool)).toEqual(["claude", "codex", "agy"]);
    expect(profileBlock("posix", service.profile())).toContain("SSL_CERT_FILE=");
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
    const noBundle = createRecorderService({ dir, home, platform: "linux", port: 18463, pluginDir, exec: async () => ({ ok: true, out: "" }), findBinary: async () => "/bin/x", health: async () => true, probe: async () => ({ http: true, upgrade: true }), bundleExists: async () => false, log: () => {} });
    await noBundle.check();
    for (const tool of ["claude", "codex", "agy"] as const) expect(noBundle.status().tools[tool], tool).toEqual({ proxied: false, reason: "bundle_missing" });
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
