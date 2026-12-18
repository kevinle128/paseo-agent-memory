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
  /**
   * Takes the login out of the tool's store and leaves everything else the store holds. With `match`, a login is taken out
   * only where it satisfies `match`: every copy the store keeps (keychain items, files) is looked at on its own, so a
   * different login in another item or file stays.
   */
  remove(match?: (blob: LoginBlob) => boolean): Promise<void>;
  /**
   * Every login the tool keeps, in each place it keeps one (every keychain item, every file). `read` gives the one the tool
   * reads first. Errors are thrown: a place that cannot be read is not an empty place.
   */
  readAll?(): Promise<LoginBlob[]>;
  /**
   * A plain file that holds the same login next to the keychain item, on macOS only. A tool that cannot unlock the
   * keychain (an SSH session) reads it. `read` gives the login in it, or null when the file has none.
   */
  mirror?: { read(): Promise<LoginBlob | null>; write(blob: LoginBlob): Promise<void> };
}

/** The macOS keychain. Tests give a fake; the real one is `securityKeychain`. */
export interface Keychain {
  read(service: string, account?: string): Promise<string | null>;
  /** The account names of every item of this service (the keychain may hold more than one), empty when there is none. */
  accountsOf?(service: string): Promise<string[]>;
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
async function writePrivate(file: string, value: unknown, dirMode?: number): Promise<void> {
  await mkdir(dirname(file), { recursive: true, ...(dirMode === undefined ? {} : { mode: dirMode }) });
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
  /**
   * The account name Claude Code reads its keychain item with: the `USER` of the process that runs it, and `unknown`
   * when that is not set. This is the item the login must reach; the keychain may hold others of the same service.
   */
  user: string;
  env: NodeJS.ProcessEnv;
  /** One line per problem with an item that is not Claude Code's own; never a value. */
  log?: (message: string) => void;
}

export function createLoginStores(options: LoginStoreOptions): Record<Tool, LoginStore> {
  const { home, platform, keychain, user, env } = options;
  const log = options.log ?? (() => undefined);
  const codeOf = (error: unknown) => (error instanceof Error ? error.message : "keychain_error");
  const mac = platform === "darwin";

  const claudeCfg = claudeConfig({ home, env });
  const claudeFile = claudeCfg.credentialsFile;
  const claudeService = claudeCfg.keychainService;
  const readClaudeKeychain = async (): Promise<LoginBlob | null> => {
    if (!mac) return null;
    const raw = await keychain.read(claudeService, user);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? (parsed as LoginBlob) : null;
    } catch {
      return null;
    }
  };
  const writeClaudeFile = async (blob: LoginBlob): Promise<void> => {
    const file = (await readJson(claudeFile)) ?? {};
    await writePrivate(claudeFile, { ...file, claudeAiOauth: blob.claudeAiOauth });
  };
  const claude: LoginStore = {
    async read() {
      return (await readClaudeKeychain()) ?? (await readJson(claudeFile));
    },
    mirror: mac
      ? {
          async read() {
            const file = await readJson(claudeFile);
            return file && file.claudeAiOauth ? file : null;
          },
          write: writeClaudeFile,
        }
      : undefined,
    async write(blob) {
      if (mac) return writeClaudeKeychain(blob);
      await writeClaudeFile(blob);
    },
    async readAll() {
      const found: LoginBlob[] = [];
      if (mac) {
        for (const account of [user, ...(await claudeAccounts()).filter((name) => name !== user)]) {
          try {
            const item = await snapshotClaude(account);
            if (item.parsed && "claudeAiOauth" in item.parsed) found.push(item.parsed);
          } catch (error) {
            // An item that is not JSON holds no login of this plugin's kind and is not ours to read.
            if (codeOf(error) !== "keychain_value_unreadable") throw error;
          }
        }
      }
      const file = await readJson(claudeFile);
      if (file && "claudeAiOauth" in file) found.push(file);
      return found;
    },
    async remove(match) {
      // The file is cleaned even when the keychain item cannot be: a token must not stay behind in the file.
      try {
        if (mac) await removeClaudeKeychain(match);
      } finally {
        await removeClaudeFile(match);
      }
    },
  };

  /** The login leaves the file; the file goes when nothing else is in it. */
  async function removeClaudeFile(match?: (blob: LoginBlob) => boolean): Promise<void> {
    const file = await readJson(claudeFile);
    if (!file || !("claudeAiOauth" in file) || (match && !match(file))) return;
    const { claudeAiOauth: _login, ...rest } = file;
    if (Object.keys(rest).length === 0) await rm(claudeFile, { force: true });
    else await writePrivate(claudeFile, rest);
  }

