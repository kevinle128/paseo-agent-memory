import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { probeTool, runTool } from "../server/tool-probe";

// A hit made while the tool ran: a little after the run began, whatever the clock tick.
const hit = (ua: string, upgrade = false, path = "/x") => ({ t: Date.now() + 5000, path, ua, upgrade });

function setup(hits: ReturnType<typeof hit>[]) {
  const runs: { file: string; args: string[]; vars: Record<string, string> }[] = [];
  const deps = {
    dir: "/data",
    port: 18463,
    home: "/home/u",
    scratch: "/tmp/probe-x",
    run: async (file: string, args: string[], vars: Record<string, string>) => {
      runs.push({ file, args, vars });
    },
    hits: async () => hits,
    writeFile: async () => {},
    log: () => {},
  };
  return { deps, runs };
}

describe("probe of a real tool", () => {
  it("Claude: its own request reaches the recorder's probe host through the proxy, with no login", async () => {
    const { deps, runs } = setup([hit("claude-cli/2.1.337 (external, sdk-cli)", false, "/v1/messages")]);
    expect(await probeTool("claude", "/bin/claude", deps)).toEqual({ ok: true });
    expect(runs[0]!.vars).toMatchObject({ ANTHROPIC_BASE_URL: "https://probe.agent-memory.invalid", HTTPS_PROXY: "http://127.0.0.1:18463", NODE_EXTRA_CA_CERTS: "/data/recorder-data/ca/ca.pem" });
    expect(runs[0]!.vars.ANTHROPIC_API_KEY).toBeTruthy();
    expect(runs[0]!.vars.HOME).toBe("/tmp/probe-x");
  });
  it("Claude: no request at the probe host means the tool did not use the proxy or does not trust the CA", async () => {
    expect(await probeTool("claude", "/bin/claude", setup([]).deps)).toEqual({ ok: false });
    expect(await probeTool("claude", "/bin/claude", setup([hit("curl/8")]).deps)).toEqual({ ok: false });
  });
  it("Codex: needs its WebSocket upgrade to reach the probe host, not only an HTTP request", async () => {
    const plain = [hit("codex_exec/0.174.0 (Mac OS)", false, "/backend-api/wham/accounts/check")];
    expect(await probeTool("codex", "/bin/codex", setup(plain).deps)).toEqual({ ok: false });
    const { deps, runs } = setup([...plain, hit("codex_exec/0.174.0 (Mac OS)", true, "/backend-api/codex/responses")]);
    expect(await probeTool("codex", "/bin/codex", deps)).toEqual({ ok: true });
    expect(runs[0]!.args).toContain("exec");
    expect(runs[0]!.args.join(" ")).toContain('chatgpt_base_url="https://probe.agent-memory.invalid/backend-api"');
    expect(runs[0]!.vars.CODEX_HOME).toBe("/tmp/probe-x/codex");
    expect(runs[0]!.vars.CODEX_CA_CERTIFICATE).toBe("/data/recorder-data/ca/ca.pem");
  });
  it("agy: uses its trust bundle and a gateway URL at the probe host, so no login is needed", async () => {
    const { deps, runs } = setup([hit("antigravity/cli/1.5.27 (aidev_client)")]);
    expect(await probeTool("agy", "/bin/agy", deps)).toEqual({ ok: true });
    expect(runs[0]!.vars).toMatchObject({ AGY_LLM_GATEWAY_URL: "https://probe.agent-memory.invalid", SSL_CERT_FILE: "/data/recorder-data/ca-bundle.pem" });
    expect(runs[0]!.args.some((a) => a.startsWith("--gemini_dir=/tmp/probe-x"))).toBe(true);
  });
  it("counts only hits made after the run began", async () => {
    const old = { ...hit("claude-cli/2.1.337"), t: Date.now() - 60_000 };
    expect(await probeTool("claude", "/bin/claude", setup([old]).deps)).toEqual({ ok: false });
  });
});

