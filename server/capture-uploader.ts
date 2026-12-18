import { randomUUID, createHash } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { lastSeq, pruneBelow, readQueue, type QueueRow } from "./recorder-queue.mjs";
import { redactRow } from "./capture-redact";
import { writeAtomic } from "./harness-files";
import type { InjectionEntry } from "./injection";
import type { Tool } from "./login-store";

/**
 * Sends what the recorder kept to Core, exactly once.
 *
 * A cursor runs over the queue numbers. A batch is the rows after the cursor (at most `batchRows`, at most 4 MiB) and the turn
 * marks whose last row is inside it; its id is made from the stream, the range and the marks, so the same batch has the same id
 * whatever number of times it is sent. The cursor moves only after Core answers that it holds the batch, so a lost answer
 * costs one more send, never a hole and never a second copy. A turn end is noted in memory at once and written to the state
 * file through the serial line. Its end number is taken by its own timer (after the short wait that lets the last rows of
 * the turn reach the queue) or when the agent's next turn starts, whichever is first, so a send in progress never moves it.
 */

export interface CaptureMark {
  turn_id: string;
  session_id: string;
  tool: Tool;
  key: { agent?: string | null; pid?: number | null };
  end_seq: number;
  ended_at: number;
  injected?: string | null;
  /** Git remote and toplevel of the folder of the session. Core turns them into the project of the turn. */
  git_remote?: string;
  git_toplevel?: string;
  /** The pane's Plane task id, or null when the pane has no link. Absent for a native turn, which has no pane. */
  task_id?: string | null;
}

export interface CaptureBatchBody {
  batch_id: string;
  stream_id: string;
  from_seq: number;
  to_seq: number;
  rows: QueueRow[];
  turns: CaptureMark[];
}

/** Core's answer. A thrown error is a network failure. */
export interface CaptureReply {
  status: number;
  code?: string;
  duplicate?: boolean;
  /** For a 409: the number Core holds the stream up to. */
  through?: number;
}

export interface TurnEnd {
  tool: Tool;
  /** The Paseo agent id, or the session id a native hook reported. */
  session: string;
  agent?: string | null;
  pid?: number | null;
  /** The folder the session ran in; the git identity of the turn comes from it. */
  cwd?: string | null;
  /** The Plane task id of the pane, `null` when the pane has no link. Left out for a native turn end. */
  task?: string | null;
}

interface PendingEnd extends TurnEnd {
  at: number;
  /** The newest queue number when the turn's wait ended or the agent's next turn started. */
  end_seq?: number;
}

interface State {
  streamId: string;
  cursor: number;
  pending: PendingEnd[];
  marks: CaptureMark[];
  lastEndAt: Record<string, number>;
  turnCount: Record<string, number>;
}

export interface CaptureUploaderDeps {
  /** The plugin's private data directory (the state file lives here). */
  dir: string;
  /** The recorder's data directory (the queue lives here). */
  queueDir: string;
  post(batch: CaptureBatchBody): Promise<CaptureReply>;
  /** True while the queue may still hold rows of an earlier login: nothing is sent. */
  paused?(): boolean;
  injections: { list(session: string): Promise<InjectionEntry[]> };
  now(): number;
  log(message: string): void;
  batchRows?: number;
  /** How long after a turn end the end number is taken: the last rows of the turn reach the queue in that time. */
  settleMs?: number;
  setTimer?(fn: () => void, ms: number): () => void;
  /** The git remote and toplevel of a folder. Without it no turn gets a project. */
  git?(cwd: string): Promise<{ toplevel: string | null; remote: string | null }>;
}

const BATCH_BYTES = 4 * 1024 * 1024;
const BACKOFF_START_MS = 2_000;
const BACKOFF_MAX_MS = 60_000;
const BAD_BATCH_TRIES = 5;
const MARKS_PER_BATCH = 200;
const MARK_BYTES = 1024 * 1024;