  const claudeAccounts = async (): Promise<string[]> => (await keychain.accountsOf?.(claudeService)) ?? [];

  /**
   * The login leaves every item of the service (Claude Code keeps other keys in them); an item goes when nothing else
   * is in it. An item of another account that is not JSON is not ours to read and stays as it is.
   */
  async function removeClaudeKeychain(match?: (blob: LoginBlob) => boolean): Promise<void> {
    await removeLoginFromItem(user, match);
    // A failure on another item is not hidden: the rest go on, then the failure is thrown so the caller keeps its state and tries again.
    const others = (await claudeAccounts()).filter((name) => name !== user);
    let failure: unknown;
    for (const account of others) {
      try {
        await removeLoginFromItem(account, match);
      } catch (error) {
        if (codeOf(error) === "keychain_value_unreadable") continue;
        log(`claude keychain: other item not cleaned (${codeOf(error)})`);
        failure ??= error;
      }
    }
    if (failure) throw failure;
  }

  async function removeLoginFromItem(account: string, match?: (blob: LoginBlob) => boolean): Promise<void> {
    for (let attempt = 0; attempt < MERGE_ATTEMPTS; attempt++) {
      const first = await snapshotClaude(account);
      if (!first.parsed || !("claudeAiOauth" in first.parsed) || (match && !match(first.parsed))) return;
      const second = await snapshotClaude(account);
      if (second.raw !== first.raw) continue;
      const { claudeAiOauth: _login, ...rest } = first.parsed;
      if (Object.keys(rest).length === 0) await keychain.remove(claudeService, account);
      else await keychain.write(claudeService, account, JSON.stringify(rest));
      return;
    }
    throw new Error("keychain_changed");
  }

  /** One look at the item of one account: its text and what it parses to. Errors are errors. */
  async function snapshotClaude(account: string) {
    const raw = await keychain.read(claudeService, account);
    if (raw === null) return { raw, parsed: null as LoginBlob | null };
    let parsed: LoginBlob | null = null;
    try {
      const value: unknown = JSON.parse(raw);
      if (value && typeof value === "object" && !Array.isArray(value)) parsed = value as LoginBlob;
    } catch {
      // Handled below: an item that is not JSON is not touched.
    }
    if (!parsed) throw new Error("keychain_value_unreadable");
    return { raw, parsed };
  }

  /**
   * After a good keychain write, the same login goes into the credentials file: Claude Code reads the file when it
   * cannot unlock the keychain (an SSH session), and the keychain write alone leaves it with no login there. The
   * keychain write stays; a file that cannot be written fails the apply with its own error, so Core is not told the
   * login is in place and the store check writes it again, instead of the apply looking complete.
   */
  async function mirrorClaudeFile(blob: LoginBlob): Promise<void> {
    try {
      await writeClaudeFile(blob);
    } catch {
      throw new Error("claude_file_write_failed");
    }
  }

  const sameOauth = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

  /**
   * Replaces only `claudeAiOauth` in the item of Claude Code's account (made when missing), then in every other item of
   * the service. Claude Code reads the item of its own account only, but a session started without `USER` reads
   * `unknown`, and an old item that is left behind keeps a revoked token. Claude Code writes the same item, so the
   * merge starts from the value read right before the write; when the item changed between two reads the merge is
   * done again from the newer value, a bounded number of times. The write counts only when it reads back with the new
   * login in it; otherwise the value that was there goes back and the apply fails. The other items are updated and
   * never deleted; one that is not JSON stays as it is, and one that cannot be read or written is logged, not an error.
   */
  async function writeClaudeKeychain(blob: LoginBlob): Promise<void> {
    if (!(await writeClaudeItem(blob))) return;
    // The file comes before the other items: only the user item and the file decide whether the apply worked.
    await mirrorClaudeFile(blob);
    let others: string[];
    try {
      others = (await claudeAccounts()).filter((name) => name !== user);
    } catch (error) {
      log(`claude keychain: other items not listed (${codeOf(error)})`);
      return;
    }
    for (const account of others) {
      try {
        await updateOtherItem(account, blob);
      } catch (error) {
        log(`claude keychain: other item not updated (${codeOf(error)})`);
      }
    }
  }

