import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { HarnessId } from "./harness";
import { LocalInventoryView } from "./inventory";
import { CodexRepairInput, CodexRepairResult, DetectedPlugins, InstalledPlugins } from "./plugins";
import {
  PublishInput,
  PublishPreview,
  PublishPreviewInput,
  PublishResult,
  PublishUploadFinish,
  PublishUploadPart,
  PublishUploadPartInput,
  PublishUploadProbe,
  PublishUploadRef,
  PublishUploadStart,
} from "./publish";
import { CopyActionResult, CopyChoice, SkillCopiesState, TeamSkillsResult } from "./skill-copies";
import { SkillHubSnapshot, TeamRequestAct, TeamRequestResult } from "./skill-hub";
import {
  SyncedAction,
  SyncedActionInput,
  SyncedCompare,
  SyncedCompareInput,
  SyncedList,
  SyncedListInput,
  SyncedMergeAccept,
  SyncedMergeAnswers,
  SyncedMergeInput,
  SyncedMergePrepare,
  SyncedMergePreview,
  SyncedPeople,
  SyncedPull,
  SyncedPullInput,
  SyncedRestore,
  SyncedRestoreInput,
  ImprovementApply,
  ImprovementApplyInput,
  ImprovementReject,
  ImprovementRejectInput,
} from "./skill-synced";
import { AccountStatus } from "./status";
import { TeamChangesInput, TeamChangesResult, TeamDiscardInput, TeamDiscardResult, TeamHistoryInput, TeamHistoryResult, TeamMergeAcceptInput, TeamMergeAcceptResult, TeamMergePrepareInput, TeamMergePrepareResult, TeamMergePreviewInput, TeamMergePreviewResult, TeamSendInput, TeamSendResult } from "./team-changes";

const empty = z.object({});

export const statusRpc = defineRpc({ name: "account.status", input: empty, output: AccountStatus });
export const pollRpc = defineRpc({ name: "account.poll", input: empty, output: AccountStatus });
export const loginRpc = defineRpc({ name: "account.login", input: empty, output: AccountStatus });
/** Login with the personal Core user_key an admin issued. The key is used for one call and never stored. */
export const loginKeyRpc = defineRpc({
  name: "account.login-key",
  input: z.object({ userKey: z.string().min(1).max(1024) }),
  output: AccountStatus,
});
/** The key this device was issued, for the copy button. Null when no key is stored for the current server. */
export const copyKeyRpc = defineRpc({
  name: "account.copy-key",
  input: empty,
  output: z.object({ key: z.string().nullable() }),
});
export const logoutRpc = defineRpc({
  name: "account.logout",
  input: z.object({ force: z.boolean().optional() }),
  output: AccountStatus,
});
export const installHookRpc = defineRpc({
  name: "account.install-hook",
  input: z.object({ id: HarnessId }),
  output: z.object({ accepted: z.boolean(), status: AccountStatus }),
});
export const inventoryListRpc = defineRpc({
  name: "inventory.list",
  input: empty,
  output: LocalInventoryView,
});
export const inventoryRescanRpc = defineRpc({
  name: "inventory.rescan",
  input: empty,
  output: LocalInventoryView,
});
export const skillPublishPreviewRpc = defineRpc({
  name: "skill.publish-preview",
  input: PublishPreviewInput,
  output: PublishPreview,
});
export const skillPublishRpc = defineRpc({
  name: "skill.publish",
  input: PublishInput,
  output: PublishResult,
});
// A first upload in parts: the hub calls one step at a time, so that each call ends inside the limit of one hub call.
export const publishUploadStartRpc = defineRpc({ name: "publish.upload.start", input: PublishInput, output: PublishUploadStart });
export const publishUploadProbeRpc = defineRpc({ name: "publish.upload.probe", input: PublishUploadRef, output: PublishUploadProbe });
export const publishUploadPartRpc = defineRpc({ name: "publish.upload.part", input: PublishUploadPartInput, output: PublishUploadPart });
export const publishUploadFinishRpc = defineRpc({ name: "publish.upload.finish", input: PublishUploadRef, output: PublishUploadFinish });
export const publishUploadCancelRpc = defineRpc({ name: "publish.upload.cancel", input: PublishUploadRef, output: empty });
export const skillHubRpc = defineRpc({
  name: "skill.hub",
  input: empty,
  output: SkillHubSnapshot,
});
/**
 * The team catalog sync and the install into each tool, without the workspace scan that Rescan runs. It runs even
 * when nothing changed, so a copy that was changed by hand is repaired. After a publish it installs the new version.
 */
