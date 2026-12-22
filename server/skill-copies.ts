/**
 * Copies of skills between teammates, both sides. Core holds the truth: on a nudge and on every channel
 * open this lists the copies of this machine and does the open work. Every step is safe to repeat.
 *
 * Owner side: read the requested skill folder, keep secrets on the machine, send the files or the reason.
 * Requester side: take the files, install into `~/.agent-memory/skills`, never over a skill of that name
 * unless the user chose Replace.
 */
import { randomBytes } from "node:crypto";
import { cp, lstat, mkdir, readFile, readdir, readlink, realpath, rename, rm, symlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { localSkillNameError } from "../shared/inventory";
import {
  emptyCopies,
  type CopyChoice,
  type CopyView,
  type OwnerCopyRow,
  type RequesterCopyRow,
  type SkillCopiesState,
  type SkillCopyRow,
  type TeamSkillsResult,
} from "../shared/skill-copies";
import { credentialMatchesOrigin } from "../shared/view";
import { agentMemorySkillsDir, type Paths } from "./harness-paths";
import { SkillCopyApiError, type InventoryApi, type TeamCatalogFile } from "./inventory-api";
import { ownParentInside } from "./own-parent";
import { collectPublishFiles, decodePayload, PublishLocalError, readPublishFiles, type PublishLocalCode, type PublishPayloadFile } from "./publish-local";
import { bytesHoldSecret, isLoginFile } from "./skill-secrets";
import { scanLocatedSkills, userSkillDirs, type LocatedSkill, type ScanArgs } from "./skill-scanner";
import type { SkillCopiesFile, Store } from "./store";
import { catalogPathError, hasCaseCollision, writeTree, type PreparedCatalogFile } from "./team-catalog";
import { createWorkQueue, type WorkQueue } from "./work-queue";

/** Records kept per list; the oldest go first. */
const RECORD_LIMIT = 500;
/** How long to wait before work that failed is tried again, while nothing else starts a run. */
const RETRY_MS: readonly number[] = [30_000, 60_000, 120_000, 300_000, 600_000];

type SendReason = "not_found" | "too_large" | "too_many_files" | "secret_found" | "unreadable" | "not_a_skill" | "case_collision";
type CloseResult = "installed" | "kept_existing" | "cancelled" | "failed";

const SEND_REASONS: Record<PublishLocalCode, SendReason> = {
  not_found: "not_found",
  not_a_folder: "not_found",
  zip_unsupported: "not_a_skill",
  not_a_skill: "not_a_skill",
  not_a_plugin: "not_a_skill",
  too_many_files: "too_many_files",
  too_large: "too_large",
  unreadable: "unreadable",
  case_collision: "case_collision",
};

export interface SkillCopiesDeps {
  store: Pick<Store, "readCredential" | "readSkillCopies" | "writeSkillCopies">;
  readSettingsOrigin(): Promise<string | null>;
  api: Pick<InventoryApi, "listTeamSkills" | "requestSkillCopy" | "listSkillCopies" | "sendSkillCopy" | "getSkillCopy" | "closeSkillCopy">;
  paths: Paths;
  env?: NodeJS.ProcessEnv;
  /** The plugin's private data directory; replaced skills are kept under it. */
  dir: string;
  /** The queue every change of `~/.agent-memory` and of the managed state runs in. */
  enqueue: WorkQueue;
  /** The managed-home pass, without the queue: it runs inside the same slot as the change. */
  reconcile(): Promise<unknown>;
  scan?: (args: ScanArgs) => Promise<LocatedSkill[]>;
  now(): number;
  log(message: string): void;
  /** Tests shorten the waits of a retry. */
  retryMs?: readonly number[];
}

interface Session {
  origin: string;
  instanceId: string;
  key: string;
  userId: string;
  machineId: string;
}

/** A skill of the same name that is already on this machine. */
interface Taken {
  path: string;
  label: string;
  /** The folder in `~/.agent-memory/skills`; the others are entries of a tool folder. */
  catalog: boolean;
}

class TargetExists extends Error {}
class LinkedFolder extends Error {}

const emptyFile = (): SkillCopiesFile => ({ version: 1, installs: [], given: [], seen: [] });

async function entryInfo(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

/** The path with its folder resolved, so two spellings of one entry compare equal. */
async function entryIdentity(path: string): Promise<string> {
  const parent = await realpath(dirname(path)).catch(() => dirname(path));
  return join(parent, basename(path));
}

/** A link whose text points at `target`: the managed link to the catalog skill, live or waiting for it. */
async function linksTo(path: string, target: string): Promise<boolean> {
  const to = await readlink(path).catch(() => null);
  return to !== null && (await entryIdentity(resolve(dirname(path), to))) === (await entryIdentity(target));
}

/** Every file below `dir`, or null when it holds anything but folders and files. */
async function treeFiles(dir: string, prefix = ""): Promise<Map<string, Buffer> | null> {
  const found = new Map<string, Buffer>();
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      const below = await treeFiles(dir, rel);
      if (!below) return null;
      for (const [path, bytes] of below) found.set(path, bytes);
    } else if (entry.isFile()) {
      found.set(rel, await readFile(join(dir, rel)));
    } else {
      return null;
    }
  }
  return found;
}

