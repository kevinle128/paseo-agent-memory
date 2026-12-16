import type { MergeFile, MergeSide, TeamMergeAcceptInput, TeamMergePrepareResult } from "../shared/team-changes";

type Prepared = Extract<TeamMergePrepareResult, { state: "ok" }>;

/** The text of one conflict is kept under the file and the conflict number. */
export const resultKey = (path: string, index: number) => `${path}\0${index}`;

/** Both texts, mine first: where every conflict starts, so nothing of either side is lost until the member edits it. */
export const takeBoth = (mine: string, server: string) => (mine.length > 0 && !mine.endsWith("\n") ? `${mine}\n` : mine) + server;

export function initialResults(files: readonly MergeFile[]): Record<string, string> {
  return Object.fromEntries(files.flatMap((file) => file.conflicts.map((conflict) => [resultKey(file.path, conflict.index), takeBoth(conflict.mine, conflict.server)])));
}

/** The files that merged on their own and the files that need the member. */
export function mergeCounts(files: readonly MergeFile[]) {
  const conflict = files.filter((file) => file.state === "conflict").length;
  return { auto: files.length - conflict, conflict };
}

/** A conflict of a whole file has no text to edit: it is settled when the member took a side. */
export const isWhole = (file: MergeFile) => file.state === "conflict" && file.conflicts.length === 0;

export function canAccept(files: readonly MergeFile[], takes: Readonly<Record<string, MergeSide>>): boolean {
  return files.every((file) => !isWhole(file) || takes[file.path] !== undefined);
}

export function buildAcceptInput(
  prepared: Pick<Prepared, "treeHash" | "serverVersion" | "files">,
  target: { teamId: string; name: string },
  texts: Readonly<Record<string, string>>,
  takes: Readonly<Record<string, MergeSide>>,
): TeamMergeAcceptInput {
  return {
    teamId: target.teamId,
    name: target.name,
    treeHash: prepared.treeHash,
    serverVersion: prepared.serverVersion,
    results: prepared.files.flatMap((file) => file.conflicts.map((conflict) => ({ path: file.path, index: conflict.index, text: texts[resultKey(file.path, conflict.index)] ?? "" }))),
    takes: prepared.files.flatMap((file) => (takes[file.path] ? [{ path: file.path, side: takes[file.path]! }] : [])),
  };
}

export interface MergeGroup {
  skill: string | null;
  files: { file: MergeFile; name: string }[];
}

/** The files under their skill folder, then the plugin's own files, the way the change viewer lists them. */
export function mergeGroups(files: readonly MergeFile[]): MergeGroup[] {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const skills = [...new Set(sorted.flatMap((file) => (file.skill === null ? [] : [file.skill])))].sort();
  const row = (file: MergeFile) => ({ file, name: file.skill === null ? file.path : file.path.slice(`skills/${file.skill}/`.length) });
  return [
    ...skills.map((skill) => ({ skill, files: sorted.filter((file) => file.skill === skill).map(row) })),
    ...(sorted.some((file) => file.skill === null) ? [{ skill: null, files: sorted.filter((file) => file.skill === null).map(row) }] : []),
  ];
}

/** The first file that needs the member, else the first file. */
export function firstOpenPath(files: readonly MergeFile[]): string | null {
  const ordered = mergeGroups(files).flatMap((group) => group.files.map((row) => row.file));
  return (ordered.find((file) => file.state === "conflict") ?? ordered[0])?.path ?? null;
}
