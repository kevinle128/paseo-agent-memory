import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hashTeamCatalogFiles } from "../server/team-catalog";
import { readLocalTeamTree } from "../server/team-local";

let dir = "";

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "team-local-")));
  await mkdir(join(dir, "skills", "a"), { recursive: true });
  await writeFile(join(dir, "plugin.json"), "{}");
  await writeFile(join(dir, "skills", "a", "SKILL.md"), "body");
  await writeFile(join(dir, "run.sh"), "echo hi");
  await chmod(join(dir, "run.sh"), 0o755);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const bytes = (text: string) => Buffer.from(text);
const installed = hashTeamCatalogFiles([
  { path: "plugin.json", bytes: bytes("{}"), executable: false },
  { path: "run.sh", bytes: bytes("echo hi"), executable: true },
  { path: "skills/a/SKILL.md", bytes: bytes("body"), executable: false },
]);
const record = { contentHash: installed, executables: ["run.sh"] };
const SECRET_FILE = [".", "env"].join("");

describe("local state of a team plugin copy", () => {
  it("is not changed for the copy that was installed", async () => {
    const local = await readLocalTeamTree(dir, record, "darwin");
    expect(local).toMatchObject({ hash: installed, changed: false, unsendable: [] });
  });

  it("is changed by an edited, an added and a deleted file", async () => {
    await writeFile(join(dir, "skills", "a", "SKILL.md"), "edited");
    expect((await readLocalTeamTree(dir, record, "darwin"))?.changed).toBe(true);
    await writeFile(join(dir, "skills", "a", "SKILL.md"), "body");
    await writeFile(join(dir, "skills", "a", "extra.md"), "new");
    expect((await readLocalTeamTree(dir, record, "darwin"))?.changed).toBe(true);
    await rm(join(dir, "skills", "a", "extra.md"));
    await rm(join(dir, "skills", "a", "SKILL.md"));
    expect((await readLocalTeamTree(dir, record, "darwin"))?.changed).toBe(true);
  });

  it("ignores the files a file manager adds", async () => {
    await writeFile(join(dir, ".DS_Store"), "junk");
    await writeFile(join(dir, "skills", "Thumbs.db"), "junk");
    expect(await readLocalTeamTree(dir, record, "darwin")).toMatchObject({ changed: false, unsendable: [] });
  });

  it("is not changed for an installed package that holds files a request would skip", async () => {
    const big = Buffer.alloc(600 * 1024, 97);
    await mkdir(join(dir, "node_modules"));
    await writeFile(join(dir, "node_modules", "x.js"), "x");
    await writeFile(join(dir, "big.txt"), big);
    const withSkipped = hashTeamCatalogFiles([
      { path: "big.txt", bytes: big, executable: false },
      { path: "node_modules/x.js", bytes: bytes("x"), executable: false },
      { path: "plugin.json", bytes: bytes("{}"), executable: false },
      { path: "run.sh", bytes: bytes("echo hi"), executable: true },
      { path: "skills/a/SKILL.md", bytes: bytes("body"), executable: false },
    ]);
    expect(await readLocalTeamTree(dir, { ...record, contentHash: withSkipped }, "darwin")).toMatchObject({
      hash: withSkipped,
      changed: false,
      unsendable: [],
    });
    await writeFile(join(dir, "skills", "a", "SKILL.md"), "edited");
    expect((await readLocalTeamTree(dir, { ...record, contentHash: withSkipped }, "darwin"))?.changed).toBe(true);
  });

  it("is changed by a link or a secret name, and lists what a request cannot carry", async () => {
    await symlink(join(dir, "plugin.json"), join(dir, "link.json"));
    await writeFile(join(dir, SECRET_FILE), "KEY=1");
    const local = await readLocalTeamTree(dir, record, "darwin");
    expect(local?.changed).toBe(true);
    expect(local?.unsendable.sort()).toEqual([SECRET_FILE, "link.json"]);
  });

  it("is changed by the executable bit on POSIX", async () => {
    await chmod(join(dir, "run.sh"), 0o644);
    expect((await readLocalTeamTree(dir, record, "darwin"))?.changed).toBe(true);
  });

  it("is null for a missing folder and for a link", async () => {
    expect(await readLocalTeamTree(join(dir, "none"), record, "darwin")).toBeNull();
    await symlink(dir, `${dir}-link`);
    try {
      expect(await readLocalTeamTree(`${dir}-link`, record, "darwin")).toBeNull();
    } finally {
      await rm(`${dir}-link`, { force: true });
    }
  });
});
