import { z } from "zod";
import { InventoryHarnessId, InventorySource } from "./inventory";

/** Sidebar screen id. Tabs travel in `params.tab`. */
export const SKILL_HUB_SCREEN_ID = "skill-hub";

export const HubTab = z.enum(["home", "skills", "team", "review", "health"]);
export type HubTab = z.infer<typeof HubTab>;

/** Claude Code, Codex, Antigravity, Cursor, omp — the order the hub prints. */
export const HUB_HARNESS_ORDER = ["claude", "codex", "agy", "cursor", "omp"] as const;

export const HubBranchCode = z.enum([
  "auth_failed",
  "network",
  "server_unavailable",
  "bad_response",
  "unsupported",
]);
export type HubBranchCode = z.infer<typeof HubBranchCode>;

export const HubUsageOutcome = z.enum(["completed", "abandoned", "not_applied"]);
export type HubUsageOutcome = z.infer<typeof HubUsageOutcome>;

export const HubUsageEvent = z
  .object({
    skillName: z.string(),
    harness: InventoryHarnessId.optional(),
    source: InventorySource.optional(),
    usedAtMs: z.number().optional(),
    outcome: HubUsageOutcome.optional(),
    relativePath: z.string().optional(),
  })
  .strict();
export type HubUsageEvent = z.infer<typeof HubUsageEvent>;

export const HubCatalogItem = z
  .object({
    itemId: z.string(),
    teamId: z.string(),
    /** Name of the team, when the team list was readable. */
    teamName: z.string().optional(),
    kind: z.enum(["skill", "plugin"]),
    name: z.string(),
    description: z.string(),
    version: z.number(),
    updatedBy: z.string(),
    updatedAtMs: z.number(),
  })
  .strict();
export type HubCatalogItem = z.infer<typeof HubCatalogItem>;

export const HubManagedItem = z
  .object({
    kind: z.enum(["skill", "plugin"]),
    name: z.string(),
    teamId: z.string(),
    version: z.number(),
  })
  .strict();
export type HubManagedItem = z.infer<typeof HubManagedItem>;

const HubTeam = z
  .object({
    name: z.string(),
    role: z.string().optional(),
  })
  .strict();

export const SkillHubSnapshot = z.discriminatedUnion("state", [
  z.object({ state: z.literal("signed_out") }).strict(),
  z
    .object({
      state: z.literal("connected"),
      email: z.string().optional(),
      username: z.string(),
      teams: z.array(HubTeam),
      mcpEnabled: z.boolean(),
      harnesses: z.array(InventoryHarnessId),
      catalog: z.array(HubCatalogItem),
      catalogError: HubBranchCode.optional(),
      usage: z.array(HubUsageEvent),
      usageError: HubBranchCode.optional(),
      managed: z.array(HubManagedItem),
      managedError: HubBranchCode.optional(),
    })
    .strict(),
]);
export type SkillHubSnapshot = z.infer<typeof SkillHubSnapshot>;
