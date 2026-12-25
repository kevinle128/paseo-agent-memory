/** What the screens of the used-skill sync read and change. Core field names are kept on the items. */
import { z } from "zod";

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
});
export type SyncedFolder = z.infer<typeof SyncedFolder>;

export const SyncedItem = z.object({
  /** Null for a folder with no copy. */
  skill_id: z.string().nullable(),
  name: z.string().nullable(),
  version: z.number().nullable(),
  stopped: z.object({ by: z.string(), at_ms: z.number() }).nullable(),
  folders: z.array(SyncedFolder),
});
export type SyncedItem = z.infer<typeof SyncedItem>;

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
