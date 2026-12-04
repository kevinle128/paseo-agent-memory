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
    itemId: z.string().optional(),
    version: z.number(),
    skills: z.array(z.string()).optional(),
  })
  .strict();
export type HubManagedItem = z.infer<typeof HubManagedItem>;

export const HubSyncTarget = z.enum(["claude", "codex", "agy", "cursor"]);
export type HubSyncTarget = z.infer<typeof HubSyncTarget>;

/** Why a team item is not, or only partly, set up on this machine after the last sync. */
export const HubSyncIssueCode = z.enum([
  "package_rejected",
  "download_failed",
  "write_failed",
  "folder_taken",
  /** Two catalog items differ only in letter case, so they would share one folder. The other one is installed. */
  "name_conflict",
  "tool_folder_taken",
  "agy_cli_missing",
  "agy_plugin_command_failed",
  /** The claude or codex command was not found, or failed, so the plugin is not installed there (or not updated). */
  "claude_cli_missing",
  "claude_plugin_command_failed",
  "codex_cli_missing",
  "codex_plugin_command_failed",
  /** The plugin has hooks, commands or MCP servers but no `.codex-plugin/plugin.json`, so only its skills reach Codex. */
  "codex_manifest_missing",
  "cursor_plugin_copy_failed",
  /** Informational: a copy Agent-Memory did not install was removed and the team copy took its place. */
  "replaced_local_copy",
]);
export type HubSyncIssueCode = z.infer<typeof HubSyncIssueCode>;

export const HubSyncIssue = z
  .object({
    kind: z.enum(["skill", "plugin"]),
    name: z.string(),
    teamId: z.string(),
    code: HubSyncIssueCode,
    targetId: HubSyncTarget.optional(),
  })
  .strict();
export type HubSyncIssue = z.infer<typeof HubSyncIssue>;

/** A team item that the last pull left set up in one tool. */
export const HubSyncDelivery = z
  .object({
    kind: z.enum(["skill", "plugin"]),
    name: z.string(),
    teamId: z.string(),
    targetId: HubSyncTarget,
  })
  .strict();
export type HubSyncDelivery = z.infer<typeof HubSyncDelivery>;

/** The last pull of the team catalog for the signed-in user in this daemon. Absent until one has run. */
export const HubSyncReport = z
  .object({
    listFailed: z.boolean(),
    delivered: z.array(HubSyncDelivery),
    issues: z.array(HubSyncIssue),
  })
  .strict();
export type HubSyncReport = z.infer<typeof HubSyncReport>;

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
      /** Team plugins the signed-in account asked to install, whether or not a copy is on this machine yet. */
      requested: z.array(z.object({ teamId: z.string(), name: z.string() }).strict()).optional(),
      sync: HubSyncReport.optional(),
    })
    .strict(),
]);
export type SkillHubSnapshot = z.infer<typeof SkillHubSnapshot>;
