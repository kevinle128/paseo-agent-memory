import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { securityKeychain } from "../server/keychain-cli";
import { createLoginStores } from "../server/login-store";

const KC = "/k/login.keychain-db";

describe("securityKeychain", () => {
  it("keeps the secret out of the argument list and sends it as hex on stdin", async () => {
    const calls: { args: string[]; stdin?: string }[] = [];
    const keychain = securityKeychain(async (args, stdin) => {
      calls.push({ args, stdin });
      return { code: 0, stdout: "" };
    });
    await keychain.write("svc", "acct", "super-secret-value");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args.join(" ")).not.toContain("super-secret-value");
    expect(calls[0]!.stdin).toContain(Buffer.from("super-secret-value").toString("hex"));
    expect(calls[0]!.stdin).toContain("add-generic-password");
  });

  it("a delete that is refused is an error, and an item that is already gone is not", async () => {
    expect(await securityKeychain(async () => ({ code: 44, stdout: "" })).remove("svc", "a")).toBeUndefined();
    expect(await securityKeychain(async () => ({ code: 0, stdout: "" })).remove("svc", "a")).toBeUndefined();
    await expect(securityKeychain(async () => ({ code: 36, stdout: "" })).remove("svc", "a")).rejects.toThrow("keychain_delete_failed");
  });

  it("returns null for a missing item and the value otherwise", async () => {
    const missing = securityKeychain(async () => ({ code: 44, stdout: "" }));
    expect(await missing.read("svc")).toBeNull();
    const present = securityKeychain(async () => ({ code: 0, stdout: "value\n" }));
    expect(await present.read("svc")).toBe("value");
  });

  // Measured on macOS: `security -i` reads one line of at most about 4095 characters; a longer line is cut,
  // the shortened value is stored and the command exits 1. A longer value goes in the argument list instead,
  // which has no such limit (measured to 120 KB) and keeps the item readable by `security`.
  describe("a value that does not fit one line of `security -i`", () => {
    const prefixLength = `add-generic-password -U -s "Claude Code-credentials" -a "unknown" -X  "${KC}"`.length;
    const fits = Math.floor((4090 - prefixLength) / 2);
    const record = () => {
      const calls: { args: string[]; stdin?: string }[] = [];
      const keychain = securityKeychain(async (args, stdin) => {
        calls.push({ args, stdin });
        return { code: 0, stdout: "" };
      }, KC);
      return { keychain, calls };
    };

    it("is sent on stdin up to 4090 characters of command line", async () => {
      const { keychain, calls } = record();
      await keychain.write("Claude Code-credentials", "unknown", "x".repeat(fits));
      expect(calls[0]!.args).toEqual(["-i"]);
      expect(calls[0]!.stdin!.trimEnd().length).toBeLessThanOrEqual(4090);
    });

    it("goes as `add-generic-password -U ... -X <hex>` in the arguments above that, with nothing on stdin", async () => {
      const { keychain, calls } = record();
      const value = "y".repeat(fits + 2);
      await keychain.write("Claude Code-credentials", "unknown", value);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.args).toEqual(["add-generic-password", "-U", "-s", "Claude Code-credentials", "-a", "unknown", "-X", Buffer.from(value).toString("hex"), KC]);
      expect(calls[0]!.stdin).toBeUndefined();
    });

    it("takes a 6 KB value, the size of a Claude Code item with MCP logins", async () => {
      const { keychain, calls } = record();
      await keychain.write("Claude Code-credentials", "unknown", "z".repeat(6500));
      expect(calls[0]!.args.at(-2)).toHaveLength(13_000);
    });

    it("fails with a fixed message that holds neither the value nor the command", async () => {
      const keychain = securityKeychain(async () => ({ code: 36, stdout: "secret-output" }));
      const failure = await keychain.write("svc", "acct", "q".repeat(6000)).catch((e: Error) => e);
      expect((failure as Error).message).toBe("keychain_write_failed");
    });

    it("refuses a value beyond what the argument list can take, before it runs anything", async () => {
      const { keychain, calls } = record();
      await expect(keychain.write("svc", "acct", "w".repeat(300_000))).rejects.toThrow("keychain_value_too_large");
      expect(calls).toEqual([]);
    });
  });

  it("reads the Claude Code item by service alone, whatever account name it has", async () => {
    const seen: string[][] = [];
    const keychain = securityKeychain(async (args) => {
      seen.push(args);
      return { code: 0, stdout: JSON.stringify({ claudeAiOauth: { accessToken: "a" } }) };
    }, KC);
    const home = await mkdtemp(join(tmpdir(), "pam-stores-"));
    const stores = createLoginStores({ home, platform: "darwin", keychain, user: "dale", env: {} });
    await stores.claude.read();
    expect(seen[0]).toEqual(expect.arrayContaining(["-a", "dale"]));
  });

  it("decodes the hex that `security -w` prints for a value with non-ASCII characters", async () => {
    const value = JSON.stringify({ claudeAiOauth: { accessToken: "a" }, mcpOAuth: { name: "é漢" } });
    const hex = Buffer.from(value).toString("hex");
    const keychain = securityKeychain(async () => ({ code: 0, stdout: `${hex}\n` }));
    expect(await keychain.read("svc")).toBe(value);
    const prefixed = "go-keyring-base64:" + Buffer.from("{}").toString("base64");
    expect(await securityKeychain(async () => ({ code: 0, stdout: `${Buffer.from(prefixed).toString("hex")}\n` })).read("svc")).toBe(prefixed);
  });

  it("does not treat a plain value that only looks like hex as hex", async () => {
    const keychain = securityKeychain(async () => ({ code: 0, stdout: "deadbeef\n" }));
    expect(await keychain.read("svc")).toBe("deadbeef");
  });

  it("lists the account of every item of the service from the keychain dump", async () => {
    const item = (service: string, account: string) =>
      `keychain: "/Users/x/Library/Keychains/login.keychain-db"\nclass: "genp"\nattributes:\n    "acct"<blob>="${account}"\n    "svce"<blob>="${service}"\n`;
    const dump = [item("Claude Code-credentials", "unknown"), item("gemini", "antigravity"), item("Claude Code-credentials", "dale"), item("Claude Code-credentials", "dale")].join("");
    const seen: string[][] = [];
    const keychain = securityKeychain(async (args) => (seen.push(args), { code: 0, stdout: dump }), KC);
    expect(await keychain.accountsOf!("Claude Code-credentials")).toEqual(["unknown", "dale"]);
    expect(await keychain.accountsOf!("Claude Code-credentials-1234abcd")).toEqual([]);
    expect(seen[0]).toEqual(["dump-keychain", KC]);
  });

  it("reads an account printed as hex, and skips an item with no account", async () => {
    const entry = (acct: string) => `keychain: "/k"\nattributes:\n    "acct"<blob>=${acct}\n    "svce"<blob>="svc"\n`;
    const hex = Buffer.from("tên-é", "utf8").toString("hex").toUpperCase();
    const dump = entry(`0x${hex}  "t\\303\\252n"`) + entry("<NULL>") + entry('"plain"');
    const keychain = securityKeychain(async () => ({ code: 0, stdout: dump }), KC);
    expect(await keychain.accountsOf!("svc")).toEqual(["tên-é", "plain"]);
  });

  it("names the login keychain in every command, so no other keychain is read or written", async () => {
    const seen: string[][] = [];
    const keychain = securityKeychain(async (args) => (seen.push(args), { code: 0, stdout: "" }), KC);
    await keychain.read("svc", "a");
    await keychain.accountsOf!("svc");
    await keychain.remove("svc", "a");
    await keychain.write("svc", "a", "y".repeat(5000));
    expect(seen.map((args) => args.at(-1))).toEqual([KC, KC, KC, KC]);
    const small = [] as { args: string[]; stdin?: string }[];
    await securityKeychain(async (args, stdin) => (small.push({ args, stdin }), { code: 0, stdout: "" }), KC).write("svc", "a", "v");
    expect(small[0]!.stdin).toContain(`"${KC}"`);
  });

  it("answers null only for a missing item; any other failure to read is an error", async () => {
    const missing = securityKeychain(async () => ({ code: 44, stdout: "" }));
    expect(await missing.read("svc")).toBeNull();
    const locked = securityKeychain(async () => ({ code: 36, stdout: "User interaction is not allowed." }));
    await expect(locked.read("svc")).rejects.toThrow("keychain_read_failed");
    await expect(locked.accountsOf!("svc")).rejects.toThrow("keychain_read_failed");
  });

  it("throws when the write fails", async () => {
    const keychain = securityKeychain(async () => ({ code: 36, stdout: "" }));
    await expect(keychain.write("s", "a", "v")).rejects.toThrow("keychain_write_failed");
  });
});

// Opt-in: the real macOS keychain, with a throwaway item that is deleted at the end. Never the Claude Code item.
describe.skipIf(process.platform !== "darwin" || process.env.PAM_KEYCHAIN_REAL !== "1")("securityKeychain on the real keychain", () => {
  it("grows an item from a small value to one above the line limit and back, under the same account", async () => {
    const keychain = securityKeychain();
    const service = `pam-test-${Math.random().toString(16).slice(2, 10)}`;
    const small = JSON.stringify({ claudeAiOauth: { accessToken: "a" } });
    const big = JSON.stringify({ claudeAiOauth: { accessToken: "b" }, mcpOAuth: { blob: "y".repeat(7000), text: 'say "hi" é漢' } });
    try {
      await keychain.write(service, "unknown", small);
      expect(await keychain.read(service)).toBe(small);
      await keychain.write(service, "unknown", big);
      expect(await keychain.read(service)).toBe(big);
      expect(await keychain.accountsOf!(service)).toEqual(["unknown"]);
      await keychain.write(service, "unknown", small);
      expect(await keychain.read(service)).toBe(small);
    } finally {
      await keychain.remove(service, "unknown");
    }
    expect(await keychain.read(service)).toBeNull();
  });
});
