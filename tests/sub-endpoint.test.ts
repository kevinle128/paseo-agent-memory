import { mkdtemp, readFile, readdir, stat, writeFile, mkdir } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssignOutcome } from "../server/account-sync";
import { createSubEndpoint, removeCodexEndpoint } from "../server/sub-endpoint";
import { installSubCommands, removeSubCommands } from "../server/sub-commands";

const closers: (() => Promise<void>)[] = [];
/** The tools' config directories exist when the tools are installed: the commands go only into those. */
const installTools = (home: string) => Promise.all([".claude", ".codex", ".gemini"].map((d) => mkdir(join(home, d), { recursive: true })));
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function start(
  over: {
    move?: (tool: string, email: string) => Promise<AssignOutcome>;
    recall?: (body: { client: string; session_id: string; cwd: string; prompt: string }) => Promise<object | null>;
    codexLogin?: () => Promise<{ access_token: string; id_token: string } | null>;
    dir?: string;
  } = {},
) {
  const dir = over.dir ?? (await mkdtemp(join(tmpdir(), "pam-sub-")));
  const move = vi.fn(over.move ?? (async () => ({ kind: "use", account: "claude:b@x.com", email: "b@x.com" }) as AssignOutcome));
  const endpoint = await createSubEndpoint({
    dir,
    applied: async () => ({ claude: { account: "claude:a@x.com", email: "a@x.com", version: 3 }, codex: { account: "codex:c@x.com", email: "c@x.com", version: 1, runningSessionsKeepOldAccount: true } }),
    needsLogin: async () => ["claude:z@x.com"],
    foreign: async () => ({ codex: { account: "codex:c@x.com", reason: "mismatch" as const } }),
    move,
    ...(over.recall ? { recall: over.recall } : {}),
    ...(over.codexLogin ? { codexLogin: over.codexLogin } : {}),
  });
  closers.push(endpoint.close);
  const info = Object.fromEntries((await readFile(join(dir, "sub-endpoint"), "utf8")).trim().split("\n").map((l) => l.split("=") as [string, string]));
  const call = (path: string, body: unknown, headers: Record<string, string> = { "x-pam-token": info.token! }) =>
    new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: Number(info.port), path, method: "POST", headers: { "content-type": "application/json", ...headers } }, (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(raw || "{}") }));
      });
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  const raw = (path: string, payload: unknown) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: Number(info.port), path, method: "POST", headers: { "content-type": "application/json", "x-pam-token": info.token! } }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      });
      req.on("error", reject);
      req.end(JSON.stringify(payload));
    });
  return { dir, info, call, move, raw, endpoint };
}

describe("account switch refusal", () => {
  it("passes no_permission on, so the person sees why the switch did not happen", async () => {
    const { call } = await start({ move: async () => ({ kind: "rejected", reason: "no_permission" }) });
    expect((await call("/sub/switch", { tool: "claude", email: "x@x.com" })).json).toEqual({ ok: false, reason: "no_permission" });
  });
});

