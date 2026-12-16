import type { ChangeFile, ChangeSet } from "../shared/team-changes";

/** One row of the file list: the file, and the path as shown under its folder. */
export interface ViewerFile {
  file: ChangeFile;
  /** The path without its `skills/<name>/` folder. */
  name: string;
  /** `binary`, or the line counts. */
  stat: { kind: "binary" } | { kind: "lines"; added: number; removed: number };
}

/** The files of one skill folder, or of the plugin itself when `skill` is null. */
export interface ViewerGroup {
  skill: string | null;
  files: ViewerFile[];
}

export interface ViewerModel {
  header: { files: number; skills: number; added: number; removed: number; baseVersion: number | null };
  groups: ViewerGroup[];
  /** Every file in the order the list shows them, so a selection index points at one row. */
  ordered: ViewerFile[];
}

const byPath = (a: ChangeFile, b: ChangeFile) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

function rowOf(file: ChangeFile): ViewerFile {
  const name = file.skill === null ? file.path : file.path.slice(`skills/${file.skill}/`.length);
  return { file, name, stat: file.binary ? { kind: "binary" } : { kind: "lines", added: file.added, removed: file.removed } };
}

/**
 * Groups a change set by skill folder (by name), then the plugin's own files, and totals what is in view.
 * `filterSkill` keeps the files of one skill; the header then counts that skill only.
 */
export function buildViewerModel(changes: ChangeSet, filterSkill?: string | null): ViewerModel {
  const files = changes.files.filter((file) => !filterSkill || file.skill === filterSkill).sort(byPath);
  const skills = [...new Set(files.flatMap((file) => (file.skill === null ? [] : [file.skill])))].sort();
  const groups: ViewerGroup[] = [
    ...skills.map((skill) => ({ skill, files: files.filter((file) => file.skill === skill).map(rowOf) })),
    ...(files.some((file) => file.skill === null) ? [{ skill: null, files: files.filter((file) => file.skill === null).map(rowOf) }] : []),
  ];
  return {
    header: {
      files: files.length,
      skills: skills.length,
      added: files.reduce((sum, file) => sum + file.added, 0),
      removed: files.reduce((sum, file) => sum + file.removed, 0),
      baseVersion: changes.baseVersion,
    },
    groups,
    ordered: groups.flatMap((group) => group.files),
  };
}
