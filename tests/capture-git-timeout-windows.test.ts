import type { SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitSnapshotError, createGitCapture } from "../server/capture-git";

const mock = vi.hoisted(() => ({ spawn: (_file: string, _args: string[], _options: SpawnOptions): unknown => undefined }));
vi.mock("node:child_process", async (load) => ({ ...(await load<typeof import("node:child_process")>()), spawn: (file: string, args: string[], options: SpawnOptions) => mock.spawn(file, args, options) }));

// Saved before the fake timers: the file system needs real time.
const realTimeout = setTimeout;
const pause = (ms: number) => new Promise<void>((resolve) => void realTimeout(resolve, ms));
const platform = process.platform;
let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cap-git-win-"));
  Object.defineProperty(process, "platform", { value: "win32" });
  // The fake children have made-up pids: no signal may reach a real process group with that id.
  vi.spyOn(process, "kill").mockImplementation(() => true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  Object.defineProperty(process, "platform", { value: platform });
  rmSync(root, { recursive: true, force: true });
});

function fakeChild() {
  const child = Object.assign(new EventEmitter(), {
    pid: 4242,
    exitCode: null as number | null,
    signalCode: null,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
    unref() {},
    end(code: number) {
      child.exitCode = code;
      child.stdout.end();
      child.stderr.end();
      child.emit("exit", code);
      child.emit("close", code);
    },
  });
  return child;
}
type Child = ReturnType<typeof fakeChild>;

/** A spawn where every git command answers at once, except the one with `hang` in its arguments; `taskkill` says how the stop goes. */
function fakeSpawn(hang: string, taskkill: "ends git" | "fails" | "never ends") {
  const seen = { git: undefined as Child | undefined, options: undefined as SpawnOptions | undefined, stops: [] as string[][], cutBeforeStop: false };
  mock.spawn = (file, args, options) => {
    const child = fakeChild();
    if (/taskkill\.exe$/i.test(file)) {
      seen.stops.push(args);
      const git = seen.git!;
      seen.cutBeforeStop = git.stdout.destroyed;
      if (taskkill !== "never ends")
        queueMicrotask(() => {
          if (taskkill === "ends git") git.end(1);
          child.emit("exit", taskkill === "fails" ? 1 : 0);
        });
      return child;
    }
    const command = args.slice(2).join(" ");
    if (command.includes(hang)) {
      seen.git = child;
      seen.options = options;
      // More than the inline size, so that a patch needs the spool.
      if (hang === "diff") child.stdout.write(Buffer.alloc(100_000));
    } else
      queueMicrotask(() => {
        const answer = command === "rev-parse --show-toplevel" ? root : command === "rev-parse HEAD" || command.startsWith("hash-object") ? "1".repeat(40) : "";
        child.stdout.write(answer);
        child.end(0);
      });
    return child;
  };
  return seen;
}

async function until(done: () => boolean, what: string) {
  for (let i = 0; i < 500 && !done(); i++) await pause(10);
  expect(done(), what).toBe(true);
}

/** `rev-parse --verify` runs with `ok`: an exit code that says "no" is an answer for it. */
const OK_COMMAND = "rev-parse --verify";
const link = () => createGitCapture({ dir: join(root, "spool"), now: () => 1 }).link({ cwd: root, task: "task-1", prev: undefined });

async function expired(seen: ReturnType<typeof fakeSpawn>) {
  let outcome: unknown = "still running";
  void link().then(
    () => (outcome = "resolved"),
    (error: unknown) => (outcome = error),
  );
  await until(() => seen.git !== undefined, "git started");
  await vi.advanceTimersByTimeAsync(120_000);
  return () => outcome;
}

function expectTimeout(outcome: unknown) {
  expect(outcome).toBeInstanceOf(GitSnapshotError);
  expect((outcome as Error).message).toContain("git rev-parse failed (timeout):");
}

describe("a git command that has to stop on Windows", () => {
  it("ends the process tree with taskkill, and an exit code 1 is still a timeout", async () => {
    const seen = fakeSpawn(OK_COMMAND, "ends git");
    const outcome = await expired(seen);
    await until(() => outcome() !== "still running", "the call returned");
    expectTimeout(outcome());
    expect(seen.options).toMatchObject({ detached: false });
    expect(seen.stops).toEqual([["/PID", "4242", "/T", "/F"]]);
    expect(seen.cutBeforeStop).toBe(false);
    expect(seen.git!.kill).not.toHaveBeenCalled();
  });

  it("kills git itself when taskkill fails", async () => {
    const seen = fakeSpawn(OK_COMMAND, "fails");
    const outcome = await expired(seen);
    await until(() => outcome() !== "still running", "the call returned");
    expectTimeout(outcome());
    expect(seen.git!.kill).toHaveBeenCalledTimes(1);
  });

  it("waits 5 s for a taskkill that does not end, then kills git itself and returns", async () => {
    const seen = fakeSpawn(OK_COMMAND, "never ends");
    const outcome = await expired(seen);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(seen.git!.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await until(() => outcome() !== "still running", "the call returned");
    expectTimeout(outcome());
    expect(seen.git!.kill).toHaveBeenCalledTimes(1);
  });

  it("does not cut the output of git before taskkill when the output cannot be kept", async () => {
    writeFileSync(join(root, "file"), "");
    const seen = fakeSpawn("diff", "ends git");
    const call = createGitCapture({ dir: join(root, "file", "spool"), now: () => 1 }).take({ cwd: root, task: "task-1", pane: "pane-1", prev: undefined });
    await expect(call).rejects.toThrow(GitSnapshotError);
    expect(seen.stops).toHaveLength(1);
    expect(seen.cutBeforeStop).toBe(false);
  });
});
