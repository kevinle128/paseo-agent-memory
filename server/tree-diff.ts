import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { skillOfPath, type ChangeFile, type ChangeHunk, type ChangeLine } from "../shared/team-changes";

export interface TreeFileSide {
  bytes: Buffer;
  executable: boolean;
}

/** A plugin tree by package path. */
export type TreeMap = ReadonlyMap<string, TreeFileSide>;

export class GitMissingError extends Error {
  constructor() {
    super("git is not available");
    this.name = "GitMissingError";
  }
}

export class DiffFailedError extends Error {
  constructor() {
    super("git diff failed");
    this.name = "DiffFailedError";
  }
}

export interface DiffOptions {
  /** Absolute path of the git binary, or null when none was found. */
  git: string | null;
  /** A folder the diff may create a temporary folder in. */
  workDir: string;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
}

const DIFF_TIMEOUT_MS = 20_000;
const MAX_DIFF_BYTES = 64 * 1024 * 1024;
const PARALLEL = 8;
const HUNK_HEAD = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const BINARY_LINE = /^Binary files .* differ$/m;

/** User and system git settings are switched off, so the output is the same on every machine. */
function gitEnv(platform: NodeJS.Platform): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: platform === "win32" ? "NUL" : "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
  };
}

function runGit(git: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(git, args, { cwd, env, timeout: timeoutMs, maxBuffer: MAX_DIFF_BYTES, encoding: "buffer", windowsHide: true }, (error, stdout) => {
      if (!error) return resolve(stdout);
      const code: unknown = (error as NodeJS.ErrnoException).code;
      // git diff --no-index exits 1 when the sides differ; any other code is a failure.
      // An xcrun shim without the Command Line Tools also exits 1, but prints no diff.
      if (code === 1 && stdout.length > 0) return resolve(stdout);
      reject(code === "ENOENT" ? new GitMissingError() : new DiffFailedError());
    });
  });
}

/** Reads the hunks of a unified diff. Line text keeps its CR; the "no newline" marker is dropped. */
export function parseUnifiedDiff(output: string): { hunks: ChangeHunk[]; binary: boolean } {
  if (BINARY_LINE.test(output)) return { hunks: [], binary: true };
  const lines = output.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const hunks: ChangeHunk[] = [];
  let hunk: ChangeHunk | null = null;
  let oldNo = 0;
  let newNo = 0;
  for (const line of lines) {
    const head = HUNK_HEAD.exec(line);
    if (head) {
      hunk = {
        oldStart: Number(head[1]),
        oldLines: head[2] === undefined ? 1 : Number(head[2]),
        newStart: Number(head[3]),
        newLines: head[4] === undefined ? 1 : Number(head[4]),
        lines: [],
      };
      hunks.push(hunk);
      oldNo = hunk.oldStart;
      newNo = hunk.newStart;
      continue;
    }
    if (!hunk) continue;
    const text = line.slice(1);
    let entry: ChangeLine;
    if (line.startsWith("+")) entry = { kind: "add", newNo: newNo++, text };
    else if (line.startsWith("-")) entry = { kind: "del", oldNo: oldNo++, text };
    else if (line.startsWith(" ")) entry = { kind: "context", oldNo: oldNo++, newNo: newNo++, text };
    else continue;
    hunk.lines.push(entry);
  }
  return { hunks, binary: false };
}

interface RunOptions {
  git: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}

async function diffOne(folder: string, before: TreeFileSide | undefined, after: TreeFileSide | undefined, run: RunOptions) {
  await mkdir(folder);
  // An empty file stands for the missing side, so an added file is one hunk of added lines.
  await writeFile(join(folder, "old"), before?.bytes ?? Buffer.alloc(0));
  await writeFile(join(folder, "new"), after?.bytes ?? Buffer.alloc(0));
  const out = await runGit(
    run.git,
    ["diff", "--no-index", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "-U3", "--", "old", "new"],
    folder,
    run.env,
    run.timeoutMs,
  );
  return parseUnifiedDiff(out.toString("utf8"));
}

