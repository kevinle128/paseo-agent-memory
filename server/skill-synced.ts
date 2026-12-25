/**
 * What the screens of the used-skill sync ask for: whose skills the person may read, the synced copies of one person,
 * and the admin actions on a copy. Core enforces the rights; a team where the person is not admin is not even asked.
 */
import { canonicalOrigin } from "../shared/base-url";
import type { LocalMark, SyncedAction, SyncedItem, SyncedList, SyncedPeople } from "../shared/skill-synced";
import { credentialMatchesOrigin } from "../shared/view";
import type { InventoryApi } from "./inventory-api";
import type { MachineSettings } from "./login-machine";
import { hasSecret, publicText } from "./skill-hub";
import { CLAUDE_PLUGIN_ROOT_KIND } from "./skill-scanner";
import type { Store } from "./store";

export interface SkillSyncedDeps {
  store: Pick<Store, "readCredential" | "loadOrCreateInstallId" | "readSkillSync">;
  readSettings(): Promise<MachineSettings>;
  api: Pick<InventoryApi, "listTeams" | "listTeamMembers" | "listSyncedSkills" | "stopSkillSync" | "allowSkillSync">;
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
    return { state: "connected", machineId, teams: sections, ...local };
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
    stop: (input: { teamId: string; skillId: string }) => act("stopSkillSync", input),
    allow: (input: { teamId: string; skillId: string }) => act("allowSkillSync", input),
  };
}
