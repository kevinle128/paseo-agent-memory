import { lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import http from "node:http";
import { homedir, tmpdir } from "node:os";
import tls from "node:tls";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { profileBlock } from "../server/account-env";
import {
  RECORDER_FILES,
  RECORDER_PORT,
  type Exec,
  buildCaBundle,
  createRecorderEnvHook,
  createRecorderHealth,
  createRecorderService,
  installRecorder,
  ownsRecorder,
  probeRecorder,
  recorderEnv,
  JOB_ABSENT,
  PRODUCTION_RECORDER,
  recorderIdentity,
  recorderPaths,
  recorderTag,
  removeRecorder,
} from "../server/recorder-service";
import { makePki, startRecorder, tmp, type RecorderProc } from "./support/recorder-harness";
import { isolatedIdentity, removeIsolatedRecorder, removeRunDir, runTempDir } from "./e2e/support/isolated-recorder";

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

  it("does nothing again when nothing changed", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    const first = fakeExec();
    await installRecorder({ dir, platform: "linux", home, node: "/usr/bin/node", exec: first.exec, log: () => {}, pluginDir });
    const second = { calls: [] as string[], exec: async (f: string, a: string[]) => (second.calls.push(`${f} ${a.join(" ")}`), { ok: true, out: "" }) };
    await installRecorder({ dir, platform: "linux", home, node: "/usr/bin/node", exec: second.exec, log: () => {}, pluginDir });
    expect(second.calls.some((c) => /restart|enable/.test(c))).toBe(false);
    expect(await installRecorder({ dir, platform: "freebsd", home, exec: first.exec, log: () => {}, pluginDir })).toBe("unsupported");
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
    expect((await open("slp-claude-lead"))?.env).toEqual((await open("claude"))?.env);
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
    const h = createRecorderHealth({ check: async () => healthy, restart: async () => (restarts++, true), failLimit: 3 });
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
    const h = createRecorderHealth({ check: async () => true, restart: async () => true, setTimer: (fn, ms) => (timers.push({ fn, ms }), () => {}) });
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

// ---------------------------------------------------------------------------------------------------
// Windows

/** Plays PowerShell, schtasks and taskkill: one recorder process, one task, and a list of what was run. */
function winSystem(start: { registered?: boolean; proc?: { pid: number; created: number; cmd: string } | null; listen?: number[]; killFails?: boolean } = {}) {
  const state = { registered: start.registered ?? false, proc: start.proc ?? null, listen: start.listen ?? [], killFails: start.killFails ?? false, steps: [] as string[] };
  const exec = async (file: string, args: string[]) => {
    const text = `${file.split(/[\\/]/).pop()} ${args.join(" ")}`;
    if (/Get-ScheduledTask/.test(text)) return { ok: state.registered, out: "" };
    if (/Get-NetTCPConnection/.test(text)) {
      state.steps.push("owner");
      return { ok: true, out: JSON.stringify({ listen: state.listen, procs: state.proc ? [state.proc] : [] }) };
    }
    if (/^taskkill/i.test(text)) {
      state.steps.push(`kill ${args[1]}`);
      if (!state.killFails) (state.proc = null, (state.listen = []));
      return { ok: !state.killFails, out: "" };
    }
    if (/Unregister-ScheduledTask/.test(text)) return (state.steps.push("unregister"), (state.registered = false), { ok: true, out: "" });
    if (/-File/.test(text)) return (state.steps.push("register"), (state.registered = true), { ok: true, out: "" });
    if (/Start-ScheduledTask/.test(text)) return (state.steps.push("start"), { ok: true, out: "" });
    return { ok: true, out: "" };
  };
  return { state, exec };
}

/** A recorder process the way Windows reports it, with the file the recorder wrote for it. */
async function runningRecorder(dir: string, home: string, pid = 4321) {
  const p = recorderPaths(dir, home);
  const startedAt = Date.now();
  await mkdir(p.data, { recursive: true });
  await writeFile(p.pidFile, JSON.stringify({ pid, port: RECORDER_PORT, boot: "abc", startedAt }));
  return { pid, created: startedAt - 4000, cmd: `"C:\\Paseo\\Paseo.exe" "${join(p.code, "recorder.mjs")}" "${p.config}"` };
}

const winInstall = (dir: string, home: string, x: { exec: Exec }, extra: Partial<Parameters<typeof installRecorder>[0]> = {}) =>
  installRecorder({ dir, platform: "win32", home, node: "C:\\Paseo\\Paseo.exe", exec: x.exec, exists: () => true, settleMs: 1, log: () => {}, pluginDir, ...extra });

describe("recorder service on Windows", () => {
  it("copies the recorder, writes the task script with a byte order mark, registers the task once, and does nothing the second time", async () => {
    const home = await scratch();
    const dir = join(home, "Đ x", "data");
    const x = winSystem();
    expect(await winInstall(dir, home, x)).toBe("installed");
    const p = recorderPaths(dir, home);
    for (const name of RECORDER_FILES) expect((await stat(join(p.code, name))).isFile()).toBe(true);
    const script = await readFile(p.task, "utf8");
    expect(script.charCodeAt(0)).toBe(0xfeff);
    expect(script).toContain("-AtLogOn");
    expect(script).toContain("-RepetitionInterval (New-TimeSpan -Minutes 1)");
    expect(script).toContain("-MultipleInstances IgnoreNew");
    expect(script).toContain("-ExecutionTimeLimit ([TimeSpan]::Zero)");
    expect(script).toContain("-LogonType Interactive -RunLevel Limited");
    expect(script).toContain("conhost.exe");
    expect(script).toContain("--headless");
    expect(script).toContain(`cmd.exe /d /c "${p.run}"`);
    const run = await readFile(p.run, "utf8");
    expect(run.charCodeAt(0)).not.toBe(0xfeff);
    expect(run.split("\r\n").slice(0, 3)).toEqual(["@echo off", "chcp 65001 >nul", 'set "ELECTRON_RUN_AS_NODE=1"']);
    expect(run).toContain(`"C:\\Paseo\\Paseo.exe" "${join(p.code, "recorder.mjs")}" "${p.config}" >> "${p.log}" 2>&1`);
    expect(x.state.steps).toEqual(["register"]);
    x.state.steps.length = 0;
    await winInstall(dir, home, x);
    expect(x.state.steps).toEqual([]);
  });

  it("keeps a node path with spaces out of the task's command line, so conhost cannot split it", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    const x = winSystem();
    const node = "C:\\Program Files\\Paseo MF\\Paseo.exe";
    await winInstall(dir, home, x, { node });
    const p = recorderPaths(dir, home);
    const argument = /-Argument '([^']*)'/.exec(await readFile(p.task, "utf8"))?.[1];
    expect(argument).toBe(`--headless cmd.exe /d /c "${p.run}"`);
    expect(await readFile(p.run, "utf8")).toContain(`"${node}" "`);
  });

  it("a moved Paseo ends the owned recorder and registers the task again", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    const x = winSystem();
    await winInstall(dir, home, x);
    x.state.proc = await runningRecorder(dir, home);
    x.state.listen = [4321];
    x.state.steps.length = 0;
    await winInstall(dir, home, x, { node: "C:\\Program Files\\Paseo MF\\Paseo.exe" });
    expect(x.state.steps).toEqual(["owner", "kill 4321", "owner", "register"]);
  });

  it("doubles a percent sign in a path, so cmd does not read it as a variable", async () => {
    const home = await scratch();
    const dir = join(home, "100%", "data");
    const x = winSystem();
    await winInstall(dir, home, x);
    const p = recorderPaths(dir, home);
    expect(await readFile(p.run, "utf8")).toContain(`>> "${p.log.replace(/%/g, "%%")}"`);
  });

  it("a changed recorder file ends the owned recorder and registers the task again", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    const x = winSystem();
    await winInstall(dir, home, x);
    const p = recorderPaths(dir, home);
    x.state.proc = await runningRecorder(dir, home);
    x.state.listen = [4321];
    x.state.steps.length = 0;
    await writeFile(join(p.code, "ws.mjs"), "// edited");
    await winInstall(dir, home, x);
    expect(x.state.steps).toEqual(["owner", "kill 4321", "owner", "register"]);
  });

  it("names Git's openssl in the task: the first one that exists under a Git root, also a per-user install", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    const x = winSystem();
    const wanted = "C:\\Users\\me\\AppData\\Local\\Programs\\Git\\mingw64\\bin\\openssl.exe";
    await winInstall(dir, home, x, { env: { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" }, exists: (f) => f === wanted });
    expect(await readFile(recorderPaths(dir, home).run, "utf8")).toContain(`set "OPENSSL_BIN=${wanted}"`);
  });

  it("logs one line and installs anyway when Git has no openssl", async () => {
    const home = await scratch();
    const logs: string[] = [];
    const x = winSystem();
    expect(await winInstall(join(home, "data"), home, x, { exists: () => false, log: (m) => logs.push(m) })).toBe("installed");
    expect(logs.filter((l) => /openssl/.test(l))).toHaveLength(1);
    expect(await readFile(recorderPaths(join(home, "data"), home).run, "utf8")).not.toContain("OPENSSL_BIN");
  });

  it("removal unregisters the task before it ends the recorder, deletes the script and the files, and keeps the CA", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    const x = winSystem();
    await winInstall(dir, home, x);
    const p = recorderPaths(dir, home);
    x.state.proc = await runningRecorder(dir, home);
    x.state.listen = [4321];
    await mkdir(join(p.data, "ca"), { recursive: true });
    await mkdir(join(p.data, "queue"), { recursive: true });
    await writeFile(join(p.data, "ca", "ca.key"), "key");
    await writeFile(join(p.data, "ca", "ca.pem"), "pem");
    await writeFile(join(p.data, "queue", "seg-000000000001.jsonl"), "{}\n");
    x.state.steps.length = 0;
    await removeRecorder({ dir, platform: "win32", home, exec: x.exec, settleMs: 1, log: () => {} });
    expect(x.state.steps.slice(0, 3)).toEqual(["unregister", "owner", "kill 4321"]);
    for (const f of [p.task, p.run, p.code, p.shared, join(p.data, "queue")]) await expect(stat(f)).rejects.toThrow();
    expect(await readFile(p.ca, "utf8")).toBe("pem");
  });

  it("removal keeps every file and says so when the recorder process cannot be ended or is not proven to be the recorder", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    const p = recorderPaths(dir, home);
    for (const why of ["taskkill fails", "owner not proven", "recorder still starting"]) {
      const logs: string[] = [];
      const x = winSystem();
      await winInstall(dir, home, x);
      x.state.proc = await runningRecorder(dir, home);
      x.state.listen = [4321];
      if (why === "taskkill fails") x.state.killFails = true;
      // A process that listens on the port but started long after the file says: a reused pid.
      if (why === "owner not proven") x.state.proc = { ...x.state.proc, created: Date.now() + 60_000 };
      // The recorder is up but has not written its file yet.
      if (why === "recorder still starting") await rm(p.pidFile);
      await mkdir(join(p.data, "queue"), { recursive: true });
      await writeFile(join(p.data, "queue", "seg-000000000001.jsonl"), "{}\n");
      x.state.steps.length = 0;
      await expect(removeRecorder({ dir, platform: "win32", home, exec: x.exec, settleMs: 1, log: (m) => logs.push(m) }), why).rejects.toThrow(/recorder_still_running/);
      expect(await readFile(join(p.data, "queue", "seg-000000000001.jsonl"), "utf8"), why).toBe("{}\n");
      expect((await stat(p.code)).isDirectory(), why).toBe(true);
      expect(x.state.steps[0], why).toBe("unregister");
      expect(logs.some((l) => /files are kept/.test(l)), why).toBe(true);
      if (why !== "taskkill fails") expect(x.state.steps.some((s) => s.startsWith("kill")), why).toBe(false);
    }
  });

  it("ownsRecorder: ours only when the pid listens on the port, started when the file says and runs this plugin's recorder", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    const p = recorderPaths(dir, home);
    const proc = await runningRecorder(dir, home);
    const ask = async (change: { proc?: typeof proc; listen?: number[]; noFile?: boolean; execFails?: boolean }) => {
      const x = winSystem({ proc: change.proc ?? proc, listen: change.listen ?? [proc.pid] });
      if (change.noFile) await rm(p.pidFile);
      return ownsRecorder(change.execFails ? async () => ({ ok: false, out: "" }) : x.exec, p, RECORDER_PORT);
    };
    expect(await ask({})).toEqual({ state: "ours", pid: 4321 });
    expect(await ask({ listen: [999] })).toEqual({ state: "unsure" });
    expect(await ask({ listen: [] })).toEqual({ state: "unsure" });
    expect(await ask({ proc: { ...proc, created: proc.created + 600_000 } })).toEqual({ state: "unsure" });
    expect(await ask({ proc: { ...proc, created: proc.created - 600_000 } })).toEqual({ state: "unsure" });
    expect(await ask({ proc: { ...proc, cmd: '"node" "other.mjs"' } })).toEqual({ state: "none" });
    expect(await ask({ proc: { ...proc, cmd: `"node" "${join(p.code, "recorder.mjs")}" "/another/config.json"` } })).toEqual({ state: "none" });
    expect(await ask({ noFile: true })).toEqual({ state: "unsure" });
    expect(await ask({ execFails: true })).toEqual({ state: "unsure" });
    // A single process comes back as an object, not an array, from PowerShell's JSON.
    const single = async () => ({ ok: true, out: `noise\r\n${JSON.stringify({ listen: proc.pid, procs: proc })}` });
    await writeFile(p.pidFile, JSON.stringify({ pid: proc.pid, port: RECORDER_PORT, startedAt: proc.created + 4000 }));
    expect(await ownsRecorder(single, p, RECORDER_PORT)).toEqual({ state: "ours", pid: 4321 });
    // PowerShell ran, but the process list could not be read, or a listener's command line is hidden: nothing is proven.
    const cimFailed = async () => ({ ok: true, out: JSON.stringify({ ok: false, listen: [proc.pid], procs: [], hidden: [proc.pid] }) });
    expect(await ownsRecorder(cimFailed, p, RECORDER_PORT)).toEqual({ state: "unsure" });
    const hidden = async () => ({ ok: true, out: JSON.stringify({ ok: true, listen: [proc.pid], procs: [], hidden: proc.pid }) });
    expect(await ownsRecorder(hidden, p, RECORDER_PORT)).toEqual({ state: "unsure" });
  });

  it("removal keeps the queue when PowerShell runs but the process query fails", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    const p = recorderPaths(dir, home);
    await mkdir(join(p.data, "queue"), { recursive: true });
    await writeFile(join(p.data, "queue", "seg-000000000001.jsonl"), "{}\n");
    const exec = async (file: string, args: string[]) =>
      /Get-NetTCPConnection/.test(args.join(" ")) ? { ok: true, out: JSON.stringify({ ok: false, listen: [4321], procs: [], hidden: [4321] }) } : { ok: true, out: "" };
    await expect(removeRecorder({ dir, platform: "win32", home, exec, settleMs: 1, log: () => {} })).rejects.toThrow(/recorder_still_running/);
    expect(await readFile(join(p.data, "queue", "seg-000000000001.jsonl"), "utf8")).toBe("{}\n");
  });

  it("removal keeps the queue when the listener query fails and the recorder's command line is hidden", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    const p = recorderPaths(dir, home);
    await mkdir(join(p.data, "queue"), { recursive: true });
    await writeFile(join(p.data, "queue", "seg-000000000001.jsonl"), "{}\n");
    const scripts: string[] = [];
    // The listener query failed, so no listener and no hidden one is known, and the recorder is not in procs.
    const exec = async (file: string, args: string[]) =>
      /Get-NetTCPConnection/.test(args.join(" ")) ? (scripts.push(args.join(" ")), { ok: true, out: JSON.stringify({ ok: false, listen: [], procs: [], hidden: [] }) }) : { ok: true, out: "" };
    await expect(removeRecorder({ dir, platform: "win32", home, exec, settleMs: 1, log: () => {} })).rejects.toThrow(/recorder_still_running/);
    expect(await readFile(join(p.data, "queue", "seg-000000000001.jsonl"), "utf8")).toBe("{}\n");
    // A failed listener query sets ok to false; only the cmdlet's own no-match error is a successful empty read. A missing
    // Get-NetTCPConnection (CommandNotFoundException, also category ObjectNotFound) must not count as "no listener".
    expect(scripts[0]).toMatch(/Get-NetTCPConnection [^|]*-ErrorAction Stop/);
    expect(scripts[0]).toMatch(/catch\{if\(\$_\.FullyQualifiedErrorId -notlike 'CmdletizationQuery_NotFound\*'\)\{\$ok=\$false\}\}/);
    expect(scripts[0]).not.toMatch(/ObjectNotFound/);
  });

  it("the health restart ends the owned recorder and starts the task, and ends nothing it does not own", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    const proc = await runningRecorder(dir, home);
    for (const owned of [true, false]) {
      const x = winSystem({ proc: owned ? proc : { ...proc, created: proc.created + 600_000 }, listen: [proc.pid] });
      const service = createRecorderService({ dir, home, platform: "win32", port: RECORDER_PORT, pluginDir, exec: x.exec, settleMs: 1, recoverWaitMs: 20, findBinary: async () => null, health: async () => false, probe: async () => ({ http: false, upgrade: false }), bundleExists: async () => true, log: () => {} });
      for (let i = 0; i < 3; i++) await service.tick();
      expect(x.state.steps.some((s) => s === "kill 4321"), String(owned)).toBe(owned);
      expect(x.state.steps.includes("start"), String(owned)).toBe(true);
    }
  });

  it("the trust bundle on Windows is the system roots plus the recorder CA, and never reads the Linux root files", async () => {
    const home = await scratch();
    const file = join(home, "bundle.pem");
    await buildCaBundle({ file, caPem: "CA-PEM\n", platform: "win32", exec: async () => ({ ok: false, out: "" }), readFile: async () => Promise.reject(new Error("must not be read")) });
    const text = await readFile(file, "utf8");
    expect(text).toContain("-----BEGIN CERTIFICATE-----");
    expect(text.endsWith("CA-PEM\n")).toBe(true);
  });
});

