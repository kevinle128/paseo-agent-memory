import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureDataDir, resolveDataDir } from "../server/data-dir";
import { adoptOptIns, createStore, optedInOf, type CredentialFile, type PendingFile } from "../server/store";

let dir: string;
beforeEach(async () => {
  dir = join(await mkdtemp(join(tmpdir(), "pam-store-")), "data");
  await ensureDataDir(dir);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(join(dir, ".."), { recursive: true, force: true });
});

const credential: CredentialFile = {
  version: 1,
  origin: "https://am.example.net",
  instanceId: "default",
  installId: "11111111-2222-3333-4444-555555555555",
  keyId: "key-abcd",
  key: "fake-key-value-for-tests",
  expiresAt: "2026-12-01T00:00:00.000Z",
  account: { userId: "u1", username: "an" },
  teams: [{ name: "Core" }],
  deviceName: "laptop",
  savedAt: "2026-11-24T00:00:00.000Z",
};
const pending: PendingFile = {
  version: 1,
  origin: "https://am.example.net",
  installId: credential.installId,
  claimToken: "fake-claim-token",
  deviceName: "laptop",
  requestedAt: "2026-11-24T00:00:00.000Z",
};

const mode = async (path: string) => (await stat(path)).mode & 0o777;

describe("data dir", () => {
  it("prefers the explicit override, then PASEO_HOME, then the user home", () => {
    expect(resolveDataDir({ PASEO_AGENT_MEMORY_DATA_DIR: "/x/y" })).toBe("/x/y");
    expect(resolveDataDir({ PASEO_HOME: "/p" })).toBe("/p/plugin-data/paseo-agent-memory");
    expect(resolveDataDir({})).toMatch(/\.paseo\/plugin-data\/paseo-agent-memory$/);
  });
});

