import { skillOfPath, type MergeFile, type MergeSide } from "../shared/team-changes";
import { MANIFEST_FILES } from "./local-tree";
import { isValidManifestText } from "./publish-local";
import type { PreparedCatalogFile } from "./team-catalog";
import { mergeFile, type DiffOptions, type TreeFileSide, type TreeMap } from "./tree-diff";

export type Side = "mine" | "server" | "both";

/** The markers of `git merge-file` did not match what git reported, so nothing is written. */
export class MergeFailedError extends Error {
  constructor() {
    super("merge output could not be read");
    this.name = "MergeFailedError";
  }
}

/** A conflict has no answer, or an answer names a conflict that does not exist. */
export class MergeUnresolvedError extends Error {
  constructor(readonly known: boolean) {
    super("merge is not resolved");
    this.name = "MergeUnresolvedError";
  }
}

interface Block {
  line: number;
  /** Lines of each side with their line endings, as bytes read as latin1. */
  mine: string;
  base: string;
  server: string;
}

export type FilePlan =
  | { kind: "auto"; path: string; side: Side; file: TreeFileSide | null }
  | { kind: "text"; path: string; side: Side; executable: boolean; parts: string[]; blocks: Block[] }
  | { kind: "whole"; path: string; side: Side; mine: TreeFileSide | null; server: TreeFileSide | null; binary: boolean };

const same = (a: TreeFileSide | undefined, b: TreeFileSide | undefined) => (a === undefined || b === undefined ? a === b : a.executable === b.executable && a.bytes.equals(b.bytes));

/** Who changed each path that differs between my copy and the server, by comparing both with the base. Equal paths are left out. */
export function classify(base: TreeMap, mine: TreeMap, server: TreeMap): Map<string, Side> {
  const result = new Map<string, Side>();
  for (const path of [...new Set([...base.keys(), ...mine.keys(), ...server.keys()])].sort()) {
    if (same(mine.get(path), server.get(path))) continue;
    const byMe = !same(base.get(path), mine.get(path));
    const byServer = !same(base.get(path), server.get(path));
    result.set(path, byMe && byServer ? "both" : byMe ? "mine" : "server");
  }
  return result;
}

const looksBinary = (bytes: Buffer) => bytes.subarray(0, 8000).includes(0);
const isUtf8 = (bytes: Buffer) => {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
};
const lines = (text: string) => text.split(/(?<=\n)/).filter((line) => line !== "");
const bare = (line: string) => line.replace(/\r?\n$/, "");

/** A marker run longer than any run of marker characters that starts a line in the files, so no line of a file reads as a marker. */
function markerSizeFor(...files: Buffer[]): number {
  let longest = 0;
  for (const bytes of files) for (const run of bytes.toString("latin1").matchAll(/^[<|=>]+/gm)) longest = Math.max(longest, run[0].length);
  return Math.max(7, longest + 1);
}

/**
 * Splits the output of `git merge-file --diff3` into the clean text between the conflicts and the conflict blocks.
 * The number of blocks must be what git reported, and no block may stay open.
 */
function parseMarkers(output: Buffer, count: number, size: number): { parts: string[]; blocks: Block[] } {
  const run = (char: string, label?: string) => char.repeat(size) + (label ? ` ${label}` : "");
  const [open, divider, equal, close] = [run("<", "mine"), run("|", "base"), run("="), run(">", "server")];
  const parts = [""];
  const blocks: Block[] = [];
  let state: "clean" | "mine" | "base" | "server" = "clean";
  let current: Block | null = null;
  let lineNo = 0;
  for (const line of lines(output.toString("latin1"))) {
    lineNo++;
    const text = bare(line);
    if (state === "clean") {
      if (text === open) {
        current = { line: lineNo, mine: "", base: "", server: "" };
        state = "mine";
      } else parts[parts.length - 1] += line;
    } else if (state === "mine") {
      if (text === divider) state = "base";
      else current!.mine += line;
    } else if (state === "base") {
      if (text === equal) state = "server";
      else current!.base += line;
    } else if (text === close) {
      blocks.push(current!);
      parts.push("");
      state = "clean";
    } else current!.server += line;
  }
  // git stops counting at 127, so that exit code means "127 or more".
  if (state !== "clean" || (count < 127 ? blocks.length !== count : blocks.length < count)) throw new MergeFailedError();
  return { parts, blocks };
}

