/**
 * What the screens of the used-skill sync ask for: whose skills the person may read, the synced copies of one person,
 * the compare, the merge, the pull and the way back of the person's own copies, and the admin actions on a copy. Core
 * enforces the rights; a team where the person is not admin is not even asked. Core lets an admin read a copy, so
 * every call on the person's own copies first checks that the copy is on the caller's own list.
 */
import { lstat, mkdir, realpath } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { canonicalOrigin } from "../shared/base-url";
import { namesakes, type Improvement, type ImprovementRejectInput, type ImprovementRow, type LocalMark, type SyncedAction, type SyncedCompare, type SyncedCompareInput, type SyncedFolder, type SyncedFolderKey, type SyncedItem, type SyncedList, type SyncedPeople } from "../shared/skill-synced";
import { summarizeChanges } from "../shared/team-changes";
import { credentialMatchesOrigin } from "../shared/view";
import type { Paths } from "./harness-paths";
import type { InventoryApi } from "./inventory-api";
import type { MachineSettings } from "./login-machine";
import { ownParentInside } from "./own-parent";
import { hasSecret, publicText } from "./skill-hub";
import { CLAUDE_PLUGIN_ROOT_KIND, scanLocatedSkills, skillEntryPaths, userSkillDirs, type LocatedSkill, type ScanArgs } from "./skill-scanner";
import { baseVersionOf, createSyncedMerge, linesOf, mergesOf } from "./skill-synced-merge";
import { createSyncedPull } from "./skill-synced-pull";
import type { SkillSync } from "./skill-sync";
import { readSyncFolder } from "./skill-sync-read";
import type { Store } from "./store";
import { DiffFailedError, diffTrees, GitMissingError, type TreeMap } from "./tree-diff";
import { createWorkQueue, type WorkQueue } from "./work-queue";

export interface SkillSyncedDeps {
  store: Pick<Store, "readCredential" | "loadOrCreateInstallId" | "readSkillSync">;
  readSettings(): Promise<MachineSettings>;
  api: Pick<
    InventoryApi,
    "listTeams" | "listTeamMembers" | "listSyncedSkills" | "stopSkillSync" | "allowSkillSync" | "readSyncedFiles" | "readSyncedFirstAt" | "readSyncedVersions" | "mergeSyncedSkill" | "listSkillImprovements" | "rejectSkillImprovement"
  >;
  findGit(): Promise<string | null>;
  /** Where the diff may keep its temporary folder. */
  dataDir: string;
  paths: Paths;
  /** The sync of used skills, with all the checks of a send. */
  sync: Pick<SkillSync, "afterUse" | "idle">;
  /** Tests shorten the wait for a report. */
  reportWaitMs?: number;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  systemDirs?: readonly string[];
  scan?: (args: ScanArgs) => Promise<LocatedSkill[]>;
  /** Shared with the other writers of skill folders. */
  enqueue?: WorkQueue;
}

export interface Session {
  origin: string;
  instanceId: string;
  key: string;
  userId: string;
  username: string;
}

/** A copy that the person who is signed in owns, as their own list gives it. */
export interface OwnCopy {
  account: Session;
  item: SyncedItem & { version: number };
  machineId: string;
}

/** A skill folder of this machine: its real place, and the hash that a sync would send now; null when it cannot. */
export interface LocalFolder {
  /** The folder as the tool reads it; `dir` is where that leads. */
  entry: string;
  dir: string;
  hash(): Promise<string | null>;
}

