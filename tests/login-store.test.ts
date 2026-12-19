import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { securityKeychain } from "../server/keychain-cli";
import { AGY_KEYCHAIN_PREFIX, createLoginStores, type Keychain } from "../server/login-store";

class FakeKeychain implements Keychain {
  items = new Map<string, string>();
  failWrite = false;
  /** Makes the next write store something else, as a failed write that did not throw would. */
  corruptNext = false;
  /** Runs before each read: a test changes the item here, as Claude Code does between two reads. */
  beforeRead?: (count: number) => void;
  reads = 0;
  readError: Error | null = null;
  async accountsOf(service: string) {
    return [...this.items.keys()].filter((key) => key.startsWith(`${service}/`)).map((key) => key.slice(service.length + 1));
  }
  async read(service: string, account?: string) {
    if (this.readError) throw this.readError;
    this.beforeRead?.(++this.reads);
    return this.items.get(`${service}/${account ?? ""}`) ?? this.items.get(service) ?? null;
  }
  written: { service: string; account: string }[] = [];
  async write(service: string, account: string, value: string) {
    if (this.failWrite) throw new Error("User interaction is not allowed");
    this.written.push({ service, account });
    const stored = this.corruptNext ? value.slice(0, value.length - 5) : value;
    this.corruptNext = false;
    this.items.set(`${service}/${account}`, stored);
    this.items.set(service, stored);
  }
  async remove(service: string, account: string) {
    this.items.delete(`${service}/${account}`);
    this.items.delete(service);
  }
}

const claudeBlob = (token = "a1") => ({
  claudeAiOauth: { accessToken: token, refreshToken: "r1", expiresAt: 1_800_000_000_000, scopes: ["user:inference"] },
});
const codexBlob = (token = "a1") => ({
  OPENAI_API_KEY: null,
  tokens: { access_token: token, refresh_token: "r1", id_token: "i1", account_id: "acc" },
});
const agyBlob = (token = "a1") => ({
  token: { access_token: token, token_type: "Bearer", refresh_token: "r1", expiry: "2027-01-01T00:00:00Z" },
  auth_method: "consumer",
  id_token_email: "x@y.z",
});
// A pool login as the device sync writes it: the refresh token is there and empty.
const pooled = (token = "a1") => ({ ...agyBlob(token), token: { ...agyBlob(token).token, refresh_token: "" } });

async function setup(platform: NodeJS.Platform) {
  const home = await mkdtemp(join(tmpdir(), "pam-stores-"));
  const keychain = new FakeKeychain();
  const stores = createLoginStores({ home, platform, keychain, user: "dale", env: {} });
  return { home, keychain, stores };
}

const mode = async (file: string) => (await stat(file)).mode & 0o777;

