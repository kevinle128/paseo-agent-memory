import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Keychain } from "./login-store";

type Exec = (args: string[], stdin?: string) => Promise<{ code: number; stdout: string }>;

const realExec: Exec = (args, stdin) =>
  new Promise((resolve) => {
    const child = execFile("/usr/bin/security", args, { timeout: 15_000, maxBuffer: 16 << 20 }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1) : 0;
      resolve({ code, stdout: `${stdout}${stderr}` });
    });
    if (stdin !== undefined) child.stdin?.end(stdin);
  });

// Measured on macOS: `security -i` reads one line of at most about 4095 characters. A longer line is cut, the
// cut value is stored, and the command exits 1. The limit is on the whole command, so it depends on the names.
const MAX_COMMAND_CHARS = 4_090;

// The argument list takes far more (measured to 120 KB); this is a margin below the system limit.
const MAX_ARGV_VALUE_BYTES = 200_000;

// `security -i` reports a failed command in its text and may still exit 0.
const SECURITY_FAILURE = /not allowed|SecKeychain|could not be found|security:/i;

const ITEM_NOT_FOUND_EXIT = 44;

/**
 * Only "no such item" is null. A locked keychain, a refused access or a failed command is an error: reading it as
 * "missing" would let a caller write a new item over one it simply could not see.
 */
function notFoundOrThrow(code: number): null {
  if (code === ITEM_NOT_FOUND_EXIT) return null;
  throw new Error("keychain_read_failed");
}

/**
 * `security -w` prints a value as hex when it holds non-ASCII bytes. Every value this plugin stores is JSON or
 * `go-keyring-base64:` text, so hex that decodes to text starting like that is the same value; any other string,
 * even one made of hex digits, is returned as it is.
 */
function decodePrinted(printed: string): string {
  if (printed.length === 0 || printed.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(printed)) return printed;
  const text = Buffer.from(printed, "hex").toString("utf8");
  return text.startsWith("{") || text.startsWith("go-keyring-base64:") ? text : printed;
}

/**
 * The `security` command, the one Claude Code and Antigravity read the keychain with.
 *
 * A write sends its command on stdin with the value as hex, so the secret is not in the argument list. That line
 * has a size limit, and Claude Code's item holds every MCP login and can pass 6 KB. A value that does not fit goes
 * in the arguments instead (`-X <hex>`, no such limit). For the few milliseconds the command runs, the value is
 * visible in the local process list to this user's other processes. That is accepted: these are single-user owner
 * machines, and the same user can read the item from the keychain anyway. The command line is never logged and
 * never put in an error.
 *
 * Writing through the Security framework instead was tried and rejected: an item written that way cannot be read
 * by the `security` command without a permission prompt (and the trusted-application API is not usable here).
 */
export function securityKeychain(exec: Exec = realExec, keychainPath: string = join(homedir(), "Library", "Keychains", "login.keychain-db")): Keychain {
  const quote = (text: string) => `"${text.replace(/["\\]/g, "\\$&")}"`;
  return {
    async read(service, account) {
      const result = await exec(["find-generic-password", "-s", service, ...(account ? ["-a", account] : []), "-w", keychainPath]);
      if (result.code === 0) return decodePrinted(result.stdout.replace(/\r?\n$/, ""));
      return notFoundOrThrow(result.code);
    },
    async accountsOf(service) {
      // `find-generic-password` returns one item only; the dump lists every item (attributes only, no secret).
      // Every command names the login keychain, so System and other keychains are never read or written. Claude Code
      // uses the default search list, whose first entry is the login keychain, so it reaches the same item.
      const result = await exec(["dump-keychain", keychainPath]);
      if (result.code !== 0) throw new Error("keychain_read_failed");
      const accounts: string[] = [];
      // A name with non-ASCII bytes is printed as `0x<hex>  "<text>"`.
      const accountOf = (entry: string): string | undefined => {
        const match = /"acct"<blob>=(?:"([^"]*)"|0x([0-9A-Fa-f]+))/.exec(entry);
        if (!match) return undefined;
        return match[1] ?? Buffer.from(match[2], "hex").toString("utf8");
      };
      for (const entry of result.stdout.split(/^keychain: /m)) {
        if (!entry.includes(`"svce"<blob>=${quote(service)}`)) continue;
        const account = accountOf(entry);
        if (account !== undefined && !accounts.includes(account)) accounts.push(account);
      }
      return accounts;
    },
    async write(service, account, value) {
      const hex = Buffer.from(value, "utf8").toString("hex");
      const command = `add-generic-password -U -s ${quote(service)} -a ${quote(account)} -X ${hex} ${quote(keychainPath)}`;
      if (command.length <= MAX_COMMAND_CHARS) {
        const result = await exec(["-i"], `${command}\n`);
        if (result.code !== 0 || SECURITY_FAILURE.test(result.stdout)) throw new Error("keychain_write_failed");
        return;
      }
      if (Buffer.byteLength(value) > MAX_ARGV_VALUE_BYTES) throw new Error("keychain_value_too_large");
      const result = await exec(["add-generic-password", "-U", "-s", service, "-a", account, "-X", hex, keychainPath]);
      if (result.code !== 0) throw new Error("keychain_write_failed");
    },
    async remove(service, account) {
      const result = await exec(["delete-generic-password", "-s", service, "-a", account, keychainPath]);
      // An item that is already gone is a success; a locked keychain or a refused delete is not.
      if (result.code !== 0 && result.code !== ITEM_NOT_FOUND_EXIT) throw new Error("keychain_delete_failed");
    },
  };
}

