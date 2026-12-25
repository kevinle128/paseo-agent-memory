/**
 * Sends the skills that the person uses. The server says at each use what it needs; this keeps what still has to be
 * sent and sends it in the background, one folder at a time. A folder that waits goes again only at the next use of
 * that skill or at the next inventory report, so there is no timer here.
 */
import { canonicalOrigin } from "../shared/base-url";
import { credentialMatchesOrigin } from "../shared/view";
import type { InventoryApi, SyncSendResult } from "./inventory-api";
import type { MachineSettings } from "./login-machine";
import type { Paths } from "./harness-paths";
import { gitIdentity, type GitIdentity } from "./recall-source";
import { folderOrigin, readSyncFolder, type FolderRead } from "./skill-sync-read";
import { scanLocatedSkills, type LocatedSkill, type ScanArgs } from "./skill-scanner";
import type { SkillSyncFile, Store, TaskSessionRecord } from "./store";
import { createWorkQueue } from "./work-queue";

/** A first run of a machine must not upload everything that the person uses at once. */
const SENDS_PER_TURN = 3;
const SENDS_PER_HOUR = 20;
const HOUR_MS = 3_600_000;
/** Records kept in the file; the oldest go first. */
const FOLDER_LIMIT = 500;
const SESSION_LIMIT = 500;
const BINDS_PER_SESSION = 20;

/** One folder of this machine in one team, for the account that used it: the server keeps one copy for each team. */
export interface SyncFolderKey {
  scope: Scope;
  machineId: string;
  harness: string;
  rootKind: string;
  relativePath: string;
  teamId: string;
}

type FolderRecord = SkillSyncFile["folders"][number];
type Scope = TaskSessionRecord["scope"];

const sameScope = (a: Scope, b: Scope) => a.origin === b.origin && a.userId === b.userId;
const sameFolder = (a: SyncFolderKey, b: SyncFolderKey) =>
  sameScope(a.scope, b.scope) && a.machineId === b.machineId && a.harness === b.harness && a.rootKind === b.rootKind && a.relativePath === b.relativePath && a.teamId === b.teamId;
const folderId = (key: SyncFolderKey) => [key.scope.origin, key.scope.userId, key.machineId, key.harness, key.rootKind, key.relativePath, key.teamId].join("\0");

export interface SkillSyncDeps {
  store: Pick<Store, "readCredential" | "readSkillSync" | "writeSkillSync" | "readTaskSessions">;
  readSettings(): Promise<MachineSettings>;
  api: Pick<InventoryApi, "sendSyncedSkill">;
  paths: Paths;
  env?: NodeJS.ProcessEnv;
  systemDirs?: ScanArgs["systemDirs"];
  scan?: (args: ScanArgs) => Promise<LocatedSkill[]>;
  git?: (cwd: string) => Promise<GitIdentity>;
  now?: () => number;
  /** Ends with the plugin. A stopped plugin writes nothing: its replacement owns the file. */
  signal: AbortSignal;
}

export type SkillSync = ReturnType<typeof createSkillSync>;

