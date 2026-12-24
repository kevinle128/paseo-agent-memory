import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { findCliBinary, resolvePaths } from "../../server/harness-paths";
import { createInventoryApi } from "../../server/inventory-api";
import { createStore } from "../../server/store";
import { catalogDest, createTeamCatalogSync } from "../../server/team-catalog";
import { createTeamChanges } from "../../server/team-changes";
import { createWorkQueue } from "../../server/work-queue";

/**
 * Opt-in end-to-end run of a team plugin change on two machines against a real Core built from Agent-Memory
 * `master` (version history and request notes included). Core runs on its own port and data directory; each machine
 * has its own temporary home and data folder, so no live daemon, credential or team is touched.
 *   PAM_E2E=1 PAM_E2E_CORE_DIR=<MemoryCore folder, dependencies installed> npx vitest run tests/e2e/team-plugin-change.e2e.test.ts
 * The plugin talks to the Panel routes `/api/v1/...`; the fake `fetch` below does what the Panel does: it maps them to
 * `/v3/...`, puts the user key in the body, and sends a Core refusal as its 4xx status.
 */
const CORE_DIR = process.env.PAM_E2E_CORE_DIR ?? "";
const enabled = process.env.PAM_E2E === "1" && CORE_DIR !== "";
const PORT = Number(process.env.PAM_E2E_TEAM_PORT ?? 18473);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const NAME = "zz-merge-check";
const lines = (...texts: string[]) => `${texts.join("\n")}\n`;

const manifest = JSON.stringify({ name: NAME, version: "1.0.0" });
const WATCH = (wait: string) => lines("# watch-pr", wait, "Never merge on a red check.", "Report the result.", "Done.");
const V1: Record<string, string> = {
  ".claude-plugin/plugin.json": manifest,
  "skills/watch-pr/SKILL.md": WATCH("Stop after 10 minutes."),
  "skills/notes/SKILL.md": lines("# notes", "Write the notes.", "Show them to the user."),
};

