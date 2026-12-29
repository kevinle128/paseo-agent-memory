import { randomBytes, randomUUID, createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { type GitBlobRef, type GitCapture, type GitMark, type PaneGit } from "./capture-git";
import { keepBases, packRow, type Base, type RowPack } from "./capture-pack";
import { lastSeq, readQueue } from "./queue-reader";
import { pruneBelow, type QueueRow } from "./recorder-queue.mjs";
import { createJournal, type JournalOp } from "./capture-journal";
import { redactRow } from "./capture-redact";
import { writeAtomic } from "./harness-files";
import type { InjectionEntry } from "./injection";
import type { Tool } from "./login-store";

/**
 * Sends what the recorder kept to Core, in order, and keeps every row until Core confirms that it holds it.
 *
 * A batch is a run of consecutive queue numbers: each number is a row or stands inside a gap marker (a number that no
 * segment holds). Core answers with two cursors. `through` is how far it has processed; `stored_through` is how far it holds
 * every row exactly (or was told by this plugin that the row is gone). The queue is pruned at `stored_through` only, and the
 * plugin follows both numbers wherever Core puts them. Core also names ranges it waits for (`missing`, `gaps`, `resend`); those
 * go first. No answer means "not sent": the same range goes again, and Core takes a repeat as a duplicate by its batch id,
 * its row digests and its turn ids.
 *
 * A turn end is noted in memory at once and written to the journal (flushed) before the note returns. Its end number is taken
 * by its own timer (after the short wait that lets the last rows of the turn reach the queue) or when the agent's next turn
 * starts, whichever is first, so a send in progress never moves it.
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
  /** The git state of the pane at the turn end: only for a pane with a Plane task, and only when something changed (or the snapshot failed). */
  git?: GitMark;
}

/** What Core needs to put a row, or the text of a mark, back together from the parts it holds. */
export interface PartRef {
  upload_id: string;
  sha256: string;
  size: number;
  total: number;
}

/** One slice of a big row (or of the injected text of a big mark), uploaded before the batch that names it. */
export interface CapturePart extends Omit<PartRef, "size"> {
  stream_id: string;
  seq: number;
  index: number;
  data: string;
}

/** A row whose JSON went up as parts: Core rebuilds it before it stores the batch. */
export interface RowRef {
  seq: number;
  parts: PartRef;
  /** The digest of the row it stands for. */
  d?: string;
  t?: undefined;
  kind?: undefined;
  raw?: undefined;
  req?: undefined;
  res?: undefined;
}

/** A row of which only the new bytes go up; see `capture-pack`. It has no `t` and `kind` of its own, so a Core that does not know it refuses it. */
export interface PackedRow {
  seq: number;
  pack: RowPack;
  /** The digest of the row it stands for. */
  d: string;
  t?: undefined;
  kind?: undefined;
  raw?: undefined;
  req?: undefined;
  res?: undefined;
}

export type WireMark = Omit<CaptureMark, "injected"> & { injected?: string | null | { parts: PartRef }; d?: string };

/** A mark Core is told to give up: its rows are stored, only the turn end is lost. */
export interface LostMark {
  turn_id: string;
  end_seq: number;
  ended_at: number;
  reason: "mark_refused";
}

export interface CaptureBatchBody {
  batch_id: string;
  stream_id: string;
  from_seq: number;
  to_seq: number;
  rows: (QueueRow | RowRef | PackedRow)[];
  turns: WireMark[];
  lost_marks?: LostMark[];
}

export interface Range {
  from: number;
  to: number;
}

/** Core's answer. A thrown error is a network failure. */
export interface CaptureReply {
  status: number;
  code?: string;
  duplicate?: boolean;
  /** How far Core has processed the stream. */
  through?: number;
  /** How far Core holds every row exactly: the queue goes up to here only. */
  storedThrough?: number;
  /** The ranges Core waits for a row of. */
  gaps?: Range[];
  /** How many pieces wait in Core's buffer. */
  buffered?: number;
  /** The ranges whose buffered piece was lost and must be sent again. */
  resend?: Range[];
  /** The hole Core has waited on for 5 pieces: the range to send first. */
  missing?: Range[];
  /** Core takes packed rows. */
  packs?: boolean;
  /** For a 409 `parts_missing`: the part numbers Core lacks. */
  partsMissing?: number[];
  /** For a 409 `parts_missing`: the cut cannot be right, cut again. */
  restart?: boolean;
  /** For a 409 `parts_missing`: the git values whose chunks Core lacks (the listed numbers), or all of them after `restart`. */
  blobsMissing?: { sha256: string; missing?: number[]; restart?: boolean }[];
}

/** The channel cannot take a capture message now. It is not a failure of the route and counts for nothing. */
export class CaptureBusy extends Error {
  constructor() {
    super("capture channel busy");
  }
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
  /** Fixed when the end is noted: the same turn has the same id whatever happens to the state file. */
  turn_id: string;
  at: number;
  /** The newest queue number when the turn's wait ended or the agent's next turn started. */
  end_seq?: number;
  /** The turn belongs to a pane with a Plane task: its git state is taken at the turn end and the mark waits for it. */
  git_wanted?: true;
  /** The snapshot: absent until it is taken, null when nothing changed. It is written to the journal together with `git_next`. */
  git?: GitMark | null;
  /** The pane state after this snapshot. */
  git_next?: PaneGit;
}

/** What the state file holds: cursors and counters only. The turn ends and marks are in the journal. */
interface State {
  streamId: string;
  /** Where Core holds every row. Written as `cursor` too: the field an older plugin prunes by. */
  storedThrough: number;
  cursor: number;
  /** Where Core has processed the stream. */
  through: number;
  /** The ranges Core waits a row for, as its last answer listed them. */
  gaps: Range[];
  /** The message that was out when the plugin stopped, if any. */
  inflight?: { id: string; at: number };
  lastEndAt: Record<string, number>;
  /** No longer used. Kept as it is: a plugin of an older version that runs on this file counts its turn ids from it. */
  turnCount: Record<string, number>;
}

export interface CaptureUploaderDeps {
  /** The plugin's private data directory (the state file lives here). */
  dir: string;
  /** The recorder's data directory (the queue lives here). */
  queueDir: string;
  post(batch: CaptureBatchBody): Promise<CaptureReply>;
  postPart(part: CapturePart): Promise<CaptureReply>;
  /** True while the queue may still hold rows of an earlier login: nothing is sent. */
  paused?(): boolean;
  injections: { list(session: string): Promise<InjectionEntry[]> };
  now(): number;
  log(message: string): void;
  batchRows?: number;
  /** The size a big row is first cut to; it halves while parts keep failing. */
  partBytes?: number;
  /** How long after a turn end the end number is taken: the last rows of the turn reach the queue in that time. */
  settleMs?: number;
  setTimer?(fn: () => void, ms: number): () => void;
  /** The git remote and toplevel of a folder. Without it no turn gets a project. */
  git?(cwd: string): Promise<{ toplevel: string | null; remote: string | null }>;
  /** Takes the git state of a pane at its turn end and gives the spooled values to Core. Without it no turn carries git state. */
  gitCapture?: Pick<GitCapture, "take" | "link" | "chunk" | "keep" | "clear" | "blobs"> & {
    /** The switch of the capture now. It gates new work only: what was taken before still goes up. Synchronous, so no turn starts while it is asked. */
    enabled(): boolean;
  };
}

