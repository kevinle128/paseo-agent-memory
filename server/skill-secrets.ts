/**
 * What keeps a secret on the machine when a skill is copied. File names are judged by the publish walk;
 * these rules read the text of every file, whatever its name.
 */

/** Full-length tokens of known forms. A short sample such as `sk-...` or `ghp_xxxx` is not a token. */
export const SECRET_PATTERNS: readonly { name: string; pattern: RegExp }[] = [
  { name: "private-key-block", pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]{0,300}?[A-Za-z0-9+/]{40}/ },
  // The digit keeps a long hyphenated word, or a row of x, from counting.
  { name: "sk", pattern: /(?<![A-Za-z0-9_-])sk-(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]{20,}/ },
  { name: "ghp", pattern: /(?<![A-Za-z0-9])ghp_[A-Za-z0-9]{36}/ },
  { name: "github-pat", pattern: /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{60,}/ },
  { name: "glpat", pattern: /(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{20,}/ },
  // The look-ahead has a limit: a start after each "-" would else read the whole run again, in quadratic time.
  { name: "slack", pattern: /(?<![A-Za-z0-9])xox[abposr]-(?=[A-Za-z-]{0,200}[0-9])[A-Za-z0-9-]{20,}/ },
  { name: "aws-access-key", pattern: /(?<![A-Z0-9])AKIA[A-Z0-9]{16}(?![A-Z0-9])/ },
  { name: "google-api-key", pattern: /(?<![A-Za-z0-9_-])AIza[A-Za-z0-9_-]{35}/ },
  { name: "jwt", pattern: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}/ },
];

export const holdsSecret = (text: string): boolean => SECRET_PATTERNS.some(({ pattern }) => pattern.test(text));

/**
 * The same rules over the bytes of a file in any encoding. Every known token is ASCII, so it reads the same as
 * latin1, and without the zero bytes a UTF-16 file reads as its ASCII text.
 */
export const bytesHoldSecret = (bytes: Buffer): boolean => holdsSecret(bytes.toString("latin1").replaceAll("\0", ""));

/** Files with stored logins that the publish walk does not know by name. They are left out of a copy. */
export const isLoginFile = (path: string): boolean => /(^|\/)(\.git-credentials|\.pgpass)$/i.test(path);