describe("log out while the recorder service runs", () => {
  const winService = (extra: Partial<Parameters<typeof createRecorderService>[0]> = {}) => {
    const x = winSystem();
    return { x, make: async (dir: string, home: string) => createRecorderService({ dir, home, platform: "win32", port: RECORDER_PORT, pluginDir, exec: x.exec, exists: () => true, settleMs: 1, fault: async () => null, findBinary: async (t) => `C:\\bin\\${t}.exe`, log: () => {}, ...extra }) };
  };

  it("a log out that cannot end the recorder pauses uploads, also after a restart, until a later removal works", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    const p = recorderPaths(dir, home);
    await mkdir(join(p.data, "queue"), { recursive: true });
    await writeFile(join(p.data, "queue", "seg-000000000001.jsonl"), "{}\n");
    let stuck = true;
    const x = winSystem();
    const exec = async (file: string, args: string[]) =>
      stuck && /Get-NetTCPConnection/.test(args.join(" ")) ? { ok: true, out: JSON.stringify({ ok: false, listen: [4321], procs: [], hidden: [4321] }) } : x.exec(file, args);
    const make = () => createRecorderService({ dir, home, platform: "win32", port: RECORDER_PORT, pluginDir, exec, exists: () => true, settleMs: 1, fault: async () => null, findBinary: async (t) => `C:\\bin\\${t}.exe`, log: () => {} });
    const first = make();
    expect(first.removalPending()).toBe(false);
    await expect(first.wipe()).rejects.toThrow(/recorder_still_running/);
    expect(first.removalPending()).toBe(true);
    // The marker outlives the process: the next run of the plugin starts paused.
    const second = make();
    expect(second.removalPending()).toBe(true);
    // A start while the removal still fails installs nothing and keeps the queue.
    await second.start();
    expect(second.removalPending()).toBe(true);
    expect(x.state.steps).not.toContain("register");
    expect(await readFile(join(p.data, "queue", "seg-000000000001.jsonl"), "utf8")).toBe("{}\n");
    stuck = false;
    // The start retries the removal first; its wait for the new recorder's CA is cut short by a log out.
    const started = second.start();
    await new Promise((r) => setTimeout(r, 200));
    expect(second.removalPending()).toBe(false);
    await expect(stat(join(p.data, "queue", "seg-000000000001.jsonl"))).rejects.toThrow();
    expect(make().removalPending()).toBe(false);
    await second.wipe();
    await started;
  });

  it("a log out during the wait for the CA ends the start: no monitor, no check, the task is unregistered", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    const timers: (() => void)[] = [];
    let checks = 0;
    const { x, make } = winService({ health: async () => (checks++, true), probe: async () => ({ http: true, upgrade: true }), bundleExists: async () => true, setTimer: (fn) => (timers.push(fn), () => {}) });
    const service = await make(dir, home);
    const started = service.start();
    await new Promise((r) => setTimeout(r, 200));
    await service.wipe();
    await started;
    expect(timers).toEqual([]);
    expect(checks).toBe(0);
    expect(x.state.steps).toContain("unregister");
    await expect(stat(recorderPaths(dir, home).task)).rejects.toThrow();
  });

  it("a log out during a probe that never ends stops that probe and waits for the check", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    const signals: AbortSignal[] = [];
    const { make } = winService({ health: async () => true, probe: async () => ({ http: true, upgrade: true }), bundleExists: async () => true, toolProbe: (_t, _b, signal) => (signals.push(signal!), new Promise(() => {})), probeLimitMs: 60_000 });
    const service = await make(dir, home);
    const checked = service.check();
    await new Promise((r) => setTimeout(r, 50));
    expect(signals).toHaveLength(3);
    await service.wipe();
    await checked;
    expect(signals.every((s) => s.aborted)).toBe(true);
    expect(Object.values(service.status().tools).every((t) => !t.proxied)).toBe(true);
  });

  it("a check that a health tick started is cancelled too, and an old check never publishes", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    let release!: (value: { ok: boolean }) => void;
    const gate = new Promise<{ ok: boolean }>((resolve) => (release = resolve));
    const changes: number[] = [];
    const { make } = winService({ health: async () => true, probe: async () => ({ http: true, upgrade: true }), bundleExists: async () => true, toolProbe: () => gate, probeLimitMs: 60_000 });
    const service = await make(dir, home);
    service.subscribe(() => changes.push(1));
    void service.tick();
    await new Promise((r) => setTimeout(r, 50));
    await service.wipe();
    release({ ok: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(changes).toEqual([]);
    expect(Object.values(service.status().tools).every((t) => !t.proxied)).toBe(true);
  });

  it("a health tick that is about to restart the recorder does not do it once the log out began", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    const waiting: ((ok: boolean) => void)[] = [];
    let gated = false;
    const { x, make } = winService({ health: () => (gated ? new Promise<boolean>((resolve) => waiting.push(resolve)) : Promise.resolve(false)), probe: async () => ({ http: false, upgrade: false }), setTimer: () => () => {} });
    const service = await make(dir, home);
    // Two failed checks are counted; the third is the one that decides a restart, and it is still waiting.
    await service.tick();
    await service.tick();
    gated = true;
    const third = service.tick();
    await new Promise((r) => setTimeout(r, 5));
    const wiped = service.wipe();
    await new Promise((r) => setTimeout(r, 5));
    waiting.shift()!(false);
    await third;
    await wiped;
    expect(x.state.steps).not.toContain("start");
    expect(x.state.steps.filter((s) => s.startsWith("kill"))).toEqual([]);
  });

  it("a restart after a log out starts a fresh run", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    await mkdir(join(recorderPaths(dir, home).data, "ca"), { recursive: true });
    await writeFile(recorderPaths(dir, home).ca, "pem");
    const { make } = winService({ health: async () => true, probe: async () => ({ http: true, upgrade: true }), bundleExists: async () => true, toolProbe: async () => ({ ok: true }), setTimer: () => () => {} });
    const service = await make(dir, home);
    await service.wipe();
    await service.check();
    expect(service.status().tools.claude).toEqual({ proxied: false, reason: "not_installed" });
    await service.start();
    expect(service.status().tools.claude).toEqual({ proxied: true });
  });
});