describe("claude store", () => {
  it("reads null when no login exists", async () => {
    const { stores } = await setup("linux");
    expect(await stores.claude.read()).toBeNull();
  });

  it("writes the credentials file with mode 600 and keeps the other top-level keys", async () => {
    const { home, stores } = await setup("linux");
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(join(home, ".claude", ".credentials.json"), JSON.stringify({ mcpOAuth: { s: 1 }, claudeAiOauth: { accessToken: "old" } }));
    await stores.claude.write(claudeBlob("new"));
    const file = join(home, ".claude", ".credentials.json");
    const saved = JSON.parse(await readFile(file, "utf8"));
    expect(saved.mcpOAuth).toEqual({ s: 1 });
    expect(saved.claudeAiOauth.accessToken).toBe("new");
    expect(await mode(file)).toBe(0o600);
    expect(await stores.claude.read()).toMatchObject(claudeBlob("new"));
  });

  it("writes the keychain item and the credentials file on macOS", async () => {
    const { home, keychain, stores } = await setup("darwin");
    await stores.claude.write(claudeBlob("kc"));
    expect(JSON.parse(keychain.items.get("Claude Code-credentials")!).claudeAiOauth.accessToken).toBe("kc");
    const file = join(home, ".claude", ".credentials.json");
    expect(JSON.parse(await readFile(file, "utf8")).claudeAiOauth.accessToken).toBe("kc");
    expect(await mode(file)).toBe(0o600);
    expect((await stores.claude.read())?.claudeAiOauth).toMatchObject({ accessToken: "kc" });
  });

  it("keeps the other keys of the credentials file on macOS, and replaces an older login in it", async () => {
    const { home, stores } = await setup("darwin");
    const file = join(home, ".claude", ".credentials.json");
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(file, JSON.stringify({ mcpOAuth: { s: 1 }, claudeAiOauth: { accessToken: "old" } }));
    await stores.claude.write(claudeBlob("kc"));
    const saved = JSON.parse(await readFile(file, "utf8"));
    expect(saved.mcpOAuth).toEqual({ s: 1 });
    expect(saved.claudeAiOauth.accessToken).toBe("kc");
  });

  it("writes the file in the directory that CLAUDE_CONFIG_DIR names on macOS", async () => {
    const home = await mkdtemp(join(tmpdir(), "pam-stores-"));
    const dir = join(home, "seat");
    const stores = createLoginStores({ home, platform: "darwin", keychain: new FakeKeychain(), user: "u", env: { CLAUDE_CONFIG_DIR: dir } });
    await stores.claude.write(claudeBlob("seat"));
    expect(JSON.parse(await readFile(join(dir, ".credentials.json"), "utf8")).claudeAiOauth.accessToken).toBe("seat");
    await expect(stat(join(home, ".claude"))).rejects.toThrow();
  });

  it("keeps the keychain write and fails the apply when the credentials file cannot be written", async () => {
    const { home, keychain, stores } = await setup("darwin");
    // A directory where the file belongs makes the file write fail.
    await mkdir(join(home, ".claude", ".credentials.json"), { recursive: true });
    await expect(stores.claude.write(claudeBlob("kc"))).rejects.toThrow("claude_file_write_failed");
    expect(JSON.parse(keychain.items.get("Claude Code-credentials")!).claudeAiOauth.accessToken).toBe("kc");
  });

  it("does not write the file when the keychain write did not verify", async () => {
    const { home, keychain, stores } = await setup("darwin");
    keychain.items.set("Claude Code-credentials", JSON.stringify({ claudeAiOauth: { accessToken: "old" } }));
    keychain.corruptNext = true;
    await expect(stores.claude.write(claudeBlob("kc"))).rejects.toThrow("keychain_verify_failed");
    await expect(stat(join(home, ".claude", ".credentials.json"))).rejects.toThrow();
  });

  it("reads the login of the credentials file for the store check, and null when the file has none", async () => {
    const { home, stores } = await setup("darwin");
    expect(await stores.claude.mirror!.read()).toBeNull();
    const file = join(home, ".claude", ".credentials.json");
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(file, JSON.stringify({ mcpOAuth: { s: 1 } }));
    expect(await stores.claude.mirror!.read()).toBeNull();
    await stores.claude.mirror!.write(claudeBlob("m"));
    expect((await stores.claude.mirror!.read())?.claudeAiOauth).toMatchObject({ accessToken: "m" });
    expect(JSON.parse(await readFile(file, "utf8")).mcpOAuth).toEqual({ s: 1 });
  });

  it("has no login file mirror off macOS", async () => {
    const { stores } = await setup("linux");
    expect(stores.claude.mirror).toBeUndefined();
    expect(stores.agy.mirror).toBeUndefined();
  });

  it("falls back to the file when the keychain cannot be written (SSH session)", async () => {
    const { home, keychain, stores } = await setup("darwin");
    keychain.failWrite = true;
    await stores.claude.write(claudeBlob("file"));
    const saved = JSON.parse(await readFile(join(home, ".claude", ".credentials.json"), "utf8"));
    expect(saved.claudeAiOauth.accessToken).toBe("file");
  });

  it("does not return success when the keychain has a login it cannot replace: Claude Code would keep reading the old item", async () => {
    const { home, keychain, stores } = await setup("darwin");
    keychain.items.set("Claude Code-credentials", JSON.stringify({ claudeAiOauth: { accessToken: "old-in-keychain" } }));
    keychain.failWrite = true;
    await expect(stores.claude.write(claudeBlob("new"))).rejects.toThrow("User interaction is not allowed");
    await expect(stat(join(home, ".claude", ".credentials.json"))).rejects.toThrow();
    expect((await stores.claude.read())?.claudeAiOauth).toMatchObject({ accessToken: "old-in-keychain" });
  });

  it("does not fall back to the file when the keychain value is too large: Claude Code would still read the old item", async () => {
    const { home, keychain, stores } = await setup("darwin");
    keychain.write = async () => {
      throw new Error("keychain_value_too_large");
    };
    await expect(stores.claude.write(claudeBlob("big"))).rejects.toThrow("keychain_value_too_large");
    await expect(stat(join(home, ".claude", ".credentials.json"))).rejects.toThrow();
  });

  it("keeps every other key of a large item (more than 6 KB of MCP logins)", async () => {
    const { keychain, stores } = await setup("darwin");
    const mcp = { server1: { token: "t".repeat(3000) }, server2: { token: "u".repeat(3000), nested: { a: [1, 2, { b: "é漢" }] } } };
    keychain.items.set("Claude Code-credentials", JSON.stringify({ claudeAiOauth: { accessToken: "old" }, mcpOAuth: mcp }));
    await stores.claude.write(claudeBlob("kc"));
    const saved = JSON.parse(keychain.items.get("Claude Code-credentials")!);
    expect(saved.mcpOAuth).toEqual(mcp);
    expect(saved.claudeAiOauth.accessToken).toBe("kc");
    expect(keychain.written).toEqual([{ service: "Claude Code-credentials", account: "dale" }]);
  });

  it("reads the item back after the write, and puts the previous value back when it does not match", async () => {
    const { keychain, stores } = await setup("darwin");
    const before = JSON.stringify({ mcpOAuth: { s: 1 }, claudeAiOauth: { accessToken: "old" } });
    keychain.items.set("Claude Code-credentials", before);
    keychain.corruptNext = true;
    await expect(stores.claude.write(claudeBlob("kc"))).rejects.toThrow("keychain_verify_failed");
    expect(keychain.items.get("Claude Code-credentials")).toBe(before);
  });

  describe("the merge uses the latest value of the item", () => {
    const KEY = "Claude Code-credentials";
    const item = (extra: Record<string, unknown> = {}) => JSON.stringify({ claudeAiOauth: { accessToken: "old" }, mcpOAuth: { s: 1 }, ...extra });

    it("keeps a key that Claude Code added between the first read and the write", async () => {
      const { keychain, stores } = await setup("darwin");
      keychain.items.set(KEY, item());
      keychain.beforeRead = (count) => {
        // Claude Code adds an MCP login right after the plugin's first look at the item.
        if (count === 2) keychain.items.set(KEY, item({ mcpOAuth: { s: 1, added: "new-login" } }));
      };
      await stores.claude.write(claudeBlob("kc"));
      const saved = JSON.parse(keychain.items.get(KEY)!);
      expect(saved.mcpOAuth).toEqual({ s: 1, added: "new-login" });
      expect(saved.claudeAiOauth.accessToken).toBe("kc");
    });

    it("gives up after a bounded number of changes and writes nothing", async () => {
      const { keychain, stores } = await setup("darwin");
      keychain.items.set(KEY, item());
      keychain.beforeRead = (count) => keychain.items.set(KEY, item({ n: count }));
      await expect(stores.claude.write(claudeBlob("kc"))).rejects.toThrow("keychain_changed");
      expect(keychain.written).toEqual([]);
      expect(keychain.reads).toBeLessThanOrEqual(8);
    });

    it("treats a read that fails as an error, not as a missing item, and does not fall back to the file", async () => {
      const { home, keychain, stores } = await setup("darwin");
      keychain.readError = new Error("keychain_read_failed");
      await expect(stores.claude.write(claudeBlob("kc"))).rejects.toThrow("keychain_read_failed");
      expect(keychain.written).toEqual([]);
      await expect(stat(join(home, ".claude", ".credentials.json"))).rejects.toThrow();
    });

    it("does not overwrite an item that is not JSON", async () => {
      const { keychain, stores } = await setup("darwin");
      keychain.items.set(KEY, "not json at all");
      await expect(stores.claude.write(claudeBlob("kc"))).rejects.toThrow("keychain_value_unreadable");
      expect(keychain.written).toEqual([]);
    });

    it("accepts a read-back where only other keys changed and the new login is in", async () => {
      const { keychain, stores } = await setup("darwin");
      keychain.items.set(KEY, item());
      const write = keychain.write.bind(keychain);
      keychain.write = async (service, account, value) => {
        await write(service, account, value);
        // Claude Code adds a key right after the write.
        keychain.items.set(KEY, JSON.stringify({ ...JSON.parse(value), mcpOAuth: { s: 1, late: true } }));
      };
      await expect(stores.claude.write(claudeBlob("kc"))).resolves.toBeUndefined();
      expect(JSON.parse(keychain.items.get(KEY)!).mcpOAuth.late).toBe(true);
    });
  });

  it("merges into the keychain value instead of replacing it", async () => {
    const { keychain, stores } = await setup("darwin");
    keychain.items.set("Claude Code-credentials", JSON.stringify({ mcpOAuth: { s: 1 }, claudeAiOauth: { accessToken: "old" } }));
    await stores.claude.write(claudeBlob("kc"));
    const saved = JSON.parse(keychain.items.get("Claude Code-credentials")!);
    expect(saved.mcpOAuth).toEqual({ s: 1 });
    expect(saved.claudeAiOauth.accessToken).toBe("kc");
  });
});

