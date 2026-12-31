/** What the screens of the used-skill sync read and change. Core field names are kept on the items. */
import { z } from "zod";
import { SYNC_MAX_FILE_BYTES, SYNC_MAX_FILES } from "./skill-sync";
import { ChangeSet, MergeFile, TeamMergeAcceptInput } from "./team-changes";

/** Why a folder could not be sent, as Core names it. */
const SyncedReasonCode = z.enum(["not_found", "too_large", "too_many_files", "secret_found", "unreadable", "not_a_skill", "case_collision"]);

export const SyncedFolder = z.object({
  machine_id: z.string(),
  harness: z.string(),
  root_kind: z.string(),
  relative_path: z.string(),
  /** Oldest first. */
  folder_hashes: z.array(z.string()),
  synced_version: z.number().nullable(),
  /** False when the last inventory of the machine does not list the folder. */
  present: z.boolean(),
  reason: z.object({ code: SyncedReasonCode, path: z.string().nullable() }).nullable(),
  // An older server sends neither.
  machine_name: z.string().nullish(),
  synced_at_ms: z.number().nullish(),
  /** Set by the plugin on a same-name pair of the own list, for a user root: the real folder of this machine, else the default one. */
  skill_dir: z.string().optional(),
  /** Set by the plugin on a folder of this machine that is behind its copy and that a pull refuses as a link. */
  linked: z.boolean().optional(),
});
export type SyncedFolder = z.infer<typeof SyncedFolder>;

/** A version of a copy that a merge of two of its versions made. */
export const SyncedMergeRecord = z.object({ version: z.number(), from: z.tuple([z.number(), z.number()]) });
export type SyncedMergeRecord = z.infer<typeof SyncedMergeRecord>;

/**
 * True when a later version than `version` holds it by a merge, at or below `upTo`. A chain of merges starts with a
 * direct one, so the direct one is enough.
 */
export const mergedInto = (merges: readonly SyncedMergeRecord[] | undefined, version: number, upTo = Infinity): boolean =>
  (merges ?? []).some((merge) => merge.version > version && merge.version <= upTo && merge.from.includes(version));

export const SyncedItem = z.object({
  /** Null for a folder with no copy. */
  skill_id: z.string().nullable(),
  name: z.string().nullable(),
  version: z.number().nullable(),
  stopped: z.object({ by: z.string(), at_ms: z.number() }).nullable(),
  folders: z.array(SyncedFolder),
  /** Set by the plugin on the two copies of a same-name pair of the own list: when version 1 was made. */
  first_at_ms: z.number().optional(),
  /** Set by the plugin on a copy of the own list that has a folder behind its head: when the head was made. */
  head_at_ms: z.number().optional(),
  /** Set by the plugin on a copy of the own list that has a folder behind its head: the merges that the head holds. */
  merges: z.array(SyncedMergeRecord).optional(),
});
export type SyncedItem = z.infer<typeof SyncedItem>;

/**
 * The other copies that are a different skill of the same name: they share no content with `item` and are still active.
 * An active copy is one that an admin did not remove; another copy also needs a folder that is still on a machine.
 */
export function namesakes(item: SyncedItem, items: readonly SyncedItem[]): SyncedItem[] {
  if (item.skill_id === null || item.name === null || item.stopped) return [];
  const hashes = new Set(item.folders.flatMap((folder) => folder.folder_hashes));
  return items.filter(
    (other) =>
      other.skill_id !== null &&
      other.skill_id !== item.skill_id &&
      other.name === item.name &&
      !other.stopped &&
      other.folders.some((folder) => folder.present) &&
      !other.folders.some((folder) => folder.folder_hashes.some((hash) => hashes.has(hash))),
  );
}

/** Both folders went on from one content in different ways. */
export function divergedFrom(folder: SyncedFolder, other: SyncedFolder): boolean {
  const last = folder.folder_hashes.at(-1);
  const theirs = other.folder_hashes.at(-1);
  return (
    last !== undefined &&
    theirs !== undefined &&
    !folder.folder_hashes.includes(theirs) &&
    !other.folder_hashes.includes(last) &&
    folder.folder_hashes.some((hash) => other.folder_hashes.includes(hash))
  );
}

