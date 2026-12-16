import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInventoryApi } from "../server/inventory-api";

const ORIGIN = "https://panel.example";
const SECRET = "pam-test-key-9f3a/SECRET";
const FILES = [{ path: "SKILL.md", content: "# s", encoding: "utf-8" as const, is_executable: false }];
const INPUT = { teamId: "team-a", name: "cocos-build-ios", description: "d", files: FILES, baseVersion: 0 };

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

  it("gives a catalog request and download 60 seconds and every other route the default timeout", async () => {
    vi.useFakeTimers();
    try {
      const upload = hanging();
      const uploadClient = createInventoryApi({ fetch: upload.impl, signal: new AbortController().signal });
      const uploading = uploadClient.submitTeamCatalogRequest(ORIGIN, "inst-1", SECRET, INPUT).catch((error: unknown) => error);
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
      const uploading = client.submitTeamCatalogRequest(ORIGIN, "inst-1", SECRET, INPUT).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(upload.state.aborted).toBe(true);
      await uploading;
    } finally {
      vi.useRealTimers();
    }
  });
});
