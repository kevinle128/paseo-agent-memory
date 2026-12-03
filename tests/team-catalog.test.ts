import { chmod, mkdir, mkdtemp, readFile, readlink, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInventoryApi, type TeamCatalogFile, type TeamCatalogItemSummary } from "../server/inventory-api";
import { PUBLISH_MAX_FILES } from "../shared/publish";
import { createManagedHome, type AgyRunner } from "../server/managed-home";
import { resolvePaths } from "../server/harness-paths";
import { createStore, type CredentialFile } from "../server/store";
import {
  catalogPathError,
  createTeamCatalogSync,
  hashTeamCatalogFiles,
  verifyTeamPackage,
  type PreparedCatalogFile,
} from "../server/team-catalog";
import { createWorkQueue } from "../server/work-queue";
import { startFakePanel, type FakePanel } from "./fake-panel";

const SECRET_KEY = "fake-team-catalog-key";

let tmp = "";
let panel: FakePanel;
let lifetime: AbortController;
let logs: string[];

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "team-catalog-"));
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

describe("team catalog sync", () => {
  it("installs a skill and plugin, reconciles them, skips an unchanged hash, and keeps a manual skill", async () => {
    const { home, codexHome, store, catalog, managed, calls } = await fixture();
    const manual = join(home, ".agent-memory", "skills", "manual");
    await mkdir(manual, { recursive: true });
    await writeFile(join(manual, "SKILL.md"), "manual-body");
    const skillFiles = [textFile("SKILL.md", "alpha-body"), textFile("scripts/run.sh", "echo hi", true)];
    const pluginFiles = [
      textFile(".claude-plugin/plugin.json", JSON.stringify({ name: "pack" })),
      textFile(".cursor-plugin/plugin.json", JSON.stringify({ name: "pack" })),
      textFile("skills/pack-skill/SKILL.md", "pack-body"),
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
    panel.queue(
      "team-catalog-get",
      envelope({ item: skill, files: skillFiles.map((file) => file.wire) }),
      envelope({ item: plugin, files: pluginFiles.map((file) => file.wire) }),
      envelope({ item: manualItem, files: [textFile("SKILL.md", "replaced-manual").wire] }),
    );
    await catalog.sync();
    expect(panel.count("team-catalog-get")).toBe(2);
    expect(await readFile(join(home, ".agent-memory", "skills", "alpha", "SKILL.md"), "utf8")).toBe("alpha-body");
    expect(await readFile(join(manual, "SKILL.md"), "utf8")).toBe("manual-body");
    const script = await stat(join(home, ".agent-memory", "skills", "alpha", "scripts", "run.sh"));
    expect(script.isSymbolicLink()).toBe(false);
    expect(script.mode & 0o777).toBe(0o755);
    expect((await stat(join(home, ".agent-memory", "skills", "alpha", "SKILL.md"))).mode & 0o777).toBe(0o644);
    const owned = await store.readManaged();
    expect(owned?.catalogItems.map((item) => item.name).sort()).toEqual(["alpha", "pack"]);
    expect(owned?.catalogItems.find((item) => item.name === "alpha")?.contentHash).toBe(skill.content_hash);

    await managed.reconcile();
    const source = await realpath(join(home, ".agent-memory", "skills", "alpha"));
    for (const target of [
      join(home, ".claude", "skills", "alpha"),
      join(codexHome, "skills", "alpha"),
      join(home, ".gemini", "config", "skills", "alpha"),
      join(home, ".cursor", "skills", "alpha"),
    ]) {
      expect(await readlink(target)).toBe(source);
    }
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
    expect(await stat(join(home, ".agent-memory", "skills", "alpha")).then(() => true, () => false)).toBe(false);
    expect(await stat(join(home, ".agent-memory", "plugins", "pack")).then(() => true, () => false)).toBe(false);
    expect(await readFile(join(manual, "SKILL.md"), "utf8")).toBe("manual-body");
    expect(await readlink(join(home, ".claude", "skills", "alpha")).then(() => true, () => false)).toBe(false);
    const list = panel.requests.find((request) => request.route === "team-catalog-list");
    expect(list?.headers["x-tdai-user-key"]).toBe(SECRET_KEY);
    expect(list?.headers["x-tdai-service-id"]).toBe("inst-1");
    expect(list?.body.user_key).toBe(SECRET_KEY);
    expect(JSON.stringify(logs)).not.toContain(SECRET_KEY);
    expect(JSON.stringify(logs)).not.toContain(home);
  });

  it("rejects a bad hash or an escaping path and keeps the previous directory", async () => {
    const { home, store, catalog } = await fixture();
    const files = [textFile("SKILL.md", "safe-body")];
    const good = summary(files.map((file) => file.prepared), { kind: "skill", name: "alpha", team_id: "team-a" });
    panel.queue("team-catalog-list", envelope({ items: [good] }));
    panel.queue("team-catalog-get", envelope({ item: good, files: files.map((file) => file.wire) }));
    await catalog.sync();
    const before = await store.readManaged();

    const lied = { ...good, content_hash: "ab".repeat(32), updated_at_ms: 50 };
    const escaped = summary(
      [textFile("SKILL.md", "nope").prepared, textFile("../outside.txt", "nope").prepared],
      { kind: "skill", name: "beta", team_id: "team-a", content_hash: "cd".repeat(32) },
    );
    panel.queue("team-catalog-list", envelope({ items: [lied, escaped] }));
    panel.queue(
      "team-catalog-get",
      envelope({ item: lied, files: files.map((file) => file.wire) }),
      envelope({
        item: escaped,
        files: [textFile("SKILL.md", "nope").wire, textFile("../outside.txt", "nope").wire],
      }),
    );
    expect(await catalog.syncOnce()).toEqual({
      userId: "u1",
      listFailed: false,
      issues: [
        { kind: "skill", name: "alpha", teamId: "team-a", code: "package_rejected" },
        { kind: "skill", name: "beta", teamId: "team-a", code: "package_rejected" },
      ],
    });
    expect(await readFile(join(home, ".agent-memory", "skills", "alpha", "SKILL.md"), "utf8")).toBe("safe-body");
    expect((await store.readManaged())?.catalogItems).toEqual(before?.catalogItems);
    expect(await stat(join(home, ".agent-memory", "skills", "beta")).then(() => true, () => false)).toBe(false);
    expect(await stat(join(home, ".agent-memory", "outside.txt")).then(() => true, () => false)).toBe(false);
    expect(JSON.stringify(logs)).not.toContain(SECRET_KEY);
    expect(JSON.stringify(logs)).not.toContain(home);
  });

  it("keeps installed directories when the catalog list fails or the user is signed out", async () => {
    const { home, store, catalog } = await fixture();
    const files = [textFile("SKILL.md", "keep-body")];
    const good = summary(files.map((file) => file.prepared), { kind: "skill", name: "alpha", team_id: "team-a" });
    panel.queue("team-catalog-list", envelope({ items: [good] }));
    panel.queue("team-catalog-get", envelope({ item: good, files: files.map((file) => file.wire) }));
    await catalog.sync();
    const before = await store.readManaged();
    panel.queue("team-catalog-list", { status: 500, body: { code: 50000 } });
    expect(await catalog.syncOnce()).toEqual({ userId: "u1", listFailed: true, issues: [] });
    expect(await readFile(join(home, ".agent-memory", "skills", "alpha", "SKILL.md"), "utf8")).toBe("keep-body");
    expect(await store.readManaged()).toEqual(before);

    await store.deleteCredential();
    const lists = panel.count("team-catalog-list");
    // No usable session: nothing ran, so the pull names no account and no report is kept.
    expect(await catalog.syncOnce()).toEqual({ userId: null, listFailed: false, issues: [] });
    expect(panel.count("team-catalog-list")).toBe(lists);
    expect(await readFile(join(home, ".agent-memory", "skills", "alpha", "SKILL.md"), "utf8")).toBe("keep-body");
    expect(JSON.stringify(logs)).not.toContain(SECRET_KEY);
  });

  it("reports a folder it did not create and a failed download by item", async () => {
    const { home, catalog } = await fixture();
    await mkdir(join(home, ".agent-memory", "skills", "taken"), { recursive: true });
    const files = [textFile("SKILL.md", "body")];
    const taken = summary(files.map((file) => file.prepared), { kind: "skill", name: "taken", team_id: "team-a" });
    const broken = summary(files.map((file) => file.prepared), { kind: "skill", name: "broken", team_id: "team-a", item_id: "skill-broken" });
    panel.queue("team-catalog-list", envelope({ items: [taken, broken] }));
    panel.queue("team-catalog-get", { status: 500, body: { code: 50000 } });
    const { issues } = await catalog.syncOnce();
    expect(issues).toEqual(
      expect.arrayContaining([
        { kind: "skill", name: "taken", teamId: "team-a", code: "folder_taken" },
        { kind: "skill", name: "broken", teamId: "team-a", code: "download_failed" },
      ]),
    );
    expect(issues).toHaveLength(2);
  });

  it("forgets a record whose folder is gone when the new download fails, so no version is claimed", async () => {
    const { home, store, catalog } = await fixture();
    const files = [textFile("SKILL.md", "v1")];
    const first = summary(files.map((file) => file.prepared), { kind: "skill", name: "alpha", team_id: "team-a" });
    panel.queue("team-catalog-list", envelope({ items: [first] }));
    panel.queue("team-catalog-get", envelope({ item: first, files: files.map((file) => file.wire) }));
    await catalog.sync();
    expect((await store.readManaged())?.catalogItems).toHaveLength(1);

    await rm(join(home, ".agent-memory", "skills", "alpha"), { recursive: true, force: true });
    panel.queue("team-catalog-list", envelope({ items: [first] }));
    panel.queue("team-catalog-get", { status: 500, body: { code: 50000 } });
    expect((await catalog.syncOnce()).issues).toEqual([{ kind: "skill", name: "alpha", teamId: "team-a", code: "download_failed" }]);
    expect((await store.readManaged())?.catalogItems).toEqual([]);
  });

  it("picks the newest team copy and the smaller team id when timestamps match", async () => {
    const { home, store, catalog } = await fixture();
    const older = textFile("SKILL.md", "older-body");
    const newer = textFile("SKILL.md", "newer-body");
    const low = textFile("SKILL.md", "low-team");
    const high = textFile("SKILL.md", "high-team");
    const olderItem = summary([older.prepared], { kind: "skill", name: "alpha", team_id: "team-a", updated_at_ms: 10 });
    const newerItem = summary([newer.prepared], { kind: "skill", name: "alpha", team_id: "team-b", updated_at_ms: 20 });
    panel.queue("team-catalog-list", envelope({ items: [olderItem, newerItem] }));
    panel.queue("team-catalog-get", envelope({ item: newerItem, files: [newer.wire] }));
    await catalog.sync();
    expect(await readFile(join(home, ".agent-memory", "skills", "alpha", "SKILL.md"), "utf8")).toBe("newer-body");
    expect((await store.readManaged())?.catalogItems[0]?.teamId).toBe("team-b");

    const lowItem = summary([low.prepared], { kind: "skill", name: "alpha", team_id: "team-a", updated_at_ms: 30 });
    const highItem = summary([high.prepared], { kind: "skill", name: "alpha", team_id: "team-b", updated_at_ms: 30 });
    panel.queue("team-catalog-list", envelope({ items: [highItem, lowItem] }));
    panel.queue("team-catalog-get", envelope({ item: lowItem, files: [low.wire] }));
    await catalog.sync();
    expect(await readFile(join(home, ".agent-memory", "skills", "alpha", "SKILL.md"), "utf8")).toBe("low-team");
    expect((await store.readManaged())?.catalogItems[0]?.teamId).toBe("team-a");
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

  it("downloads again when an installed file disappears even though the server hash is unchanged", async () => {
    const { home, catalog } = await fixture();
    const files = [textFile("SKILL.md", "alpha-body"), textFile("notes/a.txt", "child")];
    const item = summary(
      files.map((file) => file.prepared),
      { kind: "skill", name: "alpha", team_id: "team-a" },
    );
    const respond = () => {
      panel.queue("team-catalog-list", envelope({ items: [item] }));
      panel.queue("team-catalog-get", envelope({ item, files: files.map((file) => file.wire) }));
    };
    respond();
    await catalog.sync();
    expect(panel.count("team-catalog-get")).toBe(1);
    await rm(join(home, ".agent-memory", "skills", "alpha", "SKILL.md"));
    respond();
    await catalog.sync();
    expect(panel.count("team-catalog-get")).toBe(2);
    expect(await readFile(join(home, ".agent-memory", "skills", "alpha", "SKILL.md"), "utf8")).toBe("alpha-body");
    await rm(join(home, ".agent-memory", "skills", "alpha", "notes", "a.txt"));
    respond();
    await catalog.sync();
    expect(panel.count("team-catalog-get")).toBe(3);
    expect(await readFile(join(home, ".agent-memory", "skills", "alpha", "notes", "a.txt"), "utf8")).toBe("child");
  });

  it("keeps catalog ownership and published links when two publishes overlap", async () => {
    const { home, store, paths } = await fixture();
    const skillFiles = [textFile("SKILL.md", "alpha-body")];
    const pluginFiles = [
      textFile(".claude-plugin/plugin.json", JSON.stringify({ name: "pack" })),
      textFile("skills/pack-skill/SKILL.md", "pack-body"),
    ];
    const skill = summary(
      skillFiles.map((file) => file.prepared),
      { kind: "skill", name: "alpha", team_id: "team-a" },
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
    expect(await readFile(join(home, ".agent-memory", "skills", "alpha", "SKILL.md"), "utf8")).toBe("alpha-body");
    expect(await readlink(join(home, ".cursor", "skills", "alpha"))).toBe(await realpath(join(home, ".agent-memory", "skills", "alpha")));
  });

  it("restores a POSIX executable bit and an empty directory, and ignores mode on win32", async () => {
    const { home, store, paths, catalog } = await fixture();
    const files = [textFile("SKILL.md", "alpha-body"), textFile("scripts/run.sh", "echo hi", true)];
    const item = summary(
      files.map((file) => file.prepared),
      { kind: "skill", name: "alpha", team_id: "team-a" },
    );
    const respond = () => {
      panel.queue("team-catalog-list", envelope({ items: [item] }));
      panel.queue("team-catalog-get", envelope({ item, files: files.map((file) => file.wire) }));
    };
    const script = join(home, ".agent-memory", "skills", "alpha", "scripts", "run.sh");
    respond();
    await catalog.sync();
    expect((await stat(script)).mode & 0o111).not.toBe(0);

    await chmod(script, 0o644);
    respond();
    await catalog.sync();
    expect(panel.count("team-catalog-get")).toBe(2);
    expect((await stat(script)).mode & 0o111).not.toBe(0);

    await mkdir(join(home, ".agent-memory", "skills", "alpha", "empty-dir"));
    respond();
    await catalog.sync();
    expect(panel.count("team-catalog-get")).toBe(3);
    await expect(stat(join(home, ".agent-memory", "skills", "alpha", "empty-dir"))).rejects.toThrow();

    await chmod(script, 0o644);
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
});
