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

export const DetectedPlugins = z
  .object({
    plugins: z.array(DetectedPlugin),
    /** Cursor and Antigravity, when their plugin folder gave no row. */
    emptyTools: z.array(z.enum(["cursor", "agy"])),
  })
  .strict();
export type DetectedPlugins = z.infer<typeof DetectedPlugins>;