async function sameTree(dir: string, files: readonly PreparedCatalogFile[]): Promise<boolean> {
  try {
    if (!(await lstat(dir)).isDirectory()) return false;
    const found = await treeFiles(dir);
    return found !== null && found.size === files.length && files.every((file) => found.get(file.path)?.equals(file.bytes) === true);
  } catch {
    return false;
  }
}

/** The server's files, checked again before anything is written; null when they cannot be installed. */
function prepare(name: string, files: readonly TeamCatalogFile[]): PreparedCatalogFile[] | null {
  if (localSkillNameError(name) !== null) return null;
  const seen = new Set<string>();
  const out: PreparedCatalogFile[] = [];
  for (const file of files) {
    if (catalogPathError(file.path) !== null || seen.has(file.path)) return null;
    seen.add(file.path);
    const bytes = Buffer.from(file.content, "base64");
    if (bytes.length !== file.size_bytes) return null;
    out.push({ path: file.path, bytes, executable: file.is_executable });
  }
  if (hasCaseCollision(seen) || !seen.has("SKILL.md")) return null;
  return out;
}

const reasonOf = (error: unknown): string =>
  error instanceof SkillCopyApiError ? error.reason : error instanceof Error ? error.name : "unknown";

const noticeKey = (copy: CopyView) => `${copy.copyId}:${copy.needsChoice ? "choice" : "arrived"}`;

