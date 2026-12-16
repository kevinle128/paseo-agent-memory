import { describe, expect, it } from "vitest";
import { buildAcceptInput, canAccept, firstOpenPath, initialResults, mergeCounts, mergeGroups, resultKey, takeBoth } from "../client/merge-model";
import type { MergeFile } from "../shared/team-changes";

const file = (path: string, state: MergeFile["state"], conflicts: MergeFile["conflicts"] = [], side: MergeFile["side"] = "both"): MergeFile => ({
  path,
  skill: /^skills\/([^/]+)\//.exec(path)?.[1] ?? null,
  side,
  state,
  binary: false,
  conflicts,
});
const conflict = (index: number, mine: string, server: string) => ({ index, line: 1, mine, server });

const FILES = [
  file("skills/watch-pr/SKILL.md", "conflict", [conflict(0, "m0\n", "s0\n"), conflict(1, "m1", "s1\n")]),
  file("skills/logo/icon.png", "conflict"),
  file("skills/release-notes/SKILL.md", "auto", [], "server"),
  file("plugin.json", "auto", [], "mine"),
];

describe("merge model", () => {
  it("starts every conflict as mine followed by the server text, with a line ending between them", () => {
    expect(takeBoth("a\n", "b\n")).toBe("a\nb\n");
    expect(takeBoth("a", "b\n")).toBe("a\nb\n");
    expect(takeBoth("", "b\n")).toBe("b\n");
    expect(initialResults(FILES)).toEqual({
      [resultKey("skills/watch-pr/SKILL.md", 0)]: "m0\ns0\n",
      [resultKey("skills/watch-pr/SKILL.md", 1)]: "m1\ns1\n",
    });
  });

  it("counts the files that merged on their own and the files that need the member", () => {
    expect(mergeCounts(FILES)).toEqual({ auto: 2, conflict: 2 });
  });

  it("accepts when each whole-file conflict has a side; text conflicts always have a result", () => {
    expect(canAccept(FILES, {})).toBe(false);
    expect(canAccept(FILES, { "skills/logo/icon.png": "mine" })).toBe(true);
  });

  it("builds the accept input from the texts and sides, one entry per conflict", () => {
    const input = buildAcceptInput({ treeHash: "h", serverVersion: 3, files: FILES }, { teamId: "t", name: "p" }, { [resultKey("skills/watch-pr/SKILL.md", 0)]: "x" }, { "skills/logo/icon.png": "server" });
    expect(input).toEqual({
      teamId: "t",
      name: "p",
      treeHash: "h",
      serverVersion: 3,
      results: [
        { path: "skills/watch-pr/SKILL.md", index: 0, text: "x" },
        { path: "skills/watch-pr/SKILL.md", index: 1, text: "" },
      ],
      takes: [{ path: "skills/logo/icon.png", side: "server" }],
    });
  });

  it("groups the files by skill folder with the plugin's own files last, and opens the first that needs the member", () => {
    expect(mergeGroups(FILES).map((group) => [group.skill, group.files.map((row) => row.name)])).toEqual([
      ["logo", ["icon.png"]],
      ["release-notes", ["SKILL.md"]],
      ["watch-pr", ["SKILL.md"]],
      [null, ["plugin.json"]],
    ]);
    expect(firstOpenPath(FILES)).toBe("skills/logo/icon.png");
    expect(firstOpenPath([file("plugin.json", "auto")])).toBe("plugin.json");
    expect(firstOpenPath([])).toBeNull();
  });
});
