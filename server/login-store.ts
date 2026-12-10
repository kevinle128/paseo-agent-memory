import { randomBytes } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { claudeConfig } from "./claude-config";

export type Tool = "claude" | "codex" | "agy";
export type LoginBlob = Record<string, unknown>;

/** One tool's default login store. `read` gives what the tool holds now; `write` replaces only the login. */
export interface LoginStore {
  read(): Promise<LoginBlob | null>;
  write(blob: LoginBlob): Promise<void>;
  /** Takes the login out of the tool's store and leaves everything else the store holds. */
  remove(): Promise<void>;
}

/** The macOS keychain. Tests give a fake; the real one is `securityKeychain`. */
export interface Keychain {
  read(service: string, account?: string): Promise<string | null>;
  /** The account name of an existing item (Claude Code may have made it as `unknown`), or null when there is none. */
  accountOf?(service: string): Promise<string | null>;
  write(service: string, account: string, value: string): Promise<void>;
  remove(service: string, account: string): Promise<void>;
}

export const AGY_KEYCHAIN_SERVICE = "gemini";
export const AGY_KEYCHAIN_ACCOUNT = "antigravity";
/** go-keyring stores a value as this prefix and the base64 of the text. */
export const AGY_KEYCHAIN_PREFIX = "go-keyring-base64:";

// ---------------------------------------------------------------------------------------------------

async function readJson(file: string): Promise<LoginBlob | null> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as LoginBlob) : null;
  } catch {
    return null;
  }
}

/** Temp file with mode 600, then rename: a reader never sees a half-written login. */
async function writePrivate(file: string, value: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  const handle = await open(temp, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(value));
    await handle.sync();
  } catch (error) {
    await handle.close();
    await rm(temp, { force: true });
    throw error;
  }
  await handle.close();
  await rename(temp, file);
  await chmod(file, 0o600);
}

const MERGE_ATTEMPTS = 3;

export interface LoginStoreOptions {
  home: string;
  platform: NodeJS.Platform;
  keychain: Keychain;
  /** The account name of the Claude Code keychain item. */
  user: string;
  env: NodeJS.ProcessEnv;
}