  /** The login in the item of Claude Code's account. Returns false when it went to the file instead. */
  async function writeClaudeItem(blob: LoginBlob): Promise<boolean> {
    for (let attempt = 0; attempt < MERGE_ATTEMPTS; attempt++) {
      const first = await snapshotClaude(user);
      const text = JSON.stringify({ ...(first.parsed ?? {}), claudeAiOauth: blob.claudeAiOauth });
      const second = await snapshotClaude(user);
      if (second.raw !== first.raw) continue;
      try {
        await keychain.write(claudeService, user, text);
      } catch (error) {
        // Not writable (an SSH session) and no login in the keychain: Claude Code reads the file in that case. With a
        // login in the keychain it reads that one, so a file would only look like success: the failure goes on.
        if (first.raw !== null || (error instanceof Error && error.message === "keychain_value_too_large")) throw error;
        await writeClaudeFile(blob);
        return false;
      }
      const back = await keychain.read(claudeService, user);
      if (back === text || sameOauth(oauthOf(back), blob.claudeAiOauth)) return true;
      if (first.raw !== null) await keychain.write(claudeService, user, first.raw).catch(() => undefined);
      throw new Error("keychain_verify_failed");
    }
    throw new Error("keychain_changed");
  }

  const oauthOf = (raw: string | null): unknown => {
    try {
      return (JSON.parse(raw ?? "") as LoginBlob).claudeAiOauth;
    } catch {
      return undefined;
    }
  };

  /** Merges the login into an item of another account. An item that is not JSON, or has gone, is left alone. */
  async function updateOtherItem(account: string, blob: LoginBlob): Promise<void> {
    let item: Awaited<ReturnType<typeof snapshotClaude>>;
    try {
      item = await snapshotClaude(account);
    } catch (error) {
      if (error instanceof Error && error.message === "keychain_value_unreadable") return;
      throw error;
    }
    if (item.raw === null) return;
    await keychain.write(claudeService, account, JSON.stringify({ ...item.parsed, claudeAiOauth: blob.claudeAiOauth }));
    if (!sameOauth(oauthOf(await keychain.read(claudeService, account)), blob.claudeAiOauth)) throw new Error("keychain_verify_failed");
  }

