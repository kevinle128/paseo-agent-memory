import { z } from "zod";

export const PublishKind = z.enum(["skill", "plugin"]);
export type PublishKind = z.infer<typeof PublishKind>;

// Core refuses a request body over MEMORY_MAX_BODY_BYTES with 413 (default 1 MiB, 16 MiB once the
// server was raised). A binary file grows by a third as base64, so 10 MB of files plus the JSON around
// them stays under 16 MiB. These limits depend on that Core value: lower them again if Core is lowered.
/** Files above this size are never sent. */
export const PUBLISH_MAX_FILE_BYTES = 500_000;
/** Total bytes of the files that are sent. */
export const PUBLISH_MAX_TOTAL_BYTES = 10_000_000;
/** Number of files that are sent. */
export const PUBLISH_MAX_FILES = 1000;
/** A package of this size takes longer than the default request timeout. */
export const PUBLISH_UPSERT_TIMEOUT_MS = 60_000;

/** `<name>@<marketplace>` as Claude Code writes it in installed_plugins.json. */
export const CLAUDE_PLUGIN_KEY = /^[^@/\\\s]{1,128}@[^@/\\\s]{1,128}$/u;

/**
 * The folder, an installed skill, or a plugin Claude Code installed: the server reads it, the client
 * never sends file bytes. A Claude plugin is named by key only, so the client never sends its path.
 */
export const PublishSource = z.union([
  z.object({ path: z.string().min(1).max(4096) }).strict(),
  z.object({ skillName: z.string().min(1).max(128) }).strict(),
  z.object({ claudePlugin: z.string().regex(CLAUDE_PLUGIN_KEY) }).strict(),
]);
export type PublishSource = z.infer<typeof PublishSource>;

export const PublishSkipReason = z.enum(["secret", "too_large", "git", "dependencies", "symlink", "system"]);
export type PublishSkipReason = z.infer<typeof PublishSkipReason>;

export const PublishErrorCode = z.enum([
  "signed_out",
  "not_found",
  "not_a_folder",
  "zip_unsupported",
  "not_a_skill",
  "not_a_plugin",
  "too_many_files",
  "too_large",
  "changed",
  "ambiguous_skill",
  "unreadable",
  "no_team",
  "team_unknown",
  "name_invalid",
  "forbidden",
  "rejected",
  "auth_failed",
  "network",
  "server_unavailable",
  "bad_response",
]);
export type PublishErrorCode = z.infer<typeof PublishErrorCode>;

export const PublishFile = z
  .object({
    path: z.string(),
    bytes: z.number(),
    skipped: PublishSkipReason.optional(),
  })
  .strict();
export type PublishFile = z.infer<typeof PublishFile>;

export const PublishTeam = z.object({ teamId: z.string().min(1).max(128), name: z.string().max(128) }).strict();
export type PublishTeam = z.infer<typeof PublishTeam>;

export const PublishPreviewInput = z.object({ kind: PublishKind, source: PublishSource }).strict();
export type PublishPreviewInput = z.infer<typeof PublishPreviewInput>;

export const PublishPreview = z.discriminatedUnion("state", [
  z
    .object({
      state: z.literal("ok"),
      /** The folder that was read, with the home directory shown as `~`. */
      folder: z.string(),
      files: z.array(PublishFile),
      sentBytes: z.number(),
      defaultName: z.string(),
      teams: z.array(PublishTeam),
    })
    .strict(),
  z.object({ state: z.literal("error"), code: PublishErrorCode }).strict(),
]);
export type PublishPreview = z.infer<typeof PublishPreview>;

export const PublishInput = z
  .object({
    kind: PublishKind,
    source: PublishSource,
    name: z.string().min(1).max(128),
    description: z.string().max(4096).optional(),
    teamId: z.string().min(1).max(128),
    /** Every file the preview offered. The folder must hold no other sendable file when it is published. */
    reviewedPaths: z.array(z.string().max(512)).max(2000),
    /** The files the admin left ticked. It can only narrow what the server finds on disk. */
    includePaths: z.array(z.string().max(512)).max(2000),
  })
  .strict();
export type PublishInput = z.infer<typeof PublishInput>;

export const PublishResult = z.discriminatedUnion("state", [
  z.object({ state: z.literal("ok"), version: z.number(), fileCount: z.number(), unchanged: z.boolean() }).strict(),
  z.object({ state: z.literal("error"), code: PublishErrorCode }).strict(),
]);
export type PublishResult = z.infer<typeof PublishResult>;
