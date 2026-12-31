/**
 * While the daemon runs, nothing tells this machine that the team catalog changed, so a timer asks for the list and
 * runs the sync pass only when the answer differs from the one the last settled pass acted on.
 */
import type { ManagedReport } from "./managed-home";
import type { CatalogSyncResult } from "./team-catalog";

export const TEAM_UPDATE_CHECK_MS = 600_000;

/** A fault that lasts must not cost a full pass at every check: the wait doubles at most this many times. */
const MAX_DOUBLINGS = 4;

/** Failures that a later pass can repair. Every other issue needs the person, and another pass would change nothing. */
const RETRY_ISSUES = new Set(["download_failed", "write_failed", "package_rejected"]);
const RETRY_LIMITATIONS = new Set([
  "claude_plugin_command_failed",
  "codex_plugin_command_failed",
  "agy_plugin_command_failed",
  "cursor_plugin_copy_failed",
  "plugin_hooks_off",
]);

export function passSettled(
  pulled: Pick<CatalogSyncResult, "listFailed" | "issues">,
  report: Pick<ManagedReport, "limitations"> | null,
  teamPlugins: ReadonlySet<string>,
): boolean {
  return (
    !pulled.listFailed &&
    !pulled.issues.some((issue) => RETRY_ISSUES.has(issue.code)) &&
    !report?.limitations.some((row) => RETRY_LIMITATIONS.has(row.code) && teamPlugins.has(row.name))
  );
}

export interface TeamUpdateCheckDeps {
  /** What the catalog looks like now; null when there is nothing to compare. */
  stamp(): Promise<string | null>;
  sync(): Promise<unknown>;
  intervalMs: number;
  random?: () => number;
  /** Returns the cancel of the timer. */
  setTimer(fn: () => void, ms: number): () => void;
  log(message: string): void;
}

export function createTeamUpdateCheck(deps: TeamUpdateCheckDeps) {
  const random = deps.random ?? Math.random;
  let settled: string | undefined;
  let failures = 0;
  let stopped = false;
  let cancel: (() => void) | undefined;

  async function tick(): Promise<void> {
    if (stopped) return;
    const stamp = await deps.stamp().catch(() => null);
    if (stopped || stamp === null || stamp === settled) return;
    try {
      await deps.sync();
    } catch (error) {
      deps.log(`team update pass failed (${error instanceof Error ? error.name : "unknown"})`);
    }
    if (settled !== stamp) failures = Math.min(failures + 1, MAX_DOUBLINGS);
  }

  // The next wait starts when the tick ended, so a slow check or pass never runs two ticks at once.
  function schedule(): void {
    if (stopped) return;
    // The random part spreads machines that started together, so their checks do not reach the server at once.
    cancel = deps.setTimer(() => void tick().finally(schedule), deps.intervalMs * 2 ** failures * (0.5 + random()));
  }

  return {
    start: schedule,
    stop() {
      stopped = true;
      cancel?.();
    },
    tick,
    /** Every pass reports here, whoever started it. `undefined`: it did not settle, so the next check runs one again. */
    passEnded(stamp: string | undefined): void {
      settled = stamp;
      if (stamp !== undefined) failures = 0;
    },
  };
}