/** What the merge and the pull of the own copies use. */
export interface SyncedContext {
  deps: SkillSyncedDeps;
  enqueue: WorkQueue;
  /** The copy, only when it is on the caller's own list; no other read of it comes before. */
  owned(teamId: string, skillId: string): Promise<OwnCopy | { code: "not_owner" | "read_failed" }>;
  marks(account: Session, machineId: string): Promise<{ toSync: LocalMark[] }>;
  /** The waiting suggestions for the copies of one person in one team, or null when they cannot be read. */
  improvements(account: Session, teamId: string, ownerUserId: string): Promise<ImprovementRow[] | null>;
  locate(folder: SyncedFolderKey, workspaces: readonly string[]): Promise<LocalFolder | null>;
  /**
   * True when the folder is a link or is reached through one. A write there would change another folder, which can
   * hold someone else's data.
   */
  linked(folder: SyncedFolderKey, workspaces: readonly string[], place: LocalFolder | null): Promise<boolean>;
  /** Sends a folder that a pull or a way back left, through the sync of used skills. It never throws. */
  report(copy: OwnCopy, teamId: string, folder: SyncedFolderKey, workspaces: readonly string[]): Promise<void>;
}

interface Team {
  teamId: string;
  name: string;
  isAdmin: boolean;
  /** Filled only where the caller is admin. */
  members: { userId: string; username: string }[];
  /** Set when the member list could not be read, so the admin right is not known. */
  failed?: true;
}

/** The screen gives up on a call after a minute, so an answer does not wait longer than this for a report. */
const REPORT_WAIT_MS = 20_000;

/**
 * The shared copy of a marketplace plugin skill is not a private skill of the person. Only a folder of a Claude Code
 * plugin is sent with a marketplace, so only that makes a copy shared. A copy with no folder stays.
 */
const sharedOnly = (item: SyncedItem) => item.folders.length > 0 && item.folders.every((folder) => folder.root_kind === CLAUDE_PLUGIN_ROOT_KIND);

/** A path under the home folder with the home written as `~`. */
const homeShown = (path: string, home: string) => (path.startsWith(`${home}/`) || path.startsWith(`${home}\\`) ? `~${path.slice(home.length)}` : path);

/** The folder of a skill of a user root; undefined for a project or plugin root, which has no folder that can be named. */
function skillDirs(paths: Paths) {
  const real = userSkillDirs(paths);
  // The same table with no folder override: what a tool uses on a machine whose settings are not known.
  const standard = userSkillDirs({ home: "~", shell: "" });
  return (rootKind: string, relativePath: string, own: boolean): string | undefined => {
    const root = (own ? real : standard).find((row) => row.rootKind === rootKind);
    if (!root) return undefined;
    const folder = posix.dirname(relativePath);
    return own ? homeShown(join(root.dir, folder), paths.home) : posix.join(root.dir.replaceAll("\\", "/"), folder);
  };
}

