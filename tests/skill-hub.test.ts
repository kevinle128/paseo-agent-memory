import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePaths } from "../server/harness-paths";
import { createInventoryApi } from "../server/inventory-api";
import { buildSyncReport, createSkillHub } from "../server/skill-hub";
import { createStore, type CredentialFile } from "../server/store";
import { HubSyncIssue, HubSyncReport } from "../shared/skill-hub";
import { hashTeamCatalogFiles } from "../server/team-catalog";

const SECRET = "pam-test-key-9f3a/SECRET";
const PATH = "/Users/secret/alpha-skill";
const NOW = Date.parse("2026-06-01T00:00:00.000Z");

let tmp = "";
let logs: string[];

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "skill-hub-"));
  logs = [];
  for (const method of ["log", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(tmp, { recursive: true, force: true });
});

function credential(overrides?: Partial<CredentialFile>): CredentialFile {
  return {
    version: 1,
    origin: "https://panel.example",
    instanceId: "inst-1",
    installId: "install-1234",
    keyId: "key-1234",
    key: SECRET,
    expiresAt: "2026-12-01T00:00:00.000Z",
    account: { userId: "u1", username: "ada", email: "ada@example.com" },
    teams: [{ name: "studio" }],
    deviceName: "laptop",
    savedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

async function fixture(fetchImpl: typeof fetch) {
  const dir = join(tmp, "store");
  await mkdir(dir, { recursive: true });
  const store = createStore(dir);
  await store.writeCredential(credential());
  await store.writeManaged({
    version: 1,
    symlinks: [{ target: PATH, source: `${PATH}/link` }],
    agyPlugins: [],
    cursorPlugins: [],
    claudePlugins: [], codexPlugins: [], catalogItems: [
      {
        kind: "skill",
        name: "alpha-skill",
        teamId: "team-1",
        itemId: "item-1",
        version: 3,
        contentHash: "a".repeat(64),
      },
    ],
  });
  const lifetime = new AbortController();
  const hub = createSkillHub({
    store,
    readSettings: async () => ({ origin: "https://panel.example", deviceName: "laptop", instanceId: "inst-1" }),
    api: createInventoryApi({ fetch: fetchImpl, signal: lifetime.signal, timeoutMs: 1000 }),
    readMcpEnabled: async () => true,
    detectHarnesses: async () => ["cursor", "claude"],
    now: () => NOW,
  });
  return { hub, lifetime };
}

describe("skill.hub read", () => {
  it("returns signed_out without calling the panel when there is no credential", async () => {
    const dir = join(tmp, "empty");
    await mkdir(dir, { recursive: true });
    const fetchImpl = vi.fn<typeof fetch>();
    const hub = createSkillHub({
      store: createStore(dir),
      readSettings: async () => ({ origin: "https://panel.example", deviceName: "laptop", instanceId: "inst-1" }),
      api: createInventoryApi({ fetch: fetchImpl, signal: new AbortController().signal }),
      readMcpEnabled: async () => true,
      detectHarnesses: async () => ["claude"],
      now: () => NOW,
    });
    await expect(hub.read()).resolves.toEqual({ state: "signed_out" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("returns signed_out without calling the panel when the credential is expired or invalid", async () => {
    for (const expiresAt of [new Date(NOW).toISOString(), new Date(NOW - 60_000).toISOString(), "not-a-date"]) {
      const dir = join(tmp, `expired-${expiresAt.replace(/[^a-z0-9]/gi, "_")}`);
      await mkdir(dir, { recursive: true });
      const store = createStore(dir);
      await store.writeCredential(credential({ expiresAt }));
      const fetchImpl = vi.fn<typeof fetch>();
      const hub = createSkillHub({
        store,
        readSettings: async () => ({ origin: "https://panel.example", deviceName: "laptop", instanceId: "inst-1" }),
        api: createInventoryApi({ fetch: fetchImpl, signal: new AbortController().signal }),
        readMcpEnabled: async () => true,
        detectHarnesses: async () => ["claude"],
        now: () => NOW,
      });
      await expect(hub.read()).resolves.toEqual({ state: "signed_out" });
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it("returns signed_out without calling the panel when the server origin changed", async () => {
    const dir = join(tmp, "origin-mismatch");
    await mkdir(dir, { recursive: true });
    const store = createStore(dir);
    await store.writeCredential(credential({ origin: "https://panel.example" }));
    const fetchImpl = vi.fn<typeof fetch>();
    const hub = createSkillHub({
      store,
      readSettings: async () => ({ origin: "https://other.example", deviceName: "laptop", instanceId: "inst-1" }),
      api: createInventoryApi({ fetch: fetchImpl, signal: new AbortController().signal }),
      readMcpEnabled: async () => true,
      detectHarnesses: async () => ["claude"],
      now: () => NOW,
    });
    await expect(hub.read()).resolves.toEqual({ state: "signed_out" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("drops catalog items whose name contains the credential key", async () => {
    const plainKey = "pam-test-key-9f3a-SECRET";
    const dir = join(tmp, "catalog-secret-name");
    await mkdir(dir, { recursive: true });
    const store = createStore(dir);
    await store.writeCredential(credential({ key: plainKey }));
    const lifetime = new AbortController();
    const hub = createSkillHub({
      store,
      readSettings: async () => ({ origin: "https://panel.example", deviceName: "laptop", instanceId: "inst-1" }),
      api: createInventoryApi({
        fetch: async (url) => {
          if (String(url).endsWith("/api/v1/skill/team-catalog/list")) {
            return jsonResponse({
              code: 0,
              data: {
                items: [
                  {
                    item_id: "item-1",
                    team_id: "team-1",
                    kind: "skill",
                    name: plainKey,
                    description: "leaked in name",
                    version: 1,
                    content_hash: "a".repeat(64),
                    file_count: 1,
                    total_bytes: 10,
                    updated_by: "ada",
                    created_at_ms: NOW,
                    updated_at_ms: NOW,
                  },
                ],
              },
            });
          }
          return jsonResponse({ code: 0, data: { items: [] } });
        },
        signal: lifetime.signal,
        timeoutMs: 1000,
      }),
      readMcpEnabled: async () => true,
      detectHarnesses: async () => ["claude"],
      now: () => NOW,
    });
    try {
      const snapshot = await hub.read();
      expect(snapshot.state).toBe("connected");
      if (snapshot.state !== "connected") return;
      expect(snapshot.catalog).toEqual([]);
      expect(JSON.stringify(snapshot)).not.toContain(plainKey);
    } finally {
      lifetime.abort();
    }
  });

  it("accepts the removed skills of an issue and still refuses a field it does not know", () => {
    const issue = { kind: "plugin", name: "pengi", teamId: "t1", code: "removal_held", removedSkills: ["review"] };
    expect(HubSyncIssue.safeParse(issue).success).toBe(true);
    expect(HubSyncIssue.safeParse({ ...issue, extra: true }).success).toBe(false);
  });

  it("passes the last pull report and drops an issue whose name holds the key", async () => {
    const plainKey = "pam-test-key-sync-SECRET";
    const dir = join(tmp, "sync-report");
    await mkdir(dir, { recursive: true });
    const store = createStore(dir);
    await store.writeCredential(credential({ key: plainKey }));
    const lifetime = new AbortController();
    const report = {
      listFailed: false,
      delivered: [
        { kind: "plugin" as const, name: "pengi", teamId: "t1", targetId: "claude" as const },
        { kind: "skill" as const, name: "bad%name", teamId: "t1", targetId: "claude" as const },
      ],
      issues: [
        { kind: "plugin" as const, name: "pengi", teamId: "t1", code: "claude_plugin_command_failed" as const, targetId: "claude" as const },
        { kind: "skill" as const, name: plainKey, teamId: "t1", code: "download_failed" as const },
        { kind: "skill" as const, name: "ok-name", teamId: plainKey, code: "download_failed" as const },
        { kind: "skill" as const, name: "bad:name~1", teamId: "t1", code: "package_rejected" as const },
        { kind: "plugin" as const, name: "pengi", teamId: "t1", code: "removal_held" as const, removedSkills: ["review", plainKey, "../escape"] },
        { kind: "plugin" as const, name: "other", teamId: "t1", code: "removal_held" as const, removedSkills: [plainKey] },
      ],
      merges: [
        { name: "pengi", teamId: "t1", version: 2, outcome: "conflict" as const, paths: ["a.md", `${plainKey}.md`] },
        { name: plainKey, teamId: "t1", version: 2, outcome: "waiting" as const },
        // Nothing that may be shown is left of its files, and "no files" would say another thing.
        { name: "hidden", teamId: "t1", version: 2, outcome: "conflict" as const, paths: [plainKey] },
        { name: "unknown", teamId: "t1", version: 2, outcome: "conflict" as const, paths: [] },
        { name: "tool", teamId: "t1", version: 2, outcome: "not_possible" as const, code: "unsendable_files" as const, paths: [plainKey], backup: `~/${plainKey}` },
      ],
    };
    let owner = "u1";
    const hub = createSkillHub({
      store,
      readSettings: async () => ({ origin: "https://panel.example", deviceName: "laptop", instanceId: "inst-1" }),
      api: createInventoryApi({ fetch: async () => jsonResponse({ code: 0, data: { items: [] } }), signal: lifetime.signal, timeoutMs: 1000 }),
      readMcpEnabled: async () => true,
      detectHarnesses: async () => ["claude"],
      readSyncReport: () => ({ userId: owner, report }),
      now: () => NOW,
    });
    try {
      const snapshot = await hub.read();
      if (snapshot.state !== "connected") throw new Error("expected connected");
      // A removed skill comes from a file path of the server, so a name that would not be shown is left out.
      const kept = { ...report.issues[4]!, removedSkills: ["review"] };
      expect(snapshot.sync).toEqual({
        listFailed: false,
        delivered: [report.delivered[0]],
        issues: [report.issues[0], kept],
        merges: [
          { ...report.merges[0]!, paths: ["a.md"] },
          report.merges[3],
          { name: "tool", teamId: "t1", version: 2, outcome: "not_possible", code: "unsendable_files" },
        ],
      });
      expect(JSON.stringify(snapshot)).not.toContain(plainKey);
      // A report made for another account is not shown to this one.
      owner = "someone-else";
      const other = await hub.read();
      if (other.state !== "connected") throw new Error("expected connected");
      expect(other.sync).toBeUndefined();
    } finally {
      lifetime.abort();
    }
  });

  it("reads catalog, usage and managed data without keeping a key or a local path", async () => {
    const seen: string[] = [];
    const { hub, lifetime } = await fixture(async (url, init) => {
      const href = String(url);
      seen.push(href);
      const header = new Headers(init?.headers).get("x-tdai-user-key");
      expect(header).toBe(SECRET);
      if (href.endsWith("/api/v1/skill/team-catalog/list")) {
        return jsonResponse({
          code: 0,
          data: {
            items: [
              {
                item_id: "item-1",
                team_id: "team-1",
                kind: "plugin",
                name: "alpha-skill",
                description: `safe ${SECRET}`,
                version: 3,
                content_hash: "a".repeat(64),
                file_count: 1,
                total_bytes: 10,
                updated_by: "ada",
                approved_by: "usr-bob",
                note: "fix the build",
                created_at_ms: NOW,
                updated_at_ms: NOW,
              },
              {
                // The team catalog holds plugins only: a skill item is not shown.
                item_id: "item-3",
                team_id: "team-1",
                kind: "skill",
                name: "beta-skill",
                description: "old skill item",
                version: 1,
                content_hash: "c".repeat(64),
                file_count: 1,
                total_bytes: 10,
                updated_by: "ada",
                created_at_ms: NOW,
                updated_at_ms: NOW,
              },
              {
                item_id: "item-2",
                team_id: "team-1",
                kind: "plugin",
                name: "../secret",
                description: "nope",
                version: 1,
                content_hash: "b".repeat(64),
                file_count: 1,
                total_bytes: 10,
                updated_by: "ada",
                created_at_ms: NOW,
                updated_at_ms: NOW,
              },
            ],
          },
        });
      }
      if (href.endsWith("/api/v1/meta/team/list")) {
        return jsonResponse({ code: 0, data: { items: [{ team_id: "team-1", name: `game-studio ${SECRET}`, status: "active" }, { team_id: "team-2", name: "tools" }] } });
      }
      if (href.endsWith("/api/v1/skill/team-catalog/request/list")) return jsonResponse({ code: 0, data: { review: [], mine: [] } });
      if (href.endsWith("/api/v1/skill/usage/list")) {
        return jsonResponse({
          code: 0,
          data: {
            items: [
              { skill_name: "alpha-skill", harness: "claude", used_at_ms: NOW, outcome: "completed", relative_path: "alpha-skill/SKILL.md" },
              { skill_name: "alpha-skill", relative_path: PATH, token: SECRET },
            ],
          },
        });
      }
      throw new Error(`unexpected ${href} ${SECRET}`);
    });
    try {
      const snapshot = await hub.read();
      expect(snapshot.state).toBe("connected");
      if (snapshot.state !== "connected") return;
      expect(snapshot.catalog.map((item) => item.name)).toEqual(["alpha-skill"]);
      expect(snapshot.catalog[0]?.description).toBe("");
      expect(snapshot.catalog[0]).toMatchObject({ note: "fix the build", approvedBy: "usr-bob" });
      expect(snapshot.usage).toEqual([
        expect.objectContaining({ skillName: "alpha-skill", outcome: "completed", relativePath: "alpha-skill/SKILL.md" }),
      ]);
      expect(snapshot.managed).toEqual([{ kind: "skill", name: "alpha-skill", teamId: "team-1", itemId: "item-1", version: 3 }]);
      expect(snapshot.harnesses).toEqual(["claude", "cursor"]);
      expect(snapshot.mcpEnabled).toBe(true);
      expect(snapshot.email).toBe("ada@example.com");
      const encoded = JSON.stringify(snapshot);
      expect(encoded).not.toContain(SECRET);
      expect(encoded).not.toContain(PATH);
      expect(logs.join("\n")).not.toContain(SECRET);
      expect(logs.join("\n")).not.toContain(PATH);
      expect(seen).toEqual(expect.arrayContaining([
        "https://panel.example/api/v1/skill/team-catalog/list",
        "https://panel.example/api/v1/skill/usage/list",
        "https://panel.example/api/v1/meta/team/list",
      ]));
      expect(seen).toHaveLength(4);
      expect(snapshot.requests).toEqual({ review: [], mine: [] });
      // The team name only labels a note, and a name that holds the key is dropped.
      expect(snapshot.catalog[0]?.teamName).toBeUndefined();
    } finally {
      lifetime.abort();
    }
  });

  it("names the team of a catalog item, and leaves the name out when the team list fails", async () => {
    const item = { item_id: "item-1", team_id: "team-1", kind: "plugin", name: "pengi", description: "", version: 1, content_hash: "a".repeat(64), file_count: 1, total_bytes: 1, updated_by: "ada", created_at_ms: NOW, updated_at_ms: NOW };
    for (const teamsWork of [true, false]) {
      const { hub, lifetime } = await fixture(async (url) => {
        const href = String(url);
        if (href.endsWith("/api/v1/skill/team-catalog/list")) return jsonResponse({ code: 0, data: { items: [item] } });
        if (href.endsWith("/api/v1/meta/team/list")) {
          return teamsWork ? jsonResponse({ code: 0, data: { items: [{ team_id: "team-1", name: "game-studio" }] } }) : jsonResponse({ code: 50000 }, 500);
        }
        return jsonResponse({ code: 0, data: { items: [] } });
      });
      try {
        const snapshot = await hub.read();
        if (snapshot.state !== "connected") throw new Error("expected connected");
        expect(snapshot.catalog[0]?.teamName).toBe(teamsWork ? "game-studio" : undefined);
        expect(snapshot.catalog).toHaveLength(1);
      } finally {
        lifetime.abort();
      }
    }
  });

  it("keeps the screen data when usage is unsupported and when the panel errors", async () => {
    const cases: Array<{ status: number; body: unknown; error: string }> = [
      { status: 404, body: { code: 404, token: SECRET, path: PATH }, error: "unsupported" },
      { status: 500, body: { code: 50000, token: SECRET, path: PATH }, error: "server_unavailable" },
      { status: 401, body: { code: 401, token: SECRET }, error: "auth_failed" },
    ];
    for (const item of cases) {
      logs.length = 0;
      const { hub, lifetime } = await fixture(async (url) => {
        const href = String(url);
        if (href.endsWith("/team-catalog/list")) {
          return jsonResponse({ code: 0, data: { items: [] } });
        }
        return jsonResponse(item.body, item.status);
      });
      try {
        const snapshot = await hub.read();
        expect(snapshot.state).toBe("connected");
        if (snapshot.state !== "connected") continue;
        expect(snapshot.usage).toEqual([]);
        expect(snapshot.usageError).toBe(item.error);
        expect(snapshot.catalog).toEqual([]);
        const encoded = JSON.stringify(snapshot) + logs.join("\n");
        expect(encoded).not.toContain(SECRET);
        expect(encoded).not.toContain(PATH);
      } finally {
        lifetime.abort();
      }
    }

    logs.length = 0;
    const { hub, lifetime } = await fixture(async (url) => {
      const href = String(url);
      if (href.endsWith("/team-catalog/list")) throw new Error(`catalog ${SECRET} ${PATH}`);
      return jsonResponse({
        code: 0,
        data: { items: [{ skill_name: "alpha-skill", used_at_ms: NOW, outcome: "completed" }] },
      });
    });
    try {
      const snapshot = await hub.read();
      expect(snapshot.state).toBe("connected");
      if (snapshot.state !== "connected") return;
      expect(snapshot.catalog).toEqual([]);
      expect(snapshot.catalogError).toBe("network");
      expect(snapshot.usage).toEqual([expect.objectContaining({ skillName: "alpha-skill", outcome: "completed" })]);
      const encoded = JSON.stringify(snapshot) + logs.join("\n");
      expect(encoded).not.toContain(SECRET);
      expect(encoded).not.toContain(PATH);
    } finally {
      lifetime.abort();
    }
  });

  it("reports a network failure without the key that the transport put in the error", async () => {
    const { hub, lifetime } = await fixture(async (url) => {
      const href = String(url);
      if (href.endsWith("/team-catalog/list")) return jsonResponse({ code: 0, data: { items: [] } });
      throw new Error(`connect ${SECRET} ${PATH}`);
    });
    try {
      const snapshot = await hub.read();
      expect(snapshot.state).toBe("connected");
      if (snapshot.state !== "connected") return;
      expect(snapshot.usageError).toBe("network");
      expect(snapshot.usage).toEqual([]);
      const encoded = JSON.stringify(snapshot) + logs.join("\n");
      expect(encoded).not.toContain(SECRET);
      expect(encoded).not.toContain(PATH);
    } finally {
      lifetime.abort();
    }
  });

  it("lists the plugins the signed-in account asked for, installed or not, and no other account's", async () => {
    const storeDir = join(tmp, "store-requested");
    await mkdir(storeDir, { recursive: true });
    const store = createStore(storeDir);
    await store.writeCredential(credential());
    await store.writeManaged({
      version: 1,
      symlinks: [],
      agyPlugins: [],
      cursorPlugins: [],
      claudePlugins: [],
      codexPlugins: [],
      catalogItems: [],
      optedIn: [
        { teamId: "team-1", name: "failed-download", userId: "u1" },
        { teamId: "team-2", name: "someone-elses", userId: "u2" },
        // Saved values that are a path, or carry the key, never reach the snapshot.
        { teamId: "/Users/secret/team", name: "path-team", userId: "u1" },
        { teamId: `team-${SECRET}`, name: "key-team", userId: "u1" },
        { teamId: "team-1", name: `with-${SECRET}`, userId: "u1" },
        { teamId: "team-1", name: "../escape", userId: "u1" },
      ],
    });
    const lifetime = new AbortController();
    const hub = createSkillHub({
      store,
      readSettings: async () => ({ origin: "https://panel.example", deviceName: "laptop", instanceId: "inst-1" }),
      api: createInventoryApi({ fetch: async () => jsonResponse({ code: 0, data: { items: [] } }), signal: lifetime.signal, timeoutMs: 1000 }),
      readMcpEnabled: async () => true,
      detectHarnesses: async () => ["claude"],
      now: () => NOW,
    });
    try {
      const snapshot = await hub.read();
      if (snapshot.state !== "connected") throw new Error("expected connected");
      expect(snapshot.requested).toEqual([{ teamId: "team-1", name: "failed-download" }]);
    } finally {
      lifetime.abort();
    }
  });

  it("lists managed plugin skills only inside the catalog root, keeps empty arrays for zero-skill plugins, and marks only a copy that differs from the install", async () => {
    const INSTALLED_HASH = hashTeamCatalogFiles([{ path: "skills/alpha/SKILL.md", bytes: Buffer.from("# alpha\n"), executable: false }]);
    const home = join(tmp, "home");
    const storeDir = join(tmp, "store-paths");
    await mkdir(storeDir, { recursive: true });
    const pluginsDir = join(home, ".agent-memory", "plugins");
    await mkdir(join(pluginsDir, "with-skill", "skills", "alpha"), { recursive: true });
    await writeFile(join(pluginsDir, "with-skill", "skills", "alpha", "SKILL.md"), "# alpha\n");
    await mkdir(join(pluginsDir, "empty-plugin"), { recursive: true });
    const outside = join(tmp, "outside-plugin");
    await mkdir(join(outside, "skills", "leaked"), { recursive: true });
    await writeFile(join(outside, "skills", "leaked", "SKILL.md"), "# leaked\n");
    await symlink(outside, join(pluginsDir, "escaped"));

    const store = createStore(storeDir);
    await store.writeCredential(credential());
    await store.writeManaged({
      version: 1,
      symlinks: [],
      agyPlugins: [],
      cursorPlugins: [],
      claudePlugins: [], codexPlugins: [], catalogItems: [
        { kind: "plugin", name: "with-skill", teamId: "team-1", itemId: "i1", version: 2, contentHash: INSTALLED_HASH, updatedFrom: 1, backup: "~/data/skill-backups/with-skill-1" },
        { kind: "plugin", name: "empty-plugin", teamId: "team-1", itemId: "i2", version: 1, contentHash: "b".repeat(64) },
        { kind: "plugin", name: "escaped", teamId: "team-1", itemId: "i3", version: 1, contentHash: "c".repeat(64) },
      ],
    });
    const lifetime = new AbortController();
    const hub = createSkillHub({
      store,
      paths: resolvePaths({ SHELL: "/bin/zsh" }, home),
      readSettings: async () => ({ origin: "https://panel.example", deviceName: "laptop", instanceId: "inst-1" }),
      api: createInventoryApi({ fetch: async () => jsonResponse({ code: 0, data: { items: [] } }), signal: lifetime.signal, timeoutMs: 1000 }),
      readMcpEnabled: async () => true,
      detectHarnesses: async () => ["claude"],
      now: () => NOW,
    });
    try {
      const snapshot = await hub.read();
      if (snapshot.state !== "connected") throw new Error("expected connected");
      expect(snapshot.managed).toEqual([
        { kind: "plugin", name: "with-skill", teamId: "team-1", itemId: "i1", version: 2, skills: ["alpha"], updatedFrom: 1, backup: "~/data/skill-backups/with-skill-1" },
        { kind: "plugin", name: "empty-plugin", teamId: "team-1", itemId: "i2", version: 1, skills: [], local: "changed", localHash: hashTeamCatalogFiles([]) },
        { kind: "plugin", name: "escaped", teamId: "team-1", itemId: "i3", version: 1 },
      ]);
    } finally {
      lifetime.abort();
    }
  });
});

describe("skill.hub read of a copy that equals the catalog version", () => {
  const skill = (text: string) => [{ path: "skills/a/SKILL.md", bytes: Buffer.from(text), executable: false }];
  const EQUAL = hashTeamCatalogFiles(skill("new"));
  const catalogRow = (contentHash: string, teamId = "team-1") => ({
    item_id: "i1", team_id: teamId, kind: "plugin", name: "pack", description: "", version: 9, content_hash: contentHash,
    file_count: 1, total_bytes: 3, updated_by: "ada", created_at_ms: NOW, updated_at_ms: NOW,
  });

  /** The record says version 8; the folder holds `text` and the `extra` files. */
  async function read(list: () => Promise<unknown[]>, text = "new", extra: string[] = [], heldVersion?: number) {
    const home = join(tmp, "home");
    const storeDir = join(tmp, "store-equal");
    const plugin = join(home, ".agent-memory", "plugins", "pack");
    await mkdir(join(plugin, "skills", "a"), { recursive: true });
    await mkdir(storeDir, { recursive: true });
    await writeFile(join(plugin, "skills", "a", "SKILL.md"), text);
    for (const path of extra) await writeFile(join(plugin, path), "x");
    const store = createStore(storeDir);
    await store.writeCredential(credential());
    await store.writeManaged({
      version: 1, symlinks: [], agyPlugins: [], cursorPlugins: [], claudePlugins: [], codexPlugins: [],
      catalogItems: [{ kind: "plugin", name: "pack", teamId: "team-1", itemId: "i1", version: 8, contentHash: hashTeamCatalogFiles(skill("old")), updatedFrom: 7, backup: "~/data/skill-backups/pack-1", ...(heldVersion === undefined ? {} : { held: { version: heldVersion, contentHash: EQUAL, diskHash: EQUAL, executables: [] } }) }],
    });
    const saved = async () => Promise.all((await readdir(storeDir)).sort().map((name) => readFile(join(storeDir, name), "utf8")));
    const before = await saved();
    const hub = createSkillHub({
      store,
      paths: resolvePaths({ SHELL: "/bin/zsh" }, home),
      readSettings: async () => ({ origin: "https://panel.example", deviceName: "laptop", instanceId: "inst-1" }),
      api: { listTeamCatalog: list, listUsage: async () => [] } as never,
      readMcpEnabled: async () => true,
      detectHarnesses: async () => ["claude"],
      now: () => NOW,
    });
    const snapshot = await hub.read();
    if (snapshot.state !== "connected") throw new Error("expected connected");
    expect(await saved()).toEqual(before);
    return snapshot.managed[0]!;
  }

  const item = { kind: "plugin", name: "pack", teamId: "team-1", itemId: "i1", skills: ["a"] };
  const held = { ...item, version: 8, local: "changed", updatedFrom: 7, backup: "~/data/skill-backups/pack-1" };

  it.each([
    ["the catalog is read", async () => [catalogRow(EQUAL)], "mine"],
    ["the catalog cannot be read", async () => Promise.reject(new Error("down")), "mine"],
  ] as const)("says which team version the tools run while the copy has changes and %s", async (_label, list, text) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await read(list, text, [], 9)).toMatchObject({ local: "changed", version: 8, toolsVersion: 9 });
  });

  it("names no version for the tools once the copy equals the catalog version", async () => {
    expect(await read(async () => [catalogRow(EQUAL)], "new", [], 9)).toEqual({ ...item, version: 9 });
  });

  it.each([
    ["as it is", EQUAL],
    ["in upper case", EQUAL.toUpperCase()],
  ])("gives the catalog version with no change, for a catalog hash %s, and writes nothing", async (_label, hash) => {
    expect(await read(async () => [catalogRow(hash)])).toEqual({ ...item, version: 9 });
  });

  const secret = [".", "env"].join("");
  it.each([
    ["a real difference", async () => [catalogRow(EQUAL)], "mine", []],
    ["a file that a request cannot carry", async () => [catalogRow(EQUAL)], "new", [secret]],
    ["an equal hash in another team", async () => [catalogRow(EQUAL, "team-2")], "new", []],
    ["a catalog that cannot be read", async () => Promise.reject(new Error("down")), "new", []],
  ] as const)("keeps the recorded version and the change for %s", async (_label, list, text, extra) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await read(list, text, [...extra])).toMatchObject(held);
  });
});

describe("skill.hub requests", () => {
  const ID = "tcreq-AbCdEf123456";
  const row = (extra: Record<string, unknown> = {}) => ({
    request_id: ID,
    team_id: "team-1",
    kind: "plugin",
    name: "pack",
    description: "d",
    file_count: 2,
    total_bytes: 10,
    base_version: 0,
    submitted_by: "usr-ann",
    submitted_at_ms: 1000,
    status: "pending",
    reject_reason: null,
    result_version: null,
    ...extra,
  });
  const fetchWith = (requests: () => Response) =>
    vi.fn<typeof fetch>(async (input) => {
      const href = String(input);
      if (href.endsWith("/team-catalog/request/list")) return requests();
      if (href.endsWith("/team-catalog/list") || href.endsWith("/usage/list")) return jsonResponse({ code: 0, data: { items: [] } });
      if (href.endsWith("/meta/team/list")) return jsonResponse({ code: 0, data: { items: [{ team_id: "team-1", name: "studio", status: "active" }] } });
      throw new Error(`unexpected ${href}`);
    });

  it("lists what waits for an admin and the account's own uploads, with the reason of a rejection", async () => {
    const { hub, lifetime } = await fixture(
      fetchWith(() =>
        jsonResponse({
          code: 0,
          data: {
            review: [row(), row({ request_id: "tcreq-ZzYyXx987654", status: "approved" })],
            mine: [row({ status: "rejected", reject_reason: "too big" }), row({ request_id: "tcreq-ZzYyXx987654", status: "approved", result_version: 2 })],
          },
        }),
      ),
    );
    try {
      const snapshot = await hub.read();
      if (snapshot.state !== "connected") throw new Error("expected connected");
      // Only a pending request is in the admin queue, whatever the list sent.
      expect(snapshot.requests?.review).toEqual([
        { requestId: ID, teamId: "team-1", teamName: "studio", name: "pack", description: "d", fileCount: 2, totalBytes: 10, submittedBy: "usr-ann", submittedAtMs: 1000, status: "pending", baseVersion: 0 },
      ]);
      expect(snapshot.requests?.mine).toEqual([
        expect.objectContaining({ status: "rejected", rejectReason: "too big" }),
        expect.objectContaining({ status: "approved", resultVersion: 2 }),
      ]);
      expect(snapshot.requestsError).toBeUndefined();
    } finally {
      lifetime.abort();
    }
  });

  it("carries the base version, the hash, the note and the decider of a request, and drops a note that holds the key", async () => {
    const { hub, lifetime } = await fixture(
      fetchWith(() =>
        jsonResponse({
          code: 0,
          data: {
            review: [],
            mine: [
              row({ base_version: 3, content_hash: "A".repeat(64), note: "fix the build", status: "approved", decided_by: "usr-bob", result_version: 4 }),
              row({ request_id: "tcreq-ZzYyXx987654", note: `leak ${SECRET}` }),
            ],
          },
        }),
      ),
    );
    try {
      const snapshot = await hub.read();
      if (snapshot.state !== "connected") throw new Error("expected connected");
      expect(snapshot.requests?.mine[0]).toMatchObject({ baseVersion: 3, contentHash: "a".repeat(64), note: "fix the build", decidedBy: "usr-bob" });
      expect(snapshot.requests?.mine[1]).not.toHaveProperty("note");
      expect(JSON.stringify(snapshot)).not.toContain(SECRET);
    } finally {
      lifetime.abort();
    }
  });

  it("passes every field through the same filters as the catalog: no key, no control character, no path-like name", async () => {
    const { hub, lifetime } = await fixture(
      fetchWith(() =>
        jsonResponse({
          code: 0,
          data: {
            review: [
              row({ description: `see ${SECRET}`, submitted_by: `u\u202Eser-${SECRET}` }),
              row({ request_id: "tcreq-bad", name: "bad id" }),
              row({ request_id: "tcreq-AAAAAAAAAAAA", name: "../evil" }),
              row({ request_id: "tcreq-BBBBBBBBBBBB", team_id: `team-${SECRET}` }),
              row({ request_id: "tcreq-CCCCCCCCCCCC", file_count: -1 }),
            ],
            mine: [row({ status: "rejected", reject_reason: `no\u0007 ${SECRET} please`.repeat(2) })],
          },
        }),
      ),
    );
    try {
      const snapshot = await hub.read();
      if (snapshot.state !== "connected") throw new Error("expected connected");
      expect(snapshot.requests?.review).toHaveLength(1);
      expect(snapshot.requests?.review[0]).toMatchObject({ description: "", submittedBy: "" });
      // A reason that holds the key is dropped whole; the row stays.
      expect(snapshot.requests?.mine[0]?.rejectReason).toBeUndefined();
      expect(JSON.stringify(snapshot)).not.toContain(SECRET);
      expect(logs.join("\n")).not.toContain(SECRET);
    } finally {
      lifetime.abort();
    }
  });

  it("reports a server without the request routes as unsupported, and any other failure by its kind, and keeps the rest of the snapshot", async () => {
    const old = await fixture(fetchWith(() => jsonResponse({ code: 404, message: "UNKNOWN_SKILL_ACTION" }, 404)));
    try {
      const snapshot = await old.hub.read();
      if (snapshot.state !== "connected") throw new Error("expected connected");
      expect(snapshot.requestsError).toBe("unsupported");
      expect(snapshot.requests).toBeUndefined();
      expect(snapshot.catalogError).toBeUndefined();
    } finally {
      old.lifetime.abort();
    }
    const down = await fixture(fetchWith(() => jsonResponse({ code: 50_001, message: "boom" }, 502)));
    try {
      const snapshot = await down.hub.read();
      if (snapshot.state !== "connected") throw new Error("expected connected");
      expect(snapshot.requestsError).toBe("server_unavailable");
    } finally {
      down.lifetime.abort();
    }
  });
});

describe("buildSyncReport with the merges of the sync", () => {
  const owners = new Map([["plugin\0pack", "team-a"], ["plugin\0tool", "team-a"]]);
  const empty = { targets: [], tools: [], conflicts: [], limitations: [], delivered: [], replaced: [] };
  const merge = { teamId: "team-a", version: 2 };
  const held = (name: string) => ({ kind: "plugin" as const, name, teamId: "team-a", code: "removal_held" as const, removedSkills: ["a"] });

  it("keeps what the card has to say, and no merge that was done", () => {
    const report = buildSyncReport({
      pulled: { userId: "u1", listFailed: false, issues: [held("pack"), held("tool")] },
      report: empty,
      owners,
      previous: undefined,
      merges: [
        { ...merge, name: "pack", outcome: "merged" },
        { ...merge, name: "tool", outcome: "not_possible", code: "write_failed", paths: ["x"], backup: "~/copy" },
      ],
    });
    expect(report.merges).toEqual([{ ...merge, name: "tool", outcome: "not_possible", code: "write_failed", paths: ["x"], backup: "~/copy" }]);
    // The folder of a merged plugin holds the removed skills no more, so nothing says that it does.
    expect(report.issues).toEqual([held("tool")]);
    expect(HubSyncReport.parse(report)).toEqual(report);
  });

  it("has no list when there is nothing to say", () => {
    const report = buildSyncReport({ pulled: { userId: "u1", listFailed: false, issues: [] }, report: empty, owners, previous: undefined, merges: [{ ...merge, name: "pack", outcome: "merged" }] });
    expect(report).not.toHaveProperty("merges");
  });
});

describe("buildSyncReport", () => {
  const owners = new Map([["plugin\0pack", "team-a"]]);
  const pulled = { userId: "u1", listFailed: false, issues: [] };
  const empty = { targets: [], tools: [], conflicts: [], limitations: [], delivered: [], replaced: [] };

  it("names the team and the tool of hooks that are not on", () => {
    const report = buildSyncReport({
      pulled,
      report: { ...empty, limitations: [{ code: "plugin_hooks_off", targetId: "codex", name: "pack" }, { code: "plugin_hooks_off", targetId: "agy", name: "stranger" }] },
      owners,
      previous: undefined,
    });
    expect(report.issues).toEqual([{ kind: "plugin", name: "pack", teamId: "team-a", code: "plugin_hooks_off", targetId: "codex" }]);
    expect(HubSyncIssue.parse(report.issues[0])).toEqual(report.issues[0]);
  });

  it("reports a replaced copy per tool, and keeps the note on later pulls of the same user", () => {
    const first = buildSyncReport({
      pulled: { ...pulled, issues: [{ kind: "plugin", name: "pack", teamId: "team-a", code: "replaced_local_copy" }] },
      report: { ...empty, replaced: [{ kind: "plugin", name: "pack", targetId: "cursor" }, { kind: "plugin", name: "stranger", targetId: "agy" }] },
      owners,
      previous: undefined,
    });
    expect(first.issues).toEqual([
      { kind: "plugin", name: "pack", teamId: "team-a", code: "replaced_local_copy" },
      { kind: "plugin", name: "pack", teamId: "team-a", code: "replaced_local_copy", targetId: "cursor" },
    ]);
    const later = buildSyncReport({ pulled, report: empty, owners, previous: { userId: "u1", report: first } });
    expect(later.issues).toEqual(first.issues);
    expect(buildSyncReport({ pulled, report: empty, owners, previous: { userId: "u2", report: first } }).issues).toEqual([]);
    // Once that team copy is no longer installed, the note goes.
    expect(buildSyncReport({ pulled, report: empty, owners: new Map(), previous: { userId: "u1", report: first } }).issues).toEqual([]);
  });
});
