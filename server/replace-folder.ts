import { randomBytes } from "node:crypto";
import { cp, mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

/**
 * Replaces `dest` with a copy of `source`. The copy is staged next to it first and swapped in by renames, so the old
 * folder stays whole until the new one is complete, and it is put back when the swap fails. Nothing is kept of it.
 */
export async function replaceWithCopy(source: string, dest: string): Promise<void> {
  const parent = dirname(dest);
  await mkdir(parent, { recursive: true });
  const token = randomBytes(6).toString("hex");
  const staged = join(parent, `.${token}.tmp`);
  const aside = join(parent, `.${token}.old`);
  await cp(source, staged, { recursive: true, dereference: true });
  let moved = false;
  try {
    await rename(dest, aside);
    moved = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      await rm(staged, { recursive: true, force: true });
      throw error;
    }
  }
  try {
    await rename(staged, dest);
  } catch (error) {
    await rm(staged, { recursive: true, force: true });
    if (moved) await rename(aside, dest).catch(() => undefined);
    throw error;
  }
  if (moved) await rm(aside, { recursive: true, force: true });
}
