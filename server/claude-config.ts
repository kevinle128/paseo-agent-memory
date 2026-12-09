import { createHash } from "node:crypto";
import { join } from "node:path";

export interface ClaudeConfig {
  /** The config directory Claude Code uses. */
  dir: string;
  /** Where the login lives when it is not in the keychain. */
  credentialsFile: string;
  /** The macOS keychain item: suffixed with a hash of the directory when CLAUDE_CONFIG_DIR is set. */
  keychainService: string;
  /** The file that names the logged-in account (`oauthAccount`). */
  identityFile: string;
}

/**
 * The one place that says where Claude Code keeps things, so the login and the identity of the account are always
 * read from the same config. With CLAUDE_CONFIG_DIR everything is under that directory and the keychain item name
 * carries the first 8 hex characters of the SHA-256 of its NFC-normalised path; without it, `~/.claude`, the plain
 * item name and `~/.claude.json`.
 */
export function claudeConfig({ home, env }: { home: string; env: NodeJS.ProcessEnv }): ClaudeConfig {
  const custom = env.CLAUDE_CONFIG_DIR;
  if (!custom) {
    const dir = join(home, ".claude");
    return {
      dir,
      credentialsFile: join(dir, ".credentials.json"),
      keychainService: "Claude Code-credentials",
      identityFile: join(home, ".claude.json"),
    };
  }
  return {
    dir: custom,
    credentialsFile: join(custom, ".credentials.json"),
    keychainService: `Claude Code-credentials-${createHash("sha256").update(custom.normalize("NFC")).digest("hex").slice(0, 8)}`,
    identityFile: join(custom, ".claude.json"),
  };
}
