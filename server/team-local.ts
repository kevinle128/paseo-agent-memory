import { lstat, realpath } from "node:fs/promises";
import { FILE_MANAGER_JUNK, PYTHON_GENERATED } from "./local-tree";
import { decodePayload, readPublishFiles, walkPublishFiles } from "./publish-local";
import { collectInstalledTree, hashDiskTree, hashTeamCatalogFiles, type PreparedCatalogFile } from "./team-catalog";
import type { ManagedCatalogItem } from "./store";

export interface LocalTeamTree {
  /** The files a request would send, with the executable bit rules of `platform`. */
  files: PreparedCatalogFile[];
  /** Catalog hash of `files`: equal to the server hash when this copy is exactly a catalog version. */
  hash: string;
  /** The copy is not the version that sync installed. An entry that cannot be sent counts as a change. */
  changed: boolean;
  /** Paths (links, secret names, `.git`, too-large files) that sync would delete and a request cannot carry. */
  unsendable: string[];
}

/**
 * The state of the folder of an installed team plugin, read the way a request reads it, minus file-manager
 * junk and, when the copy differs from the install, the files Python generates. `null` when the folder is
 * missing, is a link, or cannot be read: the caller then leaves it alone.
 * win32 keeps no executable bit on disk, so the bit comes from the install record there. A record from an older
 * build has no executable paths: it is compared without the bit, and the next download records them.
 */
export async function readLocalTeamTree(
  dest: string,
  record: Pick<ManagedCatalogItem, "contentHash" | "diskHash" | "executables">,
  platform: NodeJS.Platform,
): Promise<LocalTeamTree | null> {
  try {
    const info = await lstat(dest);
    if (info.isSymbolicLink() || !info.isDirectory()) return null;
    const rootReal = await realpath(dest);
    // The exact installed tree first: a server package may hold files a request skips (junk, secret names, large files).
    const installed = await collectInstalledTree(rootReal, platform);
    const intact =
      installed !== null &&
      (platform === "win32"
        ? record.diskHash !== undefined && hashDiskTree(installed) === record.diskHash
        : hashTeamCatalogFiles(installed) === record.contentHash);
    const executables = new Set(record.executables ?? []);
    if (intact) {
      // win32 reads no bit from the disk: take it from the record, like the walked files below.
      const files = platform === "win32" ? installed.map((file) => ({ ...file, executable: executables.has(file.path) })) : installed;
      return { files, hash: record.contentHash, changed: false, unsendable: [] };
    }
    const walked = (await walkPublishFiles(rootReal)).filter((file) => !FILE_MANAGER_JUNK.test(file.path));
    const read = await readPublishFiles(rootReal, walked);
    const files = read.map((file) => ({
      path: file.path,
      bytes: decodePayload(file),
      executable: platform === "win32" ? executables.has(file.path) : file.is_executable,
    }));
    const withoutBit = platform === "win32" && record.executables === undefined && record.diskHash !== undefined;
    const compare = (counts: (path: string) => boolean): LocalTeamTree => {
      const counted = files.filter((file) => counts(file.path));
      const unsendable = walked.filter((file) => file.skipped && counts(file.path)).map((file) => file.path);
      const hash = hashTeamCatalogFiles(counted);
      const same = withoutBit ? hashDiskTree(counted) === record.diskHash : hash === record.contentHash;
      return { files: counted, hash, changed: unsendable.length > 0 || !same, unsendable };
    };
    // First with all of them: an installed package can hold generated files itself. Else they are no change.
    const all = compare(() => true);
    return all.changed ? compare((path) => !PYTHON_GENERATED.test(path)) : all;
  } catch {
    // Unreadable is not "unchanged": the caller keeps the folder.
    return null;
  }
}