export function createSkillSynced(deps: SkillSyncedDeps) {
  const now = deps.now ?? Date.now;

  async function session(): Promise<Session | null> {
    const [credential, settings] = await Promise.all([deps.store.readCredential(), deps.readSettings()]);
    if (!credential || !settings.origin || !credentialMatchesOrigin(settings.origin, credential.origin)) return null;
    if (!(Date.parse(credential.expiresAt) > now())) return null;
    const { userId, username } = credential.account;
    return { origin: settings.origin, instanceId: settings.instanceId, key: credential.key, userId, username };
  }

  /** The person's role in one team, and its members when that role is admin. */
  async function team(account: Session, { teamId, name }: { teamId: string; name: string }): Promise<Team> {
    const members = await deps.api.listTeamMembers(account.origin, account.instanceId, account.key, teamId);
    const isAdmin = members?.some((member) => member.userId === account.userId && member.role === "admin") === true;
    return {
      teamId,
      name: publicText(name, account.key, 128),
      isAdmin,
      members: isAdmin ? members!.map((member) => ({ userId: member.userId, username: publicText(member.username, account.key, 128) })) : [],
      ...(members === null ? { failed: true as const } : {}),
    };
  }

  /** The active teams of the person, or null when they cannot be read. */
  async function teams(account: Session): Promise<Team[] | null> {
    try {
      const active = await deps.api.listTeams(account.origin, account.instanceId, account.key, account.userId);
      return await Promise.all(active.map((row) => team(account, row)));
    } catch {
      return null;
    }
  }

  async function linked(folder: SyncedFolderKey, workspaces: readonly string[], place: LocalFolder | null): Promise<boolean> {
    // The path by the names, and the one that the scan found, which can be another for a plugin folder.
    const entries = [...(await skillEntryPaths(deps.paths, workspaces, folder)), ...(place ? [place.entry] : [])];
    const found = await Promise.all(
      entries.map(async (entry) => (await lstat(entry).catch(() => null))?.isSymbolicLink() === true || !(await ownParentInside(entry, undefined, true, deps.paths))),
    );
    return found.includes(true);
  }

  async function report({ account, machineId }: OwnCopy, teamId: string, { harness, rootKind, relativePath }: SyncedFolderKey, workspaces: readonly string[]): Promise<void> {
    const scope = { origin: canonicalOrigin(account.origin), userId: account.userId };
    try {
      await deps.sync.afterUse({ send: [{ scope, machineId, harness, rootKind, relativePath, teamId }] }, workspaces);
      // The answer waits for the send, so that the list that the screen reads next shows it. A slow send goes on.
      await Promise.race([deps.sync.idle(), delay(deps.reportWaitMs ?? REPORT_WAIT_MS, undefined, { ref: false })]);
    } catch (error) {
      console.error(`skill report failed (${error instanceof Error ? error.name : "unknown"})`);
    }
  }

  async function marks(account: Session, machineId: string): Promise<{ toSync: LocalMark[]; stopped: LocalMark[] }> {
    const scope = { origin: canonicalOrigin(account.origin), userId: account.userId };
    const folders = ((await deps.store.readSkillSync())?.folders ?? []).filter(
      (folder) => folder.scope.origin === scope.origin && folder.scope.userId === scope.userId && folder.machineId === machineId,
    );
    const pick = (rows: typeof folders) => rows.map(({ teamId, harness, rootKind, relativePath }) => ({ teamId, harness, rootKind, relativePath }));
    return { toSync: pick(folders.filter((folder) => folder.toSync)), stopped: pick(folders.filter((folder) => folder.stopped)) };
  }

  async function read(account: Session, teamId: string, ownerUserId: string): Promise<{ items: SyncedItem[] } | { error: "refused" | "unavailable" }> {
    const result = await deps.api.listSyncedSkills(account.origin, account.instanceId, account.key, teamId, ownerUserId);
    if (!("items" in result)) return result;
    // Server text goes to the screen only when it does not hold the login key.
    return { items: result.items.filter((item) => !sharedOnly(item) && !hasSecret(JSON.stringify(item), account.key)) };
  }

  async function improvements(account: Session, teamId: string, ownerUserId: string): Promise<ImprovementRow[] | null> {
    const rows = await deps.api.listSkillImprovements(account.origin, account.instanceId, account.key, teamId, ownerUserId);
    // Server text goes to the screen only when it does not hold the login key.
    return rows?.filter((row) => !hasSecret(JSON.stringify(row), account.key)) ?? null;
  }

  /** A suggestion as the screens get it, with its change as a diff. */
  async function drawn({ old_content, new_content, ...row }: ImprovementRow): Promise<Improvement> {
    const side = (text: string): TreeMap => new Map([["SKILL.md", { bytes: Buffer.from(text, "utf8"), executable: false }]]);
    try {
      await mkdir(deps.dataDir, { recursive: true });
      const files = await diffTrees(side(old_content), side(new_content), { git: await deps.findGit(), workDir: deps.dataDir });
      return { ...row, changes: summarizeChanges(files.map((file) => ({ ...file, skill: null })), row.base_version) };
    } catch (error) {
      return { ...row, diff_error: error instanceof GitMissingError ? "git_missing" : "diff_failed" };
    }
  }

  /** The suggestions for the copies of one team; a list that cannot be read shows none. */
  async function improvementsOf(account: Session, teamId: string, ownerUserId: string, items: readonly SyncedItem[]): Promise<{ improvements?: Improvement[] }> {
    const ids = new Set(items.flatMap((item) => item.skill_id ?? []));
    if (ids.size === 0) return {};
    // The list of the skills never fails because of their suggestions.
    const rows = (await improvements(account, teamId, ownerUserId).catch(() => null)) ?? [];
    const found = await Promise.all(rows.filter((row) => ids.has(row.skill_id)).map(drawn));
    return found.length > 0 ? { improvements: found } : {};
  }

  async function rejectImprovement({ teamId, skillId, proposalId, reason }: ImprovementRejectInput): Promise<{ ok: boolean }> {
    const copy = await owned(teamId, skillId);
    if ("code" in copy) return { ok: false };
    const { origin, instanceId, key, userId } = copy.account;
    return { ok: await deps.api.rejectSkillImprovement(origin, instanceId, key, { team_id: teamId, proposal_id: proposalId, user_id: userId, reason }) };
  }

  async function owned(teamId: string, skillId: string): Promise<OwnCopy | { code: "not_owner" | "read_failed" }> {
    const account = await session();
    if (!account) return { code: "read_failed" };
    const own = await read(account, teamId, account.userId);
    if ("error" in own) return { code: own.error === "refused" ? "not_owner" : "read_failed" };
    const item = own.items.find((row) => row.skill_id === skillId);
    if (!item) return { code: "not_owner" };
    // A removed copy has no version and nothing to read.
    if (item.stopped || item.version === null) return { code: "read_failed" };
    return { account, item: { ...item, version: item.version }, machineId: await deps.store.loadOrCreateInstallId() };
  }

  function scanSkills(workspaces: readonly string[]): Promise<LocatedSkill[]> {
    const { scan = scanLocatedSkills, paths, env, systemDirs } = deps;
    return scan({ paths, workspaces, ...(env ? { env } : {}), ...(systemDirs ? { systemDirs } : {}) });
  }

  const locate = async (folder: SyncedFolderKey, workspaces: readonly string[]) => placeOf(folder, await scanSkills(workspaces));

  async function placeOf(folder: SyncedFolderKey, located: readonly LocatedSkill[]): Promise<LocalFolder | null> {
    const found = located.find(({ skill }) => skill.harness === folder.harness && skill.root_kind === folder.rootKind && skill.relative_path === folder.relativePath);
    if (!found) return null;
    const dir = await realpath(dirname(found.openedFile)).catch(() => null);
    if (dir === null) return null;
    return {
      entry: dirname(found.openedFile),
      dir,
      hash: async () => {
        const now = await readSyncFolder(found);
        return "hash" in now ? now.hash : null;
      },
    };
  }

  async function people(): Promise<SyncedPeople> {
    const account = await session();
    if (!account) return { state: "signed_out" };
    const all = await teams(account);
    const self = { userId: account.userId, username: publicText(account.username, account.key, 128) };
    if (!all) return { state: "failed", self };
    return { state: "connected", self, teams: all };
  }

  async function list({ ownerUserId }: { ownerUserId: string }, workspaces: readonly string[]): Promise<SyncedList> {
    const account = await session();
    if (!account) return { state: "signed_out" };
    const own = ownerUserId === account.userId;
    const machineId = await deps.store.loadOrCreateInstallId();
    const local = own ? await marks(account, machineId) : { toSync: [], stopped: [] };
    const all = await teams(account);
    if (!all) return { state: "connected", machineId, failed: true, teams: [], ...local };
    // Another person is read only where the caller is admin and that person is a member.
    const readable = own ? all : all.filter((row) => row.members.some((member) => member.userId === ownerUserId));
    if (!own && readable.length === 0) return { state: "refused" };
    const sections = await Promise.all(
      readable.map(async ({ teamId, name, isAdmin }) => {
        const got = await read(account, teamId, ownerUserId);
        return { teamId, name, isAdmin, ...got, ...("items" in got ? await improvementsOf(account, teamId, ownerUserId, got.items) : {}) };
      }),
    );
    if (!own) return { state: "connected", machineId, teams: sections, ...local };
    const teamsWithFolders = await Promise.all(
      sections.map(async (section) => {
        if (!("items" in section)) return section;
        const items = await Promise.all(section.items.map((item) => withHead(account, section.teamId, item)));
        return { ...section, items: await ownItems(account, section.teamId, await withLinks(items, machineId, workspaces), machineId) };
      }),
    );
    return { state: "connected", machineId, teams: teamsWithFolders, ...local };
  }

  /**
   * For a copy with a folder behind its head: when the head was made, for the row of that folder, and the merges that
   * the head holds, so that the folder is known to be old.
   */
  async function withHead(account: Session, teamId: string, item: SyncedItem): Promise<SyncedItem> {
    const behind = item.folders.flatMap((folder) => (folder.synced_version !== null && item.version !== null && folder.synced_version < item.version ? [folder.synced_version] : []));
    if (item.stopped || item.skill_id === null || behind.length === 0) return item;
    const versions = await deps.api.readSyncedVersions(account.origin, account.instanceId, account.key, teamId, item.skill_id, Math.min(...behind));
    if (!versions) return item;
    const made = versions.find((row) => row.version === item.version)?.created_at_ms;
    const merges = mergesOf(versions);
    return { ...item, ...(made === undefined ? {} : { head_at_ms: made }), ...(merges.length > 0 ? { merges } : {}) };
  }

  /**
   * Marks the folders of this machine that are behind their copy and that a pull refuses as a link, so that the screen
   * offers no pull for them. It is the check of the pull itself.
   */
  async function withLinks(items: readonly SyncedItem[], machineId: string, workspaces: readonly string[]): Promise<SyncedItem[]> {
    let located: Promise<LocatedSkill[]> | undefined;
    const marked = async (item: SyncedItem, folder: SyncedFolder): Promise<SyncedFolder> => {
      if (folder.machine_id !== machineId || item.version === null || folder.synced_version === null || folder.synced_version >= item.version) return folder;
      const key = { harness: folder.harness, rootKind: folder.root_kind, relativePath: folder.relative_path };
      located ??= scanSkills(workspaces);
      return (await linked(key, workspaces, await placeOf(key, await located))) ? { ...folder, linked: true } : folder;
    };
    return Promise.all(items.map(async (item) => ({ ...item, folders: await Promise.all(item.folders.map((folder) => marked(item, folder))) })));
  }

  /**
   * For two copies of one name, the own list also says where their user folders are and when each was first sent. A
   * folder of this machine that is behind its copy says where it is, for the question before a pull.
   */
  async function ownItems(account: Session, teamId: string, items: readonly SyncedItem[], machineId: string): Promise<SyncedItem[]> {
    let dirOf: ReturnType<typeof skillDirs> | undefined;
    return Promise.all(
      items.map(async (item) => {
        // A pair is two copies that are each on a machine; a copy that is on none gets no card.
        const paired = item.folders.some((folder) => folder.present) && namesakes(item, items).length > 0;
        const behind = (folder: SyncedFolder) => folder.machine_id === machineId && item.version !== null && folder.synced_version !== null && folder.synced_version < item.version;
        if (!paired && !item.folders.some(behind)) return item;
        dirOf ??= skillDirs(deps.paths);
        const folders = item.folders.map((folder) => {
          if (!paired && !behind(folder)) return folder;
          const dir = dirOf!(folder.root_kind, folder.relative_path, folder.machine_id === machineId);
          return dir === undefined ? folder : { ...folder, skill_dir: dir };
        });
        if (!paired) return { ...item, folders };
        const firstAt = await deps.api.readSyncedFirstAt(account.origin, account.instanceId, account.key, teamId, item.skill_id!);
        return { ...item, folders, ...(firstAt === null ? {} : { first_at_ms: firstAt }) };
      }),
    );
  }

  /** The last version that both lines of one copy had; null for two copies, or when no version tells. */
  async function sharedVersion(account: Session, teamId: string, items: readonly SyncedItem[], left: SyncedCompareInput["left"], right: SyncedCompareInput["right"]): Promise<number | null> {
    const item = left.skillId === right.skillId ? items.find((row) => row.skill_id === left.skillId) : undefined;
    const lines = item && linesOf(item, left.version, right.version);
    if (!lines) return null;
    const versions = await deps.api.readSyncedVersions(account.origin, account.instanceId, account.key, teamId, left.skillId);
    return versions ? baseVersionOf(lines, versions) : null;
  }

  async function compare({ teamId, left, right }: SyncedCompareInput): Promise<SyncedCompare> {
    const failed = (code: Extract<SyncedCompare, { state: "error" }>["code"]): SyncedCompare => ({ state: "error", code });
    const account = await session();
    if (!account) return failed("read_failed");
    // The owner check: both copies must be on the caller's own list of the team, before any read of a copy.
    const own = await read(account, teamId, account.userId);
    if ("error" in own) return failed(own.error === "refused" ? "not_owner" : "read_failed");
    const owned = new Set(own.items.map((item) => item.skill_id));
    if (!owned.has(left.skillId) || !owned.has(right.skillId)) return failed("not_owner");
    const tree = async ({ skillId, version }: typeof left): Promise<TreeMap | null> => {
      const files = await deps.api.readSyncedFiles(account.origin, account.instanceId, account.key, teamId, skillId, version);
      return files && new Map(files.map((file) => [file.path, file]));
    };
    try {
      const [before, after] = await Promise.all([tree(left), tree(right)]);
      if (!before || !after) return failed("read_failed");
      await mkdir(deps.dataDir, { recursive: true });
      const files = await diffTrees(before, after, { git: await deps.findGit(), workDir: deps.dataDir });
      // These are the files of a copy, not of a plugin, so none belongs to a skill folder.
      const changes = summarizeChanges(files.map((file) => ({ ...file, skill: null })), null);
      // Server text goes to the screen only when it does not hold the login key.
      if (hasSecret(JSON.stringify(changes), account.key)) return failed("read_failed");
      const base = await sharedVersion(account, teamId, own.items, left, right);
      return { state: "ok", changes, ...(base === null ? {} : { base }) };
    } catch (error) {
      if (error instanceof GitMissingError) return failed("git_missing");
      if (error instanceof DiffFailedError) return failed("diff_failed");
      console.error(`skill compare failed (${error instanceof Error ? error.name : "unknown"})`);
      return failed("read_failed");
    }
  }

  async function act(kind: "stopSkillSync" | "allowSkillSync", { teamId, skillId }: { teamId: string; skillId: string }): Promise<SyncedAction> {
    const account = await session();
    if (!account) return { ok: false, reason: "failed" };
    const own = await team(account, { teamId, name: "" });
    if (!own.isAdmin) return { ok: false, reason: own.failed ? "failed" : "not_admin" };
    return deps.api[kind](account.origin, account.instanceId, account.key, teamId, skillId);
  }

  const context: SyncedContext = { deps, enqueue: deps.enqueue ?? createWorkQueue(), owned, marks, improvements, locate, linked, report };

  return {
    ...createSyncedMerge(context),
    ...createSyncedPull(context),
    people,
    list,
    compare,
    rejectImprovement,
    stop: (input: { teamId: string; skillId: string }) => act("stopSkillSync", input),
    allow: (input: { teamId: string; skillId: string }) => act("allowSkillSync", input),
  };
}
