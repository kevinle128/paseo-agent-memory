import { chmod, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Runs once, while the sync writes its staging tree, so a test can change the destination at that moment.
// `afterStaged` runs once, right after the last staged file (named zz-last.txt) was checked, before the swap.
const fsHook = vi.hoisted(() => ({
  onStaging: null as null | (() => Promise<unknown>),
  afterStaged: null as null | (() => Promise<unknown>),
  // Makes the next removal of a folder that was moved aside fail, as a tree the user cannot delete would.
  failAsideRemoval: false,
  // Runs in place of `rename`, so a test can act at an exact step of a folder swap.
  rename: null as null | ((real: typeof import("node:fs/promises"), from: string, to: string) => Promise<void>),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      const hook = fsHook.onStaging;
      if (hook && String(args[0]).includes(`${sep}.tmp-`)) {
        fsHook.onStaging = null;
        await hook();
      }
      return actual.writeFile(...args);
    },
    rename: async (from: string, to: string) => (fsHook.rename ? fsHook.rename(actual, from, to) : actual.rename(from, to)),
    rm: async (...args: Parameters<typeof actual.rm>) => {
      if (fsHook.failAsideRemoval && String(args[0]).endsWith(".old")) {
        fsHook.failAsideRemoval = false;
        throw Object.assign(new Error("cannot remove"), { code: "EACCES" });
      }
      return actual.rm(...args);
    },
    realpath: async (...args: Parameters<typeof actual.realpath>) => {
      const out = await actual.realpath(...args);
      const hook = fsHook.afterStaged;
      if (hook && String(args[0]).includes(`${sep}.tmp-`) && String(args[0]).endsWith(`${sep}zz-last.txt`)) {
        fsHook.afterStaged = null;
        await hook();
      }
      return out;
    },
  };
});
import { createInventoryApi, type TeamCatalogFile, type TeamCatalogItemSummary } from "../server/inventory-api";
import { PUBLISH_MAX_FILES } from "../shared/publish";
import { createManagedHome, type AgyRunner } from "../server/managed-home";
import { resolvePaths } from "../server/harness-paths";
import { createStore, type CredentialFile } from "../server/store";
import {
  catalogPathError,
  createTeamCatalogSync,
  hashDiskTree,
  hashTeamCatalogFiles,
  installedTreeMatches,
  installTree,
  verifyTeamPackage,
  type PreparedCatalogFile,
} from "../server/team-catalog";
import { createTeamRequests } from "../server/team-requests";
import { createWorkQueue } from "../server/work-queue";
import { startFakePanel, type FakePanel } from "./fake-panel";

const SECRET_KEY = "fake-team-catalog-key";

let tmp = "";
let panel: FakePanel;
let lifetime: AbortController;
let logs: string[];