async function waitFor(what: string, ready: () => boolean, ms: number) {
  const end = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe.skipIf(!enabled)("team plugin change against the local Core", () => {
  let work = "";
  let core: ChildProcess;
  let keys: { adminKey: string; plugin: { key: string }; seeder: { key: string } };
  let teamId = "";
  const abort = new AbortController();

  /** The Panel in front of Core: `/api/v1/...` becomes `/v3/...`, the user key moves into the body. */
  const panelFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    const response = await fetch(`${ORIGIN}${url.pathname.replace("/api/v1/", "/v3/")}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-tdai-service-id": "default", "x-tdai-user-key": headers.get("x-tdai-user-key") ?? "", authorization: `Bearer ${keys.adminKey}` },
      body: JSON.stringify({ ...body, user_key: headers.get("x-tdai-user-key") }),
    });
    const text = await response.text();
    const code = (JSON.parse(text) as { code?: number }).code;
    return new Response(text, { status: typeof code === "number" && code >= 40_000 ? Math.floor(code / 100) : response.status, headers: { "content-type": "application/json" } });
  };
  const api = () => createInventoryApi({ signal: abort.signal, fetch: panelFetch });

  async function machine(label: string, key: string) {
    const dir = join(work, label);
    const home = join(dir, "home");
    const store = createStore(join(dir, "store"));
    await mkdir(join(dir, "store"), { recursive: true });
    await store.writeCredential({
      version: 1,
      origin: ORIGIN,
      instanceId: "default",
      installId: `install-${label}-0001`,
      keyId: `key-${label}-0001`,
      key,
      expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      account: { userId: "usr-e2e", username: "e2e" },
      teams: [],
      deviceName: label,
      savedAt: new Date().toISOString(),
    });
    const paths = resolvePaths({ SHELL: "/bin/zsh" }, home);
    const enqueue = createWorkQueue();
    const readSettings = async () => ({ origin: ORIGIN, instanceId: "default", deviceName: label });
    const client = api();
    const sync = createTeamCatalogSync({ store, paths, readSettings, api: client, enqueue });
    const changes = createTeamChanges({
      store,
      readSettings,
      api: client,
      paths,
      dataDir: join(dir, "data"),
      findGit: () => findCliBinary("git", process.env, paths),
      enqueue,
      reconcile: () => enqueue(() => sync.syncOnce()),
    });
    const folder = catalogDest(paths, "plugin", NAME)!;
    return {
      changes,
      sync: () => enqueue(() => sync.syncOnce()),
      install: () => enqueue(() => sync.changeOptIn({ teamId, name: NAME }, true)),
      record: async () => (await store.readManaged())?.catalogItems.find((row) => row.name === NAME),
      read: (path: string) => readFile(join(folder, path), "utf8"),
      write: async (path: string, text: string) => {
        await mkdir(join(folder, path, ".."), { recursive: true });
        await writeFile(join(folder, path), text);
      },
    };
  }
  type Machine = Awaited<ReturnType<typeof machine>>;
  let a: Machine;
  let b: Machine;

  const wire = (tree: Record<string, string>) =>
    Object.entries(tree).map(([path, text]) => ({ path, content: Buffer.from(text).toString("base64"), encoding: "base64" as const, is_executable: false }));
  const approve = (requestId: string) => api().actOnTeamCatalogRequest(ORIGIN, "default", keys.adminKey, { action: "approve", requestId });
  const catalogVersion = async () => (await api().listTeamCatalog(ORIGIN, "default", keys.adminKey)).find((row) => row.name === NAME)?.version;
  /** The admin sends a package as a request and approves it: the catalog moves to the next version. */
  async function publishAsAdmin(tree: Record<string, string>, baseVersion: number, note: string) {
    const sent = await api().submitTeamCatalogRequest(ORIGIN, "default", keys.adminKey, { teamId, name: NAME, files: wire(tree), baseVersion, note });
    await approve(sent.requestId);
    return catalogVersion();
  }

  beforeAll(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    work = await mkdtemp(join(tmpdir(), "pam-e2e-team-"));
    core = spawn("node", ["--import", "tsx", join(__dirname, "support", "core-launcher.ts")], {
      cwd: CORE_DIR,
      env: { ...process.env, PORT: String(PORT), WORK_DIR: join(work, "core"), KEYS_FILE: join(work, "keys.json") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    core.stdout!.on("data", (chunk: Buffer) => (out += chunk.toString()));
    core.stderr!.on("data", (chunk: Buffer) => (out += chunk.toString()));
    await waitFor("core", () => out.includes("READY"), 90_000);
    keys = JSON.parse(await readFile(join(work, "keys.json"), "utf8"));
    const teams = await panelFetch(`${ORIGIN}/api/v1/meta/team/list`, { headers: { "x-tdai-user-key": keys.plugin.key }, body: "{}" });
    const listed = (await teams.json()) as { data?: { items: { team_id: string }[] } };
    if (!listed.data) throw new Error(`team list answered ${JSON.stringify(listed)}`);
    teamId = listed.data.items[0]!.team_id;
    a = await machine("machine-a", keys.plugin.key);
    b = await machine("machine-b", keys.seeder.key);
  }, 120_000);

  afterAll(async () => {
    abort.abort();
    core?.kill("SIGTERM");
    vi.restoreAllMocks();
    await rm(work, { recursive: true, force: true });
  });

  it("creates the plugin by a request, and both machines install version 1", async () => {
    expect(await publishAsAdmin(V1, 0, "first upload")).toBe(1);
    for (const m of [a, b]) {
      expect(await m.install()).toEqual({ ok: true });
      await m.sync();
      expect(await m.record()).toMatchObject({ version: 1 });
      expect(await m.read("skills/watch-pr/SKILL.md")).toBe(V1["skills/watch-pr/SKILL.md"]);
    }
  }, 60_000);

  it("keeps the edit of machine A through a sync, then sends it and the admin approves it", async () => {
    await a.write("skills/watch-pr/SKILL.md", WATCH("Stop after 30 minutes."));
    await a.write("skills/extra/SKILL.md", lines("# extra", "New skill."));
    await a.sync();
    expect(await a.read("skills/watch-pr/SKILL.md")).toContain("30 minutes");
    expect(await a.record()).toMatchObject({ version: 1 });
    const looked = await a.changes.changes({ source: "local", teamId, name: NAME });
    expect(looked).toMatchObject({ state: "ok", changes: { baseVersion: 1, totals: { files: 2 } } });

    const sent = await a.changes.send({ teamId, name: NAME, note: "longer wait, new skill" });
    if (sent.state !== "ok") throw new Error(sent.code);
    expect(sent.baseVersion).toBe(1);
    await approve(sent.requestId);
    expect(await catalogVersion()).toBe(2);
  }, 60_000);

  it("updates the unchanged copy of machine B and records where it came from; A adopts its approved copy", async () => {
    await b.sync();
    expect(await b.record()).toMatchObject({ version: 2, updatedFrom: 1 });
    expect(await b.read("skills/extra/SKILL.md")).toBe(lines("# extra", "New skill."));
    await a.sync();
    expect(await a.record()).toMatchObject({ version: 2 });
    expect(await a.changes.send({ teamId, name: NAME, note: "" })).toMatchObject({ state: "error", code: "no_changes" });
  }, 60_000);

  it("keeps a conflicting edit of machine B byte for byte, and compares it with the server version", async () => {
    // Machine A moves the catalog to version 3; machine B edited the same line of the same skill and another file.
    await a.write("skills/watch-pr/SKILL.md", WATCH("Stop after 45 minutes."));
    await a.write("skills/third/SKILL.md", lines("# third", "Third skill."));
    const sent = await a.changes.send({ teamId, name: NAME, note: "third" });
    if (sent.state !== "ok") throw new Error(sent.code);
    await approve(sent.requestId);
    expect(await catalogVersion()).toBe(3);

    const mine = WATCH("Stop after 20 minutes and post a comment.");
    await b.write("skills/watch-pr/SKILL.md", mine);
    await b.write("skills/notes/SKILL.md", lines("# notes", "Write the notes and keep them short.", "Show them to the user."));
    await b.sync();
    expect(await b.read("skills/watch-pr/SKILL.md")).toBe(mine);
    expect(await b.record()).toMatchObject({ version: 2 });

    const compared = await b.changes.changes({ source: "compare", teamId, name: NAME });
    if (compared.state !== "ok") throw new Error(compared.code);
    expect(compared.changes.baseVersion).toBe(3);
    expect(compared.changes.files.map((file) => [file.path, file.side])).toEqual([
      ["skills/notes/SKILL.md", "mine"],
      ["skills/third/SKILL.md", "server"],
      ["skills/watch-pr/SKILL.md", "both"],
    ]);
  }, 60_000);

  it("merges one file on its own and one conflict the member settles, then sends again", async () => {
    const prepared = await b.changes.mergePrepare({ teamId, name: NAME });
    if (prepared.state !== "ok") throw new Error(prepared.code);
    expect(prepared).toMatchObject({ baseVersion: 2, serverVersion: 3 });
    expect(prepared.files.map((file) => [file.path, file.state])).toEqual([
      ["skills/notes/SKILL.md", "auto"],
      ["skills/third/SKILL.md", "auto"],
      ["skills/watch-pr/SKILL.md", "conflict"],
    ]);
    expect(prepared.files[2]!.conflicts).toEqual([{ index: 0, line: 2, mine: "Stop after 20 minutes and post a comment.\n", server: "Stop after 45 minutes.\n", base: "Stop after 30 minutes.\n" }]);

    const accepted = await b.changes.mergeAccept({
      teamId,
      name: NAME,
      treeHash: prepared.treeHash,
      serverVersion: 3,
      results: [{ path: "skills/watch-pr/SKILL.md", index: 0, text: "Stop after 45 minutes and post a comment.\n" }],
      takes: [],
    });
    expect(accepted).toEqual({ state: "ok" });
    expect(await b.read("skills/watch-pr/SKILL.md")).toBe(WATCH("Stop after 45 minutes and post a comment."));
    expect(await b.read("skills/notes/SKILL.md")).toContain("keep them short");
    expect(await b.read("skills/third/SKILL.md")).toBe(lines("# third", "Third skill."));
    expect(await b.record()).toMatchObject({ version: 3 });

    const again = await b.changes.send({ teamId, name: NAME, note: "merged" });
    expect(again).toMatchObject({ state: "ok", baseVersion: 3 });
    if (again.state === "ok") await approve(again.requestId);
    expect(await catalogVersion()).toBe(4);
  }, 60_000);
});