/** What one capture message may carry (see `CAPTURE_MESSAGE_BYTES`): rows and marks apart, in UTF-8 bytes of JSON before the gzip. */
const ROW_BYTES = 48 * 1024;
/** Many small rows pack well: they are taken up to this much JSON, then cut to the packed size that `ROW_BYTES` of base64 has. */
const FILL_BYTES = 256 * 1024;
const FILL_PACKED_BYTES = (ROW_BYTES * 3) / 4;
/** Core holds the rows of one batch in memory as a whole. */
const WHOLE_BYTES = 8 * 1024 * 1024;
const MARK_BYTES = 12 * 1024;
/** The largest row Core rebuilds (its decoded body limit). A row above it is kept whole in a file before a cut copy goes up. */
const MAX_ROW_BYTES = 96 * 1024 * 1024;
/** What the recorder keeps of one body; the copy of an oversized row is cut to the same. */
const KEEP_LIMIT = 64 * 1024 * 1024;
const PART_START = 48 * 1024;
const PART_FLOOR = 16 * 1024;
/** The most parts Core takes for one value: its limit at the smallest part size. */
const PARTS_MAX = Math.ceil(MAX_ROW_BYTES / (PART_FLOOR - 3));
/** The most parts without an answer at one time. */
const PARTS_AT_ONCE = 8;
/** The most batches without an answer at one time: Core names a hole when 5 batches wait behind it, so there are never that many. */
const BATCHES_AT_ONCE = 4;
/** An answer within the first time lets one more message go out with the others; one over the second time halves their number. */
const PART_FAST_MS = 2_000;
const PART_SLOW_MS = 6_000;
const BACKOFF_START_MS = 2_000;
const BACKOFF_MAX_MS = 60_000;
const BAD_BATCH_TRIES = 5;
const MARKS_PER_BATCH = 200;
/** Ticks in a row that a segment cannot be read before the plugin sends what lies after it. */
const STALL_TICKS = 3;
/** The room the rest of a batch (its header, rows and other marks) may take next to the git state of one mark in one message. */
const HEALTH_MS = 60_000;

/** The base64 of the first 24 bytes of a request: all that Core reads to tell the telemetry of a coding tool, which it does not keep. */
const TELEMETRY_HEAD = Buffer.from("POST /api/event_logging/", "latin1").toString("base64");

const gzipAsync = promisify(gzip);
const sha256 = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
const rangeKey = (r: { from: number; until?: number | null; to?: number }) => `${r.from}-${r.until ?? r.to ?? ""}`;
const byEnd = (a: CaptureMark, b: CaptureMark) => a.end_seq - b.end_seq || a.ended_at - b.ended_at || (a.turn_id < b.turn_id ? -1 : a.turn_id > b.turn_id ? 1 : 0);

/** The one row or mark text of a batch that goes up as parts. Part state lives in memory: a restart cuts the item again. */
interface Big {
  /** `row:<seq>` or `mark:<turn_id>`. */
  key: string;
  /** The number the parts are staged under: the row's number, or the end number of the mark. */
  seq: number;
  buf: Buffer;
  /** A packed row is base64, which packs to 3/4: its parts can be 5/3 as long and still fit in a message. */
  packed: boolean;
  sha256: string;
  uploadId: string;
  /** End offset of each part in `buf`. */
  ends: number[];
  acked: Set<number>;
  missingTries: number;
}

/** The longest cut of `buf` into pieces of at most `partBytes`, never inside a UTF-8 character. */
function cutEnds(buf: Buffer, partBytes: number): number[] {
  const ends: number[] = [];
  for (let start = 0; start < buf.length; start = ends.at(-1)!) {
    let end = Math.min(buf.length, start + partBytes);
    while (end < buf.length && (buf[end]! & 0xc0) === 0x80) end--;
    ends.push(end);
  }
  return ends;
}

/** A failure of the route rather than a verdict of Core: the same bytes may pass the next time, smaller ones more likely. */
const isTransfer = (r: CaptureReply) => r.status === 408 || r.status === 502 || r.status === 504 || (r.status === 400 && !r.code);

/** The first number of each segment file, oldest first; null when the queue folder cannot be listed. */
function segmentFirsts(queueDir: string): number[] | null {
  try {
    return readdirSync(join(queueDir, "queue"))
      .flatMap((f) => /^seg-(\d+)\.jsonl$/.exec(f)?.[1] ?? [])
      .map(Number)
      .sort((a, b) => a - b);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
  }
}

/** A row ready to send: redacted once, with its size in UTF-8 bytes of JSON. */
interface Prepared {
  /** What goes in the batch: the row with its digest, or a gap marker. */
  wire: QueueRow | PackedRow;
  /** What a cut into parts carries: the redacted row without its digest (what the digest covers), or the packed row. */
  json: string;
  size: number;
  /** What the batch id takes from this row. */
  key: string;
  /** The row as the queue holds it. A marker has none. */
  queued?: QueueRow;
  /** A packed row: what later rows can copy from it once Core has it, and the size of the whole row. */
  base?: Base;
  whole?: number;
}

