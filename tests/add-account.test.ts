import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AddResult } from "../server/account-sync";
import { createAddAccount, type AddAccountView } from "../server/add-account";
import { readIdentity } from "../server/login-identity";
import { AGY_KEYCHAIN_ACCOUNT, AGY_KEYCHAIN_PREFIX, AGY_KEYCHAIN_SERVICE, createLoginStores, type Keychain, type LoginBlob, type Tool } from "../server/login-store";

const FAR = Date.now() + 30 * 24 * 3600_000;
const jwt = (payload: object) => `h.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.s`;
const agyRaw = (token: string, email = "g@x.com") =>
  AGY_KEYCHAIN_PREFIX + Buffer.from(JSON.stringify({ auth_method: "consumer", id_token_email: email, token: { access_token: token, refresh_token: `r-${token}`, expiry: new Date(FAR).toISOString() } })).toString("base64");

/** A keychain kept in a file, so the fake `agy` (a child process) and the plugin see the same item. */
class FileKeychain implements Keychain {
  constructor(readonly file: string) {}
  private async all(): Promise<Record<string, string>> {
    return JSON.parse(await readFile(this.file, "utf8").catch(() => "{}"));
  }
  async read(service: string, account?: string) {
    return (await this.all())[`${service}/${account ?? "*"}`] ?? (await this.all())[`${service}/*`] ?? null;
  }
  async accountOf(service: string) {
    return Object.keys(await this.all()).find((k) => k.startsWith(`${service}/`))?.split("/")[1] ?? null;
  }
  async write(service: string, account: string, value: string) {
    await writeFile(this.file, JSON.stringify({ ...(await this.all()), [`${service}/${account}`]: value }));
  }
  async remove(service: string, account: string) {
    const all = await this.all();
    delete all[`${service}/${account}`];
    await writeFile(this.file, JSON.stringify(all));
  }
  async names() {
    return Object.keys(await this.all());
  }
}

const dirs: string[] = [];
const instances: { cancel(): Promise<unknown> }[] = [];
afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.cancel().catch(() => undefined);
});

async function script(bin: string, name: string, body: string) {
  // agy's login screen ends a line with a carriage return, which `read` in bash can be told to wait for.
  await writeFile(join(bin, name), `#!/bin/${name === "agy" ? "bash" : "sh"}\n${body}`);
  await chmod(join(bin, name), 0o755);
}

const claudeScript = (out: string) => `
env > "${out}/claude.env"
echo "Opening browser to sign in..."
echo "If the browser did not open, visit: https://claude.ai/oauth/authorize?code=true&client_id=abc&state=s1"
printf "Paste code here if prompted > "
read code
[ "$code" = "good-code" ] || { echo "bad code" >&2; exit 1; }
mkdir -p "$CLAUDE_CONFIG_DIR"
cat > "$CLAUDE_CONFIG_DIR/.credentials.json" <<EOF
{"claudeAiOauth":{"accessToken":"at-new","refreshToken":"rt-new","expiresAt":${FAR},"scopes":["user:inference"],"subscriptionType":"max"}}
EOF
cat > "$CLAUDE_CONFIG_DIR/.claude.json" <<EOF
{"oauthAccount":{"emailAddress":"New@X.com","accountUuid":"u-1"}}
EOF
`;

const codexScript = (auth: object) => `
echo "Open https://auth.openai.com/codex/device and enter the code ABCD-12345"
sleep 0.3
mkdir -p "$CODEX_HOME"
cat > "$CODEX_HOME/auth.json" <<'EOF'
${JSON.stringify(auth)}
EOF
`;

