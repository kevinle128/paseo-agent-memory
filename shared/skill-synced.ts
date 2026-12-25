/** What the screens of the used-skill sync read and change. Core field names are kept on the items. */
import { z } from "zod";
import { ChangeSet } from "./team-changes";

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
});
export type SyncedFolder = z.infer<typeof SyncedFolder>;

export const SyncedItem = z.object({
  /** Null for a folder with no copy. */
  skill_id: z.string().nullable(),
  name: z.string().nullable(),
  version: z.number().nullable(),
  stopped: z.object({ by: z.string(), at_ms: z.number() }).nullable(),
  folders: z.array(SyncedFolder),
  /** Set by the plugin on the two copies of a same-name pair of the own list: when version 1 was made. */
  first_at_ms: z.number().optional(),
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
  /** From `left` to `right`. */
  z.object({ state: z.literal("ok"), changes: ChangeSet }),
  z.object({ state: z.literal("error"), code: z.enum(["git_missing", "diff_failed", "not_owner", "read_failed"]) }),
]);
export type SyncedCompare = z.infer<typeof SyncedCompare>;
