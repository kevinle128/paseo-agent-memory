/** One tail for every read-modify-write of `~/.agent-memory` and `managed.json`. */
export type WorkQueue = <T>(fn: () => Promise<T>) => Promise<T>;

export function createWorkQueue(): WorkQueue {
  let tail: Promise<void> = Promise.resolve();
  return function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = tail.then(fn, fn);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}
