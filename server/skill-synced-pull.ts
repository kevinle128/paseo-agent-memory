/**
 * The pull of the newest version of a synced copy into one folder of this machine, and the way back. A folder is only
 * replaced when it is as the last sync, or the pull, left it, and a backup of it is made first. The files that a sync
 * never sends stay in it. The folder is then reported to the hub.
 */
import { cp, mkdir, mkdtemp, readdir, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, posix } from "node:path";
import type { SyncedFolder, SyncedPull, SyncedPullInput, SyncedRestore, SyncedRestoreInput } from "../shared/skill-synced";
import { replaceWithCopy } from "./replace-folder";
import type { LocalFolder, OwnCopy, SyncedContext } from "./skill-synced";
import { syncPaths } from "./skill-sync-read";
import { catalogPathError, hashTeamCatalogFiles } from "./team-catalog";

interface Found {
  copy: OwnCopy;
  row: SyncedFolder;
  /** Null: the folder is not on this machine any more. */
  place: LocalFolder | null;
}

/** The backups of one folder that are kept. */
const KEPT_BACKUPS = 3;

/** A path as a disk that does not tell the cases apart sees it. */
const folded = (path: string) => path.replace(/\/$/, "").normalize("NFC").toLowerCase();

/** True when a path that is never sent is one of `paths`, or one of the two lies inside the other. */
function meets(unsent: readonly string[], paths: readonly string[]): boolean {
  const wanted = paths.map(folded);
  return unsent.map(folded).some((own) => wanted.some((path) => path === own || path.startsWith(`${own}/`) || own.startsWith(`${path}/`)));
}

/** Copies `path` of the folder `from` to the same place of `into`; a link stays a link. */
async function copyPath(from: string, into: string, path: string): Promise<void> {
  const parts = path.split("/").filter(Boolean);
  const target = join(into, ...parts);
  await mkdir(dirname(target), { recursive: true });
  await cp(join(from, ...parts), target, { recursive: true, verbatimSymlinks: true });
}

/** Copies into `into` what a sync never sends from `from`. The caller refused a folder where one of these meets a new file. */
async function carry(from: string, into: string): Promise<void> {
  for (const path of (await syncPaths(from)).unsent) await copyPath(from, into, path);
}