describe("codex token route", () => {
  const post = (url: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
      const target = new URL(url);
      const req = http.request({ host: target.hostname, port: Number(target.port), path: target.pathname, method: "POST", headers: { "content-type": "application/json", ...headers } }, (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(raw || "{}") }));
      });
      req.on("error", reject);
      req.end(JSON.stringify({ client_id: "app_x", grant_type: "refresh_token", refresh_token: "" }));
    });

  it("answers Codex's refresh with the pushed login and an empty refresh token, with no token header", async () => {
    const codexLogin = vi.fn(async () => ({ access_token: "acc-1", id_token: "id-1" }));
    const { endpoint } = await start({ codexLogin });
    expect(await post(endpoint.codexUrl)).toEqual({ status: 200, json: { access_token: "acc-1", id_token: "id-1", refresh_token: "" } });
    expect(codexLogin).toHaveBeenCalledTimes(1);
  });

  it("answers 503 (a temporary failure for Codex, not a refused login) when no login can be had", async () => {
    const { endpoint } = await start({ codexLogin: async () => null });
    expect((await post(endpoint.codexUrl)).status).toBe(503);
    const failing = await start({
      codexLogin: async () => {
        throw new Error("boom");
      },
    });
    expect((await post(failing.endpoint.codexUrl)).status).toBe(503);
  });

  it("answers 404 for a wrong secret, and never calls for a login", async () => {
    const codexLogin = vi.fn(async () => ({ access_token: "acc-1", id_token: "id-1" }));
    const { endpoint } = await start({ codexLogin });
    expect((await post(endpoint.codexUrl.replace(/[^/]+$/, "wrong-secret-wrong-secret"))).status).toBe(404);
    expect(codexLogin).not.toHaveBeenCalled();
  });

  it("refuses a call that names another host, as the other routes do", async () => {
    const { endpoint } = await start({ codexLogin: async () => ({ access_token: "a", id_token: "i" }) });
    expect((await post(endpoint.codexUrl, { host: "evil.example" })).status).toBe(403);
  });

  it("answers 503 when no login source is wired", async () => {
    const { endpoint } = await start();
    expect((await post(endpoint.codexUrl)).status).toBe(503);
  });

  it("keeps its port and secret across a restart, so a Codex that started earlier still reaches it", async () => {
    const first = await start();
    const url = first.endpoint.codexUrl;
    await first.endpoint.close();
    const second = await start({ dir: first.dir, codexLogin: async () => ({ access_token: "acc-2", id_token: "id-2" }) });
    expect(second.endpoint.codexUrl).toBe(url);
    expect((await post(url)).json).toMatchObject({ access_token: "acc-2" });
  });

  it("uses another port, and the same secret, when the old port is taken", async () => {
    const first = await start();
    const second = await start({ dir: first.dir });
    expect(second.endpoint.port).not.toBe(first.endpoint.port);
    expect(second.endpoint.codexUrl.split("/").at(-1)).toBe(first.endpoint.codexUrl.split("/").at(-1));
  });

  it("forgets the port and secret after a log out", async () => {
    const first = await start();
    await first.endpoint.close();
    await removeCodexEndpoint(first.dir);
    const second = await start({ dir: first.dir });
    expect(second.endpoint.codexUrl.split("/").at(-1)).not.toBe(first.endpoint.codexUrl.split("/").at(-1));
  });
});

describe("recall route", () => {
  const body = { client: "claude-code", session_id: "s1", cwd: "/p", prompt: "hi" };

  it("answers with what the recall gives for the native hook to print", async () => {
    const recall = vi.fn(async () => ({ injectSteps: [{ ephemeralMessage: "R" }] }));
    const { call } = await start({ recall });
    const { status, json } = await call("/recall", body);
    expect(status).toBe(200);
    expect(json).toEqual({ ok: true, output: { injectSteps: [{ ephemeralMessage: "R" }] } });
    expect(recall).toHaveBeenCalledWith(body);
  });

  it("takes a prompt as long as the proxy allows", async () => {
    const recall = vi.fn(async () => null);
    const { call } = await start({ recall });
    const long = { ...body, prompt: "x".repeat(20_000) };
    expect((await call("/recall", long)).status).toBe(200);
    expect(recall).toHaveBeenCalledWith(long);
  });

  it("serves the hook's own line as plain text, or 204 when there is nothing to print", async () => {
    const hook = await start({ recall: async () => ({ injectSteps: [{ ephemeralMessage: "R" }] }) });
    const line = await hook.raw("/recall/hook", body);
    expect(line).toEqual({ status: 200, text: '{"injectSteps":[{"ephemeralMessage":"R"}]}' });
    const none = await start({ recall: async () => null });
    expect(await none.raw("/recall/hook", body)).toEqual({ status: 204, text: "" });
    expect((await (await start()).raw("/recall/hook", body)).status).toBe(204);
    expect((await hook.raw("/recall/hook", { client: "x" })).status).toBe(400);
  });

  it("answers with no output when no recall is wired", async () => {
    const { call } = await start();
    expect((await call("/recall", body)).json).toEqual({ ok: true, output: null });
  });

  it("refuses a body without the fields, and a call without the token", async () => {
    const recall = vi.fn(async () => null);
    const { call } = await start({ recall });
    expect((await call("/recall", { client: "claude-code" })).status).toBe(400);
    expect((await call("/recall", body, {})).status).toBe(401);
    expect(recall).not.toHaveBeenCalled();
  });
});

