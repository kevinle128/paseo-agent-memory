import { z } from "zod";
import { InventoryHarnessId, InventorySource } from "./inventory";
import type { TeamChangeErrorCode } from "./team-changes";

/** Sidebar screen id. Tabs travel in `params.tab`. */
export const SKILL_HUB_SCREEN_ID = "skill-hub";

export const HubTab = z.enum(["home", "skills", "team", "health"]);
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
    /** The note of the request behind this version. */
    note: z.string().optional(),
    /** The admin who approved the request behind this version. */
    approvedBy: z.string().optional(),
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
    /** The folder on this machine differs from the installed version. Sync leaves it alone. */
    local: z.literal("changed").optional(),
    /** Catalog hash of the files a request would send, set with `local`. */
    localHash: z.string().optional(),
    /** The team version that the tools run while the folder has changes. Left out when the app does not know it. */
    toolsVersion: z.number().optional(),
    /** The version an unchanged copy was updated from. */
    updatedFrom: z.number().optional(),
    /** Where the copy that the installed version replaced was saved. */
    backup: z.string().optional(),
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
  /** The plugin is installed in the tool, but the parts of it that start by themselves are not on there. */
  "plugin_hooks_off",
  /** Informational: a copy Agent-Memory did not install was removed and the team copy took its place. */
  "replaced_local_copy",
  /** The member's edits hold back a newer version that removes skills, so this machine still has them. */
  "removal_held",
]);
export type HubSyncIssueCode = z.infer<typeof HubSyncIssueCode>;

/** Why a claude or codex command failed, for the causes that the card can name. */
export const HubCommandFailure = z.discriminatedUnion("reason", [
  z.object({ reason: z.literal("spawn") }).strict(),
  z.object({ reason: z.literal("timeout") }).strict(),
  /** Codex cannot read its settings file. `file` is the file name, without a folder. */
  z.object({ reason: z.literal("settings"), file: z.string(), line: z.number().optional() }).strict(),
]);
export type HubCommandFailure = z.infer<typeof HubCommandFailure>;

export const HubSyncIssue = z
  .object({
    kind: z.enum(["skill", "plugin"]),
    name: z.string(),
    teamId: z.string(),
    code: HubSyncIssueCode,
    targetId: HubSyncTarget.optional(),
    /** With `removal_held`: the skills the newer version removes, sorted. */
    removedSkills: z.array(z.string()).optional(),
    /** With `claude_plugin_command_failed` or `codex_plugin_command_failed`: left out when the cause is not one of these. */
    cause: HubCommandFailure.optional(),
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

/** What the last pull could not merge, or not yet, into an edited plugin. `version` is the newer version. */
export const HubSyncMerge = z
  .object({
    name: z.string(),
    teamId: z.string(),
    version: z.number(),
    outcome: z.enum(["conflict", "waiting", "not_possible"]),
    /** With `conflict`: the files that both changed, none when the app cannot tell. With `not_possible`: the files of the code. */
    paths: z.array(z.string()).optional(),
    /** With `not_possible`. A type only: `team-changes` imports this module. */
    code: z.custom<TeamChangeErrorCode>((value) => typeof value === "string").optional(),
    /** With `not_possible`: where a saved copy stayed. */
    backup: z.string().optional(),
  })
  .strict();
export type HubSyncMerge = z.infer<typeof HubSyncMerge>;

/** The last pull of the team catalog for the signed-in user in this daemon. Absent until one has run. */
export const HubSyncReport = z
  .object({
    listFailed: z.boolean(),
    delivered: z.array(HubSyncDelivery),
    issues: z.array(HubSyncIssue),
    merges: z.array(HubSyncMerge).optional(),
  })
  .strict();
export type HubSyncReport = z.infer<typeof HubSyncReport>;

/** The id Core gives a team plugin request. */
export const TEAM_REQUEST_ID = /^tcreq-[0-9A-Za-z]{12}$/;
/** The longest reason an admin can give when rejecting a request. */
export const TEAM_REQUEST_REASON_MAX = 1000;

export const HubRequestStatus = z.enum(["pending", "approved", "rejected", "withdrawn", "stale", "expired"]);
export type HubRequestStatus = z.infer<typeof HubRequestStatus>;

/** A member's package that waits for, or has had, a decision of a team admin. */
export const HubRequest = z
  .object({
    requestId: z.string().regex(TEAM_REQUEST_ID),
    teamId: z.string(),
    teamName: z.string().optional(),
    name: z.string(),
    description: z.string(),
    fileCount: z.number(),
    totalBytes: z.number(),
    submittedBy: z.string(),
    submittedAtMs: z.number(),
    status: HubRequestStatus,
    /** The catalog version an approval published. */
    resultVersion: z.number().optional(),
    /** The reason an admin gave when rejecting, shown to the member. */
    rejectReason: z.string().optional(),
    /** The catalog version the package was built on. */
    baseVersion: z.number().optional(),
    contentHash: z.string().optional(),
    /** The note the submitter wrote. */
    note: z.string().optional(),
    decidedBy: z.string().optional(),
  })
  .strict();
export type HubRequest = z.infer<typeof HubRequest>;

export const HubRequests = z
  .object({
    /** Pending requests of the teams where the account is an admin. */
    review: z.array(HubRequest),
    /** Every request of the account, newest first. */
    mine: z.array(HubRequest),
  })
  .strict();
export type HubRequests = z.infer<typeof HubRequests>;

/** What an admin or the submitter does with one request. A reason is read for `reject` only. */
export const TeamRequestAct = z
  .object({
    action: z.enum(["approve", "reject", "withdraw"]),
    requestId: z.string().regex(TEAM_REQUEST_ID),
    reason: z.string().max(TEAM_REQUEST_REASON_MAX).optional(),
  })
  .strict();
export type TeamRequestAct = z.infer<typeof TeamRequestAct>;

export const TeamRequestErrorCode = z.enum([
  "signed_out",
  "auth_failed",
  "network",
  "server_unavailable",
  "bad_response",
  "server_outdated",
  "request_stale",
  "request_not_pending",
  "request_forbidden",
  "member_required",
  "rejected",
]);
export type TeamRequestErrorCode = z.infer<typeof TeamRequestErrorCode>;

export const TeamRequestResult = z.discriminatedUnion("state", [
  z.object({ state: z.literal("ok") }).strict(),
  z.object({ state: z.literal("error"), code: TeamRequestErrorCode }).strict(),
]);
export type TeamRequestResult = z.infer<typeof TeamRequestResult>;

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
      /** Absent when the list could not be read (see `requestsError`). */
      requests: HubRequests.optional(),
      requestsError: HubBranchCode.optional(),
    })
    .strict(),
]);
export type SkillHubSnapshot = z.infer<typeof SkillHubSnapshot>;
