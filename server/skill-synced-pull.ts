/**
 * The pull of the newest version of a synced copy into one folder of this machine, and the way back. A folder is only
 * replaced when it is as the last sync, or the pull, left it, and a backup of it is made first. The files that a sync
 * never sends stay in it. The folder is then reported to the hub.
 */
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, posix } from "node:path";
import type {
  ImprovementApply,
  ImprovementApplyInput,
  ImprovementFolderResult,
  SyncedFolder,
  SyncedFolderKey,
  SyncedPull,
  SyncedPullInput,
  SyncedRestore,
  SyncedRestoreInput,
} from "../shared/skill-synced";
import { SYNC_MAX_FILE_BYTES } from "../shared/skill-sync";
import { decodePayload } from "./publish-local";
import { besideName, replaceWithCopy } from "./replace-folder";
import { bytesHoldSecret } from "./skill-secrets";
import type { LocalFolder, OwnCopy, SyncedContext } from "./skill-synced";
import { readSyncFolder, syncPaths } from "./skill-sync-read";
import { catalogPathError, hashTeamCatalogFiles } from "./team-catalog";

interface Found {
  copy: OwnCopy;
  row: SyncedFolder;
  /** Null: the folder is not on this machine any more. */
  place: LocalFolder | null;
}

/**
 * What an approval did with one folder. `hash`: what the folder holds now, when it has the suggested text.
 * `pulledHash`: the same, only when the way back would lose no edit.
 */
interface Applied {
  folder: SyncedFolderKey;
  result: ImprovementFolderResult;
  hash?: string;
  pulledHash?: string;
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