  const codexFile = join(env.CODEX_HOME || join(home, ".codex"), "auth.json");
  const codex: LoginStore = {
    read: () => readJson(codexFile),
    async readAll() {
      const file = await readJson(codexFile);
      return file && file.tokens ? [file] : [];
    },
    async write(blob) {
      const current = await readJson(codexFile);
      await writePrivate(codexFile, { ...(current ?? {}), ...blob, OPENAI_API_KEY: null });
    },
    async remove(match) {
      const current = await readJson(codexFile);
      if (!current || (match && !match(current))) return;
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
  const agyFile = join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
  // Keys of the agy store that belong to the login: all of them go on a log out, any other key stays.
  const AGY_LOGIN_KEYS = ["token", "auth_method", "id_token_email", "project", "user_tier", "writer_id"];
  const linux = platform === "linux";
  // A key the new login does not have (project, user_tier) must not survive from the old account; other keys stay.
  const writeAgyFile = async (blob: LoginBlob, writerId: string): Promise<void> => {
    const current = (await readJson(agyFile)) ?? {};
    const kept = Object.fromEntries(Object.entries(current).filter(([key]) => !AGY_LOGIN_KEYS.includes(key)));
    await writePrivate(agyFile, { ...kept, ...blob, writer_id: writerId }, 0o700);
  };
  const readAgyFile = async (): Promise<LoginBlob | null> => {
    const file = await readJson(agyFile);
    return file && file.token ? file : null;
  };
  const dropAgyFileLogin = async (match?: (blob: LoginBlob) => boolean): Promise<void> => {
    const file = await readJson(agyFile);
    if (!file || !AGY_LOGIN_KEYS.some((key) => key in file) || (match && !match(file))) return;
    const rest = Object.fromEntries(Object.entries(file).filter(([key]) => !AGY_LOGIN_KEYS.includes(key)));
    if (Object.keys(rest).length === 0) await rm(agyFile, { force: true });
    else await writePrivate(agyFile, rest);
  };
  // agy compares writer_id to know its own writes: every write gets a new one.
  const newWriterId = () => randomBytes(32).toString("base64url");
  // On Linux the file may hold a personal login the plugin never applied (a wipe also runs before the first sign-in).
  // This marker names the login the plugin wrote, so a log out takes only that one; it stays until the removal worked.
  const agyMarker = join(home, ".gemini", "antigravity-cli", ".paseo-agent-memory-applied");
  const writeLinuxAgy = async (blob: LoginBlob): Promise<void> => {
    const writerId = newWriterId();
    const email = typeof blob.id_token_email === "string" ? blob.id_token_email : null;
    const before = await readJson(agyMarker);
    // Until the new login is in the file, the marker still names the one it replaces: a write that fails or stops
    // half way leaves the old applied login removable on a log out. After an earlier switch stopped half way, the
    // login on disk is the marker's previous one, so the entry kept is the one that names the file as it is now.
    const file = before ? await readJson(agyFile) : null;
    const owner = file ? [before, before?.previous].find((entry) => appliedBy(file, entry)) : undefined;
    const previous = owner ? { writer_id: (owner as LoginBlob).writer_id, email: (owner as LoginBlob).email } : null;
    await writePrivate(agyMarker, { writer_id: writerId, email, previous }, 0o700);
    await writeAgyFile(blob, writerId);
    await writePrivate(agyMarker, { writer_id: writerId, email }, 0o700);
  };
  // agy writes its own writer_id when it rewrites the file; the account's email still names the login then. A login
  // with its own refresh token is a sign-in made in agy (the plugin writes it empty), so the email alone is not enough.
  const appliedBy = (file: LoginBlob, entry: unknown): boolean => {
    if (!entry || typeof entry !== "object") return false;
    const { writer_id, email } = entry as { writer_id?: unknown; email?: unknown };
    if (typeof writer_id === "string" && file.writer_id === writer_id) return true;
    const token = file.token as { refresh_token?: unknown } | undefined;
    const ownRefresh = !!token && typeof token === "object" && typeof token.refresh_token === "string" && token.refresh_token !== "";
    return typeof email === "string" && file.id_token_email === email && !ownRefresh;
  };
  const removeLinuxAgy = async (match?: (blob: LoginBlob) => boolean): Promise<void> => {
    const marker = await readJson(agyMarker);
    if (!marker) return;
    // Ownership and the match are judged on the very content that is then removed: `dropAgyFileLogin` reads the file once.
    await dropAgyFileLogin((file) => (appliedBy(file, marker) || appliedBy(file, marker.previous)) && (!match || match(file)));
    // A login that was left in place is not the one the marker is about: the marker stays for a later log out.
    if (!match || !(await readAgyFile())) await rm(agyMarker, { force: true });
  };
  const readAgyKeychain = async (): Promise<LoginBlob | null> => decodeAgy(await keychain.read(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT));
  const agy: LoginStore = {
    async readAll() {
      const found: LoginBlob[] = [];
      if (mac) {
        const item = await readAgyKeychain();
        if (item) found.push(item);
      }
      const file = await readAgyFile();
      if (file) found.push(file);
      return found;
    },
    async read() {
      if (linux) return readAgyFile();
      if (!mac) return null;
      return decodeAgy(await keychain.read(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT).catch(() => null));
    },
    mirror: mac ? { read: readAgyFile, write: (blob) => writeAgyFile(blob, newWriterId()) } : undefined,
    async write(blob) {
      // Without a keychain, agy reads this file as its store.
      if (linux) return writeLinuxAgy(blob);
      if (!mac) throw new Error("agy_store_unsupported");
      const current = await this.read();
      const writerId = newWriterId();
      const kept = Object.entries(current ?? {}).filter(([key]) => !AGY_LOGIN_KEYS.includes(key));
      const merged = { ...Object.fromEntries(kept), ...blob, writer_id: writerId };
      await keychain.write(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT, AGY_KEYCHAIN_PREFIX + Buffer.from(JSON.stringify(merged)).toString("base64"));
      // agy reads this file when it cannot unlock the keychain (an SSH session). The keychain write stays; a file that
      // cannot be written fails the apply with its own error, so the store check writes it again and Core is not told
      // the login is in place before then.
      try {
        await writeAgyFile(blob, writerId);
      } catch {
        throw new Error("agy_file_write_failed");
      }
    },
    async remove(match) {
      if (linux) return removeLinuxAgy(match);
      if (!mac) return;
      // A keychain that cannot be read is an error here, not an empty keychain.
      const held = await readAgyKeychain();
      if (held && (!match || match(held))) await keychain.remove(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT);
      await dropAgyFileLogin(match);
    },
  };

  return { claude, codex, agy };
}
