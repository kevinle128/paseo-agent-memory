/**
 * The manual merge of two lines of one synced copy: what it would take and ask, its result, and the push of one new
 * version. The prepare and the preview write and send nothing; the push writes nothing on this machine.
 */
import { mkdir } from "node:fs/promises";
import { relativeSkillPathError } from "../shared/inventory";
import { SYNC_MAX_FILE_BYTES, SYNC_MAX_FILES, SYNC_MAX_TOTAL_BYTES } from "../shared/skill-sync";
import {
  divergedFrom,
  mergedInto,
  type SyncedFolder,
  type SyncedItem,
  type SyncedMergeAccept,
  type SyncedMergeAnswers,
  type SyncedMergeInput,
  type SyncedMergePrepare,
  type SyncedMergePreview,
  type SyncedMergeRecord,
  type SyncedMergeRefusal,
} from "../shared/skill-synced";
import { summarizeChanges, takeBoth, type ChangeSet } from "../shared/team-changes";
import type { SyncedVersionRow } from "./inventory-api";
import { checkSendableTree, isSecretFileName } from "./publish-local";
import { hasSecret } from "./skill-hub";
import { bytesHoldSecret } from "./skill-secrets";
import type { OwnCopy, SyncedContext } from "./skill-synced";
import { hashTeamCatalogFiles, type PreparedCatalogFile } from "./team-catalog";
import { applyMerge, MergeFailedError, MergeUnresolvedError, planMerge, summarizePlan } from "./team-merge";
import { DiffFailedError, diffTrees, GitMissingError, type TreeMap } from "./tree-diff";

const LIMITS = { maxFileBytes: SYNC_MAX_FILE_BYTES, maxTotalBytes: SYNC_MAX_TOTAL_BYTES, maxFiles: SYNC_MAX_FILES };

interface Lines {
  mine: SyncedFolder;
  other: SyncedFolder;
}

/** The two forms of the summary that Core writes for a merged version. */
const MERGE_SUMMARY = /^Merged v([1-9]\d*) and v([1-9]\d*)(?: \(base v[1-9]\d*\))?$/;

/**
 * The merges that the head of a copy holds: the head when it is a merge, and each merge that it reaches through the
 * merged versions of merges only. A sync on top of a merge ends it, because no history tells on which version an edit
 * started. Only a summary of a version that a sync or a merge made is believed.
 */
export function mergesOf(versions: readonly SyncedVersionRow[]): SyncedMergeRecord[] {
  const merges = new Map<number, [number, number]>();
  for (const { version, change_source, change_summary } of versions) {
    const match = change_source === "machine_sync" && change_summary?.length === 1 ? MERGE_SUMMARY.exec(change_summary[0]!) : null;
    if (match) merges.set(version, [Number(match[1]), Number(match[2])]);
  }
  const held: SyncedMergeRecord[] = [];
  const reached = [Math.max(...versions.map((row) => row.version))];
  for (let version = reached.pop(); version !== undefined; version = reached.pop()) {
    const from = merges.get(version);
    if (!from) continue;
    // The numbers are recorded as sent, so each merge is taken once.
    merges.delete(version);
    held.push({ version, from });
    reached.push(...from);
  }
  return held.sort((left, right) => left.version - right.version);
}

/** The folders of the two versions, when they went on from one content in different ways; null when they are not so. */
export function linesOf(item: SyncedItem, mineVersion: number, otherVersion: number, isMine: (folder: SyncedFolder) => boolean = () => true): Lines | null {
  for (const mine of item.folders.filter((folder) => folder.synced_version === mineVersion && isMine(folder))) {
    const other = item.folders.find((folder) => folder !== mine && folder.synced_version === otherVersion && divergedFrom(mine, folder));
    if (other) return { mine, other };
  }
  return null;
}

/** The version that holds the last folder hash that both lines share, or null when no version holds it. */
export function baseVersionOf({ mine, other }: Lines, versions: readonly SyncedVersionRow[]): number | null {
  const shared = mine.folder_hashes.findLast((hash) => other.folder_hashes.includes(hash));
  const holders = versions.filter((row) => row.folder_hash === shared).map((row) => row.version);
  // A later version can hold the same content again; the shared one came before both lines.
  const before = holders.filter((version) => version < Math.min(mine.synced_version!, other.synced_version!));
  const found = before.length > 0 ? before : holders;
  return found.length > 0 ? Math.max(...found) : null;
}

class Refused extends Error {
  constructor(
    readonly code: SyncedMergeRefusal["code"],
    readonly paths?: string[],
  ) {
    super(`synced merge refused ${code}`);
  }
}

