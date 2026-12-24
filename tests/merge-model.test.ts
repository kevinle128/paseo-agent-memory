import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  allDecided,
  buildAcceptInput,
  firstOpenPath,
  initialResults,
  mergeCounts,
  mergeGroups,
  openParts,
  paneItems,
  partLines,
  resultKey,
  startChoices,
  takeBoth,
  takeFile,
  writeResult,
  type PaneItem,
} from "../client/merge-model";
import { applyMerge, planMerge, summarizePlan } from "../server/team-merge";
import type { ChangeHunk, MergeConflict, MergeFile } from "../shared/team-changes";
import { GIT } from "./support/git-binary";

const file = (path: string, state: MergeFile["state"], conflicts: MergeFile["conflicts"] = [], side: MergeFile["side"] = "both"): MergeFile => ({
  path,
  skill: /^skills\/([^/]+)\//.exec(path)?.[1] ?? null,
  side,
  state,
  binary: false,
  conflicts,
});
const conflict = (index: number, mine: string, server: string, line = 1, base = ""): MergeConflict => ({ index, line, mine, server, base });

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

  it("holds every conflict part as not decided until a button or an edit", () => {
    const start = startChoices(FILES);
    const [first, second] = [resultKey("skills/watch-pr/SKILL.md", 0), resultKey("skills/watch-pr/SKILL.md", 1)];
    expect(start).toEqual({ texts: initialResults(FILES), takes: {}, picks: {} });
    for (const pick of ["mine", "server", "both", "edit"] as const) {
      expect(writeResult(start, first, "x", pick)).toMatchObject({ texts: { [first]: "x", [second]: "m1\ns1\n" }, picks: { [first]: pick } });
    }
    // An edit after a button keeps the mark of the button.
    expect(writeResult(writeResult(start, first, "m0\n", "mine"), first, "m0!\n", "edit").picks[first]).toBe("mine");
  });

  it("is ready for the result only when every part and every whole-file conflict is decided", () => {
    const whole = takeFile(startChoices(FILES), "skills/logo/icon.png", "server");
    const [first, second] = [resultKey("skills/watch-pr/SKILL.md", 0), resultKey("skills/watch-pr/SKILL.md", 1)];
    expect(allDecided(FILES, startChoices(FILES))).toBe(false);
    expect(allDecided(FILES, whole)).toBe(false);
    const one = writeResult(whole, first, "x", "edit");
    expect(allDecided(FILES, one)).toBe(false);
    expect(allDecided(FILES, writeResult(one, second, "y", "both"))).toBe(true);
    expect(allDecided(FILES, writeResult(writeResult(startChoices(FILES), first, "x", "mine"), second, "y", "mine"))).toBe(false);
    expect(allDecided([file("plugin.json", "auto")], startChoices([]))).toBe(true);
  });

  it("counts the open parts of a file: each undecided text part, and a whole file until a side is taken", () => {
    const watch = file("skills/a/SKILL.md", "conflict", [conflict(0, "a\n", "b\n"), conflict(1, "c\n", "d\n"), conflict(2, "e\n", "f\n")]);
    const logo = file("skills/logo/icon.png", "conflict");
    const start = startChoices([watch, logo]);
    expect([openParts(watch, start), openParts(logo, start)]).toEqual([3, 1]);
    const one = writeResult(start, resultKey(watch.path, 1), "x", "edit");
    expect(openParts(watch, one)).toBe(2);
    const all = writeResult(writeResult(one, resultKey(watch.path, 0), "y", "mine"), resultKey(watch.path, 2), "z", "both");
    expect(openParts(watch, all)).toBe(0);
    expect(openParts(logo, takeFile(all, logo.path, "mine"))).toBe(0);
    expect(openParts(file("plugin.json", "auto"), start)).toBe(0);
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

/** The parts of a real merge of one file, and the lines of the file that accepting the start texts writes. */
async function merged(base: string, mine: string, server: string) {
  const work = await mkdtemp(join(tmpdir(), "merge-model-"));
  try {
    const tree = (text: string) => new Map([["f", { bytes: Buffer.from(text), executable: false }]]);
    const plan = await planMerge(tree(base), tree(mine), tree(server), { git: GIT, workDir: work });
    const [found] = summarizePlan(plan);
    const results = found!.conflicts.map((item) => ({ path: "f", index: item.index, text: takeBoth(item.mine, item.server) }));
    const lines = applyMerge(plan, tree(mine), results, [])[0]!.bytes.toString().split(/(?<=\n)/);
    return { conflicts: found!.conflicts, lines };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

describe("merge view lines", () => {
  const rows = (...names: string[]) => names.map((name) => `${name}\n`).join("");

  it.each([
    ["two parts with base lines", rows("a", "b", "c", "d", "e", "f", "g"), rows("a", "M", "c", "d", "e", "M2", "g"), rows("a", "S", "c", "d", "e", "S2", "g")],
    ["a part with an empty base before another part", rows("a", "b", "c", "d", "e"), rows("a", "mine", "b", "c", "d", "M"), rows("a", "server", "b", "c", "d", "S")],
    ["a last part without a line ending", "a\nb\nc\nd\ne", "a\nM\nc\nd\nM2", "a\nS\nc\nd\nS2"],
  ])("gives the first line of each part in the merged file: %s", async (_name, base, mine, server) => {
    const { conflicts, lines } = await merged(base, mine, server);
    const parts = partLines(conflicts);
    expect(parts).toHaveLength(2);
    for (const part of parts) {
      expect(lines.slice(part.first - 1, part.first - 1 + part.count).join("")).toBe(takeBoth(part.conflict.mine, part.conflict.server));
    }
  });

  const hunk = (newStart: number, texts: string[], kinds: ("context" | "add" | "del")[]): ChangeHunk => {
    let newNo = newStart;
    const lines = texts.map((text, at) => ({ kind: kinds[at]!, text, ...(kinds[at] === "del" ? {} : { newNo: newNo++ }) }));
    return { oldStart: newStart, oldLines: lines.length, newStart, newLines: newNo - newStart, lines };
  };
  const shown = (items: PaneItem[]) =>
    items.map((item) => (item.kind === "part" ? `part ${item.conflict.index} @${item.first}` : item.kind === "hunk" ? `hunk @${item.hunk.newStart}` : `${item.line.kind} ${item.line.text}`));

  it("puts a part in its place inside a hunk and does not draw its own lines again", () => {
    const around = hunk(1, ["a1", "M2", "S2", "a3"], ["context", "context", "add", "context"]);
    expect(shown(paneItems([conflict(0, "M2\n", "S2\n", 2, "a2\n")], [around]))).toEqual(["hunk @1", "context a1", "part 0 @2", "context a3"]);
  });

  it("drops a removed line between two lines of a part, and keeps one that follows the part", () => {
    const around = hunk(1, ["a1", "M2", "inside", "S2", "after", "a3"], ["context", "context", "del", "add", "del", "context"]);
    expect(shown(paneItems([conflict(0, "M2\n", "S2\n", 2, "a2\n")], [around]))).toEqual(["hunk @1", "context a1", "part 0 @2", "del after", "context a3"]);
  });

  it("stands a part alone between the hunks when no hunk is near", () => {
    // Part 0 is before both hunks, part 1 is between them, part 2 is after them.
    const hunks = [hunk(10, ["x", "gone", "y"], ["context", "del", "context"]), hunk(30, ["new"], ["add"])];
    const parts = [conflict(0, "a\n", "", 2, "o\n"), conflict(1, "b\n", "", 25, "o\n"), conflict(2, "c\n", "", 60, "o\n")];
    expect(shown(paneItems(parts, hunks))).toEqual(["part 0 @2", "hunk @10", "context x", "del gone", "context y", "part 1 @20", "hunk @30", "add new", "part 2 @50"]);
  });
});