/** The plan of the whole merge: what each differing path becomes, or which conflicts the member must settle. */
export async function planMerge(base: TreeMap | null, mine: TreeMap, server: TreeMap, options: DiffOptions): Promise<FilePlan[]> {
  const ground: TreeMap = base ?? new Map();
  const plan: FilePlan[] = [];
  for (const [path, side] of classify(ground, mine, server)) {
    const m = mine.get(path);
    const s = server.get(path);
    const b = ground.get(path);
    if (side === "mine") plan.push({ kind: "auto", path, side, file: m ?? null });
    else if (side === "server") plan.push({ kind: "auto", path, side, file: s ?? null });
    else if (!m || !s) {
      plan.push({ kind: "whole", path, side, mine: m ?? null, server: s ?? null, binary: [m, s].some((file) => file !== undefined && looksBinary(file.bytes)) });
    } else {
      // A file the base does not have is merged against an empty base, as when both sides added it.
      const baseBytes = b?.bytes ?? Buffer.alloc(0);
      // My bit wins when I changed it; otherwise the server's.
      const executable = m.executable !== (b?.executable ?? false) ? m.executable : s.executable;
      // Only one side (or neither) changed the bytes: no text merge is needed, and a binary file needs none either.
      const bytes = m.bytes.equals(baseBytes) ? s.bytes : s.bytes.equals(baseBytes) || m.bytes.equals(s.bytes) ? m.bytes : null;
      if (bytes) {
        plan.push({ kind: "auto", path, side, file: { bytes, executable } });
        continue;
      }
      const size = markerSizeFor(m.bytes, baseBytes, s.bytes);
      const merged = await mergeFile(m.bytes, baseBytes, s.bytes, options, size);
      if (merged.kind === "binary" || (merged.conflicts > 0 && ![m.bytes, baseBytes, s.bytes].every(isUtf8))) {
        plan.push({ kind: "whole", path, side, mine: m, server: s, binary: merged.kind === "binary" });
      } else if (merged.conflicts === 0) plan.push({ kind: "auto", path, side, file: { bytes: merged.output, executable } });
      else plan.push({ kind: "text", path, side, executable, ...parseMarkers(merged.output, merged.conflicts, size) });
    }
  }
  return plan;
}

const utf8 = (latin1: string) => Buffer.from(latin1, "latin1").toString("utf8");

/** The plan as the member sees it before accepting. */
export function summarizePlan(plan: readonly FilePlan[]): MergeFile[] {
  return plan.map((item) => ({
    path: item.path,
    skill: skillOfPath(item.path),
    side: item.side,
    state: item.kind === "auto" ? "auto" : "conflict",
    binary: item.kind === "whole" && item.binary,
    conflicts: item.kind === "text" ? item.blocks.map((block, index) => ({ index, line: block.line, mine: utf8(block.mine), server: utf8(block.server), base: utf8(block.base) })) : [],
  }));
}

/**
 * The tree the merge gives: my copy, with every differing path settled. Each conflict needs the member's text or,
 * for a whole file, a side. A text that ends without a line ending gets one, so the next line is not joined to it.
 */
export function applyMerge(
  plan: readonly FilePlan[],
  mine: TreeMap,
  results: readonly { path: string; index: number; text: string }[],
  takes: readonly { path: string; side: MergeSide }[],
): PreparedCatalogFile[] {
  const byPath = new Map(plan.map((item) => [item.path, item]));
  const text = new Map<string, string>();
  for (const result of results) {
    const item = byPath.get(result.path);
    if (item?.kind !== "text" || result.index >= item.blocks.length) throw new MergeUnresolvedError(true);
    text.set(`${result.path}\0${result.index}`, result.text);
  }
  const side = new Map<string, MergeSide>();
  for (const take of takes) {
    if (byPath.get(take.path)?.kind !== "whole") throw new MergeUnresolvedError(true);
    side.set(take.path, take.side);
  }
  const tree = new Map<string, TreeFileSide>(mine);
  const settle = (path: string, file: TreeFileSide | null) => (file ? tree.set(path, file) : tree.delete(path));
  for (const item of plan) {
    if (item.kind === "auto") settle(item.path, item.file);
    else if (item.kind === "whole") {
      const taken = side.get(item.path);
      if (!taken) throw new MergeUnresolvedError(false);
      settle(item.path, item[taken]);
    } else {
      for (let index = 0; index < item.blocks.length; index++) if (!text.has(`${item.path}\0${index}`)) throw new MergeUnresolvedError(false);
      settle(item.path, { bytes: Buffer.concat(pieces(item, text)), executable: item.executable });
    }
  }
  return [...tree].map(([path, file]) => ({ path, bytes: file.bytes, executable: file.executable })).sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** The merged text as bytes: clean parts back from latin1, the member's answers as UTF-8. */
function pieces(item: Extract<FilePlan, { kind: "text" }>, answers: ReadonlyMap<string, string>): Buffer[] {
  const out: Buffer[] = [Buffer.from(item.parts[0]!, "latin1")];
  item.blocks.forEach((_block, index) => {
    const answer = answers.get(`${item.path}\0${index}`)!;
    out.push(Buffer.from(answer.length > 0 && !answer.endsWith("\n") ? `${answer}\n` : answer, "utf8"), Buffer.from(item.parts[index + 1]!, "latin1"));
  });
  return out;
}

/** A plugin must still hold a valid manifest. */
export function hasManifest(files: readonly PreparedCatalogFile[]): boolean {
  return files.some((file) => (MANIFEST_FILES as readonly string[]).includes(file.path) && isValidManifestText(file.bytes.toString("utf8")));
}
