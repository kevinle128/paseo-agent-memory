import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import type { AddAccountView } from "../shared/add-account";
import type { AddResult } from "./account-sync";
import { claudeConfig } from "./claude-config";
import { writeAtomic } from "./harness-files";
import { checkLogin, loginOnly, sameLogin } from "./login-check";
import type { Identity } from "./login-identity";
import { AGY_KEYCHAIN_ACCOUNT, AGY_KEYCHAIN_SERVICE, createLoginStores, type Keychain, type LoginBlob, type Tool } from "./login-store";

export type { AddAccountView };

/**
 * Adds a subscription account the way a person would: the tool's own login runs as a child process in a temporary
 * workspace, its login URL (and device code) go to the Account screen through the result, and the finished login is
 * uploaded to Core as version 1 of a new account. The workspace, the temporary keychain item and every process the
 * login started are removed at the end, also after a failure or a cancel, and again at the next start.
 *
 * agy has one login, in the login keychain item, so it cannot run in a workspace: the live item is saved to a file
 * first (mode 600), agy writes the new login into it, and the saved item is written back and read back to check.
 * While that lasts the plugin's own agy writers are held (`hold`).
 */

const LOGIN_TIMEOUT_MS = 10 * 60_000;
const OUTPUT_KEEP = 16_384;
const KILL_GRACE_MS = 1_500;
const CODE = /^[\x21-\x7e]{4,4096}$/;
// agy's login screen needs a terminal. A wide one, so a long URL is not cut across lines. `script` cannot be used: it
// stops when its stdin is a socket (what Node gives a child). The Python pty module copes with that.
const MAC_TERMINAL = (argv: string[]) => ["/usr/bin/python3", "-c", "import pty,sys; sys.exit(pty.spawn(sys.argv[1:])>>8)", "sh", "-c", 'stty cols 400 rows 60 2>/dev/null; exec "$0" "$@"', ...argv];

interface Pending {
  tool: Tool;
  dir: string;
  agy?: { existed: boolean; raw: string | null };
}

export interface AddAccountDeps {
  /** The plugin's private data directory. */
  dir: string;
  home: string;
  /** The daemon environment: only PATH, LANG and TMPDIR are passed on to the login process. */
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  keychain: Keychain;
  user: string;
  shell: string;
  findBinary(tool: Tool): Promise<string | null>;
  /** Core has answered on the channel, so an upload can work. Checked before the person logs in. */
  isSynced(): boolean;
  upload(input: { tool: Tool; email: string; blob: LoginBlob }): Promise<AddResult>;
  identify(tool: Tool, blob: LoginBlob, env: NodeJS.ProcessEnv): Promise<Identity | null>;
  /** Holds the plugin's own writers and watch of the agy store while the login item is not the owner's login. */
  hold: { begin(tool: Tool): void | Promise<void>; end(tool: Tool): void };
  wrapTerminal?: (argv: string[]) => string[];
  log(message: string): void;
  now(): number;
  pollMs?: number;
  timeoutMs?: number;
  /** Tests count how many login processes were started. */
  spawnObserver?: (tool: Tool) => void;
}

interface Run {
  tool: Tool;
  dir: string;
  tempEnv: NodeJS.ProcessEnv;
  child?: ChildProcess;
  output: string;
  agy?: { existed: boolean; raw: string | null; baseline: LoginBlob | null };
  poll?: ReturnType<typeof setInterval>;
  timer?: ReturnType<typeof setTimeout>;
  exited: Promise<void>;
  markExited(): void;
  hasExited: boolean;
  ending?: Promise<void>;
  /** Checks run one after the other, so the check at process exit sees the result of one that was running. */
  checks: Promise<void>;
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-B]|\r/g;
const URL_RE = /https:\/\/[^\s"'<>\x00-\x1f]+/g;
const AUTH_URL = /(oauth|authorize|device|login|auth)/i;
const DEVICE_CODE = /\b[A-Z0-9]{4}-[A-Z0-9]{4,6}\b/;

function parseOutput(text: string): { url?: string; userCode?: string } {
  const urls = [...text.matchAll(URL_RE)].map((m) => m[0].replace(/[.,;:)\]]+$/, ""));
  const url = urls.find((u) => AUTH_URL.test(u)) ?? urls[0];
  return { ...(url ? { url } : {}), ...(DEVICE_CODE.exec(text) ? { userCode: DEVICE_CODE.exec(text)![0] } : {}) };
}