describe("capability check with tools that hang", () => {
  const make = (toolProbe: (tool: string, binary: string, signal?: AbortSignal) => Promise<{ ok: boolean }>, probeLimitMs = 40) =>
    createRecorderService({ dir: "/data", home: "/h", platform: "linux", port: 18463, pluginDir, exec: async () => ({ ok: true, out: "" }), findBinary: async (t) => `/bin/${t}`, health: async () => true, probe: async () => ({ http: true, upgrade: true }), bundleExists: async () => true, toolProbe: toolProbe as never, probeLimitMs, log: () => {} });

  it.each(["claude", "codex", "agy"])("a probe of %s that never settles does not keep the other two from proxied, and each answer is told at once", async (hung) => {
    const told: string[][] = [];
    const service = make((tool) => (tool === hung ? new Promise(() => {}) : Promise.resolve({ ok: true })));
    service.subscribe(() => told.push(Object.entries(service.status().tools).filter(([, c]) => c.proxied).map(([t]) => t)));
    await service.check();
    const tools = service.status().tools;
    for (const tool of ["claude", "codex", "agy"] as const) expect(tools[tool], tool).toEqual(tool === hung ? { proxied: false, reason: "tool_probe_failed" } : { proxied: true });
    // The two good answers were told before the hung one gave up.
    expect(told[0]).toHaveLength(1);
    expect(told[1]).toHaveLength(2);
  });
});