export function createSkillCopies(deps: SkillCopiesDeps) {
  const scan = deps.scan ?? scanLocatedSkills;
  const env = deps.env ?? process.env;
  /** One writer of the record file at a time. */
  const records = createWorkQueue();
  /** The list as last read, and the account it belongs to. */
  let cache: { account: string; rows: SkillCopyRow[] } | null = null;
  /** True after an answer that says the server has no skill copy, until the channel opens again. */
  let unsupported = false;
  let running: Promise<void> | null = null;
  let again = false;
  const retryMs = deps.retryMs ?? RETRY_MS;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let attempts = 0;
  let stopped = false;
  /** Copies the user cancelled here, so a download already on its way is not installed. */
  const cancelled = new Set<string>();

  async function session(): Promise<Session | null> {
    const credential = await deps.store.readCredential();
    if (!credential) return null;
    const expires = Date.parse(credential.expiresAt);
    if (!Number.isFinite(expires) || expires <= deps.now()) return null;
    if (!credentialMatchesOrigin(await deps.readSettingsOrigin(), credential.origin)) return null;
    return {
      origin: credential.origin,
      instanceId: credential.instanceId,
      key: credential.key,
      userId: credential.account.userId,
      machineId: credential.installId,
    };
  }

  const accountOf = (s: Session) => [s.origin, s.instanceId, s.userId, s.machineId].join("\0");

  /** False after a log out or a change of account: nothing more is sent or written for the old one. */
  async function still(s: Session): Promise<boolean> {
    const now = await session();
    return now !== null && now.key === s.key && accountOf(now) === accountOf(s);
  }

  const readRecords = async () => (await deps.store.readSkillCopies()) ?? emptyFile();
  const installOf = async (copyId: string) => (await readRecords()).installs.find((entry) => entry.copyId === copyId);

  function updateRecords(change: (file: SkillCopiesFile) => void): Promise<void> {
    return records(async () => {
      const file = await readRecords();
      change(file);
      file.installs = file.installs.slice(-RECORD_LIMIT);
      file.given = file.given.slice(-RECORD_LIMIT);
      file.seen = file.seen.slice(-RECORD_LIMIT);
      await deps.store.writeSkillCopies(file);
    });
  }

  function record(s: Session, row: RequesterCopyRow, state: "installing" | "installed" | "conflict"): Promise<void> {
    return updateRecords((file) => {
      file.installs = [
        ...file.installs.filter((entry) => entry.copyId !== row.copy_id),
        {
          copyId: row.copy_id,
          userId: s.userId,
          name: row.name,
          ownerName: row.owner_name,
          hash: row.sent_hash ?? row.requested_hash,
          at: deps.now(),
          state,
        },
      ];
    });
  }

  function remember(s: Session, row: SkillCopyRow): void {
    if (cache?.account !== accountOf(s)) return;
    cache = { account: cache.account, rows: [...cache.rows.filter((item) => item.copy_id !== row.copy_id), row] };
  }

  async function close(s: Session, copyId: string, result: CloseResult, reason?: string): Promise<void> {
    if (!(await still(s))) return;
    remember(s, await deps.api.closeSkillCopy(s.origin, s.instanceId, s.key, copyId, s.machineId, result, reason));
  }

  // ── Owner side ──

  /** The folder of the requested skill, read for sending; a reason when it cannot be sent. */
  async function readSkill(row: OwnerCopyRow): Promise<{ files: PublishPayloadFile[] } | { reason: SendReason }> {
    const located = (await scan({ paths: deps.paths, env, workspaces: [] })).find(
      ({ skill }) =>
        skill.source === "user" &&
        skill.harness === row.harness &&
        skill.root_kind === row.root_kind &&
        skill.relative_path === row.relative_path,
    );
    if (!located) return { reason: "not_found" };
    try {
      const folder = await realpath(dirname(located.openedFile));
      const collected = (await collectPublishFiles(folder, "skill")).filter((file) => !isLoginFile(file.path));
      // The walk leaves a large file out; a copy without it would not be the skill.
      if (collected.some((file) => file.skipped === "too_large")) return { reason: "too_large" };
      const files = await readPublishFiles(folder, collected);
      // Every file, not only the UTF-8 ones: a text file in another encoding is sent as bytes.
      if (files.some((file) => bytesHoldSecret(decodePayload(file)))) return { reason: "secret_found" };
      return { files };
    } catch (error) {
      return { reason: error instanceof PublishLocalError ? SEND_REASONS[error.code] : "unreadable" };
    }
  }

  async function sendOne(s: Session, row: OwnerCopyRow): Promise<void> {
    let payload = await readSkill(row);
    if (!(await still(s))) return;
    const send = () => deps.api.sendSkillCopy(s.origin, s.instanceId, s.key, row.copy_id, s.machineId, payload);
    let sent: SkillCopyRow;
    try {
      sent = await send();
    } catch (error) {
      // A package that the server refuses would be refused on every nudge: say why instead.
      if (!(error instanceof SkillCopyApiError) || !("files" in payload)) throw error;
      if (error.reason !== "rejected" && error.reason !== "too_large") throw error;
      payload = { reason: error.reason === "too_large" ? "too_large" : "unreadable" };
      sent = await send();
    }
    remember(s, sent);
    if (sent.status !== "ready") return;
    await updateRecords((file) => {
      if (file.given.some((entry) => entry.copyId === row.copy_id)) return;
      file.given.push({ copyId: row.copy_id, userId: s.userId, name: row.name, requesterName: row.requester_name, at: deps.now() });
    });
  }

  // ── Requester side ──

  /** Where a skill of this name is already read from: the catalog folder, then each tool folder. */
  async function takenBy(name: string): Promise<Taken[]> {
    const target = join(agentMemorySkillsDir(deps.paths), name);
    const taken: Taken[] = [];
    // Two tool folders can be one folder through a link: it is listed once.
    const listed = new Set<string>();
    if (await entryInfo(target)) {
      taken.push({ path: target, label: "agent-memory", catalog: true });
      listed.add(await entryIdentity(target));
    }
    for (const root of userSkillDirs(deps.paths)) {
      const path = join(root.dir, name);
      const info = await entryInfo(path);
      if (!info) continue;
      if (info.isSymbolicLink() && (await linksTo(path, target))) continue;
      const identity = await entryIdentity(path);
      if (listed.has(identity)) continue;
      listed.add(identity);
      taken.push({ path, label: root.rootKind, catalog: false });
    }
    return taken;
  }

  /** Stage beside the target, then move in by a rename that leaves an existing folder alone. */
  async function installFiles(copyId: string, name: string, files: readonly PreparedCatalogFile[]): Promise<void> {
    const skills = agentMemorySkillsDir(deps.paths);
    const target = join(skills, name);
    if (!(await ownParentInside(target, skills, true, deps.paths))) throw new LinkedFolder();
    await mkdir(skills, { recursive: true });
    // A name with "~" is not a skill name, so a folder left by a crash is never read as a skill. The
    // random end keeps a second plugin process out of this one's files.
    const staged = join(skills, `~copy-${copyId}-${randomBytes(6).toString("hex")}`);
    try {
      await writeTree(staged, files);
      if (await entryInfo(target)) throw new TargetExists();
      try {
        await rename(staged, target);
      } catch (error) {
        if (await entryInfo(target)) throw new TargetExists();
        throw error;
      }
    } finally {
      await rm(staged, { recursive: true, force: true });
    }
  }

  async function linkTools(): Promise<void> {
    // The skill is in the catalog; a tool that could not be set up now is set up by the next pass.
    await deps.reconcile().catch(() => deps.log("skill copy: managed home pass failed"));
  }

  /** The files of a ready copy; null when the copy was closed because they cannot be had or installed. */
  async function download(s: Session, row: RequesterCopyRow): Promise<PreparedCatalogFile[] | null> {
    let files: TeamCatalogFile[];
    try {
      files = await deps.api.getSkillCopy(s.origin, s.instanceId, s.key, row.copy_id, s.machineId);
    } catch (error) {
      // A ready copy this member can no longer read: they left the shared team.
      if (!(error instanceof SkillCopyApiError) || error.reason !== "not_found") throw error;
      await close(s, row.copy_id, "failed", "not_found");
      return null;
    }
    const prepared = prepare(row.name, files);
    if (!prepared) await close(s, row.copy_id, "failed", "bad_package");
    return prepared;
  }

  /** Runs inside the shared queue. */
  async function install(
    s: Session,
    row: RequesterCopyRow,
    files: readonly PreparedCatalogFile[],
  ): Promise<"installed" | "conflict" | "stopped"> {
    if (cancelled.has(row.copy_id) || !(await still(s))) return "stopped";
    const target = join(agentMemorySkillsDir(deps.paths), row.name);
    // Done before a crash, or by another process: the record says so, or the move happened and its record did not.
    const done = async () => {
      const state = (await installOf(row.copy_id))?.state;
      return state === "installed" || (state === "installing" && (await sameTree(target, files)));
    };
    if (!(await done())) {
      if ((await takenBy(row.name)).length > 0) {
        // Another process may have moved it in since the look above.
        if (!(await done())) {
          await record(s, row, "conflict");
          return "conflict";
        }
      }
      await record(s, row, "installing");
      try {
        await installFiles(row.copy_id, row.name, files);
      } catch (error) {
        if (!(error instanceof TargetExists)) throw error;
        // Another process moved the same files in first.
        if (!(await sameTree(target, files))) {
          await record(s, row, "conflict");
          return "conflict";
        }
      }
    }
    await record(s, row, "installed");
    await linkTools();
    return "installed";
  }

  async function receive(s: Session, row: RequesterCopyRow): Promise<void> {
    const known = (await installOf(row.copy_id))?.state;
    // Installed before a crash or by another plugin process: only the close is left.
    if (known === "installed") return close(s, row.copy_id, "installed");
    // It waits for the user's choice: the files are not fetched again while the name is still taken.
    if (known === "conflict" && (await takenBy(row.name)).length > 0) return;
    const files = await download(s, row);
    if (!files) return;
    let outcome: "installed" | "conflict" | "stopped";
    try {
      outcome = await deps.enqueue(() => install(s, row, files));
    } catch (error) {
      deps.log(`skill copy: install failed (${reasonOf(error)})`);
      return close(s, row.copy_id, "failed", "install_failed");
    }
    if (outcome === "installed") await close(s, row.copy_id, "installed");
  }

  async function move(from: string, to: string): Promise<void> {
    await mkdir(dirname(to), { recursive: true });
    try {
      await rename(from, to);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
      await cp(from, to, { recursive: true, verbatimSymlinks: true });
      await rm(from, { recursive: true, force: true });
    }
  }

  /**
   * Move every skill of that name into a backup, then install. A tool folder entry is replaced by a link to
   * the installed copy. When a step fails, everything goes back where it was. Runs inside the shared queue.
   */
  async function replace(s: Session, row: RequesterCopyRow, files: readonly PreparedCatalogFile[]): Promise<void> {
    const target = join(agentMemorySkillsDir(deps.paths), row.name);
    const stamp = new Date(deps.now()).toISOString().replace(/[:.]/g, "-");
    const backup = join(deps.dir, "skill-backups", `${row.name}-${stamp}`);
    const taken = await takenBy(row.name);
    for (const entry of taken) {
      // Nothing is moved through a folder that is reached through a link.
      if (!(await ownParentInside(entry.path, undefined, false, deps.paths))) throw new LinkedFolder();
    }
    const moved: (Taken & { kept: string })[] = [];
    let installed = false;
    try {
      for (const entry of taken) {
        const kept = join(backup, entry.label, row.name);
        await move(entry.path, kept);
        moved.push({ ...entry, kept });
      }
      await record(s, row, "installing");
      await installFiles(row.copy_id, row.name, files);
      installed = true;
      for (const entry of moved) {
        if (!entry.catalog) await symlink(target, entry.path, "junction");
      }
      await record(s, row, "installed");
    } catch (error) {
      const back = [...moved].reverse();
      for (const entry of back) {
        if (!entry.catalog && (await entryInfo(entry.path))?.isSymbolicLink()) await rm(entry.path, { force: true });
      }
      if (installed) await rm(target, { recursive: true, force: true });
      for (const entry of back) await move(entry.kept, entry.path);
      await record(s, row, "conflict");
      throw error;
    }
    await linkTools();
  }

  // ── Run ──

  /** A nudge comes once. Work that failed while the channel stays open needs its own next try. */
  function retryLater(failed: boolean): void {
    clearTimeout(retry);
    if (!failed || stopped) {
      attempts = 0;
      return;
    }
    retry = setTimeout(() => void run(), retryMs[Math.min(attempts, retryMs.length - 1)]);
    retry.unref?.();
    attempts += 1;
  }

  async function pass(): Promise<void> {
    if (unsupported || stopped) return;
    const s = await session();
    if (!s) {
      cache = null;
      return;
    }
    let rows: SkillCopyRow[];
    try {
      rows = await deps.api.listSkillCopies(s.origin, s.instanceId, s.key, s.machineId);
    } catch (error) {
      if (error instanceof SkillCopyApiError && error.reason === "unsupported") {
        unsupported = true;
        cache = null;
      } else {
        retryLater(true);
      }
      return;
    }
    if (!(await still(s))) return;
    cache = { account: accountOf(s), rows };
    let failed = false;
    for (const row of rows) {
      // One row at a time, and a failure stays with its row.
      try {
        if (row.role === "owner" && row.status === "waiting") await sendOne(s, row);
        else if (row.role === "requester" && row.status === "ready") await receive(s, row);
      } catch (error) {
        deps.log(`skill copy failed (${reasonOf(error)})`);
        // These two say the copy moved on: the next list shows where it is.
        failed ||= !(error instanceof SkillCopyApiError && (error.reason === "state_invalid" || error.reason === "not_found"));
      }
    }
    retryLater(failed);
  }

  /** One run at a time; a call during a run starts one more run after it. */
  function run(): Promise<void> {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      try {
        do {
          again = false;
          await pass().catch(() => deps.log("skill copy run failed"));
        } while (again);
      } finally {
        running = null;
      }
    })();
    return running;
  }

  // ── Screens ──

  async function state(): Promise<SkillCopiesState> {
    const s = await session();
    if (!s || unsupported) return emptyCopies(!unsupported);
    const file = await readRecords();
    const rows = cache?.account === accountOf(s) ? cache.rows : [];
    const seen = new Set(file.seen);
    const conflicts = new Set(file.installs.filter((entry) => entry.state === "conflict").map((entry) => entry.copyId));
    const copies: CopyView[] = rows
      .filter((row): row is RequesterCopyRow => row.role === "requester")
      .map((row) => ({
        copyId: row.copy_id,
        name: row.name,
        ownerName: row.owner_name,
        ownerOnline: row.owner_online,
        status: row.status,
        reason: row.reason,
        needsChoice: row.status === "ready" && conflicts.has(row.copy_id),
        changed: row.sent_hash !== null && row.sent_hash !== row.requested_hash,
        unseen: row.status === "installed" && !seen.has(`${row.copy_id}:arrived`),
        at: row.updated_at_ms,
      }))
      .sort((left, right) => right.at - left.at);
    const notices = copies.filter((copy) => copy.unseen || copy.needsChoice);
    return {
      supported: true,
      copies,
      given: file.given
        .filter((entry) => entry.userId === s.userId)
        .map(({ copyId, name, requesterName, at }) => ({ copyId, name, requesterName, at }))
        .reverse(),
      count: notices.length,
      fresh: notices.some((copy) => !seen.has(noticeKey(copy))),
    };
  }

  /** The user's answer for one of their requests. True when the server took it. */
  async function answer(copyId: string, choice: CopyChoice): Promise<boolean> {
    const s = await session();
    const row = cache?.rows.find((item) => item.copy_id === copyId);
    if (!s || cache?.account !== accountOf(s) || row?.role !== "requester") return false;
    if (choice === "cancel") {
      cancelled.add(copyId);
      await close(s, copyId, "cancelled");
      return true;
    }
    if (row.status !== "ready") return false;
    if (choice === "keep") {
      await close(s, copyId, "kept_existing");
      return true;
    }
    const files = await download(s, row);
    if (!files) return false;
    const replaced = await deps.enqueue(async () => {
      if (!(await still(s))) return false;
      await replace(s, row, files);
      return true;
    });
    if (replaced) await close(s, copyId, "installed");
    return replaced;
  }

  return {
    run,
    /** The plugin stops: no retry is left behind. */
    stop(): void {
      stopped = true;
      clearTimeout(retry);
    },
    /** Core said a copy of this device changed. */
    nudged: (): void => void run(),
    /** The channel opened: a server that had no skill copy may have it now. */
    opened(): void {
      unsupported = false;
      void run();
    },

    async teamSkills(): Promise<TeamSkillsResult> {
      const s = await session();
      if (!s || unsupported) return { supported: !unsupported, ok: false, skills: [] };
      try {
        return { supported: true, ok: true, skills: await deps.api.listTeamSkills(s.origin, s.instanceId, s.key) };
      } catch (error) {
        const missing = error instanceof SkillCopyApiError && error.reason === "unsupported";
        if (missing) unsupported = true;
        return { supported: !missing, ok: false, skills: [] };
      }
    },

    async copy(inventoryId: number): Promise<{ ok: boolean; state: SkillCopiesState }> {
      const s = await session();
      if (!s || unsupported) return { ok: false, state: await state() };
      let ok = true;
      try {
        const row = await deps.api.requestSkillCopy(s.origin, s.instanceId, s.key, inventoryId, s.machineId);
        if (cache?.account !== accountOf(s)) cache = { account: accountOf(s), rows: [] };
        remember(s, row);
      } catch (error) {
        ok = false;
        deps.log(`skill copy request failed (${reasonOf(error)})`);
      }
      return { ok, state: await state() };
    },

    /** `refresh` asks the server, and does the open work, before the answer. */
    async copies(refresh = false): Promise<SkillCopiesState> {
      if (refresh || cache === null) await run();
      return state();
    },

    async resolve(copyId: string, choice: CopyChoice): Promise<{ ok: boolean; state: SkillCopiesState }> {
      // The list as the server has it now: the copy may have moved since the screen was drawn. A cancel does not
      // wait for a run: the run it would wait for may be the download that never ends.
      if (choice !== "cancel") await run();
      let ok = false;
      try {
        ok = await answer(copyId, choice);
      } catch (error) {
        deps.log(`skill copy ${choice} failed (${reasonOf(error)})`);
      }
      return { ok, state: await state() };
    },

    /** The Inbox was opened. */
    async markSeen(): Promise<SkillCopiesState> {
      const keys = (await state()).copies.filter((copy) => copy.unseen || copy.needsChoice).map(noticeKey);
      if (keys.length > 0) {
        await updateRecords((file) => {
          file.seen = [...file.seen.filter((key) => !keys.includes(key)), ...keys];
        });
      }
      return state();
    },
  };
}

export type SkillCopies = ReturnType<typeof createSkillCopies>;