export function createCaptureUploader(deps: CaptureUploaderDeps) {
  const file = join(deps.dir, "capture-state.json");
  const batchRows = deps.batchRows ?? 200;
  const settleMs = deps.settleMs ?? 1500;
  let state: State = { streamId: randomUUID(), cursor: 0, pending: [], marks: [], lastEndAt: {}, turnCount: {} };
  let failures = 0;
  let nextTryAt = 0;
  let badTries = 0;
  /** Rows in the next batch; cut down after a batch that Core refuses, built up again after each ack. */
  let limit = batchRows;
  /** Marks in the next batch; cut down the same way as `limit`. */
  let markCap = MARKS_PER_BATCH;
  /** After Core refused a batch of rows and marks together, rows and marks go apart so that a bad one cannot hold back a good one. */
  let mode: "both" | "rows" | "marks" = "both";
  let running: Promise<unknown> = Promise.resolve();
  const settleTimers = new Set<() => void>();

  /** A line about a fault that stays (a damaged line, an unreadable segment) is logged once, not at every tick. */
  const logged = new Set<string>();
  const logOnce = (line: string) => {
    if (!logged.has(line)) {
      logged.add(line);
      deps.log(line);
    }
  };
  /**
   * The state file has its own line, apart from the send line: a write never waits for Core. Writes run one at a time and
   * each one takes the state as it is when it runs, so the newest write always holds the newest state.
   */
  let writing: Promise<unknown> = Promise.resolve();
  const onDisk = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = writing.then(fn, fn);
    writing = run.catch(() => undefined);
    return run;
  };
  const save = () => onDisk(() => writeAtomic(file, JSON.stringify(state), true));
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = running.then(fn, fn);
    running = run.catch(() => undefined);
    return run;
  };

  // One load for every caller: a turn end noted outside the serial line must not be overwritten by a second load.
  let loading: Promise<void> | undefined;
  const load = () => (loading ??= readState());
  async function readState() {
    try {
      const parsed = JSON.parse(await readFile(file, "utf8")) as Partial<State>;
      state = { ...state, ...parsed, pending: parsed.pending ?? [], marks: parsed.marks ?? [], lastEndAt: parsed.lastEndAt ?? {}, turnCount: parsed.turnCount ?? {} };
    } catch {
      // no state yet, or an unreadable one: a new stream starts, which Core takes as it is
    }
  }

  /** Fixes the boundary of a pending end now, synchronously, so rows that arrive later never extend it. A queue that cannot be read leaves it open. */
  function closeEnd(p: PendingEnd) {
    if (p.end_seq !== undefined) return;
    const n = lastSeq(deps.queueDir);
    if (n !== null) p.end_seq = n;
  }

  /** The git identity of the folder of a turn, or nothing: a turn without it gets no project and still uploads. */
  async function gitMarkOf(cwd: string | null | undefined): Promise<Pick<CaptureMark, "git_remote" | "git_toplevel">> {
    if (!cwd || !deps.git) return {};
    try {
      const id = await deps.git(cwd);
      return { ...(id.remote ? { git_remote: id.remote } : {}), ...(id.toplevel ? { git_toplevel: id.toplevel } : {}) };
    } catch {
      return {};
    }
  }

  /** The injected recall of the turn that ends now: the newest one noted for the session since the previous end. */
  async function injectedFor(session: string, since: number, until: number): Promise<string | null> {
    try {
      const entries = (await deps.injections.list(session)).filter((e) => Date.parse(e.at) > since && Date.parse(e.at) <= until);
      return entries.at(-1)?.text ?? null;
    } catch {
      return null;
    }
  }

  /** Pending ends whose boundary is fixed (or whose wait is over) become marks. */
  async function finalize(all: boolean) {
    const due: PendingEnd[] = [];
    for (const p of state.pending) {
      if (!all && p.end_seq === undefined && deps.now() - p.at < settleMs) continue;
      closeEnd(p);
      due.push(p);
    }
    // A queue that cannot be read now has no known end: such turn ends stay pending and are placed at the next tick.
    const ready = due.filter((p) => p.end_seq !== undefined);
    if (ready.length < due.length) logOnce("capture: the queue cannot be read; turn ends wait");
    if (ready.length === 0) return;
    // Everything that waits is looked up first; the state then changes in one step, so a write from outside the send line
    // never holds a mark whose pending end is still there.
    const since: Record<string, number> = { ...state.lastEndAt };
    const extra: Pick<CaptureMark, "injected" | "git_remote" | "git_toplevel">[] = [];
    for (const p of ready) {
      extra.push({ injected: await injectedFor(p.session, since[p.session] ?? 0, p.at), ...(await gitMarkOf(p.cwd)) });
      since[p.session] = p.at;
    }
    ready.forEach((p, i) => {
      const n = (state.turnCount[p.session] ?? 0) + 1;
      state.turnCount[p.session] = n;
      state.marks.push({
        turn_id: `${p.session}:${n}`, session_id: p.session, tool: p.tool, key: p.agent ? { agent: p.agent, pid: null } : { agent: null, pid: p.pid ?? null },
        end_seq: p.end_seq!, ended_at: p.at, ...extra[i]!,
        ...(p.task !== undefined ? { task_id: p.task } : {}),
      });
      state.lastEndAt[p.session] = p.at;
    });
    state.pending = state.pending.filter((p) => !ready.includes(p));
    await save();
  }

  async function resetIfQueueStartedOver() {
    const newest = lastSeq(deps.queueDir);
    // Only a queue that was read and is empty or behind the cursor started over; a failed read keeps the stream and the marks.
    if (newest !== null && newest < state.cursor) {
      deps.log("capture: the queue starts again from 1; a new stream begins");
      state = { ...state, streamId: randomUUID(), cursor: 0, marks: [], pending: state.pending };
      await save();
    }
  }

  const sizeOf = (r: QueueRow) => (r.raw?.length ?? 0) + (r.req?.length ?? 0) + (r.res?.length ?? 0) + 200;

  /** Core holds the batch: the cursor moves (never past what Core says it holds), the marks in it are done, and the segments below the cursor can go. */
  async function acked(to: number, turns: CaptureMark[], through?: number) {
    state.cursor = through === undefined ? to : Math.min(to, through);
    state.marks = state.marks.filter((m) => !turns.includes(m));
    failures = 0;
    badTries = 0;
    limit = Math.min(batchRows, limit * 2);
    markCap = Math.min(MARKS_PER_BATCH, markCap * 2);
    await save();
    pruneBelow(deps.queueDir, state.cursor);
  }

  /**
   * The marks of the next batch, oldest first, at most `markCap` and 1 MiB. A mark above 1 MiB cannot share a batch: it goes
   * alone, and only after its rows are stored, so Core never gets a turn end ahead of the rows it closes.
   */
  function pickMarks(to: number): { marks: CaptureMark[]; solo: boolean } {
    const marks: CaptureMark[] = [];
    let bytes = 0;
    for (const m of state.marks) {
      if (m.end_seq > to) continue;
      // Bytes on the wire, not UTF-16 code units: injected text may hold any letters.
      const size = Buffer.byteLength(JSON.stringify(m), "utf8");
      if (size > MARK_BYTES) return marks.length === 0 && m.end_seq <= state.cursor ? { marks: [m], solo: true } : { marks, solo: false };
      if (marks.length >= markCap || bytes + size > MARK_BYTES) break;
      marks.push(m);
      bytes += size;
    }
    return { marks, solo: false };
  }

  /** Halves what the next batch carries; false when it is already one row or one mark. */
  function shrink(rows: number, marks: number): boolean {
    if (rows > 1) limit = Math.floor(rows / 2);
    else if (marks > 1) markCap = Math.floor(marks / 2);
    else return false;
    return true;
  }

  /** Sends batches until nothing is left or one fails. */
  async function pump(): Promise<"idle" | "sent" | "failed" | "waiting"> {
    await load();
    if (deps.paused?.() || deps.now() < nextTryAt) return "waiting";
    await finalize(false);
    await resetIfQueueStartedOver();
    let sent = false;
    for (;;) {
      let rows: QueueRow[] = [];
      if (mode !== "marks") {
        const { rows: all, stalled } = readQueue(deps.queueDir, state.cursor, limit, logOnce);
        if (stalled) logOnce(`capture: cannot read the queue (${stalled.file}: ${stalled.error}); rows after it wait`);
        let bytes = 0;
        for (const r of all) {
          if (rows.length > 0 && bytes + sizeOf(r) > BATCH_BYTES) break;
          rows.push(r);
          bytes += sizeOf(r);
        }
      }
      let to = rows.at(-1)?.seq ?? state.cursor;
      // A mark rides the batch that holds its last row; one whose rows are already sent goes with the next batch.
      const picked = mode === "rows" ? { marks: [], solo: false } : pickMarks(to);
      const turns = picked.marks;
      if (picked.solo) {
        rows = [];
        to = state.cursor;
      }
      if (rows.length === 0 && turns.length === 0) {
        if (mode === "both") return sent ? "sent" : "idle";
        mode = "both";
        continue;
      }
      const from = state.cursor + 1;
      const marksHash = turns.length ? `:${createHash("sha256").update(turns.map((t) => t.turn_id).join("|")).digest("hex").slice(0, 12)}` : "";
      const batch: CaptureBatchBody = { batch_id: `${state.streamId}:${from}-${to}${marksHash}`, stream_id: state.streamId, from_seq: from, to_seq: to, rows: rows.map(redactRow), turns };
      let reply: CaptureReply;
      try {
        reply = await deps.post(batch);
      } catch (error) {
        // A timeout is no sign that the same batch will pass the next time: send less.
        shrink(rows.length, turns.length);
        return backoff(`could not reach Core (${(error as Error).message.slice(0, 40)})`);
      }
      if (reply.status === 200) {
        const before = state.cursor;
        await acked(to, turns, reply.through);
        // Core holds less than it was sent, and nothing new: sending again at once would loop.
        if (rows.length > 0 && state.cursor <= before) return backoff(`Core holds the stream only up to ${reply.through}`);
        mode = mode === "rows" ? "marks" : "both";
        sent = true;
        continue;
      }
      if (reply.status === 409 && reply.code === "gap" && typeof reply.through === "number") {
        deps.log(`capture: Core holds the stream up to ${reply.through}; sending again from there`);
        // Only a step back makes progress; the same gap again would loop at once.
        if (reply.through >= state.cursor) return backoff(`Core reports a gap at ${reply.through}`);
        state.cursor = reply.through;
        await save();
        continue;
      }
      if (reply.status === 400 || reply.status === 413) {
        // Core checks rows and marks apart. With both in the batch, find out which side it is before anything is cut or dropped.
        if (rows.length > 0 && turns.length > 0) {
          mode = "rows";
          continue;
        }
        if (shrink(rows.length, turns.length)) continue;
        if (++badTries >= BAD_BATCH_TRIES && rows.length === 1) {
          // One row that Core refuses whatever is done. A placeholder takes its number so Core's count goes on;
          // the row stays in the local queue. Without it every later batch would be a gap.
          deps.log(`capture: Core refuses row ${from}; a placeholder is sent for it`);
          const holes: QueueRow[] = rows.map((r) => ({ seq: r.seq, t: r.t, kind: "skipped" }));
          const skipped: CaptureBatchBody = { batch_id: `${state.streamId}:${from}-${to}:skipped`, stream_id: state.streamId, from_seq: from, to_seq: to, rows: holes, turns: [] };
          let answer: CaptureReply;
          try {
            answer = await deps.post(skipped);
          } catch (error) {
            return backoff(`could not reach Core (${(error as Error).message.slice(0, 40)})`);
          }
          if (answer.status === 200) {
            await acked(to, [], answer.through);
            continue;
          }
        } else if (badTries >= BAD_BATCH_TRIES && turns.length === 1) {
          // One mark that Core refuses on its own: its rows are stored, only the turn end is lost.
          deps.log(`capture: Core refuses the turn end ${turns[0]!.turn_id}; it is dropped`);
          state.marks = state.marks.filter((m) => m !== turns[0]);
          badTries = 0;
          mode = "both";
          await save();
          continue;
        }
      }
      return backoff(`Core answered ${reply.status}`);
    }
  }

  function backoff(why: string): "failed" {
    failures += 1;
    const wait = Math.min(BACKOFF_MAX_MS, BACKOFF_START_MS * 2 ** (failures - 1));
    nextTryAt = deps.now() + wait;
    if (failures === 1 || failures % 10 === 0) deps.log(`capture: ${why}; trying again in ${Math.round(wait / 1000)} s`);
    return "failed";
  }

  return {
    /** Loads the state; ends that were noted before a stop are finished at once. */
    async start() {
      await load();
      await serial(() => finalize(true));
    },
    /** A turn ended. It is noted in memory now and written down in turn; its end number is taken by its own timer, outside the send. */
    async noteTurnEnd(end: TurnEnd) {
      await load();
      const p: PendingEnd = { ...end, at: deps.now() };
      state.pending.push(p);
      const written = serial(save);
      if (settleMs > 0 && deps.setTimer) {
        const cancel = deps.setTimer(() => {
          settleTimers.delete(cancel);
          closeEnd(p);
          // The boundary is written down at once in the file's own line: the mark may wait behind a held send.
          if (p.end_seq !== undefined) void save().catch(() => deps.log("capture: the turn boundary could not be written"));
          void serial(() => finalize(false)).catch(() => undefined);
        }, settleMs + 50);
        settleTimers.add(cancel);
      } else {
        closeEnd(p);
        void serial(() => finalize(false)).catch(() => undefined);
      }
      await written;
    },
    /**
     * A new turn of the agent begins: the boundary of its pending ends is fixed now, before the new turn's first request,
     * so the new turn's rows never extend an earlier turn. The boundary is taken and written down before this returns; the
     * write goes in the file's own line, not behind a send, so the turn never waits for Core and a restart keeps the boundary.
     */
    async noteTurnStart(agent: string) {
      await load();
      const mine = state.pending.filter((p) => (p.agent ?? p.session) === agent);
      for (const p of mine) closeEnd(p);
      // A boundary the settle timer already took may not be on disk yet: every closed end of the agent is written before the turn goes on.
      // An end that finalize already moved to the marks may still be in a write on the file's line: that write is awaited too.
      await (mine.some((p) => p.end_seq !== undefined) ? save() : writing).catch(() => deps.log("capture: the turn boundary could not be written"));
    },
    tick: () => serial(pump),
    status: () => ({ cursor: state.cursor, streamId: state.streamId, pendingMarks: state.marks.length + state.pending.length, nextTryInMs: Math.max(0, nextTryAt - deps.now()), failures }),
    stop() {
      for (const cancel of settleTimers) cancel();
      settleTimers.clear();
    },
    /**
     * A log out or a revoke: what was buffered for the owner (marks hold recalled memory text) goes, the state file is
     * deleted and a new stream starts. It runs in the same line as every other step, so no step sees half of it.
     */
    wipe() {
      for (const cancel of settleTimers) cancel();
      settleTimers.clear();
      return serial(async () => {
        state = { streamId: randomUUID(), cursor: 0, pending: [], marks: [], lastEndAt: {}, turnCount: {} };
        loading = Promise.resolve();
        failures = 0;
        nextTryAt = 0;
        badTries = 0;
        limit = batchRows;
        markCap = MARKS_PER_BATCH;
        mode = "both";
        await onDisk(() => rm(file, { force: true }));
      });
    },
  };
}

export type CaptureUploader = ReturnType<typeof createCaptureUploader>;