export function createLoginStores(options: LoginStoreOptions): Record<Tool, LoginStore> {
  const { home, platform, keychain, user, env } = options;
  const mac = platform === "darwin";

  const claudeCfg = claudeConfig({ home, env });
  const claudeFile = claudeCfg.credentialsFile;
  const claudeService = claudeCfg.keychainService;
  const readClaudeKeychain = async (): Promise<LoginBlob | null> => {
    if (!mac) return null;
    const raw = await keychain.read(claudeService);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? (parsed as LoginBlob) : null;
    } catch {
      return null;
    }
  };
  const claude: LoginStore = {
    async read() {
      return (await readClaudeKeychain()) ?? (await readJson(claudeFile));
    },
    async write(blob) {
      if (mac) return writeClaudeKeychain(blob);
      const file = (await readJson(claudeFile)) ?? {};
      await writePrivate(claudeFile, { ...file, claudeAiOauth: blob.claudeAiOauth });
    },
    async remove() {
      if (mac) await removeClaudeKeychain();
      await removeClaudeFile();
    },
  };

  /** The login leaves the file; the file goes when nothing else is in it. */
  async function removeClaudeFile(): Promise<void> {
    const file = await readJson(claudeFile);
    if (!file || !("claudeAiOauth" in file)) return;
    const { claudeAiOauth: _login, ...rest } = file;
    if (Object.keys(rest).length === 0) await rm(claudeFile, { force: true });
    else await writePrivate(claudeFile, rest);
  }

  /** The login leaves the item (Claude Code keeps other keys in it); the item goes when nothing else is in it. */
  async function removeClaudeKeychain(): Promise<void> {
    for (let attempt = 0; attempt < MERGE_ATTEMPTS; attempt++) {
      const first = await snapshotClaude();
      if (!first.parsed || !("claudeAiOauth" in first.parsed)) return;
      const second = await snapshotClaude();
      if (second.raw !== first.raw) continue;
      const account = first.account ?? user;
      const { claudeAiOauth: _login, ...rest } = first.parsed;
      if (Object.keys(rest).length === 0) await keychain.remove(claudeService, account);
      else await keychain.write(claudeService, account, JSON.stringify(rest));
      return;
    }
    throw new Error("keychain_changed");
  }

  /** One look at the item: its text, what it parses to, and the account it belongs to. Errors are errors. */
  async function snapshotClaude() {
    const raw = await keychain.read(claudeService);
    if (raw === null) return { raw, parsed: null as LoginBlob | null, account: null as string | null };
    let parsed: LoginBlob | null = null;
    try {
      const value: unknown = JSON.parse(raw);
      if (value && typeof value === "object" && !Array.isArray(value)) parsed = value as LoginBlob;
    } catch {
      // Handled below: an item that is not JSON is not touched.
    }
    if (!parsed) throw new Error("keychain_value_unreadable");
    return { raw, parsed, account: (await keychain.accountOf?.(claudeService)) ?? null };
  }

  const sameOauth = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

  /**
   * Replaces only `claudeAiOauth` in the item. Claude Code writes the same item (a new MCP login, a refresh), so the
   * merge starts from the value read right before the write; when the item changed between two reads the merge is
   * done again from the newer value, a bounded number of times. The write counts only when it reads back with the new
   * login in it; otherwise the value that was there goes back and the apply fails.
   */
  async function writeClaudeKeychain(blob: LoginBlob): Promise<void> {
    for (let attempt = 0; attempt < MERGE_ATTEMPTS; attempt++) {
      const first = await snapshotClaude();
      const text = JSON.stringify({ ...(first.parsed ?? {}), claudeAiOauth: blob.claudeAiOauth });
      const second = await snapshotClaude();
      if (second.raw !== first.raw) continue;
      // The account name the item already has (Claude Code may have made it as `unknown`): another name would add a
      // second item and leave the one Claude Code reads.
      const account = first.account ?? user;
      try {
        await keychain.write(claudeService, account, text);
      } catch (error) {
        // Not writable (an SSH session) and no login in the keychain: Claude Code reads the file in that case. With a
        // login in the keychain it reads that one, so a file would only look like success: the failure goes on.
        if (first.raw !== null || (error instanceof Error && error.message === "keychain_value_too_large")) throw error;
        const file = (await readJson(claudeFile)) ?? {};
        await writePrivate(claudeFile, { ...file, claudeAiOauth: blob.claudeAiOauth });
        return;
      }
      const back = await keychain.read(claudeService, account);
      if (back === text) return;
      let backOauth: unknown;
      try {
        backOauth = (JSON.parse(back ?? "") as LoginBlob).claudeAiOauth;
      } catch {
        backOauth = undefined;
      }
      // Only other keys moved since the write (Claude Code added one): the new login is in, nothing to undo.
      if (sameOauth(backOauth, blob.claudeAiOauth)) return;
      if (first.raw !== null) await keychain.write(claudeService, account, first.raw).catch(() => undefined);
      throw new Error("keychain_verify_failed");
    }
    throw new Error("keychain_changed");
  }

  const codexFile = join(env.CODEX_HOME || join(home, ".codex"), "auth.json");
  const codex: LoginStore = {
    read: () => readJson(codexFile),
    async write(blob) {
      const current = await readJson(codexFile);
      await writePrivate(codexFile, { ...(current ?? {}), ...blob, OPENAI_API_KEY: null });
    },
    async remove() {
      const current = await readJson(codexFile);
      if (!current) return;
      const { tokens: _tokens, last_refresh: _refreshed, auth_mode: _mode, OPENAI_API_KEY: _key, ...rest } = current;
      if (Object.keys(rest).length === 0) await rm(codexFile, { force: true });
      else await writePrivate(codexFile, rest);
    },
  };

  const decodeAgy = (raw: string | null): LoginBlob | null => {
    if (!raw?.startsWith(AGY_KEYCHAIN_PREFIX)) return null;
    try {
      return JSON.parse(Buffer.from(raw.slice(AGY_KEYCHAIN_PREFIX.length), "base64").toString("utf8")) as LoginBlob;
    } catch {
      return null;
    }
  };
  const agy: LoginStore = {
    async read() {
      if (!mac) return null;
      return decodeAgy(await keychain.read(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT).catch(() => null));
    },
    async write(blob) {
      if (!mac) throw new Error("agy_store_unsupported");
      const current = await this.read();
      // agy compares writer_id to know its own writes: every write gets a new one.
      const merged = { ...(current ?? {}), ...blob, writer_id: randomBytes(32).toString("base64url") };
      await keychain.write(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT, AGY_KEYCHAIN_PREFIX + Buffer.from(JSON.stringify(merged)).toString("base64"));
    },
    async remove() {
      if (!mac) return;
      if (!(await this.read())) return;
      await keychain.remove(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT);
    },
  };

  return { claude, codex, agy };
}
