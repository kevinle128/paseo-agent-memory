import { z } from "zod";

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
