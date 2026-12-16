import { mkdir, rm } from "node:fs/promises";
import { skillOfPath, summarizeChanges, TeamChangesInput, TeamDiscardInput, TeamHistoryInput, TeamSendInput, type TeamChangeErrorCode, type TeamChangesResult, type TeamDiscardResult, type TeamHistoryResult, type TeamSendResult } from "../shared/team-changes";
import { credentialMatchesOrigin } from "../shared/view";
import type { Paths } from "./harness-paths";
import { CatalogRequestRefused, InventoryApiError, type InventoryApi, type TeamCatalogFile } from "./inventory-api";
import type { MachineSettings } from "./login-machine";
import { ownParentInside } from "./own-parent";
import { publicText } from "./skill-hub";
import type { ManagedCatalogItem, Store } from "./store";
import { catalogDest, catalogRoot, hashDiskTree, installTree, ownedRecord, verifyTeamPackage, type OldTree } from "./team-catalog";
import { errorFor } from "./team-requests";
import { readLocalTeamTree } from "./team-local";
import { DiffFailedError, diffTrees, GitMissingError, type TreeMap } from "./tree-diff";
import type { WorkQueue } from "./work-queue";

export interface TeamChangesDeps {
  store: Pick<Store, "readCredential" | "readManaged" | "writeManaged">;
  readSettings(): Promise<MachineSettings>;
  api: Pick<
    InventoryApi,
    "listTeamCatalog" | "getTeamCatalogItem" | "getTeamCatalogVersion" | "listTeamCatalogVersions" | "getTeamCatalogRequest" | "submitTeamCatalogRequest"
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

class Refused extends Error {
  constructor(
    readonly code: TeamChangeErrorCode,
    readonly paths?: string[],
    readonly serverVersion?: number,
  ) {
    super(`team change refused ${code}`);
  }
}

function codeOf(error: unknown): TeamChangeErrorCode {
  if (error instanceof Refused) return error.code;
  if (error instanceof GitMissingError) return "git_missing";
  if (error instanceof DiffFailedError) return "diff_failed";
  if (error instanceof CatalogRequestRefused && error.reason === "request_stale") return "server_moved";
  if (error instanceof CatalogRequestRefused || error instanceof InventoryApiError) return errorFor(error);
  console.error(`team change failed (${error instanceof Error ? error.name : "unknown"})`);
  return "bad_response";
}

function treeOf(files: readonly TeamCatalogFile[]): TreeMap {
  return new Map(files.map((file) => [file.path, { bytes: Buffer.from(file.content, "base64"), executable: file.is_executable }]));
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

  /** The files of one version of a plugin. `null` when the catalog has no such version to compare with. */
  async function basePackage(s: Session, teamId: string, name: string, version: number): Promise<TreeMap | null> {
    if (version <= 0) return null;
    const key = `${teamId}\0${name}\0${version}`;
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

  async function diffAgainst(base: TreeMap | null, tree: TreeMap, baseVersion: number) {
    await mkdir(deps.dataDir, { recursive: true });
    const files = await diffTrees(base ?? new Map(), tree, { git: await deps.findGit(), workDir: deps.dataDir, platform });
    return summarizeChanges(files, base ? baseVersion : null);
  }

  async function localChanges(teamId: string, name: string): Promise<TeamChangesResult> {
    try {
      const s = await signedIn();
      const record = await installedRecord(teamId, name);
      const local = await readLocalTeamTree(catalogDest(deps.paths, "plugin", name)!, record, platform);
      if (!local) throw new Refused("not_installed");
      const base = await basePackage(s, teamId, name, record.version);
      const tree: TreeMap = new Map(local.files.map((file) => [file.path, { bytes: file.bytes, executable: file.executable }]));
      return { state: "ok", changes: await diffAgainst(base, tree, record.version), treeHash: local.hash };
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
          skills: [...new Set((row.changes ?? []).flatMap((change) => skillOfPath(change.path) ?? []))].sort(),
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
        const files = local.files.map((file) => ({
          path: file.path,
          content: file.bytes.toString("base64"),
          encoding: "base64" as const,
          is_executable: file.executable,
        }));
        const text = note.trim();
        const sent = await deps.api.submitTeamCatalogRequest(s.origin, s.instanceId, s.key, {
          teamId,
          name,
          files,
          baseVersion: record.version,
          ...(text ? { note: text } : {}),
        });
        return { state: "ok", requestId: sent.requestId, baseVersion: record.version, fileCount: sent.fileCount };
      } catch (error) {
        return {
          state: "error",
          code: codeOf(error),
          ...(error instanceof Refused && error.paths ? { paths: error.paths } : {}),
          ...(error instanceof Refused && error.serverVersion !== undefined ? { serverVersion: error.serverVersion } : {}),
        };
      }
    });
  }

