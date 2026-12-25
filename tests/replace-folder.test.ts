/** The swap of a folder when a step of it fails. The failures cannot be made on a real disk, so they are given. */
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { replaceWithCopy } from "../server/replace-folder";
import { scanLocalSkills } from "../server/skill-scanner";

const failing = vi.hoisted(() => ({ swapIn: false, removeStaged: false }));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return {
    ...real,
    rename: async (from: string, to: string) => {
      if (failing.swapIn && from.endsWith(".tmp")) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return real.rename(from, to);
    },
    rm: async (path: string, options?: object) => {
      if (failing.removeStaged && path.endsWith(".tmp")) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return real.rm(path, options);
    },
  };
});

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "replace-folder-"));
  for (const [name, text] of [["source", "new"], ["dest", "old"]] as const) {
    await mkdir(join(dir, name));
    await writeFile(join(dir, name, "SKILL.md"), text);
  }
});
afterEach(async () => {
  failing.swapIn = false;
  failing.removeStaged = false;
  await rm(dir, { recursive: true, force: true });
});

describe("a swap that fails", () => {
  it("puts the old folder back, also when the staged copy cannot be removed", async () => {
    failing.swapIn = true;
    failing.removeStaged = true;
    await expect(replaceWithCopy(join(dir, "source"), join(dir, "dest"))).rejects.toThrow("busy");
    expect(await readFile(join(dir, "dest", "SKILL.md"), "utf8")).toBe("old");
  });

  it("leaves no skill of the scan in a staged copy that cannot be removed", async () => {
    const skills = join(dir, "home", ".claude", "skills");
    await mkdir(join(skills, "release-notes"), { recursive: true });
    await writeFile(join(skills, "release-notes", "SKILL.md"), "old");
    failing.swapIn = true;
    failing.removeStaged = true;
    await expect(replaceWithCopy(join(dir, "source"), join(skills, "release-notes"))).rejects.toThrow("busy");
    expect(await readdir(skills)).toHaveLength(2);
    const found = await scanLocalSkills({ paths: { home: join(dir, "home"), shell: "" }, env: {}, systemDirs: [] });
    expect(found.map((skill) => skill.name)).toEqual(["release-notes"]);
  });
});
