import { z } from "zod";
import { PublishSource } from "./publish";

/** One plugin Claude Code installed on this machine. Nothing in it names a folder on disk. */
export const InstalledPlugin = z
  .object({
    /** `<name>@<marketplace>`: the only handle the client sends back to publish it. */
    key: z.string(),
    name: z.string(),
    version: z.string(),
    skillCount: z.number(),
    hasManifest: z.boolean(),
    sizeBytes: z.number(),
    fileCount: z.number(),
    /** Over the upload limits, so Publish stays off. */
    tooLarge: z.boolean(),
    skills: z.array(z.object({ name: z.string(), description: z.string() }).strict()),
  })
  .strict();
export type InstalledPlugin = z.infer<typeof InstalledPlugin>;

export const InstalledPlugins = z.object({ plugins: z.array(InstalledPlugin) }).strict();
export type InstalledPlugins = z.infer<typeof InstalledPlugins>;

/** Where a plugin came from, in a form that is safe to show: never a folder, never an address with a login part. */
export const PluginSource = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("github"), repo: z.string() }).strict(),
  z.object({ kind: z.literal("marketplace"), name: z.string() }).strict(),
  z.object({ kind: z.literal("local") }).strict(),
  z.object({ kind: z.literal("team") }).strict(),
]);
export type PluginSource = z.infer<typeof PluginSource>;

/** Why a row cannot be chosen. */
export const PluginBlock = z.discriminatedUnion("reason", [
  z.object({ reason: z.literal("no_folder") }).strict(),
  z.object({ reason: z.literal("folder_missing") }).strict(),
  z.object({ reason: z.literal("outside_marketplace") }).strict(),
  z.object({ reason: z.literal("version_differs"), marketplaceVersion: z.string(), installedVersion: z.string() }).strict(),
]);
export type PluginBlock = z.infer<typeof PluginBlock>;

/** One plugin in one tool on this machine, as the upload form lists it. */
export const DetectedPlugin = z
  .object({
    tool: z.enum(["claude", "codex", "cursor", "agy"]),
    name: z.string(),
    /** Empty when the tool gives none. */
    version: z.string(),
    /** Null when the source cannot be read. */
    source: PluginSource.nullable(),
    /** What the client sends back to upload this row. Left out when the row cannot be chosen. */
    choice: PublishSource.optional(),
    blocked: PluginBlock.optional(),
  })
  .strict();
export type DetectedPlugin = z.infer<typeof DetectedPlugin>;

/** What the person can do to a broken Codex source. */
export const CodexRepair = z.enum(["remove", "upgrade", "register"]);
export type CodexRepair = z.infer<typeof CodexRepair>;

/** A Codex marketplace whose plugins cannot be listed. A folder in the home folder starts with `~`. */
export const CodexSourceProblem = z
  .object({
    /** The name Codex knows it by. For the marketplace file of the home folder, the path of that file. */
    name: z.string(),
    kind: z.enum(["local", "git", "home", "team"]),
    cause: z.enum(["folder", "invalid_json", "wrong_shape", "permission", "no_address", "unknown"]),
    /** The folder or file that Codex names. */
    place: z.string().optional(),
    /** The field that the marketplace file does not have. */
    detail: z.string().optional(),
    /** The folder of the source, which a removal keeps. For git it is the copy, which a removal deletes. */
    folder: z.string().optional(),
    /** The plugins installed from this source. */
    plugins: z.array(z.string()).optional(),
    actions: z.array(CodexRepair),
  })
  .strict();
export type CodexSourceProblem = z.infer<typeof CodexSourceProblem>;

/** Why no Codex plugin can be listed: the settings file, the command itself, or every source is broken. */
export const CodexUnavailable = z.discriminatedUnion("reason", [
  z.object({ reason: z.literal("settings"), place: z.string(), line: z.number().optional() }).strict(),
  z.object({ reason: z.literal("command") }).strict(),
  z.object({ reason: z.literal("sources") }).strict(),
]);
export type CodexUnavailable = z.infer<typeof CodexUnavailable>;

export const CodexRepairInput = z.object({ action: CodexRepair, name: z.string() }).strict();

/** `refused`: the source is not in the state this action is for. `unregistered`: the team source was removed and not added. */
export const CodexRepairResult = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true) }).strict(),
  z.object({ ok: z.literal(false), code: z.enum(["refused", "failed", "unreachable", "unregistered"]) }).strict(),
]);
export type CodexRepairResult = z.infer<typeof CodexRepairResult>;

export const DetectedPlugins = z
  .object({
    plugins: z.array(DetectedPlugin),
    /** Cursor and Antigravity, when their plugin folder gave no row. */
    emptyTools: z.array(z.enum(["cursor", "agy"])),
    codexSources: z.array(CodexSourceProblem).optional(),
    codexUnavailable: CodexUnavailable.optional(),
  })
  .strict();
export type DetectedPlugins = z.infer<typeof DetectedPlugins>;