describe("endpoint file lifetime", () => {
  it("removes the endpoint file when the endpoint closes", async () => {
    const { dir, endpoint } = await start();
    await stat(join(dir, "sub-endpoint"));
    await endpoint.close();
    await expect(stat(join(dir, "sub-endpoint"))).rejects.toThrow();
  });
});

describe("sub endpoint", () => {
  it("writes the port and token to a private file", async () => {
    const { dir, info } = await start();
    expect(Number(info.port)).toBeGreaterThan(0);
    expect(info.token).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    expect(((await stat(join(dir, "sub-endpoint"))).mode & 0o777)).toBe(0o600);
  });

  it("shows the account per tool and what needs a login", async () => {
    const { call } = await start();
    const { status, json } = await call("/sub/show", {});
    expect(status).toBe(200);
    expect(json).toMatchObject({
      ok: true,
      accounts: { claude: { email: "a@x.com" }, codex: { email: "c@x.com", note: expect.stringContaining("restart") } },
      needsLogin: ["claude:z@x.com"],
      foreign: { codex: { account: "codex:c@x.com", reason: "mismatch" } },
    });
  });

  it("switches by e-mail through a move", async () => {
    const { call, move } = await start();
    const { json } = await call("/sub/switch", { tool: "claude", email: "b@x.com" });
    expect(move).toHaveBeenCalledWith("claude", "b@x.com");
    expect(json).toEqual({ ok: true, tool: "claude", email: "b@x.com" });
  });

  it("reports why a move was refused", async () => {
    const { call } = await start({ move: async () => ({ kind: "rejected", reason: "account_not_found" }) });
    expect((await call("/sub/switch", { tool: "claude", email: "x@x.com" })).json).toEqual({ ok: false, reason: "account_not_found" });
  });

  it("refuses a call without the token", async () => {
    const { call, move } = await start();
    expect((await call("/sub/switch", { tool: "claude", email: "b@x.com" }, {})).status).toBe(401);
    expect((await call("/sub/switch", { tool: "claude", email: "b@x.com" }, { "x-pam-token": "wrong" })).status).toBe(401);
    expect(move).not.toHaveBeenCalled();
  });

  it("refuses an unknown tool and a bad e-mail", async () => {
    const { call, move } = await start();
    expect((await call("/sub/switch", { tool: "vim", email: "b@x.com" })).status).toBe(400);
    expect((await call("/sub/switch", { tool: "claude", email: "nope" })).status).toBe(400);
    expect(move).not.toHaveBeenCalled();
  });

  it("refuses a request whose Host is not the loopback endpoint", async () => {
    const { call, info } = await start();
    const bad = await call("/sub/show", {}, { "x-pam-token": info.token!, host: "evil.example" });
    expect(bad.status).toBe(403);
  });
});