describe("removing only a matching login", () => {
  const poolToken = "pool-tok";
  const isPool = (blob: Record<string, unknown>) => JSON.stringify(blob).includes(poolToken);

  it("Claude: takes the pool login out of its keychain item and leaves a personal login in another item and in the file", async () => {
    const { home, keychain, stores } = await setup("darwin");
    const file = join(home, ".claude", ".credentials.json");
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(file, JSON.stringify(claudeBlob("personal-file")));
    keychain.items.set("Claude Code-credentials/dale", JSON.stringify(claudeBlob(poolToken)));
    keychain.items.set("Claude Code-credentials/other", JSON.stringify({ mcpOAuth: { s: 1 }, ...claudeBlob("personal-item") }));
    await stores.claude.remove(isPool);
    expect(keychain.items.has("Claude Code-credentials/dale")).toBe(false);
    expect(JSON.parse(keychain.items.get("Claude Code-credentials/other")!)).toEqual({ mcpOAuth: { s: 1 }, ...claudeBlob("personal-item") });
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(claudeBlob("personal-file"));
  });

  it("Claude: takes the pool login out of the file and leaves a personal login in the keychain", async () => {
    const { home, keychain, stores } = await setup("darwin");
    const file = join(home, ".claude", ".credentials.json");
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(file, JSON.stringify({ keep: 1, ...claudeBlob(poolToken) }));
    keychain.items.set("Claude Code-credentials/dale", JSON.stringify(claudeBlob("personal-item")));
    await stores.claude.remove(isPool);
    expect(JSON.parse(keychain.items.get("Claude Code-credentials/dale")!)).toEqual(claudeBlob("personal-item"));
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ keep: 1 });
  });

  it("Claude: removes the pool login from every place that holds it", async () => {
    const { home, keychain, stores } = await setup("darwin");
    const file = join(home, ".claude", ".credentials.json");
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(file, JSON.stringify(claudeBlob(poolToken)));
    keychain.items.set("Claude Code-credentials/dale", JSON.stringify(claudeBlob(poolToken)));
    keychain.items.set("Claude Code-credentials/other", JSON.stringify(claudeBlob(poolToken)));
    await stores.claude.remove(isPool);
    expect([...keychain.items.keys()]).toEqual([]);
    await expect(stat(file)).rejects.toThrow();
  });

  it("agy: takes the pool login out of the file and leaves a personal login in the keychain", async () => {
    const { home, keychain, stores } = await setup("darwin");
    const file = join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    await mkdir(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    await writeFile(file, JSON.stringify({ ...agyBlob(poolToken), other: 7 }));
    keychain.items.set(`gemini/antigravity`, AGY_KEYCHAIN_PREFIX + Buffer.from(JSON.stringify(agyBlob("personal-key"))).toString("base64"));
    await stores.agy.remove(isPool);
    expect(keychain.items.size).toBe(1);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ other: 7 });
  });

  it("agy: takes the pool login out of the keychain and leaves a personal login in the file", async () => {
    const { home, keychain, stores } = await setup("darwin");
    const file = join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    await mkdir(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    await writeFile(file, JSON.stringify(agyBlob("personal-file")));
    keychain.items.set(`gemini/antigravity`, AGY_KEYCHAIN_PREFIX + Buffer.from(JSON.stringify(agyBlob(poolToken))).toString("base64"));
    await stores.agy.remove(isPool);
    expect(keychain.items.size).toBe(0);
    expect(JSON.parse(await readFile(file, "utf8")).token.access_token).toBe("personal-file");
  });

  it("agy on Linux: a personal login in the file stays even when the marker names an applied login", async () => {
    const { home, stores } = await setup("linux");
    const file = join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    await stores.agy.write(pooled(poolToken));
    await writeFile(file, JSON.stringify(agyBlob("personal-file")));
    await stores.agy.remove(isPool);
    expect(JSON.parse(await readFile(file, "utf8")).token.access_token).toBe("personal-file");
  });

  it("Codex: a personal login stays, a matching one goes", async () => {
    const { home, stores } = await setup("linux");
    const file = join(home, ".codex", "auth.json");
    await mkdir(join(home, ".codex"), { recursive: true });
    await writeFile(file, JSON.stringify(codexBlob("personal")));
    await stores.codex.remove(isPool);
    expect(JSON.parse(await readFile(file, "utf8")).tokens.access_token).toBe("personal");
    await writeFile(file, JSON.stringify(codexBlob(poolToken)));
    await stores.codex.remove(isPool);
    await expect(stat(file)).rejects.toThrow();
  });
});