  /** The folder goes back to the version on the server. A newer edit than the one the member looked at is never lost. */
  async function discard(raw: unknown): Promise<TeamDiscardResult> {
    const parsed = TeamDiscardInput.safeParse(raw);
    if (!parsed.success) return { state: "error", code: "bad_response" };
    const { teamId, name, treeHash } = parsed.data;
    const result = await deps.enqueue(async (): Promise<TeamDiscardResult> => {
      try {
        const s = await signedIn();
        const record = await installedRecord(teamId, name);
        const dest = catalogDest(deps.paths, "plugin", name)!;
        const local = await readLocalTeamTree(dest, record, platform);
        if (!local) throw new Refused("not_installed");
        if (local.hash !== treeHash) throw new Refused("changed_again");
        // The hash covers only the files a request can carry: a folder that holds others is not replaced, so they are never deleted.
        if (local.unsendable.length > 0) throw new Refused("unsendable_files", local.unsendable);
        const live = (await deps.api.listTeamCatalog(s.origin, s.instanceId, s.key)).find(
          (row) => row.kind === "plugin" && row.team_id === teamId && row.name === name,
        );
        if (!live) throw new Refused("not_installed");
        const pack = await deps.api.getTeamCatalogItem(s.origin, s.instanceId, s.key, { teamId, kind: "plugin", name });
        const files = verifyTeamPackage(live, pack);
        if (!files) throw new Refused("bad_response");
        // The folder is read again after it was moved aside: an edit made during the download keeps the folder.
        const settle = async (aside: string): Promise<OldTree> => {
          const again = await readLocalTeamTree(aside, record, platform);
          if (!again || again.hash !== treeHash || again.unsendable.length > 0) return "changed";
          try {
            await rm(aside, { recursive: true, force: true });
          } catch {
            return "kept";
          }
          return "removed";
        };
        const root = catalogRoot(deps.paths, "plugin");
        const old = await installTree(dest, files, settle, () => ownParentInside(dest, root, false, deps.paths));
        if (old === "changed") throw new Refused("changed_again");
        if (old === "kept" || old === "refused") throw new Refused("write_failed");
        const latest = await deps.store.readManaged();
        if (!latest) throw new Refused("write_failed");
        const renewed = ownedRecord(live, hashDiskTree(files), files.filter((file) => file.executable).map((file) => file.path).sort());
        await deps.store.writeManaged({
          ...latest,
          catalogItems: latest.catalogItems.map((row) => (row.kind === "plugin" && row.teamId === teamId && row.name === name ? renewed : row)),
        });
        return { state: "ok" };
      } catch (error) {
        return { state: "error", code: codeOf(error), ...(error instanceof Refused && error.paths ? { paths: error.paths } : {}) };
      }
    });
    // Outside the queued part: the reconcile takes the same queue, so inside it would wait for itself.
    if (result.state === "ok") await deps.reconcile().catch(() => console.error("team discard reconcile failed"));
    return result;
  }

  return { changes, history, send, discard };
}

export type TeamChanges = ReturnType<typeof createTeamChanges>;