export function createSyncedPull(context: SyncedContext) {
  const { deps } = context;
  const backupsDir = () => join(deps.dataDir, "skill-backups");

  /** The place of the backups of one folder. The label keeps them apart from the backups of a teammate copy. */
  function backupPlace(folder: SyncedPullInput["folder"]) {
    const inside = posix.dirname(folder.relativePath);
    return { name: basename(inside), label: `synced-${folder.rootKind}`, inside };
  }

  /** The names of the backups of one folder, oldest first: a name ends with its time. */
  async function backupsOf({ name, label, inside }: ReturnType<typeof backupPlace>): Promise<string[]> {
    const all = await readdir(backupsDir()).catch(() => []);
    const found = await Promise.all(
      all.filter((entry) => entry.startsWith(`${name}-`)).map((entry) => stat(join(backupsDir(), entry, label, inside)).then(() => entry, () => null)),
    );
    return found.flatMap((entry) => entry ?? []).sort();
  }

  async function backUp(source: string, { name, label, inside }: ReturnType<typeof backupPlace>): Promise<string> {
    const stamp = new Date((deps.now ?? Date.now)()).toISOString().replace(/[:.]/g, "-");
    const entry = `${name}-${stamp}`;
    const dest = join(backupsDir(), entry, label, inside);
    await mkdir(dirname(dest), { recursive: true });
    await cp(source, dest, { recursive: true, verbatimSymlinks: true });
    return entry;
  }

  /** Runs after the folder is swapped, so it never fails the call: a backup that stays is tried again next time. */
  async function prune(place: ReturnType<typeof backupPlace>): Promise<void> {
    try {
      for (const entry of (await backupsOf(place)).slice(0, -KEPT_BACKUPS)) {
        await rm(join(backupsDir(), entry, place.label), { recursive: true, force: true });
        await rmdir(join(backupsDir(), entry)).catch(() => undefined);
      }
    } catch (error) {
      console.error(`skill backup removal failed (${error instanceof Error ? error.name : "unknown"})`);
    }
  }

  /** The owner's copy and the folder of this machine that the call names. */
  async function folderOf({ teamId, skillId, folder }: SyncedPullInput, workspaces: readonly string[]): Promise<Found | { code: "not_owner" | "read_failed" }> {
    const copy = await context.owned(teamId, skillId);
    if ("code" in copy) return copy;
    const row = copy.item.folders.find(
      (item) => item.machine_id === copy.machineId && item.harness === folder.harness && item.root_kind === folder.rootKind && item.relative_path === folder.relativePath,
    );
    if (!row) return { code: "read_failed" };
    return { copy, row, place: await context.locate(folder, workspaces) };
  }

  /** After a failed write. Nothing is said to be lost only when the folder is as it was before the press. */
  async function failed(error: unknown, place: LocalFolder, before: string) {
    console.error(`skill pull failed (${error instanceof Error ? error.name : "unknown"})`);
    return { state: "error" as const, code: (await place.hash()) === before ? ("write_failed" as const) : ("unknown" as const) };
  }

  /** True when the folder, with this hash, holds the newest version of the copy already. */
  async function holdsHead({ teamId, skillId }: SyncedPullInput, { account, item }: OwnCopy, row: SyncedFolder, hash: string): Promise<boolean> {
    // The list names the highest version that has the last hash of a folder, so it answers for that hash.
    if (hash === row.folder_hashes.at(-1)) return row.synced_version === item.version;
    const versions = await deps.api.readSyncedVersions(account.origin, account.instanceId, account.key, teamId, skillId, item.version);
    return versions?.some((version) => version.version === item.version && version.folder_hash === hash) === true;
  }

  /** A folder of the data folder to build the new folder in, before it is swapped in. */
  async function scratch<T>(job: (staged: string) => Promise<T>): Promise<T> {
    await mkdir(deps.dataDir, { recursive: true });
    const dir = await mkdtemp(join(deps.dataDir, "pull-"));
    try {
      return await job(join(dir, "folder"));
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => console.error("skill pull left a temporary folder"));
    }
  }

  async function pull(input: SyncedPullInput, workspaces: readonly string[], report: (copy: OwnCopy) => void): Promise<SyncedPull> {
    const found = await folderOf(input, workspaces);
    if ("code" in found) return { state: "error", code: found.code };
    const { copy, row, place } = found;
    // Before anything else about the folder, and before any write.
    if (await context.linked(input.folder, workspaces, place)) return { state: "error", code: "write_failed" };
    const { account, item } = copy;
    const last = row.folder_hashes.at(-1);
    const changed = { state: "error" as const, code: "changed" as const, n: row.synced_version };
    const present = place ? await place.hash() : null;
    if (!place || last === undefined || present === null) return changed;
    const done = (pulledHash: string, backup?: string): SyncedPull => {
      report(copy);
      return { state: "ok", version: item.version, pulledHash, ...(backup ? { backup: `skill-backups/${backup}` } : {}) };
    };
    // Nothing is written into a folder that holds the newest version already: it is only reported again.
    if (await holdsHead(input, copy, row, present)) return done(present);
    if (present !== last) return changed;
    const files = await deps.api.readSyncedFiles(account.origin, account.instanceId, account.key, input.teamId, input.skillId, item.version);
    // A path of the server is written only when it stays inside the folder.
    if (!files || files.some((file) => catalogPathError(file.path) !== null)) return { state: "error", code: "read_failed" };
    try {
      // Before any write: a file that exists nowhere else must not leave, so it is not replaced by one of the version.
      if (meets((await syncPaths(place.dir)).unsent, files.map((file) => file.path))) return { state: "error", code: "write_failed" };
      return await scratch(async (staged) => {
        await mkdir(staged);
        for (const file of files) {
          const path = join(staged, ...file.path.split("/"));
          await mkdir(dirname(path), { recursive: true });
          await writeFile(path, file.bytes, { mode: file.executable ? 0o755 : 0o644 });
        }
        const where = backupPlace(input.folder);
        const backup = await backUp(place.dir, where);
        await carry(place.dir, staged);
        // An edit made while the version was read keeps the folder as it is.
        if ((await place.hash()) !== last) return changed;
        await replaceWithCopy(staged, place.dir, { keepLinks: true });
        await prune(where);
        return done((await place.hash()) ?? hashTeamCatalogFiles(files), backup);
      });
    } catch (error) {
      return failed(error, place, last);
    }
  }

  async function restore(input: SyncedRestoreInput, workspaces: readonly string[], report: (copy: OwnCopy) => void): Promise<SyncedRestore> {
    const found = await folderOf(input, workspaces);
    if ("code" in found) return { state: "error", code: found.code };
    const { copy, place } = found;
    if (await context.linked(input.folder, workspaces, place)) return { state: "error", code: "write_failed" };
    const changed = { state: "error" as const, code: "changed" as const };
    if (!place || (await place.hash()) !== input.pulledHash) return changed;
    try {
      const where = backupPlace(input.folder);
      // Chosen before the present folder is backed up, which makes a newer one.
      const last = (await backupsOf(where)).at(-1);
      if (!last) throw new Error("no backup");
      const kept = join(backupsDir(), last, where.label, where.inside);
      // Only the files that a sync sends come back: the others stayed in the folder, and stay as they are now.
      const { sent } = await syncPaths(kept);
      // Before any write, as for a pull.
      if (meets((await syncPaths(place.dir)).unsent, sent)) return { state: "error", code: "write_failed" };
      return await scratch<SyncedRestore>(async (staged) => {
        await mkdir(staged);
        await backUp(place.dir, where);
        for (const path of sent) await copyPath(kept, staged, path);
        await carry(place.dir, staged);
        if ((await place.hash()) !== input.pulledHash) return changed;
        await replaceWithCopy(staged, place.dir, { keepLinks: true });
        await prune(where);
        report(copy);
        return { state: "ok" };
      });
    } catch (error) {
      return failed(error, place, input.pulledHash);
    }
  }

  /** One write at a time, with the other writers of the skill folders. The report comes after, so a send holds none. */
  async function write<T>(input: SyncedPullInput, workspaces: readonly string[], job: (report: (copy: OwnCopy) => void) => Promise<T>): Promise<T> {
    let replaced: OwnCopy | undefined;
    const result = await context.enqueue(() => job((copy) => void (replaced = copy)));
    if (replaced) await context.report(replaced, input.teamId, input.folder, workspaces);
    return result;
  }

  return {
    pull: (input: SyncedPullInput, workspaces: readonly string[]) => write(input, workspaces, (report) => pull(input, workspaces, report)),
    restore: (input: SyncedRestoreInput, workspaces: readonly string[]) => write(input, workspaces, (report) => restore(input, workspaces, report)),
  };
}