describe("store", () => {
  it("creates the install id once and keeps it across reloads", async () => {
    const first = await createStore(dir).loadOrCreateInstallId();
    expect(first).toMatch(/^[A-Za-z0-9-]{8,128}$/);
    expect(await createStore(dir).loadOrCreateInstallId()).toBe(first);
  });

  it("writes credential and pending with mode 0600 and the directory with 0700", async () => {
    const store = createStore(dir);
    await store.writeCredential(credential);
    await store.writePending(pending);
    expect(await mode(dir)).toBe(0o700);
    expect(await mode(join(dir, "credential.json"))).toBe(0o600);
    expect(await mode(join(dir, "pending.json"))).toBe(0o600);
    expect(await store.readCredential()).toEqual(credential);
    expect(await store.readPending()).toEqual(pending);
  });

  it("keeps mode 0600 when it replaces a looser existing file", async () => {
    await writeFile(join(dir, "credential.json"), "{}", { mode: 0o644 });
    await createStore(dir).writeCredential(credential);
    expect(await mode(join(dir, "credential.json"))).toBe(0o600);
  });

  it("leaves no temporary file after a write", async () => {
    const store = createStore(dir);
    await store.writeCredential(credential);
    await store.writeCredential({ ...credential, keyId: "key-next" });
    expect((await readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("moves a corrupt file aside and returns null without logging its content", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    await writeFile(join(dir, "credential.json"), "{not json fake-key-value-for-tests", {
      mode: 0o600,
    });
    const store = createStore(dir);
    expect(await store.readCredential()).toBeNull();
    const names = await readdir(dir);
    expect(names.some((name) => name.startsWith("credential.json.corrupt-"))).toBe(true);
    expect(names).not.toContain("credential.json");
    expect(JSON.stringify(spy.mock.calls)).not.toContain("fake-key-value");
  });

  it("moves a file that fails the schema aside", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await writeFile(join(dir, "pending.json"), JSON.stringify({ version: 1 }), { mode: 0o600 });
    expect(await createStore(dir).readPending()).toBeNull();
  });

  it("reads a harness record from before failure details existed", async () => {
    const older = {
      version: 1,
      keyId: "key-abcd",
      keyDigest: "a".repeat(64),
      proxyOrigin: "https://proxy.example",
      instanceId: "default",
      configuredAt: "2026-01-01T00:00:00.000Z",
      paths: { home: "/tmp/home", shell: "/bin/zsh" },
      harnesses: [
        {
          id: "claude",
          state: "partial",
          error: "installer_failed",
          route: "https://proxy.example/claude-code/default",
        },
      ],
    };
    await writeFile(join(dir, "harness.json"), JSON.stringify(older), { mode: 0o600 });
    expect(await createStore(dir).readHarness()).toEqual(older);
  });

  it("drops installer output if a record on disk carries it", async () => {
    const withOutput = {
      version: 1,
      keyId: "key-abcd",
      keyDigest: "b".repeat(64),
      proxyOrigin: "https://proxy.example",
      instanceId: "default",
      configuredAt: "2026-01-01T00:00:00.000Z",
      paths: { home: "/tmp/home", shell: "/bin/zsh" },
      harnesses: [
        {
          id: "codex",
          state: "partial",
          error: "installer_failed",
          route: "https://proxy.example/codex/default",
          failures: [
            {
              step: "hook",
              error: "installer_failed",
              reason: "exit",
              exitCode: 1,
              output: ["leaked-installer-line"],
            },
          ],
        },
      ],
    };
    await writeFile(join(dir, "harness.json"), JSON.stringify(withOutput), { mode: 0o600 });
    const read = await createStore(dir).readHarness();
    expect(read?.harnesses[0].failures).toEqual([
      { step: "hook", error: "installer_failed", reason: "exit", exitCode: 1 },
    ]);
    expect(JSON.stringify(read)).not.toContain("leaked-installer-line");
  });

  it("stores managed links and plugin copies with mode 0600", async () => {
    const record = {
      version: 1 as const,
      symlinks: [{ target: "/tmp/target", source: "/tmp/source" }],
      agyPlugins: [{ pluginName: "demo", installedName: "demo-installed", contentHash: "a".repeat(64) }],
      cursorPlugins: [{ pluginName: "demo", targetDir: "/tmp/cursor", contentHash: "b".repeat(64) }],
      claudePlugins: [{ pluginName: "demo", contentHash: "c".repeat(64) }],
      codexPlugins: [{ pluginName: "demo", contentHash: "d".repeat(64), treeHash: "e".repeat(64) }],
      catalogItems: [],
      optedIn: [{ teamId: "team-a", name: "demo" }],
    };
    const store = createStore(dir);
    await store.writeManaged(record);
    expect(await mode(join(dir, "managed.json"))).toBe(0o600);
    expect(await store.readManaged()).toEqual(record);
    await writeFile(
      join(dir, "managed.json"),
      JSON.stringify({ version: 1, symlinks: [], agyPlugins: [], cursorPlugins: [] }),
      { mode: 0o600 },
    );
    expect(await store.readManaged()).toEqual({
      version: 1,
      symlinks: [],
      agyPlugins: [],
      cursorPlugins: [],
      claudePlugins: [],
      codexPlugins: [],
      catalogItems: [],
    });
    await store.deleteManaged();
    await store.deleteManaged();
    expect(await store.readManaged()).toBeNull();
  });

  it("keeps the requests a member's upload waits on, and reads a file written before they existed", async () => {
    const store = createStore(dir);
    const pendingUploads = [
      { requestId: "tcreq-AbCdEf123456", userId: "u1", teamId: "team-a", name: "demo", optIn: true },
      { requestId: "tcreq-ZzYyXx987654", userId: "u1", teamId: "team-a", name: "demo", personal: { skillName: "s", dir: "/tmp/s" } },
    ];
    const record = { version: 1 as const, symlinks: [], agyPlugins: [], cursorPlugins: [], claudePlugins: [], codexPlugins: [], catalogItems: [], pendingUploads };
    await store.writeManaged(record);
    expect(await store.readManaged()).toEqual(record);
    // A record with an id Core would never send is not a record: the file is moved aside, not half read.
    await writeFile(join(dir, "managed.json"), JSON.stringify({ ...record, pendingUploads: [{ ...pendingUploads[0], requestId: "../x" }] }), { mode: 0o600 });
    expect(await store.readManaged()).toBeNull();
  });

  it("keeps the held team version of a catalog item, and reads a record written without one", async () => {
    const store = createStore(dir);
    const hash = "a".repeat(64);
    const plain = { kind: "plugin" as const, name: "alpha", teamId: "team-a", itemId: "i1", version: 1, contentHash: hash, diskHash: hash };
    const record = { version: 1 as const, symlinks: [], agyPlugins: [], cursorPlugins: [], claudePlugins: [], codexPlugins: [] };
    const held = { version: 2, contentHash: "b".repeat(64), diskHash: "c".repeat(64), executables: ["run.sh"] };

    await store.writeManaged({ ...record, catalogItems: [{ ...plain, held }] });
    expect((await store.readManaged())?.catalogItems).toEqual([{ ...plain, held }]);
    await store.writeManaged({ ...record, catalogItems: [plain] });
    expect((await store.readManaged())?.catalogItems).toEqual([plain]);
  });

  it("opts in what an older file installed, and keeps an empty opt-in list empty", () => {
    const item = (name: string, kind: "skill" | "plugin") => ({
      kind,
      name,
      teamId: "team-a",
      itemId: `item-${name}`,
      version: 1,
      contentHash: "a".repeat(64),
    });
    const catalogItems = [item("alpha", "plugin"), item("beta", "skill")];
    // The older file has no list: its plugins count for the account signed in at the first load, a skill item does not.
    expect(optedInOf({ catalogItems }, "u1")).toEqual([{ teamId: "team-a", name: "alpha", userId: "u1" }]);
    expect(optedInOf({ catalogItems, optedIn: [] }, "u1")).toEqual([]);
    // Opt-ins are per account: another account neither sees nor takes them.
    const optedIn = [{ teamId: "team-b", name: "gamma", userId: "u1" }, { teamId: "team-b", name: "delta" }];
    expect(optedInOf({ catalogItems, optedIn }, "u2")).toEqual([{ teamId: "team-b", name: "delta", userId: "u2" }]);
    expect(adoptOptIns({ catalogItems, optedIn }, "u2")).toEqual([
      { teamId: "team-b", name: "gamma", userId: "u1" },
      { teamId: "team-b", name: "delta", userId: "u2" },
    ]);
  });

  it("returns null for a missing file and deletes idempotently", async () => {
    const store = createStore(dir);
    expect(await store.readCredential()).toBeNull();
    await store.deleteCredential();
    await store.writePending(pending);
    await store.deletePending();
    await store.deletePending();
    expect(await store.readPending()).toBeNull();
  });
});

describe("agent state file", () => {
  const state = {
    accounts: { "claude:a@x.com": { tool: "claude" as const, email: "a@x.com", version: 2, blob: { claudeAiOauth: { accessToken: "a", refreshToken: "" } } } },
    applied: { claude: { account: "claude:a@x.com", email: "a@x.com", version: 2, deliveryId: "d1" } },
    appliedDeliveries: { claude: "d1" },
    needsLogin: [],
    foreign: { codex: { account: "codex:c@x.com", reason: "mismatch" as const } },
    needsApply: { claude: { account: "claude:a@x.com" } },
  };

  it("is empty when no file exists", async () => {
    expect(await createStore(dir).readAgentState()).toEqual({ accounts: {}, applied: {}, appliedDeliveries: {}, needsLogin: [], foreign: {}, needsApply: {} });
  });

  it("round-trips with mode 600 and deletes", async () => {
    const store = createStore(dir);
    await store.writeAgentState(state);
    expect(await store.readAgentState()).toEqual(state);
    expect(await mode(join(dir, "device-agent.json"))).toBe(0o600);
    await store.deleteAgentState();
    expect((await store.readAgentState()).accounts).toEqual({});
  });

  it("clears a refresh token that an older file holds, and drops the fields that held logins to upload", async () => {
    const old = {
      version: 1,
      ...state,
      accounts: {
        "claude:a@x.com": { tool: "claude", email: "a@x.com", version: 2, blob: { claudeAiOauth: { accessToken: "a", refreshToken: "r-old-secret" } } },
        "codex:c@x.com": { tool: "codex", email: "c@x.com", version: 1, blob: { tokens: { access_token: "t", refresh_token: "r-codex-secret", id_token: "i", account_id: "x" } } },
      },
      journal: [{ id: "L1", kind: "refresh", account: "claude:a@x.com", baseVersion: 2, blob: { claudeAiOauth: { accessToken: "n", refreshToken: "r-journal-secret" } } }],
      observed: { "codex:c@x.com": { tool: "codex", variants: [{ blob: { tokens: { access_token: "u", refresh_token: "r-observed-secret" } } }] } },
      superseded: {},
    };
    await writeFile(join(dir, "device-agent.json"), JSON.stringify(old));
    const store = createStore(dir);
    const read = await store.readAgentState();
    expect(read.accounts["claude:a@x.com"]!.blob).toEqual({ claudeAiOauth: { accessToken: "a", refreshToken: "" } });
    expect(read.accounts["codex:c@x.com"]!.blob).toEqual({ tokens: { access_token: "t", refresh_token: "", id_token: "i", account_id: "x" } });
    expect("journal" in read).toBe(false);
    expect("observed" in read).toBe(false);
    // Written back, the file holds none of the old secrets.
    await store.writeAgentState(read);
    const text = await readFile(join(dir, "device-agent.json"), "utf8");
    expect(text).not.toContain("secret");
  });

  it("moves an unreadable file aside and starts empty", async () => {
    await writeFile(join(dir, "device-agent.json"), "{ not json");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect((await createStore(dir).readAgentState()).accounts).toEqual({});
    expect((await readdir(dir)).some((name) => name.startsWith("device-agent.json.corrupt-"))).toBe(true);
  });
});

describe("task sessions file", () => {
  const record = {
    scope: { origin: "https://am.example.net", userId: "u1" },
    taskId: "w1",
    planeHost: "https://plane.example.com",
    workspaceSlug: "vtc",
    key: "VTC-1",
    title: "Fix",
    url: "https://plane.example.com/vtc/browse/VTC-1",
    harness: "Claude Code",
    repo: "vtc/core/x",
    startedAt: 1,
    endedAt: null,
    state: "active" as const,
    turns: 1,
    currentTurnId: "t1",
    boundTaskId: null,
    dirty: true,
    generation: 1,
    refused: false,
    refusedCode: null,
    rebinds: 0,
    updatedAt: 1,
  };

  it("round trips with mode 0600 and is empty when missing", async () => {
    const store = createStore(dir);
    expect(await store.readTaskSessions()).toBeNull();
    await store.writeTaskSessions({ version: 1, sessions: { "agent-1": record } });
    expect(await store.readTaskSessions()).toEqual({ version: 1, sessions: { "agent-1": record } });
    expect(await mode(join(dir, "task-sessions.json"))).toBe(0o600);
  });

  it("moves an unreadable file aside", async () => {
    await writeFile(join(dir, "task-sessions.json"), '{"version":2}');
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await createStore(dir).readTaskSessions()).toBeNull();
    expect((await readdir(dir)).some((name) => name.startsWith("task-sessions.json.corrupt-"))).toBe(true);
  });
});