/** A launchd that tracks whether the job is loaded and whether its process answers, with hooks to hold or fail a command. */
function launchd(start: { loaded: boolean; answers: boolean }) {
  const st = { ...start, kickstartOk: true, bootstrapOk: true, calls: [] as string[], hold: {} as Record<string, Promise<void>> };
  const exec: Exec = async (file, args) => {
    const verb = args[0] ?? "";
    st.calls.push(`${verb} ${args.at(-1)?.split("/").pop() ?? ""}`.trim());
    await st.hold[verb];
    if (verb === "print") return { ok: st.loaded, out: "" };
    if (verb === "bootout") return (st.loaded = st.answers = false), { ok: true, out: "" };
    if (verb === "bootstrap") return st.bootstrapOk ? ((st.loaded = st.answers = true), { ok: true, out: "" }) : { ok: false, out: "" };
    if (verb === "kickstart") return st.kickstartOk && st.loaded ? ((st.answers = true), { ok: true, out: "" }) : { ok: false, out: "" };
    return { ok: true, out: "" };
  };
  return { st, exec, count: (verb: string) => st.calls.filter((c) => c.startsWith(`${verb} `) || c === verb).length };
}

describe("a recorder that stopped answering comes back", () => {
  const make = async (sys: ReturnType<typeof launchd>, extra: Partial<Parameters<typeof createRecorderService>[0]> = {}) => {
    const home = await scratch();
    const logs: string[] = [];
    const service = createRecorderService({ dir: join(home, "data"), home, platform: "darwin", uid: 501, node: "/usr/bin/node", pluginDir, exec: sys.exec, recoverWaitMs: 40, setTimer: () => () => {}, fault: async () => null, findBinary: async () => null, health: async () => sys.st.loaded && sys.st.answers, probe: async () => ({ http: true, upgrade: true }), bundleExists: async () => true, log: (m) => logs.push(m), ...extra });
    const fail = async (n: number) => {
      for (let i = 0; i < n; i++) await service.tick();
    };
    return { service, logs, fail, home };
  };

  it("a job that was removed is built again when the restart command fails", async () => {
    const sys = launchd({ loaded: false, answers: false });
    const { service, logs, fail } = await make(sys);
    await fail(3);
    expect(sys.count("kickstart")).toBe(1);
    expect(sys.count("bootstrap")).toBe(1);
    expect(service.status().recoveryFailed).toBe(false);
    expect(logs).toEqual(["recorder recovery: restart failed (darwin)", "recorder recovery: rebuild ok (darwin)"]);
    await service.tick();
    expect(service.status()).toMatchObject({ healthy: true, restarts: 1 });
  });

  it("a job that is loaded but does not answer is booted out and loaded again after the restart did not help", async () => {
    const sys = launchd({ loaded: true, answers: false });
    sys.st.kickstartOk = false;
    const { service, fail } = await make(sys);
    await fail(3);
    expect(sys.st.calls.filter((c) => /^(kickstart|bootout|bootstrap)/.test(c)).map((c) => c.split(" ")[0])).toEqual(["kickstart", "bootout", "bootstrap"]);
    expect(service.status().recoveryFailed).toBe(false);
  });

  it("a failed rebuild shows the warning, waits before the next try, and the warning clears when the recorder answers", async () => {
    const sys = launchd({ loaded: false, answers: false });
    sys.st.bootstrapOk = false;
    const { service, logs, fail } = await make(sys);
    await fail(3);
    expect(service.status()).toMatchObject({ recoveryFailed: true, restarts: 1 });
    expect(logs).toContain("the recorder is down and could not be brought back");
    const after = sys.st.calls.length;
    await fail(1);
    expect(sys.st.calls.length, "no new try during the wait").toBe(after);
    await fail(1);
    expect(sys.count("bootstrap")).toBe(2);
    expect(service.status().restarts).toBe(2);
    // The wait grows: after the second failure two ticks pass without a try.
    const second = sys.st.calls.length;
    await fail(2);
    expect(sys.st.calls.length).toBe(second);
    sys.st.bootstrapOk = true;
    await fail(1);
    expect(sys.count("bootstrap")).toBe(3);
    expect(service.status().recoveryFailed).toBe(false);
    await service.tick();
    expect(service.status()).toMatchObject({ healthy: true, recoveryFailed: false });
  });

  it("a recorder that answers by itself clears the warning too", async () => {
    const sys = launchd({ loaded: false, answers: false });
    sys.st.bootstrapOk = false;
    const { service, fail } = await make(sys);
    await fail(3);
    expect(service.status().recoveryFailed).toBe(true);
    sys.st.loaded = sys.st.answers = true;
    await service.tick();
    expect(service.status().recoveryFailed).toBe(false);
  });

  it("a log out during a restart that fails does not build the job again", async () => {
    const sys = launchd({ loaded: false, answers: false });
    let release!: () => void;
    sys.st.hold.kickstart = new Promise<void>((r) => (release = r));
    const { service, fail, home } = await make(sys);
    await fail(2);
    const third = service.tick();
    await new Promise((r) => setTimeout(r, 20));
    const wiped = service.wipe();
    await new Promise((r) => setTimeout(r, 5));
    release();
    await third;
    await wiped;
    expect(sys.count("bootstrap")).toBe(0);
    await expect(stat(recorderPaths(join(home, "data"), home).plist)).rejects.toThrow();
    expect(service.status().recoveryFailed).toBe(false);
  });

  it("a log out during a rebuild waits for it, then removes the job and its files", async () => {
    const sys = launchd({ loaded: false, answers: false });
    let release!: () => void;
    sys.st.hold.bootstrap = new Promise<void>((r) => (release = r));
    const { service, fail, home } = await make(sys);
    await fail(2);
    const third = service.tick();
    for (let i = 0; i < 100 && sys.count("bootstrap") === 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(sys.count("bootstrap")).toBe(1);
    let wiped = false;
    const done = service.wipe().then(() => (wiped = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(wiped, "the removal waits for the rebuild").toBe(false);
    release();
    await third;
    await done;
    expect(sys.st.loaded).toBe(false);
    await expect(stat(recorderPaths(join(home, "data"), home).plist)).rejects.toThrow();
    // Nothing comes back after the log out.
    await service.tick();
    expect(sys.count("bootstrap")).toBe(1);
  });

  it("Linux: a unit that was disabled is enabled again when the restart fails", async () => {
    const home = await scratch();
    const calls: string[] = [];
    let active = false;
    const exec: Exec = async (_f, args) => {
      calls.push(args.join(" "));
      if (args.includes("restart")) return { ok: false, out: "" };
      if (args.includes("is-active")) return { ok: active, out: "" };
      if (args.includes("enable")) return (active = true), { ok: true, out: "" };
      return { ok: true, out: "" };
    };
    const service = createRecorderService({ dir: join(home, "data"), home, platform: "linux", pluginDir, exec, recoverWaitMs: 40, setTimer: () => () => {}, fault: async () => null, findBinary: async () => null, health: async () => active, probe: async () => ({ http: true, upgrade: true }), bundleExists: async () => true, log: () => {} });
    for (let i = 0; i < 3; i++) await service.tick();
    expect(calls.filter((c) => /restart|enable/.test(c))).toEqual(["--user restart agent-memory-recorder.service", "--user enable --now agent-memory-recorder.service"]);
    expect(service.status().recoveryFailed).toBe(false);
  });

  it("Windows: a task that cannot be registered shows the warning", async () => {
    const home = await scratch();
    const logs: string[] = [];
    const exec: Exec = async (_f, args) => ({ ok: !/-File|Start-ScheduledTask|Get-ScheduledTask/.test(args.join(" ")), out: JSON.stringify({ ok: true, listen: [], procs: [], hidden: [] }) });
    const service = createRecorderService({ dir: join(home, "data"), home, platform: "win32", pluginDir, exec, exists: () => true, settleMs: 1, recoverWaitMs: 20, setTimer: () => () => {}, fault: async () => null, findBinary: async () => null, health: async () => false, probe: async () => ({ http: false, upgrade: false }), bundleExists: async () => true, log: (m) => logs.push(m) });
    for (let i = 0; i < 3; i++) await service.tick();
    expect(service.status().recoveryFailed).toBe(true);
    expect(logs).toContain("recorder recovery: rebuild failed (win32)");
  });

  it("no log line carries command output", async () => {
    const sys = launchd({ loaded: false, answers: false });
    sys.st.bootstrapOk = false;
    const secret = "Bearer secret-token";
    const exec: Exec = async (f, a) => ({ ...(await sys.exec(f, a)), out: secret });
    const { fail, logs } = await make(sys, { exec });
    await fail(3);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join("\n")).not.toContain(secret);
  });
});

describe("recorder health back-off", () => {
  it("waits 1, 2, 4 and then 8 ticks between failed recoveries, and the count starts again after a success", async () => {
    let works = false;
    const triedAt: number[] = [];
    let tick = 0;
    const h = createRecorderHealth({ check: async () => false, restart: async () => (triedAt.push(tick), works), failLimit: 1 });
    for (; tick < 20; tick++) await h.tick();
    // A gap of 2, 3, 5 and then 9 ticks: the try itself plus the ticks that wait.
    expect(triedAt).toEqual([0, 2, 5, 10, 19]);
    // The longest wait is 8 ticks; after it the next try runs and, when it works, the failure count starts again.
    works = true;
    for (let i = 0; i < 8; i++) await h.tick();
    expect(triedAt).toHaveLength(5);
    await h.tick();
    expect(triedAt).toHaveLength(6);
    // The recorder fails again at once: no wait is left over from the earlier failures.
    await h.tick();
    expect(triedAt).toHaveLength(7);
  });
});

describe("recorder identity", () => {
  it("every machine and Paseo home uses the production names and port unless a test sets an id", () => {
    const production = { label: "com.vtc.agent-memory-recorder", unit: "agent-memory-recorder", task: "AgentMemoryRecorder", port: RECORDER_PORT };
    expect(recorderIdentity()).toEqual(production);
    expect(recorderIdentity("")).toEqual(production);
    expect(recorderIdentity(undefined)).toEqual(production);
  });

  it("a test id gives its own names and a port that is not the production port", () => {
    const a = recorderIdentity("e2e123");
    expect(a).toEqual(recorderIdentity("e2e123"));
    expect(a).toMatchObject({ label: "com.vtc.agent-memory-recorder-e2e123", unit: "agent-memory-recorder-e2e123", task: "AgentMemoryRecordere2e123" });
    expect(recorderIdentity("e2e124").label).not.toBe(a.label);
    expect(a.port).toBeGreaterThanOrEqual(20_000);
    expect(a.port).toBeLessThan(30_000);
  });

  it("an id that is not a plain word is refused, never ignored", () => {
    for (const bad of ["a b", "../x", "a-b", "x".repeat(25)]) expect(() => recorderIdentity(bad), bad).toThrow(/letters or digits/);
  });

  it("macOS: install, restart and removal with a test identity never name the production job", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    const identity = recorderIdentity("e2eone");
    const sys = launchd({ loaded: false, answers: false });
    const service = createRecorderService({ dir, home, platform: "darwin", uid: 501, node: "/usr/bin/node", pluginDir, identity, exec: sys.exec, recoverWaitMs: 20, setTimer: () => () => {}, fault: async () => null, findBinary: async () => null, health: async () => sys.st.loaded && sys.st.answers, probe: async () => ({ http: true, upgrade: true }), bundleExists: async () => true, log: () => {} });
    expect(service.port).toBe(identity.port);
    await service.start();
    for (let i = 0; i < 3; i++) await service.tick();
    await service.wipe();
    expect(sys.st.calls.length).toBeGreaterThan(0);
    expect(sys.st.calls.join("\n")).not.toMatch(/agent-memory-recorder(?!-)/);
    expect(sys.st.calls.join("\n")).toContain(identity.label);
  });

  it("macOS: the plist and the config of a test identity carry its label and port", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    const identity = recorderIdentity("e2etwo");
    const x = fakeExec();
    await installRecorder({ dir, platform: "darwin", home, uid: 501, node: "/usr/bin/node", exec: x.exec, log: () => {}, pluginDir, identity });
    const p = recorderPaths(dir, home, identity);
    expect(p.plist.endsWith(`${identity.label}.plist`)).toBe(true);
    expect(await readFile(p.plist, "utf8")).toContain(`<string>${identity.label}</string>`);
    expect(JSON.parse(await readFile(p.config, "utf8"))).toMatchObject({ port: identity.port });
    expect(x.calls.join("\n")).not.toMatch(/agent-memory-recorder(?!-)/);
    await removeRecorder({ dir, platform: "darwin", home, uid: 501, exec: x.exec, log: () => {}, identity });
    expect(x.calls.at(-1)).toBe(`launchctl bootout gui/501/${identity.label}`);
  });

  it("Linux: a test identity uses its own unit name", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    const identity = recorderIdentity("e2ethree");
    const x = fakeExec();
    await installRecorder({ dir, platform: "linux", home, exec: x.exec, log: () => {}, pluginDir, identity });
    expect(x.calls.join("\n")).toContain(`${identity.unit}.service`);
    expect(x.calls.join("\n")).not.toMatch(/agent-memory-recorder\.service/);
    await removeRecorder({ dir, platform: "linux", home, exec: x.exec, log: () => {}, identity });
    expect(x.calls.at(-1)).toBe(`systemctl --user disable --now ${identity.unit}.service`);
  });
});

