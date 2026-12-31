import { z } from "zod";
import { PUBLISH_MAX_FILE_BYTES, PUBLISH_MAX_FILES } from "./publish";
import { TeamRequestErrorCode } from "./skill-hub";

export const ChangeStatus = z.enum(["A", "M", "D"]);
export type ChangeStatus = z.infer<typeof ChangeStatus>;

export const ChangeLine = z
  .object({
    kind: z.enum(["context", "add", "del"]),
    oldNo: z.number().optional(),
    newNo: z.number().optional(),
    text: z.string(),
  })
  .strict();
export type ChangeLine = z.infer<typeof ChangeLine>;

export const ChangeHunk = z
  .object({
    oldStart: z.number(),
    oldLines: z.number(),
    newStart: z.number(),
    newLines: z.number(),
    lines: z.array(ChangeLine),
  })
  .strict();
export type ChangeHunk = z.infer<typeof ChangeHunk>;

export const ChangeFile = z
  .object({
    path: z.string(),
    /** The skill folder `skills/<name>/` that holds the file, or null for a file of the plugin itself. */
    skill: z.string().nullable(),
    status: ChangeStatus,
    added: z.number(),
    removed: z.number(),
    binary: z.boolean(),
    /** Who changed the file; set by the compare view only. */
    side: z.enum(["mine", "server", "both"]).optional(),
    hunks: z.array(ChangeHunk),
  })
  .strict();
export type ChangeFile = z.infer<typeof ChangeFile>;

export const ChangeSet = z
  .object({
    /** The catalog version the files are compared with; null when that version is not known (compared with nothing). */
    baseVersion: z.number().nullable(),
    files: z.array(ChangeFile),
    totals: z.object({ files: z.number(), skills: z.number(), added: z.number(), removed: z.number() }).strict(),
  })
  .strict();
export type ChangeSet = z.infer<typeof ChangeSet>;

/** Both texts, mine first: where every conflict starts, so nothing of either side is lost until the member edits it. */
export const takeBoth = (mine: string, server: string) => (mine.length > 0 && !mine.endsWith("\n") ? `${mine}\n` : mine) + server;

/** `skills/<name>/...` is a file of skill `<name>`; any other path belongs to the plugin itself. */
export function skillOfPath(path: string): string | null {
  const match = /^skills\/([^/]+)\/.+/.exec(path);
  return match ? match[1]! : null;
}

export function summarizeChanges(files: readonly ChangeFile[], baseVersion: number | null): ChangeSet {
  return {
    baseVersion,
    files: [...files],
    totals: {
      files: files.length,
      skills: new Set(files.flatMap((file) => (file.skill === null ? [] : [file.skill]))).size,
      added: files.reduce((sum, file) => sum + file.added, 0),
      removed: files.reduce((sum, file) => sum + file.removed, 0),
    },
  };
}

export const TeamChangeErrorCode = z.enum([
  ...TeamRequestErrorCode.options,
  "not_installed",
  "no_changes",
  "unsendable_files",
  "server_moved",
  "changed_again",
  "git_missing",
  "diff_failed",
  "write_failed",
  "unresolved",
  "not_a_plugin",
  "merge_failed",
  "too_large",
  "timed_out",
]);
export type TeamChangeErrorCode = z.infer<typeof TeamChangeErrorCode>;

const TeamPluginRef = { teamId: z.string().min(1).max(128), name: z.string().min(1).max(128) };

export const TeamChangesInput = z.discriminatedUnion("source", [
  z.object({ source: z.literal("local"), ...TeamPluginRef }).strict(),
  z.object({ source: z.literal("request"), requestId: z.string().min(1).max(64) }).strict(),
  /** One kept version of the plugin against the version before it. */
  z.object({ source: z.literal("version"), ...TeamPluginRef, version: z.number().int().positive() }).strict(),
  /** The copy on this machine against the version on the server; each file says who changed it. */
  z.object({ source: z.literal("compare"), ...TeamPluginRef }).strict(),
]);
export type TeamChangesInput = z.infer<typeof TeamChangesInput>;

export const TeamChangesResult = z.discriminatedUnion("state", [
  /** `unsendable`: paths of the copy that a request cannot carry, set only when there are some. */
  z.object({ state: z.literal("ok"), changes: ChangeSet, treeHash: z.string().optional(), unsendable: z.array(z.string()).optional() }).strict(),
  z.object({ state: z.literal("error"), code: TeamChangeErrorCode }).strict(),
]);
export type TeamChangesResult = z.infer<typeof TeamChangesResult>;

export const TEAM_CHANGE_NOTE_MAX = 1000;

export const TeamSendInput = z.object({ ...TeamPluginRef, note: z.string().max(TEAM_CHANGE_NOTE_MAX) }).strict();
export type TeamSendInput = z.infer<typeof TeamSendInput>;

export const TeamSendResult = z.discriminatedUnion("state", [
  z.object({ state: z.literal("ok"), requestId: z.string(), baseVersion: z.number(), fileCount: z.number() }).strict(),
  z
    .object({
      state: z.literal("error"),
      code: TeamChangeErrorCode,
      paths: z.array(z.string()).optional(),
      /** The catalog version that came out first, set with `server_moved`. */
      serverVersion: z.number().optional(),
    })
    .strict(),
]);
export type TeamSendResult = z.infer<typeof TeamSendResult>;

