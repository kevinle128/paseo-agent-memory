/**
 * What the screens of the used-skill sync ask for: whose skills the person may read, the synced copies of one person,
 * the compare of two versions of the person's own copies, and the admin actions on a copy. Core enforces the rights; a
 * team where the person is not admin is not even asked. Core lets an admin read a copy, so the compare checks the owner.
 */
import { mkdir } from "node:fs/promises";
import { join, posix } from "node:path";
import { canonicalOrigin } from "../shared/base-url";
import { namesakes, type LocalMark, type SyncedAction, type SyncedCompare, type SyncedCompareInput, type SyncedItem, type SyncedList, type SyncedPeople } from "../shared/skill-synced";
import { summarizeChanges } from "../shared/team-changes";
import { credentialMatchesOrigin } from "../shared/view";
import type { Paths } from "./harness-paths";
import type { InventoryApi } from "./inventory-api";
import type { MachineSettings } from "./login-machine";
import { hasSecret, publicText } from "./skill-hub";
import { CLAUDE_PLUGIN_ROOT_KIND, userSkillDirs } from "./skill-scanner";
import type { Store } from "./store";
import { DiffFailedError, diffTrees, GitMissingError, type TreeMap } from "./tree-diff";

export interface SkillSyncedDeps {
  store: Pick<Store, "readCredential" | "loadOrCreateInstallId" | "readSkillSync">;
  readSettings(): Promise<MachineSettings>;
  api: Pick<InventoryApi, "listTeams" | "listTeamMembers" | "listSyncedSkills" | "stopSkillSync" | "allowSkillSync" | "readSyncedFiles" | "readSyncedFirstAt">;
  findGit(): Promise<string | null>;
  /** Where the diff may keep its temporary folder. */
  dataDir: string;
  paths: Paths;
  now?: () => number;
}

interface Session {
  origin: string;
  instanceId: string;
  key: string;
  userId: string;
  username: string;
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

  async function people(): Promise<SyncedPeople> {
    const account = await session();
    if (!account) return { state: "signed_out" };
    const all = await teams(account);
    const self = { userId: account.userId, username: publicText(account.username, account.key, 128) };
    if (!all) return { state: "failed", self };
    return { state: "connected", self, teams: all };
  }

  async function list({ ownerUserId }: { ownerUserId: string }): Promise<SyncedList> {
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
      readable.map(async ({ teamId, name, isAdmin }) => ({ teamId, name, isAdmin, ...(await read(account, teamId, ownerUserId)) })),
    );
    if (!own) return { state: "connected", machineId, teams: sections, ...local };
    const teamsWithFolders = await Promise.all(
      sections.map(async (section) => ("items" in section ? { ...section, items: await ownItems(account, section.teamId, section.items, machineId) } : section)),
    );
    return { state: "connected", machineId, teams: teamsWithFolders, ...local };
  }

  /** For two copies of one name, the own list also says where their user folders are and when each was first sent. */
  async function ownItems(account: Session, teamId: string, items: readonly SyncedItem[], machineId: string): Promise<SyncedItem[]> {
    let dirOf: ReturnType<typeof skillDirs> | undefined;
    return Promise.all(
      items.map(async (item) => {
        // A pair is two copies that are each on a machine; a copy that is on none gets no card.
        if (!item.folders.some((folder) => folder.present) || namesakes(item, items).length === 0) return item;
        dirOf ??= skillDirs(deps.paths);
        const folders = item.folders.map((folder) => {
          const dir = dirOf!(folder.root_kind, folder.relative_path, folder.machine_id === machineId);
          return dir === undefined ? folder : { ...folder, skill_dir: dir };
        });
        const firstAt = await deps.api.readSyncedFirstAt(account.origin, account.instanceId, account.key, teamId, item.skill_id!);
        return { ...item, folders, ...(firstAt === null ? {} : { first_at_ms: firstAt }) };
      }),
    );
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
      return hasSecret(JSON.stringify(changes), account.key) ? failed("read_failed") : { state: "ok", changes };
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

  return {
    people,
    list,
    compare,
    stop: (input: { teamId: string; skillId: string }) => act("stopSkillSync", input),
    allow: (input: { teamId: string; skillId: string }) => act("allowSkillSync", input),
  };
}