describe("service commands are checked", () => {
  const install = async (platform: "darwin" | "linux", exec: Exec, extra: { force?: boolean } = {}) => {
    const home = await scratch();
    const logs: string[] = [];
    const result = await installRecorder({ dir: join(home, "data"), platform, home, uid: 501, node: "/usr/bin/node", exec, log: (m) => logs.push(m), pluginDir, ...extra });
    return { result, logs };
  };

  it("macOS: a forced bootout that fails for a reason other than a missing job is not reported as installed and loads nothing", async () => {
    const calls: string[] = [];
    const exec: Exec = async (_f, a) => (calls.push(a[0]!), a[0] === "bootout" ? { ok: false, out: "Boot-out failed: 5: Input/output error" } : { ok: false, out: "" });
    const { result, logs } = await install("darwin", exec, { force: true });
    expect(result).toBe("not_loaded");
    expect(calls).toEqual(["bootout"]);
    expect(logs).toContain("recorder service could not be unloaded");
  });

  it("macOS: a bootout of a job that is not loaded is the normal case and the job is loaded", async () => {
    const calls: string[] = [];
    const exec: Exec = async (_f, a) => (calls.push(a[0]!), a[0] === "bootout" ? { ok: false, out: "Boot-out failed: 3: No such process" } : { ok: a[0] === "bootstrap", out: "" });
    const { result } = await install("darwin", exec, { force: true });
    expect(result).toBe("installed");
    expect(calls).toEqual(["bootout", "print", "bootstrap"]);
  });

  it("macOS: a kickstart that fails after a changed file is not reported as installed", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    const ok: Exec = async (_f, a) => ({ ok: a[0] !== "print", out: "" });
    await installRecorder({ dir, platform: "darwin", home, uid: 501, node: "/usr/bin/node", exec: ok, log: () => {}, pluginDir });
    // A recorder file changes while the plist stays the same, and the job is loaded.
    await writeFile(recorderPaths(dir, home).code + "/ws.mjs", "old");
    const exec: Exec = async (_f, a) => ({ ok: a[0] !== "kickstart", out: "" });
    const logs: string[] = [];
    expect(await installRecorder({ dir, platform: "darwin", home, uid: 501, node: "/usr/bin/node", exec, log: (m) => logs.push(m), pluginDir })).toBe("not_loaded");
    expect(logs).toContain("recorder service could not be restarted");
  });

  it("Linux: a daemon-reload that fails is not reported as installed", async () => {
    const exec: Exec = async (_f, a) => ({ ok: !a.includes("daemon-reload"), out: "" });
    const { result, logs } = await install("linux", exec);
    expect(result).toBe("not_loaded");
    expect(logs).toContain("recorder service could not be reloaded");
  });

  it("Windows: a recorder that could not be ended makes the forced install fail", async () => {
    const home = await scratch();
    const logs: string[] = [];
    const exec: Exec = async (_f, a) => ({ ok: true, out: /Get-NetTCPConnection/.test(a.join(" ")) ? JSON.stringify({ ok: false, listen: [], procs: [], hidden: [] }) : "" });
    const result = await installRecorder({ dir: join(home, "data"), platform: "win32", home, node: "C:\\node.exe", exec, exists: () => true, settleMs: 1, log: (m) => logs.push(m), pluginDir, force: true });
    expect(result).toBe("not_loaded");
  });
});

