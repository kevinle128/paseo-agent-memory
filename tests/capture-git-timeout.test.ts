import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitSnapshotError, createGitCapture } from "../server/capture-git";

// Saved before the fake timers: waiting for a real process needs real time.
const realTimeout = setTimeout;
const pause = (ms: number) => new Promise<void>((resolve) => void realTimeout(resolve, ms));
const path = process.env.PATH;
let root = "";
let pids = "";
let ready = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cap-git-stop-"));
  pids = join(root, "pids");
  ready = join(root, "ready");
});
afterEach(() => {
  vi.useRealTimers();
  process.env.PATH = path;
  for (const pid of recorded()) if (alive(pid)) process.kill(pid, "SIGKILL");
  rmSync(root, { recursive: true, force: true });
});

const recorded = () => (existsSync(pids) ? readFileSync(pids, "utf8").split("\n").filter(Boolean).map(Number) : []);
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
async function until(done: () => boolean, what: string) {
  for (let i = 0; i < 500 && !done(); i++) await pause(10);
  expect(done(), what).toBe(true);
}

/** Puts a `git` script first in PATH; it answers the commands of a snapshot, and `cases` come before those answers. */
function fakeGit(cases: string) {
  const script = `#!/bin/sh
shift 2
case "$*" in
${cases}
  "rev-parse --show-toplevel") echo '${root}' ;;
  "rev-parse --show-superproject-working-tree") ;;
  "rev-parse HEAD") echo 1111111111111111111111111111111111111111 ;;
  "rev-parse --verify"*) exit 1 ;;
  "hash-object -t tree --stdin") echo 4b825dc642cb6eb9a060e54bf8d69288fbee4904 ;;
esac
`;
  writeFileSync(join(root, "git"), script);
  chmodSync(join(root, "git"), 0o755);
  process.env.PATH = `${root}${delimiter}${path}`;
}

/** A fake git that records itself and a long child that holds its stdout, then waits for the child. */
const hang = () => `echo $$ >> '${pids}'; sleep 30 & echo $! >> '${pids}'; : > '${ready}'; wait`;

const capture = (dir = join(root, "spool")) => createGitCapture({ dir, now: () => 1 });
const link = () => capture().link({ cwd: root, task: "task-1", prev: undefined });

/** The error of a call, or a failed assertion when the call does not return in a few seconds of real time. */
async function failure(call: Promise<unknown>): Promise<Error> {
  const outcome = await Promise.race([call.then(() => "resolved" as const, (error: Error) => error), pause(5_000).then(() => "still running" as const)]);
  expect(outcome).toBeInstanceOf(GitSnapshotError);
  return outcome as Error;
}

/** Runs `call`, and passes the time limit of git once the fake git says it is ready. */
async function expired(call: () => Promise<unknown>, meanwhile: () => Promise<void> = async () => {}) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const running = call();
  running.catch(() => undefined);
  await until(() => existsSync(ready), "the fake git started");
  await meanwhile();
  await vi.advanceTimersByTimeAsync(120_000);
  return failure(running);
}

describe.skipIf(process.platform === "win32")("a git command that has to stop", () => {
  it("stops git and its child when the time limit passes", async () => {
    fakeGit(`"rev-parse --show-toplevel") ${hang()} ;;`);
    expect((await expired(link)).message).toContain("git rev-parse failed (timeout):");
    const started = recorded();
    expect(started).toHaveLength(2);
    await until(() => !started.some(alive), "git and its child are gone");
  }, 30_000);

  it("returns at the time limit when a process outside the group holds stdout", async () => {
    const outside = `const c = require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { detached: true, stdio: ["ignore", 1, "ignore"] }); require("fs").appendFileSync(process.argv[1], c.pid + "\\n"); c.unref();`;
    fakeGit(`"rev-parse --show-toplevel") '${process.execPath}' -e '${outside}' '${pids}'; : > '${ready}'; sleep 30 & echo $! >> '${pids}'; wait ;;`);
    expect((await expired(link)).message).toContain("(timeout)");
    expect(alive(recorded()[0]!), "the process that left the group is not killed").toBe(true);
  }, 30_000);

  it("does not call a signal from another program a timeout", async () => {
    fakeGit(`"rev-parse --show-toplevel") kill -TERM $$ ;;`);
    const error = await failure(link());
    expect(error.message).toContain("git rev-parse failed:");
    expect(error.message).not.toContain("(timeout)");
  }, 30_000);

  it("fails with a snapshot error when there is no git", async () => {
    process.env.PATH = join(root, "empty");
    expect((await failure(link())).message).toContain("git rev-parse failed:");
  }, 30_000);

  it("stops git and its child when the output cannot be kept", async () => {
    // More than the inline size, so that the patch needs the spool; the spool path is under a file and cannot be made.
    writeFileSync(join(root, "file"), "");
    fakeGit(`*" diff "*) echo $$ >> '${pids}'; sleep 30 & echo $! >> '${pids}'; head -c 100000 /dev/zero; wait ;;`);
    const error = await failure(capture(join(root, "file", "spool")).take({ cwd: root, task: "task-1", pane: "pane-1", prev: undefined }));
    expect(error.message).toContain("ENOTDIR");
    const started = recorded();
    expect(started).toHaveLength(2);
    await until(() => !started.some(alive), "git and its child are gone");
  }, 30_000);

  it("stops what git left behind when the output cannot be kept after git ended", async () => {
    writeFileSync(join(root, "file"), "");
    // Git ends at once; what it started writes the output later, so the failure comes after git has gone.
    fakeGit(`*" diff "*) echo $$ >> '${pids}'; (sleep 1; head -c 100000 /dev/zero; exec sleep 30) & echo $! >> '${pids}' ;;`);
    const error = await failure(capture(join(root, "file", "spool")).take({ cwd: root, task: "task-1", pane: "pane-1", prev: undefined }));
    expect(error.message).toContain("ENOTDIR");
    const started = recorded();
    expect(started).toHaveLength(2);
    await until(() => !started.some(alive), "git and its child are gone");
  }, 30_000);

  it("leaves no temporary file and no timer when the time limit passes while a value is written", async () => {
    const spool = join(root, "spool");
    fakeGit(`*" diff "*) echo $$ >> '${pids}'; head -c 100000 /dev/zero; : > '${ready}'; sleep 30 & echo $! >> '${pids}'; wait ;;`);
    const temporary = () => readdirSync(spool).filter((name) => name.startsWith(".tmp-"));
    const error = await expired(
      () => capture(spool).take({ cwd: root, task: "task-1", pane: "pane-1", prev: undefined }),
      () => until(() => existsSync(spool) && temporary().length === 1, "the value is being written"),
    );
    expect(error.message).toContain("(timeout)");
    expect(temporary()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  }, 30_000);

  it("leaves a child of a git that ended by itself", async () => {
    fakeGit(`"rev-parse --show-toplevel") sleep 30 >/dev/null 2>&1 </dev/null & echo $! >> '${pids}'; echo '${root}' ;;`);
    await link();
    expect(recorded()).toHaveLength(1);
    await pause(100);
    expect(alive(recorded()[0]!)).toBe(true);
  }, 30_000);
});
