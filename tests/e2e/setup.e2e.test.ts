import { execFile, spawn, type ChildProcess } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { codexHookCommand, createHooksList, migrateCodexHooks } from "../../server/codex-hooks";
import { removeProfileBlocks } from "../../server/account-env";
import { createDeviceAgent, type DeviceAgent } from "../../server/device-agent";
import { removeRecorder } from "../../server/recorder-service";
import { removeSubCommands } from "../../server/sub-commands";
import { ensureDataDir } from "../../server/data-dir";
import { AGY_KEYCHAIN_ACCOUNT, AGY_KEYCHAIN_PREFIX, AGY_KEYCHAIN_SERVICE } from "../../server/login-store";
import { createStore } from "../../server/store";
import { serviceName } from "../../server/watchdog";
import { openWebSocket } from "../../server/ws-adapter";

/**
 * Opt-in end-to-end run of add account, the Codex hooks move and the watchdog, on a Mac or on Ubuntu with a systemd user
 * manager, against a real Core and the real `security`/`launchctl` or `systemctl`, `codex` and `paseo` commands. The login tools are stand-ins (a real login needs a
 * person and an account); everything the plugin does around them is real.
 *   PAM_E2E_CORE_DIR=<MemoryCore checkout> PAM_E2E_PORT=18462 npx vitest run tests/e2e/setup.e2e.test.ts
 */
const CORE_DIR = process.env.PAM_E2E_CORE_DIR ?? "";
const PORT = Number(process.env.PAM_E2E_PORT ?? 18462);
const DAEMON_PORT = Number(process.env.PAM_E2E_DAEMON_PORT ?? 16768);
const exec = promisify(execFile);
const mac = process.platform === "darwin";
// The fake login tools run with the temporary home (as the plugin gives it), so they name the real home for `security`:
// without it the command looks for a keychain in the temporary home and waits for a person to create one.
const USER_HOME = process.env.HOME ?? "";
const PATH = `/opt/homebrew/bin:${USER_HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin`;
// A login that ends in hours, as the providers' do: Core arms a refresh timer from it.
const FAR = Date.now() + 8 * 3600_000;
const jwt = (payload: object) => `h.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.s`;

async function waitFor<T>(what: string, fn: () => Promise<T | false | undefined> | T | false | undefined, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}
const sh = async (cmd: string, args: string[], extra: Record<string, string> = {}) => {
  try {
    const r = await exec(cmd, args, { env: { ...process.env, PATH, ...extra } });
    return { code: 0, out: r.stdout + r.stderr };
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof err.code === "number" ? err.code : 1, out: `${err.stdout ?? ""}${err.stderr ?? ""}` };
  }
};
const keychainItem = async (service: string, account?: string) => {
  const r = await sh("/usr/bin/security", ["find-generic-password", "-s", service, ...(account ? ["-a", account] : []), "-w"]);
  return r.code === 0 ? r.out.replace(/\n$/, "") : null;
};
const digest = (text: string | null) => (text === null ? "none" : createHash("sha256").update(text).digest("hex").slice(0, 12));
const codexInstalled = ((): boolean => { try { return require("node:child_process").spawnSync("/usr/bin/env", ["which", "codex"], { env: { PATH: `/opt/homebrew/bin:${USER_HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin` } }).status === 0; } catch { return false; } })();
const hashedItems = async () => ((await sh("/usr/bin/security", ["dump-keychain"])).out.match(/Claude Code-credentials-[0-9a-f]{8}/g) ?? []).length;