describe("recovery is cancelled and contained", () => {
  const make = async (sys: ReturnType<typeof launchd>, extra: Partial<Parameters<typeof createRecorderService>[0]> = {}) => {
    const home = await scratch();
    const logs: string[] = [];
    const service = createRecorderService({ dir: join(home, "data"), home, platform: "darwin", uid: 501, node: "/usr/bin/node", pluginDir, exec: sys.exec, recoverWaitMs: 40, setTimer: () => () => {}, fault: async () => null, findBinary: async () => null, health: async () => sys.st.loaded && sys.st.answers, probe: async () => ({ http: true, upgrade: true }), bundleExists: async () => true, log: (m) => logs.push(m), ...extra });
    return { service, logs, home };
  };

  it("stop() during a restart that fails waits for it and builds nothing afterwards", async () => {
    const sys = launchd({ loaded: false, answers: false });
    let release!: () => void;
    sys.st.hold.kickstart = new Promise<void>((r) => (release = r));
    const { service, home } = await make(sys);
    await service.tick();
    await service.tick();
    const third = service.tick();
    await new Promise((r) => setTimeout(r, 20));
    let stopped = false;
    const done = service.stop().then(() => (stopped = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(stopped, "stop waits for the recovery").toBe(false);
    release();
    await third;
    await done;
    expect(sys.count("bootstrap")).toBe(0);
    await expect(stat(recorderPaths(join(home, "data"), home).plist)).rejects.toThrow();
    // A removal after the stop is the last word: nothing comes back.
    await removeRecorder({ dir: join(home, "data"), platform: "darwin", home, uid: 501, exec: sys.exec, log: () => {} });
    await service.tick();
    expect(sys.count("bootstrap")).toBe(0);
  });

  it("stop() during a rebuild waits for it, and no later tick reinstalls", async () => {
    const sys = launchd({ loaded: false, answers: false });
    let release!: () => void;
    sys.st.hold.bootstrap = new Promise<void>((r) => (release = r));
    const { service } = await make(sys);
    await service.tick();
    await service.tick();
    const third = service.tick();
    for (let i = 0; i < 100 && sys.count("bootstrap") === 0; i++) await new Promise((r) => setTimeout(r, 20));
    let stopped = false;
    const done = service.stop().then(() => (stopped = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(stopped).toBe(false);
    release();
    await third;
    await done;
    await service.tick();
    await service.tick();
    expect(sys.count("bootstrap")).toBe(1);
  });

  it("an exception inside a recovery is contained, logged by category, and shows the warning", async () => {
    const sys = launchd({ loaded: false, answers: false });
    const secret = "Authorization: Bearer abc123";
    const boom: Exec = async (f, a) => {
      if (a[0] === "bootstrap") throw Object.assign(new Error(secret), { code: "EACCES" });
      return sys.exec(f, a);
    };
    const { service, logs } = await make(sys, { exec: boom });
    for (let i = 0; i < 3; i++) await service.tick();
    expect(service.status().recoveryFailed).toBe(true);
    expect(logs).toContain("recorder recovery: error (EACCES)");
    expect(logs.join("\n")).not.toContain("abc123");
  });

  it("a rebuilt recorder gets the trust bundle when the file is missing", async () => {
    const sys = launchd({ loaded: false, answers: false });
    const exec: Exec = async (f, a) => (f === "security" ? { ok: true, out: "-----BEGIN CERTIFICATE-----\nROOT\n-----END CERTIFICATE-----\n" } : sys.exec(f, a));
    const { service, home } = await make(sys, { exec, bundleExists: undefined });
    const p = recorderPaths(join(home, "data"), home);
    await mkdir(dirname(p.ca), { recursive: true });
    await writeFile(p.ca, "CA-PEM\n");
    for (let i = 0; i < 3; i++) await service.tick();
    expect(service.status().recoveryFailed).toBe(false);
    expect(await readFile(p.bundle, "utf8")).toContain("CA-PEM");
    await service.tick();
    await service.check();
    expect(service.status().healthy).toBe(true);
  });

  it("a health call that never answers does not hold a check, a recovery or a log out", async () => {
    const sys = launchd({ loaded: false, answers: false });
    const { service } = await make(sys, { health: () => new Promise<boolean>(() => {}), healthLimitMs: 30 });
    const t0 = Date.now();
    for (let i = 0; i < 3; i++) await service.tick();
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(service.status().recoveryFailed).toBe(true);
    const pending = service.tick();
    await service.wipe();
    await pending;
  });
});

describe("the default health call", () => {
  /** Serves what `handler` does on a free port and runs one check of a service that watches that port. */
  const answerOf = async (handler: (tag: string) => http.RequestListener) => {
    const home = await scratch();
    const dir = join(home, "data");
    const tag = recorderTag(recorderPaths(dir, home).data);
    const server = http.createServer(handler(tag));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const service = createRecorderService({ dir, home, platform: "linux", port, pluginDir, exec: async () => ({ ok: true, out: "" }), fault: async () => null, findBinary: async () => null, probe: async () => ({ http: true, upgrade: true }), bundleExists: async () => true, log: () => {} });
    const t0 = Date.now();
    await service.check();
    const got = { healthy: service.status().healthy, ms: Date.now() - t0 };
    server.closeAllConnections();
    server.close();
    return got;
  };

  it("a listener that trickles bytes for ever counts as down within the limit", async () => {
    const got = await answerOf((tag) => (_req, res) => {
      res.writeHead(200, { "content-length": "100000", "x-pam-recorder": tag });
      const timer = setInterval(() => res.write("x"), 200);
      res.on("close", () => clearInterval(timer));
    });
    expect(got.healthy).toBe(false);
    expect(got.ms).toBeLessThan(5000);
  }, 15_000);

  it("a response that ends before its length is not an answer", async () => {
    const got = await answerOf((tag) => (req, res) => {
      res.writeHead(200, { "content-length": "100", "x-pam-recorder": tag });
      res.write("abc");
      setTimeout(() => req.socket.destroy(), 20);
    });
    expect(got.healthy).toBe(false);
  });

  it("a complete 200 from this plugin's recorder answers", async () => {
    expect((await answerOf((tag) => (_req, res) => (res.writeHead(200, { "x-pam-recorder": tag }), res.end("ok")))).healthy).toBe(true);
  });

  it("a 200 from another listener on the port, or from another recorder, is not our recorder", async () => {
    expect((await answerOf(() => (_req, res) => res.end("ok"))).healthy, "no tag").toBe(false);
    expect((await answerOf(() => (_req, res) => (res.writeHead(200, { "x-pam-recorder": "0000000000000000" }), res.end("ok")))).healthy, "another recorder").toBe(false);
  });

  it("the real recorder carries the tag of its data folder", async () => {
    const dir = tmp("rec-tag-");
    const rec = await startRecorder({ dir });
    procs.push(rec);
    const res = await fetch(`http://127.0.0.1:${rec.port}/healthz`);
    expect(res.headers.get("x-pam-recorder")).toBe(recorderTag(dir));
  });
});

describe("a stop that comes while a start is waiting", () => {
  it("waits for a removal that is still pending and installs nothing afterwards", async () => {
    const home = await scratch();
    const dir = join(home, "data");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "recorder-removal-pending"), "");
    const sys = launchd({ loaded: false, answers: false });
    let release!: () => void;
    sys.st.hold.bootout = new Promise<void>((r) => (release = r));
    const service = createRecorderService({ dir, home, platform: "darwin", uid: 501, node: "/usr/bin/node", pluginDir, exec: sys.exec, setTimer: () => () => {}, fault: async () => null, findBinary: async () => null, health: async () => false, probe: async () => ({ http: false, upgrade: false }), bundleExists: async () => true, log: () => {} });
    const started = service.start();
    await new Promise((r) => setTimeout(r, 20));
    let stopped = false;
    const done = service.stop().then(() => (stopped = true));
    await new Promise((r) => setTimeout(r, 30));
    expect(stopped, "the stop waits for the start").toBe(false);
    release();
    await started;
    await done;
    expect(sys.count("bootstrap")).toBe(0);
  });
});

describe("a recovery has to be real", () => {
  const make = async (sys: ReturnType<typeof launchd>, extra: Partial<Parameters<typeof createRecorderService>[0]> = {}) => {
    const home = await scratch();
    const logs: string[] = [];
    const service = createRecorderService({ dir: join(home, "data"), home, platform: "darwin", uid: 501, node: "/usr/bin/node", pluginDir, exec: sys.exec, recoverWaitMs: 40, setTimer: () => () => {}, fault: async () => null, findBinary: async () => null, health: async () => sys.st.answers, probe: async () => ({ http: true, upgrade: true }), bundleExists: async () => true, log: (m) => logs.push(m), ...extra });
    return { service, logs, home };
  };

  it("only the job's own absence counts as absent: a missing domain is a failure", async () => {
    expect(JOB_ABSENT.test("Boot-out failed: 3: No such process")).toBe(true);
    expect(JOB_ABSENT.test('Could not find service "com.vtc.agent-memory-recorder" in domain for user gui: 501')).toBe(true);
    expect(JOB_ABSENT.test("Boot-out failed: 113: Could not find specified service")).toBe(true);
    expect(JOB_ABSENT.test("Could not find domain for user gui: 501")).toBe(false);
    expect(JOB_ABSENT.test("Bad request: could not find target")).toBe(false);
    const calls: string[] = [];
    const exec: Exec = async (_f, a) => (calls.push(a[0]!), a[0] === "bootout" ? { ok: false, out: "Could not find domain for user gui: 501" } : { ok: true, out: "" });
    const home = await scratch();
    const result = await installRecorder({ dir: join(home, "data"), platform: "darwin", home, uid: 501, node: "/usr/bin/node", exec, log: () => {}, pluginDir, force: true });
    expect(result).toBe("not_loaded");
    expect(calls).toEqual(["bootout"]);
  });

  it("a rebuild whose install did not load the job is not a recovery, even when something answers on the port", async () => {
    const sys = launchd({ loaded: false, answers: false });
    sys.st.bootstrapOk = false;
    // Another process answers on the port as soon as the recovery starts.
    let intruder = false;
    const exec: Exec = async (f, a) => ((intruder ||= a[0] === "kickstart"), sys.exec(f, a));
    const { service, logs } = await make(sys, { exec, health: async () => intruder });
    for (let i = 0; i < 3; i++) await service.tick();
    expect(sys.count("bootstrap")).toBe(1);
    expect(service.status().recoveryFailed).toBe(true);
    expect(logs).toContain("recorder recovery: rebuild failed (darwin)");
  });

  it("when the CA never appears the bundle is not usable, the recovery fails and is tried again after a wait", async () => {
    const sys = launchd({ loaded: false, answers: false });
    const { service, logs } = await make(sys, { bundleExists: undefined });
    for (let i = 0; i < 3; i++) await service.tick();
    expect(service.status().recoveryFailed).toBe(true);
    expect(logs).toContain("recorder recovery: the trust bundle is not usable");
    const before = sys.count("bootstrap");
    await service.tick();
    expect(sys.count("bootstrap"), "backed off").toBe(before);
  });

  it("a bundle that is cut or lacks the recorder's CA is rebuilt", async () => {
    const sys = launchd({ loaded: false, answers: false });
    const exec: Exec = async (f, a) => (f === "security" ? { ok: true, out: "-----BEGIN CERTIFICATE-----\nROOT\n-----END CERTIFICATE-----\n" } : sys.exec(f, a));
    const { service, home } = await make(sys, { exec, bundleExists: undefined });
    const p = recorderPaths(join(home, "data"), home);
    await mkdir(dirname(p.ca), { recursive: true });
    await writeFile(p.ca, "CA-PEM\n");
    await writeFile(p.bundle, "-----BEGIN CERTIFICATE-----\nCUT");
    for (let i = 0; i < 3; i++) await service.tick();
    expect(service.status().recoveryFailed).toBe(false);
    expect(await readFile(p.bundle, "utf8")).toContain("CA-PEM");
  });
});

describe("a recovery leaves alone what a restart cannot fix", () => {
  const base = async (sys: ReturnType<typeof launchd>, extra: Partial<Parameters<typeof createRecorderService>[0]> = {}) => {
    const home = await scratch();
    const logs: string[] = [];
    const dir = join(home, "data");
    const service = createRecorderService({ dir, home, platform: "darwin", uid: 501, node: "/usr/bin/node", pluginDir, exec: sys.exec, recoverWaitMs: 30, setTimer: () => () => {}, fault: async () => null, findBinary: async () => null, probe: async () => ({ http: true, upgrade: true }), log: (m) => logs.push(m), ...extra });
    return { service, logs, home, dir };
  };

  it("two Paseo homes with the production identity do not replace each other's recorder", async () => {
    // The recorder of home A answers on the shared port; home B (another data folder) watches the same port.
    const a = await scratch();
    const tagA = recorderTag(recorderPaths(join(a, "data"), a).data);
    const server = http.createServer((_req, res) => (res.writeHead(200, { "x-pam-recorder": tagA }), res.end("ok")));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    try {
      const sys = launchd({ loaded: true, answers: true });
      const b = await base(sys, { port, bundleExists: async () => true });
      for (let i = 0; i < 3; i++) await b.service.tick();
      expect(sys.count("kickstart")).toBe(0);
      expect(sys.count("bootout")).toBe(0);
      expect(sys.count("bootstrap")).toBe(0);
      expect(b.logs).toContain("recorder recovery: the port is held by the recorder of another Paseo home; it is not replaced");
      // Home A's own service sees its recorder as up and never recovers.
      const sysA = launchd({ loaded: true, answers: true });
      const serviceA = createRecorderService({ dir: join(a, "data"), home: a, platform: "darwin", uid: 501, node: "/usr/bin/node", pluginDir, exec: sysA.exec, port, setTimer: () => () => {}, fault: async () => null, findBinary: async () => null, probe: async () => ({ http: true, upgrade: true }), bundleExists: async () => true, log: () => {} });
      for (let i = 0; i < 3; i++) await serviceA.tick();
      expect(sysA.st.calls).toEqual([]);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("an answering recorder whose CA is in place is not restarted when the bundle cannot be built", async () => {
    const sys = launchd({ loaded: true, answers: true });
    const exec: Exec = async (f, a) => (f === "security" ? { ok: true, out: "-----BEGIN CERTIFICATE-----\nROOT\n-----END CERTIFICATE-----\n" } : sys.exec(f, a));
    const { service, logs, home, dir } = await base(sys, { exec, health: async () => sys.st.loaded && sys.st.answers });
    const p = recorderPaths(dir, home);
    await mkdir(dirname(p.ca), { recursive: true });
    await writeFile(p.ca, "CA-PEM\n");
    // A folder where the bundle file goes: every write of the bundle fails.
    await mkdir(join(p.bundle, "blocked"), { recursive: true });
    for (let i = 0; i < 6; i++) await service.tick();
    expect(sys.count("kickstart")).toBe(0);
    expect(sys.count("bootout")).toBe(0);
    expect(sys.count("bootstrap")).toBe(0);
    expect(service.status().recoveryFailed).toBe(true);
    expect(logs).toContain("recorder recovery: the trust bundle could not be built");
  });

  it("a stop while the first health call of a recovery is pending starts no restart", async () => {
    const sys = launchd({ loaded: true, answers: false });
    let armed = 0;
    let entered!: () => void;
    const pending = new Promise<void>((r) => (entered = r));
    // The third tick's check fails; the recovery's own health call after it hangs until the stop.
    const health = async () => {
      if (armed === 0) return false;
      armed += 1;
      if (armed === 2) return false;
      entered();
      return new Promise<boolean>(() => {});
    };
    const { service } = await base(sys, { health, bundleExists: async () => true, healthLimitMs: 60_000 });
    await service.tick();
    await service.tick();
    armed = 1;
    const third = service.tick();
    await pending;
    await service.stop();
    await third;
    expect(sys.count("kickstart")).toBe(0);
    expect(sys.count("bootstrap")).toBe(0);
  });

  it("another home's recorder that starts answering after the restart is not replaced by a rebuild", async () => {
    // Nothing answers when the recovery begins; the kickstart brings up the recorder of another home on the shared port.
    const sys = launchd({ loaded: true, answers: false });
    const owner = async () => (sys.st.answers ? "0123456789abcdef" : null);
    const { service, logs } = await base(sys, { health: async () => false, owner, bundleExists: async () => true });
    for (let i = 0; i < 3; i++) await service.tick();
    expect(sys.count("kickstart")).toBe(1);
    expect(sys.count("bootout")).toBe(0);
    expect(sys.count("bootstrap")).toBe(0);
    expect(service.status().recoveryFailed).toBe(true);
    expect(logs).toContain("recorder recovery: the port is held by the recorder of another Paseo home; it is not replaced");
  });

  it("a recorder that comes back after the restart with its CA is not rebuilt when only the bundle fails", async () => {
    const sys = launchd({ loaded: true, answers: false });
    const exec: Exec = async (f, a) => (f === "security" ? { ok: true, out: "-----BEGIN CERTIFICATE-----\nROOT\n-----END CERTIFICATE-----\n" } : sys.exec(f, a));
    const { service, logs, home, dir } = await base(sys, { exec, health: async () => sys.st.loaded && sys.st.answers });
    const p = recorderPaths(dir, home);
    await mkdir(dirname(p.ca), { recursive: true });
    await writeFile(p.ca, "CA-PEM\n");
    // A folder where the bundle file goes: every write of the bundle fails.
    await mkdir(join(p.bundle, "blocked"), { recursive: true });
    for (let i = 0; i < 3; i++) await service.tick();
    expect(sys.count("kickstart")).toBe(1);
    expect(sys.count("bootout")).toBe(0);
    expect(sys.count("bootstrap")).toBe(0);
    expect(service.status().recoveryFailed).toBe(true);
    expect(logs).toContain("recorder recovery: the trust bundle could not be built");
  });

  it("Windows: our recorder that answers after a restart whose stop failed is not rebuilt", async () => {
    const home = await scratch();
    const calls: string[] = [];
    let started = false;
    // The old process cannot be identified (a hidden command line), so the stop fails; the task still starts.
    const exec: Exec = async (_f, args) => {
      const cmd = args.join(" ");
      calls.push(cmd);
      if (cmd.includes("Start-ScheduledTask")) return (started = true), { ok: true, out: "" };
      return { ok: true, out: JSON.stringify({ ok: true, listen: [], procs: [], hidden: [1] }) };
    };
    const service = createRecorderService({ dir: join(home, "data"), home, platform: "win32", pluginDir, exec, exists: () => true, settleMs: 1, recoverWaitMs: 20, setTimer: () => () => {}, fault: async () => null, findBinary: async () => null, health: async () => started, probe: async () => ({ http: true, upgrade: true }), bundleExists: async () => true, log: () => {} });
    for (let i = 0; i < 3; i++) await service.tick();
    expect(calls.filter((c) => c.includes("Start-ScheduledTask")).length).toBe(1);
    expect(calls.some((c) => /-File|Register-ScheduledTask|Unregister-ScheduledTask/.test(c))).toBe(false);
    expect(service.status().recoveryFailed).toBe(false);
  });
});

describe("a Windows recorder that is still binding its port", () => {
  it("is waited for within the recovery wait and not rebuilt when its first health call after the start fails", async () => {
    const home = await scratch();
    const calls: string[] = [];
    let started = false;
    let afterStart = 0;
    // The stop fails (a hidden command line), the task starts, and the recorder answers only from the second call on.
    const exec: Exec = async (_f, args) => {
      const cmd = args.join(" ");
      calls.push(cmd);
      if (cmd.includes("Start-ScheduledTask")) return (started = true), { ok: true, out: "" };
      return { ok: true, out: JSON.stringify({ ok: true, listen: [], procs: [], hidden: [1] }) };
    };
    const health = async () => started && afterStart++ >= 1;
    const service = createRecorderService({ dir: join(home, "data"), home, platform: "win32", port: 1, pluginDir, exec, exists: () => true, settleMs: 1, recoverWaitMs: 1000, setTimer: () => () => {}, fault: async () => null, findBinary: async () => null, health, probe: async () => ({ http: true, upgrade: true }), bundleExists: async () => true, log: () => {} });
    for (let i = 0; i < 3; i++) await service.tick();
    expect(afterStart, "the first call failed and a later one passed").toBeGreaterThanOrEqual(2);
    expect(calls.some((c) => /-File|Register-ScheduledTask|Unregister-ScheduledTask/.test(c)), "no forced rebuild").toBe(false);
    expect(service.status().recoveryFailed).toBe(false);
  });
});

describe("a recovery that waits for the trust bundle is retried", () => {
  it("an answering recorder does not end the retry state while the bundle is unusable, and the retry comes after the back-off", async () => {
    const sys = launchd({ loaded: true, answers: true });
    const exec: Exec = async (f, a) => (f === "security" ? { ok: true, out: "-----BEGIN CERTIFICATE-----\nROOT\n-----END CERTIFICATE-----\n" } : sys.exec(f, a));
    const home = await scratch();
    const dir = join(home, "data");
    const service = createRecorderService({ dir, home, platform: "darwin", uid: 501, node: "/usr/bin/node", pluginDir, exec, recoverWaitMs: 30, setTimer: () => () => {}, fault: async () => null, findBinary: async () => null, health: async () => sys.st.loaded && sys.st.answers, probe: async () => ({ http: true, upgrade: true }), log: () => {} });
    const p = recorderPaths(dir, home);
    // The recorder answers on every tick, but its CA and so the bundle are missing.
    for (let i = 0; i < 3; i++) await service.tick();
    expect(service.status()).toMatchObject({ restarts: 1, recoveryFailed: true });
    await service.tick();
    expect(service.status(), "the wait after a failed recovery").toMatchObject({ restarts: 1, recoveryFailed: true });
    await service.tick();
    expect(service.status(), "the retry").toMatchObject({ restarts: 2, recoveryFailed: true });
    // The CA appears; the next retry (after a wait of two ticks) builds the bundle and the warning clears.
    await mkdir(dirname(p.ca), { recursive: true });
    await writeFile(p.ca, "CA-PEM\n");
    await service.tick();
    await service.tick();
    expect(service.status().recoveryFailed).toBe(true);
    await service.tick();
    expect(service.status()).toMatchObject({ restarts: 3, recoveryFailed: false });
    expect(await readFile(p.bundle, "utf8")).toContain("CA-PEM");
  });
});

describe("a test never removes the production recorder", () => {
  it("a missing or production identity is refused, an isolated one is accepted", () => {
    expect(() => isolatedIdentity(undefined)).toThrow(/no isolated recorder identity/);
    expect(() => isolatedIdentity(PRODUCTION_RECORDER)).toThrow(/production/);
    expect(() => isolatedIdentity({ ...recorderIdentity("e2e9"), port: RECORDER_PORT })).toThrow(/production/);
    expect(isolatedIdentity(recorderIdentity("e2e9")).label).toBe("com.vtc.agent-memory-recorder-e2e9");
  });

  it("the removal helper runs no command for a missing or production identity", async () => {
    const calls: string[] = [];
    const exec: Exec = async (f, a) => (calls.push(`${f} ${a.join(" ")}`), { ok: true, out: "" });
    const home = await scratch();
    for (const identity of [undefined, PRODUCTION_RECORDER]) {
      await expect(removeIsolatedRecorder({ dir: join(home, "data"), platform: "darwin", home, uid: 501, exec, log: () => {}, identity })).rejects.toThrow();
    }
    expect(calls).toEqual([]);
  });

  it("a teardown deletes only a folder this run made under the temp folder", async () => {
    for (const bad of [undefined, "", "recorder", "./data", "/", homedir(), join(tmpdir(), "other-run-x"), tmpdir(), join(tmpdir(), "..", "am-run-x")]) expect(() => runTempDir(bad, "am-run-"), String(bad)).toThrow();
    const made = await mkdtemp(join(tmpdir(), "am-run-"));
    expect(runTempDir(made, "am-run-")).toBe(made);
    await writeFile(join(made, "f"), "x");
    // A path that is empty does nothing at all, and nothing relative to the working directory is touched.
    const marker = join(process.cwd(), "tests", "recorder-service.test.ts");
    await expect(removeRunDir("", "am-run-")).rejects.toThrow();
    expect((await stat(marker)).isFile()).toBe(true);
    await removeRunDir(made, "am-run-");
    await expect(stat(made)).rejects.toThrow();
  });

  it("the recorder removal helper refuses a folder outside the temp folder", async () => {
    const calls: string[] = [];
    const exec: Exec = async (f, a) => (calls.push(`${f} ${a.join(" ")}`), { ok: true, out: "" });
    for (const dir of ["", "data", homedir()]) {
      await expect(removeIsolatedRecorder({ dir, platform: "darwin", home: tmpdir(), uid: 501, exec, log: () => {}, identity: recorderIdentity("e2eguard") }), dir).rejects.toThrow();
    }
    expect(calls).toEqual([]);
  });

  it("the live-job check reads only this job's absence as absent", () => {
    expect(JOB_ABSENT.test("Could not find domain for user gui: 501")).toBe(false);
  });
});