function codexEmail(blob: LoginBlob): string {
  const tokens = blob.tokens as { id_token?: unknown } | undefined;
  const part = typeof tokens?.id_token === "string" ? tokens.id_token.split(".")[1] : undefined;
  try {
    const email = part ? (JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as { email?: unknown }).email : undefined;
    return typeof email === "string" ? email.trim().toLowerCase() : "";
  } catch {
    return "";
  }
}

function killTree(child: ChildProcess | undefined, signal: NodeJS.Signals) {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Already gone.
    }
  }
}

export function createAddAccount(deps: AddAccountDeps) {
  const root = join(deps.dir, "add-account");
  const pendingFile = join(root, ".pending.json");
  const mac = deps.platform === "darwin";
  let current: AddAccountView = { state: "idle" };
  let run: Run | null = null;

  const fail = (tool: Tool | undefined, reason: string): AddAccountView => ({ state: "failed", ...(tool ? { tool } : {}), reason });

  async function savePending(pending: Pending) {
    await writeAtomic(pendingFile, JSON.stringify(pending), true);
  }

  async function readPending(): Promise<Pending | null> {
    try {
      return JSON.parse(await readFile(pendingFile, "utf8")) as Pending;
    } catch {
      return null;
    }
  }

  /** Puts agy's keychain item back as it was. Throws when the read-back differs: the saved copy then stays on disk. */
  async function restoreAgy(saved: { existed: boolean; raw: string | null }) {
    if (saved.existed && saved.raw !== null) {
      await deps.keychain.write(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT, saved.raw);
      if ((await deps.keychain.read(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT)) !== saved.raw) throw new Error("agy_restore_failed");
    } else {
      await deps.keychain.remove(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT);
      if ((await deps.keychain.read(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT)) !== null) throw new Error("agy_restore_failed");
    }
  }

  /** What a login leaves outside its process: stragglers, the hashed Claude item, the agy item, the directory. */
  async function removeLeftovers(pending: Pending): Promise<boolean> {
    let clean = true;
    if (deps.platform !== "win32") await new Promise<void>((resolve) => execFile("pkill", ["-f", "--", pending.dir], () => resolve()));
    if (pending.tool === "claude" && mac) {
      const service = claudeConfig({ home: deps.home, env: { CLAUDE_CONFIG_DIR: join(pending.dir, "cfg") } }).keychainService;
      try {
        const account = (await deps.keychain.accountOf?.(service)) ?? deps.user;
        await deps.keychain.remove(service, account);
        if ((await deps.keychain.read(service)) !== null) throw new Error("left");
      } catch {
        deps.log("claude temporary keychain item could not be removed");
        clean = false;
      }
    }
    if (pending.tool === "agy" && pending.agy) {
      try {
        await restoreAgy(pending.agy);
      } catch {
        deps.log("agy login could not be put back; it is tried again at the next start");
        clean = false;
      }
    }
    await rm(pending.dir, { recursive: true, force: true });
    if (clean) await rm(pendingFile, { force: true });
    return clean;
  }

  async function end(target: Run, next: AddAccountView): Promise<AddAccountView> {
    target.ending ??= (async () => {
      clearInterval(target.poll);
      clearTimeout(target.timer);
      killTree(target.child, "SIGTERM");
      const hard = setTimeout(() => killTree(target.child, "SIGKILL"), KILL_GRACE_MS);
      await Promise.race([target.exited, new Promise((r) => setTimeout(r, KILL_GRACE_MS * 2))]);
      clearTimeout(hard);
      try {
        await removeLeftovers({ tool: target.tool, dir: target.dir, ...(target.agy ? { agy: { existed: target.agy.existed, raw: target.agy.raw } } : {}) });
      } finally {
        if (target.tool === "agy") deps.hold.end("agy");
        if (run === target) run = null;
        current = next;
      }
    })();
    await target.ending;
    return current;
  }

  /** The login a finished tool left in the temporary workspace (or, for agy, in the keychain item). */
  async function readFresh(target: Run): Promise<LoginBlob | null> {
    const stores = createLoginStores({ home: deps.home, platform: deps.platform, keychain: deps.keychain, backupDir: join(target.dir, ".backup"), user: deps.user, env: target.tempEnv });
    const blob = await stores[target.tool].read();
    if (!blob) return null;
    if (target.tool === "agy" && target.agy?.baseline && sameLogin("agy", blob, target.agy.baseline)) return null;
    return blob;
  }

  async function finish(target: Run, blob: LoginBlob): Promise<AddAccountView> {
    const check = checkLogin(target.tool, blob);
    if (!check.ok) return end(target, fail(target.tool, check.reason));
    const identity = await deps.identify(target.tool, blob, target.tempEnv).catch(() => null);
    const email = target.tool === "codex" ? codexEmail(blob) : (identity?.email ?? "").trim().toLowerCase();
    // Claude Code writes the name of the account a moment after the login: wait for it while the process runs.
    if (!email && !target.hasExited) return current;
    if (!email) return end(target, fail(target.tool, "email_unknown"));
    current = { state: "uploading", tool: target.tool };
    const result = await deps.upload({ tool: target.tool, email, blob: loginOnly(target.tool, blob) });
    return end(target, result.ok ? { state: "done", tool: target.tool, email } : fail(target.tool, result.reason));
  }

  function check(target: Run): Promise<void> {
    target.checks = target.checks.then(async () => {
      if (target.ending || current.state === "uploading") return;
      try {
        const blob = await readFresh(target);
        if (blob) await finish(target, blob);
      } catch (error) {
        // A store that could not be read this time is read again at the next tick.
        deps.log(`add account: ${target.tool} login not read yet (${error instanceof Error ? error.message : "error"})`);
      }
    });
    return target.checks;
  }

  return {
    view: (): AddAccountView => current,

    async start(tool: Tool): Promise<AddAccountView> {
      if (run) return fail(tool, "already_running");
      if (deps.platform === "win32") return (current = fail(tool, "platform_unsupported"));
      if (tool === "agy" && !mac) return (current = fail(tool, "agy_store_unsupported"));
      if (!deps.isSynced()) return (current = fail(tool, "not_synced"));
      // The run is claimed before the first await: a second start in the meantime finds it taken.
      let markExited = () => undefined as void;
      const target: Run = { tool, dir: "", tempEnv: {}, output: "", exited: new Promise<void>((r) => (markExited = r)), markExited: () => markExited(), hasExited: false, checks: Promise.resolve() };
      run = target;
      const refuse = (view: AddAccountView) => {
        if (run === target) run = null;
        return (current = view);
      };
      let binary: string | null;
      try {
        binary = await deps.findBinary(tool);
        if (!binary) return refuse(fail(tool, "tool_not_found"));
        await mkdir(root, { recursive: true, mode: 0o700 });
        // What an earlier login left (an agy item that was not put back) is cleaned first: this login would save the
        // changed item as the original.
        const left = await readPending();
        if (left && !(await removeLeftovers(left))) return refuse(fail(tool, "cleanup_pending"));
        target.dir = join(await realpath(root), `${tool}-${randomBytes(6).toString("hex")}`);
      } catch {
        return refuse(fail(tool, "start_failed"));
      }
      const dir = target.dir;
      current = { state: "waiting", tool, needsCode: tool !== "codex" };
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const cfg = join(dir, "cfg");
        await mkdir(cfg, { mode: 0o700 });
        target.tempEnv = tool === "claude" ? { CLAUDE_CONFIG_DIR: cfg } : tool === "codex" ? { CODEX_HOME: cfg } : {};
        const pending: Pending = { tool, dir };
        if (tool === "agy") {
          const raw = await deps.keychain.read(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT);
          pending.agy = { existed: raw !== null, raw };
          // The saved login is on disk before agy can change the item.
          await savePending(pending);
          await deps.hold.begin("agy");
          const stores = createLoginStores({ home: deps.home, platform: deps.platform, keychain: deps.keychain, backupDir: join(dir, ".backup"), user: deps.user, env: {} });
          target.agy = { existed: pending.agy.existed, raw, baseline: await stores.agy.read().catch(() => null) };
        } else {
          await savePending(pending);
        }

        const args = tool === "claude" ? ["auth", "login", "--claudeai"] : tool === "codex" ? ["login", "--device-auth"] : ["--gemini_dir", cfg];
        const wrap = tool === "agy" ? (deps.wrapTerminal ?? MAC_TERMINAL) : (argv: string[]) => argv;
        const [command, ...rest] = wrap([binary, ...args]);
        // Built from nothing: no API key, base URL or proxy of the daemon reaches the login.
        const env: Record<string, string> = {
          HOME: deps.home,
          PATH: deps.env.PATH ?? "",
          USER: deps.user,
          SHELL: deps.shell,
          LANG: deps.env.LANG ?? "C.UTF-8",
          TERM: "xterm-256color",
          ...(deps.env.TMPDIR ? { TMPDIR: deps.env.TMPDIR } : {}),
          ...(target.tempEnv as Record<string, string>),
        };
        deps.spawnObserver?.(tool);
        const child = spawn(command!, rest, { env, cwd: dir, stdio: ["pipe", "pipe", "pipe"], detached: true });
        target.child = child;
        const onData = (chunk: Buffer) => {
          target.output = (target.output + chunk.toString("utf8").replace(ANSI, "")).slice(-OUTPUT_KEEP);
          if (current.state === "waiting" && current.tool === tool) current = { ...current, ...parseOutput(target.output) };
        };
        child.stdout.on("data", onData);
        child.stderr.on("data", onData);
        child.stdin.on("error", () => undefined);
        child.on("error", () => {
          target.markExited();
          void end(target, fail(tool, tool === "agy" ? "terminal_helper_missing" : "tool_not_found"));
        });
        child.on("exit", () => {
          target.hasExited = true;
          target.markExited();
          // The login may have been written just before the process ended.
          void (async () => {
            await check(target);
            if (!target.ending && current.state !== "uploading") await end(target, fail(tool, "login_not_completed"));
          })();
        });
        target.poll = setInterval(() => void check(target), deps.pollMs ?? 1_000);
        target.timer = setTimeout(() => void end(target, fail(tool, "timeout")), deps.timeoutMs ?? LOGIN_TIMEOUT_MS);
        deps.log(`add account: ${tool} login started`);
      } catch (error) {
        deps.log(`add account: ${tool} login could not start (${error instanceof Error ? error.message : "error"})`);
        await end(target, fail(tool, "start_failed"));
      }
      return current;
    },

    /** The code the person copied from the browser. Only for a login that waits for one. */
    async submitCode(code: string): Promise<AddAccountView> {
      const target = run;
      if (!target || current.state !== "waiting" || !current.needsCode || !CODE.test(code)) return current;
      target.child?.stdin?.write(`${code}${target.tool === "agy" ? "\r" : "\n"}`);
      return current;
    },

    async cancel(): Promise<AddAccountView> {
      if (run) await end(run, { state: "idle" });
      else if (current.state !== "idle") current = { state: "idle" };
      return current;
    },

    /** At start: what a login left behind when the plugin stopped in the middle of it. */
    async recover(): Promise<void> {
      const pending = await readPending();
      if (!pending) return;
      deps.log(`add account: cleaning up a ${pending.tool} login that did not finish`);
      await removeLeftovers(pending);
    },
  };
}

export type AddAccount = ReturnType<typeof createAddAccount>;
