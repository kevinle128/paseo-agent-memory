import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CatalogWriteForbidden,
  CatalogWriteRejected,
  CatalogWriteStale,
  CatalogWriteTooLarge,
  CatalogWriteUnsupported,
  createInventoryApi,
} from "../server/inventory-api";

const ORIGIN = "https://panel.example";
const SECRET = "pam-test-key-9f3a/SECRET";
const FILES = [{ path: "SKILL.md", content: "# s", encoding: "utf-8" as const, is_executable: false }];
const INPUT = { teamId: "team-a", kind: "skill" as const, name: "cocos-build-ios", description: "d", files: FILES };

let logs: string[];

beforeEach(() => {
  logs = [];
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
});
afterEach(() => vi.restoreAllMocks());

function api(response: () => Response) {
  const calls: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) });
    return response();
  }) as unknown as typeof fetch;
  return { api: createInventoryApi({ fetch: impl, signal: new AbortController().signal }), calls };
}

const reply = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status });

describe("listTeams", () => {
  it("returns the active teams with their ids", async () => {
    const { api: client, calls } = api(
      reply({
        code: 0,
        data: {
          items: [
            { team_id: "t1", name: "game-studio", status: "active" },
            { team_id: "t2", name: "old", status: "archived" },
            { team_id: "t3", name: "tools" },
          ],
        },
      }),
    );
    expect(await client.listTeams(ORIGIN, "inst-1", SECRET, "u1")).toEqual([
      { teamId: "t1", name: "game-studio" },
      { teamId: "t3", name: "tools" },
    ]);
    expect(calls[0]!.url).toBe(`${ORIGIN}/api/v1/meta/team/list`);
    expect(calls[0]!.headers["x-tdai-user-key"]).toBe(SECRET);
    expect(calls[0]!.body).toEqual({ user_id: "u1", limit: 100 });
  });

  it("fails on a body that is not a team list", async () => {
    const { api: client } = api(reply({ code: 0, data: { items: [{ nope: 1 }] } }));
    await expect(client.listTeams(ORIGIN, "inst-1", SECRET, "u1")).rejects.toMatchObject({ kind: "bad_response" });
  });
});

