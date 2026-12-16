import { describe, expect, it } from "vitest";
import { buildViewerModel } from "../client/change-viewer-model";
import { summarizeChanges, type ChangeFile } from "../shared/team-changes";

const file = (path: string, status: ChangeFile["status"], added: number, removed: number, extra: Partial<ChangeFile> = {}): ChangeFile => ({
  path,
  skill: /^skills\/([^/]+)\//.exec(path)?.[1] ?? null,
  status,
  added,
  removed,
  binary: false,
  hunks: [],
  ...extra,
});

const changes = summarizeChanges(
  [
    file("plugin.json", "M", 1, 1),
    file("skills/watch-pr/SKILL.md", "M", 3, 1),
    file("skills/release-notes/SKILL.md", "A", 5, 0),
    file("skills/watch-pr/run.sh", "M", 0, 0),
    file("skills/release-notes/logo.png", "A", 0, 0, { binary: true }),
  ],
  1,
);

describe("change viewer model", () => {
  it("groups files by skill folder in name order, then the plugin's own files, each sorted by path", () => {
    const model = buildViewerModel(changes);
    expect(model.groups.map((group) => group.skill)).toEqual(["release-notes", "watch-pr", null]);
    expect(model.groups[0]!.files.map((row) => row.name)).toEqual(["SKILL.md", "logo.png"]);
    expect(model.groups[2]!.files.map((row) => row.name)).toEqual(["plugin.json"]);
    expect(model.ordered.map((row) => row.file.path)).toEqual([
      "skills/release-notes/SKILL.md",
      "skills/release-notes/logo.png",
      "skills/watch-pr/SKILL.md",
      "skills/watch-pr/run.sh",
      "plugin.json",
    ]);
  });

  it("totals the files, skills and lines and keeps the base version", () => {
    expect(buildViewerModel(changes).header).toEqual({ files: 5, skills: 2, added: 9, removed: 2, baseVersion: 1 });
  });

  it("shows binary for a binary file and the counts for any other", () => {
    const rows = buildViewerModel(changes).ordered;
    expect(rows.find((row) => row.name === "logo.png")!.stat).toEqual({ kind: "binary" });
    expect(rows.find((row) => row.file.path === "skills/watch-pr/SKILL.md")!.stat).toEqual({ kind: "lines", added: 3, removed: 1 });
  });

  it("keeps one skill when asked and counts only what is in view", () => {
    const model = buildViewerModel(changes, "watch-pr");
    expect(model.groups.map((group) => group.skill)).toEqual(["watch-pr"]);
    expect(model.header).toMatchObject({ files: 2, skills: 1, added: 3, removed: 1 });
  });

  it("has no groups for no changes", () => {
    expect(buildViewerModel(summarizeChanges([], null))).toMatchObject({ groups: [], ordered: [], header: { files: 0, skills: 0, baseVersion: null } });
  });
});