export function createSkillSync(deps: SkillSyncDeps) {
  const now = deps.now ?? Date.now;
  const scan = deps.scan ?? scanLocatedSkills;
  const git = deps.git ?? gitIdentity;
  /** One writer of the record file at a time. */
  const records = createWorkQueue();
  /** One send at a time on this machine. */
  const sends = createWorkQueue();
  const running = new Set<Promise<void>>();
  /** When the sends of the last hour started. */
  let sentAt: number[] = [];
  /** How often each folder was asked for, so an answer to an older send does not clear a newer request. */
  const asked = new Map<string, number>();

  const read = async (): Promise<SkillSyncFile> => (await deps.store.readSkillSync()) ?? { version: 1, sessions: {}, folders: [] };

  /** `change` returns false when it left the file as it was. */
  function update(change: (file: SkillSyncFile) => void | false): Promise<void> {
    return records(async () => {
      if (deps.signal.aborted) return;
      const file = await read();
      if (change(file) === false) return;
      file.folders = file.folders.filter((folder) => folder.toSync || folder.refusedHash !== null || folder.reported !== null || folder.stopped).slice(-FOLDER_LIMIT);
      const sessions = Object.entries(file.sessions);
      if (sessions.length > SESSION_LIMIT) {
        sessions.sort(([, a], [, b]) => (a.at(-1)?.at ?? 0) - (b.at(-1)?.at ?? 0));
        file.sessions = Object.fromEntries(sessions.slice(-SESSION_LIMIT));
      }
      await deps.store.writeSkillSync(file);
    });
  }

  /** Changes the record of one folder and moves it to the end, so a folder that fails does not hold back the others. */
  function mark(file: SkillSyncFile, key: SyncFolderKey, change: Partial<Pick<FolderRecord, "toSync" | "refusedHash" | "reported" | "stopped">>): void {
    const index = file.folders.findIndex((folder) => sameFolder(folder, key));
    const found = index < 0 ? undefined : file.folders.splice(index, 1)[0];
    const { scope, machineId, harness, rootKind, relativePath, teamId } = key;
    const before = found ?? { toSync: false, refusedHash: null, reported: null };
    file.folders.push({ ...before, ...change, scope, machineId, harness, rootKind, relativePath, teamId });
  }

  const done = (key: SyncFolderKey) => update((file) => mark(file, key, { toSync: false }));

  async function session() {
    const settings = await deps.readSettings();
    const credential = await deps.store.readCredential();
    if (!credential || !settings.origin || !credentialMatchesOrigin(settings.origin, credential.origin)) return null;
    if (!(Date.parse(credential.expiresAt) > now())) return null;
    const scope: Scope = { origin: canonicalOrigin(credential.origin), userId: credential.account.userId };
    return { origin: settings.origin, instanceId: settings.instanceId, key: credential.key, scope };
  }

  /** What the result of one send leaves to do for the folder. `newer`: a use asked for the folder during the send. */
  function settle(key: SyncFolderKey, folder: FolderRead, result: SyncSendResult, newer: boolean): Promise<void> {
    return update((file) => {
      if (result === "failed") return mark(file, key, {});
      const refused = result === "too_large" || result === "refused";
      // The same content would be refused again, so it is not sent until it changes.
      if (refused && "hash" in folder) return mark(file, key, { refusedHash: folder.hash, toSync: newer });
      // The server has answered for this reason, also when it refused it: the same reason is not sent again.
      const reported = (refused || result === "reported") && "reason" in folder ? { reported: { reason: folder.reason, path: folder.reason_path ?? null } } : {};
      const stopped = result === "stopped" || result === "have" ? { stopped: result === "stopped" } : {};
      mark(file, key, { toSync: newer, ...reported, ...stopped });
    });
  }

  /** True when the server already has this answer for the folder: nothing would change. */
  function known(record: FolderRecord, folder: FolderRead): boolean {
    if ("hash" in folder) return folder.hash === record.refusedHash;
    return record.reported !== null && record.reported.reason === folder.reason && record.reported.path === (folder.reason_path ?? null);
  }

  /**
   * Sends the folders of `keys` that still wait, within the limits. The folder is read now, so the latest content
   * goes. `gone`: what a folder that the scan does not find means. A report does not list every project, so only
   * a use may say that the folder is not there.
   */
  async function run(keys: readonly SyncFolderKey[], workspaces: readonly string[], gone: "not_found" | "keep"): Promise<void> {
    let used = 0;
    let located: LocatedSkill[] | undefined;
    for (const key of keys) {
      sentAt = sentAt.filter((at) => now() - at < HOUR_MS);
      if (used >= SENDS_PER_TURN || sentAt.length >= SENDS_PER_HOUR || deps.signal.aborted) return;
      const account = await session();
      if (!account) return;
      const { folders } = await read();
      // The folders of another account are dropped: a folder is never sent under the key of another person.
      if (folders.some((folder) => !sameScope(folder.scope, account.scope))) {
        await update((file) => {
          file.folders = file.folders.filter((folder) => sameScope(folder.scope, account.scope));
        });
      }
      if (!sameScope(key.scope, account.scope)) continue;
      const record = folders.find((folder) => sameFolder(folder, key));
      if (!record?.toSync) continue;
      const before = asked.get(folderId(key));
      located ??= await scan({
        paths: deps.paths,
        env: deps.env,
        ...(deps.systemDirs !== undefined ? { systemDirs: deps.systemDirs } : {}),
        workspaces,
      });
      const found = located.find(
        ({ skill }) => skill.harness === key.harness && skill.root_kind === key.rootKind && skill.relative_path === key.relativePath,
      );
      if (!found && gone === "keep") continue;
      const folder: FolderRead = found ? await readSyncFolder(found) : { reason: "not_found" };
      if (known(record, folder)) {
        await update((file) => mark(file, key, { toSync: false }));
        continue;
      }
      const origin = found ? await folderOrigin(found, { paths: deps.paths, workspaces, git }) : {};
      used += 1;
      sentAt.push(now());
      const result = await deps.api.sendSyncedSkill(account.origin, account.instanceId, account.key, {
        team_id: key.teamId,
        machine_id: key.machineId,
        harness: key.harness,
        root_kind: key.rootKind,
        relative_path: key.relativePath,
        ...origin,
        ...("hash" in folder ? { folder_hash: folder.hash, files: folder.files } : folder),
      });
      await settle(key, folder, result, asked.get(folderId(key)) !== before);
    }
  }

  /** Starts after the sends that run now; nothing waits for it, so a turn is never delayed. */
  function queue(job: () => Promise<void>): void {
    const next: Promise<void> = sends(job).catch((error: unknown) => {
      console.error(`skill sync failed (${error instanceof Error ? error.name : "unknown"})`);
    });
    running.add(next);
    void next.then(() => running.delete(next));
  }

  return {
    /** The server said now that the pane is bound to a task of this team. */
    async noteBinding(sessionId: string, scope: Scope, teamId: string): Promise<void> {
      try {
        await update((file) => {
          const binds = file.sessions[sessionId] ?? [];
          // The same team again says nothing new: its first time stays the start of the binding.
          const last = binds.findLast((bind) => sameScope(bind.scope, scope));
          if (last?.teamId === teamId) return false;
          file.sessions[sessionId] = [...binds, { scope, teamId, at: now() }].slice(-BINDS_PER_SESSION);
        });
      } catch {
        console.error("skill sync could not keep the team of a session");
      }
    },

    /**
     * The team of the task that the pane was bound to at `atMs`, for this account. Null: the pane is not bound.
     * A null team: it is bound, and no reply of the server has named the team yet.
     */
    async boundTeam(sessionId: string, scope: Scope, atMs: number): Promise<{ teamId: string | null } | null> {
      const binds = (await read()).sessions[sessionId] ?? [];
      const found = binds.findLast((bind) => sameScope(bind.scope, scope) && bind.at <= atMs);
      if (found) return { teamId: found.teamId };
      const pane = (await deps.store.readTaskSessions())?.sessions[sessionId];
      return pane && pane.boundTaskId !== null && sameScope(pane.scope, scope) ? { teamId: null } : null;
    },

    /**
     * `send` and `wait` folders have to be sent, `send` ones now; `done` ones do not. `readable` folders can be read,
     * so an earlier reason for them no longer holds. `stopped` and `resumed`: the server said that it stopped the
     * folder, or that it takes it again.
     */
    async afterUse(
      folders: {
        send?: readonly SyncFolderKey[];
        wait?: readonly SyncFolderKey[];
        done?: readonly SyncFolderKey[];
        readable?: readonly SyncFolderKey[];
        stopped?: readonly SyncFolderKey[];
        resumed?: readonly SyncFolderKey[];
      },
      workspaces: readonly string[],
    ): Promise<void> {
      const send = folders.send ?? [];
      const wait = [...send, ...(folders.wait ?? [])];
      for (const key of wait) asked.set(folderId(key), (asked.get(folderId(key)) ?? 0) + 1);
      await update((file) => {
        for (const key of folders.readable ?? []) mark(file, key, { reported: null });
        for (const key of folders.done ?? []) mark(file, key, { toSync: false });
        for (const key of wait) mark(file, key, { toSync: true });
        for (const key of folders.stopped ?? []) mark(file, key, { stopped: true });
        for (const key of folders.resumed ?? []) mark(file, key, { stopped: false });
      });
      if (send.length > 0) queue(() => run(send, workspaces, "not_found"));
    },

    afterReport(workspaces: readonly string[]): void {
      queue(async () => run((await read()).folders.filter((folder) => folder.toSync), workspaces, "keep"));
    },

    /** Resolves when every send that was started has ended. */
    async idle(): Promise<void> {
      while (running.size > 0) await Promise.all(running);
    },
  };
}
