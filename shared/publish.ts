import { z } from "zod";

// The team catalog holds plugins only. "skill" stays in the schema so an older client gets `plugins_only`, not a parse error.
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
// A first upload goes as one zip, in parts, so that each call fits the time limits on a slow upload line.
/** Characters of the zip's base64 text in one part. */
export const PUBLISH_PART_CHARS = 256 * 1024;
/** How often one part is sent before the send stops. */
export const PUBLISH_PART_TRIES = 3;
/** The timer of the call that sends one part, and of the submit after the parts: under the 60 s of one hub call. */
export const PUBLISH_STEP_TIMEOUT_MS = 50_000;

/** `<name>@<marketplace>` as Claude Code writes it in installed_plugins.json. */
export const CLAUDE_PLUGIN_KEY = /^[^@/\\\s]{1,128}@[^@/\\\s]{1,128}$/u;

// A name Codex gives. It goes into a command line, so it is never a path and never reads as a flag.
const CodexName = z.string().regex(/^[^-@/\\\s][^@/\\\s]{0,127}$/u);
// The folder name of one entry of a tool's plugin folder: never a path and never a way up.
const PluginSlot = z.string().regex(/^(?!.*\.\.)[^/\\]{1,255}$/u);

/**
 * A plugin found on this machine, or an installed skill added to a team plugin: the server reads it, the
 * client never sends file bytes or a path. A Claude plugin is named by key, a Codex plugin by marketplace
 * and name, a Cursor or Antigravity plugin by tool and slot, and a team plugin by team and name.
 */
export const PublishSource = z.union([
  z.object({ claudePlugin: z.string().regex(CLAUDE_PLUGIN_KEY) }).strict(),
  z.object({ codexMarketplace: CodexName, codexPlugin: CodexName }).strict(),
  z.object({ tool: z.enum(["cursor", "agy"]), slot: PluginSlot }).strict(),
  z
    .object({
      skillName: z.string().min(1).max(128),
      teamPlugin: z.string().min(1).max(128),
      teamId: z.string().min(1).max(128),
    })
    .strict(),
]);
export type PublishSource = z.infer<typeof PublishSource>;

export const PublishSkipReason = z.enum(["secret", "too_large", "git", "dependencies", "symlink", "system"]);
export type PublishSkipReason = z.infer<typeof PublishSkipReason>;