function refusalOf(error: unknown): SyncedMergeRefusal {
  if (error instanceof Refused) return { state: "error", code: error.code, ...(error.paths ? { paths: error.paths } : {}) };
  if (error instanceof GitMissingError) return { state: "error", code: "git_missing" };
  if (error instanceof MergeUnresolvedError) return { state: "error", code: "unresolved" };
  if (error instanceof MergeFailedError || error instanceof DiffFailedError) return { state: "error", code: "merge_failed" };
  console.error(`skill merge failed (${error instanceof Error ? error.name : "unknown"})`);
  return { state: "error", code: "read_failed" };
}

export function createSyncedMerge(context: SyncedContext) {
  const { deps } = context;

  async function owned(teamId: string, skillId: string): Promise<OwnCopy> {
    const copy = await context.owned(teamId, skillId);
    if ("code" in copy) throw new Refused(copy.code);
    return copy;
  }

  async function tree({ account }: OwnCopy, teamId: string, skillId: string, version: number): Promise<TreeMap> {
    const files = await deps.api.readSyncedFiles(account.origin, account.instanceId, account.key, teamId, skillId, version);
    if (!files) throw new Refused("read_failed");
    return new Map(files.map((file) => [file.path, file]));
  }

  async function versionsOf({ account }: OwnCopy, teamId: string, skillId: string) {
    const versions = await deps.api.readSyncedVersions(account.origin, account.instanceId, account.key, teamId, skillId);
    if (!versions) throw new Refused("read_failed");
    return versions;
  }

  const treeHash = (files: TreeMap) => hashTeamCatalogFiles([...files].map(([path, file]) => ({ ...file, path })));
  const asTree = (files: readonly PreparedCatalogFile[]): TreeMap => new Map(files.map((file) => [file.path, file]));

  async function git() {
    await mkdir(deps.dataDir, { recursive: true });
    return { git: await deps.findGit(), workDir: deps.dataDir };
  }

  /** These are the files of a copy, not of a plugin, so none belongs to a skill folder. */
  async function changesFrom(before: TreeMap, after: TreeMap): Promise<ChangeSet> {
    const files = await diffTrees(before, after, await git());
    return summarizeChanges(files.map((file) => ({ ...file, skill: null })), null);
  }

  /** Server text goes to the screen only when it does not hold the login key. */
  function guarded<T>(copy: OwnCopy, result: T): T {
    if (hasSecret(JSON.stringify(result), copy.account.key)) throw new Refused("read_failed");
    return result;
  }

  /** True when a folder of a line on this machine holds, or may hold, a change that the server does not have. */
  async function unsynced({ account, machineId }: OwnCopy, { mine, other }: Lines, teamId: string, workspaces: readonly string[]): Promise<boolean> {
    const waiting = (await context.marks(account, machineId)).toSync.filter((mark) => mark.teamId === teamId);
    for (const folder of [mine, other].filter((row) => row.machine_id === machineId)) {
      if (waiting.some((mark) => mark.harness === folder.harness && mark.rootKind === folder.root_kind && mark.relativePath === folder.relative_path)) return true;
      const place = await context.locate({ harness: folder.harness, rootKind: folder.root_kind, relativePath: folder.relative_path }, workspaces);
      if (!place || (await place.hash()) !== folder.folder_hashes.at(-1)) return true;
    }
    return false;
  }

  async function prepare(input: SyncedMergeInput, workspaces: readonly string[]): Promise<SyncedMergePrepare> {
    const { teamId, skillId, mineVersion, otherVersion } = input;
    try {
      const copy = await owned(teamId, skillId);
      const lines = linesOf(copy.item, mineVersion, otherVersion, (folder) => folder.machine_id === copy.machineId);
      if (!lines) throw new Refused("head_moved");
      if (await unsynced(copy, lines, teamId, workspaces)) throw new Refused("unsynced");
      const versions = await versionsOf(copy, teamId, skillId);
      // A line that the head already holds through a merge is not merged again: the copy moved past it.
      const merges = mergesOf(versions);
      if (mergedInto(merges, mineVersion) || mergedInto(merges, otherVersion)) throw new Refused("head_moved");
      const baseVersion = baseVersionOf(lines, versions);
      if (baseVersion === null) throw new Refused("read_failed");
      const [base, mine, other] = await Promise.all([baseVersion, mineVersion, otherVersion].map((version) => tree(copy, teamId, skillId, version))) as [TreeMap, TreeMap, TreeMap];
      const plan = await planMerge(base, mine, other, await git());
      const files = summarizePlan(plan).map((file) => ({ ...file, skill: null }));
      // The rows of the start texts. A whole file has no start side, so it is left as my tree has it.
      const results = files.flatMap((file) => file.conflicts.map((conflict) => ({ path: file.path, index: conflict.index, text: takeBoth(conflict.mine, conflict.server) })));
      const start = applyMerge(plan.filter((row) => row.kind !== "whole"), mine, results, []);
      return guarded(copy, {
        state: "ok",
        baseVersion,
        expectedHeadVersion: copy.item.version,
        treeHashes: { base: treeHash(base), mine: treeHash(mine), other: treeHash(other) },
        files,
        changes: await changesFrom(mine, asTree(start)),
      });
    } catch (error) {
      return refusalOf(error);
    }
  }

  /** The merged files of the person's answers, with every check that comes before a push. */
  async function settled(input: SyncedMergeAnswers) {
    const { teamId, skillId, baseVersion, mineVersion, otherVersion, treeHashes, results, takes } = input;
    const copy = await owned(teamId, skillId);
    const [base, mine, other] = await Promise.all([baseVersion, mineVersion, otherVersion].map((version) => tree(copy, teamId, skillId, version))) as [TreeMap, TreeMap, TreeMap];
    if (treeHash(base) !== treeHashes.base || treeHash(mine) !== treeHashes.mine || treeHash(other) !== treeHashes.other) throw new Refused("read_failed");
    const merged = applyMerge(await planMerge(base, mine, other, await git()), mine, results, takes);
    const secrets = merged.filter((file) => isSecretFileName(file.path) || bytesHoldSecret(file.bytes)).map((file) => file.path);
    // A path that could not be a path of a skill is not repeated.
    if (secrets.length > 0) throw new Refused("secret", secrets.filter((path) => !relativeSkillPathError(path)));
    const sendable = checkSendableTree(merged, LIMITS);
    const hasSkill = merged.some((file) => file.path === "SKILL.md" && file.bytes.length > 0);
    if (!hasSkill || sendable.unsendable.length > 0 || sendable.tooLarge) throw new Refused("merge_failed");
    return { copy, mine, other, merged, hash: hashTeamCatalogFiles(merged) };
  }

  async function preview(input: SyncedMergeAnswers): Promise<SyncedMergePreview> {
    try {
      const { copy, mine, other, merged, hash } = await settled(input);
      const head = (await versionsOf(copy, input.teamId, input.skillId)).find((row) => row.version === input.expectedHeadVersion);
      const tree = asTree(merged);
      return guarded(copy, {
        state: "ok",
        changes: { mine: await changesFrom(mine, tree), other: await changesFrom(other, tree) },
        resultVersion: head?.folder_hash === hash ? input.expectedHeadVersion : input.expectedHeadVersion + 1,
        files: merged.length,
        bytes: merged.reduce((sum, file) => sum + file.bytes.length, 0),
      });
    } catch (error) {
      return refusalOf(error);
    }
  }

  async function accept(input: SyncedMergeAnswers): Promise<SyncedMergeAccept> {
    const { teamId, skillId, expectedHeadVersion, mineVersion, otherVersion, baseVersion } = input;
    try {
      const { copy, merged, hash } = await settled(input);
      const { account } = copy;
      const answer = await deps.api.mergeSyncedSkill(account.origin, account.instanceId, account.key, {
        team_id: teamId,
        skill_id: skillId,
        expected_head_version: expectedHeadVersion,
        merged_from: [mineVersion, otherVersion],
        base_version: baseVersion,
        folder_hash: hash,
        files: merged.map((file) => ({ path: file.path, content: file.bytes.toString("base64"), encoding: "base64" as const, is_executable: file.executable })),
      });
      if ("version" in answer) return { state: "ok", version: answer.version };
      if (answer.failed === "refused") throw new Refused("read_failed");
      // This push, or an earlier one whose answer was lost, arrived when a newer version holds what was pushed.
      const versions = await deps.api.readSyncedVersions(account.origin, account.instanceId, account.key, teamId, skillId, expectedHeadVersion);
      const arrived = (versions ?? []).filter((row) => row.version > expectedHeadVersion && row.folder_hash === hash);
      if (arrived.length > 0) return { state: "ok", version: Math.min(...arrived.map((row) => row.version)) };
      // With no answer the push can still arrive after this read, so nothing is said about it.
      if (answer.failed === "unanswered") throw new Refused("unknown");
      throw new Refused(versions ? "head_moved" : "read_failed");
    } catch (error) {
      return refusalOf(error);
    }
  }

  return { mergePrepare: prepare, mergePreview: preview, mergeAccept: accept };
}