beforeEach(async () => {
  // A real path: nothing is removed through a link, and macOS links /var to /private/var.
  tmp = await realpath(await mkdtemp(join(tmpdir(), "team-catalog-")));
  panel = await startFakePanel();
  lifetime = new AbortController();
  logs = [];
  for (const method of ["log", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
  }
});

afterEach(async () => {
  fsHook.onStaging = null;
  fsHook.afterStaged = null;
  fsHook.failAsideRemoval = false;
  fsHook.rename = null;
  vi.restoreAllMocks();
  lifetime.abort();
  await panel.close();
  await rm(tmp, { recursive: true, force: true });
});

function textFile(path: string, text: string, executable = false): { wire: TeamCatalogFile; prepared: PreparedCatalogFile } {
  const bytes = Buffer.from(text, "utf8");
  return {
    wire: {
      path,
      content: bytes.toString("base64"),
      encoding: "base64",
      size_bytes: bytes.length,
      is_executable: executable,
    },
    prepared: { path, bytes, executable },
  };
}

/** A plugin manifest, so a package passes the plugin check. */
const MANIFEST = textFile("plugin.json", JSON.stringify({ name: "alpha" }));

function summary(
  prepared: readonly PreparedCatalogFile[],
  extra: Partial<TeamCatalogItemSummary> & Pick<TeamCatalogItemSummary, "kind" | "name" | "team_id">,
): TeamCatalogItemSummary {
  const hash = hashTeamCatalogFiles(prepared);
  return {
    item_id: `${extra.team_id}-${extra.name}`,
    description: "team item",
    version: 1,
    content_hash: hash,
    file_count: prepared.length,
    total_bytes: prepared.reduce((sum, file) => sum + file.bytes.length, 0),
    updated_by: "ann",
    created_at_ms: 1,
    updated_at_ms: 10,
    ...extra,
  };
}

function envelope(data: unknown) {
  return { body: { code: 0, data } };
}

async function fixture() {
  const home = join(tmp, "home");
  const codexHome = join(home, "codex-home");
  const storeDir = join(tmp, "store");
  await mkdir(storeDir, { recursive: true });
  const paths = resolvePaths({ SHELL: "/bin/zsh", CODEX_HOME: codexHome, PATH: "" }, home);
  const store = createStore(storeDir);
  const installId = await store.loadOrCreateInstallId();
  const credential: CredentialFile = {
    version: 1,
    origin: panel.origin,
    instanceId: "inst-1",
    installId,
    keyId: "key-1234",
    key: SECRET_KEY,
    expiresAt: "2099-01-01T00:00:00.000Z",
    account: { userId: "u1", username: "an" },
    teams: [],
    deviceName: "laptop",
    savedAt: "2026-01-01T00:00:00.000Z",
  };
  await store.writeCredential(credential);
  // These members already pressed Install on every plugin the tests below publish.
  await store.writeManaged({
    version: 1,
    symlinks: [],
    agyPlugins: [],
    cursorPlugins: [],
    claudePlugins: [],
    codexPlugins: [],
    catalogItems: [],
    optedIn: [
      ["team-a", "alpha"],
      ["team-b", "alpha"],
      ["team-a", "beta"],
      ["team-a", "fresh"],
      ["team-a", "pack"],
      ["team-b", "pack"],
      ["team-a", "taken"],
      ["team-a", "Pack"],
      ["team-b", "PACK"],
      ["team-b", "Pack"],
    ].map(([teamId, name]) => ({ teamId: teamId!, name: name! })),
  });
  const calls: string[][] = [];
  const runAgy: AgyRunner = async (run) => {
    calls.push([...run.argv]);
    if (run.argv[1] === "install") await mkdir(join(home, ".gemini", "config", "plugins", "pack"), { recursive: true });
  };
  const api = createInventoryApi({ signal: lifetime.signal });
  const catalog = createTeamCatalogSync({
    store,
    paths,
    api,
    readSettings: async () => ({ origin: panel.origin, deviceName: "laptop", instanceId: "inst-1" }),
  });
  const managed = createManagedHome({
    store,
    paths,
    env: { PATH: "" },
    systemDirs: [],
    detect: async () => ["claude", "codex", "agy", "cursor"],
    runAgy,
  });
  return { home, codexHome, store, catalog, managed, calls, paths };
}

/** One version of the plugin `alpha` of `team-a`, with the answers the fake panel gives for it. */
function alphaVersion(text: string, version = 1) {
  const files = [MANIFEST, textFile("SKILL.md", text)];
  const item = summary(files.map((file) => file.prepared), { kind: "plugin", name: "alpha", team_id: "team-a", version });
  return { files, item, list: envelope({ items: [item] }), get: envelope({ item, files: files.map((file) => file.wire) }) };
}

/** One version of the plugin `alpha` that holds these skills, with the answers the fake panel gives for it. */
function alphaSkills(version: number, ...skills: string[]) {
  const files = [MANIFEST, ...skills.map((skill) => textFile(`skills/${skill}/SKILL.md`, `body of ${skill}`))];
  const item = summary(files.map((file) => file.prepared), { kind: "plugin", name: "alpha", team_id: "team-a", version });
  const wire = files.map((file) => file.wire);
  const kept = {
    version,
    content_hash: item.content_hash,
    file_count: item.file_count,
    total_bytes: item.total_bytes,
    description: "",
    note: "",
    updated_by: "ann",
    approved_by: null,
    request_id: null,
    changes: null,
    created_at_ms: 1,
  };
  return { item, list: envelope({ items: [item] }), get: envelope({ item, files: wire }), history: envelope({ version: kept, files: wire }) };
}

/** Version 1 of `alpha` with these skills, listed in this order, installed and then edited by the member in skill `a`. */
async function heldAlpha(skills = ["a", "b", "c"]) {
  const context = await fixture();
  const v1 = alphaSkills(1, ...skills);
  panel.queue("team-catalog-list", v1.list);
  panel.queue("team-catalog-get", v1.get);
  await context.catalog.sync();
  const plugin = join(context.home, ".agent-memory", "plugins", "alpha");
  const edited = join(plugin, "skills", "a", "SKILL.md");
  await writeFile(edited, "my edit");
  /** One sync against this server version, which the recorded version 1 is read next to. */
  const syncTo = async (next: ReturnType<typeof alphaSkills>) => {
    panel.queue("team-catalog-list", next.list);
    panel.queue("team-catalog-get", next.get);
    panel.queue("team-catalog-history-get", v1.history);
    return (await context.catalog.syncOnce()).issues;
  };
  return { ...context, v1, plugin, edited, syncTo };
}

const removalHeld = (...removedSkills: string[]) => ({ kind: "plugin", name: "alpha", teamId: "team-a", code: "removal_held", removedSkills });

const CACHED = "scripts/__pycache__/helper.cpython-313.pyc";

/** One version of `alpha` with these skill and cache file texts, with the answers the fake panel gives for it. */
function alphaScripts(version: number, skill: string, cached?: string) {
  const files = [MANIFEST, textFile("SKILL.md", skill), textFile("scripts/helper.py", "V = 1\n"), ...(cached === undefined ? [] : [textFile(CACHED, cached)])];
  const item = summary(files.map((file) => file.prepared), { kind: "plugin", name: "alpha", team_id: "team-a", version });
  return { item, list: envelope({ items: [item] }), get: envelope({ item, files: files.map((file) => file.wire) }) };
}

/** `first` installed, then one sync per call against the version given. */
async function installedAlpha(first: ReturnType<typeof alphaScripts>) {
  const context = await fixture();
  const plugin = join(context.home, ".agent-memory", "plugins", "alpha");
  const sync = async (next: ReturnType<typeof alphaScripts>) => {
    panel.queue("team-catalog-list", next.list);
    panel.queue("team-catalog-get", next.get);
    const before = panel.count("team-catalog-get");
    await context.catalog.sync();
    return panel.count("team-catalog-get") - before;
  };
  await sync(first);
  const write = async (path: string, text: string) => {
    await mkdir(join(plugin, path, ".."), { recursive: true });
    await writeFile(join(plugin, path), text);
  };
  const record = async () => (await context.store.readManaged())!.catalogItems[0]!;
  const trusted = async () => {
    const row = await record();
    return installedTreeMatches(plugin, "plugin", { diskHash: row.diskHash!, contentHash: row.contentHash }, "darwin");
  };
  const listing = async () => (await readdir(plugin, { recursive: true })).sort();
  return { ...context, plugin, sync, write, record, trusted, listing };
}

describe("team catalog sync and the files that Python generates", () => {
  it("repairs a copy that differs only by such files with one download", async () => {
    const v1 = alphaScripts(1, "v1");
    const { sync, write, record, trusted, listing } = await installedAlpha(v1);
    const exact = await listing();
    await write(CACHED, "generated");
    await write("scripts/__pycache__/notes.md", "generated");
    expect(await sync(v1)).toBe(1);
    expect(await listing()).toEqual(exact);
    expect(await trusted()).toBe(true);
    expect((await record()).version).toBe(1);
    expect(await sync(v1)).toBe(0);
  });

  it("keeps an edit that was made beside such files", async () => {
    const v1 = alphaScripts(1, "v1");
    const { plugin, sync, write } = await installedAlpha(v1);
    await write(CACHED, "generated");
    await write("SKILL.md", "mine");
    // One read, for the team version that the tools run while the folder is edited.
    expect(await sync(v1)).toBe(1);
    expect(await readFile(join(plugin, "SKILL.md"), "utf8")).toBe("mine");
    expect(await readFile(join(plugin, CACHED), "utf8")).toBe("generated");
  });

  it("records a version that only drops such files without a press, and the next sync makes the folder exact", async () => {
    const { sync, write, record, trusted, listing } = await installedAlpha(alphaScripts(1, "v1", "packed"));
    await write(CACHED, "generated");
    const v2 = alphaScripts(2, "v1");
    await sync(v2);
    expect(await record()).toMatchObject({ version: 2, contentHash: v2.item.content_hash });
    expect(await trusted()).toBe(false);
    expect(await sync(v2)).toBe(1);
    expect(await trusted()).toBe(true);
    expect(await listing()).not.toContain(CACHED);
  });

  it("keeps the copy when the version that drops such files has other changes too", async () => {
    const { plugin, sync, write, record } = await installedAlpha(alphaScripts(1, "v1", "packed"));
    await write(CACHED, "generated");
    await sync(alphaScripts(2, "v2"));
    expect((await record()).version).toBe(1);
    expect(await readFile(join(plugin, "SKILL.md"), "utf8")).toBe("v1");
  });

  it("does not trust a copy with a changed or an extra file of this kind", async () => {
    const { write, trusted } = await installedAlpha(alphaScripts(1, "v1", "packed"));
    expect(await trusted()).toBe(true);
    await write(CACHED, "generated");
    expect(await trusted()).toBe(false);
    await write(CACHED, "packed");
    await write("scripts/extra.pyc", "generated");
    expect(await trusted()).toBe(false);
  });
});

describe("the team version held while a member edits", () => {
  const held = (home: string) => join(home, ".agent-memory", "team-versions", "plugins", "alpha");

  /** A package with a script, installed and then edited, with the syncs of one platform. */
  async function edited(platform: NodeJS.Platform) {
    const { home, store, paths } = await fixture();
    const files = [MANIFEST, textFile("SKILL.md", "team"), textFile("scripts/run.sh", "echo hi", true)];
    const item = summary(files.map((file) => file.prepared), { kind: "plugin", name: "alpha", team_id: "team-a" });
    panel.always("team-catalog-list", envelope({ items: [item] }));
    panel.always("team-catalog-get", envelope({ item, files: files.map((file) => file.wire) }));
    const catalog = createTeamCatalogSync({
      store,
      paths,
      api: createInventoryApi({ signal: lifetime.signal }),
      readSettings: async () => ({ origin: panel.origin, deviceName: "laptop", instanceId: "inst-1" }),
      platform,
    });
    await catalog.sync();
    const skill = join(home, ".agent-memory", "plugins", "alpha", "SKILL.md");
    await writeFile(skill, "mine");
    await catalog.sync();
    return { home, store, catalog, skill, item };
  }

  it.each(["darwin", "win32"] as const)("is made once for an edited copy with an executable file, on %s", async (platform) => {
    const { home, store, catalog, skill, item } = await edited(platform);

    await catalog.sync();

    expect(panel.count("team-catalog-get")).toBe(2);
    expect(await readFile(join(held(home), "SKILL.md"), "utf8")).toBe("team");
    expect(await readFile(skill, "utf8")).toBe("mine");
    expect((await store.readManaged())!.catalogItems[0]!.held).toEqual({ version: 1, contentHash: item.content_hash, diskHash: expect.any(String), executables: ["scripts/run.sh"] });
  });

  it("goes when the member closes the edit while the list cannot be read", async () => {
    const { home, store, catalog, skill } = await edited("darwin");
    await writeFile(skill, "team");
    panel.always("team-catalog-list", { status: 500, body: {} });

    await catalog.sync();

    expect(await stat(held(home)).then(() => true, () => false)).toBe(false);
    expect((await store.readManaged())!.catalogItems[0]!.held).toBeUndefined();
    expect(await readFile(skill, "utf8")).toBe("team");
  });
});

describe("an update of an installed plugin that the member saves into at the moment of the swap", () => {
  it("keeps the folder of the member with every save and deletion of both sides", async () => {
    const { plugin, sync, write, record } = await installedAlpha(alphaScripts(1, "v1"));
    let swapped = false;
    fsHook.rename = async (real, from, to) => {
      if (from === plugin && to.endsWith(".old")) await write("SKILL.md", "saved before the swap");
      await real.rename(from, to);
      if (!swapped && to === plugin) {
        swapped = true;
        await write("notes.md", "saved after the swap");
        await rm(join(plugin, "scripts", "helper.py"));
      }
    };
    await sync(alphaScripts(2, "v2"));
    expect(await readFile(join(plugin, "SKILL.md"), "utf8")).toBe("saved before the swap");
    expect(await readFile(join(plugin, "notes.md"), "utf8")).toBe("saved after the swap");
    await expect(readFile(join(plugin, "scripts", "helper.py"))).rejects.toThrow();
    expect((await record()).version).toBe(1);
    expect(await readdir(join(plugin, ".."))).toEqual(["alpha"]);
  });
});

describe("a save that an editor ends while an update puts the old folder back", () => {
  it.each(["removes the file first", "uses a temporary file"] as const)("is in the folder when the editor %s", async (way) => {
    const { plugin, sync, write } = await installedAlpha(alphaScripts(1, "v1"));
    const temp = join(plugin, "SKILL.md.swp");
    let done: Promise<unknown> = Promise.resolve();
    let newer = "";
    fsHook.rename = async (real, from, to) => {
      if (from === plugin && to.endsWith(".old")) await write("notes.md", "saved before");
      await real.rename(from, to);
      if (from === plugin && to.endsWith(".new")) {
        newer = to;
        if (way === "removes the file first") await rm(join(newer, "SKILL.md"));
      }
      if (way === "uses a temporary file" && to === plugin && !from.endsWith(".old") && !newer) await write("SKILL.md.swp", "newest");
      if (way === "uses a temporary file" && newer && from === join(newer, "SKILL.md.swp")) await real.rename(temp, join(plugin, "SKILL.md"));
      if (way === "removes the file first" && to === plugin && from.endsWith(".old"))
        done = new Promise((resolve) => setTimeout(() => resolve(write("SKILL.md", "newest")), 300));
    };
    await sync(alphaScripts(2, "v2"));
    await done;
    expect(await readFile(join(plugin, "SKILL.md"), "utf8")).toBe("newest");
    expect(await readFile(join(plugin, "notes.md"), "utf8")).toBe("saved before");
  });
});

describe("a folder that goes back keeps what was saved in the new folder meanwhile", () => {
  const OLD = { "plugin.json": "{}", "a.md": "a", "b.md": "b", "skills/s/SKILL.md": "s" };
  const NEW = [
    textFile("plugin.json", "{}").prepared,
    textFile("a.md", "a of the new version").prepared,
    textFile("b.md", "b").prepared,
    textFile("skills/s/SKILL.md", "s").prepared,
  ];

  interface Steps {
    /** A save just before the new folder takes the place of the old one. */
    beforeSwap?: () => Promise<unknown>;
    /** A save just after it. */
    afterSwap?: () => Promise<unknown>;
    /** The new folder has its hidden name `newer` and the old one is not back yet. */
    between?: (newer: string) => Promise<unknown>;
    /** The old folder is in its place again. */
    afterBack?: (newer: string) => Promise<unknown>;
    /** The app moves a file of the new folder into the old one: runs after it. */
    afterTake?: (from: string) => Promise<unknown>;
  }

  /** The old folder of a member, replaced by `NEW`, where `steps` change the folders and the old one has to go back. */
  async function swap(steps: Steps, options: Parameters<typeof installTree>[4] = {}) {
    const root = join(tmp, "plugins");
    const dest = join(root, "pack");
    const at = (path: string) => join(dest, path);
    for (const [path, text] of Object.entries(OLD)) {
      await mkdir(join(at(path), ".."), { recursive: true });
      await writeFile(at(path), text);
    }
    let newer = "";
    fsHook.rename = async (real, from, to) => {
      if (from === dest && to.endsWith(".old")) await steps.beforeSwap?.();
      if (from === dest && to.endsWith(".new")) newer = to;
      if (to === dest && from.endsWith(".old")) await steps.between?.(newer);
      await real.rename(from, to);
      if (to === dest && !from.endsWith(".old")) await steps.afterSwap?.();
      if (to === dest && from.endsWith(".old")) await steps.afterBack?.(newer);
      if (newer && from.startsWith(`${newer}${sep}`)) await steps.afterTake?.(from);
    };
    const run = () => installTree(dest, NEW, async () => "changed", async () => true, options);
    const read = (path: string) => readFile(at(path), "utf8").catch(() => null);
    const beside = async () => (await readdir(root)).filter((name) => name !== "pack").sort();
    return { dest, at, run, read, beside, root };
  }

  /** Records the waits and does not sleep. */
  const noWait = () => {
    const waits: number[] = [];
    return { waits, wait: async (ms: number) => void waits.push(ms) };
  };

  it("has the newest save of each side, a new file and a new subfolder, and removes the new folder", async () => {
    const clock = noWait();
    const ctx = await swap(
      {
        beforeSwap: () => writeFile(ctx.at("a.md"), "saved before"),
        afterSwap: async () => {
          await writeFile(ctx.at("b.md"), "saved after");
          await writeFile(ctx.at("c.md"), "new file");
          await mkdir(ctx.at("skills/t"), { recursive: true });
          await writeFile(ctx.at("skills/t/SKILL.md"), "new folder");
        },
      },
      clock,
    );
    expect(await ctx.run()).toBe("changed");
    expect(await ctx.read("a.md")).toBe("saved before");
    expect(await ctx.read("b.md")).toBe("saved after");
    expect(await ctx.read("c.md")).toBe("new file");
    expect(await ctx.read("skills/t/SKILL.md")).toBe("new folder");
    expect(await ctx.read("skills/s/SKILL.md")).toBe("s");
    expect(await ctx.beside()).toEqual([]);
    expect(clock.waits).toEqual([]);
  });

  it("keeps the later of two saves of one file, on whichever side it was made", async () => {
    const ctx = await swap({
      beforeSwap: () => Promise.all([writeFile(ctx.at("a.md"), "first"), writeFile(ctx.at("b.md"), "first")]),
      afterSwap: () => Promise.all([writeFile(ctx.at("a.md"), "second"), writeFile(ctx.at("b.md"), "second")]),
      afterBack: () => writeFile(ctx.at("b.md"), "third"),
    });
    await ctx.run();
    expect(await ctx.read("a.md")).toBe("second");
    expect(await ctx.read("b.md")).toBe("third");
  });

  it("takes the files of a folder that was moved into the new folder, which are older than the save in the other one", async () => {
    const ctx = await swap({
      beforeSwap: async () => {
        await mkdir(join(tmp, "draft"));
        await writeFile(join(tmp, "draft", "SKILL.md"), "moved in");
        // Saved later than the draft was written, and before the swap.
        await writeFile(ctx.at("skills/s/SKILL.md"), "saved before");
      },
      afterSwap: async () => (await rm(ctx.at("skills/s"), { recursive: true }), rename(join(tmp, "draft"), ctx.at("skills/s"))),
    });
    await ctx.run();
    expect(await ctx.read("skills/s/SKILL.md")).toBe("moved in");
  });

  it.each([
    ["just after the swap", (ctx: () => string) => ({ afterSwap: () => rm(join(ctx(), "b.md")) })],
    ["directly before the old folder is back", () => ({ between: (newer: string) => rm(join(newer, "b.md")) })],
  ] as const)("deletes a file that was deleted %s, and keeps a save made before the swap", async (_label, steps) => {
    const clock = noWait();
    const dest = () => join(tmp, "plugins", "pack");
    const ctx = await swap({ beforeSwap: () => writeFile(ctx.at("a.md"), "saved before"), ...steps(dest) }, clock);
    await ctx.run();
    expect(await ctx.read("b.md")).toBeNull();
    expect(await ctx.read("a.md")).toBe("saved before");
    expect(await ctx.beside()).toEqual([]);
    expect(clock.waits).toEqual([1000]);
  });

  it("does not take a file that cannot be read as deleted, and keeps the new folder", async () => {
    const ctx = await swap({ afterSwap: () => chmod(ctx.at("b.md"), 0) }, noWait());
    await ctx.run();
    expect(await ctx.read("b.md")).toBe("b");
    expect(await ctx.beside()).toHaveLength(1);
  });

  it("does not take the files of a folder that cannot be listed as deleted", async () => {
    let locked = "";
    const ctx = await swap({ between: async (newer) => ((locked = join(newer, "skills", "s")), chmod(locked, 0)) }, noWait());
    await ctx.run();
    expect(await ctx.read("skills/s/SKILL.md")).toBe("s");
    await chmod(locked, 0o755);
  });

  it("takes a later write into the new folder over an earlier save in the folder that went back", async () => {
    const ctx = await swap({
      afterBack: async (newer) => {
        await writeFile(ctx.at("b.md"), "earlier");
        await writeFile(join(newer, "b.md"), "later");
      },
    });
    await ctx.run();
    expect(await ctx.read("b.md")).toBe("later");
  });

  describe("nothing is written or deleted through a link in the folder that goes back", () => {
    const outside = () => join(tmp, "repository");
    /** The member made `at` a link to a folder of theirs, which holds the same file. */
    const linkAway = async (at: string, file: string) => {
      await mkdir(join(outside(), file, ".."), { recursive: true });
      await writeFile(join(outside(), file), "in the repository");
      await rm(at, { recursive: true });
      await symlink(outside(), at, "junction");
    };
    const changes = [
      ["a change of the new folder", (path: string) => writeFile(path, "changed")],
      ["a deletion in the new folder", (path: string) => rm(path)],
    ] as const;

    it.each(changes)("below a linked folder: %s", async (_label, change) => {
      const ctx = await swap(
        { beforeSwap: () => linkAway(ctx.at("skills"), "s/SKILL.md"), afterSwap: () => change(ctx.at("skills/s/SKILL.md")) },
        noWait(),
      );
      await ctx.run();
      expect(await readFile(join(outside(), "s", "SKILL.md"), "utf8")).toBe("in the repository");
      expect(await ctx.beside()).toHaveLength(1);
    });

    it.each(changes)("when the plugin folder is a link: %s", async (_label, change) => {
      const ctx = await swap({ beforeSwap: () => linkAway(ctx.dest, "b.md"), afterSwap: () => change(ctx.at("b.md")) }, noWait());
      await ctx.run();
      expect(await readFile(join(outside(), "b.md"), "utf8")).toBe("in the repository");
      expect(await ctx.beside()).toHaveLength(1);
    });

    // A link to a file needs rights on win32 that a test does not have.
    describe.skipIf(process.platform === "win32")("at the path of the file itself", () => {
      const mine = () => join(outside(), "a.md");
      const linkFile = async (at: string) => {
        await mkdir(outside(), { recursive: true });
        await writeFile(mine(), "in the repository");
        await rm(at, { force: true });
        await symlink(mine(), at);
      };

      it.each(changes)("keeps the link, its target and the new folder after %s", async (_label, change) => {
        const ctx = await swap({ beforeSwap: () => linkFile(ctx.at("a.md")), afterSwap: () => change(ctx.at("a.md")) }, noWait());
        await ctx.run();
        expect(await readlink(ctx.at("a.md"))).toBe(mine());
        expect(await readFile(mine(), "utf8")).toBe("in the repository");
        const [left] = await ctx.beside();
        const kept = await readFile(join(ctx.root, left!, "a.md"), "utf8").catch(() => null);
        expect(kept).toBe(_label === "a deletion in the new folder" ? null : "changed");
        expect(await readFile(join(ctx.root, left!, "b.md"), "utf8")).toBe("b");
      });

      it("moves a link that the member made in the new folder as a link", async () => {
        const ctx = await swap({ afterSwap: async () => (await linkFile(ctx.at("b.md")), symlink(mine(), ctx.at("c.md"))) });
        await ctx.run();
        expect([await readlink(ctx.at("b.md")), await readlink(ctx.at("c.md"))]).toEqual([mine(), mine()]);
        expect(await readFile(mine(), "utf8")).toBe("in the repository");
        expect(await ctx.beside()).toEqual([]);
      });
    });
  });

  it("does not take a file as deleted when the new folder reaches it through a link", async () => {
    const ctx = await swap(
      {
        afterSwap: async () => {
          await mkdir(join(tmp, "empty", "s"), { recursive: true });
          await rm(ctx.at("skills"), { recursive: true });
          await symlink(join(tmp, "empty"), ctx.at("skills"), "junction");
        },
      },
      noWait(),
    );
    await ctx.run();
    expect(await ctx.read("skills/s/SKILL.md")).toBe("s");
    expect(await ctx.beside()).toHaveLength(1);
  });

  it("keeps the new folder when a file cannot be moved, and moves the others", async () => {
    const ctx = await swap({
      afterSwap: () => Promise.all([writeFile(ctx.at("a.md"), "stays behind"), writeFile(ctx.at("c.md"), "moves")]),
    });
    const held = fsHook.rename!;
    fsHook.rename = async (real, from, to) => {
      if (from.endsWith(`.new${sep}a.md`)) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return held(real, from, to);
    };
    await ctx.run();
    expect(await ctx.read("c.md")).toBe("moves");
    const [left] = await ctx.beside();
    expect(await readFile(join(ctx.root, left!, "a.md"), "utf8")).toBe("stays behind");
    expect(logs.join("\n")).toContain("new folder");
  });

  // An editor that removes a file and writes it again under the same name, 300 ms later.
  const late = (write: () => Promise<unknown>) => () => void setTimeout(() => void write(), 300);

  it("keeps a file that an editor removed and writes again while the old folder goes back", async () => {
    let done: Promise<unknown> = Promise.resolve();
    const ctx = await swap({
      between: (newer) => rm(join(newer, "b.md")),
      afterBack: async () => {
        done = new Promise((resolve) => setTimeout(() => resolve(writeFile(ctx.at("b.md"), "newest")), 300));
      },
    });
    await ctx.run();
    await done;
    expect(await ctx.read("b.md")).toBe("newest");
    expect(await ctx.beside()).toEqual([]);
  });

  it("moves the temporary file of a save that began before, so the editor can still rename it", async () => {
    const ctx = await swap({
      afterSwap: () => writeFile(ctx.at(".b.md.swp"), "newest"),
      afterTake: async () => {
        await rename(ctx.at(".b.md.swp"), ctx.at("b.md"));
      },
    });
    await ctx.run();
    expect(await ctx.read("b.md")).toBe("newest");
    expect(await ctx.read(".b.md.swp")).toBeNull();
  });

  it("keeps a save that ended with a temporary file before the old folder went back", async () => {
    const ctx = await swap({
      afterSwap: async () => {
        await writeFile(ctx.at(".b.md.swp"), "newest");
        await rename(ctx.at(".b.md.swp"), ctx.at("b.md"));
      },
    });
    await ctx.run();
    expect(await ctx.read("b.md")).toBe("newest");
  });

  it("takes a save that reaches the new folder while the app waits", async () => {
    let newer = "";
    const ctx = await swap(
      { between: async (path) => ((newer = path), rm(join(path, "b.md"))) },
      { wait: () => writeFile(join(newer, "a.md"), "late save") },
    );
    await ctx.run();
    expect(await ctx.read("a.md")).toBe("late save");
    expect(await ctx.read("b.md")).toBeNull();
  });

  it("has the whole old folder when the app stops in the wait, and loses no content", async () => {
    const ctx = await swap(
      { afterSwap: async () => (await rm(ctx.at("b.md")), writeFile(ctx.at("c.md"), "new file")) },
      {
        wait: async () => {
          throw new Error("stop");
        },
      },
    );
    await ctx.run();
    expect(await ctx.read("b.md")).toBe("b");
    expect(await ctx.read("c.md")).toBe("new file");
    expect(await ctx.beside()).toHaveLength(1);
  });

  it("hands the new folder to the caller after the changes moved over", async () => {
    let seen: Record<string, string> = {};
    const ctx = await swap(
      { afterSwap: () => writeFile(ctx.at("c.md"), "new file") },
      {
        keepNew: async (path) => {
          seen = { a: await readFile(join(path, "a.md"), "utf8") };
          await rename(path, join(tmp, "kept-new"));
        },
      },
    );
    await ctx.run();
    expect(seen).toEqual({ a: "a of the new version" });
    expect(await ctx.read("c.md")).toBe("new file");
    expect(await ctx.beside()).toEqual([]);
  });

  it("keeps a save made in the old folder after the swap over an older one of the new folder", async () => {
    let aside = "";
    const ctx = await swap({
      afterSwap: async () => {
        await writeFile(ctx.at("b.md"), "older");
        const name = (await readdir(ctx.root)).find((entry) => entry.endsWith(".old"))!;
        aside = join(ctx.root, name);
      },
      // A program that still holds the old folder writes into it before it goes back.
      between: () => writeFile(join(aside, "b.md"), "newer"),
    });
    await ctx.run();
    expect(await ctx.read("b.md")).toBe("newer");
  });
});

describe("team catalog sync", () => {
  it("installs a plugin, ignores a skill item, reconciles, skips an unchanged hash, and keeps a manual skill", async () => {
    const { home, store, catalog, managed, calls } = await fixture();
    const manual = join(home, ".agent-memory", "skills", "manual");
    await mkdir(manual, { recursive: true });
    await writeFile(join(manual, "SKILL.md"), "manual-body");
    const skillFiles = [textFile("SKILL.md", "alpha-body")];
    const pluginFiles = [
      textFile(".claude-plugin/plugin.json", JSON.stringify({ name: "pack" })),
      textFile(".cursor-plugin/plugin.json", JSON.stringify({ name: "pack" })),
      textFile("skills/pack-skill/SKILL.md", "pack-body"),
      textFile("scripts/run.sh", "echo hi", true),
    ];
    const skill = summary(
      skillFiles.map((file) => file.prepared),
      { kind: "skill", name: "alpha", team_id: "team-a", item_id: "skill-alpha" },
    );
    const plugin = summary(
      pluginFiles.map((file) => file.prepared),
      { kind: "plugin", name: "pack", team_id: "team-a", item_id: "plugin-pack" },
    );
    const manualItem = summary([textFile("SKILL.md", "replaced-manual").prepared], {
      kind: "skill",
      name: "manual",
      team_id: "team-a",
      item_id: "skill-manual",
    });
    panel.queue("team-catalog-list", envelope({ items: [skill, plugin, manualItem] }));
    panel.queue("team-catalog-get", envelope({ item: plugin, files: pluginFiles.map((file) => file.wire) }));
    expect((await catalog.syncOnce()).issues).toEqual([]);
    // The team catalog holds plugins only: a skill item is never downloaded.
    expect(panel.count("team-catalog-get")).toBe(1);
    expect(await stat(join(home, ".agent-memory", "skills", "alpha")).then(() => true, () => false)).toBe(false);
    expect(await readFile(join(manual, "SKILL.md"), "utf8")).toBe("manual-body");
    const script = await stat(join(home, ".agent-memory", "plugins", "pack", "scripts", "run.sh"));
    expect(script.isSymbolicLink()).toBe(false);
    // Windows keeps no POSIX mode bits.
    if (process.platform !== "win32") expect(script.mode & 0o777).toBe(0o755);
    const owned = await store.readManaged();
    expect(owned?.catalogItems.map((item) => item.name)).toEqual(["pack"]);
    expect(owned?.catalogItems[0]?.contentHash).toBe(plugin.content_hash);

    await managed.reconcile();
    expect(await readlink(join(home, ".claude", "skills", "pack"))).toBe(await realpath(join(home, ".agent-memory", "plugins", "pack")));
    expect(await readFile(join(home, ".cursor", "plugins", "local", "pack", "skills", "pack-skill", "SKILL.md"), "utf8")).toBe("pack-body");
    expect(calls.some((argv) => argv[0] === "plugin" && argv[1] === "install")).toBe(true);
    expect((await store.readManaged())?.catalogItems).toEqual(owned?.catalogItems);

    const gets = panel.count("team-catalog-get");
    panel.queue("team-catalog-list", envelope({ items: [skill, plugin, manualItem] }));
    await catalog.sync();
    expect(panel.count("team-catalog-get")).toBe(gets);

    panel.queue("team-catalog-list", envelope({ items: [] }));
    await catalog.sync();
    await managed.reconcile();
    expect(await stat(join(home, ".agent-memory", "plugins", "pack")).then(() => true, () => false)).toBe(false);
    expect(await readFile(join(manual, "SKILL.md"), "utf8")).toBe("manual-body");
    expect(await readlink(join(home, ".claude", "skills", "pack")).then(() => true, () => false)).toBe(false);
    const list = panel.requests.find((request) => request.route === "team-catalog-list");
    expect(list?.headers["x-tdai-user-key"]).toBe(SECRET_KEY);
    expect(list?.headers["x-tdai-service-id"]).toBe("inst-1");
    expect(list?.body.user_key).toBe(SECRET_KEY);
    expect(JSON.stringify(logs)).not.toContain(SECRET_KEY);
    expect(JSON.stringify(logs)).not.toContain(home);
  });

  it("removes a team skill installed earlier, edited or not, keeps no backup, and reconcile then removes the links", async () => {
    const { home, codexHome, store, catalog, managed } = await fixture();
    const record = (name: string, body: string) => {
      const files = [textFile("SKILL.md", body)];
      const item = summary(files.map((file) => file.prepared), { kind: "skill", name, team_id: "team-a" });
      const prepared = files.map((file) => file.prepared);
      return { item, row: { kind: "skill" as const, name, teamId: "team-a", itemId: item.item_id, version: 1, contentHash: item.content_hash, diskHash: hashDiskTree(prepared) } };
    };
    // What an earlier version left behind: the skill folders, their records, and their links.
    const alpha = record("alpha", "alpha-body");
    const beta = record("beta", "beta-body");
    for (const [name, body] of [["alpha", "alpha-body"], ["beta", "beta-body"]] as const) {
      await mkdir(join(home, ".agent-memory", "skills", name), { recursive: true });
      await writeFile(join(home, ".agent-memory", "skills", name, "SKILL.md"), body);
    }
    await store.writeManaged({ version: 1, symlinks: [], agyPlugins: [], cursorPlugins: [], claudePlugins: [], codexPlugins: [], catalogItems: [alpha.row, beta.row] });
    await managed.reconcile();
    const links = [join(home, ".claude", "skills", "alpha"), join(codexHome, "skills", "alpha"), join(home, ".cursor", "skills", "alpha")];
    for (const link of links) expect(await readlink(link)).toBe(await realpath(join(home, ".agent-memory", "skills", "alpha")));
    // The user edited beta after the install.
    await writeFile(join(home, ".agent-memory", "skills", "beta", "SKILL.md"), "beta, my edits");

    panel.queue("team-catalog-list", envelope({ items: [alpha.item, beta.item] }));
    await catalog.sync();
    expect(panel.count("team-catalog-get")).toBe(0);
    expect(await stat(join(home, ".agent-memory", "skills", "alpha")).then(() => true, () => false)).toBe(false);
    expect(await stat(join(home, ".agent-memory", "skills", "beta")).then(() => true, () => false)).toBe(false);
    expect(await stat(join(home, ".agent-memory", "backups")).then(() => true, () => false)).toBe(false);
    expect((await store.readManaged())?.catalogItems).toEqual([]);
    await managed.reconcile();
    for (const link of links) expect(await readlink(link).then(() => true, () => false)).toBe(false);
  });

  it.each([
    { left: ["a", "c"], removed: ["b"] },
    { left: ["new"], removed: ["a", "b", "c"] },
  ])("names the skills $removed that a held copy keeps and the server version no longer has", async ({ left, removed }) => {
    const { plugin, edited, syncTo, store } = await heldAlpha();
    const record = (await store.readManaged())!.catalogItems[0]!;

    expect(await syncTo(alphaSkills(2, ...left))).toEqual([removalHeld(...removed)]);

    // The read of the two file lists touches nothing on this machine.
    expect(await readFile(edited, "utf8")).toBe("my edit");
    expect(await readdir(join(plugin, "skills"))).toEqual(["a", "b", "c"]);
    expect((await store.readManaged())!.catalogItems).toEqual([{ ...record, held: expect.objectContaining({ version: 2 }) }]);
    expect(panel.requests.filter((request) => request.route === "team-catalog-history-get").map((request) => request.body.version)).toEqual([1]);
  });

  it("reports the removed skills in name order, whatever order the server lists the files in", async () => {
    const { syncTo } = await heldAlpha(["c", "a", "b"]);
    expect(await syncTo(alphaSkills(2, "new"))).toEqual([removalHeld("a", "b", "c")]);
  });

  it("reads the two file lists once per pair of versions, and again after a failed read", async () => {
    const { catalog, v1 } = await heldAlpha();
    const v2 = alphaSkills(2, "a", "c");
    const v3 = alphaSkills(3, "a");
    /** One sync against this server version: its issues and how many of the two reads it made. */
    const syncTo = async (next: ReturnType<typeof alphaSkills>, history?: { status?: number; body: unknown }) => {
      const reads = () => panel.count("team-catalog-get") + panel.count("team-catalog-history-get");
      const before = reads();
      panel.queue("team-catalog-list", next.list);
      if (history) {
        panel.queue("team-catalog-get", next.get);
        panel.queue("team-catalog-history-get", history);
      }
      const { issues } = await catalog.syncOnce();
      return { issues, reads: reads() - before };
    };

    expect(await syncTo(v2, { status: 500, body: {} })).toEqual({ issues: [], reads: 2 });
    expect(await syncTo(v2, v1.history)).toEqual({ issues: [removalHeld("b")], reads: 2 });
    expect(await syncTo(v2)).toEqual({ issues: [removalHeld("b")], reads: 0 });
    expect(await syncTo(v3, v1.history)).toEqual({ issues: [removalHeld("b", "c")], reads: 2 });
    expect(await syncTo(v3)).toEqual({ issues: [removalHeld("b", "c")], reads: 0 });
    // Only the last pair of versions of a plugin is kept, so an older pair is read again.
    expect(await syncTo(v2, v1.history)).toEqual({ issues: [removalHeld("b")], reads: 2 });
  });

  it("reports nothing for a held copy when the newer version removes no skill", async () => {
    const { syncTo } = await heldAlpha();
    expect(await syncTo(alphaSkills(2, "a", "b", "c", "d"))).toEqual([]);
  });

  it.each(["team-catalog-get", "team-catalog-history-get"] as const)("names no removed skill and keeps the edited copy when %s fails", async (route) => {
    const { edited, catalog, v1 } = await heldAlpha();
    const next = alphaSkills(2, "a");
    panel.queue("team-catalog-list", next.list);
    panel.queue("team-catalog-get", route === "team-catalog-get" ? { status: 500, body: {} } : next.get);
    panel.queue("team-catalog-history-get", route === "team-catalog-history-get" ? { status: 500, body: {} } : v1.history);

    // Without the package the tools cannot get the newest version, which is said.
    const failed = route === "team-catalog-get" ? [{ kind: "plugin", name: "alpha", teamId: "team-a", code: "download_failed" }] : [];
    expect((await catalog.syncOnce()).issues).toEqual(failed);
    expect(await readFile(edited, "utf8")).toBe("my edit");
  });

  it("stops reporting the removal once the member drops the edit, and applies the version", async () => {
    const { plugin, edited, syncTo, catalog } = await heldAlpha();
    const next = alphaSkills(2, "a", "c");
    expect(await syncTo(next)).toEqual([removalHeld("b")]);

    await writeFile(edited, "body of a");
    panel.queue("team-catalog-list", next.list);
    panel.queue("team-catalog-get", next.get);

    expect((await catalog.syncOnce()).issues).toEqual([]);
    expect((await readdir(join(plugin, "skills"))).sort()).toEqual(["a", "c"]);
  });

  it("stops reporting the removal once the copy equals the server version", async () => {
    const { plugin, edited, syncTo, catalog, store } = await heldAlpha();
    const next = alphaSkills(2, "a", "c");
    expect(await syncTo(next)).toEqual([removalHeld("b")]);

    await writeFile(edited, "body of a");
    await rm(join(plugin, "skills", "b"), { recursive: true });
    panel.queue("team-catalog-list", next.list);

    expect((await catalog.syncOnce()).issues).toEqual([]);
    expect((await store.readManaged())!.catalogItems[0]).toMatchObject({ version: 2 });
  });

  it("keeps a recorded team copy that was edited, whatever version the server has", async () => {
    const { home, store, catalog } = await fixture();
    const v1 = alphaVersion("v1");
    const v2 = alphaVersion("v2", 2);
    panel.queue("team-catalog-list", v1.list);
    panel.queue("team-catalog-get", v1.get);
    await catalog.sync();
    const skill = join(home, ".agent-memory", "plugins", "alpha", "SKILL.md");
    await writeFile(skill, "v1 with my edits");
    const record = (await store.readManaged())!.catalogItems[0]!;

    // Same version: the team version is read once for the tools, and nothing is reported.
    panel.queue("team-catalog-list", v1.list);
    panel.queue("team-catalog-get", v1.get);
    expect((await catalog.syncOnce()).issues).toEqual([]);
    // Newer version: the edit stays, the record still names the version the edit started from.
    panel.queue("team-catalog-list", v2.list);
    panel.queue("team-catalog-get", v2.get);
    expect((await catalog.syncOnce()).issues).toEqual([]);
    // One read of the newer version serves the held copy and the names of removed skills.
    expect(panel.count("team-catalog-get")).toBe(3);
    expect(await readFile(skill, "utf8")).toBe("v1 with my edits");
    expect((await store.readManaged())!.catalogItems).toEqual([{ ...record, held: expect.objectContaining({ version: 2 }) }]);
    // The kept record gives the edited folder no team rights.
    expect(await installedTreeMatches(join(home, ".agent-memory", "plugins", "alpha"), "plugin", { diskHash: record.diskHash!, contentHash: record.contentHash }, "darwin")).toBe(false);
    expect(await stat(join(home, ".agent-memory", "backups")).then(() => true, () => false)).toBe(false);
  });

  it("takes over a copy that already equals the new server version without writing it", async () => {
    const { home, store, catalog } = await fixture();
    const v1 = alphaVersion("v1");
    const v2 = alphaVersion("v2", 2);
    panel.queue("team-catalog-list", v1.list);
    panel.queue("team-catalog-get", v1.get);
    await catalog.sync();
    // The member's own request was approved: the folder holds exactly the new version.
    await writeFile(join(home, ".agent-memory", "plugins", "alpha", "SKILL.md"), "v2");
    panel.queue("team-catalog-list", v2.list);
    expect((await catalog.syncOnce()).issues).toEqual([]);
    expect(panel.count("team-catalog-get")).toBe(1);
    const record = (await store.readManaged())!.catalogItems[0]!;
    expect(record).toMatchObject({ version: 2, contentHash: v2.item.content_hash, updatedFrom: 1 });
    // The next pull finds an intact install and does nothing.
    panel.queue("team-catalog-list", v2.list);
    await catalog.sync();
    expect(panel.count("team-catalog-get")).toBe(1);
  });

  it("replaces an unchanged copy with a newer version and records the version it replaced", async () => {
    const { home, store, catalog } = await fixture();
    const v1 = alphaVersion("v1");
    const v2 = alphaVersion("v2", 2);
    panel.queue("team-catalog-list", v1.list, v2.list, v2.list);
    panel.queue("team-catalog-get", v1.get, v2.get);
    await catalog.sync();
    expect((await catalog.syncOnce()).issues).toEqual([]);
    expect(await readFile(join(home, ".agent-memory", "plugins", "alpha", "SKILL.md"), "utf8")).toBe("v2");
    expect((await store.readManaged())!.catalogItems[0]).toMatchObject({ version: 2, updatedFrom: 1 });
    // A pull that finds nothing to do keeps the line.
    await catalog.syncOnce();
    expect((await store.readManaged())!.catalogItems[0]).toMatchObject({ version: 2, updatedFrom: 1 });
    expect((await readdir(join(home, ".agent-memory", "plugins"))).sort()).toEqual(["alpha"]);
  });

  it("rejects a bad hash or an escaping path and keeps the previous directory", async () => {
    const { home, store, catalog } = await fixture();
    const files = [MANIFEST, textFile("SKILL.md", "safe-body")];
    const good = summary(files.map((file) => file.prepared), { kind: "plugin", name: "alpha", team_id: "team-a" });
    panel.queue("team-catalog-list", envelope({ items: [good] }));
    panel.queue("team-catalog-get", envelope({ item: good, files: files.map((file) => file.wire) }));
    await catalog.sync();
    const before = await store.readManaged();

    const lied = { ...good, content_hash: "ab".repeat(32), updated_at_ms: 50 };
    const escapedFiles = [MANIFEST, textFile("../outside.txt", "nope")];
    const escaped = summary(
      escapedFiles.map((file) => file.prepared),
      { kind: "plugin", name: "beta", team_id: "team-a", content_hash: "cd".repeat(32) },
    );
    panel.queue("team-catalog-list", envelope({ items: [lied, escaped] }));
    panel.queue(
      "team-catalog-get",
      envelope({ item: lied, files: files.map((file) => file.wire) }),
      envelope({ item: escaped, files: escapedFiles.map((file) => file.wire) }),
    );
    expect(await catalog.syncOnce()).toEqual({
      userId: "u1",
      listFailed: false,
      issues: [
        { kind: "plugin", name: "alpha", teamId: "team-a", code: "package_rejected" },
        { kind: "plugin", name: "beta", teamId: "team-a", code: "package_rejected" },
      ],
      stamp: expect.any(String),
    });
    expect(await readFile(join(home, ".agent-memory", "plugins", "alpha", "SKILL.md"), "utf8")).toBe("safe-body");
    expect((await store.readManaged())?.catalogItems).toEqual(before?.catalogItems);
    expect(await stat(join(home, ".agent-memory", "plugins", "beta")).then(() => true, () => false)).toBe(false);
    expect(await stat(join(home, ".agent-memory", "outside.txt")).then(() => true, () => false)).toBe(false);
    expect(JSON.stringify(logs)).not.toContain(SECRET_KEY);
    expect(JSON.stringify(logs)).not.toContain(home);
  });

  it("keeps installed directories when the catalog list fails or the user is signed out", async () => {
    const { home, store, catalog } = await fixture();
    const files = [MANIFEST, textFile("SKILL.md", "keep-body")];
    const good = summary(files.map((file) => file.prepared), { kind: "plugin", name: "alpha", team_id: "team-a" });
    panel.queue("team-catalog-list", envelope({ items: [good] }));
    panel.queue("team-catalog-get", envelope({ item: good, files: files.map((file) => file.wire) }));
    await catalog.sync();
    const before = await store.readManaged();
    panel.queue("team-catalog-list", { status: 500, body: { code: 50000 } });
    expect(await catalog.syncOnce()).toEqual({ userId: "u1", listFailed: true, issues: [] });
    expect(await readFile(join(home, ".agent-memory", "plugins", "alpha", "SKILL.md"), "utf8")).toBe("keep-body");
    expect(await store.readManaged()).toEqual(before);

    await store.deleteCredential();
    const lists = panel.count("team-catalog-list");
    // No usable session: nothing ran, so the pull names no account and no report is kept.
    expect(await catalog.syncOnce()).toEqual({ userId: null, listFailed: false, issues: [] });
    expect(panel.count("team-catalog-list")).toBe(lists);
    expect(await readFile(join(home, ".agent-memory", "plugins", "alpha", "SKILL.md"), "utf8")).toBe("keep-body");
    expect(JSON.stringify(logs)).not.toContain(SECRET_KEY);
  });

  it("removes a folder it did not create and installs the team copy, only after a good download", async () => {
    const { home, store, catalog } = await fixture();
    const taken = join(home, ".agent-memory", "plugins", "taken");
    await mkdir(taken, { recursive: true });
    await writeFile(join(taken, "mine.txt"), "user-copy");
    const files = [MANIFEST, textFile("SKILL.md", "team-body")];
    const item = summary(files.map((file) => file.prepared), { kind: "plugin", name: "taken", team_id: "team-a" });

    // A failed download leaves the user's folder where it is.
    panel.queue("team-catalog-list", envelope({ items: [item] }));
    panel.queue("team-catalog-get", { status: 500, body: { code: 50000 } });
    expect((await catalog.syncOnce()).issues).toEqual([{ kind: "plugin", name: "taken", teamId: "team-a", code: "download_failed" }]);
    expect(await readFile(join(taken, "mine.txt"), "utf8")).toBe("user-copy");

    panel.queue("team-catalog-list", envelope({ items: [item] }));
    panel.queue("team-catalog-get", envelope({ item, files: files.map((file) => file.wire) }));
    expect((await catalog.syncOnce()).issues).toEqual([{ kind: "plugin", name: "taken", teamId: "team-a", code: "replaced_local_copy" }]);
    expect(await readFile(join(taken, "SKILL.md"), "utf8")).toBe("team-body");
    expect(await stat(join(taken, "mine.txt")).then(() => true, () => false)).toBe(false);
    expect(await stat(join(home, ".agent-memory", "backups")).then(() => true, () => false)).toBe(false);
    expect((await store.readManaged())?.catalogItems.map((row) => row.name)).toEqual(["taken"]);
  });

  it("keeps the folder and says folder_taken when it cannot be removed", async () => {
    const { home, store, catalog } = await fixture();
    const taken = join(home, ".agent-memory", "plugins", "taken");
    await mkdir(taken, { recursive: true });
    await writeFile(join(taken, "mine.txt"), "user-copy");
    // The old folder cannot be deleted, so the team copy is not put in its place.
    fsHook.failAsideRemoval = true;
    const files = [MANIFEST, textFile("SKILL.md", "team-body")];
    const item = summary(files.map((file) => file.prepared), { kind: "plugin", name: "taken", team_id: "team-a" });
    panel.queue("team-catalog-list", envelope({ items: [item] }));
    panel.queue("team-catalog-get", envelope({ item, files: files.map((file) => file.wire) }));
    expect((await catalog.syncOnce()).issues).toEqual([{ kind: "plugin", name: "taken", teamId: "team-a", code: "folder_taken" }]);
    expect(await readFile(join(taken, "mine.txt"), "utf8")).toBe("user-copy");
    expect((await store.readManaged())?.catalogItems).toEqual([]);
  });

  it("keeps an edit made to the recorded copy while the new version was being written", async () => {
    const { home, store, catalog } = await fixture();
    const v1 = alphaVersion("v1");
    const v2 = alphaVersion("v2", 2);
    panel.queue("team-catalog-list", v1.list, v2.list);
    panel.queue("team-catalog-get", v1.get, v2.get);
    await catalog.sync();
    const installed = join(home, ".agent-memory", "plugins", "alpha", "SKILL.md");
    // The copy is intact when the pull starts and is edited while the new tree is staged.
    fsHook.onStaging = () => writeFile(installed, "v1 edited during the pull");
    expect((await catalog.syncOnce()).issues).toEqual([]);
    expect(await readFile(installed, "utf8")).toBe("v1 edited during the pull");
    expect((await store.readManaged())!.catalogItems[0]).toMatchObject({ version: 1 });
    expect((await readdir(join(home, ".agent-memory", "plugins"))).sort()).toEqual(["alpha"]);
  });

  it("replaces a folder that appeared at an empty destination while the team copy was being written, without a backup", async () => {
    const { home, catalog } = await fixture();
    const files = [MANIFEST, textFile("SKILL.md", "team-body")];
    const item = summary(files.map((file) => file.prepared), { kind: "plugin", name: "fresh", team_id: "team-a" });
    panel.queue("team-catalog-list", envelope({ items: [item] }));
    panel.queue("team-catalog-get", envelope({ item, files: files.map((file) => file.wire) }));
    const dest = join(home, ".agent-memory", "plugins", "fresh");
    fsHook.onStaging = async () => {
      await mkdir(dest, { recursive: true });
      await writeFile(join(dest, "mine.txt"), "appeared meanwhile");
    };
    expect((await catalog.syncOnce()).issues).toEqual([{ kind: "plugin", name: "fresh", teamId: "team-a", code: "replaced_local_copy" }]);
    expect(await readFile(join(dest, "SKILL.md"), "utf8")).toBe("team-body");
    expect(await stat(join(dest, "mine.txt")).then(() => true, () => false)).toBe(false);
    expect(await stat(join(home, ".agent-memory", "backups")).then(() => true, () => false)).toBe(false);
  });

  it("keeps the Claude Code and Codex plugin records through a pull", async () => {
    const { store, catalog } = await fixture();
    const provider = { pluginName: "pengi", contentHash: "a".repeat(64), treeHash: "b".repeat(64) };
    await store.writeManaged({ version: 1, symlinks: [], agyPlugins: [], cursorPlugins: [], claudePlugins: [provider], codexPlugins: [provider], catalogItems: [] });
    panel.queue("team-catalog-list", envelope({ items: [] }));
    await catalog.sync();
    const saved = await store.readManaged();
    expect(saved?.claudePlugins).toEqual([provider]);
    expect(saved?.codexPlugins).toEqual([provider]);
  });

  it("does not delete or replace through a linked catalog folder", async () => {
    const { home, store, catalog } = await fixture();
    const outside = join(tmp, "outside-skills");
    await mkdir(join(outside, "alpha"), { recursive: true });
    await writeFile(join(outside, "alpha", "SKILL.md"), "alpha-body");
    await mkdir(join(home, ".agent-memory"), { recursive: true });
    await symlink(outside, join(home, ".agent-memory", "skills"));
    const files = [textFile("SKILL.md", "alpha-body")];
    const skill = summary(files.map((file) => file.prepared), { kind: "skill", name: "alpha", team_id: "team-a" });
    const row = { kind: "skill" as const, name: "alpha", teamId: "team-a", itemId: skill.item_id, version: 1, contentHash: skill.content_hash, diskHash: hashDiskTree(files.map((file) => file.prepared)) };
    await store.writeManaged({ version: 1, symlinks: [], agyPlugins: [], cursorPlugins: [], claudePlugins: [], codexPlugins: [], catalogItems: [row], optedIn: [{ teamId: "team-a", name: "fresh" }] });
    panel.queue("team-catalog-list", envelope({ items: [] }));
    await catalog.sync();
    expect(await readFile(join(outside, "alpha", "SKILL.md"), "utf8")).toBe("alpha-body");
    expect((await store.readManaged())?.catalogItems).toEqual([row]);

    // Pre-linked ~/.agent-memory/plugins must also block replacement before downloading.
    const outsidePlugins = join(tmp, "outside-plugins");
    await mkdir(join(outsidePlugins, "fresh"), { recursive: true });
    await writeFile(join(outsidePlugins, "fresh", "mine.txt"), "keep-me");
    await symlink(outsidePlugins, join(home, ".agent-memory", "plugins"));
    const pluginFiles = [MANIFEST, textFile("SKILL.md", "team-body")];
    const pluginItem = summary(pluginFiles.map((file) => file.prepared), { kind: "plugin", name: "fresh", team_id: "team-a" });
    panel.queue("team-catalog-list", envelope({ items: [pluginItem] }));
    const res = await catalog.syncOnce();
    expect(res.issues).toEqual([{ kind: "plugin", name: "fresh", teamId: "team-a", code: "folder_taken" }]);
    expect(panel.count("team-catalog-get")).toBe(0);
    expect(await readFile(join(outsidePlugins, "fresh", "mine.txt"), "utf8")).toBe("keep-me");
  });

  /** The catalog folder `~/.agent-memory/plugins` is replaced by a link into a repository, keeping what it held. */
  async function linkCatalogIntoRepo(home: string): Promise<string> {
    const repo = join(tmp, "repo-plugins");
    await rename(join(home, ".agent-memory", "plugins"), repo);
    await symlink(repo, join(home, ".agent-memory", "plugins"));
    return repo;
  }

  it("checks the catalog folder again after the download and refuses when it became a link meanwhile", async () => {
    const { home, store, paths } = await fixture();
    const files = [MANIFEST, textFile("SKILL.md", "team-body")];
    const item = summary(files.map((file) => file.prepared), { kind: "plugin", name: "fresh", team_id: "team-a" });
    panel.queue("team-catalog-list", envelope({ items: [item] }));
    panel.queue("team-catalog-get", envelope({ item, files: files.map((file) => file.wire) }));
    const api = createInventoryApi({ signal: lifetime.signal });
    let repo = "";
    const catalog = createTeamCatalogSync({
      store,
      paths,
      // The folder is replaced while the package is being downloaded, after the first check.
      api: {
        listTeamCatalog: api.listTeamCatalog,
        getTeamCatalogItem: async (...args) => {
          repo = await linkCatalogIntoRepo(home);
          return api.getTeamCatalogItem(...args);
        },
        getTeamCatalogVersion: api.getTeamCatalogVersion,
      },
      readSettings: async () => ({ origin: panel.origin, deviceName: "laptop", instanceId: "inst-1" }),
    });
    expect((await catalog.syncOnce()).issues).toEqual([{ kind: "plugin", name: "fresh", teamId: "team-a", code: "folder_taken" }]);
    expect(await readdir(repo)).toEqual([]);
    expect((await store.readManaged())?.catalogItems).toEqual([]);
  });

  it("checks the catalog folder again right before the swap and leaves the repository unchanged", async () => {
    const { home, store, catalog } = await fixture();
    const files = [MANIFEST, textFile("zz-last.txt", "team-body")];
    const item = summary(files.map((file) => file.prepared), { kind: "plugin", name: "fresh", team_id: "team-a" });
    panel.queue("team-catalog-list", envelope({ items: [item] }));
    panel.queue("team-catalog-get", envelope({ item, files: files.map((file) => file.wire) }));
    await mkdir(join(home, ".agent-memory", "plugins", "mine"), { recursive: true });
    let repo = "";
    fsHook.afterStaged = async () => {
      repo = await linkCatalogIntoRepo(home);
    };
    expect((await catalog.syncOnce()).issues).toEqual([{ kind: "plugin", name: "fresh", teamId: "team-a", code: "folder_taken" }]);
    // Neither the new folder nor the staging folder is left in the repository.
    expect(await readdir(repo)).toEqual(["mine"]);
    expect((await store.readManaged())?.catalogItems).toEqual([]);
  });

  it("treats names that differ only in case as one slot, reports the loser, and follows a rename", async () => {
    const { home, store, catalog } = await fixture();
    const files = [MANIFEST, textFile("SKILL.md", "team-body")];
    const upper = summary(files.map((file) => file.prepared), { kind: "plugin", name: "Pack", team_id: "team-a", updated_at_ms: 10 });
    const lower = summary(files.map((file) => file.prepared), { kind: "plugin", name: "pack", team_id: "team-b", updated_at_ms: 20 });
    panel.queue("team-catalog-list", envelope({ items: [upper, lower] }));
    panel.queue("team-catalog-get", envelope({ item: lower, files: files.map((file) => file.wire) }));
    const plugins = join(home, ".agent-memory", "plugins");
    expect((await catalog.syncOnce()).issues).toEqual([{ kind: "plugin", name: "Pack", teamId: "team-a", code: "name_conflict" }]);
    expect(await readdir(plugins)).toEqual(["pack"]);
    expect((await store.readManaged())?.catalogItems.map((row) => `${row.name}/${row.teamId}`)).toEqual(["pack/team-b"]);
    expect(panel.count("team-catalog-get")).toBe(1);

    // The only item is renamed on the server to another spelling: one record and one folder remain.
    const renamedFiles = [MANIFEST, textFile("SKILL.md", "team-body v2")];
    const only = summary(renamedFiles.map((file) => file.prepared), { kind: "plugin", name: "PACK", team_id: "team-b", version: 2, updated_at_ms: 30 });
    panel.queue("team-catalog-list", envelope({ items: [only] }));
    panel.queue("team-catalog-get", envelope({ item: only, files: renamedFiles.map((file) => file.wire) }));
    expect((await catalog.syncOnce()).issues).toEqual([]);
    expect(await readdir(plugins)).toEqual(["PACK"]);
    expect(await readFile(join(plugins, "PACK", "SKILL.md"), "utf8")).toBe("team-body v2");
    expect((await store.readManaged())?.catalogItems.map((row) => row.name)).toEqual(["PACK"]);

    // A new spelling with the same files still reinstalls, so the folder and the record agree on the name.
    const respelled = { ...only, name: "Pack", version: 3 };
    panel.queue("team-catalog-list", envelope({ items: [respelled] }));
    panel.queue("team-catalog-get", envelope({ item: respelled, files: renamedFiles.map((file) => file.wire) }));
    expect((await catalog.syncOnce()).issues).toEqual([]);
    expect(await readdir(plugins)).toEqual(["Pack"]);
    expect((await store.readManaged())?.catalogItems.map((row) => row.name)).toEqual(["Pack"]);
  });

  it("records the executable paths of an install, and a win32 pull renews a record that has none", async () => {
    const { home, store, paths, catalog } = await fixture();
    const files = [MANIFEST, textFile("SKILL.md", "alpha-body"), textFile("scripts/run.sh", "echo hi", true)];
    const item = summary(files.map((file) => file.prepared), { kind: "plugin", name: "alpha", team_id: "team-a" });
    const respond = () => {
      panel.queue("team-catalog-list", envelope({ items: [item] }));
      panel.queue("team-catalog-get", envelope({ item, files: files.map((file) => file.wire) }));
    };
    respond();
    await catalog.sync();
    expect((await store.readManaged())?.catalogItems[0]?.executables).toEqual(["scripts/run.sh"]);

    // A record from an older build: same install, no executable paths.
    const saved = (await store.readManaged())!;
    await store.writeManaged({ ...saved, catalogItems: saved.catalogItems.map(({ executables: _gone, ...row }) => row) });
    const win = createTeamCatalogSync({
      store,
      paths,
      api: createInventoryApi({ signal: lifetime.signal }),
      readSettings: async () => ({ origin: panel.origin, deviceName: "laptop", instanceId: "inst-1" }),
      platform: "win32",
    });
    respond();
    await win.sync();
    expect(panel.count("team-catalog-get")).toBe(2);
    expect((await store.readManaged())?.catalogItems[0]?.executables).toEqual(["scripts/run.sh"]);
    expect(await readFile(join(home, ".agent-memory", "plugins", "alpha", "SKILL.md"), "utf8")).toBe("alpha-body");
  });

  it("keeps the record of a copy that is edited after a failed download, so the next pull keeps the edit", async () => {
    const { home, store, catalog } = await fixture();
    const v1 = alphaVersion("v1");
    const v2 = alphaVersion("v2", 2);
    panel.queue("team-catalog-list", v1.list, v2.list, v2.list);
    panel.queue("team-catalog-get", v1.get, { status: 500, body: { code: 50000 } }, v2.get);
    await catalog.sync();
    expect((await catalog.syncOnce()).issues).toEqual([{ kind: "plugin", name: "alpha", teamId: "team-a", code: "download_failed" }]);
    expect((await store.readManaged())?.catalogItems.map((row) => row.version)).toEqual([1]);
    await writeFile(join(home, ".agent-memory", "plugins", "alpha", "SKILL.md"), "v1 edited");
    expect((await catalog.syncOnce()).issues).toEqual([]);
    expect((await store.readManaged())?.catalogItems.map((row) => row.version)).toEqual([1]);
    expect(await readFile(join(home, ".agent-memory", "plugins", "alpha", "SKILL.md"), "utf8")).toBe("v1 edited");
    // The third read is the newer version, for the copy held for the tools.
    expect(panel.count("team-catalog-get")).toBe(3);
  });

  it("replaces a clean copy that only has the files a file manager adds, and keeps its record", async () => {
    const { home, store, catalog } = await fixture();
    const v1 = alphaVersion("v1");
    panel.queue("team-catalog-list", v1.list, v1.list);
    panel.queue("team-catalog-get", v1.get, v1.get);
    await catalog.sync();
    const dest = join(home, ".agent-memory", "plugins", "alpha");
    await writeFile(join(dest, ".DS_Store"), "junk");
    expect((await catalog.syncOnce()).issues).toEqual([]);
    expect(panel.count("team-catalog-get")).toBe(2);
    expect(await stat(join(dest, ".DS_Store")).then(() => true, () => false)).toBe(false);
    expect((await store.readManaged())?.catalogItems.map((row) => row.version)).toEqual([1]);
  });

  it("forgets a record whose folder is gone when the new download fails, so no version is claimed", async () => {
    const { home, store, catalog } = await fixture();
    const files = [MANIFEST, textFile("SKILL.md", "v1")];
    const first = summary(files.map((file) => file.prepared), { kind: "plugin", name: "alpha", team_id: "team-a" });
    panel.queue("team-catalog-list", envelope({ items: [first] }));
    panel.queue("team-catalog-get", envelope({ item: first, files: files.map((file) => file.wire) }));
    await catalog.sync();
    expect((await store.readManaged())?.catalogItems).toHaveLength(1);

    await rm(join(home, ".agent-memory", "plugins", "alpha"), { recursive: true, force: true });
    panel.queue("team-catalog-list", envelope({ items: [first] }));
    panel.queue("team-catalog-get", { status: 500, body: { code: 50000 } });
    expect((await catalog.syncOnce()).issues).toEqual([{ kind: "plugin", name: "alpha", teamId: "team-a", code: "download_failed" }]);
    expect((await store.readManaged())?.catalogItems).toEqual([]);
  });

  it("picks the newest team copy, and never takes the name from the team whose copy is installed", async () => {
    const { home, store, catalog } = await fixture();
    const older = textFile("SKILL.md", "older-body");
    const newer = textFile("SKILL.md", "newer-body");
    const low = textFile("SKILL.md", "low-team");
    const high = textFile("SKILL.md", "high-team");
    const olderItem = summary([MANIFEST.prepared, older.prepared], { kind: "plugin", name: "alpha", team_id: "team-a", updated_at_ms: 10 });
    const newerItem = summary([MANIFEST.prepared, newer.prepared], { kind: "plugin", name: "alpha", team_id: "team-b", updated_at_ms: 20 });
    panel.queue("team-catalog-list", envelope({ items: [olderItem, newerItem] }));
    panel.queue("team-catalog-get", envelope({ item: newerItem, files: [MANIFEST.wire, newer.wire] }));
    await catalog.sync();
    expect(await readFile(join(home, ".agent-memory", "plugins", "alpha", "SKILL.md"), "utf8")).toBe("newer-body");
    expect((await store.readManaged())?.catalogItems[0]?.teamId).toBe("team-b");

    // Both teams asked for the name: the team whose copy is installed keeps it, and the other one is a conflict.
    const lowItem = summary([MANIFEST.prepared, low.prepared], { kind: "plugin", name: "alpha", team_id: "team-a", updated_at_ms: 30 });
    const highItem = summary([MANIFEST.prepared, high.prepared], { kind: "plugin", name: "alpha", team_id: "team-b", updated_at_ms: 30 });
    panel.queue("team-catalog-list", envelope({ items: [highItem, lowItem] }));
    panel.queue("team-catalog-get", envelope({ item: highItem, files: [MANIFEST.wire, high.wire] }));
    const pass = await catalog.syncOnce();
    expect(await readFile(join(home, ".agent-memory", "plugins", "alpha", "SKILL.md"), "utf8")).toBe("high-team");
    expect((await store.readManaged())?.catalogItems.map((row) => row.teamId)).toEqual(["team-b"]);
    expect(pass.issues).toEqual([{ kind: "plugin", name: "alpha", teamId: "team-a", code: "name_conflict" }]);
  });

  it("rejects a package with two paths that differ only by case, in a file or in a folder on the way to one", () => {
    for (const paths of [["README.md", "readme.md"], ["Docs/a.md", "docs/b.md"]]) {
      const files = [MANIFEST, ...paths.map((path) => textFile(path, path))];
      const item = summary(files.map((file) => file.prepared), { kind: "plugin", name: "alpha", team_id: "team-a" });
      expect(verifyTeamPackage(item, { item, files: files.map((file) => file.wire) })).toBeNull();
    }
    const fine = [MANIFEST, textFile("Docs/a.md", "a"), textFile("Docs/b.md", "b")];
    const okItem = summary(fine.map((file) => file.prepared), { kind: "plugin", name: "alpha", team_id: "team-a" });
    expect(verifyTeamPackage(okItem, { item: okItem, files: fine.map((file) => file.wire) })).not.toBeNull();
  });

  it("rejects hidden paths, empty skills, count mismatches, and packages over the file or byte cap", () => {
    expect(catalogPathError("notes/\u200B.txt")).toBe("control");
    expect(catalogPathError("\u202E/SKILL.md")).toBe("control");
    const hidden = textFile("notes/\u200B.txt", "x");
    const override = textFile("\u202ESKILL.md", "x");
    const skill = textFile("SKILL.md", "body");
    const empty = textFile("SKILL.md", "");
    const readme = textFile("README.md", "notes");
    const nested = textFile("skills/inner/SKILL.md", "plugin-skill");
    const good = summary([skill.prepared], { kind: "skill", name: "alpha", team_id: "team-a" });
    expect(verifyTeamPackage(good, { item: good, files: [skill.wire, hidden.wire] })).toBeNull();
    expect(verifyTeamPackage(good, { item: good, files: [override.wire] })).toBeNull();
    const emptyItem = summary([empty.prepared], { kind: "skill", name: "alpha", team_id: "team-a" });
    expect(verifyTeamPackage(emptyItem, { item: emptyItem, files: [empty.wire] })).toBeNull();
    const readmeItem = summary([readme.prepared], { kind: "skill", name: "alpha", team_id: "team-a" });
    expect(verifyTeamPackage(readmeItem, { item: readmeItem, files: [readme.wire] })).toBeNull();
    const pluginItem = summary([nested.prepared], { kind: "plugin", name: "pack", team_id: "team-a" });
    expect(verifyTeamPackage(pluginItem, { item: pluginItem, files: [nested.wire] })).toBeNull();
    const duplicated = summary([skill.prepared], { kind: "skill", name: "alpha", team_id: "team-a" });
    expect(verifyTeamPackage(duplicated, { item: duplicated, files: [skill.wire, skill.wire] })).toBeNull();
    const counted = summary([skill.prepared], { kind: "skill", name: "alpha", team_id: "team-a", file_count: 2 });
    expect(verifyTeamPackage(counted, { item: counted, files: [skill.wire] })).toBeNull();
    const sized = summary([skill.prepared], { kind: "skill", name: "alpha", team_id: "team-a", total_bytes: skill.prepared.bytes.length + 1 });
    expect(verifyTeamPackage(sized, { item: sized, files: [skill.wire] })).toBeNull();
    const otherId = { ...good, item_id: "other-item" };
    expect(verifyTeamPackage(good, { item: otherId, files: [skill.wire] })).toBeNull();
    const otherVersion = { ...good, version: 8 };
    expect(verifyTeamPackage(good, { item: otherVersion, files: [skill.wire] })).toBeNull();
    const huge = {
      ...skill.wire,
      size_bytes: 50_000_001,
    };
    const hugeItem = summary([skill.prepared], { kind: "skill", name: "alpha", team_id: "team-a", total_bytes: 50_000_001, file_count: 1 });
    expect(verifyTeamPackage(hugeItem, { item: hugeItem, files: [huge] })).toBeNull();
    const withinCap = [skill, ...Array.from({ length: 500 }, (_, index) => textFile(`notes/f${index}.txt`, "x"))];
    const withinCapItem = summary(
      withinCap.map((file) => file.prepared),
      { kind: "skill", name: "alpha", team_id: "team-a" },
    );
    expect(verifyTeamPackage(withinCapItem, { item: withinCapItem, files: withinCap.map((file) => file.wire) })).toHaveLength(501);
    const many = [skill, ...Array.from({ length: PUBLISH_MAX_FILES }, (_, index) => textFile(`notes/f${index}.txt`, "x"))];
    const manyItem = summary(
      many.map((file) => file.prepared),
      { kind: "skill", name: "alpha", team_id: "team-a" },
    );
    expect(verifyTeamPackage(manyItem, { item: manyItem, files: many.map((file) => file.wire) })).toBeNull();
  });

  it("keeps a copy from which an installed file was deleted, and does not download again", async () => {
    const { home, store, catalog } = await fixture();
    const files = [MANIFEST, textFile("SKILL.md", "alpha-body"), textFile("notes/a.txt", "child")];
    const item = summary(
      files.map((file) => file.prepared),
      { kind: "plugin", name: "alpha", team_id: "team-a" },
    );
    const get = envelope({ item, files: files.map((file) => file.wire) });
    panel.queue("team-catalog-list", envelope({ items: [item] }), envelope({ items: [item] }), envelope({ items: [item] }));
    panel.queue("team-catalog-get", get, get);
    await catalog.sync();
    await rm(join(home, ".agent-memory", "plugins", "alpha", "SKILL.md"));
    await catalog.sync();
    await catalog.sync();
    // The second read is the copy held for the tools. The folder is not written again.
    expect(panel.count("team-catalog-get")).toBe(2);
    expect(await stat(join(home, ".agent-memory", "plugins", "alpha", "SKILL.md")).then(() => true, () => false)).toBe(false);
    expect((await store.readManaged())?.catalogItems).toHaveLength(1);
  });

  it("keeps catalog ownership and published links when two publishes overlap", async () => {
    const { home, store, paths } = await fixture();
    const skillFiles = [MANIFEST, textFile("skills/alpha/SKILL.md", "alpha-body")];
    const pluginFiles = [
      textFile(".claude-plugin/plugin.json", JSON.stringify({ name: "pack" })),
      textFile("skills/pack-skill/SKILL.md", "pack-body"),
    ];
    const skill = summary(
      skillFiles.map((file) => file.prepared),
      { kind: "plugin", name: "alpha", team_id: "team-a" },
    );
    const plugin = summary(
      pluginFiles.map((file) => file.prepared),
      { kind: "plugin", name: "pack", team_id: "team-a" },
    );
    panel.queue(
      "team-catalog-list",
      envelope({ items: [skill, plugin] }),
      envelope({ items: [skill, plugin] }),
    );
    panel.queue(
      "team-catalog-get",
      envelope({ item: skill, files: skillFiles.map((file) => file.wire) }),
      envelope({ item: plugin, files: pluginFiles.map((file) => file.wire) }),
      envelope({ item: skill, files: skillFiles.map((file) => file.wire) }),
      envelope({ item: plugin, files: pluginFiles.map((file) => file.wire) }),
    );
    let active = 0;
    let peak = 0;
    const gating = {
      readManaged: () => store.readManaged(),
      readCredential: () => store.readCredential(),
      writeManaged: async (record: NonNullable<Awaited<ReturnType<typeof store.readManaged>>>) => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 30));
        try {
          await store.writeManaged(record);
        } finally {
          active -= 1;
        }
      },
    };
    const enqueue = createWorkQueue();
    const catalog = createTeamCatalogSync({
      store: gating,
      paths,
      api: createInventoryApi({ signal: lifetime.signal }),
      readSettings: async () => ({ origin: panel.origin, deviceName: "laptop", instanceId: "inst-1" }),
      enqueue,
    });
    const runAgy: AgyRunner = async (run) => {
      if (run.argv[1] === "install") await mkdir(join(home, ".gemini", "config", "plugins", "pack"), { recursive: true });
    };
    const managed = createManagedHome({
      store: gating,
      paths,
      env: { PATH: "" },
      systemDirs: [],
      detect: async () => ["claude", "codex", "agy", "cursor"],
      runAgy,
      enqueue,
    });
    const publish = () =>
      enqueue(async () => {
        await catalog.syncOnce();
        await managed.reconcileOnce();
      });
    await Promise.all([publish(), publish()]);
    const saved = await store.readManaged();
    expect(peak).toBe(1);
    expect(saved?.catalogItems.map((item) => item.name).sort()).toEqual(["alpha", "pack"]);
    expect(saved?.symlinks.length).toBeGreaterThan(0);
    expect(saved?.cursorPlugins.length).toBeGreaterThan(0);
    expect(saved?.agyPlugins.length).toBeGreaterThan(0);
    expect(await readFile(join(home, ".agent-memory", "plugins", "alpha", "skills", "alpha", "SKILL.md"), "utf8")).toBe("alpha-body");
    expect(await readlink(join(home, ".claude", "skills", "alpha"))).toBe(await realpath(join(home, ".agent-memory", "plugins", "alpha", "skills", "alpha")));
  });

  // chmod and the mode of a file exist on POSIX only; the win32 rules run in the next test on every host.
  it.skipIf(process.platform === "win32")("removes an empty directory, keeps a copy whose executable bit changed, and ignores mode on win32", async () => {
    const { home, store, paths, catalog } = await fixture();
    const files = [MANIFEST, textFile("SKILL.md", "alpha-body"), textFile("scripts/run.sh", "echo hi", true)];
    const item = summary(
      files.map((file) => file.prepared),
      { kind: "plugin", name: "alpha", team_id: "team-a" },
    );
    const respond = () => {
      panel.queue("team-catalog-list", envelope({ items: [item] }));
      panel.queue("team-catalog-get", envelope({ item, files: files.map((file) => file.wire) }));
    };
    const script = join(home, ".agent-memory", "plugins", "alpha", "scripts", "run.sh");
    respond();
    await catalog.sync();
    expect((await stat(script)).mode & 0o111).not.toBe(0);

    // An empty folder is damage, not an edit: the same version is written again.
    await mkdir(join(home, ".agent-memory", "plugins", "alpha", "empty-dir"));
    respond();
    await catalog.sync();
    expect(panel.count("team-catalog-get")).toBe(2);
    await expect(stat(join(home, ".agent-memory", "plugins", "alpha", "empty-dir"))).rejects.toThrow();

    // A changed executable bit is an edit on POSIX, so the copy stays as it is.
    await chmod(script, 0o644);
    respond();
    await catalog.sync();
    // The third read is the copy held for the tools.
    expect(panel.count("team-catalog-get")).toBe(3);
    expect((await stat(script)).mode & 0o111).toBe(0);

    const gets = panel.count("team-catalog-get");
    panel.queue("team-catalog-list", envelope({ items: [item] }));
    const win = createTeamCatalogSync({
      store,
      paths,
      api: createInventoryApi({ signal: lifetime.signal }),
      readSettings: async () => ({ origin: panel.origin, deviceName: "laptop", instanceId: "inst-1" }),
      platform: "win32",
    });
    await win.sync();
    expect(panel.count("team-catalog-get")).toBe(gets);
    expect((await stat(script)).mode & 0o111).toBe(0);
  });

  it("on win32 keeps an executable script by its record, repairs an empty directory, and adopts a CRLF edit that equals the next server version without a download", async () => {
    const { home, store, paths } = await fixture();
    const win = createTeamCatalogSync({
      store,
      paths,
      api: createInventoryApi({ signal: lifetime.signal }),
      readSettings: async () => ({ origin: panel.origin, deviceName: "laptop", instanceId: "inst-1" }),
      platform: "win32",
    });
    const dest = join(home, ".agent-memory", "plugins", "alpha");
    const v1 = [MANIFEST, textFile("SKILL.md", "one\r\ntwo\r\n"), textFile("scripts/run.sh", "echo hi\r\n", true)];
    const item1 = summary(v1.map((file) => file.prepared), { kind: "plugin", name: "alpha", team_id: "team-a" });
    panel.queue("team-catalog-list", envelope({ items: [item1] }));
    panel.queue("team-catalog-get", envelope({ item: item1, files: v1.map((file) => file.wire) }));
    await win.sync();
    expect((await store.readManaged())?.catalogItems[0]?.executables).toEqual(["scripts/run.sh"]);
    expect((await readFile(join(dest, "SKILL.md"))).equals(Buffer.from("one\r\ntwo\r\n"))).toBe(true);

    // An empty folder is damage, not an edit, whatever the mode bits say.
    await mkdir(join(dest, "empty-dir"));
    panel.queue("team-catalog-list", envelope({ items: [item1] }));
    panel.queue("team-catalog-get", envelope({ item: item1, files: v1.map((file) => file.wire) }));
    await win.sync();
    expect(panel.count("team-catalog-get")).toBe(2);
    await expect(stat(join(dest, "empty-dir"))).rejects.toThrow();

    // The member edits the CRLF file and adds one; the server then holds exactly that tree (the script keeps its bit).
    await writeFile(join(dest, "SKILL.md"), Buffer.from("one\r\n2\r\nthree\r\n"));
    await writeFile(join(dest, "extra.md"), Buffer.from("added\r\n"));
    const v2 = [MANIFEST, textFile("SKILL.md", "one\r\n2\r\nthree\r\n"), textFile("extra.md", "added\r\n"), textFile("scripts/run.sh", "echo hi\r\n", true)];
    const item2 = summary(v2.map((file) => file.prepared), { kind: "plugin", name: "alpha", team_id: "team-a", version: 2 });
    panel.queue("team-catalog-list", envelope({ items: [item2] }));
    expect((await win.syncOnce()).issues).toEqual([]);
    expect(panel.count("team-catalog-get")).toBe(2);
    const saved = (await store.readManaged())?.catalogItems[0];
    expect(saved).toMatchObject({ version: 2, contentHash: item2.content_hash, executables: ["scripts/run.sh"] });
    expect((await readFile(join(dest, "SKILL.md"))).equals(Buffer.from("one\r\n2\r\nthree\r\n"))).toBe(true);
  });

  describe("plugins installed on request", () => {
    /** A member who has not pressed Install on anything yet. */
    async function nothingAsked() {
      const f = await fixture();
      const saved = (await f.store.readManaged())!;
      await f.store.writeManaged({ ...saved, optedIn: [] });
      return f;
    }
    const alphaFiles = [MANIFEST, textFile("SKILL.md", "alpha-body")];
    const alpha = () => summary(alphaFiles.map((file) => file.prepared), { kind: "plugin", name: "alpha", team_id: "team-a" });
    const serve = (item: TeamCatalogItemSummary, files = alphaFiles) => {
      panel.queue("team-catalog-list", envelope({ items: [item] }));
      panel.queue("team-catalog-get", envelope({ item, files: files.map((file) => file.wire) }));
    };

    it("lists a plugin that was not asked for but does not download or install it", async () => {
      const { home, store, catalog } = await nothingAsked();
      serve(alpha());
      expect((await catalog.syncOnce()).issues).toEqual([]);
      expect(panel.count("team-catalog-get")).toBe(0);
      expect(await readdir(join(home, ".agent-memory", "plugins")).catch(() => [])).toEqual([]);
      expect((await store.readManaged())?.catalogItems).toEqual([]);
    });

    it("installs the plugin after the member asked for it and updates it on every later sync", async () => {
      const { home, store, catalog } = await nothingAsked();
      panel.queue("team-catalog-list", envelope({ items: [alpha()] }));
      await catalog.syncOnce();
      await catalog.optIn({ teamId: "team-a", name: "alpha" });
      expect((await store.readManaged())?.optedIn).toEqual([{ teamId: "team-a", name: "alpha", userId: "u1" }]);
      serve(alpha());
      await catalog.syncOnce();
      expect(await readFile(join(home, ".agent-memory", "plugins", "alpha", "SKILL.md"), "utf8")).toBe("alpha-body");
      expect((await store.readManaged())?.catalogItems.map((row) => `${row.name}@${row.version}`)).toEqual(["alpha@1"]);

      const v2Files = [MANIFEST, textFile("SKILL.md", "alpha-v2")];
      const v2 = summary(v2Files.map((file) => file.prepared), { kind: "plugin", name: "alpha", team_id: "team-a", version: 2 });
      serve(v2, v2Files);
      await catalog.syncOnce();
      expect(await readFile(join(home, ".agent-memory", "plugins", "alpha", "SKILL.md"), "utf8")).toBe("alpha-v2");
      expect((await store.readManaged())?.catalogItems[0]?.version).toBe(2);
    });

    it("keeps the records of waiting requests through a sync, and records and forgets them in the queue", async () => {
      const { store, catalog } = await nothingAsked();
      const upload = { requestId: "tcreq-AbCdEf123456", userId: "u1", teamId: "team-a", name: "alpha", optIn: true };
      await catalog.trackUpload(upload);
      // The same request is one record, whatever the number of times it is written.
      await catalog.trackUpload({ ...upload, personal: { skillName: "s", dir: "/tmp/s" } });
      await catalog.trackUpload({ ...upload, requestId: "tcreq-ZzYyXx987654" });
      expect((await store.readManaged())?.pendingUploads?.map((row) => [row.requestId, row.personal !== undefined])).toEqual([
        ["tcreq-AbCdEf123456", true],
        ["tcreq-ZzYyXx987654", false],
      ]);
      panel.queue("team-catalog-list", envelope({ items: [] }));
      await catalog.syncOnce();
      expect((await store.readManaged())?.pendingUploads).toHaveLength(2);
      await catalog.changeUploads((rows) => rows.filter((row) => row.requestId !== "tcreq-AbCdEf123456"));
      expect((await store.readManaged())?.pendingUploads?.map((row) => row.requestId)).toEqual(["tcreq-ZzYyXx987654"]);
    });

    describe("a member's skill added to a team plugin, through the real sync", () => {
      const REQUEST = "tcreq-AbCdEf123456";
      const keep = textFile("skills/keep/SKILL.md", "keep");
      const manifest = textFile("plugin.json", JSON.stringify({ name: "pack" }));
      const cocos = [textFile("skills/cocos/SKILL.md", "# cocos\n"), textFile("skills/cocos/scripts/build.sh", "#!/bin/sh\n", true)];
      const v1Files = [manifest, keep];
      const v2Files = [manifest, keep, ...cocos];
      const version = (files: typeof v1Files, number: number) => summary(files.map((file) => file.prepared), { kind: "plugin", name: "pack", team_id: "team-a", version: number });
      const row = (status: string, resultVersion: number | null) => ({
        request_id: REQUEST,
        team_id: "team-a",
        kind: "plugin",
        name: "pack",
        description: "d",
        file_count: 4,
        total_bytes: 10,
        base_version: 1,
        submitted_by: "u1",
        submitted_at_ms: 1,
        status,
        result_version: resultVersion,
      });

      it("keeps the folder while the request waits and while the approved version is not installed, then deletes it once it is", async () => {
        const { home, store, catalog, paths } = await nothingAsked();
        const personal = join(home, ".claude", "skills", "cocos");
        await mkdir(join(personal, "scripts"), { recursive: true });
        await writeFile(join(personal, "SKILL.md"), "# cocos\n");
        await writeFile(join(personal, "scripts", "build.sh"), "#!/bin/sh\n");
        await chmod(join(personal, "scripts", "build.sh"), 0o755);
        const saved = (await store.readManaged())!;
        await store.writeManaged({
          ...saved,
          optedIn: [{ teamId: "team-a", name: "pack", userId: "u1" }],
          pendingUploads: [{ requestId: REQUEST, userId: "u1", teamId: "team-a", name: "pack", personal: { skillName: "cocos", dir: personal } }],
        });
        const requests = createTeamRequests({
          store,
          readSettings: async () => ({ origin: panel.origin, deviceName: "laptop", instanceId: "inst-1" }),
          api: createInventoryApi({ signal: lifetime.signal }),
          paths,
          optIn: (item) => catalog.changeOptIn(item, true),
          changeUploads: catalog.changeUploads,
        });
        // `download`: the pass meets a version it has not installed, so the package is fetched.
        const pass = async (status: string, resultVersion: number | null, served: typeof v1Files, number: number, download: boolean) => {
          panel.queue("team-catalog-request-list", envelope({ review: [], mine: [row(status, resultVersion)] }));
          const item = version(served, number);
          panel.queue("team-catalog-list", envelope({ items: [item] }));
          if (download) panel.queue("team-catalog-get", envelope({ item, files: served.map((file) => file.wire) }));
          const round = await requests.beforeSync();
          expect((await catalog.syncOnce()).issues).toEqual([]);
          await requests.afterSync(round);
        };
        const installed = join(home, ".agent-memory", "plugins", "pack", "skills", "cocos");

        await pass("pending", null, v1Files, 1, true);
        expect(await readFile(join(personal, "SKILL.md"), "utf8")).toBe("# cocos\n");
        await pass("approved", 2, v1Files, 1, false);
        expect((await store.readManaged())?.catalogItems.map((item) => `${item.name}@${item.version}`)).toEqual(["pack@1"]);
        expect(await readFile(join(personal, "SKILL.md"), "utf8")).toBe("# cocos\n");
        expect((await store.readManaged())?.pendingUploads).toHaveLength(1);

        await pass("approved", 2, v2Files, 2, true);
        expect((await store.readManaged())?.catalogItems.map((item) => `${item.name}@${item.version}`)).toEqual(["pack@2"]);
        // The approved copy is there, with the executable bit, and only then is the user's own folder gone.
        expect(await readFile(join(installed, "SKILL.md"), "utf8")).toBe("# cocos\n");
        if (process.platform !== "win32") expect((await stat(join(installed, "scripts", "build.sh"))).mode & 0o111).not.toBe(0);
        expect(await stat(personal).then(() => true, () => false)).toBe(false);
        expect((await store.readManaged())?.pendingUploads).toEqual([]);
      });
    });

    it("removes the folder and the record when the member uninstalls, and does not install it again", async () => {
      const { home, store, catalog } = await nothingAsked();
      await catalog.optIn({ teamId: "team-a", name: "alpha" });
      serve(alpha());
      await catalog.syncOnce();
      expect(await readdir(join(home, ".agent-memory", "plugins"))).toEqual(["alpha"]);

      await catalog.changeOptIn({ teamId: "team-a", name: "alpha" }, false);
      panel.queue("team-catalog-list", envelope({ items: [alpha()] }), envelope({ items: [alpha()] }));
      await catalog.syncOnce();
      expect(await readdir(join(home, ".agent-memory", "plugins"))).toEqual([]);
      const saved = await store.readManaged();
      expect(saved?.catalogItems).toEqual([]);
      expect(saved?.optedIn).toEqual([]);
      await catalog.syncOnce();
      expect(panel.count("team-catalog-get")).toBe(1);
      expect(await readdir(join(home, ".agent-memory", "plugins"))).toEqual([]);
    });

    it("keeps a plugin installed by an earlier version: a file without an opt-in list opts in what it installed", async () => {
      const { home, store, catalog } = await nothingAsked();
      serve(alpha());
      await catalog.optIn({ teamId: "team-a", name: "alpha" });
      await catalog.syncOnce();
      // The file an earlier build wrote: the same records, no opt-in list.
      const { optedIn: _gone, ...legacy } = (await store.readManaged())!;
      await store.writeManaged(legacy);
      const beta = summary([MANIFEST.prepared, textFile("SKILL.md", "beta-body").prepared], { kind: "plugin", name: "beta", team_id: "team-a" });
      panel.queue("team-catalog-list", envelope({ items: [alpha(), beta] }));
      expect((await catalog.syncOnce()).issues).toEqual([]);
      // alpha stays and needs no download; beta was never installed, so it is not.
      expect(panel.count("team-catalog-get")).toBe(1);
      expect(await readdir(join(home, ".agent-memory", "plugins"))).toEqual(["alpha"]);
      expect((await store.readManaged())?.optedIn).toEqual([{ teamId: "team-a", name: "alpha", userId: "u1" }]);
    });

    it("lets a plugin that was not asked for neither take the name of an installed one nor retire it", async () => {
      const { home, store, catalog } = await nothingAsked();
      await catalog.optIn({ teamId: "team-a", name: "alpha" });
      const other = textFile("SKILL.md", "other-team");
      const newer = summary([MANIFEST.prepared, other.prepared], { kind: "plugin", name: "alpha", team_id: "team-b", updated_at_ms: 99 });
      panel.queue("team-catalog-list", envelope({ items: [alpha(), newer] }));
      panel.queue("team-catalog-get", envelope({ item: alpha(), files: alphaFiles.map((file) => file.wire) }));
      expect((await catalog.syncOnce()).issues).toEqual([]);
      expect(await readFile(join(home, ".agent-memory", "plugins", "alpha", "SKILL.md"), "utf8")).toBe("alpha-body");
      expect((await store.readManaged())?.catalogItems.map((row) => row.teamId)).toEqual(["team-a"]);
    });

    it("keeps what the member asked for when the list fails, and writes every other field back unchanged", async () => {
      const { store, catalog } = await nothingAsked();
      const provider = { pluginName: "pengi", contentHash: "a".repeat(64), treeHash: "b".repeat(64) };
      const saved = (await store.readManaged())!;
      await store.writeManaged({ ...saved, claudePlugins: [provider], optedIn: [{ teamId: "team-a", name: "alpha" }] });
      panel.queue("team-catalog-list", { status: 500, body: { code: 50000 } });
      expect((await catalog.syncOnce()).listFailed).toBe(true);
      expect((await store.readManaged())?.optedIn).toEqual([{ teamId: "team-a", name: "alpha" }]);
      panel.queue("team-catalog-list", envelope({ items: [] }));
      await catalog.syncOnce();
      const after = await store.readManaged();
      expect(after?.claudePlugins).toEqual([provider]);
      expect(after?.optedIn).toEqual([{ teamId: "team-a", name: "alpha", userId: "u1" }]);
    });

    it("saves a member's request only for a plugin in the current catalog of the signed-in account", async () => {
      const { store, catalog } = await nothingAsked();
      // The team or the name is not in the catalog: nothing is saved.
      panel.queue("team-catalog-list", envelope({ items: [alpha()] }));
      expect(await catalog.changeOptIn({ teamId: "/Users/secret/team", name: "alpha" }, true, true)).toEqual({ ok: false, reason: "not_in_catalog" });
      panel.queue("team-catalog-list", envelope({ items: [alpha()] }));
      expect(await catalog.changeOptIn({ teamId: "team-a", name: "unknown" }, true, true)).toEqual({ ok: false, reason: "not_in_catalog" });
      // A catalog that cannot be read cannot vouch for the request.
      panel.queue("team-catalog-list", { status: 500, body: { code: 50000 } });
      expect(await catalog.changeOptIn({ teamId: "team-a", name: "alpha" }, true, true)).toEqual({ ok: false, reason: "catalog_unavailable" });
      expect((await store.readManaged())?.optedIn).toEqual([]);
      panel.queue("team-catalog-list", envelope({ items: [alpha()] }));
      expect(await catalog.changeOptIn({ teamId: "team-a", name: "alpha" }, true, true)).toEqual({ ok: true });
      expect((await store.readManaged())?.optedIn).toEqual([{ teamId: "team-a", name: "alpha", userId: "u1" }]);
      // Cancel never needs the catalog.
      expect(await catalog.changeOptIn({ teamId: "team-a", name: "alpha" }, false, true)).toEqual({ ok: true });
    });

    it("refuses a name that another team's installed copy holds, and never replaces that copy", async () => {
      const { home, store, catalog } = await nothingAsked();
      await catalog.optIn({ teamId: "team-a", name: "alpha" });
      serve(alpha());
      await catalog.syncOnce();
      expect((await store.readManaged())?.catalogItems.map((row) => row.teamId)).toEqual(["team-a"]);

      // Team B has a newer plugin of the same name. Install on it is refused and names team A.
      const bFiles = [MANIFEST, textFile("SKILL.md", "b-body")];
      const b = summary(bFiles.map((file) => file.prepared), { kind: "plugin", name: "alpha", team_id: "team-b", updated_at_ms: 99 });
      expect(await catalog.optIn({ teamId: "team-b", name: "alpha" })).toEqual({ ok: false, reason: "name_taken", teamId: "team-a" });
      expect((await store.readManaged())?.optedIn?.map((row) => row.teamId)).toEqual(["team-a"]);
      panel.queue("team-catalog-list", envelope({ items: [alpha(), b] }));
      await catalog.syncOnce();
      expect(await readFile(join(home, ".agent-memory", "plugins", "alpha", "SKILL.md"), "utf8")).toBe("alpha-body");
      expect((await store.readManaged())?.catalogItems.map((row) => row.teamId)).toEqual(["team-a"]);

      // Once team A's copy is uninstalled the name is free.
      await catalog.changeOptIn({ teamId: "team-a", name: "alpha" }, false);
      panel.queue("team-catalog-list", envelope({ items: [alpha(), b] }));
      await catalog.syncOnce();
      expect(await catalog.optIn({ teamId: "team-b", name: "alpha" })).toEqual({ ok: true });
    });

    it("keeps the opt-ins of each account apart: another account neither inherits nor clears them", async () => {
      const { home, store, catalog } = await nothingAsked();
      await catalog.optIn({ teamId: "team-a", name: "alpha" });
      serve(alpha());
      await catalog.syncOnce();
      const folder = join(home, ".agent-memory", "plugins", "alpha");
      expect(await readFile(join(folder, "SKILL.md"), "utf8")).toBe("alpha-body");

      const signInAs = async (userId: string) => {
        const credential = (await store.readCredential())!;
        await store.writeCredential({ ...credential, account: { ...credential.account, userId } });
      };
      await signInAs("u2");
      panel.queue("team-catalog-list", envelope({ items: [alpha()] }));
      const other = await catalog.syncOnce();
      expect(other.userId).toBe("u2");
      expect(panel.count("team-catalog-get")).toBe(1);
      expect((await store.readManaged())?.catalogItems).toEqual([]);
      await expect(readFile(join(folder, "SKILL.md"), "utf8")).rejects.toThrow();

      await catalog.changeOptIn({ teamId: "team-a", name: "alpha" }, false);
      expect((await store.readManaged())?.optedIn).toEqual([{ teamId: "team-a", name: "alpha", userId: "u1" }]);

      await signInAs("u1");
      serve(alpha());
      await catalog.syncOnce();
      expect(await readFile(join(folder, "SKILL.md"), "utf8")).toBe("alpha-body");
    });

    it("removes the previous account's copies on an account switch even when the catalog list fails", async () => {
      const { home, store, catalog } = await nothingAsked();
      await catalog.optIn({ teamId: "team-a", name: "alpha" });
      serve(alpha());
      await catalog.syncOnce();
      const folder = join(home, ".agent-memory", "plugins", "alpha");
      expect(await readFile(join(folder, "SKILL.md"), "utf8")).toBe("alpha-body");

      const credential = (await store.readCredential())!;
      await store.writeCredential({ ...credential, account: { ...credential.account, userId: "u2" } });
      panel.queue("team-catalog-list", { status: 500, body: { code: 50000 } });
      expect(await catalog.syncOnce()).toEqual({ userId: "u2", listFailed: true, issues: [] });
      expect((await store.readManaged())?.catalogItems).toEqual([]);
      await expect(readFile(join(folder, "SKILL.md"), "utf8")).rejects.toThrow();
      // The first account's request is kept for its next sign-in.
      expect((await store.readManaged())?.optedIn).toEqual([{ teamId: "team-a", name: "alpha", userId: "u1" }]);
    });
  });
});