export const PublishErrorCode = z.enum([
  "signed_out",
  "not_found",
  "not_a_folder",
  "not_a_skill",
  "not_a_plugin",
  "too_many_files",
  "too_large",
  "case_collision",
  "changed",
  "ambiguous_skill",
  "plugins_only",
  "team_copy_missing",
  "team_copy_outdated",
  "replace_not_confirmed",
  "team_copy_modified",
  "server_outdated",
  "request_stale",
  "request_limit",
  "member_required",
  "unreadable",
  "no_team",
  "team_unknown",
  "name_invalid",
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

export const PublishPreviewInput = z
  .object({
    kind: PublishKind,
    source: PublishSource,
    /** The files still ticked, so the replacement summary and its token describe what will be sent. */
    includePaths: z.array(z.string().max(512)).max(2000).optional(),
  })
  .strict();
export type PublishPreviewInput = z.infer<typeof PublishPreviewInput>;

/** Another tool on this machine holds a plugin of the same name whose files are not the ones previewed. */
export const PublishOtherCopy = z
  .object({
    tool: z.enum(["agy", "cursor"]),
    /** The folder of that copy, with the home directory shown as `~`. Its last part is the slot that names it as a source. */
    folder: z.string(),
    /** Files whose content differs, plus files the previewed folder has and that copy lacks. */
    differ: z.number(),
    /** Files only that copy has. */
    onlyThere: z.number(),
    /** Agent-Memory installed that copy from the team catalog, and it was changed since or is another version. */
    managed: z.boolean(),
  })
  .strict();
export type PublishOtherCopy = z.infer<typeof PublishOtherCopy>;

/**
 * What adding a skill does to the skill folder of the same name already in the team plugin, by path inside
 * it, for the files that are sent. `token` is a hash of exactly those files: the publish must return it.
 */
export const PublishSkillChange = z
  .object({ added: z.array(z.string()), changed: z.array(z.string()), removed: z.array(z.string()), token: z.string() })
  .strict();
export type PublishSkillChange = z.infer<typeof PublishSkillChange>;

export const PublishPreview = z.discriminatedUnion("state", [
  z
    .object({
      state: z.literal("ok"),
      /** The folder that was read, with the home directory shown as `~`. Empty for a source that must not carry one. */
      folder: z.string(),
      files: z.array(PublishFile),
      sentBytes: z.number(),
      defaultName: z.string(),
      /** The team plugin's existing description when adding a skill to it, up to 4096 chars with line breaks kept. */
      defaultDescription: z.string().max(4096).optional(),
      teams: z.array(PublishTeam),
      otherCopies: z.array(PublishOtherCopy).optional(),
      /** Set when the team plugin already has a skill with this name: publishing needs its `token` as `confirmReplace`. */
      replacedSkill: PublishSkillChange.optional(),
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
    /** The `token` of the replacement summary the user confirmed. */
    confirmReplace: z.string().max(128).optional(),
  })
  .strict();
export type PublishInput = z.infer<typeof PublishInput>;

export const PublishResult = z.discriminatedUnion("state", [
  /** The package is waiting for a team admin. Nothing is live yet. */
  z
    .object({
      state: z.literal("requested"),
      fileCount: z.number(),
      /** `kept_pending`: the user's own copy stays until the request is approved and the team copy is installed here. */
      personalCopy: z.enum(["kept_pending", "kept_project"]).optional(),
    })
    .strict(),
  z.object({ state: z.literal("error"), code: PublishErrorCode }).strict(),
]);
export type PublishResult = z.infer<typeof PublishResult>;

const PublishFailed = z.object({ state: z.literal("error"), code: PublishErrorCode }).strict();

/** `whole`: the team has this plugin already, so the package goes in one call as before. */
export const PublishUploadStart = z.union([
  z.object({ handle: z.string(), total: z.number().int().positive() }).strict(),
  z.object({ whole: z.literal(true) }).strict(),
  PublishFailed,
]);
export type PublishUploadStart = z.infer<typeof PublishUploadStart>;

/** `handle` names the state that one `start` made in the daemon. It is not the upload id of the server. */
export const PublishUploadRef = z.object({ handle: z.string().min(1).max(128) }).strict();
export type PublishUploadRef = z.infer<typeof PublishUploadRef>;

export const PublishUploadPartInput = PublishUploadRef.extend({ index: z.number().int().nonnegative() });
export type PublishUploadPartInput = z.infer<typeof PublishUploadPartInput>;

/** `have`: the parts the server holds. `outdated`: the server takes no parts. */
export const PublishUploadProbe = z.union([
  z.object({ have: z.array(z.number().int().nonnegative()) }).strict(),
  z.object({ outdated: z.literal(true) }).strict(),
  PublishFailed,
]);
export type PublishUploadProbe = z.infer<typeof PublishUploadProbe>;

export const PublishUploadPart = z.union([z.object({ sent: z.number().int().nonnegative() }).strict(), PublishFailed]);
export type PublishUploadPart = z.infer<typeof PublishUploadPart>;

/** `missing`: parts to send again before the submit. `restart`: the upload starts again from its first part. */
export const PublishUploadFinish = z.union([
  PublishResult,
  z.object({ missing: z.array(z.number().int().nonnegative()).min(1) }).strict(),
  z.object({ restart: z.literal(true) }).strict(),
]);
export type PublishUploadFinish = z.infer<typeof PublishUploadFinish>;
