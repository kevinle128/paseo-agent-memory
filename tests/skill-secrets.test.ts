/** The content rules run on every file of a used skill, up to 5 MB, so their time must grow with the size only. */
import { describe, expect, it } from "vitest";
import { SECRET_PATTERNS, holdsSecret } from "../server/skill-secrets";

const fill = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
/**
 * Each size with a limit far above the measured time. A regex cannot be stopped while it runs, so the small size comes
 * first: a rule whose time grows with the square of the size fails there in seconds, and the large size never starts.
 */
const STEPS = [
  { size: 200_000, limitMs: 1_000 },
  { size: 5_000_000, limitMs: 5_000 },
];

/** For each rule, text that makes it start often and fail late. */
const WORST: Record<string, string[]> = {
  "private-key-block": ["-----BEGIN PRIVATE KEY-----", `-----BEGIN PRIVATE KEY-----${"a".repeat(39)} `, "-----BEGIN PRIVATE KEY"],
  sk: ["sk-", ".sk-aaaaaaaa"],
  ghp: ["ghp_", ".ghp_aaaaaaaa"],
  "github-pat": [`github_pat_${"a".repeat(40)}.`],
  glpat: [`glpat-${"a".repeat(19)}.`],
  slack: ["xoxb-", "-xoxb-"],
  "aws-access-key": [`AKIA${"A".repeat(15)}a`],
  "google-api-key": [`.AIza${"a".repeat(34)}.`],
  jwt: ["eyJ", "eyJaaaaaaaa.eyJaaaaaaaa."],
};

describe("the content rules on large text", () => {
  it("have a worst case for every rule", () => {
    expect(Object.keys(WORST).sort()).toEqual(SECRET_PATTERNS.map((rule) => rule.name).sort());
  });

  it.each(SECRET_PATTERNS.map((rule) => [rule.name, rule.pattern] as const))(
    "%s: scans 5 MB of its worst text in bounded time",
    (name, pattern) => {
      for (const { size, limitMs } of STEPS) {
        for (const unit of WORST[name]!) {
          const text = fill(unit, size);
          const start = performance.now();
          expect(pattern.test(text)).toBe(false);
          expect(performance.now() - start).toBeLessThan(limitMs);
        }
      }
    },
    60_000,
  );
});

describe("a Slack token", () => {
  // Built from parts, so that no scanner reads this file as a file with a real token.
  const made = ["xoxb", "1234567890", "madeUpValueOnly"].join("-");

  it("is found after a word and a hyphen", () => {
    expect(holdsSecret(`token-${made}`)).toBe(true);
  });

  it("is found with up to 200 letters and hyphens before its first digit", () => {
    expect(holdsSecret(["xoxb", `${"a".repeat(199)}-1234567890`].join("-"))).toBe(true);
  });
});
