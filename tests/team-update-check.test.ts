import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTeamUpdateCheck, passSettled, TEAM_UPDATE_CHECK_MS } from "../server/team-update-check";
import { TeamChangeErrorCode } from "../shared/team-changes";

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const flush = () => new Promise((resolve) => setImmediate(resolve));

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** A check with a timer that the test fires by hand. */
function rig(options: { random?: () => number } = {}) {
  const timers: { fn: () => void; ms: number; cancelled: boolean }[] = [];
  const state = { stamp: "s1" as string | null };
  const stamp = vi.fn(async () => state.stamp);
  const sync = vi.fn(async (): Promise<unknown> => undefined);
  const log = vi.fn();
  const check = createTeamUpdateCheck({
    stamp,
    sync,
    intervalMs: 1000,
    random: options.random ?? (() => 0.5),
    setTimer: (fn, ms) => {
      const timer = { fn, ms, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    log,
  });
  const fire = async () => {
    timers.at(-1)!.fn();
    await flush();
  };
  return { check, timers, state, stamp, sync, log, fire };
}

/** A pass that reports what the sync pass would report: the stamp when settled, else nothing. */
const reporting = (r: ReturnType<typeof rig>, settled: boolean) =>
  r.sync.mockImplementation(async () => r.check.passEnded(settled ? r.state.stamp! : undefined));

describe("the background check for a changed team catalog", () => {
  it("runs no pass and logs nothing when there is no stamp, as for a signed-out person", async () => {
    const r = rig();
    r.state.stamp = null;
    await r.check.tick();
    expect(r.sync).not.toHaveBeenCalled();
    expect(r.log).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it("runs no pass when the stamp is that of the last settled pass", async () => {
    const r = rig();
    r.check.passEnded("s1");
    await r.check.tick();
    expect(r.sync).not.toHaveBeenCalled();
  });

  it("runs one pass for a new stamp, and none after that stamp settled", async () => {
    const r = rig();
    r.check.passEnded("s0");
    reporting(r, true);
    await r.check.tick();
    await r.check.tick();
    expect(r.sync).toHaveBeenCalledTimes(1);
  });

  it("runs the pass again after a pass that did not settle", async () => {
    const r = rig();
    r.check.passEnded("s1");
    r.check.passEnded(undefined);
    await r.check.tick();
    expect(r.sync).toHaveBeenCalledTimes(1);
  });

  it("sets no second timer and starts no second tick while a pass runs", async () => {
    const r = rig();
    const slow = deferred();
    r.sync.mockImplementation(() => slow.promise);
    r.check.start();
    await r.fire();
    expect(r.timers).toHaveLength(1);
    expect(r.sync).toHaveBeenCalledTimes(1);
    slow.resolve();
    await flush();
    expect(r.timers).toHaveLength(2);
  });

  it.each(["stamp", "sync"] as const)("keeps the loop when %s throws", async (part) => {
    const r = rig();
    r[part].mockRejectedValue(new Error("boom"));
    r.check.start();
    await r.fire();
    expect(r.timers).toHaveLength(2);
  });

  it("cancels the pending timer on stop", () => {
    const r = rig();
    r.check.start();
    r.check.stop();
    expect(r.timers[0]!.cancelled).toBe(true);
  });

  it.each(["stamp", "sync"] as const)("schedules no new tick when it is stopped during %s", async (part) => {
    const r = rig();
    const slow = deferred<never>();
    r[part].mockImplementation(() => slow.promise);
    r.check.start();
    await r.fire();
    r.check.stop();
    slow.resolve("s9" as never);
    await flush();
    expect(r.timers).toHaveLength(1);
    expect(r.sync).toHaveBeenCalledTimes(part === "stamp" ? 0 : 1);
    await r.check.tick();
    expect(r.stamp).toHaveBeenCalledTimes(1);
  });

  it("does not start after it was stopped", () => {
    const r = rig();
    r.check.stop();
    r.check.start();
    expect(r.timers).toHaveLength(0);
  });

  it("waits between half and one and a half intervals", () => {
    const low = rig({ random: () => 0 });
    low.check.start();
    expect(low.timers[0]!.ms).toBe(500);
    const high = rig({ random: () => 0.999 });
    high.check.start();
    expect(high.timers[0]!.ms).toBeGreaterThan(1400);
    expect(high.timers[0]!.ms).toBeLessThan(1500);
    expect(TEAM_UPDATE_CHECK_MS).toBe(600_000);
  });

  it("doubles the wait for each pass in a row that does not settle, up to 16 times", async () => {
    const r = rig();
    reporting(r, false);
    r.check.start();
    for (let i = 0; i < 6; i++) await r.fire();
    expect(r.timers.map((timer) => timer.ms)).toEqual([1000, 2000, 4000, 8000, 16000, 16000, 16000]);
  });

  it("goes back to one interval after a settled pass of the loop", async () => {
    const r = rig();
    reporting(r, false);
    r.check.start();
    await r.fire();
    await r.fire();
    reporting(r, true);
    await r.fire();
    expect(r.timers.at(-1)!.ms).toBe(1000);
  });

  it("goes back to one interval after a settled pass of another caller, and a tick without a pass keeps the wait", async () => {
    const r = rig();
    reporting(r, false);
    r.check.start();
    await r.fire();
    await r.fire();
    // No stamp: no pass, so the wait stays.
    r.state.stamp = null;
    await r.fire();
    expect(r.timers.at(-1)!.ms).toBe(4000);
    r.check.passEnded("other");
    r.state.stamp = "other";
    await r.fire();
    expect(r.timers.at(-1)!.ms).toBe(1000);
  });
});

describe("a settled pass", () => {
  const clean = { listFailed: false, issues: [] };
  const issue = (code: string) => ({ ...clean, issues: [{ kind: "plugin" as const, name: "pengi", teamId: "team-a", code: code as never }] });
  const limited = (code: string, name = "pengi") => ({ limitations: [{ code: code as never, targetId: "codex" as const, name }] });
  const team = new Set(["pengi"]);

  it("is a pass with nothing to report", () => {
    expect(passSettled(clean, null, team)).toBe(true);
    expect(passSettled(clean, { limitations: [] }, team)).toBe(true);
  });

  it("is not a pass whose list failed", () => {
    expect(passSettled({ listFailed: true, issues: [] }, null, team)).toBe(false);
  });

  it.each(["download_failed", "write_failed", "package_rejected"])("is not a pass with %s", (code) => {
    expect(passSettled(issue(code), null, team)).toBe(false);
  });

  it.each(["claude_plugin_command_failed", "codex_plugin_command_failed", "agy_plugin_command_failed", "cursor_plugin_copy_failed", "plugin_hooks_off"])(
    "is not a pass with %s for a team plugin",
    (code) => {
      expect(passSettled(clean, limited(code), team)).toBe(false);
      expect(passSettled(clean, limited(code, "mine"), team)).toBe(true);
    },
  );

  it.each(["folder_taken", "name_conflict", "removal_held", "replaced_local_copy"])("is a pass with %s, which needs the person", (code) => {
    expect(passSettled(issue(code), null, team)).toBe(true);
  });
});

describe("the timer and the merge of a newer team version", () => {
  const pulled = { listFailed: false, issues: [] };
  const settled = (code: string) => passSettled(pulled, null, new Set(), [{ name: "pack", teamId: "t", version: 2, outcome: "not_possible", code: code as never }]);

  it.each(["write_failed", "changed_again", "network", "server_unavailable", "diff_failed"])("tries again after a merge that failed with %s", (code) => {
    expect(settled(code)).toBe(false);
  });

  it.each(TeamChangeErrorCode.options.filter((code) => !["write_failed", "changed_again", "network", "server_unavailable", "diff_failed"].includes(code)))(
    "is settled after a merge that failed with %s",
    (code) => {
      expect(settled(code)).toBe(true);
    },
  );

  it("is settled after a merge and after a conflict, and not while one waits", () => {
    const row = { name: "pack", teamId: "t", version: 2 };
    expect(passSettled(pulled, null, new Set(), [{ ...row, outcome: "merged" }, { ...row, outcome: "conflict", paths: ["a"] }])).toBe(true);
    expect(passSettled(pulled, null, new Set(), [{ ...row, outcome: "waiting" }])).toBe(false);
  });

  it("checks again after the normal time while a merge waits, also after passes that failed", async () => {
    const r = rig();
    r.sync.mockImplementation(async () => r.check.passEnded(undefined));
    r.check.start();
    await r.fire();
    await r.fire();
    expect(r.timers.at(-1)!.ms).toBe(4000);
    r.sync.mockImplementation(async () => r.check.passEnded(undefined, true));
    await r.fire();
    expect(r.timers.at(-1)!.ms).toBe(1000);
    await r.fire();
    expect(r.timers.at(-1)!.ms).toBe(1000);
    expect(r.sync).toHaveBeenCalledTimes(4);
  });
});