describe("upsertTeamCatalog", () => {
  it("posts the package with the user key and returns the version", async () => {
    const { api: client, calls } = api(reply({ code: 0, data: { item: { version: 3, file_count: 1 }, unchanged: false } }));
    expect(await client.upsertTeamCatalog(ORIGIN, "inst-1", SECRET, INPUT)).toEqual({ version: 3, fileCount: 1, unchanged: false });
    expect(calls[0]!.url).toBe(`${ORIGIN}/api/v1/skill/team-catalog/upsert`);
    expect(calls[0]!.body).toEqual({ user_key: SECRET, team_id: "team-a", kind: "skill", name: "cocos-build-ios", description: "d", files: FILES });
  });

  it("reads unchanged", async () => {
    const { api: client } = api(reply({ code: 0, data: { item: { version: 3, file_count: 1 }, unchanged: true } }));
    expect(await client.upsertTeamCatalog(ORIGIN, "inst-1", SECRET, INPUT)).toMatchObject({ unchanged: true });
  });

  it("maps 403 and the 40301 code to forbidden", async () => {
    await expect(api(reply({ code: 40301, message: "team catalog write requires a team admin" }, 403)).api.upsertTeamCatalog(ORIGIN, "inst-1", SECRET, INPUT)).rejects.toBeInstanceOf(CatalogWriteForbidden);
    await expect(api(reply({ code: 40301 }, 200)).api.upsertTeamCatalog(ORIGIN, "inst-1", SECRET, INPUT)).rejects.toBeInstanceOf(CatalogWriteForbidden);
  });

  it("maps a refused package to rejected, 401 to auth_failed and 5xx to server_unavailable", async () => {
    await expect(api(reply({ code: 40001, message: "bad path /Users/secret" }, 400)).api.upsertTeamCatalog(ORIGIN, "inst-1", SECRET, INPUT)).rejects.toBeInstanceOf(CatalogWriteRejected);
    await expect(api(reply({ code: 401 }, 401)).api.upsertTeamCatalog(ORIGIN, "inst-1", SECRET, INPUT)).rejects.toMatchObject({ kind: "auth_failed" });
    await expect(api(reply({ code: 50001 }, 503)).api.upsertTeamCatalog(ORIGIN, "inst-1", SECRET, INPUT)).rejects.toMatchObject({ kind: "server_unavailable" });
  });

  it("maps a body over the limit of Core (413 or 41301) to too large", async () => {
    await expect(api(reply({ code: 41301, message: "body too large" }, 413)).api.upsertTeamCatalog(ORIGIN, "inst-1", SECRET, INPUT)).rejects.toBeInstanceOf(CatalogWriteTooLarge);
    await expect(api(reply({ code: 41301, message: "body too large" }, 200)).api.upsertTeamCatalog(ORIGIN, "inst-1", SECRET, INPUT)).rejects.toBeInstanceOf(CatalogWriteTooLarge);
  });

  it("sends expected_version, maps a stale answer, and fails closed when Core does not know the field", async () => {
    const { api: client, calls } = api(reply({ code: 0, data: { item: { version: 4, file_count: 1 }, unchanged: false } }));
    await client.upsertTeamCatalog(ORIGIN, "inst-1", SECRET, { ...INPUT, expectedVersion: 3 });
    expect(calls[0]!.body).toMatchObject({ expected_version: 3 });
    await expect(api(reply({ code: 40901, message: "version stale" }, 409)).api.upsertTeamCatalog(ORIGIN, "inst-1", SECRET, { ...INPUT, expectedVersion: 3 })).rejects.toBeInstanceOf(CatalogWriteStale);
    await expect(api(reply({ code: 40901 }, 200)).api.upsertTeamCatalog(ORIGIN, "inst-1", SECRET, { ...INPUT, expectedVersion: 3 })).rejects.toBeInstanceOf(CatalogWriteStale);
    const old = reply({ code: 40001, message: "Unrecognized key(s) in object: 'expected_version'" }, 400);
    await expect(api(old).api.upsertTeamCatalog(ORIGIN, "inst-1", SECRET, { ...INPUT, expectedVersion: 3 })).rejects.toBeInstanceOf(CatalogWriteUnsupported);
    await expect(api(reply({ code: 40001, message: "bad" }, 400)).api.upsertTeamCatalog(ORIGIN, "inst-1", SECRET, { ...INPUT, expectedVersion: 3 })).rejects.toBeInstanceOf(CatalogWriteRejected);
    // Without an expected version the old mapping stays.
    await expect(api(old).api.upsertTeamCatalog(ORIGIN, "inst-1", SECRET, INPUT)).rejects.toBeInstanceOf(CatalogWriteRejected);
    await expect(api(reply({ code: 40901, message: "version stale" }, 409)).api.upsertTeamCatalog(ORIGIN, "inst-1", SECRET, INPUT)).rejects.toBeInstanceOf(CatalogWriteRejected);
    expect(calls).toHaveLength(1);
  });

  it("never puts the key, the path or the Core message in errors or logs", async () => {
    let first: unknown;
    let second: unknown;
    await api(reply({ code: 40001, message: "bad path /Users/secret" }, 400)).api.upsertTeamCatalog(ORIGIN, "inst-1", SECRET, INPUT).catch((e) => { first = e; });
    await api(reply({ code: 40301, message: "no" }, 403)).api.upsertTeamCatalog(ORIGIN, "inst-1", SECRET, INPUT).catch((e) => { second = e; });
    expect(first).toBeInstanceOf(CatalogWriteRejected);
    expect(second).toBeInstanceOf(CatalogWriteForbidden);
    expect(logs).toHaveLength(2);
    const text = [(first as Error).message, (second as Error).message, ...logs].join("\n");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("/Users/secret");
  });
});

describe("request timeouts", () => {
  /** A fetch that never answers and reports whether its request was aborted. */
  function hanging() {
    const state = { aborted: false };
    const impl = ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          state.aborted = true;
          reject(new Error("aborted"));
        });
      })) as unknown as typeof fetch;
    return { state, impl };
  }

  it("gives catalog upload and download 60 seconds and every other route the default timeout", async () => {
    vi.useFakeTimers();
    try {
      const upload = hanging();
      const uploadClient = createInventoryApi({ fetch: upload.impl, signal: new AbortController().signal });
      const uploading = uploadClient.upsertTeamCatalog(ORIGIN, "inst-1", SECRET, INPUT).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(59_000);
      expect(upload.state.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(upload.state.aborted).toBe(true);
      expect(await uploading).toMatchObject({ kind: "network" });

      const download = hanging();
      const downloadClient = createInventoryApi({ fetch: download.impl, signal: new AbortController().signal });
      const downloading = downloadClient
        .getTeamCatalogItem(ORIGIN, "inst-1", SECRET, { teamId: "team-a", kind: "plugin", name: "pengi" })
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(59_000);
      expect(download.state.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(download.state.aborted).toBe(true);
      expect(await downloading).toMatchObject({ kind: "network" });

      const list = hanging();
      const listClient = createInventoryApi({ fetch: list.impl, signal: new AbortController().signal });
      const listing = listClient.listTeams(ORIGIN, "inst-1", SECRET, "u1").catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(list.state.aborted).toBe(true);
      expect(await listing).toMatchObject({ kind: "network" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets an injected timeout win over the upload timeout", async () => {
    vi.useFakeTimers();
    try {
      const upload = hanging();
      const client = createInventoryApi({ fetch: upload.impl, signal: new AbortController().signal, timeoutMs: 1_000 });
      const uploading = client.upsertTeamCatalog(ORIGIN, "inst-1", SECRET, INPUT).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(upload.state.aborted).toBe(true);
      await uploading;
    } finally {
      vi.useRealTimers();
    }
  });
});