describe("removing the login", () => {
  it("takes only the login out of the Claude keychain item and keeps the other keys", async () => {
    const { keychain, stores } = await setup("darwin");
    keychain.items.set("Claude Code-credentials", JSON.stringify({ mcpOAuth: { s: 1 }, claudeAiOauth: { accessToken: "x" } }));
    await stores.claude.remove();
    expect(JSON.parse(keychain.items.get("Claude Code-credentials")!)).toEqual({ mcpOAuth: { s: 1 } });
  });

  it("deletes the Claude keychain item when the login was all it held", async () => {
    const { keychain, stores } = await setup("darwin");
    keychain.items.set("Claude Code-credentials", JSON.stringify(claudeBlob("x")));
    await stores.claude.remove();
    expect(keychain.items.has("Claude Code-credentials")).toBe(false);
  });

  it("removes the login from the Claude file and leaves its other keys", async () => {
    const { home, stores } = await setup("linux");
    const file = join(home, ".claude", ".credentials.json");
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(file, JSON.stringify({ other: 1, ...claudeBlob("x") }));
    await stores.claude.remove();
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ other: 1 });
    await writeFile(file, JSON.stringify(claudeBlob("x")));
    await stores.claude.remove();
    await expect(stat(file)).rejects.toThrow();
  });

  it("removes the Codex login fields and the file when nothing else is in it", async () => {
    const { home, stores } = await setup("linux");
    const file = join(home, ".codex", "auth.json");
    await mkdir(join(home, ".codex"), { recursive: true });
    await writeFile(file, JSON.stringify({ ...codexBlob("x"), last_refresh: "t", extra: true }));
    await stores.codex.remove();
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ extra: true });
    await writeFile(file, JSON.stringify(codexBlob("x")));
    await stores.codex.remove();
    await expect(stat(file)).rejects.toThrow();
  });

  it("takes the login out of the Claude credentials file on macOS too, and keeps the other keys", async () => {
    const { home, keychain, stores } = await setup("darwin");
    const file = join(home, ".claude", ".credentials.json");
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(file, JSON.stringify({ mcpOAuth: { s: 1 }, ...claudeBlob("x") }));
    keychain.items.set("Claude Code-credentials", JSON.stringify(claudeBlob("x")));
    await stores.claude.remove();
    expect(keychain.items.has("Claude Code-credentials")).toBe(false);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ mcpOAuth: { s: 1 } });
    await writeFile(file, JSON.stringify(claudeBlob("x")));
    await stores.claude.remove();
    await expect(stat(file)).rejects.toThrow();
  });

  it("takes the login out of the Claude credentials file even when the keychain item cannot be read", async () => {
    const { home, keychain, stores } = await setup("darwin");
    const file = join(home, ".claude", ".credentials.json");
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(file, JSON.stringify({ mcpOAuth: { s: 1 }, ...claudeBlob("x") }));
    keychain.readError = new Error("keychain_read_failed");
    await expect(stores.claude.remove()).rejects.toThrow("keychain_read_failed");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ mcpOAuth: { s: 1 } });
  });

  it("takes the login out of the agy file, keeps other keys, and deletes the file when nothing else is in it", async () => {
    const { home, stores } = await setup("darwin");
    const file = join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    await stores.agy.write(agyBlob("x"));
    await stores.agy.remove();
    await expect(stat(file)).rejects.toThrow();
    await mkdir(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    await writeFile(file, JSON.stringify({ ...agyBlob("x"), writer_id: "w", other: 7 }));
    await stores.agy.remove();
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ other: 7 });
  });

  it("deletes the agy keychain item, and does nothing when there is none", async () => {
    const { keychain, stores } = await setup("darwin");
    await stores.agy.remove();
    await stores.agy.write(agyBlob("x"));
    await stores.agy.remove();
    expect(await stores.agy.read()).toBeNull();
    expect(keychain.items.size).toBe(0);
  });
});

describe("codex store", () => {
  it("writes auth.json in the codex home with mode 600, keeping unknown fields", async () => {
    const { home, stores } = await setup("linux");
    await mkdir(join(home, ".codex"), { recursive: true });
    await writeFile(join(home, ".codex", "auth.json"), JSON.stringify({ OPENAI_API_KEY: null, extra: 1, tokens: { access_token: "old" } }));
    await stores.codex.write(codexBlob("new"));
    const file = join(home, ".codex", "auth.json");
    const saved = JSON.parse(await readFile(file, "utf8"));
    expect(saved.extra).toBe(1);
    expect(saved.tokens).toEqual({ access_token: "new", refresh_token: "r1", id_token: "i1", account_id: "acc" });
    expect(await mode(file)).toBe(0o600);
  });

  it("honours CODEX_HOME", async () => {
    const home = await mkdtemp(join(tmpdir(), "pam-stores-"));
    const codexHome = join(home, "elsewhere");
    const stores = createLoginStores({ home, platform: "linux", keychain: new FakeKeychain(), user: "u", env: { CODEX_HOME: codexHome } });
    await stores.codex.write(codexBlob());
    expect((await stat(join(codexHome, "auth.json"))).isFile()).toBe(true);
  });

  it("never writes an API key field", async () => {
    const { home, stores } = await setup("linux");
    await mkdir(join(home, ".codex"), { recursive: true });
    await writeFile(join(home, ".codex", "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-live", tokens: {} }));
    await stores.codex.write(codexBlob());
    expect(JSON.parse(await readFile(join(home, ".codex", "auth.json"), "utf8")).OPENAI_API_KEY).toBeNull();
  });
});