/** A child that only ends when told to, and a spawn that records every start. */
function fakeSpawn(options: { taskkillFails?: boolean } = {}) {
  const starts: { file: string; args: string[]; opts: Record<string, any> }[] = [];
  const children: (EventEmitter & { pid: number; exitCode: number | null; signalCode: null; stdin: { ended?: string; end(text?: string): void; on(): void }; kill: ReturnType<typeof vi.fn> })[] = [];
  const spawn = ((file: string, args: string[], opts: Record<string, any>) => {
    starts.push({ file, args, opts });
    const child = Object.assign(new EventEmitter(), {
      pid: 4000 + starts.length,
      exitCode: null as number | null,
      signalCode: null,
      stdin: { ended: undefined as string | undefined, end(text?: string) { this.ended = text ?? ""; }, on() {} },
      kill: vi.fn(),
      unref() {},
    });
    if (/taskkill/i.test(file)) {
      // Windows taskkill: ends the child it names, unless it is told to fail.
      queueMicrotask(() => {
        if (!options.taskkillFails) {
          const target = children.find((c) => String(c.pid) === args[1]);
          if (target) (target.exitCode = 1, target.emit("exit", 1), target.emit("close", 1));
        }
        child.emit("exit", options.taskkillFails ? 1 : 0);
      });
    } else children.push(child);
    return child;
  }) as never;
  return { spawn, starts, children };
}

