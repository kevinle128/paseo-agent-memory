import { createHash } from "node:crypto";
import { cp, lstat, mkdir, readdir, rename, rm, rmdir, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { localSkillNameError } from "../shared/inventory";
import {
  skillOfPath,
  summarizeChanges,
  takeBoth,
  TeamChangesInput,
  TeamDiscardInput,
  TeamHistoryInput,
  TeamMergeAcceptInput,
  TeamMergePrepareInput,
  TeamSendInput,
  type TeamChangeErrorCode,
  type TeamChangesResult,
  type TeamDiscardResult,
  type TeamHistoryResult,
  type TeamMergeAcceptResult,
  type TeamMergePrepareResult,
  type TeamMergePreviewResult,
  type TeamSendResult,
} from "../shared/team-changes";
import { credentialMatchesOrigin } from "../shared/view";
import type { Paths } from "./harness-paths";
import { CatalogRequestRefused, InventoryApiError, type InventoryApi, type TeamCatalogFile, type TeamCatalogItemSummary } from "./inventory-api";
import { isStrictlyInside } from "./local-tree";
import type { MachineSettings } from "./login-machine";
import { ownParentInside } from "./own-parent";
import { checkSendableTree } from "./publish-local";
import { hasSecret, publicText } from "./skill-hub";
import type { ManagedCatalogItem, Store } from "./store";
import { catalogDest, catalogRoot, hashDiskTree, hashTeamCatalogFiles, installTree, keepHeld, ownedRecord, teamCatalogChanges, verifyTeamPackage, type OldTree, type PreparedCatalogFile } from "./team-catalog";
import { errorFor } from "./team-requests";
import { readLocalTeamTree } from "./team-local";
import { applyMerge, classify, hasManifest, MergeFailedError, MergeUnresolvedError, planMerge, summarizePlan } from "./team-merge";
import { DiffFailedError, diffTrees, GitMissingError, type TreeMap } from "./tree-diff";
import type { WorkQueue } from "./work-queue";

export interface TeamChangesDeps {
  store: Pick<Store, "readCredential" | "readManaged" | "writeManaged">;
  readSettings(): Promise<MachineSettings>;
  api: Pick<
    InventoryApi,
    | "listTeamCatalog"
    | "getTeamCatalogItem"
    | "getTeamCatalogVersion"
    | "listTeamCatalogVersions"
    | "getTeamCatalogRequest"
    | "submitTeamCatalogRequest"
    | "submitTeamCatalogChanges"
  >;
  paths: Paths;
  /** Where the diff may keep its temporary folder. */
  dataDir: string;
  findGit(): Promise<string | null>;
  /** The queue that every change of `~/.agent-memory` and `managed.json` goes through. */
  enqueue: WorkQueue;
  /** The sync and tool setup that follow a change of the folder. Runs after the queued part, never inside it. */
  reconcile(): Promise<unknown>;
  platform?: NodeJS.Platform;
  now?: () => number;
}

/** Most plugin versions the base cache holds: a version never changes, so a hit is always right. */
const BASE_CACHE_MAX = 8;

/** The saved copies of one plugin that are kept. */
const KEPT_COPIES = 3;
/** The folder of a saved copy that tells it apart from the backups of a skill of the same name. */
const SAVED = "team-plugin";

class Refused extends Error {
  constructor(
    readonly code: TeamChangeErrorCode,
    readonly paths?: string[],
    readonly serverVersion?: number,
    readonly backup?: string,
  ) {
    super(`team change refused ${code}`);
  }
}

function codeOf(error: unknown): TeamChangeErrorCode {
  if (error instanceof Refused) return error.code;
  if (error instanceof GitMissingError) return "git_missing";
  if (error instanceof MergeFailedError) return "merge_failed";
  if (error instanceof DiffFailedError) return "diff_failed";
  if (error instanceof CatalogRequestRefused && error.reason === "request_stale") return "server_moved";
  if (error instanceof CatalogRequestRefused || error instanceof InventoryApiError) return errorFor(error);
  console.error(`team change failed (${error instanceof Error ? error.name : "unknown"})`);
  return "bad_response";
}

function treeOfFiles(files: readonly PreparedCatalogFile[]): TreeMap {
  return new Map(files.map((file) => [file.path, file]));
}

function treeOf(files: readonly TeamCatalogFile[]): TreeMap {
  return new Map(files.map((file) => [file.path, { bytes: Buffer.from(file.content, "base64"), executable: file.is_executable }]));
}

function wireFile(file: PreparedCatalogFile) {
  return { path: file.path, content: file.bytes.toString("base64"), encoding: "base64" as const, is_executable: file.executable };
}

export function createTeamChanges(deps: TeamChangesDeps) {
  const platform = deps.platform ?? process.platform;
  const now = deps.now ?? Date.now;
  const baseCache = new Map<string, TreeMap>();

  async function session() {
    try {
      const [credential, settings] = await Promise.all([deps.store.readCredential(), deps.readSettings()]);
      if (!credential || !settings.origin) return null;
      if (!credentialMatchesOrigin(settings.origin, credential.origin)) return null;
      if (!(Date.parse(credential.expiresAt) > now())) return null;
      return { origin: settings.origin, instanceId: settings.instanceId, key: credential.key };
    } catch {
      return null;
    }
  }
  type Session = NonNullable<Awaited<ReturnType<typeof session>>>;

  const signedIn = async (): Promise<Session> => {
    const s = await session();
    if (!s) throw new Refused("signed_out");
    return s;
  };

  async function installedRecord(teamId: string, name: string): Promise<ManagedCatalogItem> {
    const file = await deps.store.readManaged();
    const record = file?.catalogItems.find((row) => row.kind === "plugin" && row.teamId === teamId && row.name === name);
    if (!record || catalogDest(deps.paths, "plugin", name) === null) throw new Refused("not_installed");
    return record;
  }

  // The cache is bound to the account: another key, or a signed-out session, never reads a package an earlier account fetched.
  const baseKey = (s: Session, teamId: string, name: string, version: number) =>
    `${createHash("sha256").update(s.key).digest("hex")}\0${teamId}\0${name}\0${version}`;

  /** The files of one version of a plugin. `null` when the catalog has no such version to compare with. */
  async function basePackage(s: Session, teamId: string, name: string, version: number): Promise<TreeMap | null> {
    if (version <= 0) return null;
    const key = baseKey(s, teamId, name, version);
    const cached = baseCache.get(key);
    if (cached) return cached;
    let tree: TreeMap | null;
    try {
      tree = treeOf((await deps.api.getTeamCatalogVersion(s.origin, s.instanceId, s.key, { teamId, name, version })).files);
    } catch (error) {
      // The history starts later than this version: the live copy is the base when it is that version.
      if (!(error instanceof InventoryApiError) || error.detail !== "not_found") throw error;
      const item = (await deps.api.listTeamCatalog(s.origin, s.instanceId, s.key)).find(
        (row) => row.kind === "plugin" && row.team_id === teamId && row.name === name,
      );
      if (!item || item.version !== version) return null;
      tree = treeOf((await deps.api.getTeamCatalogItem(s.origin, s.instanceId, s.key, { teamId, kind: "plugin", name })).files);
    }
    baseCache.set(key, tree);
    if (baseCache.size > BASE_CACHE_MAX) baseCache.delete(baseCache.keys().next().value!);
    return tree;
  }

  async function gitOptions() {
    await mkdir(deps.dataDir, { recursive: true });
    return { git: await deps.findGit(), workDir: deps.dataDir, platform };
  }

  async function diffAgainst(base: TreeMap | null, tree: TreeMap, baseVersion: number) {
    return summarizeChanges(await diffTrees(base ?? new Map(), tree, await gitOptions()), base ? baseVersion : null);
  }

  /** The plugin on the server now. */
  async function liveItem(s: Session, teamId: string, name: string): Promise<TeamCatalogItemSummary> {
    const live = (await deps.api.listTeamCatalog(s.origin, s.instanceId, s.key)).find((row) => row.kind === "plugin" && row.team_id === teamId && row.name === name);
    if (!live) throw new Refused("not_installed");
    return live;
  }

  async function liveFiles(s: Session, live: TeamCatalogItemSummary): Promise<PreparedCatalogFile[]> {
    const pack = await deps.api.getTeamCatalogItem(s.origin, s.instanceId, s.key, { teamId: live.team_id, kind: "plugin", name: live.name });
    const files = verifyTeamPackage(live, pack);
    if (!files) throw new Refused("bad_response");
    return files;
  }

  /** The files of the live version, proved by its hash: a send names its changes against them. */
  async function sendBase(s: Session, live: TeamCatalogItemSummary): Promise<TreeMap> {
    // A look at the changes may hold this version already.
    const held = baseCache.get(baseKey(s, live.team_id, live.name, live.version));
    if (held && hashTeamCatalogFiles([...held].map(([path, file]) => ({ ...file, path }))) === live.content_hash.toLowerCase()) return held;
    // The live package, not the history: a server that keeps no version history takes requests too.
    return treeOfFiles(await liveFiles(s, live));
  }

  /** The copy on this machine, read for an operation that may replace the folder: it must be what the member looked at. */
  async function lookedAt(teamId: string, name: string, treeHash: string) {
    const record = await installedRecord(teamId, name);
    const dest = catalogDest(deps.paths, "plugin", name)!;
    const local = await readLocalTeamTree(dest, record, platform);
    if (!local) throw new Refused("not_installed");
    if (local.hash !== treeHash) throw new Refused("changed_again");
    // The hash covers only the files a request can carry: a folder that holds others is not replaced, so they are never deleted.
    if (local.unsendable.length > 0) throw new Refused("unsendable_files", local.unsendable);
    return { record, dest, local };
  }

  const backupsDir = () => join(deps.dataDir, "skill-backups");

  /** A path as the member reads it, with the home folder as `~`. */
  const shown = (path: string) => (isStrictlyInside(deps.paths.home, path) ? `~${path.slice(deps.paths.home.length)}` : path);

  const exists = (path: string) =>
    lstat(path).then(
      () => true,
      () => false,
    );

  /** Removes the copy that this call made, and its folder when nothing else is in it. */
  async function dropCopy(entry: string) {
    await rm(join(entry, SAVED), { recursive: true, force: true }).catch(() => console.error("team change left a saved copy"));
    await rmdir(entry).catch(() => undefined);
  }

  /** Saves the member's copy before it is replaced, and reads it back. Returns the folder `<name>-<time>`. */
  async function saveCopy(name: string, held: Awaited<ReturnType<typeof lookedAt>>, treeHash: string): Promise<string> {
    const entry = join(backupsDir(), `${name}-${new Date(now()).toISOString().replace(/[:.]/g, "-")}`);
    try {
      await mkdir(entry, { recursive: true });
      // Fails when a copy is there already, so that one is never merged into or removed.
      await mkdir(join(entry, SAVED));
    } catch {
      throw new Refused("write_failed");
    }
    try {
      const copy = join(entry, SAVED, name);
      await cp(held.dest, copy, { recursive: true, verbatimSymlinks: true });
      const read = await readLocalTeamTree(copy, held.record, platform);
      if (!read) throw new Refused("write_failed");
      if (read.hash !== treeHash) throw new Refused("changed_again");
      if (read.unsendable.length > 0) throw new Refused("unsendable_files", read.unsendable);
      return entry;
    } catch (error) {
      await dropCopy(entry);
      const refused = error instanceof Refused ? error : new Refused("write_failed");
      throw new Refused(refused.code, refused.paths, undefined, (await exists(join(entry, SAVED))) ? shown(entry) : undefined);
    }
  }

  async function moveFolder(from: string, to: string) {
    try {
      await mkdir(dirname(to), { recursive: true });
      await rename(from, to).catch(async () => {
        await cp(from, to, { recursive: true, verbatimSymlinks: true });
        await rm(from, { recursive: true, force: true });
      });
    } catch {
      console.error(`team change could not move an edited folder; it stays next to the plugin as ${basename(from)}`);
    }
  }

  /** Keeps the newest copies of one plugin. Runs after the record is written, so it never fails the call. */
  async function prune(name: string) {
    try {
      const found = await Promise.all(
        (await readdir(backupsDir()))
          .filter((entry) => entry.startsWith(`${name}-`))
          .map((entry) => stat(join(backupsDir(), entry, SAVED, name)).then(() => entry, () => null)),
      );
      for (const entry of found.flatMap((item) => item ?? []).sort().slice(0, -KEPT_COPIES)) await rm(join(backupsDir(), entry), { recursive: true, force: true });
    } catch (error) {
      console.error(`team copy removal failed (${error instanceof Error ? error.name : "unknown"})`);
    }
  }

  /**
   * Puts `files` in the folder and records the server version as its base. The folder is read again after it was
   * moved aside: an edit made during the download keeps the folder as it was. `saved` is the folder of the copy
   * that was saved first. After a failure it stays unless the member's files are proved to be in the plugin folder.
   */
  async function replaceFolder(
    teamId: string,
    name: string,
    held: Awaited<ReturnType<typeof lookedAt>>,
    treeHash: string,
    files: readonly PreparedCatalogFile[],
    live: TeamCatalogItemSummary,
    serverFiles: readonly PreparedCatalogFile[],
    saved?: string,
  ) {
    let movedAside: { path: string; hash?: string; edited: boolean } | undefined;
    const settle = async (aside: string): Promise<OldTree> => {
      const again = await readLocalTeamTree(aside, held.record, platform);
      const edited = !again || again.hash !== treeHash || again.unsendable.length > 0;
      movedAside = { path: aside, hash: again?.hash, edited };
      if (edited) return "changed";
      try {
        await rm(aside, { recursive: true, force: true });
      } catch {
        return "kept";
      }
      return "removed";
    };
    const root = catalogRoot(deps.paths, "plugin");
    try {
      const old = await installTree(held.dest, files, settle, () => ownParentInside(held.dest, root, false, deps.paths));
      if (old === "changed") throw new Refused("changed_again");
      if (old === "kept" || old === "refused") throw new Refused("write_failed");
      const latest = await deps.store.readManaged();
      if (!latest) throw new Refused("write_failed");
      const executables = serverFiles.filter((file) => file.executable).map((file) => file.path).sort();
      const renewed = ownedRecord(live, hashDiskTree(serverFiles), executables, undefined, saved === undefined ? undefined : shown(saved));
      await deps.store.writeManaged({
        ...latest,
        catalogItems: latest.catalogItems.map((row) => (row.kind === "plugin" && row.teamId === teamId && row.name === name ? keepHeld(row, renewed) : row)),
      });
    } catch (error) {
      if (saved === undefined) throw error;
      const present = await readLocalTeamTree(held.dest, held.record, platform);
      // The edited folder could not go back: it holds the newest edit, so it goes next to the saved copy.
      const stuck = movedAside?.edited === true && (await exists(movedAside.path));
      if (stuck) await moveFolder(movedAside!.path, join(saved, `${SAVED}-edited`, name));
      else if (present && (present.hash === treeHash || present.hash === movedAside?.hash)) await dropCopy(saved);
      const code = !stuck && error instanceof Refused && error.code === "changed_again" ? "changed_again" : "write_failed";
      throw new Refused(code, undefined, undefined, (await exists(join(saved, SAVED))) ? shown(saved) : undefined);
    }
    if (saved !== undefined) await prune(name);
  }

  async function localChanges(teamId: string, name: string): Promise<TeamChangesResult> {
    try {
      const s = await signedIn();
      const record = await installedRecord(teamId, name);
      const local = await readLocalTeamTree(catalogDest(deps.paths, "plugin", name)!, record, platform);
      if (!local) throw new Refused("not_installed");
      const base = await basePackage(s, teamId, name, record.version);
      const tree: TreeMap = new Map(local.files.map((file) => [file.path, { bytes: file.bytes, executable: file.executable }]));
      const changes = await diffAgainst(base, tree, record.version);
      return { state: "ok", changes, treeHash: local.hash, ...(local.unsendable.length > 0 ? { unsendable: local.unsendable } : {}) };
    } catch (error) {
      return { state: "error", code: codeOf(error) };
    }
  }

  /** The files a pending request staged, compared with the version it was built on. */
  async function requestChanges(requestId: string): Promise<TeamChangesResult> {
    try {
      const s = await signedIn();
      const found = await deps.api.getTeamCatalogRequest(s.origin, s.instanceId, s.key, requestId);
      // Core drops the staged files when a request leaves pending: there is nothing left to show.
      if (found.request.status !== "pending") throw new Refused("request_not_pending");
      const { team_id: teamId, name } = found.request;
      const baseVersion =
        found.request.base_version ??
        (await deps.api.listTeamCatalog(s.origin, s.instanceId, s.key)).find((row) => row.kind === "plugin" && row.team_id === teamId && row.name === name)?.version ??
        0;
      const base = await basePackage(s, teamId, name, baseVersion);
      return { state: "ok", changes: await diffAgainst(base, treeOf(found.files), baseVersion) };
    } catch (error) {
      return { state: "error", code: codeOf(error) };
    }
  }

  /** My copy against the server version, each file marked with who changed it since the version my copy started from. */
  async function compareChanges(teamId: string, name: string): Promise<TeamChangesResult> {
    try {
      const s = await signedIn();
      const record = await installedRecord(teamId, name);
      const local = await readLocalTeamTree(catalogDest(deps.paths, "plugin", name)!, record, platform);
      if (!local) throw new Refused("not_installed");
      const live = await liveItem(s, teamId, name);
      const server = treeOfFiles(await liveFiles(s, live));
      const mine = treeOfFiles(local.files);
      const sides = classify((await basePackage(s, teamId, name, record.version)) ?? new Map(), mine, server);
      const files = (await diffTrees(mine, server, await gitOptions())).map((file) => ({ ...file, side: sides.get(file.path) }));
      return { state: "ok", changes: summarizeChanges(files, live.version), treeHash: local.hash };
    } catch (error) {
      return { state: "error", code: codeOf(error) };
    }
  }

  /** One kept version against the version before it. Nothing before it (the first version, or the oldest kept) is an empty old side. */
  async function versionChanges(teamId: string, name: string, version: number): Promise<TeamChangesResult> {
    try {
      const s = await signedIn();
      const tree = await basePackage(s, teamId, name, version);
      if (!tree) throw new Refused("bad_response");
      return { state: "ok", changes: await diffAgainst(await basePackage(s, teamId, name, version - 1), tree, version - 1) };
    } catch (error) {
      return { state: "error", code: codeOf(error) };
    }
  }

  async function changes(raw: unknown): Promise<TeamChangesResult> {
    const parsed = TeamChangesInput.safeParse(raw);
    if (!parsed.success) return { state: "error", code: "bad_response" };
    const input = parsed.data;
    if (input.source === "local") return localChanges(input.teamId, input.name);
    if (input.source === "request") return requestChanges(input.requestId);
    if (input.source === "compare") return compareChanges(input.teamId, input.name);
    return versionChanges(input.teamId, input.name, input.version);
  }

  /** The kept versions of a plugin, newest first, in the form the history list shows. */
  async function history(raw: unknown): Promise<TeamHistoryResult> {
    const parsed = TeamHistoryInput.safeParse(raw);
    if (!parsed.success) return { state: "error", code: "bad_response" };
    try {
      const s = await signedIn();
      const rows = await deps.api.listTeamCatalogVersions(s.origin, s.instanceId, s.key, parsed.data);
      const versions = rows
        .filter((row) => Number.isInteger(row.version) && row.version > 0)
        .sort((a, b) => b.version - a.version)
        .map((row) => ({
          version: row.version,
          updatedBy: publicText(row.updated_by, s.key, 128),
          approvedBy: row.approved_by ? publicText(row.approved_by, s.key, 128) : "",
          atMs: Number.isFinite(row.created_at_ms) ? row.created_at_ms : 0,
          note: publicText(row.note, s.key, 1000),
          fileCount: row.changes ? row.changes.length : row.file_count,
          skills: [...new Set((row.changes ?? []).flatMap((change) => skillOfPath(change.path) ?? []))]
            .filter((skill) => !hasSecret(skill, s.key) && localSkillNameError(skill) === null)
            .sort(),
          baseline: row.changes === null,
          first: row.version === 1 && row.changes !== null && row.changes.length > 0 && row.changes.every((change) => change.change === "added"),
        }));
      return { state: "ok", versions };
    } catch (error) {
      return { state: "error", code: codeOf(error) };
    }
  }

  /** The copy on this machine goes to the admins as a request built on the version it started from. */
  async function send(raw: unknown): Promise<TeamSendResult> {
    const parsed = TeamSendInput.safeParse(raw);
    if (!parsed.success) return { state: "error", code: "bad_response" };
    const { teamId, name, note } = parsed.data;
    return deps.enqueue(async (): Promise<TeamSendResult> => {
      try {
        const s = await signedIn();
        const record = await installedRecord(teamId, name);
        const local = await readLocalTeamTree(catalogDest(deps.paths, "plugin", name)!, record, platform);
        if (!local) throw new Refused("not_installed");
        if (!local.changed) throw new Refused("no_changes");
        if (local.unsendable.length > 0) throw new Refused("unsendable_files", local.unsendable);
        const live = (await deps.api.listTeamCatalog(s.origin, s.instanceId, s.key)).find(
          (row) => row.kind === "plugin" && row.team_id === teamId && row.name === name,
        );
        if (!live) throw new Refused("not_installed");
        // A newer version is on the server: the member compares and merges first, never sends over it.
        if (live.version !== record.version) throw new Refused("server_moved", undefined, live.version);
        const base = await sendBase(s, live);
        // Includes the base paths that the read of the copy leaves out: else the built package has another hash.
        const { files: changed, deleted } = teamCatalogChanges(base, local.files);
        const text = note.trim();
        const request = { teamId, name, baseVersion: record.version, ...(text ? { note: text } : {}) };
        const sent = await deps.api
          .submitTeamCatalogChanges(s.origin, s.instanceId, s.key, {
            ...request,
            contentHash: local.hash,
            files: changed.map(wireFile),
            deleted,
          })
          .catch((error: unknown) => {
            if (!(error instanceof CatalogRequestRefused && error.reason === "server_outdated")) throw error;
            // A server without the changes action. Only here is the list complete: this route reads `files` as the whole plugin.
            return deps.api.submitTeamCatalogRequest(s.origin, s.instanceId, s.key, { ...request, files: local.files.map(wireFile) });
          });
        return { state: "ok", requestId: sent.requestId, baseVersion: record.version, fileCount: sent.fileCount };
      } catch (error) {
        return {
          state: "error",
          // Only a send says that it took too long: the words of that code tell the member to send again.
          code: error instanceof InventoryApiError && error.detail === "timeout" ? "timed_out" : codeOf(error),
          ...(error instanceof Refused && error.paths ? { paths: error.paths } : {}),
          ...(error instanceof Refused && error.serverVersion !== undefined ? { serverVersion: error.serverVersion } : {}),
        };
      }
    });
  }

  /**
   * The folder goes back to the version on the server, after the member's copy is saved. A newer edit than the one
   * the member looked at is never lost.
   */
  async function discard(raw: unknown): Promise<TeamDiscardResult> {
    const parsed = TeamDiscardInput.safeParse(raw);
    if (!parsed.success) return { state: "error", code: "bad_response" };
    const { teamId, name, treeHash, serverVersion } = parsed.data;
    const result = await deps.enqueue(async (): Promise<TeamDiscardResult> => {
      try {
        const s = await signedIn();
        const held = await lookedAt(teamId, name, treeHash);
        const live = await liveItem(s, teamId, name);
        if (serverVersion !== undefined && live.version !== serverVersion) throw new Refused("server_moved");
        const files = await liveFiles(s, live);
        const saved = await saveCopy(name, held, treeHash);
        await replaceFolder(teamId, name, held, treeHash, files, live, files, saved);
        return { state: "ok" };
      } catch (error) {
        return {
          state: "error",
          code: codeOf(error),
          ...(error instanceof Refused && error.paths ? { paths: error.paths } : {}),
          ...(error instanceof Refused && error.backup ? { backup: error.backup } : {}),
        };
      }
    });
    // Outside the queued part: the reconcile takes the same queue, so inside it would wait for itself.
    if (result.state === "ok") await deps.reconcile().catch(() => console.error("team discard reconcile failed"));
    return result;
  }

  /** What merging the copy into the server version gives: the files that merge on their own, and the conflicts the member settles. */
  async function mergePrepare(raw: unknown): Promise<TeamMergePrepareResult> {
    const parsed = TeamMergePrepareInput.safeParse(raw);
    if (!parsed.success) return { state: "error", code: "bad_response" };
    const { teamId, name } = parsed.data;
    try {
      const s = await signedIn();
      const record = await installedRecord(teamId, name);
      const local = await readLocalTeamTree(catalogDest(deps.paths, "plugin", name)!, record, platform);
      if (!local) throw new Refused("not_installed");
      if (local.unsendable.length > 0) throw new Refused("unsendable_files", local.unsendable);
      const live = await liveItem(s, teamId, name);
      const base = await basePackage(s, teamId, name, record.version);
      const mine = treeOfFiles(local.files);
      const plan = await planMerge(base, mine, treeOfFiles(await liveFiles(s, live)), await gitOptions());
      const files = summarizePlan(plan);
      // What accepting the start texts writes. A whole file has no start side, so it is left as my copy has it.
      const results = files.flatMap((item) => item.conflicts.map((conflict) => ({ path: item.path, index: conflict.index, text: takeBoth(conflict.mine, conflict.server) })));
      const merged = applyMerge(plan.filter((item) => item.kind !== "whole"), mine, results, []);
      const changes = summarizeChanges(await diffTrees(mine, treeOfFiles(merged), await gitOptions()), null);
      return { state: "ok", treeHash: local.hash, baseVersion: base ? record.version : null, serverVersion: live.version, files, changes };
    } catch (error) {
      return { state: "error", code: codeOf(error), ...(error instanceof Refused && error.paths ? { paths: error.paths } : {}) };
    }
  }

  /** The merge the member settled, with every check that comes before the folder is written. */
  async function settledMerge(input: TeamMergeAcceptInput) {
    const { teamId, name, treeHash, serverVersion, results, takes } = input;
    const s = await signedIn();
    const held = await lookedAt(teamId, name, treeHash);
    const live = await liveItem(s, teamId, name);
    if (live.version !== serverVersion) throw new Refused("server_moved");
    const serverFiles = await liveFiles(s, live);
    const base = await basePackage(s, teamId, name, held.record.version);
    const mine = treeOfFiles(held.local.files);
    const plan = await planMerge(base, mine, treeOfFiles(serverFiles), await gitOptions());
    let merged: PreparedCatalogFile[];
    try {
      merged = applyMerge(plan, mine, results, takes);
    } catch (error) {
      if (error instanceof MergeUnresolvedError) throw new Refused(error.known ? "bad_response" : "unresolved");
      throw error;
    }
    if (!hasManifest(merged)) throw new Refused("not_a_plugin");
    // The folder must stay sendable: a request reads it by the same name and size rules.
    const sendable = checkSendableTree(merged);
    if (sendable.unsendable.length > 0) throw new Refused("unsendable_files", sendable.unsendable);
    if (sendable.tooLarge) throw new Refused("too_large", sendable.oversize.length > 0 ? sendable.oversize : undefined);
    return { held, live, serverFiles, mine, merged };
  }

  /** What accepting these answers would change in the copy. Nothing is written or sent. */
  async function mergePreview(raw: unknown): Promise<TeamMergePreviewResult> {
    const parsed = TeamMergeAcceptInput.safeParse(raw);
    if (!parsed.success) return { state: "error", code: "bad_response" };
    // Queued like the accept, so it never reads a folder that a write is replacing.
    return deps.enqueue(async (): Promise<TeamMergePreviewResult> => {
      try {
        const { mine, merged } = await settledMerge(parsed.data);
        return { state: "ok", changes: summarizeChanges(await diffTrees(mine, treeOfFiles(merged), await gitOptions()), null) };
      } catch (error) {
        return { state: "error", code: codeOf(error), ...(error instanceof Refused && error.paths ? { paths: error.paths } : {}) };
      }
    });
  }

  /** Writes the merge the member settled. The copy is then based on the server version and counts as changed. */
  async function mergeAccept(raw: unknown): Promise<TeamMergeAcceptResult> {
    const parsed = TeamMergeAcceptInput.safeParse(raw);
    if (!parsed.success) return { state: "error", code: "bad_response" };
    const { teamId, name, treeHash } = parsed.data;
    const result = await deps.enqueue(async (): Promise<TeamMergeAcceptResult> => {
      try {
        const { held, live, serverFiles, merged } = await settledMerge(parsed.data);
        await replaceFolder(teamId, name, held, treeHash, merged, live, serverFiles);
        return { state: "ok" };
      } catch (error) {
        return { state: "error", code: codeOf(error), ...(error instanceof Refused && error.paths ? { paths: error.paths } : {}) };
      }
    });
    // Outside the queued part: the reconcile takes the same queue, so inside it would wait for itself.
    if (result.state === "ok") await deps.reconcile().catch(() => console.error("team merge reconcile failed"));
    return result;
  }

  return { changes, history, send, discard, mergePrepare, mergePreview, mergeAccept };
}

export type TeamChanges = ReturnType<typeof createTeamChanges>;