export function createCaptureUploader(deps: CaptureUploaderDeps) {
  const file = join(deps.dir, "capture-state.json");
  const streamFile = join(deps.queueDir, "queue", "capture-stream");
  const journal = createJournal<PendingEnd, CaptureMark>(join(deps.queueDir, "queue", "capture-marks.jsonl"));
  const batchRows = deps.batchRows ?? 500;
  const settleMs = deps.settleMs ?? 1500;
  let state: State = { streamId: randomUUID(), storedThrough: 0, cursor: 0, through: 0, gaps: [], lastEndAt: {}, turnCount: {} };
  /** Turn ends that wait for their end number, and marks Core has not confirmed (oldest end first). Both are in the journal. */
  let pending: PendingEnd[] = [];
  let marks: CaptureMark[] = [];
  /** The git state of each pane after its last stored snapshot. A snapshot moves it in the journal line that holds the snapshot. */
  let panes = new Map<string, PaneGit>();
  const panesFile = join(deps.dir, "capture-git-panes.json");
  /** Turn ends whose snapshot is being taken, and the tail of each pane's snapshots (a pane's snapshots run one after the other). */
  const snapshots = new Set<string>();
  let snapshotGen = 0;
  const paneChain = new Map<string, Promise<unknown>>();
  let sweeping: Promise<void> | null = null;
  /** Chunk uploads that Core asked for and then asked for again, for the batch that is out. */
  let blobTries = 0;
  let failures = 0;
  let nextTryAt = 0;
  let badTries = 0;
  /** Failures of the route in a row on the same part or the same single row; two of them make the parts smaller. */
  let transferFails = 0;
  let partBytes = deps.partBytes ?? PART_START;
  /** How many messages may be without an answer now. It starts at one, so a slow route never holds more than it can carry. */
  let window = 1;
  /** The last batch was not stored: it goes again alone, and what went with it is not sent a second time. */
  let alone = false;
  /** The row or mark text that goes as parts now. */
  let big: Big | null = null;
  /** Rows in the next batch; cut down after a batch that Core refuses, built up again after each ack. */
  let limit = batchRows;
  /** Core said that it takes packed rows. */
  let packs = false;
  /** Core refused a batch with packed rows: its rows go whole until Core takes one. */
  let whole = false;
  /** Rows Core has, for later ones to copy from. */
  let bases: Base[] = [];
  /** Marks in the next batch; cut down the same way as `limit`. */
  let markCap = MARKS_PER_BATCH;
  /** After Core refused a batch of rows and marks together, rows and marks go apart so that a bad one cannot hold back a good one. */
  let mode: "both" | "rows" | "marks" = "both";
  let running: Promise<unknown> = Promise.resolve();
  const settleTimers = new Set<() => void>();

  /** What Core asked for in its last answer, in the order to send it. Memory only: the next answer says it again. */
  let want: Range[] = [];
  /** The highest number Core holds as a piece behind a hole: the next batch goes after it. Memory only. */
  let sentHigh = 0;
  let buffered = 0;
  /** A range behind a segment that could not be read: it is sent once the segment can be read again. */
  let skipped: (Range & { readable: boolean }) | null = null;
  let stallTicks = 0;
  let streamFileWritten = false;
  /** The state file is gone but the stream is known: nothing is sent before Core says where the stream stands. */
  let probe = false;
  let newest = 0;
  let healthAt = 0;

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
  const writePanes = () => onDisk(() => writeAtomic(panesFile, JSON.stringify(Object.fromEntries(panes)), true));
  const writeStream = () => onDisk(() => writeAtomic(streamFile, state.streamId, true)).then(() => void (streamFileWritten = true));
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = running.then(fn, fn);
    running = run.catch(() => undefined);
    return run;
  };

  const endOp = (p: PendingEnd): JournalOp<PendingEnd, CaptureMark> => ({ op: "end", id: p.turn_id, end: { ...p } });
  const ackOps = (gone: CaptureMark[]): JournalOp<PendingEnd, CaptureMark>[] => gone.map((m) => ({ op: "ack", id: m.turn_id }));
  const turnIdOf = (session: string, at: number) => `${session.slice(0, 70)}:${at}:${randomBytes(4).toString("hex")}`;

  // One load for every caller: a turn end noted outside the serial line must not be overwritten by a second load.
  let loading: Promise<void> | undefined;
  const load = () => (loading ??= readState());
  async function readState() {
    // An unreadable or absent state file starts the cursors at 0: Core's first answer says where the stream stands.
    const parsed = await readFile(file, "utf8").then(
      (text) => JSON.parse(text) as Partial<State> & { pending?: Omit<PendingEnd, "turn_id">[]; marks?: CaptureMark[] },
      () => null,
    );
    if (parsed) {
      const stored = Math.max(parsed.storedThrough ?? 0, parsed.cursor ?? 0);
      state = { ...state, streamId: parsed.streamId ?? state.streamId, storedThrough: stored, cursor: stored, through: Math.max(parsed.through ?? 0, stored), gaps: parsed.gaps ?? [], inflight: parsed.inflight, lastEndAt: parsed.lastEndAt ?? {}, turnCount: parsed.turnCount ?? {} };
    }
    // The stream file is written before the state file when a stream starts, so a name that differs is the newer stream.
    const named = (await readFile(streamFile, "utf8").catch(() => "")).trim();
    if (named && named !== state.streamId) state = { ...state, streamId: named, storedThrough: 0, cursor: 0, through: 0, gaps: [], inflight: undefined };
    streamFileWritten = named === state.streamId;
    probe = parsed === null && named === state.streamId;
    want = state.gaps.map((g) => ({ ...g }));
    const held = await journal.load();
    pending = held.ends;
    marks = held.marks;
    // A state file of version 0.7.3 holds its turn ends and marks itself: they move to the journal once, and the next write of the file leaves them out.
    const known = new Set([...pending.map((p) => p.turn_id), ...marks.map((m) => m.turn_id)]);
    const imported: JournalOp<PendingEnd, CaptureMark>[] = [];
    for (const p of parsed?.pending ?? []) {
      const turn_id = `${p.session.slice(0, 70)}:${p.at}:${sha256(JSON.stringify(p)).slice(0, 8)}`;
      if (known.has(turn_id)) continue;
      pending.push({ ...p, turn_id });
      imported.push(endOp({ ...p, turn_id }));
    }
    for (const m of parsed?.marks ?? []) {
      if (known.has(m.turn_id)) continue;
      marks.push(m);
      imported.push({ op: "mark", id: m.turn_id, mark: m });
    }
    marks.sort(byEnd);
    if (imported.length > 0) {
      await journal.append(imported);
      await save();
    }
    panes = new Map(Object.entries(await readFile(panesFile, "utf8").then((t) => JSON.parse(t) as Record<string, PaneGit>, () => ({}))));
    // A stop between the journal line and the pane file leaves the file one snapshot behind: the line holds the newer state.
    // A snapshot that had no journal line yet cannot be taken again at the same moment: the turn says so, never a later HEAD.
    let behind = false;
    const lost: PendingEnd[] = [];
    for (const p of pending) {
      if (p.agent && p.git_next && (panes.get(p.agent)?.n ?? 0) < p.git_next.n) {
        panes.set(p.agent, p.git_next);
        behind = true;
      }
      if (p.git_wanted && p.git === undefined) {
        p.git = { pane: p.agent ?? p.session, error: "lost at restart" };
        lost.push(p);
      }
    }
    if (lost.length > 0) await journal.append(lost.map(endOp));
    if (behind) await writePanes();
    await sweepSpool();
  }

  /** The values of a mark's git state that the spool must keep: its manifest and what the manifest names. */
  const spooled = async (git: GitMark | null | undefined) => (deps.gitCapture ? (await deps.gitCapture.blobs(git)).map((b) => b.sha256) : []);

  /** Deletes the spool files that no mark or turn end names. Not while a snapshot runs: its files are not in the journal yet. */
  function sweepSpool(): Promise<void> {
    if (!deps.gitCapture || snapshots.size > 0 || sweeping) return sweeping ?? Promise.resolve();
    const keepNow = async () => {
      const gen = snapshotGen;
      const keep = new Set<string>();
      for (const m of marks) for (const sha of await spooled(m.git)) keep.add(sha);
      for (const p of pending) for (const sha of await spooled(p.git)) keep.add(sha);
      // A snapshot that began while the list was read has files that are not in the list yet.
      if (snapshots.size === 0 && gen === snapshotGen) await deps.gitCapture!.keep(keep);
    };
    const run: Promise<void> = keepNow().catch(() => undefined).finally(() => void (sweeping = null));
    sweeping = run;
    return run;
  }

  /** The pane's chain is broken (a snapshot was lost): the next snapshot of the pane starts a new chain. */
  async function forgetPane(pane: string | undefined) {
    if (pane && panes.delete(pane)) await writePanes();
  }

  /** A task was linked to a pane: the chain starts here, before any work of the pane changes the anchors. Runs in the pane's line and never holds the turn. */
  function startLink(pane: string, link: { cwd: string; task: string }) {
    const run = (paneChain.get(pane) ?? Promise.resolve())
      .then(async () => {
        if (panes.get(pane)?.task === link.task) return;
        const state = await deps.gitCapture!.link({ ...link, prev: panes.get(pane) });
        panes.set(pane, state);
        await writePanes();
      })
      // The first turn end takes its anchors itself.
      .catch(() => undefined);
    paneChain.set(pane, run);
  }

  /**
   * Takes the snapshot of a turn end now and writes it with the new pane state in one journal line; only then may the mark be made.
   * A failure is the turn's `git.error` and leaves the pane state as it was, so the next turn compares with the old state.
   */
  function startSnapshot(p: PendingEnd) {
    const pane = p.agent!;
    snapshots.add(p.turn_id);
    snapshotGen += 1;
    const run = (paneChain.get(pane) ?? Promise.resolve())
      .then(async () => {
        await sweeping;
        let out: { git?: GitMark; next?: PaneGit };
        try {
          out = await deps.gitCapture!.take({ cwd: p.cwd!, task: p.task!, pane, prev: panes.get(pane) });
        } catch (error) {
          out = { git: { pane, error: ((error as Error).message || "snapshot failed").slice(0, 300) } };
        }
        // A wipe in the meantime took the turn end away.
        if (!pending.includes(p)) return;
        p.git = out.git ?? null;
        if (out.next) p.git_next = out.next;
        await journal.append([endOp(p)]);
        if (out.next) {
          panes.set(pane, out.next);
          await writePanes();
        }
      })
      .catch((error) => deps.log(`capture: the git state of a turn could not be kept (${(error as Error).message.slice(0, 80)})`))
      .finally(() => {
        snapshots.delete(p.turn_id);
        void sweepSpool();
        void serial(() => finalize(false)).catch(() => undefined);
      });
    paneChain.set(pane, run);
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
    for (const p of pending) {
      if (snapshots.has(p.turn_id)) continue;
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
    const made: CaptureMark[] = ready.map((p, i) => ({
      turn_id: p.turn_id, session_id: p.session, tool: p.tool, key: p.agent ? { agent: p.agent, pid: null } : { agent: null, pid: p.pid ?? null },
      end_seq: p.end_seq!, ended_at: p.at, ...extra[i]!,
      ...(p.task !== undefined ? { task_id: p.task } : {}),
      ...(p.git ? { git: p.git } : {}),
    }));
    for (const p of ready) state.lastEndAt[p.session] = p.at;
    pending = pending.filter((p) => !ready.includes(p));
    marks = [...marks, ...made].sort(byEnd);
    await journal.append(made.map((m) => ({ op: "mark", id: m.turn_id, mark: m })));
    await save();
  }

  /** A new stream: the cursors start again, every local row stays, and Core takes the stream as unknown. */
  async function newStream(why: string, dropMarks: boolean) {
    deps.log(`capture: ${why}; a new stream begins`);
    state = { ...state, streamId: randomUUID(), storedThrough: 0, cursor: 0, through: 0, gaps: [], inflight: undefined };
    want = [];
    sentHigh = 0;
    buffered = 0;
    skipped = null;
    stallTicks = 0;
    probe = false;
    big = null;
    bases = [];
    if (dropMarks) {
      const gone = marks;
      marks = [];
      await journal.append(ackOps(gone));
      // The snapshots that were to go with those marks are gone: every pane starts a new chain.
      panes.clear();
      await writePanes();
      void sweepSpool();
    }
    await writeStream();
    await save();
  }

  async function resetIfQueueStartedOver() {
    const n = lastSeq(deps.queueDir);
    // Only a queue that was read and is behind what Core has processed started over; a failed read keeps the stream and the marks.
    if (n === null) return;
    newest = n;
    if (n < state.through) await newStream("the queue starts again from 1", true);
  }

  /** The cursors follow Core, up or down. Only a number Core sent moves them, and only `stored_through` lets the queue go. */
  async function follow(reply: CaptureReply, to: number) {
    state.through = reply.through!;
    state.storedThrough = state.cursor = reply.storedThrough!;
    state.gaps = reply.gaps ?? [];
    buffered = reply.buffered ?? 0;
    want = [...(reply.missing ?? []), ...(reply.resend ?? []), ...state.gaps].sort((a, b) => a.from - b.from);
    sentHigh = reply.status === 202 ? Math.max(sentHigh, to) : buffered > 0 ? Math.max(sentHigh, state.through) : state.through;
    if (skipped && state.through >= skipped.to) skipped = null;
    failures = 0;
    badTries = 0;
    transferFails = 0;
    packs = reply.packs === true;
    whole = false;
    limit = Math.min(batchRows, limit * 2);
    markCap = Math.min(MARKS_PER_BATCH, markCap * 2);
    await save();
    pruneBelow(deps.queueDir, state.storedThrough);
  }

  /** Core's 200 for a batch: the marks in it whose rows Core has processed are done. */
  async function markDone(turns: CaptureMark[]) {
    const done = turns.filter((m) => state.through >= m.end_seq);
    if (done.length === 0) return;
    marks = marks.filter((m) => !done.includes(m));
    await journal.append(ackOps(done));
    void sweepSpool();
  }

  /** Copies an original to a folder before anything of it is given up. The copy is made once. */
  async function keepOriginal(folder: string, name: string, text: string) {
    const dir = join(deps.dir, folder);
    const copy = join(dir, name);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (!(await stat(copy).catch(() => null))) await writeAtomic(copy, text, true);
    return copy;
  }

  /**
   * A row above `MAX_ROW_BYTES` is copied to a file first, exactly as the queue holds it, because the queue segment is pruned
   * once the cut copy is confirmed. The copy that goes up has each body cut to what the recorder keeps.
   */
  async function prepare(queued: QueueRow): Promise<Prepared> {
    let row = redactRow(queued);
    let json = JSON.stringify(row);
    let size = Buffer.byteLength(json, "utf8");
    if (row.kind === "req" && typeof row.raw === "string" && row.raw.startsWith(TELEMETRY_HEAD)) {
      // The digest stays that of the whole row: Core may hold this number already, and another digest would be a conflict.
      const d = sha256(json);
      row = { ...row, raw: TELEMETRY_HEAD };
      json = JSON.stringify(row);
      return { wire: { ...row, d }, json, size: Buffer.byteLength(json, "utf8"), key: d, queued };
    }
    if (size > MAX_ROW_BYTES) {
      const copy = await keepOriginal("capture-overflow", `${state.streamId}-${queued.seq}.jsonl`, `${JSON.stringify(queued)}\n`);
      logOnce(`capture: row ${queued.seq} above ${MAX_ROW_BYTES} bytes; original kept in ${copy}`);
      row = { ...row, truncated: true };
      for (const field of ["raw", "req", "res"] as const) if (typeof row[field] === "string" && row[field].length > KEEP_LIMIT) row[field] = row[field].slice(0, KEEP_LIMIT);
      json = JSON.stringify(row);
      size = Buffer.byteLength(json, "utf8");
    }
    const d = sha256(json);
    return { wire: { ...row, d }, json, size, key: d, queued };
  }

  /**
   * The row with only its new bytes, when that is smaller. It copies from a row that Core has stored or from an earlier one of the
   * same batch, so no batch depends on another that may still be lost.
   */
  function pack(p: Prepared, earlier: Prepared[]): Prepared {
    const made = packRow(JSON.parse(p.json) as QueueRow, [...bases.filter((b) => b.seq <= state.storedThrough), ...earlier.flatMap((e) => e.base ?? [])]);
    if (!made) return p;
    const wire: PackedRow = { seq: p.wire.seq, pack: made.pack, d: p.key };
    const json = JSON.stringify(wire);
    const size = Buffer.byteLength(json, "utf8");
    return size < p.size ? { ...p, wire, json, size, base: made.base, whole: p.size } : p;
  }

  /** A marker for the numbers p..q that no row holds. A number inside a segment that is there lost a damaged line; one outside every segment lost its file. */
  function marker(p: number, q: number, firsts: number[], rowAfter: number): Prepared {
    const inFile = firsts.some((f) => f <= p) && !firsts.some((f) => f > p && f <= q + 1) && q < rowAfter;
    const wire: QueueRow = { seq: p, t: deps.now(), kind: "gap", gap_to: q, reason: inFile ? "damaged_line" : "not_in_queue" };
    return { wire, json: "", size: 120, key: `gap:${p}-${q}:${wire.reason}` };
  }

  /**
   * The rows and markers that cover the numbers from `from` on: to `until` when Core named a range, else as far as one message
   * carries. A number below a row that was read, or inside a range Core named, that no row holds gets a marker, unless the read
   * stopped short (a segment that cannot be read, the row limit, a cut last line): a number that may still be there never does.
   */
  async function build(from: number, until: number | null) {
    const read = readQueue(deps.queueDir, from - 1, limit, logOnce);
    if (read.stalled) logOnce(`capture: cannot read the queue (${read.stalled.file}: ${read.stalled.error}); rows after it wait`);
    const firsts = segmentFirsts(deps.queueDir);
    const rows: Prepared[] = [];
    let bigRow: Prepared | null = null;
    let bytes = 0;
    let wholeBytes = 0;
    let next = from;
    let stopped = read.stalled !== null || firsts === null;
    // A row above the range that was read proves that nothing of the range is left to read.
    let beyond = false;
    for (const r of firsts === null ? [] : read.rows) {
      if (until !== null && r.seq > until) {
        beyond = true;
        break;
      }
      if (r.seq < next) continue;
      if (r.seq > next) {
        rows.push(marker(next, r.seq - 1, firsts!, r.seq));
        next = r.seq;
      }
      let p = await prepare(r);
      // A range that Core named goes whole: it may be one whose packed rows Core could not rebuild.
      if (packs && !whole && until === null) p = pack(p, rows);
      // A row above the part size goes alone: its parts are posted before the batch, and a batch holds one such item.
      if (p.size > Math.min(ROW_BYTES, partBytes)) {
        if (rows.length === 0) (rows.push(p), (bigRow = p), (next = r.seq + 1));
        stopped = true;
        break;
      }
      wholeBytes += p.whole ?? 0;
      if (rows.length > 0 && (bytes + p.size > FILL_BYTES || wholeBytes > WHOLE_BYTES)) {
        stopped = true;
        break;
      }
      rows.push(p);
      bytes += p.size;
      next = r.seq + 1;
    }
    // Rows differ much in how well they pack, so a full message is measured.
    while (bytes > ROW_BYTES && rows.length > 1) {
      const packed = (await gzipAsync(JSON.stringify(rows.map((p) => p.wire)))).length;
      if (packed <= FILL_PACKED_BYTES) break;
      rows.length = Math.max(1, Math.min(rows.length - 1, Math.floor((rows.length * FILL_PACKED_BYTES) / packed)));
      bytes = rows.reduce((sum, p) => sum + p.size, 0);
      const last = rows.at(-1)!.wire;
      next = (last.kind === "gap" ? (last.gap_to as number) : last.seq) + 1;
      stopped = true;
    }
    if (!stopped && until !== null && (beyond || read.rows.length < limit) && next <= until) {
      rows.push(marker(next, until, firsts!, (lastSeq(deps.queueDir) ?? 0) + 1));
      next = until + 1;
    }
    return { rows, to: next - 1, big: bigRow, stalled: read.stalled };
  }

  /**
   * The marks of the next batch, oldest first, at most `markCap` and 12 KiB, none skipped. A mark above that, or above the part
   * size once a slow route made the parts smaller, sends its text as parts; only one item of a batch goes as parts, so it is
   * taken only when the rows hold none, and it is the last mark of the batch.
   */
  function pickMarks(to: number, partsTaken: boolean): { marks: CaptureMark[]; big: CaptureMark | null } {
    const picked: CaptureMark[] = [];
    let bytes = 0;
    for (const m of marks) {
      if (m.end_seq > to) break;
      // Bytes on the wire, not UTF-16 code units: injected text may hold any letters.
      const size = Buffer.byteLength(JSON.stringify(m), "utf8");
      if (size > Math.min(MARK_BYTES, partBytes) && typeof m.injected === "string") return partsTaken || picked.length >= markCap ? { marks: picked, big: null } : { marks: [...picked, m], big: m };
      // A mark above the byte budget goes alone, as the first of a batch.
      if (picked.length >= markCap || (picked.length > 0 && bytes + size > MARK_BYTES)) break;
      picked.push(m);
      bytes += size;
    }
    return { marks: picked, big: null };
  }

  /** The mark as it goes on the wire: with its digest, which covers the mark with its text. */
  const wireMarks = (picked: CaptureMark[], ref?: { mark: CaptureMark; parts: PartRef }): WireMark[] =>
    picked.map((m) => ({ ...m, d: sha256(JSON.stringify(m)), ...(ref && ref.mark === m ? { injected: { parts: ref.parts } } : {}) }));

  /** Halves what the next batch carries; false when it is already one row or one mark. */
  function shrink(rows: number, count: number): boolean {
    if (rows > 1) limit = Math.floor(rows / 2);
    else if (count > 1) markCap = Math.floor(count / 2);
    else return false;
    return true;
  }

  function startCut(item: Pick<Big, "key" | "seq" | "buf" | "packed">, keep?: Big): Big {
    return {
      ...item,
      sha256: sha256(item.buf),
      uploadId: randomUUID(),
      ends: cutEnds(item.buf, item.packed ? Math.floor((partBytes * 5) / 3) : partBytes),
      acked: new Set(),
      missingTries: keep?.missingTries ?? 0,
    };
  }

  /** Smaller parts for the same item, under a new upload id: the parts Core holds of the old cut are never used. */
  function halve(): boolean {
    if (partBytes <= PART_FLOOR) return false;
    partBytes = Math.max(PART_FLOOR, partBytes / 2);
    transferFails = 0;
    if (big) big = startCut(big, big);
    deps.log(`capture: parts are cut to ${partBytes} bytes`);
    return true;
  }

  /** A message goes out only after the state file says so, so a stop in between is seen at the next start. */
  async function transmit<T>(id: string, send: () => Promise<T>): Promise<T> {
    state.inflight = { id, at: deps.now() };
    await save();
    try {
      return await send();
    } finally {
      state.inflight = undefined;
    }
  }

  /** An answer came after `ms`: more or fewer messages may be out from now on. */
  function answered(ms: number) {
    if (ms > PART_SLOW_MS) window = Math.max(1, Math.floor(window / 2));
    else if (ms <= PART_FAST_MS) window = Math.min(PARTS_AT_ONCE, window + 1);
  }

  /**
   * Runs `post` for each part, up to `window` at a time; Core takes the parts of a value in any order. After the first part
   * that does not answer true no new one starts, and the ones that are out are waited for: a caller never acts on a cut while its
   * parts are still on the way. Returns that first other answer, or true.
   */
  async function inParallel<P, T>(parts: P[], post: (part: P) => Promise<true | T>): Promise<true | T> {
    let result: true | T = true;
    let next = 0;
    const out = new Set<Promise<void>>();
    const one = async (part: P) => {
      const started = deps.now();
      const answer = await post(part);
      if (answer !== true) {
        window = 1;
        if (result === true) result = answer;
        // Parts that were out when one failed keep the window at 1.
      } else if (result === true) answered(deps.now() - started);
    };
    while (out.size > 0 || (result === true && next < parts.length)) {
      while (result === true && next < parts.length && out.size < window) {
        const job: Promise<void> = one(parts[next++]!).finally(() => out.delete(job));
        out.add(job);
      }
      await Promise.race(out);
    }
    return result;
  }

  /**
   * Posts the parts that Core has not acked. "again": the cut changed, build the batch anew. "failed": back off; parts that were
   * acked are not sent again. "waiting": the channel could not take a message now.
   */
  async function sendParts(b: Big): Promise<"ok" | "again" | "failed" | "waiting"> {
    const wanted = b.ends.map((_, i) => i).filter((i) => !b.acked.has(i));
    const lost = await transmit(`part:${b.uploadId}`, () =>
      inParallel<number, "waiting" | { why: string; transfer: boolean; tooBig: boolean }>(wanted, async (index) => {
        const data = b.buf.toString("utf8", index === 0 ? 0 : b.ends[index - 1], b.ends[index]);
        let reply: CaptureReply;
        try {
          reply = await deps.postPart({ stream_id: state.streamId, seq: b.seq, upload_id: b.uploadId, sha256: b.sha256, total: b.ends.length, index, data });
        } catch (error) {
          if (error instanceof CaptureBusy) return "waiting";
          return { why: `could not reach Core (${(error as Error).message.slice(0, 40)})`, transfer: true, tooBig: false };
        }
        if (reply.status !== 200) return { why: `Core answered ${reply.status} to a part`, transfer: isTransfer(reply), tooBig: reply.status === 413 };
        b.acked.add(index);
        failures = 0;
        transferFails = 0;
        return true;
      }),
    );
    if (lost === true) return "ok";
    return lost === "waiting" ? "waiting" : partFailed(lost.why, lost.transfer, lost.tooBig);
  }

  /** A part that did not go: 2 transfer failures in a row, or a 413, make the parts smaller; anything else waits. */
  function partFailed(why: string, transfer: boolean, tooBig = false): "again" | "failed" {
    if ((tooBig || (transfer && ++transferFails >= 2)) && halve()) return "again";
    backoff(why);
    return "failed";
  }

  /** The ranges to send now: a range behind a segment that can be read again first, then what Core asked for. Tried ranges wait for the next tick. */
  function nextTarget(tried: Set<string>): { from: number; until: number | null } | null {
    for (const w of [...(skipped?.readable ? [skipped] : []), ...want]) if (!tried.has(rangeKey(w))) return { from: w.from, until: w.to };
    const from = Math.max(state.through, sentHigh) + 1;
    return tried.has(rangeKey({ from })) ? null : { from, until: null };
  }

  /**
   * The segment that holds the next number cannot be read, and has not been for STALL_TICKS ticks in a row: the plugin sends what
   * lies after it. Core keeps those pieces behind the hole, names the hole at the 5th and processes past it at the 10th. The
   * segment is tried again at every tick, and the range goes up when it can be read.
   */
  function readPast(file: string, from: number): boolean {
    const first = Number(/^seg-(\d+)\.jsonl$/.exec(file)?.[1]);
    const after = segmentFirsts(deps.queueDir)?.find((f) => f > first);
    if (!Number.isFinite(first) || after === undefined || after <= from) return false;
    deps.log(`capture: ${file} cannot be read; the rows after it go up first`);
    skipped = { from, to: after - 1, readable: false };
    sentHigh = Math.max(sentHigh, after - 1);
    stallTicks = 0;
    return true;
  }

  function health() {
    if (deps.now() - healthAt < HEALTH_MS || (newest <= state.storedThrough && marks.length + pending.length === 0)) return;
    healthAt = deps.now();
    deps.log(
      `capture: health stored_through=${state.storedThrough} through=${state.through} depth=${Math.max(0, newest - state.storedThrough)} inflight_age_ms=${state.inflight ? deps.now() - state.inflight.at : 0} pending_gaps=${state.gaps.length} buffered=${buffered} failures=${failures}`,
    );
  }

  /**
   * The batches that go up together with the one that ends at `to`: only rows, and none that needs parts. The marks of those rows
   * go with a later batch, as marks whose rows are already processed do.
   */
  async function following(to: number): Promise<{ batch: CaptureBatchBody; rows: Prepared[] }[]> {
    const more: { batch: CaptureBatchBody; rows: Prepared[] }[] = [];
    if (alone || whole || skipped || want.length > 0 || buffered > 0 || failures > 0) return more;
    while (more.length + 1 < Math.min(BATCHES_AT_ONCE, window)) {
      const from = (more.at(-1)?.batch.to_seq ?? to) + 1;
      const next = await build(from, null).catch(() => null);
      if (!next || next.big || next.rows.length === 0) break;
      more.push({ batch: batchOf(from, next.to, { rows: next.rows.map((p) => p.wire), turns: [] }, next.rows), rows: next.rows });
    }
    return more;
  }

  function batchOf(from: number, to: number, refs: Pick<CaptureBatchBody, "rows" | "turns">, rows: Prepared[]): CaptureBatchBody {
    const hash = sha256([...rows.map((p) => p.key), ...refs.turns.map((m) => m.d)].join("|")).slice(0, 12);
    return { batch_id: `${state.streamId}:${from}-${to}:${hash}`, stream_id: state.streamId, from_seq: from, to_seq: to, ...refs };
  }

  /** Sends ranges until nothing is left or one fails. */
  async function pump(): Promise<"idle" | "sent" | "failed" | "waiting"> {
    await load();
    if (deps.paused?.() || deps.now() < nextTryAt) return "waiting";
    if (!streamFileWritten) await writeStream();
    await finalize(false);
    await resetIfQueueStartedOver();
    if (skipped && !skipped.readable) skipped.readable = readQueue(deps.queueDir, skipped.from - 1, 1).stalled === null;
    health();
    if (probe) {
      // An empty batch stores nothing and gets both cursors back. Without them the plugin would send the whole queue again, and
      // a marker over every number that was pruned already, which Core takes as a change of those turns.
      const ask: CaptureBatchBody = { batch_id: `${state.streamId}:probe:${randomBytes(4).toString("hex")}`, stream_id: state.streamId, from_seq: 1, to_seq: 0, rows: [], turns: [] };
      let answer: CaptureReply;
      try {
        answer = await transmit(ask.batch_id, () => deps.post(ask));
      } catch (error) {
        if (error instanceof CaptureBusy) return "waiting";
        return backoff(`could not reach Core (${(error as Error).message.slice(0, 40)})`);
      }
      if (answer.status !== 200 && answer.status !== 202) return backoff(`Core answered ${answer.status}`);
      await follow(answer, 0);
      probe = false;
    }
    const tried = new Set<string>();
    let sent = false;
    let stallCounted = false;
    for (;;) {
      const target = nextTarget(tried);
      if (!target) return sent ? "sent" : "idle";
      const attempt = rangeKey(target.until === null ? { from: target.from } : { from: target.from, to: target.until });
      let rows: Prepared[] = [];
      let bigRow: Prepared | null = null;
      let to = target.from - 1;
      if (mode !== "marks") {
        try {
          const built = await build(target.from, target.until);
          ({ rows, big: bigRow, to } = built);
          if (target.until === null && rows.length === 0 && built.stalled && !stallCounted) {
            stallCounted = true;
            if (++stallTicks >= STALL_TICKS && built.stalled.file !== "queue" && readPast(built.stalled.file, target.from)) continue;
          } else if (target.until === null && !built.stalled) stallTicks = 0;
        } catch (error) {
          return backoff(`cannot keep the original of an oversized row (${(error as Error).message.slice(0, 40)})`);
        }
      }
      // A mark rides the batch that holds its last row; one whose rows are already processed goes with the next batch.
      const picked = mode === "rows" ? { marks: [], big: null } : pickMarks(rows.length > 0 ? to : state.through, bigRow !== null);
      const turns = picked.marks;
      if (rows.length === 0 && turns.length === 0) {
        if (target.until !== null) {
          tried.add(attempt);
          continue;
        }
        if (mode === "both") return sent ? "sent" : "idle";
        mode = "both";
        continue;
      }
      // The item that goes as parts, if any. It carries on from its parts when the same item comes again.
      const item = bigRow
        ? { key: `row:${bigRow.wire.seq}${bigRow.base ? " packed" : ""}`, seq: bigRow.wire.seq, buf: Buffer.from(bigRow.json, "utf8"), packed: !!bigRow.base }
        : picked.big
          ? { key: `mark:${picked.big.turn_id}`, seq: picked.big.end_seq, buf: Buffer.from(picked.big.injected as string, "utf8"), packed: false }
          : null;
      if (item && big?.key !== item.key) big = startCut(item);
      let refs: Pick<CaptureBatchBody, "rows" | "turns"> = { rows: rows.map((p) => p.wire), turns: wireMarks(turns) };
      if (item) {
        const result = await sendParts(big!);
        if (result === "failed") return "failed";
        if (result === "waiting") return "waiting";
        if (result !== "ok") continue;
        const ref: PartRef = { upload_id: big!.uploadId, sha256: big!.sha256, size: big!.buf.length, total: big!.ends.length };
        deps.log(`capture: ${big!.key.replace(":", " ")} sent in ${ref.total} parts of ${partBytes}`);
        refs = bigRow ? { rows: [{ seq: bigRow.wire.seq, parts: ref, d: bigRow.key }], turns: refs.turns } : { rows: refs.rows, turns: wireMarks(turns, { mark: picked.big!, parts: ref }) };
      }
      // A batch of marks only starts where the processed part of the stream ends; it holds no number of its own.
      const batchTo = rows.length > 0 ? to : state.through;
      const from = rows.length > 0 ? target.from : batchTo + 1;
      const batch = batchOf(from, batchTo, refs, rows);
      const single = rows.length === 1 && turns.length === 0;
      // One row or mark alone: two transfer failures in a row make the parts smaller, so it goes as parts next.
      const oneAlone = !item && (single || (rows.length === 0 && turns.length === 1));
      const more = target.until === null && mode === "both" && rows.length > 0 ? await following(batchTo) : [];
      let reply: CaptureReply;
      /** The newest answer that carries cursors: Core answers the batches of a stream one after the other. */
      let cursors: CaptureReply | undefined;
      const post = async (b: CaptureBatchBody) => {
        const answer = await deps.post(b);
        if (answer.status === 200 || answer.status === 202) cursors = answer;
        return answer;
      };
      const started = deps.now();
      try {
        // A batch behind the first that fails is not looked at: its rows are above the cursor, so they are the next to go.
        const [first] = await transmit(batch.batch_id, () => Promise.allSettled([batch, ...more.map((m) => m.batch)].map(post)));
        if (first!.status === "rejected") throw first!.reason;
        reply = first!.value;
        alone = !(reply.status === 200 || reply.status === 202);
        if (!alone) answered(deps.now() - started);
      } catch (error) {
        alone = true;
        if (error instanceof CaptureBusy) return "waiting";
        window = 1;
        // A timeout is no sign that the same batch will pass the next time: send less, or the rows and the marks apart.
        if (!shrink(rows.length, turns.length) && rows.length > 0 && turns.length > 0) mode = "rows";
        return transferBackoff(oneAlone, `could not reach Core (${(error as Error).message.slice(0, 40)})`);
      }
      if (reply.status === 200 || reply.status === 202) {
        blobTries = 0;
        await follow(more.length > 0 && reply.status === 200 ? cursors! : reply, batchTo);
        // What Core holds behind a batch of the group that failed is reached when that one goes again.
        if (more.length > 0 && reply.status === 200) sentHigh = state.through;
        bases = keepBases(bases, [...rows, ...more.filter((m) => m.batch.to_seq <= state.through).flatMap((m) => m.rows)].flatMap((p) => p.base ?? []));
        if (reply.status === 200) await markDone(turns);
        if (item) {
          partBytes = Math.min(PART_START, partBytes * 2);
          big = null;
        }
        mode = mode === "rows" ? "marks" : "both";
        sent = true;
        tried.add(attempt);
        continue;
      }
      if (reply.status === 409 && reply.code === "conflict") {
        // Core holds other content under a number this plugin sends again. Neither side is changed: every local row stays, and the
        // history goes on in a new stream that Core takes from the start.
        await newStream("Core holds other content under the same number", false);
        tried.clear();
        continue;
      }
      if (reply.status === 409 && reply.code === "parts_missing" && reply.blobsMissing?.length) {
        // Core asks for chunks of git values: they go up from the spool, then the same batch goes again.
        const named = (await Promise.all(turns.map(async (m) => (await deps.gitCapture!.blobs(m.git)).map((b) => ({ ref: b, seq: m.end_seq }))))).flat();
        const limit = BAD_BATCH_TRIES + Math.ceil(Math.max(0, ...named.map((n) => n.ref.total)) / 1000);
        // Only a round that went up whole and still left Core asking counts; a round cut short by the network is tried again.
        const sent = blobTries >= limit ? "lost" : await sendBlobs(reply.blobsMissing, named);
        if (sent === "failed" || sent === "waiting") return sent;
        if (sent === "ok") blobTries += 1;
        else {
          blobTries = 0;
          await dropGit(turns.filter((m) => m.git?.manifest), "the spooled git values could not be given to Core");
        }
        continue;
      }
      if (reply.status === 409 && reply.code === "parts_missing" && item) {
        // Core lacks parts, or doubts the cut. The numbers it names go again under the same id; 5 of these in a row cut anew.
        big!.missingTries += 1;
        if (reply.restart || big!.missingTries >= BAD_BATCH_TRIES || !reply.partsMissing?.length) {
          const tries = big!.missingTries;
          if (tries >= BAD_BATCH_TRIES) {
            big!.missingTries = 0;
            if (!halve()) big = startCut(item, big!);
          } else big = startCut(item, big!);
          return backoff("Core misses parts of an item");
        }
        for (const i of reply.partsMissing) if (i < big!.ends.length) big!.acked.delete(i);
        continue;
      }
      if (reply.status === 400 && reply.code === "invalid_batch") {
        // The layout of the batch was wrong: it is built again from the queue at the next try. It is never a verdict on a row.
        return backoff("Core refused the layout of a batch");
      }
      const tooBig = reply.status === 413;
      const transfer = isTransfer(reply);
      const refused = reply.status === 400 && reply.code === "invalid_param";
      if (refused && rows.some((p) => p.base)) {
        // Core cannot rebuild a packed row (it no longer has the base, or is an older one again). That is no verdict on the row.
        deps.log("capture: Core refused packed rows; the batch goes with whole rows");
        whole = true;
        bases = [];
        continue;
      }
      if (tooBig || transfer || refused || reply.status === 400) {
        // Core checks rows and marks apart. With both in the batch, find out which side it is before anything is cut or dropped.
        if (rows.length > 0 && turns.length > 0) {
          mode = "rows";
          continue;
        }
        if (shrink(rows.length, turns.length)) {
          if (transfer) return backoff(`Core answered ${reply.status}`);
          continue;
        }
        if (tooBig && (single || oneAlone)) halve();
        else if (transfer && oneAlone) return transferBackoff(true, `Core answered ${reply.status}`);
        // Only a row or mark that Core itself finds invalid is ever given up: not a failure of the route, not a size, not a layout.
        else if (refused && ++badTries >= BAD_BATCH_TRIES && ((single && rows[0]!.queued) || (rows.length === 0 && turns.length === 1))) {
          const lost = await giveUp(single ? rows[0]! : null, single ? null : turns[0]!);
          if (lost === "failed") return "failed";
          if (lost === "waiting") return "waiting";
          badTries = 0;
          mode = "both";
          continue;
        }
      }
      return backoff(`Core answered ${reply.status}`);
    }
  }

  /**
   * One row, or one mark, that Core refuses whatever is done. The original is copied to a folder first. A row is then replaced
   * by a gap marker that says so; a mark is reported as lost. Its rows are stored; only the turn end is lost.
   */
  async function giveUp(row: Prepared | null, mark: CaptureMark | null): Promise<"ok" | "failed" | "waiting"> {
    let batch: CaptureBatchBody;
    if (row) {
      const seq = row.wire.seq;
      const copy = await keepOriginal("capture-refused", `${state.streamId}-${seq}.jsonl`, `${JSON.stringify(row.queued)}\n`);
      deps.log(`capture: Core refuses row ${seq}; the original is kept in ${copy} and a gap marker goes up for it`);
      const gap: QueueRow = { seq, t: deps.now(), kind: "gap", gap_to: seq, reason: "invalid_row" };
      batch = { batch_id: `${state.streamId}:${seq}-${seq}:invalid_row`, stream_id: state.streamId, from_seq: seq, to_seq: seq, rows: [gap], turns: [] };
    } else {
      const copy = await keepOriginal("capture-refused", `${state.streamId}-mark-${mark!.turn_id.replace(/[^A-Za-z0-9_.-]/g, "_")}.json`, `${JSON.stringify(mark)}\n`);
      deps.log(`capture: Core refuses the turn end ${mark!.turn_id}; the original is kept in ${copy} and it is reported as lost`);
      const lost: LostMark = { turn_id: mark!.turn_id, end_seq: mark!.end_seq, ended_at: mark!.ended_at, reason: "mark_refused" };
      batch = { batch_id: `${state.streamId}:${state.through + 1}-${state.through}:lost:${mark!.turn_id}`, stream_id: state.streamId, from_seq: state.through + 1, to_seq: state.through, rows: [], turns: [], lost_marks: [lost] };
    }
    let answer: CaptureReply;
    try {
      answer = await transmit(batch.batch_id, () => deps.post(batch));
    } catch (error) {
      if (error instanceof CaptureBusy) return "waiting";
      backoff(`could not reach Core (${(error as Error).message.slice(0, 40)})`);
      return "failed";
    }
    // Behind a hole Core keeps the marker as a piece (202): it is held, and the plugin goes on above it.
    if (answer.status !== 200 && answer.status !== 202) {
      backoff(`Core answered ${answer.status}`);
      return "failed";
    }
    await follow(answer, batch.to_seq);
    if (mark) {
      marks = marks.filter((m) => m !== mark);
      await journal.append(ackOps([mark]));
      await forgetPane(mark.git?.pane);
      void sweepSpool();
    }
    return "ok";
  }

  /**
   * Uploads the chunks of git values that Core named: the numbers it listed, or every chunk after a restart. They are read from the
   * spool, a few chunks at a time. "lost": a chunk cannot be read, so the values cannot reach Core.
   */
  async function sendBlobs(named: NonNullable<CaptureReply["blobsMissing"]>, owners: { ref: GitBlobRef; seq: number }[]): Promise<"ok" | "failed" | "waiting" | "lost"> {
    const chunks = named.flatMap((n) => {
      const owner = owners.find((o) => o.ref.sha256 === n.sha256);
      if (!owner) return [];
      const { ref, seq } = owner;
      const wanted = n.restart || !n.missing?.length ? Array.from({ length: ref.total }, (_, i) => i) : n.missing.filter((i) => i < ref.total);
      return wanted.map((index) => ({ ref, seq, index }));
    });
    const git = deps.gitCapture;
    if (!git || chunks.length === 0) return "ok";
    const stopped = await transmit(`part:${chunks[0]!.ref.sha256}`, () =>
      inParallel<(typeof chunks)[number], "lost" | "waiting" | { why: string }>(chunks, async ({ ref, seq, index }) => {
        let data: string;
        try {
          data = await git.chunk(ref, index);
        } catch {
          return "lost";
        }
        let reply: CaptureReply;
        try {
          reply = await deps.postPart({ stream_id: state.streamId, seq, upload_id: ref.sha256, sha256: ref.sha256, total: ref.total, index, data });
        } catch (error) {
          if (error instanceof CaptureBusy) return "waiting";
          return { why: `could not reach Core (${(error as Error).message.slice(0, 40)})` };
        }
        if (reply.status !== 200) return { why: `Core answered ${reply.status} to a git chunk` };
        failures = 0;
        return true;
      }),
    );
    if (stopped === true) return "ok";
    return typeof stopped === "string" ? stopped : backoff(stopped.why);
  }

  /** Marks whose git values cannot reach Core go on without them: the turn says why, and the pane starts a new chain. */
  async function dropGit(gone: CaptureMark[], why: string) {
    const changed = gone.map((m): CaptureMark => ({ ...m, git: { pane: m.git!.pane, error: why } }));
    marks = marks.map((m) => changed.find((c) => c.turn_id === m.turn_id) ?? m);
    await journal.append(changed.map((m) => ({ op: "mark", id: m.turn_id, mark: m })));
    for (const m of gone) await forgetPane(m.git!.pane);
    deps.log(`capture: ${why}; ${gone.length} turn(s) go without git state`);
    void sweepSpool();
  }

  /** A failure of the route on one row or mark alone, twice in a row: it goes as parts next. */
  function transferBackoff(oneAlone: boolean, why: string): "failed" {
    if (oneAlone && ++transferFails >= 2) halve() || (transferFails = 0);
    return backoff(why);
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
      if (state.inflight) {
        deps.log(`capture: message ${state.inflight.id} was in flight at the stop; it is sent again`);
        state.inflight = undefined;
        await save();
      }
      await serial(() => finalize(true));
    },
    /** A turn ended. It is noted in memory now and in the journal before this returns; its end number is taken by its own timer, outside the send. */
    async noteTurnEnd(end: TurnEnd) {
      await load();
      const at = deps.now();
      const p: PendingEnd = { ...end, at, turn_id: turnIdOf(end.session, at), ...(deps.gitCapture?.enabled() && end.task && end.agent && end.cwd ? { git_wanted: true as const } : {}) };
      pending.push(p);
      const written = journal.append([endOp(p)]);
      if (p.git_wanted) startSnapshot(p);
      if (settleMs > 0 && deps.setTimer) {
        const cancel = deps.setTimer(() => {
          settleTimers.delete(cancel);
          closeEnd(p);
          // The boundary is written down at once, in the journal's own line: the mark may wait behind a held send.
          if (p.end_seq !== undefined && pending.includes(p)) void journal.append([endOp(p)]).catch(() => deps.log("capture: the turn boundary could not be written"));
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
     * write goes in the journal's own line, not behind a send, so the turn never waits for Core and a restart keeps the boundary.
     */
    async noteTurnStart(agent: string, link?: { cwd: string; task: string }) {
      await load();
      if (link && deps.gitCapture?.enabled()) startLink(agent, link);
      const mine = pending.filter((p) => (p.agent ?? p.session) === agent);
      for (const p of mine) closeEnd(p);
      // An end that finalize already moved to the marks may still be in a write on the journal's line: that write is awaited too.
      await journal.append(mine.filter((p) => p.end_seq !== undefined).map(endOp)).catch(() => deps.log("capture: the turn boundary could not be written"));
    },
    tick: () => serial(pump),
    status: () => ({
      cursor: state.storedThrough,
      storedThrough: state.storedThrough,
      through: state.through,
      streamId: state.streamId,
      pendingMarks: marks.length + pending.length,
      nextTryInMs: Math.max(0, nextTryAt - deps.now()),
      failures,
      depth: Math.max(0, newest - state.storedThrough),
      inflightAgeMs: state.inflight ? deps.now() - state.inflight.at : 0,
      pendingGaps: state.gaps.length,
      buffered,
    }),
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
        state = { streamId: randomUUID(), storedThrough: 0, cursor: 0, through: 0, gaps: [], lastEndAt: {}, turnCount: {} };
        pending = [];
        marks = [];
        panes = new Map();
        snapshots.clear();
        paneChain.clear();
        blobTries = 0;
        want = [];
        sentHigh = 0;
        buffered = 0;
        skipped = null;
        stallTicks = 0;
        probe = false;
        streamFileWritten = false;
        loading = Promise.resolve();
        failures = 0;
        nextTryAt = 0;
        badTries = 0;
        transferFails = 0;
        partBytes = deps.partBytes ?? PART_START;
        big = null;
        bases = [];
        window = 1;
        alone = false;
        limit = batchRows;
        markCap = MARKS_PER_BATCH;
        mode = "both";
        await onDisk(() => rm(file, { force: true }));
        await journal.clear(() => rm(join(deps.queueDir, "queue", "capture-marks.jsonl"), { force: true }));
        await rm(streamFile, { force: true });
        await rm(panesFile, { force: true });
        await deps.gitCapture?.clear().catch(() => undefined);
        for (const folder of ["capture-overflow", "capture-refused"]) await rm(join(deps.dir, folder), { recursive: true, force: true });
      });
    },
  };
}

export type CaptureUploader = ReturnType<typeof createCaptureUploader>;
