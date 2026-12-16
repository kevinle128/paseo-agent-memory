import { z } from "zod";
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
]);
export type TeamChangeErrorCode = z.infer<typeof TeamChangeErrorCode>;

const TeamPluginRef = { teamId: z.string().min(1).max(128), name: z.string().min(1).max(128) };

export const TeamChangesInput = z.discriminatedUnion("source", [
  z.object({ source: z.literal("local"), ...TeamPluginRef }).strict(),
  z.object({ source: z.literal("request"), requestId: z.string().min(1).max(64) }).strict(),
]);
export type TeamChangesInput = z.infer<typeof TeamChangesInput>;

export const TeamChangesResult = z.discriminatedUnion("state", [
  z.object({ state: z.literal("ok"), changes: ChangeSet, treeHash: z.string().optional() }).strict(),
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

export const TeamDiscardInput = z.object({ ...TeamPluginRef, treeHash: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
export type TeamDiscardInput = z.infer<typeof TeamDiscardInput>;

export const TeamDiscardResult = z.discriminatedUnion("state", [
  z.object({ state: z.literal("ok") }).strict(),
  z.object({ state: z.literal("error"), code: TeamChangeErrorCode, paths: z.array(z.string()).optional() }).strict(),
]);
export type TeamDiscardResult = z.infer<typeof TeamDiscardResult>;
