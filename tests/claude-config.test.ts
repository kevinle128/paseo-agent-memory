import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { claudeConfig } from "../server/claude-config";
import { readIdentity } from "../server/login-identity";
import { createLoginStores, type Keychain } from "../server/login-store";

const hash8 = (dir: string) => createHash("sha256").update(dir.normalize("NFC")).digest("hex").slice(0, 8);

describe("claudeConfig", () => {
  it("uses ~/.claude, the plain keychain item and ~/.claude.json by default", () => {
    expect(claudeConfig({ home: "/h", env: {} })).toEqual({
      dir: "/h/.claude",
      credentialsFile: "/h/.claude/.credentials.json",
      keychainService: "Claude Code-credentials",
      identityFile: "/h/.claude.json",
    });
  });

  it("follows CLAUDE_CONFIG_DIR for the file, the suffixed keychain item and the identity file", () => {
    const dir = "/cfg/work";
    expect(claudeConfig({ home: "/h", env: { CLAUDE_CONFIG_DIR: dir } })).toEqual({
      dir,
      credentialsFile: "/cfg/work/.credentials.json",
      keychainService: `Claude Code-credentials-${hash8(dir)}`,
      identityFile: "/cfg/work/.claude.json",
    });
  });

  it("hashes the NFC-normalised path", () => {
    const decomposed = "/cfg/café";
    expect(claudeConfig({ home: "/h", env: { CLAUDE_CONFIG_DIR: decomposed } }).keychainService).toBe(`Claude Code-credentials-${hash8("/cfg/café")}`);
  });
});

describe("one config location for the login and the identity", () => {
  const blob = { claudeAiOauth: { accessToken: "a", refreshToken: "r", expiresAt: 1_900_000_000_000, scopes: [] } };

  it("writes the login file under CLAUDE_CONFIG_DIR and reads the identity from the same directory", async () => {
    const home = await mkdtemp(join(tmpdir(), "pam-cfg-"));
    const dir = join(home, "elsewhere");
    await mkdir(dir);
    await writeFile(join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "w@x.com" } }));
    await writeFile(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "default@x.com" } }));
    const env = { CLAUDE_CONFIG_DIR: dir };
    const keychain = { read: async () => null, write: async () => { throw new Error("no keychain"); }, remove: async () => {} } as Keychain;
    const stores = createLoginStores({ home, platform: "linux", keychain, backupDir: join(home, "b"), user: "u", env });
    await stores.claude.write(blob);
    expect(JSON.parse(await readFile(join(dir, ".credentials.json"), "utf8")).claudeAiOauth.accessToken).toBe("a");
    expect(await readIdentity("claude", blob, { home, env })).toEqual({ email: "w@x.com" });
  });

  it("uses the suffixed keychain item on macOS when CLAUDE_CONFIG_DIR is set", async () => {
    const home = await mkdtemp(join(tmpdir(), "pam-cfg-"));
    const dir = join(home, "cfg");
    const items = new Map<string, string>();
    const keychain: Keychain = {
      read: async (service) => items.get(service) ?? null,
      accountOf: async () => null,
      write: async (service, _account, value) => void items.set(service, value),
      remove: async () => {},
    };
    const stores = createLoginStores({ home, platform: "darwin", keychain, backupDir: join(home, "b"), user: "u", env: { CLAUDE_CONFIG_DIR: dir } });
    await stores.claude.write(blob);
    expect([...items.keys()]).toEqual([`Claude Code-credentials-${hash8(dir)}`]);
    expect(await stores.claude.read()).toMatchObject(blob);
  });
});
