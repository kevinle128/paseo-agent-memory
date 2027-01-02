import { chmod, mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { copyDifference, hashTree, loadLocalCatalog, PYTHON_GENERATED } from "../server/local-tree";

let root: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "local-tree-")));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function write(rel: string, text: string) {
  await mkdir(join(root, rel, ".."), { recursive: true });
  await writeFile(join(root, rel), text);
}

async function hashOf(dir: string, leftOut?: (rel: string) => boolean) {
  const hashed = await hashTree(dir, process.platform, leftOut);
  if (!hashed.ok) throw new Error(hashed.reason);
  return `${hashed.hash} ${hashed.modeHash}`;
}

describe("hashTree with paths left out", () => {
  const generated = (rel: string) => rel === "hooks.json";

  it("gives the same hashes with or without a left-out path", async () => {
    await write("copy/a/run.js", "run");
    const before = await hashOf(join(root, "copy"));
    await write("copy/hooks.json", "written by the app");
    expect(await hashOf(join(root, "copy"), generated)).toBe(before);
    expect(await hashOf(join(root, "copy"))).not.toBe(before);
  });

  it("changes for a missing, changed or extra file, and for the same name in another folder", async () => {
    await write("copy/a/run.js", "run");
    await write("copy/b.js", "b");
    const seen = new Set([await hashOf(join(root, "copy"), generated)]);
    await write("copy/a/hooks.json", "not the left-out path");
    seen.add(await hashOf(join(root, "copy"), generated));
    await write("copy/a/run.js", "changed");
    seen.add(await hashOf(join(root, "copy"), generated));
    await unlink(join(root, "copy", "b.js"));
    seen.add(await hashOf(join(root, "copy"), generated));
    expect(seen.size).toBe(4);
  });

  it("refuses a link that leaves the folder, also when its path is left out", async () => {
    await write("outside/secret", "x");
    await write("copy/b.js", "b");
    await symlink(join(root, "outside", "secret"), join(root, "copy", "hooks.json"));
    expect(await hashTree(join(root, "copy"), process.platform, generated)).toEqual({ ok: false, reason: "escape" });
  });
});

describe("the names of Python cache files", () => {
  it("cover compiled files and each path below a cache folder", () => {
    for (const rel of ["cached.pyc", "lib/__pycache__/a.cpython-312.pyc", "__pycache__/notes"]) expect(PYTHON_GENERATED.test(rel), rel).toBe(true);
    for (const rel of ["a.py", "pyc", "my__pycache__/a", "cached.pyc.js"]) expect(PYTHON_GENERATED.test(rel), rel).toBe(false);
  });

  it("are read in any letter case, and do not cover a file that only has the name of the folder", () => {
    for (const rel of ["cached.PYC", "lib/__PYCACHE__/notes"]) expect(PYTHON_GENERATED.test(rel), rel).toBe(true);
    for (const rel of ["__pycache__", "lib/__pycache__"]) expect(PYTHON_GENERATED.test(rel), rel).toBe(false);
  });
});

describe("the difference of a copy from the team plugin", () => {
  async function pair() {
    for (const dir of ["team", "copy"]) {
      await write(`${dir}/plugin.json`, "{}");
      await write(`${dir}/run.js`, "run");
    }
    const hashed = await hashTree(join(root, "team"));
    if (!hashed.ok) throw new Error("unreadable");
    return { real: join(root, "team"), contentHash: hashed.hash, modeHash: hashed.modeHash };
  }
  const difference = (team: Awaited<ReturnType<typeof pair>>, generated?: string) => copyDifference(join(root, "copy"), team, process.platform, generated);

  it("is none for an exact copy, also with the one file the app writes", async () => {
    const team = await pair();
    expect(await difference(team)).toBeNull();
    await write("copy/.cursor-plugin/plugin.json", "written by the app");
    expect(await difference(team, ".cursor-plugin/plugin.json")).toBeNull();
    expect(await difference(team)).toBe("copy_differs");
  });

  it("names machine-made files apart from every other change", async () => {
    const team = await pair();
    await write("copy/.DS_Store", "finder");
    await write("copy/lib/__pycache__/a.cpython-312.pyc", "compiled");
    await write("copy/hooks.json", "written by the app");
    expect(await difference(team, "hooks.json")).toBe("generated_files");
    await write("copy/run.log", "log");
    expect(await difference(team, "hooks.json")).toBe("copy_differs");
  });

  it("is a change for a copy that is missing or is a link", async () => {
    const team = await pair();
    await rm(join(root, "copy"), { recursive: true });
    expect(await difference(team)).toBe("copy_differs");
    await symlink(join(root, "team"), join(root, "copy"));
    expect(await difference(team)).toBe("copy_differs");
  });

  it.runIf(process.platform !== "win32")("sees a changed executable bit", async () => {
    const team = await pair();
    await chmod(join(root, "copy", "run.js"), 0o755);
    expect(await difference(team)).toBe("copy_differs");
  });
});

describe("loadLocalCatalog and the folders that a replace leaves next to a plugin", () => {
  it("reads none of them as a plugin, and still reads a hidden folder of the member", async () => {
    const kept = [".tmp-0123456789ab", ".tmp-0123456789ab.old", ".tmp-0123456789ab.new"];
    for (const name of [...kept, "pack", ".mine", ".tmp-notes"]) await write(`plugins/${name}/plugin.json`, "{}");
    const catalog = await loadLocalCatalog(join(root, "skills"), join(root, "plugins"));
    expect(catalog.plugins.map((plugin) => plugin.name).sort()).toEqual([".mine", ".tmp-notes", "pack"]);
    expect([...catalog.unreadablePlugins]).toEqual([]);
  });
});