  /**
   * Builds the new folder with `fill`, backs the present one up and exchanges the two, unless the folder is not as
   * `before` any more: then it stays, and the answer is null.
   */
  function exchange(folder: SyncedPullInput["folder"], place: LocalFolder, before: string, fill: (staged: string) => Promise<void>) {
    return scratch(async (staged) => {
      await fill(staged);
      const where = backupPlace(folder);
      const backup = await backUp(place.dir, where);
      if ((await place.hash()) !== before) return null;
      await replaceWithCopy(staged, place.dir, { keepLinks: true });
      await prune(where);
      return { backup };
    });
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
      // An edit made while the version was read keeps the folder as it is.
      const swapped = await exchange(input.folder, place, last, async (staged) => {
        await mkdir(staged);
        for (const file of files) {
          const path = join(staged, ...file.path.split("/"));
          await mkdir(dirname(path), { recursive: true });
          await writeFile(path, file.bytes, { mode: file.executable ? 0o755 : 0o644 });
        }
        await carry(place.dir, staged);
      });
      return swapped ? done((await place.hash()) ?? hashTeamCatalogFiles(files), swapped.backup) : changed;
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
      const last = (await backupsOf(where)).at(-1);
      if (!last) throw new Error("no backup");
      const kept = join(backupsDir(), last, where.label, where.inside);
      // Only the files that a sync sends come back: the others stayed in the folder, and stay as they are now.
      const { sent } = await syncPaths(kept);
      // Before any write, as for a pull.
      if (meets((await syncPaths(place.dir)).unsent, sent)) return { state: "error", code: "write_failed" };
      // `last` was chosen before the present folder is backed up, which makes a newer one.
      const swapped = await exchange(input.folder, place, input.pulledHash, async (staged) => {
        await mkdir(staged);
        for (const path of sent) await copyPath(kept, staged, path);
        await carry(place.dir, staged);
      });
      if (!swapped) return changed;
      report(copy);
      return { state: "ok" };
    } catch (error) {
      return failed(error, place, input.pulledHash);
    }
  }

  /** The hash that the folder of a backup has with `text` as its SKILL.md. */
  async function hashWith(kept: string, text: Buffer): Promise<string | null> {
    const read = await readSyncFolder({ openedFile: join(kept, "SKILL.md") });
    if (!("files" in read)) return null;
    return hashTeamCatalogFiles(read.files.map((file) => ({ path: file.path, bytes: file.path === "SKILL.md" ? text : decodePayload(file), executable: file.is_executable })));
  }

  /**
   * Writes the suggested SKILL.md into one folder that is still as the last sync left it. Only that file is replaced,
   * by one rename, so it is the old or the new text at each moment and no other file is touched.
   */
  async function applyTo(row: SyncedFolder, judged: Buffer, text: Buffer, workspaces: readonly string[]): Promise<Applied> {
    const folder = { harness: row.harness, rootKind: row.root_kind, relativePath: row.relative_path };
    const answer = (result: ImprovementFolderResult, hash?: string | null, pulledHash?: string | null): Applied => ({
      folder,
      result,
      ...(hash ? { hash } : {}),
      ...(pulledHash ? { pulledHash } : {}),
    });
    const place = await context.locate(folder, workspaces);
    if (await context.linked(folder, workspaces, place)) return answer("link");
    if (!place) return answer("missing");
    const file = join(place.dir, "SKILL.md");
    const info = await lstat(file).catch(() => null);
    // A write through a linked SKILL.md would change a file outside the folder.
    if (info?.isSymbolicLink()) return answer("link");
    const present = await place.hash();
    const read = () => readFile(file).catch(() => null);
    const current = await read();
    // A second press finds the suggested text: nothing is written, and the folder is only reported again.
    if (current?.equals(text)) return answer("already", present);
    const last = row.folder_hashes.at(-1);
    // The folder is as the last sync left it, and SKILL.md is the very text that the suggestion was made from.
    if (!info || present === null || present !== last || !current?.equals(judged)) return answer("changed");
    // The rename would also replace a read-only file, so its bits are asked for first.
    try {
      await Promise.all([access(place.dir, constants.W_OK), access(file, constants.W_OK)]);
    } catch {
      return answer("read_only");
    }
    try {
      // The new file waits beside the folder, on the same disk.
      await access(dirname(place.dir), constants.W_OK);
      const where = backupPlace(folder);
      const backup = await backUp(place.dir, where);
      const beside = join(dirname(place.dir), besideName(randomBytes(6).toString("hex"), "tmp"));
      try {
        // Private until the bits are set, so the new text of a private SKILL.md is at no moment more open.
        await writeFile(beside, text, { mode: 0o600, flag: "wx" });
        // Set after the write, so that the mask of the process takes no bit away.
        await chmod(beside, info.mode & 0o7777);
        if ((await place.hash()) !== last || !(await read())?.equals(judged)) return answer("changed");
        await rename(beside, file);
      } finally {
        await rm(beside, { force: true }).catch(() => console.error("an approval left a temporary file"));
      }
      await prune(where);
      const now = await place.hash();
      if (now === null) return answer("unknown");
      // Else a file was edited during the approval: the way back would put the old one over it, so none is offered.
      const only = now === (await hashWith(join(backupsDir(), backup, where.label, where.inside), text));
      return answer("written", now, only ? now : null);
    } catch (error) {
      return answer((await failed(error, place, last)).code);
    }
  }

  /** The suggestion is read from the server again, so only its own text is written and only the owner can write it. */
  async function decideApply({ teamId, skillId, proposalId }: ImprovementApplyInput, workspaces: readonly string[]) {
    const refused = (code: Extract<ImprovementApply, { state: "error" }>["code"]) => ({ state: "error" as const, code });
    const copy = await context.owned(teamId, skillId);
    if ("code" in copy) return refused(copy.code);
    const rows = await context.improvements(copy.account, teamId, copy.account.userId);
    if (!rows) return refused("read_failed");
    const found = rows.find((row) => row.proposal_id === proposalId && row.skill_id === skillId && row.can_decide);
    if (!found || found.base_version !== copy.item.version) return refused("gone");
    const here = copy.item.folders.filter((row) => row.machine_id === copy.machineId && row.present && row.synced_version === found.base_version);
    if (here.length === 0) return refused("not_here");
    const judged = Buffer.from(found.old_content, "utf8");
    const text = Buffer.from(found.new_content, "utf8");
    // The sync would refuse such a text: the file would be changed, never sent, and have no way back.
    if (text.byteLength > SYNC_MAX_FILE_BYTES || bytesHoldSecret(text)) return refused("not_sendable");
    const folders: Applied[] = [];
    for (const row of here) folders.push(await applyTo(row, judged, text, workspaces));
    return { state: "ok" as const, copy, base: found.base_version, folders };
  }

  async function applyImprovement(input: ImprovementApplyInput, workspaces: readonly string[]): Promise<ImprovementApply> {
    // All folders are written in one turn: a report in between would make the next folder look behind.
    const done = await context.enqueue(() => decideApply(input, workspaces));
    if (done.state === "error") return done;
    const { copy, base, folders } = done;
    const sent = folders.filter((row) => row.hash !== undefined);
    for (const { folder } of sent) await context.report(copy, input.teamId, folder, workspaces);
    // A report never fails, so only the list of the server tells whether it took the folders.
    const after = sent.length > 0 ? await context.owned(input.teamId, input.skillId) : null;
    const versions = sent.map(({ folder, hash }) => {
      const row = after && !("code" in after)
        ? after.item.folders.find(
            (item) => item.machine_id === after.machineId && item.harness === folder.harness && item.root_kind === folder.rootKind && item.relative_path === folder.relativePath,
          )
        : undefined;
      return row && row.folder_hashes.at(-1) === hash && row.synced_version !== null && row.synced_version > base ? row.synced_version : null;
    });
    const taken = versions.length > 0 && versions.every((version) => version !== null);
    return {
      state: "ok",
      folders: folders.map(({ folder, result, pulledHash }) => ({ folder, result, ...(pulledHash ? { pulledHash } : {}) })),
      version: taken ? Math.max(...(versions as number[])) : null,
    };
  }

  /** One write at a time, with the other writers of the skill folders. The report comes after, so a send holds none. */
  async function write<T>(input: SyncedPullInput, workspaces: readonly string[], job: (report: (copy: OwnCopy) => void) => Promise<T>): Promise<T> {
    let replaced: OwnCopy | undefined;
    const result = await context.enqueue(() => job((copy) => void (replaced = copy)));
    if (replaced) await context.report(replaced, input.teamId, input.folder, workspaces);
    return result;
  }

  return {
    applyImprovement,
    pull: (input: SyncedPullInput, workspaces: readonly string[]) => write(input, workspaces, (report) => pull(input, workspaces, report)),
    restore: (input: SyncedRestoreInput, workspaces: readonly string[]) => write(input, workspaces, (report) => restore(input, workspaces, report)),
  };
}