const Person = z.object({ userId: z.string(), username: z.string() });

/** `members` is filled only in a team where the person is admin. */
const SyncedTeam = z.object({
  teamId: z.string(),
  name: z.string(),
  isAdmin: z.boolean(),
  members: z.array(Person),
  /** The member list could not be read, so the team gives no people to choose. */
  failed: z.boolean().optional(),
});

export const SyncedPeople = z.discriminatedUnion("state", [
  z.object({ state: z.literal("signed_out") }),
  /** The teams cannot be read. The person is still known, so their own marks can be read. */
  z.object({ state: z.literal("failed"), self: Person }),
  z.object({ state: z.literal("connected"), self: Person, teams: z.array(SyncedTeam) }),
]);
export type SyncedPeople = z.infer<typeof SyncedPeople>;

/** One folder of this machine that the plugin has a mark for. */
const LocalMark = z.object({ teamId: z.string(), harness: z.string(), rootKind: z.string(), relativePath: z.string() });
export type LocalMark = z.infer<typeof LocalMark>;

/** One judged use of a skill behind a suggestion. Core field names are kept. */
const ImprovementUse = z.object({
  at_ms: z.number(),
  tool: z.string(),
  task: z.string(),
  goal: z.string(),
  follow: z.string(),
  /** The person corrected the agent in this use. */
  corrected: z.boolean(),
  step: z.string().nullable(),
  problem: z.string().nullable(),
  note: z.string().nullable(),
});
export type ImprovementUse = z.infer<typeof ImprovementUse>;

const improvement = {
  proposal_id: z.string(),
  skill_id: z.string(),
  name: z.string(),
  base_version: z.number(),
  /** True only for the owner of the copy. */
  can_decide: z.boolean(),
  reason: z.string(),
  kind: z.string(),
  numbers: z.object({ sessions: z.number(), uses: z.number(), judged: z.number() }),
  uses: z.array(ImprovementUse),
  good_uses: z.array(z.object({ at_ms: z.number(), tool: z.string(), task: z.string() })),
  protected_fields: z.array(z.string()),
};

/** A waiting suggestion as Core gives it, with the whole SKILL.md before and after. */
export const ImprovementRow = z.object({ ...improvement, old_content: z.string(), new_content: z.string() });
export type ImprovementRow = z.infer<typeof ImprovementRow>;

/** The suggestion as the screens get it: the change as a diff, so no file text goes to them or comes back. */
export const Improvement = z.object({ ...improvement, changes: ChangeSet.optional(), diff_error: z.enum(["git_missing", "diff_failed"]).optional() });
export type Improvement = z.infer<typeof Improvement>;

export const SyncedList = z.discriminatedUnion("state", [
  z.object({ state: z.literal("signed_out") }),
  /** The caller may not read this person in any team. */
  z.object({ state: z.literal("refused") }),
  z.object({
    state: z.literal("connected"),
    machineId: z.string(),
    /** The teams could not be read; the marks below still hold. */
    failed: z.boolean().optional(),
    teams: z.array(
      z.object({
        teamId: z.string(),
        name: z.string(),
        isAdmin: z.boolean(),
        /** Absent when the read of this team failed; `error` then says how. */
        items: z.array(SyncedItem).optional(),
        error: z.enum(["refused", "unavailable"]).optional(),
        /** The waiting suggestions for these copies; absent when there is none. */
        improvements: z.array(Improvement).optional(),
      }),
    ),
    /** Folders of this machine that still have to be sent, and folders that the server stopped. Own list only. */
    toSync: z.array(LocalMark),
    stopped: z.array(LocalMark),
  }),
]);
export type SyncedList = z.infer<typeof SyncedList>;

