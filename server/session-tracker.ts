import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import type { SessionCounts } from "./account-sync";
import type { Tool } from "./login-store";

const TOOLS: readonly string[] = ["claude", "codex", "agy"];
/** The rows that show a CLI sent a provider request. */
const REQUEST_ROWS = new Set(["req", "ws-open"]);
const POLL_MS = 5_000;
/** The most bytes read from the queue in one step. */
const READ_BYTES = 4 * 1024 * 1024;
/**
 * A Paseo session reaches the recorder with its agent id and no process id, so its end is seen from the agent close
 * and archive hooks. An agent that never reports one stops counting after this much silence.
 */
export const AGENT_IDLE_MS = 60 * 60_000;

export interface SessionTrackerDeps {
  /** The recorder's data directory (the queue lives here). */
  queueDir: string;
  now(): number;
  /** Tests give a fake. The default sends signal 0, which tells whether a process exists and never touches it. */
  isAlive?(pid: number): boolean;
  /** The count of a Client Type went from none to some, or back. Heartbeats carry the counts anyway. */
  onChange(counts: SessionCounts): void;
  log(message: string): void;
  setTimer?(fn: () => void, ms: number): () => void;
}

/** A process that exists but belongs to another user (EPERM) is alive. */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Which CLI processes of each Client Type are running and have sent a provider request. It follows the recorder's queue
 * from the end it had when it started: a row that names a process id (a native CLI) adds that process, and a row that
 * names an agent (a Paseo session) adds that agent. A process counts until it ends, an agent until it is closed or archived.
 */
export function createSessionTracker(deps: SessionTrackerDeps) {
  const alive = deps.isAlive ?? processAlive;
  const pids = new Map<Tool, Set<number>>();
  const agents = new Map<Tool, Map<string, number>>();
  // The queue is read from a byte position: only what was added since the last look is read and parsed, however large the
  // newest segment has grown.
  let file: string | null = null;
  let offset = 0;
  let started = false;
  let stopTimer: (() => void) | undefined;
  let last: SessionCounts = {};
  const qdir = () => join(deps.queueDir, "queue");

  const segments = (): string[] => {
    try {
      return readdirSync(qdir())
        .filter((name) => /^seg-\d+\.jsonl$/.test(name))
        .sort();
    } catch {
      return [];
    }
  };

  /** The text appended to a segment after `from`, up to its last complete line. */
  function readNew(name: string, from: number): { text: string; end: number } | null {
    let fd: number | undefined;
    try {
      const size = statSync(join(qdir(), name)).size;
      if (size <= from) return { text: "", end: from };
      fd = openSync(join(qdir(), name), "r");
      const buffer = Buffer.alloc(Math.min(size - from, READ_BYTES));
      const got = readSync(fd, buffer, 0, buffer.length, from);
      const cut = buffer.subarray(0, got).lastIndexOf(10) + 1;
      return { text: buffer.subarray(0, cut).toString("utf8"), end: from + cut };
    } catch {
      return null;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  function note(row: { kind?: unknown; tool?: unknown; pid?: unknown; agent?: unknown }) {
    if (typeof row.kind !== "string" || !REQUEST_ROWS.has(row.kind) || typeof row.tool !== "string" || !TOOLS.includes(row.tool)) return;
    const tool = row.tool as Tool;
    if (typeof row.pid === "number" && Number.isInteger(row.pid) && row.pid > 0) {
      if (!pids.has(tool)) pids.set(tool, new Set());
      pids.get(tool)!.add(row.pid);
    } else if (typeof row.agent === "string" && row.agent) {
      if (!agents.has(tool)) agents.set(tool, new Map());
      agents.get(tool)!.set(row.agent, deps.now());
    }
  }

  function drain() {
    for (;;) {
      const all = segments();
      if (all.length === 0) return;
      if (file === null || (!all.includes(file) && file < all[0]!)) {
        // Nothing followed yet, or the segment that was followed is gone: start at the oldest one there is.
        file = all[0]!;
        offset = 0;
      } else if (!all.includes(file)) {
        return;
      }
      const chunk = readNew(file, offset);
      if (!chunk) return;
      for (const line of chunk.text.split("\n")) {
        if (!line) continue;
        try {
          note(JSON.parse(line) as Record<string, unknown>);
        } catch {
          // A damaged line says nothing.
        }
      }
      offset = chunk.end;
      const next = all[all.indexOf(file) + 1];
      const size = (() => {
        try {
          return statSync(join(qdir(), file!)).size;
        } catch {
          return offset;
        }
      })();
      // More in this segment (a large step was cut): read on. A cut last line of a segment the writer left is skipped.
      if (offset < size && chunk.text !== "") continue;
      if (!next) return;
      file = next;
      offset = 0;
    }
  }

  function prune() {
    for (const set of pids.values()) for (const pid of [...set]) if (!alive(pid)) set.delete(pid);
    const cutoff = deps.now() - AGENT_IDLE_MS;
    for (const map of agents.values()) for (const [agent, seen] of [...map]) if (seen < cutoff) map.delete(agent);
  }

  function counts(): SessionCounts {
    const out: SessionCounts = {};
    for (const tool of TOOLS as Tool[]) out[tool] = (pids.get(tool)?.size ?? 0) + (agents.get(tool)?.size ?? 0);
    return out;
  }

  /** Looks at the queue and the processes once; tells the owner when a count went from none to some or back. */
  function refresh(): SessionCounts {
    if (started) drain();
    prune();
    const now = counts();
    const moved = (TOOLS as Tool[]).some((tool) => ((last[tool] ?? 0) > 0) !== ((now[tool] ?? 0) > 0));
    last = now;
    if (moved) deps.onChange(now);
    return now;
  }

  return {
    /** Starts at the end of the queue: a request that was made before this run says nothing about what runs now. */
    start() {
      if (started) return;
      started = true;
      // The end of the queue as it is now.
      const all = segments();
      file = all.at(-1) ?? null;
      try {
        offset = file ? statSync(join(qdir(), file)).size : 0;
      } catch {
        offset = 0;
      }
      const set = deps.setTimer ?? ((fn, ms) => {
        const timer = setInterval(fn, ms);
        timer.unref?.();
        return () => clearInterval(timer);
      });
      stopTimer = set(() => refresh(), POLL_MS);
    },
    stop() {
      stopTimer?.();
      stopTimer = undefined;
      started = false;
      file = null;
      offset = 0;
      pids.clear();
      agents.clear();
      last = {};
    },
    /** A Paseo agent was closed or archived. */
    agentEnded(agent: string) {
      for (const map of agents.values()) map.delete(agent);
      refresh();
    },
    /** The live counts now; heartbeats call this. */
    counts: refresh,
    refresh,
  };
}

export type SessionTracker = ReturnType<typeof createSessionTracker>;
