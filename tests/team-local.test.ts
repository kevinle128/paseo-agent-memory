import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hashDiskTree, hashTeamCatalogFiles } from "../server/team-catalog";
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

// "darwin" reads the executable bit from the disk, and a Windows disk has none.
const itPosix = it.skipIf(process.platform === "win32");

describe("local state of a team plugin copy", () => {
  itPosix("is not changed for the copy that was installed", async () => {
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

  itPosix("ignores the files a file manager adds", async () => {
    await writeFile(join(dir, ".DS_Store"), "junk");
    await writeFile(join(dir, "skills", "Thumbs.db"), "junk");
    expect(await readLocalTeamTree(dir, record, "darwin")).toMatchObject({ changed: false, unsendable: [] });
  });

  itPosix("is not changed for an installed package that holds files a request would skip", async () => {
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

const CACHE = "__pycache__";

describe("files that Python generates in a team plugin copy", () => {
  itPosix("are no change when added, changed or removed, and are not in the files", async () => {
    await mkdir(join(dir, "skills", "a", CACHE));
    for (const path of [join(CACHE, "helper.cpython-313.pyc"), join(CACHE, "notes.md"), "Loose.PYC"]) {
      const file = join(dir, "skills", "a", path);
      for (const text of ["new", "changed"]) {
        await writeFile(file, text);
        const local = await readLocalTeamTree(dir, record, "darwin");
        expect(local).toMatchObject({ hash: installed, changed: false, unsendable: [] });
        expect(local?.files.map((item) => item.path)).toEqual(["plugin.json", "run.sh", "skills/a/SKILL.md"]);
      }
      await rm(file);
      expect(await readLocalTeamTree(dir, record, "darwin")).toMatchObject({ changed: false });
    }
  });

  itPosix("keep a package that holds such files unchanged with only a file-manager file, but not with a changed one", async () => {
    await writeFile(join(dir, "loose.pyc"), "packed");
    const contentHash = hashTeamCatalogFiles([
      { path: "loose.pyc", bytes: bytes("packed"), executable: false },
      { path: "plugin.json", bytes: bytes("{}"), executable: false },
      { path: "run.sh", bytes: bytes("echo hi"), executable: true },
      { path: "skills/a/SKILL.md", bytes: bytes("body"), executable: false },
    ]);
    await writeFile(join(dir, ".DS_Store"), "junk");
    expect(await readLocalTeamTree(dir, { ...record, contentHash }, "darwin")).toMatchObject({ hash: contentHash, changed: false, unsendable: [] });
    await writeFile(join(dir, "loose.pyc"), "generated");
    expect(await readLocalTeamTree(dir, { ...record, contentHash }, "darwin")).toMatchObject({ changed: true });
  });

  it.each(["skills/a/pycache.md", "x.pyc.md", `skills/a/${CACHE}`])("leave %s as a change", async (path) => {
    await writeFile(join(dir, ...path.split("/")), "mine");
    expect((await readLocalTeamTree(dir, record, "darwin"))?.changed).toBe(true);
  });
});

describe("local state of a team plugin copy on win32", () => {
  // win32 keeps no executable bit on disk, so the install record names the executable paths.
  const crlf = bytes("line one\r\nline two\r\n");
  const installedFiles = [
    { path: "plugin.json", bytes: bytes("{}"), executable: false },
    { path: "run.sh", bytes: bytes("echo hi\r\n"), executable: true },
    { path: "skills/a/SKILL.md", bytes: crlf, executable: false },
  ];
  const winRecord = { contentHash: hashTeamCatalogFiles(installedFiles), diskHash: hashDiskTree(installedFiles), executables: ["run.sh"] };

  beforeEach(async () => {
    await writeFile(join(dir, "run.sh"), "echo hi\r\n");
    await writeFile(join(dir, "skills", "a", "SKILL.md"), crlf);
  });

  it("is not changed for the copy that was installed, with its script and its CRLF file", async () => {
    const local = await readLocalTeamTree(dir, winRecord, "win32");
    expect(local).toMatchObject({ hash: winRecord.contentHash, changed: false, unsendable: [] });
    expect(local?.files.find((file) => file.path === "skills/a/SKILL.md")?.bytes.equals(crlf)).toBe(true);
    expect(local?.files.find((file) => file.path === "run.sh")?.executable).toBe(true);
  });

  it("is changed by a CRLF file that became LF, and by an added file", async () => {
    await writeFile(join(dir, "skills", "a", "SKILL.md"), "line one\nline two\n");
    expect((await readLocalTeamTree(dir, winRecord, "win32"))?.changed).toBe(true);
    await writeFile(join(dir, "skills", "a", "SKILL.md"), crlf);
    await writeFile(join(dir, "added.md"), bytes("new\r\n"));
    const local = await readLocalTeamTree(dir, winRecord, "win32");
    expect(local?.changed).toBe(true);
    expect(local?.files.map((file) => `${file.path}:${file.executable}`)).toEqual(["added.md:false", "plugin.json:false", "run.sh:true", "skills/a/SKILL.md:false"]);
  });

  it("hashes an edited copy like the server version that holds the same files, so it can be taken over", async () => {
    await writeFile(join(dir, "added.md"), bytes("new\r\n"));
    const server = hashTeamCatalogFiles([...installedFiles, { path: "added.md", bytes: bytes("new\r\n"), executable: false }]);
    const local = await readLocalTeamTree(dir, winRecord, "win32");
    expect(local).toMatchObject({ hash: server, changed: true, unsendable: [] });
  });

  it("compares a record from an older build, which has no executable paths, without the bit", async () => {
    const { executables: _none, ...older } = winRecord;
    expect(await readLocalTeamTree(dir, older, "win32")).toMatchObject({ changed: false });
  });
});