export const SyncedListInput = z.object({ ownerUserId: z.string().min(1).max(128) });
/** The limits of the server's own body. */
export const SyncedActionInput = z.object({ teamId: z.string().min(1).max(128), skillId: z.string().min(1).max(64) });

export const SyncedActionRefusal = z.enum(["not_admin", "shared_copy", "not_found", "not_a_copy", "failed"]);
export type SyncedActionRefusal = z.infer<typeof SyncedActionRefusal>;

export const SyncedAction = z.discriminatedUnion("ok", [z.object({ ok: z.literal(true) }), z.object({ ok: z.literal(false), reason: SyncedActionRefusal })]);
export type SyncedAction = z.infer<typeof SyncedAction>;

const CopyVersion = z.object({ skillId: z.string().min(1).max(64), version: z.number().int().positive() });
/** Two versions of synced copies of the person who is signed in; one copy twice, or two copies. */
export const SyncedCompareInput = z.object({ teamId: z.string().min(1).max(128), left: CopyVersion, right: CopyVersion });
export type SyncedCompareInput = z.infer<typeof SyncedCompareInput>;

export const SyncedCompare = z.discriminatedUnion("state", [
  /** From `left` to `right`. `base`: the last version that both lines of one copy had, when it is known. */
  z.object({ state: z.literal("ok"), changes: ChangeSet, base: z.number().nullish() }),
  z.object({ state: z.literal("error"), code: z.enum(["git_missing", "diff_failed", "not_owner", "read_failed"]) }),
]);
export type SyncedCompare = z.infer<typeof SyncedCompare>;

const TreeHash = z.string().regex(/^[0-9a-f]{64}$/);

/** The two lines of one copy to merge: `mine` is the version of a folder of this machine. */
export const SyncedMergeInput = z.object({
  teamId: z.string().min(1).max(128),
  skillId: z.string().min(1).max(64),
  mineVersion: z.number().int().positive(),
  otherVersion: z.number().int().positive(),
});
export type SyncedMergeInput = z.infer<typeof SyncedMergeInput>;

/** What the prepare saw, so that the preview and the push work on the same trees. */
const SyncedMergeSeen = z.object({
  baseVersion: z.number().int().positive(),
  expectedHeadVersion: z.number().int().positive(),
  treeHashes: z.object({ base: TreeHash, mine: TreeHash, other: TreeHash }),
});

/** The same input for the preview and the push: the push checks again what the preview showed. */
export const SyncedMergeAnswers = SyncedMergeInput.extend(SyncedMergeSeen.shape).extend({
  // A file of a synced skill can be larger than a file of a plugin.
  results: z.array(TeamMergeAcceptInput.shape.results.element.extend({ text: z.string().max(SYNC_MAX_FILE_BYTES * 2) })).max(SYNC_MAX_FILES * 4),
  takes: TeamMergeAcceptInput.shape.takes,
});
export type SyncedMergeAnswers = z.infer<typeof SyncedMergeAnswers>;

const SyncedMergeRefusal = z.object({
  state: z.literal("error"),
  /** `unknown`: the push got no answer, and the versions do not show that it arrived. */
  code: z.enum(["not_owner", "unsynced", "git_missing", "secret", "head_moved", "unresolved", "merge_failed", "read_failed", "unknown"]),
  paths: z.array(z.string()).optional(),
});
export type SyncedMergeRefusal = z.infer<typeof SyncedMergeRefusal>;

export const SyncedMergePrepare = z.discriminatedUnion("state", [
  /** `changes`: from my tree to the merged tree that the start texts give. */
  SyncedMergeSeen.extend({ state: z.literal("ok"), files: z.array(MergeFile), changes: ChangeSet }),
  SyncedMergeRefusal,
]);
export type SyncedMergePrepare = z.infer<typeof SyncedMergePrepare>;