describe("agy store", () => {
  const decode = (raw: string) => JSON.parse(Buffer.from(raw.slice(AGY_KEYCHAIN_PREFIX.length), "base64").toString("utf8"));

  it("writes the go-keyring item with a new writer_id on every write", async () => {
    const { keychain, stores } = await setup("darwin");
    await stores.agy.write(agyBlob("a"));
    const first = keychain.items.get("gemini/antigravity")!;
    expect(first.startsWith(AGY_KEYCHAIN_PREFIX)).toBe(true);
    const one = decode(first);
    expect(one.token.access_token).toBe("a");
    expect(one.writer_id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    await stores.agy.write(agyBlob("b"));
    const two = decode(keychain.items.get("gemini/antigravity")!);
    expect(two.writer_id).not.toBe(one.writer_id);
    expect(two.token.access_token).toBe("b");
  });

  it("keeps unknown fields of the existing item and reads the login back", async () => {
    const { keychain, stores } = await setup("darwin");
    keychain.items.set("gemini/antigravity", AGY_KEYCHAIN_PREFIX + Buffer.from(JSON.stringify({ token: { access_token: "o" }, auth_method: "consumer", other: 7 })).toString("base64"));
    await stores.agy.write(agyBlob("n"));
    expect(decode(keychain.items.get("gemini/antigravity")!).other).toBe(7);
    expect((await stores.agy.read())?.token).toMatchObject({ access_token: "n" });
  });

  describe("login file", () => {
    const fileOf = (home: string) => join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");

    it("is written with every keychain write: plain JSON, mode 600, directory mode 700, same writer_id", async () => {
      const { home, keychain, stores } = await setup("darwin");
      await stores.agy.write(agyBlob("a"));
      const file = fileOf(home);
      const saved = JSON.parse(await readFile(file, "utf8"));
      expect(saved.token.access_token).toBe("a");
      expect(saved.writer_id).toBe(decode(keychain.items.get("gemini/antigravity")!).writer_id);
      expect(await mode(file)).toBe(0o600);
      expect(await mode(join(home, ".gemini", "antigravity-cli"))).toBe(0o700);
      await stores.agy.write(agyBlob("b"));
      expect(JSON.parse(await readFile(file, "utf8")).token.access_token).toBe("b");
    });

    it("keeps unknown fields of the existing file", async () => {
      const { home, stores } = await setup("darwin");
      await mkdir(join(home, ".gemini", "antigravity-cli"), { recursive: true });
      await writeFile(fileOf(home), JSON.stringify({ token: { access_token: "o" }, other: 7 }));
      await stores.agy.write(agyBlob("n"));
      const saved = JSON.parse(await readFile(fileOf(home), "utf8"));
      expect(saved.other).toBe(7);
      expect(saved.token.access_token).toBe("n");
    });

    it("keeps the keychain write and fails the apply when the file cannot be written", async () => {
      const { home, keychain, stores } = await setup("darwin");
      await mkdir(fileOf(home), { recursive: true });
      await expect(stores.agy.write(agyBlob("a"))).rejects.toThrow("agy_file_write_failed");
      expect(decode(keychain.items.get("gemini/antigravity")!).token.access_token).toBe("a");
    });

    it("is read for the store check: the login, or null when the file has none", async () => {
      const { home, stores } = await setup("darwin");
      expect(await stores.agy.mirror!.read()).toBeNull();
      await mkdir(join(home, ".gemini", "antigravity-cli"), { recursive: true });
      await writeFile(fileOf(home), JSON.stringify({ other: 7 }));
      expect(await stores.agy.mirror!.read()).toBeNull();
      await stores.agy.mirror!.write(agyBlob("m"));
      expect((await stores.agy.mirror!.read())?.token).toMatchObject({ access_token: "m" });
      expect(JSON.parse(await readFile(fileOf(home), "utf8")).other).toBe(7);
    });
  });

  it("is not supported on Windows and says so", async () => {
    const { stores } = await setup("win32");
    await expect(stores.agy.write(agyBlob())).rejects.toThrow("agy_store_unsupported");
    expect(await stores.agy.read()).toBeNull();
    await expect(stores.agy.remove()).resolves.toBeUndefined();
  });

  describe("file store on Linux", () => {
    const fileOf = (home: string) => join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");

    it("writes the login file and reads it back, with a new writer_id on every write", async () => {
      const { home, keychain, stores } = await setup("linux");
      await stores.agy.write(agyBlob("a"));
      const one = JSON.parse(await readFile(fileOf(home), "utf8"));
      expect(one.token.access_token).toBe("a");
      expect(one.writer_id).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(await mode(fileOf(home))).toBe(0o600);
      expect((await stores.agy.read())?.token).toMatchObject({ access_token: "a" });
      await stores.agy.write(agyBlob("b"));
      const two = JSON.parse(await readFile(fileOf(home), "utf8"));
      expect(two.writer_id).not.toBe(one.writer_id);
      expect(two.token.access_token).toBe("b");
      expect(keychain.written).toEqual([]);
    });

    it("replaces the login keys and keeps any other key", async () => {
      const { home, stores } = await setup("linux");
      await mkdir(join(home, ".gemini", "antigravity-cli"), { recursive: true });
      await writeFile(fileOf(home), JSON.stringify({ ...agyBlob("o"), project: "p1", user_tier: "pro", writer_id: "w", other: 7 }));
      await stores.agy.write(agyBlob("n"));
      const saved = JSON.parse(await readFile(fileOf(home), "utf8"));
      expect(saved.other).toBe(7);
      expect(saved.token.access_token).toBe("n");
      expect(saved).not.toHaveProperty("project");
      expect(saved).not.toHaveProperty("user_tier");
      expect(saved.writer_id).not.toBe("w");
    });

    it("leaves no project or tier of the old account after a switch to a login without them", async () => {
      const { home, stores } = await setup("linux");
      await stores.agy.write({ ...agyBlob("a"), project: "p1", user_tier: "pro" });
      await stores.agy.write(agyBlob("b"));
      const saved = JSON.parse(await readFile(fileOf(home), "utf8"));
      expect(saved).not.toHaveProperty("project");
      expect(saved).not.toHaveProperty("user_tier");
    });

    it("reads null for a file without a token or a missing file", async () => {
      const { home, stores } = await setup("linux");
      expect(await stores.agy.read()).toBeNull();
      await mkdir(join(home, ".gemini", "antigravity-cli"), { recursive: true });
      await writeFile(fileOf(home), JSON.stringify({ other: 7 }));
      expect(await stores.agy.read()).toBeNull();
    });

    it("removes the login keys, deletes an otherwise empty file, and makes no keychain call", async () => {
      const { home, keychain, stores } = await setup("linux");
      let calls = 0;
      keychain.read = async () => (calls++, null);
      keychain.remove = async () => void calls++;
      await stores.agy.write(agyBlob("x"));
      await stores.agy.remove();
      await expect(stat(fileOf(home))).rejects.toThrow();
      await writeFile(fileOf(home), JSON.stringify({ other: 7 }));
      await stores.agy.write(agyBlob("x"));
      await stores.agy.remove();
      expect(JSON.parse(await readFile(fileOf(home), "utf8"))).toEqual({ other: 7 });
      expect(calls).toBe(0);
    });

    it("leaves a personal login the plugin never applied, as on a signed-out start", async () => {
      const { home, stores } = await setup("linux");
      await mkdir(join(home, ".gemini", "antigravity-cli"), { recursive: true });
      const personal = { ...agyBlob("me"), writer_id: "agy" };
      await writeFile(fileOf(home), JSON.stringify(personal));
      await stores.agy.remove();
      expect(JSON.parse(await readFile(fileOf(home), "utf8"))).toEqual(personal);
      expect(await stores.agy.read()).not.toBeNull();
    });

    it("removes the applied login after agy refreshed it, and not a different login put in its place", async () => {
      const { home, stores } = await setup("linux");
      await stores.agy.write(pooled("x"));
      // agy rewrote the file with its own writer_id: the account is still the one the plugin applied.
      await writeFile(fileOf(home), JSON.stringify({ ...pooled("x2"), writer_id: "agy" }));
      await stores.agy.remove();
      await expect(stat(fileOf(home))).rejects.toThrow();
      await stores.agy.write(agyBlob("y"));
      const other = { ...agyBlob("me"), id_token_email: "me@home.z", writer_id: "agy" };
      await writeFile(fileOf(home), JSON.stringify(other));
      await stores.agy.remove();
      expect(JSON.parse(await readFile(fileOf(home), "utf8"))).toEqual(other);
    });

    it("keeps a sign-in made in agy with the applied account's email and its own refresh token", async () => {
      const { home, stores } = await setup("linux");
      await stores.agy.write(pooled("x"));
      const native = { ...agyBlob("mine"), writer_id: "agy" };
      await writeFile(fileOf(home), JSON.stringify(native));
      await stores.agy.remove();
      expect(JSON.parse(await readFile(fileOf(home), "utf8"))).toEqual(native);
    });

    it("still removes the previous applied login when a switch stopped before the new one reached the file", async () => {
      const { home, stores } = await setup("linux");
      await stores.agy.write(pooled("a"));
      // The marker of a switch to b@y.z that stopped before the token file was replaced, as writeLinuxAgy leaves it.
      const markerFile = join(home, ".gemini", "antigravity-cli", ".paseo-agent-memory-applied");
      const before = JSON.parse(await readFile(markerFile, "utf8"));
      await writeFile(markerFile, JSON.stringify({ writer_id: "new", email: "b@y.z", previous: before }));
      expect((await stores.agy.read())?.token).toMatchObject({ access_token: "a" });
      await stores.agy.remove();
      await expect(stat(fileOf(home))).rejects.toThrow();
    });

    it("still removes the applied login after two switches stopped before the new one reached the file", async () => {
      const { home, stores } = await setup("linux");
      await stores.agy.write(pooled("a"));
      // A value JSON cannot hold makes the token file write fail after the marker names the new login.
      const broken = { ...pooled("b"), id_token_email: "b@y.z", bad: 1n };
      await expect(stores.agy.write(broken)).rejects.toThrow();
      await expect(stores.agy.write(broken)).rejects.toThrow();
      expect((await stores.agy.read())?.token).toMatchObject({ access_token: "a" });
      await stores.agy.remove();
      await expect(stat(fileOf(home))).rejects.toThrow();
    });
  });

  it("leaves no project or tier of the old account in the macOS keychain item after a switch", async () => {
    const { keychain, stores } = await setup("darwin");
    await stores.agy.write({ ...agyBlob("a"), project: "p1", user_tier: "pro", other: 7 });
    await stores.agy.write(agyBlob("b"));
    const saved = decode(keychain.items.get("gemini/antigravity")!);
    expect(saved.token.access_token).toBe("b");
    expect(saved).not.toHaveProperty("project");
    expect(saved).not.toHaveProperty("user_tier");
  });

  it("replaces the login keys of the macOS mirror file on a switch", async () => {
    const { home, stores } = await setup("darwin");
    await stores.agy.write({ ...agyBlob("a"), project: "p1", user_tier: "pro" });
    await stores.agy.write(agyBlob("b"));
    const saved = JSON.parse(await readFile(join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "utf8"));
    expect(saved.token.access_token).toBe("b");
    expect(saved).not.toHaveProperty("project");
    expect(saved).not.toHaveProperty("user_tier");
  });
});

// Several items of one service, as the macOS login keychain can hold: Claude Code reads the one named after its USER,
// an older copy may sit under `unknown`. The plain `read` without an account returns the first item, as `security` does.
class MultiAccountKeychain implements Keychain {
  items = new Map<string, string>();
  written: string[] = [];
  readsWithoutAccount = 0;
  failWriteFor?: string;
  async accountsOf(service: string) {
    return [...this.items.keys()].filter((key) => key.startsWith(`${service}/`)).map((key) => key.slice(service.length + 1));
  }
  async read(service: string, account?: string) {
    if (account !== undefined) return this.items.get(`${service}/${account}`) ?? null;
    this.readsWithoutAccount++;
    const first = [...this.items.keys()].find((key) => key.startsWith(`${service}/`));
    return first ? this.items.get(first)! : null;
  }
  async write(service: string, account: string, value: string) {
    if (account === this.failWriteFor) throw new Error("User interaction is not allowed");
    this.written.push(account);
    this.items.set(`${service}/${account}`, value);
  }
  async remove(service: string, account: string) {
    this.items.delete(`${service}/${account}`);
  }
}

describe("Claude keychain with more than one item of the service", () => {
  const SVC = "Claude Code-credentials";
  const item = (token: string, extra: Record<string, unknown> = {}) => JSON.stringify({ claudeAiOauth: { accessToken: token }, ...extra });
  const token = (keychain: MultiAccountKeychain, account: string) => JSON.parse(keychain.items.get(`${SVC}/${account}`)!).claudeAiOauth.accessToken;
  let logs: string[] = [];
  async function setupMulti() {
    logs = [];
    const home = await mkdtemp(join(tmpdir(), "pam-stores-"));
    const keychain = new MultiAccountKeychain();
    const stores = createLoginStores({ home, platform: "darwin", keychain, user: "dale", env: {}, log: (line) => logs.push(line) });
    return { home, keychain, stores };
  }

  it("writes the login to the item of the user and merges it into the other item", async () => {
    const { keychain, stores } = await setupMulti();
    keychain.items.set(`${SVC}/unknown`, item("old-unknown", { mcpOAuth: { s: 1 } }));
    keychain.items.set(`${SVC}/dale`, item("old-dale", { mcpOAuth: { s: 2 } }));
    await stores.claude.write(claudeBlob("new"));
    expect(token(keychain, "dale")).toBe("new");
    expect(token(keychain, "unknown")).toBe("new");
    expect(JSON.parse(keychain.items.get(`${SVC}/dale`)!).mcpOAuth).toEqual({ s: 2 });
    expect(JSON.parse(keychain.items.get(`${SVC}/unknown`)!).mcpOAuth).toEqual({ s: 1 });
    expect(keychain.readsWithoutAccount).toBe(0);
  });

  it("reads the item of the user for the store check, not the first item", async () => {
    const { keychain, stores } = await setupMulti();
    keychain.items.set(`${SVC}/unknown`, item("stale"));
    keychain.items.set(`${SVC}/dale`, item("current"));
    expect((await stores.claude.read())?.claudeAiOauth).toMatchObject({ accessToken: "current" });
  });

  it("creates the item of the user when only an old item exists, and updates the old item", async () => {
    const { keychain, stores } = await setupMulti();
    keychain.items.set(`${SVC}/unknown`, item("old", { mcpOAuth: { s: 1 } }));
    await stores.claude.write(claudeBlob("new"));
    expect(JSON.parse(keychain.items.get(`${SVC}/dale`)!)).toEqual(claudeBlob("new"));
    expect(token(keychain, "unknown")).toBe("new");
    expect(JSON.parse(keychain.items.get(`${SVC}/unknown`)!).mcpOAuth).toEqual({ s: 1 });
    expect(keychain.items.size).toBe(2);
  });

  it("does not touch an other item that is not JSON, and does not delete any item", async () => {
    const { keychain, stores } = await setupMulti();
    keychain.items.set(`${SVC}/unknown`, "not json");
    await stores.claude.write(claudeBlob("new"));
    expect(keychain.items.get(`${SVC}/unknown`)).toBe("not json");
    expect(token(keychain, "dale")).toBe("new");
  });

  it("logs and goes on when another item cannot be written: the user item and the file decide", async () => {
    const { home, keychain, stores } = await setupMulti();
    keychain.items.set(`${SVC}/unknown`, item("old"));
    keychain.failWriteFor = "unknown";
    await stores.claude.write(claudeBlob("new"));
    expect(token(keychain, "dale")).toBe("new");
    expect(token(keychain, "unknown")).toBe("old");
    expect(JSON.parse(await readFile(join(home, ".claude", ".credentials.json"), "utf8")).claudeAiOauth.accessToken).toBe("new");
    expect(logs).toEqual(["claude keychain: other item not updated (User interaction is not allowed)"]);
  });

  it("writes the file and succeeds when the other items cannot be listed", async () => {
    const { home, keychain, stores } = await setupMulti();
    keychain.accountsOf = async () => {
      throw new Error("keychain_read_failed");
    };
    await stores.claude.write(claudeBlob("new"));
    expect(token(keychain, "dale")).toBe("new");
    expect(JSON.parse(await readFile(join(home, ".claude", ".credentials.json"), "utf8")).claudeAiOauth.accessToken).toBe("new");
    expect(logs).toEqual(["claude keychain: other items not listed (keychain_read_failed)"]);
  });

  it("goes on at log out when another item cannot be read, then fails so the caller tries again", async () => {
    const { keychain, stores } = await setupMulti();
    keychain.items.set(`${SVC}/dale`, item("a"));
    keychain.items.set(`${SVC}/unknown`, item("b"));
    const read = keychain.read.bind(keychain);
    keychain.read = async (service, account) => {
      if (account === "unknown") throw new Error("keychain_read_failed");
      return read(service, account);
    };
    await expect(stores.claude.remove()).rejects.toThrow("keychain_read_failed");
    expect(keychain.items.has(`${SVC}/dale`)).toBe(false);
    expect(logs).toEqual(["claude keychain: other item not cleaned (keychain_read_failed)"]);
  });

  it("restores the user item when the read-back does not match, and leaves the other item alone", async () => {
    const { keychain, stores } = await setupMulti();
    const before = item("old-dale", { mcpOAuth: { s: 2 } });
    keychain.items.set(`${SVC}/dale`, before);
    keychain.items.set(`${SVC}/unknown`, item("old-unknown"));
    const write = keychain.write.bind(keychain);
    let first = true;
    keychain.write = async (service, account, value) => write(service, account, first ? ((first = false), value.slice(0, -5)) : value);
    await expect(stores.claude.write(claudeBlob("new"))).rejects.toThrow("keychain_verify_failed");
    expect(keychain.items.get(`${SVC}/dale`)).toBe(before);
    expect(token(keychain, "unknown")).toBe("old-unknown");
  });

  it("removes the login from every item, keeps the other keys and deletes an item that held only the login", async () => {
    const { keychain, stores } = await setupMulti();
    keychain.items.set(`${SVC}/dale`, item("a", { mcpOAuth: { s: 1 } }));
    keychain.items.set(`${SVC}/unknown`, item("b"));
    await stores.claude.remove();
    expect(JSON.parse(keychain.items.get(`${SVC}/dale`)!)).toEqual({ mcpOAuth: { s: 1 } });
    expect(keychain.items.has(`${SVC}/unknown`)).toBe(false);
  });
});

describe("every place a login is kept", () => {
  const poolToken = "pool-tok";
  const isPool = (blob: Record<string, unknown>) => JSON.stringify(blob).includes(poolToken);

  it("Claude lists the keychain items and the file", async () => {
    const { home, keychain, stores } = await setup("darwin");
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(join(home, ".claude", ".credentials.json"), JSON.stringify(claudeBlob("file-tok")));
    keychain.items.set("Claude Code-credentials/dale", JSON.stringify(claudeBlob(poolToken)));
    keychain.items.set("Claude Code-credentials/other", JSON.stringify({ mcpOAuth: { s: 1 } }));
    const all = await stores.claude.readAll!();
    expect(all.map((blob) => (blob.claudeAiOauth as { accessToken: string }).accessToken)).toEqual([poolToken, "file-tok"]);
  });

  it("agy lists the keychain item and the file, and a keychain that cannot be read is an error", async () => {
    const { home, keychain, stores } = await setup("darwin");
    await mkdir(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    await writeFile(join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"), JSON.stringify(agyBlob("file-tok")));
    keychain.items.set("gemini/antigravity", AGY_KEYCHAIN_PREFIX + Buffer.from(JSON.stringify(agyBlob(poolToken))).toString("base64"));
    expect((await stores.agy.readAll!()).map((blob) => (blob.token as { access_token: string }).access_token)).toEqual([poolToken, "file-tok"]);
    keychain.readError = new Error("keychain_read_failed");
    await expect(stores.agy.readAll!()).rejects.toThrow("keychain_read_failed");
    await expect(stores.agy.remove(isPool)).rejects.toThrow("keychain_read_failed");
  });

  it("agy on Linux removes the file login only when the marker owns it and it matches, judged on one read", async () => {
    const { home, stores } = await setup("linux");
    const file = join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    await stores.agy.write(pooled(poolToken));
    const seen: Record<string, unknown>[] = [];
    await stores.agy.remove((blob) => (seen.push(blob), isPool(blob)));
    expect(seen).toHaveLength(1);
    await expect(stat(file)).rejects.toThrow();
  });
});

// The real keychain code over a command runner that fails, as `security` does for a locked keychain.
describe("the keychain command failing", () => {
  const SVC = "Claude Code-credentials";
  const dump = (accounts: string[]) => accounts.map((a) => `keychain: "/k"\n    "acct"<blob>="${a}"\n    "svce"<blob>="${SVC}"\n`).join("");
  function runner(items: Map<string, string>, fail: { read?: string; delete?: string; dump?: boolean } = {}) {
    const deleted: string[] = [];
    const exec = async (args: string[]) => {
      const flag = (name: string) => args[args.indexOf(name) + 1];
      if (args[0] === "dump-keychain") return fail.dump ? { code: 1, stdout: "" } : { code: 0, stdout: dump([...items.keys()]) };
      if (args[0] === "find-generic-password") {
        const account = flag("-a");
        if (account === fail.read) return { code: 36, stdout: "" };
        const value = items.get(account);
        return value === undefined ? { code: 44, stdout: "" } : { code: 0, stdout: `${value}\n` };
      }
      if (args[0] === "delete-generic-password") {
        const account = flag("-a");
        if (account === fail.delete) return { code: 36, stdout: "" };
        deleted.push(account);
        items.delete(account);
        return { code: 0, stdout: "" };
      }
      return { code: 0, stdout: "" };
    };
    return { exec, deleted };
  }
  async function build(items: Map<string, string>, fail?: Parameters<typeof runner>[1]) {
    const home = await mkdtemp(join(tmpdir(), "pam-stores-"));
    const run = runner(items, fail);
    return { home, run, stores: createLoginStores({ home, platform: "darwin", keychain: securityKeychain(run.exec), user: "dale", env: {} }) };
  }

  it("a refused delete is an error, and the personal item is not touched", async () => {
    const items = new Map([["dale", JSON.stringify(claudeBlob("pool-tok"))], ["other", JSON.stringify(claudeBlob("personal"))]]);
    const { stores } = await build(items, { delete: "dale" });
    await expect(stores.claude.remove(isPoolLogin)).rejects.toThrow("keychain_delete_failed");
    expect(items.has("other")).toBe(true);
  });

  it("a failing secondary item is an error after the others went", async () => {
    const items = new Map([["dale", JSON.stringify(claudeBlob("pool-tok"))], ["other", JSON.stringify(claudeBlob("pool-tok"))]]);
    const { stores, run } = await build(items, { read: "other" });
    await expect(stores.claude.remove(isPoolLogin)).rejects.toThrow("keychain_read_failed");
    expect(run.deleted).toEqual(["dale"]);
  });

  it("a keychain listing that fails is an error", async () => {
    const items = new Map([["dale", JSON.stringify(claudeBlob("pool-tok"))]]);
    const { stores } = await build(items, { dump: true });
    await expect(stores.claude.remove(isPoolLogin)).rejects.toThrow("keychain_read_failed");
    await expect(stores.claude.readAll!()).rejects.toThrow("keychain_read_failed");
  });

  it("an item that is already gone is not an error", async () => {
    const { stores } = await build(new Map());
    await expect(stores.claude.remove(isPoolLogin)).resolves.toBeUndefined();
  });

  it("agy: a keychain read that fails is an error, not an empty keychain", async () => {
    const { stores } = await build(new Map(), {});
    const failing = createLoginStores({ home: await mkdtemp(join(tmpdir(), "pam-stores-")), platform: "darwin", keychain: securityKeychain(async () => ({ code: 36, stdout: "" })), user: "dale", env: {} });
    await expect(failing.agy.remove(isPoolLogin)).rejects.toThrow("keychain_read_failed");
    expect(await stores.agy.read()).toBeNull();
  });
});

const isPoolLogin = (blob: Record<string, unknown>) => JSON.stringify(blob).includes("pool-tok");
