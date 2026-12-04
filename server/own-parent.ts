import { lstat, realpath } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { Paths } from "./harness-paths";
import { isStrictlyInside } from "./local-tree";

function anchorFor(parent: string, paths?: Paths): string | undefined {
  if (!paths) return undefined;
  const resolvedParent = resolve(parent);
  const candidates = [paths.codexHome, paths.ompDir, paths.home]
    .filter((dir): dir is string => typeof dir === "string" && dir.length > 0)
    .map((dir) => resolve(dir))
    .sort((a, b) => b.length - a.length);
  return candidates.find((dir) => resolvedParent === dir || isStrictlyInside(dir, resolvedParent));
}

/**
 * True when the parent of `target` is not reached through a link (below the trusted home/codex anchor when
 * `paths` is given) and lies inside `root` (or is `root`). A folder reached through a link (for example a tool
 * folder linked into a repository) may hold someone else's data, so nothing is deleted, replaced or moved
 * through it.
 * With `allowMissing`, a parent that does not exist yet is fine when its nearest existing ancestor is not a
 * link: a tool that creates its own folder is not creating it through a link.
 */
export async function ownParentInside(target: string, root?: string, allowMissing = false, paths?: Paths): Promise<boolean> {
  const parent = dirname(target);
  const anchor = anchorFor(parent, paths);
  if (anchor !== undefined) {
    const resolvedParent = resolve(parent);
    let anchorReal: string;
    try {
      anchorReal = await realpath(anchor);
    } catch {
      return false;
    }
    const rel = relative(anchor, resolvedParent);
    const parts = rel ? rel.split(sep).filter(Boolean) : [];
    let current = anchor;
    let lastExisting = anchor;
    for (const part of parts) {
      current = join(current, part);
      try {
        const info = await lstat(current);
        if (info.isSymbolicLink() || !info.isDirectory()) return false;
        lastExisting = current;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (!allowMissing || (code !== "ENOENT" && code !== "ENOTDIR")) return false;
        break;
      }
    }
    try {
      const probeReal = await realpath(lastExisting);
      if (probeReal !== anchorReal && !isStrictlyInside(anchorReal, probeReal)) return false;
    } catch {
      return false;
    }
  } else {
    let probe = parent;
    for (;;) {
      try {
        if ((await realpath(probe)) !== probe) return false;
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const up = dirname(probe);
        if (!allowMissing || (code !== "ENOENT" && code !== "ENOTDIR") || up === probe) return false;
        probe = up;
      }
    }
  }
  return root === undefined || parent === root || isStrictlyInside(root, parent);
}
