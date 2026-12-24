import { takeBoth, type ChangeHunk, type ChangeLine, type MergeConflict, type MergeFile, type MergeSide, type TeamMergeAcceptInput, type TeamMergePrepareResult } from "../shared/team-changes";

export { takeBoth };

type Prepared = Extract<TeamMergePrepareResult, { state: "ok" }>;

/** The text of one conflict is kept under the file and the conflict number. */
export const resultKey = (path: string, index: number) => `${path}\0${index}`;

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

/** How the result of a conflict part was last filled: one of its buttons, or typing only. */
export type ResultPick = "mine" | "server" | "both" | "edit";

/** What the member did in the merge view. A part without a pick still holds its start text and is not decided. */
export interface Choices {
  texts: Record<string, string>;
  takes: Record<string, MergeSide>;
  picks: Record<string, ResultPick>;
}

export const startChoices = (files: readonly MergeFile[]): Choices => ({ texts: initialResults(files), takes: {}, picks: {} });

/** A new result text for one part. An edit after a button keeps the mark of that button. */
export function writeResult(choices: Choices, key: string, text: string, pick: ResultPick): Choices {
  return { ...choices, texts: { ...choices.texts, [key]: text }, picks: { ...choices.picks, [key]: pick === "edit" ? (choices.picks[key] ?? "edit") : pick } };
}

export const takeFile = (choices: Choices, path: string, side: MergeSide): Choices => ({ ...choices, takes: { ...choices.takes, [path]: side } });

/** The places of a file that the member did not answer yet: each such text part, or the whole file until a side is taken. */
export function openParts(file: MergeFile, choices: Choices): number {
  if (isWhole(file)) return choices.takes[file.path] === undefined ? 1 : 0;
  return file.conflicts.filter((conflict) => choices.picks[resultKey(file.path, conflict.index)] === undefined).length;
}

/** Whether the member answered every conflict: each text part and each whole file. */
export const allDecided = (files: readonly MergeFile[], choices: Choices) => files.every((file) => openParts(file, choices) === 0);

const lineCount = (text: string) => text.split("\n").length - 1 + (text !== "" && !text.endsWith("\n") ? 1 : 0);

/** Where each part is in the merged file, and how many lines of it the start text takes. The parts come in file order. */
export function partLines(conflicts: readonly MergeConflict[]) {
  // `line` counts in git's merge output, which also holds four marker lines and the base lines of each earlier part.
  let extra = 0;
  return conflicts.map((conflict) => {
    const part = { conflict, first: conflict.line - extra, count: lineCount(takeBoth(conflict.mine, conflict.server)) };
    extra += 4 + lineCount(conflict.base);
    return part;
  });
}

export type PaneItem =
  | { kind: "hunk"; hunk: ChangeHunk }
  | { kind: "line"; line: ChangeLine }
  | { kind: "part"; conflict: MergeConflict; first: number };

/** The diff rows of one file with each conflict part in its place, by the line numbers of the merged file. */
export function paneItems(conflicts: readonly MergeConflict[], hunks: readonly ChangeHunk[]): PaneItem[] {
  const waiting = partLines(conflicts);
  const items: PaneItem[] = [];
  // The merged lines of the last placed part. Its panel shows them, so their rows are not drawn again.
  let from = 0;
  let to = 0;
  const placeBefore = (line: number) => {
    while (waiting.length > 0 && waiting[0]!.first < line) {
      const { conflict, first, count } = waiting.shift()!;
      items.push({ kind: "part", conflict, first });
      from = first;
      to = first + count - 1;
    }
  };
  for (const hunk of hunks) {
    // A hunk with no new line starts after the line it names.
    placeBefore(hunk.newLines === 0 ? hunk.newStart + 1 : hunk.newStart);
    items.push({ kind: "hunk", hunk });
    let at = hunk.newStart - 1;
    for (const line of hunk.lines) {
      if (line.newNo !== undefined) {
        at = line.newNo;
        placeBefore(at + 1);
        if (at >= from && at <= to) continue;
      } else if (at >= from && at < to) continue; // A removed line between two lines of a part.
      items.push({ kind: "line", line });
    }
  }
  placeBefore(Infinity);
  return items;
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