describe("run of a real tool", () => {
  // The fake children have made-up pids: a POSIX stop must never signal a real process group with that id.
  let kill: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    kill = vi.spyOn(process, "kill").mockImplementation(() => true);
  });
  afterEach(() => kill.mockRestore());
  const winEnv = { SystemRoot: "C:\\Windows", COMSPEC: "C:\\Windows\\System32\\cmd.exe", PATHEXT: ".EXE;.CMD", APPDATA: "C:\\Users\\real\\AppData", USERPROFILE: "C:\\Users\\real", TOKEN: "secret" };
  const natives = (starts: { file: string }[]) => starts.filter((s) => !/taskkill/i.test(s.file));

  it("settles at the time limit even when the child ignores the stop and taskkill fails", async () => {
    const { spawn, starts, children } = fakeSpawn({ taskkillFails: true });
    const log = vi.fn();
    const run = runTool(20, "C:\\bin", { platform: "win32", env: winEnv, spawn, log, graceMs: 5 });
    await run("C:\\tools\\agy.exe", ["--x"], { HOME: "C:\\scratch" }, "input\n");
    expect(starts[1]!.file).toMatch(/taskkill\.exe$/i);
    expect(starts[1]!.args).toEqual(["/PID", String(children[0]!.pid), "/T", "/F"]);
    // It never ended: one log line, and no second probe for the same tool while it lives.
    await new Promise((r) => setTimeout(r, 30));
    expect(log).toHaveBeenCalledTimes(1);
    await run("C:\\tools\\agy.exe", [], { HOME: "C:\\scratch" });
    expect(natives(starts)).toHaveLength(1);
    expect(log).toHaveBeenCalledTimes(2);
    // Another tool is not held back.
    await run("C:\\tools\\claude.exe", [], { HOME: "C:\\scratch" });
    expect(natives(starts)).toHaveLength(2);
  });

  it("Windows: a .cmd file gets a shell and a quoted path, the system variables come in, and USERPROFILE is the scratch folder", async () => {
    const { spawn, starts } = fakeSpawn();
    const run = runTool(10, "C:\\bin", { platform: "win32", env: winEnv, spawn });
    await run("C:\\Users\\Đ x\\codex.CMD", ["exec", "x"], { HOME: "C:\\scratch", CODEX_HOME: "C:\\scratch\\codex" });
    const first = starts[0]!;
    expect(first.file).toBe('"C:\\Users\\Đ x\\codex.CMD" exec x');
    expect(first.args).toEqual([]);
    expect(first.opts).toMatchObject({ shell: true, detached: false, windowsHide: true });
    const childEnv = first.opts["env"];
    expect(childEnv).toMatchObject({ PATH: "C:\\bin", SYSTEMROOT: "C:\\Windows", PATHEXT: ".EXE;.CMD", USERPROFILE: "C:\\scratch", HOME: "C:\\scratch", CODEX_HOME: "C:\\scratch\\codex" });
    // Nothing else of the daemon's variables reaches the tool.
    expect(childEnv.TOKEN).toBeUndefined();
    expect(childEnv.APPDATA).toBe("C:\\Users\\real\\AppData");
  });

  it("Windows: an argument of a .cmd file with a space or a cmd.exe operator is quoted, and an unsafe one starts nothing", async () => {
    const { spawn, starts } = fakeSpawn();
    const run = runTool(10, "C:\\bin", { platform: "win32", env: winEnv, spawn });
    await run("C:\\tools\\agy.cmd", ["--gemini_dir=C:\\Users\\A & B\\data\\gemini", "--add-dir", "C:\\Users\\A & B\\data\\", "-c", 'url="https://x"'], { HOME: "C:\\s" });
    expect(starts[0]!.file).toBe('"C:\\tools\\agy.cmd" "--gemini_dir=C:\\Users\\A & B\\data\\gemini" --add-dir "C:\\Users\\A & B\\data\\\\" -c url="https://x"');
    for (const bad of ["C:\\a b\\%PATH%", 'a "b" & c', 'odd"quote']) {
      await expect(runTool(10, "", { platform: "win32", env: winEnv, spawn })("C:\\tools\\agy.cmd", [bad], { HOME: "C:\\s" }), bad).rejects.toThrow(/unsafe_shim_argument/);
    }
    expect(natives(starts)).toHaveLength(1);
  });

  it("a real file on Windows needs no shell, and elsewhere the child gets its own process group", async () => {
    const win = fakeSpawn();
    await runTool(5, "", { platform: "win32", env: winEnv, spawn: win.spawn })("C:\\tools\\claude.exe", [], { HOME: "C:\\s" });
    expect(win.starts[0]!.opts.shell).toBe(false);
    const posix = fakeSpawn();
    await runTool(5, "/bin", { platform: "linux", env: {}, spawn: posix.spawn })("/bin/claude", [], { HOME: "/s" });
    expect(posix.starts[0]!.opts).toMatchObject({ detached: true, shell: false });
    expect(posix.starts[0]!.opts["env"]).toEqual({ PATH: "/bin", HOME: "/s" });
    expect(kill).toHaveBeenCalledWith(-posix.children[0]!.pid, "SIGKILL");
  });

  it("an abort stops the child and settles the run, and an abort before the run starts nothing", async () => {
    const { spawn, starts } = fakeSpawn();
    const controller = new AbortController();
    const done = runTool(60_000, "", { platform: "win32", env: winEnv, spawn })("C:\\tools\\agy.exe", [], { HOME: "C:\\s" }, undefined, controller.signal);
    controller.abort();
    await done;
    expect(starts.some((s) => /taskkill/i.test(s.file))).toBe(true);
    const before = starts.length;
    await runTool(60_000, "", { platform: "win32", env: winEnv, spawn })("C:\\tools\\other.exe", [], { HOME: "C:\\s" }, undefined, controller.signal);
    expect(starts.length).toBe(before);
  });

  it("the input is written and its stream is ended, so the tool sees the end of its input", async () => {
    const { spawn, children } = fakeSpawn();
    const run = runTool(10, "", { platform: "linux", env: {}, spawn })("/bin/agy", [], { HOME: "/s" }, "hello\n");
    expect(children[0]!.stdin.ended).toBe("hello\n");
    await run;
    expect(kill).toHaveBeenCalledWith(-children[0]!.pid, "SIGKILL");
  });
});