describe("sub commands", () => {
  it("writes the Claude Code command and the Codex skill, keeps a backup of an old command, and removes both", async () => {
    const home = await mkdtemp(join(tmpdir(), "pam-cmd-"));
    await installTools(home);
    await mkdir(join(home, ".claude", "commands"), { recursive: true });
    await writeFile(join(home, ".claude", "commands", "sub.md"), "old proxy command\n");
    await installSubCommands({ home, dir: "/data/dir", now: 1 });
    await installSubCommands({ home, dir: "/data/dir", now: 2 });
    const claude = await readFile(join(home, ".claude", "commands", "sub.md"), "utf8");
    expect(claude).toContain("sub.sh");
    expect(claude).toContain("claude");
    expect(claude).not.toContain("subscription-bridge");
    const codex = await readFile(join(home, ".codex", "skills", "sub", "SKILL.md"), "utf8");
    expect(codex).toContain("codex");
    await removeSubCommands({ home });
    await expect(stat(join(home, ".claude", "commands", "sub.md"))).rejects.toThrow();
    await expect(stat(join(home, ".codex", "skills", "sub", "SKILL.md"))).rejects.toThrow();
  });

  it("writes the agy command (a Gemini-style command file), keeps a user's own sub command, and removes only its own", async () => {
    const home = await mkdtemp(join(tmpdir(), "pam-subagy-"));
    await installTools(home);
    const file = join(home, ".gemini", "commands", "sub.toml");
    await installSubCommands({ home, dir: "/data/dir", now: 1 });
    const text = await readFile(file, "utf8");
    expect(text).toContain('sh "/data/dir/sub.sh" agy {{args}}');
    expect(text).toContain("agent-memory: account switch");
    await removeSubCommands({ home });
    await expect(stat(file)).rejects.toThrow();

    await mkdir(join(home, ".gemini", "commands"), { recursive: true });
    await writeFile(file, 'prompt = "mine"\n');
    await installSubCommands({ home, dir: "/data/dir", now: 3 });
    expect((await readdir(join(home, ".gemini", "commands"))).some((n) => n.includes("backup"))).toBe(true);
    await removeSubCommands({ home });
    await expect(stat(file)).rejects.toThrow();
  });

  it("writes the command only for a tool whose config directory exists, so no directory makes a tool look installed", async () => {
    const home = await mkdtemp(join(tmpdir(), "pam-codexonly-"));
    await mkdir(join(home, ".codex"), { recursive: true });
    await installSubCommands({ home, dir: "/data/dir", now: 1 });
    expect((await stat(join(home, ".codex", "skills", "sub", "SKILL.md"))).isFile()).toBe(true);
    await expect(stat(join(home, ".claude"))).rejects.toThrow();
    await expect(stat(join(home, ".gemini"))).rejects.toThrow();
  });

  it("replaces a command file whole (a new file moved into place), so a reader never sees it empty or half written", async () => {
    const home = await mkdtemp(join(tmpdir(), "pam-cmd-"));
    await installTools(home);
    await installSubCommands({ home, dir: "/data/one", now: 1 });
    const before = (await stat(join(home, ".claude", "commands", "sub.md"))).ino;
    await installSubCommands({ home, dir: "/data/two", now: 2 });
    const after = (await stat(join(home, ".claude", "commands", "sub.md"))).ino;
    expect(after).not.toBe(before);
    expect(await readFile(join(home, ".claude", "commands", "sub.md"), "utf8")).toContain("/data/two/sub.sh");
  });

  it("writes the endpoint file and the helper script whole too", async () => {
    const first = await start();
    const second = await createSubEndpoint({ dir: first.dir, applied: async () => ({}), needsLogin: async () => [], foreign: async () => ({}), move: async () => ({ kind: "timeout" }) });
    closers.push(second.close);
    const inoOf = async (name: string) => (await stat(join(first.dir, name))).ino;
    const sub = await inoOf("sub.sh");
    const ep = await inoOf("sub-endpoint");
    const third = await createSubEndpoint({ dir: first.dir, applied: async () => ({}), needsLogin: async () => [], foreign: async () => ({}), move: async () => ({ kind: "timeout" }) });
    closers.push(third.close);
    expect(await inoOf("sub.sh")).not.toBe(sub);
    expect(await inoOf("sub-endpoint")).not.toBe(ep);
  });

  it("never holds a token in the files it writes", async () => {
    const home = await mkdtemp(join(tmpdir(), "pam-cmd-"));
    await installTools(home);
    await installSubCommands({ home, dir: "/data/dir", now: 1 });
    expect(await readFile(join(home, ".claude", "commands", "sub.md"), "utf8")).not.toMatch(/token=|x-pam-token: [A-Za-z0-9_-]{10,}/);
  });
});