export const teamPullRpc = defineRpc({
  name: "team.pull",
  input: empty,
  output: z.object({ ok: z.boolean() }),
});
/** One team plugin on one team: the member presses Install or Uninstall on its card. */
const TeamPlugin = z.object({ teamId: z.string().min(1).max(128), name: z.string().min(1).max(128) }).strict();
/**
 * The result of Install or Uninstall. `ok` only when every tool that can take the plugin reached the asked state;
 * otherwise `problems` says what did not (`targetId`: the tool, `teamId`: the team that holds the name).
 */
const TeamChange = z.object({
  ok: z.boolean(),
  problems: z.array(
    z.object({
      code: z.enum(["not_signed_in", "name_taken", "not_in_catalog", "still_in_catalog", "tool_not_done", "link_retained", "failed"]),
      targetId: z.enum(["claude", "codex", "agy", "cursor"]).optional(),
      teamId: z.string().optional(),
    }),
  ),
});
export type TeamChangeResult = z.infer<typeof TeamChange>;
/** The member asks for this plugin on this machine: it is installed in every tool, then kept up to date. */
export const teamInstallRpc = defineRpc({
  name: "team.install",
  input: TeamPlugin,
  output: TeamChange,
});
/** The plugin is removed from every tool and from ~/.agent-memory, and is not installed again until Install. */
export const teamUninstallRpc = defineRpc({
  name: "team.uninstall",
  input: TeamPlugin,
  output: TeamChange,
});
/** An admin approves or rejects a member's request, or the member withdraws it. */
export const teamRequestRpc = defineRpc({
  name: "team.request",
  input: TeamRequestAct,
  output: TeamRequestResult,
});
/** The files of a team plugin that differ from the version they are compared with, as a git-style change set. */
export const teamChangesRpc = defineRpc({ name: "team.changes", input: TeamChangesInput, output: TeamChangesResult });
/** The member sends the changed copy on this machine to the team admins as a request. */
export const teamSendRpc = defineRpc({ name: "team.send", input: TeamSendInput, output: TeamSendResult });
/** The copy on this machine goes back to the version on the server. */
export const teamDiscardRpc = defineRpc({ name: "team.discard", input: TeamDiscardInput, output: TeamDiscardResult });
/** The kept versions of a team plugin, newest first, with who changed what. */
export const teamHistoryRpc = defineRpc({ name: "team.history", input: TeamHistoryInput, output: TeamHistoryResult });
/** What merging the copy on this machine into the server version gives: the files that merge on their own and the conflicts. */
export const teamMergePrepareRpc = defineRpc({ name: "team.merge.prepare", input: TeamMergePrepareInput, output: TeamMergePrepareResult });
/** The changes the merge the member resolved would make to the copy; nothing is written or sent. */
export const teamMergePreviewRpc = defineRpc({ name: "team.merge.preview", input: TeamMergePreviewInput, output: TeamMergePreviewResult });
/** Writes the merge the member resolved; the copy is then based on the server version. */
export const teamMergeAcceptRpc = defineRpc({ name: "team.merge.accept", input: TeamMergeAcceptInput, output: TeamMergeAcceptResult });
export const pluginsInstalledRpc = defineRpc({
  name: "plugins.installed",
  input: empty,
  output: InstalledPlugins,
});
/** The plugins of every tool on this machine that the upload form offers. */
export const pluginsDetectedRpc = defineRpc({ name: "plugins.detected", input: empty, output: DetectedPlugins });
/** Runs the repair that the member confirmed on a broken Codex plugin source. */
export const codexSourceRepairRpc = defineRpc({ name: "codex.sources.repair", input: CodexRepairInput, output: CodexRepairResult });

/** Whether the OS watchdog gave up restarting this plugin (3 reloads in 5 minutes); the Account screen shows it. */
export const watchdogRpc = defineRpc({ name: "account.watchdog", input: empty, output: z.object({ gaveUpAt: z.number().optional() }) });