/**
 * The changes from `before` to `after`, sorted by path. A file is added, deleted, or modified by its bytes or its
 * executable bit; the lines come from `git diff --no-index` so they read the way a developer expects.
 */
export async function diffTrees(before: TreeMap, after: TreeMap, options: DiffOptions): Promise<ChangeFile[]> {
  const platform = options.platform ?? process.platform;
  const todo: { path: string; status: ChangeFile["status"]; before?: TreeFileSide; after?: TreeFileSide }[] = [];
  for (const path of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const old = before.get(path);
    const next = after.get(path);
    if (!old && next) todo.push({ path, status: "A", after: next });
    else if (old && !next) todo.push({ path, status: "D", before: old });
    else if (old && next && (!old.bytes.equals(next.bytes) || old.executable !== next.executable)) todo.push({ path, status: "M", before: old, after: next });
  }
  if (todo.length === 0) return [];
  if (!options.git) throw new GitMissingError();
  const root = await mkdtemp(join(options.workDir, "diff-"));
  try {
    const run: RunOptions = { git: options.git, env: gitEnv(platform), timeoutMs: options.timeoutMs ?? DIFF_TIMEOUT_MS };
    const files: ChangeFile[] = [];
    for (let start = 0; start < todo.length; start += PARALLEL) {
      const batch = todo.slice(start, start + PARALLEL);
      const parsed = await Promise.all(batch.map((item, offset) => diffOne(join(root, String(start + offset)), item.before, item.after, run)));
      batch.forEach((item, offset) => {
        const { hunks, binary } = parsed[offset]!;
        const lines = hunks.flatMap((hunk) => hunk.lines);
        files.push({
          path: item.path,
          skill: skillOfPath(item.path),
          status: item.status,
          added: lines.filter((line) => line.kind === "add").length,
          removed: lines.filter((line) => line.kind === "del").length,
          binary,
          hunks,
        });
      });
    }
    return files;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export type MergeFileResult =
  | { kind: "binary" }
  /** `conflicts` is the exit code of git (it stops counting at 127); 0 is a clean merge. */
  | { kind: "merged"; conflicts: number; output: Buffer };

/**
 * `git merge-file -p --diff3` of three versions of one file. The labels are fixed (`mine`, `base`, `server`) and
 * `markerSize` is set by the caller, so it can tell git's markers from the file's own text. A binary file is `binary`, not an error.
 */
export async function mergeFile(mine: Buffer, base: Buffer, server: Buffer, options: DiffOptions, markerSize = 7): Promise<MergeFileResult> {
  if (!options.git) throw new GitMissingError();
  const git = options.git;
  const platform = options.platform ?? process.platform;
  const folder = await mkdtemp(join(options.workDir, "merge-"));
  try {
    await Promise.all([writeFile(join(folder, "mine"), mine), writeFile(join(folder, "base"), base), writeFile(join(folder, "server"), server)]);
    return await new Promise<MergeFileResult>((resolve, reject) => {
      execFile(
        git,
        ["merge-file", "-p", "--diff3", `--marker-size=${markerSize}`, "-L", "mine", "-L", "base", "-L", "server", "mine", "base", "server"],
        { cwd: folder, env: gitEnv(platform), timeout: options.timeoutMs ?? DIFF_TIMEOUT_MS, maxBuffer: MAX_DIFF_BYTES, encoding: "buffer", windowsHide: true },
        (error, stdout, stderr) => {
          if (!error) return resolve({ kind: "merged", conflicts: 0, output: stdout });
          const code: unknown = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT") return reject(new GitMissingError());
          if (typeof code === "number" && code > 0 && code < 128) return resolve({ kind: "merged", conflicts: code, output: stdout });
          if (code === 255 && stderr.toString("utf8").includes("Cannot merge binary files")) return resolve({ kind: "binary" });
          reject(new DiffFailedError());
        },
      );
    });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