async function harness(over: { platform?: NodeJS.Platform; synced?: boolean; upload?: (tool: Tool, email: string, blob: LoginBlob) => Promise<AddResult>; find?: (tool: Tool) => string | null } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pam-add-")));
  dirs.push(root);
  const home = join(root, "home");
  const data = join(root, "data");
  const bin = join(root, "bin");
  const out = join(root, "out");
  for (const d of [home, data, bin, out]) await mkdir(d, { recursive: true });
  const keychain = new FileKeychain(join(root, "keychain.json"));
  await writeFile(keychain.file, "{}");
  const uploads: { tool: Tool; email: string; blob: LoginBlob }[] = [];
  const holds: string[] = [];
  const spawned = vi.fn();
  const view = (add: ReturnType<typeof createAddAccount>) => add.view();
  const add = createAddAccount({
    dir: data,
    home,
    env: { PATH: `${bin}:/usr/bin:/bin`, ANTHROPIC_API_KEY: "sk-ant-api-secret", OPENAI_API_KEY: "sk-openai-secret", AGY_LLM_GATEWAY_URL: "http://gw", HTTPS_PROXY: "http://p" },
    platform: over.platform ?? "linux",
    keychain,
    user: "tester",
    shell: "/bin/sh",
    findBinary: async (tool) => (over.find ? over.find(tool) : join(bin, tool)),
    isSynced: () => over.synced ?? true,
    upload: async (input) => {
      uploads.push(input);
      return over.upload ? over.upload(input.tool, input.email, input.blob) : { ok: true, account: `${input.tool}:${input.email}`, version: 1 };
    },
    identify: (tool, blob, env) => readIdentity(tool, blob, { home, env }),
    hold: { begin: (tool) => void holds.push(`begin:${tool}`), end: (tool) => void holds.push(`end:${tool}`) },
    // The fake `agy` is a plain script: no terminal wrapper is needed.
    wrapTerminal: (argv) => argv,
    log: () => undefined,
    now: Date.now,
    pollMs: 30,
    timeoutMs: 8_000,
    spawnObserver: spawned,
  });
  instances.push(add);
  const until = async (pred: (v: AddAccountView) => boolean, ms = 6_000) => {
    const end = Date.now() + ms;
    for (;;) {
      const v = view(add);
      if (pred(v)) return v;
      if (Date.now() > end) throw new Error(`timeout; last view ${JSON.stringify(v)}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  return { add, root, home, data, bin, out, keychain, uploads, holds, spawned, until };
}

const leftovers = async (h: Awaited<ReturnType<typeof harness>>) => (await readdir(join(h.data, "add-account")).catch(() => [])).filter((n) => !n.startsWith("."));

describe("add account", () => {
  it("runs Claude's own login in a temporary config dir, uploads it for the owner and leaves nothing behind", async () => {
    const h = await harness();
    await script(h.bin, "claude", claudeScript(h.out));

    const started = await h.add.start("claude");
    expect(started.state).toBe("waiting");
    const waiting = await h.until((v) => v.state === "waiting" && !!v.url);
    expect(waiting).toMatchObject({ state: "waiting", tool: "claude", url: "https://claude.ai/oauth/authorize?code=true&client_id=abc&state=s1", needsCode: true });

    await h.add.submitCode("good-code");
    const done = await h.until((v) => v.state === "done");
    expect(done).toEqual({ state: "done", tool: "claude", email: "new@x.com" });
    expect(h.uploads).toHaveLength(1);
    expect(h.uploads[0]).toMatchObject({ tool: "claude", email: "new@x.com" });
    expect(h.uploads[0]!.blob).toEqual({ claudeAiOauth: { accessToken: "at-new", refreshToken: "rt-new", expiresAt: FAR, scopes: ["user:inference"], subscriptionType: "max" } });

    // The child had a clean environment: no key, no gateway, no proxy; its config dir was the temporary one.
    const env = await readFile(join(h.out, "claude.env"), "utf8");
    expect(env).not.toMatch(/ANTHROPIC_API_KEY|OPENAI_API_KEY|AGY_LLM_GATEWAY_URL|HTTPS_PROXY/);
    const configDir = /^CLAUDE_CONFIG_DIR=(.*)$/m.exec(env)![1]!;
    expect(configDir.startsWith(join(h.data, "add-account"))).toBe(true);
    expect(env).toContain(`HOME=${h.home}`);
    // Nothing is left: no directory, no pending record, no keychain item.
    await expect(stat(configDir)).rejects.toThrow();
    expect(await leftovers(h)).toEqual([]);
    expect(await h.keychain.names()).toEqual([]);
  });

  it("runs the Codex device login and reads the e-mail from the id token", async () => {
    const h = await harness();
    const auth = {
      OPENAI_API_KEY: null,
      tokens: { access_token: jwt({ exp: Math.floor(FAR / 1000) }), refresh_token: "rt", id_token: jwt({ email: "Cx@X.com" }), account_id: "acc-9" },
      last_refresh: "2026-12-09T00:00:00Z",
    };
    await script(h.bin, "codex", codexScript(auth));

    await h.add.start("codex");
    const waiting = await h.until((v) => v.state === "waiting" && !!v.url);
    expect(waiting).toMatchObject({ url: "https://auth.openai.com/codex/device", userCode: "ABCD-12345", needsCode: false });
    const done = await h.until((v) => v.state === "done");
    expect(done).toEqual({ state: "done", tool: "codex", email: "cx@x.com" });
    expect(h.uploads[0]!.blob).toMatchObject({ tokens: { account_id: "acc-9", refresh_token: "rt" } });
    expect(await leftovers(h)).toEqual([]);
  });

  it("does not upload a Codex login that is an API key", async () => {
    const h = await harness();
    await script(h.bin, "codex", codexScript({ OPENAI_API_KEY: "sk-live-secret", tokens: {} }));
    await h.add.start("codex");
    const failed = await h.until((v) => v.state === "failed");
    expect(failed).toMatchObject({ state: "failed", reason: "codex_api_key_rejected" });
    expect(h.uploads).toEqual([]);
    expect(JSON.stringify(failed)).not.toContain("sk-live-secret");
    expect(await leftovers(h)).toEqual([]);
  });

  it("does not start while the channel to Core has not answered, so the person never logs in for nothing", async () => {
    const h = await harness({ synced: false });
    await script(h.bin, "claude", claudeScript(h.out));
    expect(await h.add.start("claude")).toEqual({ state: "failed", tool: "claude", reason: "not_synced" });
    expect(h.spawned).not.toHaveBeenCalled();
    expect(await leftovers(h)).toEqual([]);
  });

  it("says so when the tool is not installed", async () => {
    const h = await harness({ find: () => null });
    expect(await h.add.start("codex")).toEqual({ state: "failed", tool: "codex", reason: "tool_not_found" });
  });

  it("reports why Core refused the login and still cleans up", async () => {
    const h = await harness({ upload: async () => ({ ok: false, reason: "stale_login" }) });
    await script(h.bin, "claude", claudeScript(h.out));
    await h.add.start("claude");
    await h.until((v) => v.state === "waiting");
    await h.add.submitCode("good-code");
    expect(await h.until((v) => v.state === "failed")).toEqual({ state: "failed", tool: "claude", reason: "stale_login" });
    expect(await leftovers(h)).toEqual([]);
  });

  it("cancel ends the login process and removes the temporary directory", async () => {
    const h = await harness();
    await script(h.bin, "claude", `echo $$ > "${join(h.out, "pid")}"\n${claudeScript(h.out)}\nsleep 60`);
    await h.add.start("claude");
    await h.until((v) => v.state === "waiting" && !!v.url);
    const pid = Number((await readFile(join(h.out, "pid"), "utf8")).trim());
    expect(await h.add.cancel()).toEqual({ state: "idle" });
    expect(() => process.kill(pid, 0)).toThrow();
    expect(await leftovers(h)).toEqual([]);
  });

  it("fails clearly when the login process ends without a login", async () => {
    const h = await harness();
    await script(h.bin, "codex", `echo "Open https://auth.openai.com/codex/device"\nexit 1`);
    await h.add.start("codex");
    expect(await h.until((v) => v.state === "failed")).toMatchObject({ reason: "login_not_completed" });
    expect(await leftovers(h)).toEqual([]);
  });

  it("refuses a code when no login is running, and a second login while one runs", async () => {
    const h = await harness();
    expect(await h.add.submitCode("x")).toEqual({ state: "idle" });
    await script(h.bin, "claude", `sleep 30`);
    await h.add.start("claude");
    expect(await h.add.start("codex")).toMatchObject({ state: "failed", reason: "already_running" });
    // The running login is the same one, not replaced.
    expect(h.add.view()).toMatchObject({ state: "waiting", tool: "claude" });
  });

  it("starts one login when two starts arrive together", async () => {
    const h = await harness();
    await script(h.bin, "claude", "sleep 30");
    await script(h.bin, "codex", "sleep 30");
    const [a, b] = await Promise.all([h.add.start("claude"), h.add.start("codex")]);
    expect([a.state, b.state].sort()).toEqual(["failed", "waiting"]);
    expect(h.spawned).toHaveBeenCalledTimes(1);
  });

  describe("agy on macOS", () => {
    const original = agyRaw("live-token", "owner@x.com");
    const agyScript = (keychainFile: string) => `
echo "Select login method: 1) Google"
echo "Open https://accounts.google.com/o/oauth2/auth?client_id=zz&state=q to sign in"
printf "Enter the authorization code: "
read -r -d $'\r' code
[ "$code" = "good-code" ] || exit 1
${process.execPath} -e '
const fs=require("fs");const f=process.argv[1];const k=JSON.parse(fs.readFileSync(f,"utf8"));
k["gemini/antigravity"]=process.argv[2];fs.writeFileSync(f,JSON.stringify(k));' "${keychainFile}" "${agyRaw("new-token", "g@x.com")}"
`;

    it("saves the live login, runs the login, uploads the new one and puts the live login back exactly", async () => {
      const h = await harness({ platform: "darwin" });
      await h.keychain.write(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT, original);
      await script(h.bin, "agy", agyScript(h.keychain.file));

      await h.add.start("agy");
      expect(await h.until((v) => v.state === "waiting" && !!v.url)).toMatchObject({ url: "https://accounts.google.com/o/oauth2/auth?client_id=zz&state=q", needsCode: true });
      // While the login runs, the plugin's own agy writers are held.
      expect(h.holds).toEqual(["begin:agy"]);
      await h.add.submitCode("good-code");
      expect(await h.until((v) => v.state === "done")).toEqual({ state: "done", tool: "agy", email: "g@x.com" });

      expect(h.uploads[0]!.blob).toMatchObject({ auth_method: "consumer", token: { access_token: "new-token" } });
      expect(await h.keychain.read(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT)).toBe(original);
      expect(h.holds).toEqual(["begin:agy", "end:agy"]);
      expect(await leftovers(h)).toEqual([]);
    });

    it("puts the live login back after a cancel and when the login fails", async () => {
      const h = await harness({ platform: "darwin" });
      await h.keychain.write(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT, original);
      await script(h.bin, "agy", `printf "x" > /dev/null\necho "Open https://accounts.google.com/o/oauth2/auth?x=1"\n${process.execPath} -e 'const fs=require("fs");const k=JSON.parse(fs.readFileSync("${h.keychain.file}","utf8"));k["gemini/antigravity"]="half-written";fs.writeFileSync("${h.keychain.file}",JSON.stringify(k))'\nsleep 30`);
      await h.add.start("agy");
      await h.until((v) => v.state === "waiting" && !!v.url);
      await h.add.cancel();
      expect(await h.keychain.read(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT)).toBe(original);
      expect(await leftovers(h)).toEqual([]);
      expect(h.holds).toEqual(["begin:agy", "end:agy"]);
    });

    it("removes the item again when there was no agy login before", async () => {
      const h = await harness({ platform: "darwin" });
      await script(h.bin, "agy", agyScript(h.keychain.file));
      await h.add.start("agy");
      await h.until((v) => v.state === "waiting");
      await h.add.submitCode("good-code");
      await h.until((v) => v.state === "done");
      expect(await h.keychain.names()).toEqual([]);
    });

    it("restores the saved login at start when the plugin stopped in the middle of a login", async () => {
      const h = await harness({ platform: "darwin" });
      // What a login leaves when the plugin dies: the pending record, the temp dir, and the agy item overwritten.
      const dir = join(h.data, "add-account", "agy-crashed");
      await mkdir(dir, { recursive: true });
      await writeFile(join(h.data, "add-account", ".pending.json"), JSON.stringify({ tool: "agy", dir, agy: { existed: true, raw: original } }), { mode: 0o600 });
      await h.keychain.write(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT, agyRaw("temp-login"));

      await h.add.recover();

      expect(await h.keychain.read(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT)).toBe(original);
      await expect(stat(dir)).rejects.toThrow();
      expect(await leftovers(h)).toEqual([]);
    });

    it("keeps the saved login on disk when it cannot be put back, so the next start tries again", async () => {
      const h = await harness({ platform: "darwin" });
      await h.keychain.write(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT, original);
      await script(h.bin, "agy", `echo "Open https://accounts.google.com/o/oauth2/auth?x=1"\nsleep 30`);
      await h.add.start("agy");
      await h.until((v) => v.state === "waiting" && !!v.url);
      const write = vi.spyOn(h.keychain, "write").mockRejectedValue(new Error("User interaction is not allowed"));
      await h.add.cancel();
      write.mockRestore();
      expect(await readFile(join(h.data, "add-account", ".pending.json"), "utf8")).toContain('"existed":true');
      await h.add.recover();
      expect(await h.keychain.read(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT)).toBe(original);
      expect(await leftovers(h)).toEqual([]);
    });

    it("refuses a new login while the saved agy login of the last one is still not put back", async () => {
      const h = await harness({ platform: "darwin" });
      await h.keychain.write(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT, original);
      await script(h.bin, "agy", `echo "Open https://accounts.google.com/o/oauth2/auth?x=1"\nsleep 30`);
      await h.add.start("agy");
      await h.until((v) => v.state === "waiting" && !!v.url);
      const write = vi.spyOn(h.keychain, "write").mockRejectedValue(new Error("User interaction is not allowed"));
      await h.add.cancel();
      const saved = await readFile(join(h.data, "add-account", ".pending.json"), "utf8");
      // The keychain still cannot be written: a second login must not replace the saved original.
      expect(await h.add.start("agy")).toEqual({ state: "failed", tool: "agy", reason: "cleanup_pending" });
      write.mockRestore();
      expect(await readFile(join(h.data, "add-account", ".pending.json"), "utf8")).toBe(saved);
      expect(h.spawned).toHaveBeenCalledTimes(1);
      // Once the item can be written, the saved login is put back and a login can start.
      await script(h.bin, "agy", `echo "Open https://accounts.google.com/o/oauth2/auth?x=2"\nsleep 30`);
      expect(await h.add.start("agy")).toMatchObject({ state: "waiting", tool: "agy" });
      expect(h.spawned).toHaveBeenCalledTimes(2);
    });
  });

  it("does not support agy off macOS", async () => {
    const h = await harness({ platform: "linux" });
    expect(await h.add.start("agy")).toEqual({ state: "failed", tool: "agy", reason: "agy_store_unsupported" });
  });

  it("reads the login of the temporary dir with the same stores the plugin uses", async () => {
    // Guards the assumption that the temporary env reaches the Claude and Codex stores.
    const h = await harness();
    const stores = createLoginStores({ home: h.home, platform: "linux", keychain: h.keychain, backupDir: join(h.root, "b"), user: "t", env: { CLAUDE_CONFIG_DIR: join(h.root, "cfg") } });
    await mkdir(join(h.root, "cfg"), { recursive: true });
    await writeFile(join(h.root, "cfg", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "a" } }));
    expect(await stores.claude.read()).toEqual({ claudeAiOauth: { accessToken: "a" } });
  });
});
