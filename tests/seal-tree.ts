import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { hashDiskTree, hashTeamCatalogFiles } from "../server/team-catalog";

/** The hashes a pull records for the tree at `dir`, so a test can mark it as an intact team install. */
export async function sealTree(dir: string): Promise<{ contentHash: string; diskHash: string }> {
  const files: { path: string; bytes: Buffer; executable: boolean }[] = [];
  const walk = async (at: string, prefix: string) => {
    for (const name of await readdir(at)) {
      const abs = join(at, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const info = await lstat(abs);
      if (info.isDirectory()) await walk(abs, rel);
      else files.push({ path: rel, bytes: await readFile(abs), executable: (info.mode & 0o111) !== 0 });
    }
  };
  await walk(dir, "");
  return { contentHash: hashTeamCatalogFiles(files), diskHash: hashDiskTree(files) };
}