describe.skipIf(!CORE_DIR || !["darwin", "linux"].includes(process.platform))("setup features against a real Core", () => {
  let core: ChildProcess;
  let work: string;
  let coreLog: () => string = () => "";
  let keys: { adminKey: string; plugin: { key: string; keyId: string } };
  const origin = `http://127.0.0.1:${PORT}`;
  const corePost = async (path: string, body: unknown = {}) => {
    const r = await fetch(`${origin}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-tdai-service-id": "default", "x-tdai-user-key": keys.adminKey }, body: JSON.stringify(body) });
    return (await r.json()) as { code: number; data: any };
  };
  const overviewText = async () => JSON.stringify((await corePost("/v1/devices/overview")).data);

  beforeAll(async () => {
    work = await mkdtemp(join(tmpdir(), "pam-e2e-setup-"));
    const keysFile = join(work, "keys.json");
    core = spawn("node", ["--import", "tsx", join(__dirname, "support", "core-launcher.ts")], { cwd: CORE_DIR, env: { ...process.env, PORT: String(PORT), WORK_DIR: join(work, "data"), KEYS_FILE: keysFile }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    coreLog = () => out;
    core.stdout!.on("data", (c: Buffer) => (out += c.toString()));
    core.stderr!.on("data", (c: Buffer) => (out += c.toString()));
    await waitFor("core ready", () => out.includes("READY"), 90_000).catch((e) => {
      throw new Error(`${e.message}\n${out.slice(-1500)}`);
    });
    keys = JSON.parse(await readFile(keysFile, "utf8"));
  }, 120_000);

  afterAll(async () => {
    if (process.env.PAM_E2E_LOG) console.log(`[core]\n${coreLog().slice(-3000)}`);
    core?.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 500));
    if (work) await rm(work, { recursive: true, force: true });
  });

  async function newAgent(home: string, bin: string) {
    const dir = join(home, "data");
    await ensureDataDir(dir);
    const store = createStore(dir);
    await store.writeCredential({ version: 1, origin, instanceId: "default", installId: "e2e-install-0002", keyId: keys.plugin.keyId, key: keys.plugin.key, expiresAt: new Date(FAR).toISOString(), account: { userId: "e2e", username: "e2e" }, teams: [], deviceName: "e2e", savedAt: new Date().toISOString() });
    const agent: DeviceAgent = createDeviceAgent({
      store,
      dir,
      paths: { home, shell: "/bin/zsh" },
      env: { PATH: `${bin}:${PATH}`, AGENT_MEMORY_CORE_URL: origin },
      readSettingsOrigin: async () => origin,
      openSocket: (url, headers) => {
        const sock = openWebSocket(url, headers);
        if (!process.env.PAM_E2E_LOG) return sock;
        const send = sock.send.bind(sock);
        sock.send = (data: string) => {
          console.log(`[ws out] ${String(JSON.parse(data).type)}`);
          send(data);
        };
        sock.on("message", (data: unknown) => console.log(`[ws in] ${String(JSON.parse(String(data)).type)}`));
        return sock;
      },
      now: Date.now,
      log: (m) => process.env.PAM_E2E_LOG && console.log(`[agent] ${m}`),
    });
    await agent.start();
    await waitFor("synced", () => agent.sync.state() === "synced");
    return { agent, dir, store };
  }
  const urlShown = (agent: DeviceAgent) =>
    waitFor("url", () => (agent.addAccount.view() as { url?: string }).url, 15_000).catch((e: Error) => {
      throw new Error(`${e.message}; view ${JSON.stringify(agent.addAccount.view())}`);
    });
  const finished = (agent: DeviceAgent) =>
    waitFor(
      "add account finished",
      () => {
        const v = agent.addAccount.view();
        return v.state === "done" || v.state === "failed" ? v : false;
      },
      30_000,
    ).catch((e: Error) => {
      throw new Error(`${e.message}; view ${JSON.stringify(agent.addAccount.view())}`);
    });

  it("adds a Claude account with a hashed keychain item, uploads it as version 1 and leaves nothing", async () => {
    const home = await mkdtemp(join(tmpdir(), "pam-e2e-home-"));
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(
      join(bin, "claude"),
      `#!/bin/sh
exec 2>"${home}/claude.trace"
set -x
echo "If the browser did not open, visit: https://claude.ai/oauth/authorize?code=true&state=e2e"
read code
HASH=$(printf %s "$CLAUDE_CONFIG_DIR" | shasum -a 256 | cut -c1-8)
mkdir -p "$CLAUDE_CONFIG_DIR"
${mac ? `HOME="${USER_HOME}" /usr/bin/security add-generic-password -U -s "Claude Code-credentials-$HASH" -a "$USER" -w` : `echo`} '{"claudeAiOauth":{"accessToken":"e2e-at","refreshToken":"e2e-rt","expiresAt":${FAR},"scopes":["user:inference"],"subscriptionType":"max"}}'${mac ? "" : ` > "$CLAUDE_CONFIG_DIR/.credentials.json"`}
echo '{"oauthAccount":{"emailAddress":"e2e-claude@x.com","accountUuid":"u1"}}' > "$CLAUDE_CONFIG_DIR/.claude.json"
`,
    );
    await chmod(join(bin, "claude"), 0o755);
    const { agent, dir, store } = await newAgent(home, bin);
    const hashedBefore = mac ? await hashedItems() : 0;

    await agent.addAccount.start("claude");
    await urlShown(agent);
    await agent.addAccount.submitCode("e2e-code");
    const claudeView = await finished(agent).catch(async (e: Error) => {
      throw new Error(`${e.message}\n${(await readFile(join(home, "claude.trace"), "utf8").catch(() => "no trace")).slice(-800)}`);
    });
    expect(claudeView).toEqual({ state: "done", tool: "claude", email: "e2e-claude@x.com" });

    expect(await overviewText()).toContain("e2e-claude@x.com");
    expect(await readdir(join(dir, "add-account"))).toEqual([]);
    if (mac) expect(await hashedItems()).toBe(hashedBefore);
    // The account is held by this machine but not applied: the tool keeps what it had.
    expect((await store.readAgentState()).accounts["claude:e2e-claude@x.com"]?.version).toBe(1);
    expect((await store.readAgentState()).applied.claude).toBeUndefined();
    await agent.stop();
    await rm(home, { recursive: true, force: true });
  }, 90_000);

  it("adds a Codex account with the device login", async () => {
    const home = await mkdtemp(join(tmpdir(), "pam-e2e-home-"));
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    const auth = { OPENAI_API_KEY: null, tokens: { access_token: jwt({ exp: Math.floor(FAR / 1000) }), refresh_token: "e2e-rt", id_token: jwt({ email: "e2e-codex@x.com" }), account_id: "e2e-acc" } };
    await writeFile(join(bin, "codex"), `#!/bin/sh\necho "Open https://auth.openai.com/codex/device and enter ABCD-12345"\nsleep 1\nmkdir -p "$CODEX_HOME"\ncat > "$CODEX_HOME/auth.json" <<'EOF'\n${JSON.stringify(auth)}\nEOF\n`);
    await chmod(join(bin, "codex"), 0o755);
    const { agent, dir } = await newAgent(home, bin);
    await agent.addAccount.start("codex");
    expect(await finished(agent)).toEqual({ state: "done", tool: "codex", email: "e2e-codex@x.com" });
    expect(await overviewText()).toContain("e2e-codex@x.com");
    expect(await readdir(join(dir, "add-account"))).toEqual([]);
    await agent.stop();
    await rm(home, { recursive: true, force: true });
  }, 90_000);

  it.skipIf(mac)("says that agy login is not supported off macOS", async () => {
    const home = await mkdtemp(join(tmpdir(), "pam-e2e-home-"));
    const { agent } = await newAgent(home, join(home, "bin"));
    expect(await agent.addAccount.start("agy")).toEqual({ state: "failed", tool: "agy", reason: "agy_store_unsupported" });
    await agent.stop();
    await rm(home, { recursive: true, force: true });
  });

  it.skipIf(!mac)("adds an agy account through the login keychain item and puts the live login back exactly", async () => {
    const home = await mkdtemp(join(tmpdir(), "pam-e2e-home-"));
    const bin = join(home, "bin");
    await mkdir(bin, { recursive: true });
    const raw = AGY_KEYCHAIN_PREFIX + Buffer.from(JSON.stringify({ auth_method: "consumer", id_token_email: "e2e-agy@x.com", token: { access_token: "e2e-agy-at", refresh_token: "e2e-agy-rt", expiry: new Date(FAR).toISOString() } })).toString("base64");
    await writeFile(join(bin, "agy"), `#!/bin/bash\necho "Open https://accounts.google.com/o/oauth2/auth?client_id=e2e to sign in"\nprintf "Enter the authorization code: "\nread -r code\nHOME="${USER_HOME}" /usr/bin/security add-generic-password -U -s ${AGY_KEYCHAIN_SERVICE} -a ${AGY_KEYCHAIN_ACCOUNT} -w '${raw}'\n`);
    await chmod(join(bin, "agy"), 0o755);
    const liveBefore = digest(await keychainItem(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT));
    const { agent } = await newAgent(home, bin);
    await agent.addAccount.start("agy");
    await urlShown(agent);
    await agent.addAccount.submitCode("e2e-code");
    expect(await finished(agent)).toEqual({ state: "done", tool: "agy", email: "e2e-agy@x.com" });
    expect(digest(await keychainItem(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT))).toBe(liveBefore);
    expect(await overviewText()).toContain("e2e-agy@x.com");
    await agent.stop();
    await rm(home, { recursive: true, force: true });
  }, 90_000);

  it.skipIf(!codexInstalled)("moves the Codex hooks into hooks.json with the real codex, keeps user hooks, and a second run changes nothing", async () => {
    const home = await mkdtemp(join(tmpdir(), "pam-e2e-home-"));
    const codexDir = join(home, ".codex");
    await mkdir(codexDir, { recursive: true });
    const command = codexHookCommand(home);
    await writeFile(join(codexDir, "hooks.json"), JSON.stringify({ hooks: { SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "echo user", timeout: 3 }] }] } }, null, 2) + "\n");
    await writeFile(
      join(codexDir, "config.toml"),
      `model = "gpt-5"\n\n[[hooks.SessionStart]]\n# >>> agent-memory hooks >>>\nmatcher = "startup|resume|clear|fork"\n\n[[hooks.SessionStart.hooks]]\ntype = "command"\ncommand = "${command}"\ntimeout = 5\n\n[[hooks.UserPromptSubmit]]\n[[hooks.UserPromptSubmit.hooks]]\ntype = "command"\ncommand = "${command}"\ntimeout = 5\n\n[hooks.state]\n\n# <<< agent-memory hooks <<<\n`,
    );
    const env: NodeJS.ProcessEnv = { PATH, HOME: home, CODEX_HOME: codexDir };
    const list = createHooksList({ codexBinary: async () => (await sh("/usr/bin/which", ["codex"])).out.trim() || null, env, cwd: home, command });
    expect(await migrateCodexHooks({ home, codexDir, command, list, now: Date.now() })).toBe("migrated");
    const config = await readFile(join(codexDir, "config.toml"), "utf8");
    expect(config).not.toContain("hook.sh");
    const json = JSON.parse(await readFile(join(codexDir, "hooks.json"), "utf8"));
    expect(json.hooks.SessionStart[0].hooks[0].command).toBe("echo user");
    const answer = await list();
    expect(typeof answer).toBe("object");
    const listed = (answer as { hooks: { status?: string }[] }).hooks;
    expect(listed.map((h) => h.status)).toEqual(["trusted", "trusted"]);
    const jsonAfter = await readFile(join(codexDir, "hooks.json"), "utf8");
    expect(await migrateCodexHooks({ home, codexDir, command, list, now: Date.now() })).toBe("unchanged");
    expect(await readFile(join(codexDir, "config.toml"), "utf8")).toBe(config);
    expect(await readFile(join(codexDir, "hooks.json"), "utf8")).toBe(jsonAfter);
    await rm(home, { recursive: true, force: true });
  }, 90_000);

  it("brings a killed plugin back within 60 seconds and its device channel reconnects", async () => {
    const fake = await mkdtemp(join(tmpdir(), "pam-e2e-fakehome-"));
    // On a Mac the daemon runs under a temporary home, so nothing of the real one is touched. A systemd user manager reads
    // the real home only, so on Ubuntu (a throwaway container) the daemon runs under it.
    const daemonHome = mac ? fake : USER_HOME;
    const paseoHome = join(fake, "paseo-home");
    const dataDir = join(paseoHome, "plugin-data", "paseo-agent-memory");
    await ensureDataDir(dataDir);
    await writeFile(join(paseoHome, "config.json"), JSON.stringify({ version: 1, pluginsEnabled: true, daemon: { listen: `127.0.0.1:${DAEMON_PORT}`, relay: { enabled: false } } }));
    // The credential names the default origin, which the plugin's settings hold; Core's real address comes from the environment.
    await createStore(dataDir).writeCredential({ version: 1, origin: "https://vtc.taildae6a9.ts.net:8126", instanceId: "default", installId: "e2e-install-0003", keyId: keys.plugin.keyId, key: keys.plugin.key, expiresAt: new Date(FAR).toISOString(), account: { userId: "e2e", username: "e2e" }, teams: [], deviceName: "e2e-daemon", savedAt: new Date().toISOString() });
    const pluginCopy = join(fake, "plugin");
    await cp(process.cwd(), pluginCopy, { recursive: true, filter: (src) => !/node_modules|\/\.git(\/|$)/.test(src) });
    await symlink(join(process.cwd(), "node_modules"), join(pluginCopy, "node_modules"));
    const daemon = spawn("paseo", ["daemon", "run", "--home", paseoHome], { env: { ...process.env, PATH, HOME: daemonHome, AGENT_MEMORY_CORE_URL: origin }, stdio: "ignore" });
    try {
      const cli = (...args: string[]) => sh("paseo", ["--home", paseoHome, ...args], { HOME: daemonHome });
      await waitFor("daemon", async () => (await cli("plugin", "ls")).code === 0, 60_000);
      expect((await cli("plugin", "install", pluginCopy)).code).toBe(0);
      const running = async () => {
        const r = await cli("plugin", "ls", "--json");
        try {
          return (JSON.parse(r.out) as { id: string; status: string }[]).find((p) => p.id === "paseo-agent-memory")?.status === "running";
        } catch {
          return false;
        }
      };
      await waitFor("plugin running", running, 60_000);
      const online = async () => ((await corePost("/v1/devices/overview")).data.devices as { online: boolean }[]).filter((d) => d.online).length;
      await waitFor("device online", async () => (await online()) >= 1, 60_000);
      // The plugin runs in a child of the daemon, which itself sits under a supervisor: walk the process tree.
      const pluginPid = async () => {
        const rows = (await sh("/bin/ps", ["-axo", "pid=,ppid=,command="])).out.split("\n").map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter((m): m is RegExpExecArray => !!m);
        const roots = rows.filter((m) => m[3]!.includes(`daemon run --home ${paseoHome}`)).map((m) => Number(m[1]));
        const below = new Set(roots);
        for (let grew = true; grew; ) {
          grew = false;
          for (const m of rows) if (below.has(Number(m[2])) && !below.has(Number(m[1]))) (below.add(Number(m[1])), (grew = true));
        }
        return Number(rows.find((m) => below.has(Number(m[1])) && m[3]!.includes("plugin-process.js"))?.[1] ?? 0);
      };
      const first = await pluginPid();
      expect(first).toBeGreaterThan(0);
      const killedAt = Date.now();
      process.kill(first, "SIGKILL");
      await waitFor("plugin running again", async () => (await pluginPid()) > 0 && (await pluginPid()) !== first && (await running()), 60_000);
      await waitFor("device online again", async () => (await online()) >= 1, 30_000);
      expect(Date.now() - killedAt).toBeLessThan(60_000);
    } finally {
      if (process.env.PAM_E2E_LOG && !mac) {
        const unit = `${serviceName(paseoHome)}.service`;
        console.log(`[unit]\n${(await sh("systemctl", ["--user", "status", unit, "--no-pager"])).out.slice(-1200)}`);
        console.log(`[watchdog state]\n${await readFile(join(dataDir, "watchdog-state.json"), "utf8").catch(() => "none")}\n${await readFile(join(dataDir, "watchdog.log"), "utf8").catch(() => "")}`);
      }
      const stopped = new Promise<void>((resolve) => daemon.once("exit", () => resolve()));
      daemon.kill("SIGTERM");
      if (mac) await sh("/bin/launchctl", ["bootout", `gui/${userInfo().uid}/com.vtc.${serviceName(paseoHome)}`]);
      else {
        await sh("systemctl", ["--user", "disable", "--now", `${serviceName(paseoHome)}.service`]);
        await rm(join(USER_HOME, ".config", "systemd", "user", `${serviceName(paseoHome)}.service`), { force: true });
      }
      await Promise.race([stopped, new Promise((r) => setTimeout(r, 15_000))]);
      // What the daemon's plugin installed outside the temporary folder: the recorder service (it restarts on its own and
      // would point at a deleted directory) and, on Linux where the daemon uses the real home, the profile lines and /sub files.
      await removeRecorder({ dir: dataDir, platform: process.platform, home: daemonHome, log: () => undefined }).catch(() => undefined);
      if (!mac) {
        await removeProfileBlocks({ home: daemonHome, platform: process.platform }).catch(() => undefined);
        await removeSubCommands({ home: daemonHome }).catch(() => undefined);
      }
      await rm(fake, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    }
  }, 240_000);
});