export const TeamDiscardInput = z
  .object({
    ...TeamPluginRef,
    treeHash: z.string().regex(/^[0-9a-f]{64}$/),
    /** The version the member was shown; when the server has another one, nothing is replaced. */
    serverVersion: z.number().int().positive().optional(),
  })
  .strict();
export type TeamDiscardInput = z.infer<typeof TeamDiscardInput>;

export const TeamDiscardResult = z.discriminatedUnion("state", [
  z.object({ state: z.literal("ok") }).strict(),
  z
    .object({
      state: z.literal("error"),
      code: TeamChangeErrorCode,
      paths: z.array(z.string()).optional(),
      /** The folder with the saved copy of this call, when it stays on disk. */
      backup: z.string().optional(),
    })
    .strict(),
]);
export type TeamDiscardResult = z.infer<typeof TeamDiscardResult>;

export const TeamHistoryInput = z.object(TeamPluginRef).strict();
export type TeamHistoryInput = z.infer<typeof TeamHistoryInput>;

export const TeamHistoryVersion = z
  .object({
    version: z.number(),
    updatedBy: z.string(),
    /** Empty when the server did not record an approver. */
    approvedBy: z.string(),
    atMs: z.number(),
    note: z.string(),
    /** Files this version changed; for the baseline row, the files it holds. */
    fileCount: z.number(),
    /** Names of the skills whose files this version changed. */
    skills: z.array(z.string()),
    /** The server does not know what this version changed: the oldest version it kept. */
    baseline: z.boolean(),
    /** Version 1, every file of it new. */
    first: z.boolean(),
  })
  .strict();
export type TeamHistoryVersion = z.infer<typeof TeamHistoryVersion>;

export const TeamHistoryResult = z.discriminatedUnion("state", [
  /** Newest version first. */
  z.object({ state: z.literal("ok"), versions: z.array(TeamHistoryVersion) }).strict(),
  z.object({ state: z.literal("error"), code: TeamChangeErrorCode }).strict(),
]);
export type TeamHistoryResult = z.infer<typeof TeamHistoryResult>;

export const MergeSide = z.enum(["mine", "server"]);
export type MergeSide = z.infer<typeof MergeSide>;

export const TeamMergePrepareInput = z.object(TeamPluginRef).strict();
export type TeamMergePrepareInput = z.infer<typeof TeamMergePrepareInput>;

export const MergeConflict = z
  .object({
    index: z.number(),
    /** The first line of the conflict in the merged text, 1-based. */
    line: z.number(),
    /** The lines of each side, each with its line ending. */
    mine: z.string(),
    server: z.string(),
    /** The lines that both sides started from, each with its line ending; empty when there are none. */
    base: z.string(),
  })
  .strict();
export type MergeConflict = z.infer<typeof MergeConflict>;

export const MergeFile = z
  .object({
    path: z.string(),
    skill: z.string().nullable(),
    side: z.enum(["mine", "server", "both"]),
    state: z.enum(["auto", "conflict"]),
    binary: z.boolean(),
    /** Empty for a conflict of the whole file: the member takes one side. */
    conflicts: z.array(MergeConflict),
  })
  .strict();
export type MergeFile = z.infer<typeof MergeFile>;

export const TeamMergePrepareResult = z.discriminatedUnion("state", [
  z
    .object({
      state: z.literal("ok"),
      treeHash: z.string(),
      baseVersion: z.number().nullable(),
      serverVersion: z.number(),
      files: z.array(MergeFile),
      /** From my copy to the merged tree that the start texts give. A conflict of a whole file has no start side, so no row. */
      changes: ChangeSet,
    })
    .strict(),
  z.object({ state: z.literal("error"), code: TeamChangeErrorCode, paths: z.array(z.string()).optional() }).strict(),
]);
export type TeamMergePrepareResult = z.infer<typeof TeamMergePrepareResult>;

export const TeamMergeAcceptInput = z
  .object({
    ...TeamPluginRef,
    treeHash: z.string().regex(/^[0-9a-f]{64}$/),
    serverVersion: z.number().int().positive(),
    results: z
      .array(z.object({ path: z.string().max(1024), index: z.number().int().nonnegative(), text: z.string().max(PUBLISH_MAX_FILE_BYTES * 2) }).strict())
      .max(PUBLISH_MAX_FILES * 4),
    takes: z.array(z.object({ path: z.string().max(1024), side: MergeSide }).strict()).max(PUBLISH_MAX_FILES),
  })
  .strict();
export type TeamMergeAcceptInput = z.infer<typeof TeamMergeAcceptInput>;

export const TeamMergeAcceptResult = TeamDiscardResult;
export type TeamMergeAcceptResult = z.infer<typeof TeamMergeAcceptResult>;

/** The preview takes what the accept takes, and answers what the accept would change. It writes and sends nothing. */
export const TeamMergePreviewInput = TeamMergeAcceptInput;
export type TeamMergePreviewInput = TeamMergeAcceptInput;

export const TeamMergePreviewResult = z.discriminatedUnion("state", [
  /** From my copy to the merged tree. */
  z.object({ state: z.literal("ok"), changes: ChangeSet }).strict(),
  z.object({ state: z.literal("error"), code: TeamChangeErrorCode, paths: z.array(z.string()).optional() }).strict(),
]);
export type TeamMergePreviewResult = z.infer<typeof TeamMergePreviewResult>;