const SwitchTool = z.enum(["claude", "codex", "agy"]);
/** The account each tool uses on this machine. */
export const accountsRpc = defineRpc({
  name: "account.accounts",
  input: empty,
  output: z.object({
    accounts: z.partialRecord(SwitchTool, z.object({ email: z.string() })),
    /** Whether each tool goes through the local recorder, and why not when it does not (a tool that is not installed is not a failure). */
    recorder: z
      .object({ healthy: z.boolean().nullable(), recoveryFailed: z.boolean().optional(), tools: z.partialRecord(SwitchTool, z.object({ proxied: z.boolean(), reason: z.string().optional() })) })
      .optional(),
    /** What the user is told about a tool: no other account to use, or running sessions to restart after a move. */
    notices: z
      .array(z.object({ tool: SwitchTool, kind: z.enum(["no-account", "restart"]), reason: z.enum(["refused", "exhausted", "none_usable", "offline"]).optional(), email: z.string().optional() }))
      .optional(),
  }),
});
/** The same move as `/sub <email>`. */
export const switchAccountRpc = defineRpc({
  name: "account.switch",
  input: z.object({ tool: SwitchTool, email: z.string().max(320) }),
  output: z.object({ ok: z.boolean(), reason: z.string().optional(), email: z.string().optional() }),
});

export const teamSkillsRpc = defineRpc({ name: "skills.team", input: empty, output: TeamSkillsResult });
export const skillCopyRpc = defineRpc({
  name: "skills.copy",
  input: z.object({ inventoryId: z.number().int().positive() }),
  output: CopyActionResult,
});
/** `refresh` asks the server first; without it the answer is what the plugin already knows. */
export const skillCopiesRpc = defineRpc({
  name: "skills.copies",
  input: z.object({ refresh: z.boolean().optional() }),
  output: SkillCopiesState,
});
export const skillCopyResolveRpc = defineRpc({
  name: "skills.copy.resolve",
  input: z.object({ copyId: z.string().min(1).max(64), choice: CopyChoice }),
  output: CopyActionResult,
});
/** The Inbox was opened: the notices shown there are seen on this machine. */
export const skillCopiesSeenRpc = defineRpc({ name: "skills.copies.seen", input: empty, output: SkillCopiesState });

/** The people whose synced skills the caller may read. */
export const skillsSyncedPeopleRpc = defineRpc({ name: "skills.synced.people", input: empty, output: SyncedPeople });
export const skillsSyncedListRpc = defineRpc({ name: "skills.synced.list", input: SyncedListInput, output: SyncedList });
/** A team admin removes the copy on the server; the files on the machines stay. */
export const skillsSyncedStopRpc = defineRpc({ name: "skills.synced.stop", input: SyncedActionInput, output: SyncedAction });
export const skillsSyncedAllowRpc = defineRpc({ name: "skills.synced.allow", input: SyncedActionInput, output: SyncedAction });
/** The owner reads what differs between two synced versions; nothing is written. */
export const skillsSyncedCompareRpc = defineRpc({ name: "skills.synced.compare", input: SyncedCompareInput, output: SyncedCompare });
/** The owner merges two lines of one copy by hand; the preview writes and sends nothing, the accept pushes one new version. */
export const skillsSyncedMergePrepareRpc = defineRpc({ name: "skills.synced.merge.prepare", input: SyncedMergeInput, output: SyncedMergePrepare });
export const skillsSyncedMergePreviewRpc = defineRpc({ name: "skills.synced.merge.preview", input: SyncedMergeAnswers, output: SyncedMergePreview });
export const skillsSyncedMergeAcceptRpc = defineRpc({ name: "skills.synced.merge.accept", input: SyncedMergeAnswers, output: SyncedMergeAccept });
/** The owner replaces one folder of this machine with the newest version, with a backup, and can go back. */
export const skillsImprovementApplyRpc = defineRpc({ name: "skills.improvements.apply", input: ImprovementApplyInput, output: ImprovementApply });
export const skillsImprovementRejectRpc = defineRpc({ name: "skills.improvements.reject", input: ImprovementRejectInput, output: ImprovementReject });
export const skillsSyncedPullRpc = defineRpc({ name: "skills.synced.pull", input: SyncedPullInput, output: SyncedPull });
export const skillsSyncedRestoreRpc = defineRpc({ name: "skills.synced.restore", input: SyncedRestoreInput, output: SyncedRestore });