export const SyncedMergePreview = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("ok"),
    /** From each side to the merged tree. */
    changes: z.object({ mine: ChangeSet, other: ChangeSet }),
    /** The version that a push gives: the head one when the merged files are those of the head. */
    resultVersion: z.number(),
    files: z.number(),
    bytes: z.number(),
  }),
  SyncedMergeRefusal,
]);
export type SyncedMergePreview = z.infer<typeof SyncedMergePreview>;

export const SyncedMergeAccept = z.discriminatedUnion("state", [z.object({ state: z.literal("ok"), version: z.number() }), SyncedMergeRefusal]);
export type SyncedMergeAccept = z.infer<typeof SyncedMergeAccept>;

/** One folder of this machine that a copy feeds, named as the list names it. */
export const SyncedFolderKey = z.object({ harness: z.string().max(64), rootKind: z.string().max(64), relativePath: z.string().max(1024) });
export type SyncedFolderKey = z.infer<typeof SyncedFolderKey>;

export const SyncedPullInput = SyncedActionInput.extend({ folder: SyncedFolderKey });
export type SyncedPullInput = z.infer<typeof SyncedPullInput>;

/** `pulledHash`: the folder as the pull left it; the way back checks that it is still so. */
export const SyncedRestoreInput = SyncedPullInput.extend({ pulledHash: TreeHash });
export type SyncedRestoreInput = z.infer<typeof SyncedRestoreInput>;

/** `write_failed`: the folder is as it was. `unknown`: it may not be. */
const PullRefusal = z.enum(["changed", "not_owner", "read_failed", "write_failed", "unknown"]);

export const SyncedPull = z.discriminatedUnion("state", [
  /** `backup` is relative to the data folder of the plugin. It is absent when nothing was written. */
  z.object({ state: z.literal("ok"), version: z.number(), backup: z.string().optional(), pulledHash: TreeHash }),
  /** `n`: the version that the folder had, for a folder that changed. */
  z.object({ state: z.literal("error"), code: PullRefusal, n: z.number().nullish() }),
]);
export type SyncedPull = z.infer<typeof SyncedPull>;

export const SyncedRestore = z.discriminatedUnion("state", [z.object({ state: z.literal("ok") }), z.object({ state: z.literal("error"), code: PullRefusal })]);
export type SyncedRestore = z.infer<typeof SyncedRestore>;

/** The ids only: the plugin reads the suggestion from the server again before it writes. */
export const ImprovementApplyInput = SyncedActionInput.extend({ proposalId: z.string().min(1).max(128) });
export type ImprovementApplyInput = z.infer<typeof ImprovementApplyInput>;

export const IMPROVEMENT_REASON_MAX = 1000;
export const ImprovementRejectInput = ImprovementApplyInput.extend({ reason: z.string().trim().min(1).max(IMPROVEMENT_REASON_MAX) });
export type ImprovementRejectInput = z.infer<typeof ImprovementRejectInput>;

export const ImprovementReject = z.object({ ok: z.boolean() });
export type ImprovementReject = z.infer<typeof ImprovementReject>;

/** `already`: the folder held the suggested text, so nothing was written. */
const ImprovementFolderResult = z.enum(["written", "already", "changed", "link", "missing", "read_only", "write_failed", "unknown"]);
export type ImprovementFolderResult = z.infer<typeof ImprovementFolderResult>;

export const ImprovementApply = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("ok"),
    /** `pulledHash`: a written folder as the approval left it, when the way back loses no edit; it checks that the folder is still so. */
    folders: z.array(z.object({ folder: SyncedFolderKey, result: ImprovementFolderResult, pulledHash: TreeHash.optional() })),
    /** The version that the server made of these folders; null while it does not have them. */
    version: z.number().nullable(),
  }),
  /**
   * `gone`: the suggestion does not wait any more. `not_here`: no folder of this machine has its version.
   * `not_sendable`: the sync would refuse the new text.
   */
  z.object({ state: z.literal("error"), code: z.enum(["gone", "not_here", "not_owner", "read_failed", "not_sendable"]) }),
]);
export type ImprovementApply = z.infer<typeof ImprovementApply>;
