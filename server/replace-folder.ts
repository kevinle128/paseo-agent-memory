import { randomBytes } from "node:crypto";
import { cp, mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

/** The name of what a replace makes next to its target: the staged copy, or the old folder put aside. */
export const besideName = (token: string, kind: "tmp" | "old") => `.${token}.${kind}`;

/** True for such a name. A folder that a replace could not remove keeps it, so it is never read as a skill. */
export const isReplaceLeftover = (name: string): boolean => /^\.[0-9a-f]{12}\.(tmp|old)$/.test(name);

/** True for the name of a team plugin tree that is staged or put aside. One that stays is never read as a plugin. */
export const isSwapLeftover = (name: string): boolean => /^\.tmp-[0-9a-f]{12}(\.old|\.new)?$/.test(name);

/**
 * Replaces `dest` with a copy of `source`. The copy is staged next to it first and swapped in by renames, so the old
 * folder stays whole until the new one is complete, and it is put back when the swap fails. Nothing is kept of it.
 * With `keepLinks`, a link in `source` stays a link; else its target is copied.
 *
 * The swap is where the replace is done: it throws only when `dest` was not replaced. A folder that cannot be removed
 * afterwards stays next to `dest`.
 */
export async function replaceWithCopy(source: string, dest: string, { keepLinks = false } = {}): Promise<void> {
  const parent = dirname(dest);
  await mkdir(parent, { recursive: true });
  const token = randomBytes(6).toString("hex");
  const staged = join(parent, besideName(token, "tmp"));
  const aside = join(parent, besideName(token, "old"));
  await cp(source, staged, { recursive: true, ...(keepLinks ? { verbatimSymlinks: true } : { dereference: true }) });
  let moved = false;
  try {
    await rename(dest, aside);
    moved = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      await discard(staged);
      throw error;
    }
  }
  try {
    await rename(staged, dest);
  } catch (error) {
    // The old folder first, so that nothing that follows can keep it away.
    if (moved) await rename(aside, dest).catch(() => undefined);
    await discard(staged);
    throw error;
  }
  if (moved) await discard(aside);
}

/** Removes a folder that is no longer needed. A failure changes nothing that the caller asked for. */
async function discard(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true }).catch(() => console.error("a folder left by a replace could not be removed"));
}
