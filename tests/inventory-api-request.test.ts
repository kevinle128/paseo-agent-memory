import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CatalogRequestRefused,
  CatalogUploadIncomplete,
  InventoryApiError,
  createInventoryApi,
} from "../server/inventory-api";

const ORIGIN = "https://panel.example";
const SECRET = "pam-test-key-9f3a/SECRET";
const ID = "tcreq-AbCdEf123456";
const FILES = [{ path: "plugin.json", content: "{}", encoding: "utf-8" as const, is_executable: false }];
const INPUT = { teamId: "team-a", name: "pack", description: "d", files: FILES, baseVersion: 0 };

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
/** The Panel hands a Core refusal on as HTTP 502 and keeps the Core envelope in the body. */
const refusal = (code: number, errorCode: string) => reply({ code, message: "m", data: { error_code: errorCode } }, 502);

const summary = (extra: Record<string, unknown> = {}) => ({
  request_id: ID,
  team_id: "team-a",
  kind: "plugin",
  name: "pack",
  description: "d",
  content_hash: "a".repeat(64),
  file_count: 2,
  total_bytes: 10,
  base_version: 0,
  submitted_by: "usr-ann",
  submitted_at_ms: 1000,
  status: "pending",
  decided_by: null,
  decided_at_ms: null,
  reject_reason: null,
  result_version: null,
  ...extra,
});

describe("submitTeamCatalogRequest", () => {
  it("posts the package with the base version and returns the request id", async () => {
    const { api: client, calls } = api(reply({ code: 0, data: { request: summary(), replaced_request_ids: [] } }));
    expect(await client.submitTeamCatalogRequest(ORIGIN, "inst-1", SECRET, INPUT)).toEqual({ requestId: ID, fileCount: 2 });
    expect(calls[0]!.url).toBe(`${ORIGIN}/api/v1/skill/team-catalog/request/submit`);
    expect(calls[0]!.headers["x-tdai-user-key"]).toBe(SECRET);
    expect(calls[0]!.body).toEqual({ user_key: SECRET, team_id: "team-a", kind: "plugin", name: "pack", description: "d", base_version: 0, files: FILES });
  });

  it("sends the note when there is one, and leaves it out when there is none", async () => {
    const { api: client, calls } = api(reply({ code: 0, data: { request: summary({ note: "why" }) } }));
    await client.submitTeamCatalogRequest(ORIGIN, "inst-1", SECRET, { ...INPUT, note: "why" });
    await client.submitTeamCatalogRequest(ORIGIN, "inst-1", SECRET, INPUT);
    expect(calls[0]!.body).toMatchObject({ note: "why" });
    expect(calls[1]!.body).not.toHaveProperty("note");
  });

  it("reads the code in the body of an HTTP 502, not the status", async () => {
    const cases: [number, string, string][] = [
      [40_901, "TEAM_CATALOG_REQUEST_STALE", "request_stale"],
      [42_901, "TEAM_CATALOG_REQUEST_LIMIT", "request_limit"],
      [40_301, "TEAM_CATALOG_MEMBER_REQUIRED", "member_required"],
    ];
    for (const [code, errorCode, reason] of cases) {
      const error = await api(refusal(code, errorCode)).api.submitTeamCatalogRequest(ORIGIN, "inst-1", SECRET, INPUT).catch((e: unknown) => e);
      expect(error, errorCode).toBeInstanceOf(CatalogRequestRefused);
      expect((error as CatalogRequestRefused).reason).toBe(reason);
    }
  });

  it("tells a route the server does not know from a refusal, and an outage from both", async () => {
    const reason = async (response: () => Response) =>
      ((await api(response).api.submitTeamCatalogRequest(ORIGIN, "inst-1", SECRET, INPUT).catch((e: unknown) => e)) as CatalogRequestRefused).reason;
    expect(await reason(reply({ code: 404, message: "UNKNOWN_SKILL_ACTION", data: null }, 404))).toBe("server_outdated");
    expect(await reason(() => new Response("<html>not found</html>", { status: 404 }))).toBe("server_outdated");
    expect(await reason(reply({ code: 41_301, message: "big" }, 413))).toBe("too_large");
    expect(await reason(reply({ code: 40_001, message: "bad name" }, 400))).toBe("rejected");

    const down = await api(reply({ code: 50_001, message: "boom" }, 502)).api.submitTeamCatalogRequest(ORIGIN, "inst-1", SECRET, INPUT).catch((e: unknown) => e);
    expect(down).toBeInstanceOf(InventoryApiError);
    expect((down as InventoryApiError).kind).toBe("server_unavailable");
    const html = await api(() => new Response("<html>bad gateway</html>", { status: 502 })).api.submitTeamCatalogRequest(ORIGIN, "inst-1", SECRET, INPUT).catch((e: unknown) => e);
    expect((html as InventoryApiError).kind).toBe("server_unavailable");
    const auth = await api(reply({ code: 401, message: "no" }, 401)).api.submitTeamCatalogRequest(ORIGIN, "inst-1", SECRET, INPUT).catch((e: unknown) => e);
    expect((auth as InventoryApiError).kind).toBe("auth_failed");
    expect(logs.join("\n")).not.toContain(SECRET);
  });

  it("fails on a success body without a request", async () => {
    const error = await api(reply({ code: 0, data: {} })).api.submitTeamCatalogRequest(ORIGIN, "inst-1", SECRET, INPUT).catch((e: unknown) => e);
    expect((error as InventoryApiError).kind).toBe("bad_response");
  });
});

describe("submitTeamCatalogChanges", () => {
  const CHANGES = {
    teamId: "team-a",
    name: "pack",
    baseVersion: 3,
    contentHash: "c".repeat(64),
    files: [{ path: "plugin.json", content: "e30=", encoding: "base64" as const, is_executable: false }],
    deleted: ["skills/a/SKILL.md"],
  };
  const body = {
    user_key: SECRET,
    team_id: "team-a",
    kind: "plugin",
    name: "pack",
    base_version: 3,
    content_hash: "c".repeat(64),
    files: CHANGES.files,
    deleted: CHANGES.deleted,
  };

  it("posts only the changes, with the note when there is one, and returns the request id", async () => {
    const { api: client, calls } = api(reply({ code: 0, data: { request: summary(), replaced_request_ids: [] } }));
    expect(await client.submitTeamCatalogChanges(ORIGIN, "inst-1", SECRET, CHANGES)).toEqual({ requestId: ID, fileCount: 2 });
    await client.submitTeamCatalogChanges(ORIGIN, "inst-1", SECRET, { ...CHANGES, note: "why" });
    expect(calls[0]!.url).toBe(`${ORIGIN}/api/v1/skill/team-catalog/request/submit-changes`);
    expect(calls[0]!.body).toEqual(body);
    expect(calls[1]!.body).toEqual({ ...body, note: "why" });
  });

  it("posts the description only when one is given, an empty one too", async () => {
    const { api: client, calls } = api(reply({ code: 0, data: { request: summary(), replaced_request_ids: [] } }));
    await client.submitTeamCatalogChanges(ORIGIN, "inst-1", SECRET, { ...CHANGES, description: "new words" });
    await client.submitTeamCatalogChanges(ORIGIN, "inst-1", SECRET, { ...CHANGES, description: "" });
    await client.submitTeamCatalogChanges(ORIGIN, "inst-1", SECRET, CHANGES);
    expect(calls[0]!.body).toEqual({ ...body, description: "new words" });
    expect(calls[1]!.body).toEqual({ ...body, description: "" });
    expect(calls[2]!.body).not.toHaveProperty("description");
  });

  it("fails on a success body without a request", async () => {
    const error = await api(reply({ code: 0, data: {} })).api.submitTeamCatalogChanges(ORIGIN, "inst-1", SECRET, CHANGES).catch((e: unknown) => e);
    expect((error as InventoryApiError).kind).toBe("bad_response");
  });

  it("marks the end of its route timer as a timeout, and a stop of the plugin as a plain network failure", async () => {
    const hang = (async (_url: string, init: RequestInit) =>
      new Promise((_, reject) => {
        if (init.signal!.aborted) reject(new Error("aborted"));
        else init.signal!.addEventListener("abort", () => reject(new Error("aborted")));
      })) as unknown as typeof fetch;
    const stop = new AbortController();
    const slow = createInventoryApi({ fetch: hang, signal: stop.signal, timeoutMs: 20 });
    await expect(slow.submitTeamCatalogChanges(ORIGIN, "inst-1", SECRET, CHANGES)).rejects.toMatchObject({ kind: "network", detail: "timeout" });
    stop.abort();
    await expect(slow.submitTeamCatalogChanges(ORIGIN, "inst-1", SECRET, CHANGES)).rejects.toMatchObject({ kind: "network", detail: undefined });
  });
});

describe("listTeamCatalogRequests", () => {
  it("asks for the most requests Core allows and returns both lists, leaving a malformed row out", async () => {
    const { api: client, calls } = api(
      reply({ code: 0, data: { review: [summary(), { nope: true }], mine: [summary({ status: "rejected", reject_reason: "no" })] } }),
    );
    const result = await client.listTeamCatalogRequests(ORIGIN, "inst-1", SECRET);
    expect(result.review.map((row) => row.request_id)).toEqual([ID]);
    expect(result.mine[0]).toMatchObject({ status: "rejected", reject_reason: "no" });
    expect(calls[0]!.url).toBe(`${ORIGIN}/api/v1/skill/team-catalog/request/list`);
    expect(calls[0]!.body).toEqual({ user_key: SECRET, limit: 200 });
  });

  it("reports a server without the route as outdated", async () => {
    const error = await api(reply({ code: 404, message: "UNKNOWN_SKILL_ACTION" }, 404)).api.listTeamCatalogRequests(ORIGIN, "inst-1", SECRET).catch((e: unknown) => e);
    expect((error as CatalogRequestRefused).reason).toBe("server_outdated");
  });

  it("fails on a body that is not two lists", async () => {
    const error = await api(reply({ code: 0, data: { review: [] } })).api.listTeamCatalogRequests(ORIGIN, "inst-1", SECRET).catch((e: unknown) => e);
    expect((error as InventoryApiError).kind).toBe("bad_response");
  });
});

describe("actOnTeamCatalogRequest", () => {
  it("calls the route of the action and sends a reason with a rejection only", async () => {
    for (const action of ["approve", "reject", "withdraw"] as const) {
      const { api: client, calls } = api(reply({ code: 0, data: { request: summary() } }));
      await client.actOnTeamCatalogRequest(ORIGIN, "inst-1", SECRET, { action, requestId: ID, reason: "too big" });
      expect(calls[0]!.url).toBe(`${ORIGIN}/api/v1/skill/team-catalog/request/${action}`);
      expect(calls[0]!.body).toEqual(action === "reject" ? { user_key: SECRET, request_id: ID, reason: "too big" } : { user_key: SECRET, request_id: ID });
    }
    const { api: client, calls } = api(reply({ code: 0, data: { request: summary() } }));
    await client.actOnTeamCatalogRequest(ORIGIN, "inst-1", SECRET, { action: "reject", requestId: ID, reason: "" });
    expect(calls[0]!.body).toEqual({ user_key: SECRET, request_id: ID });
  });

  it("names why Core refused", async () => {
    const cases: [number, string, string][] = [
      [40_901, "TEAM_CATALOG_REQUEST_STALE", "request_stale"],
      [40_902, "TEAM_CATALOG_REQUEST_NOT_PENDING", "request_not_pending"],
      [40_401, "TEAM_CATALOG_REQUEST_NOT_FOUND", "request_not_pending"],
      [40_301, "TEAM_CATALOG_REQUEST_FORBIDDEN", "request_forbidden"],
      [40_301, "TEAM_CATALOG_ADMIN_REQUIRED", "request_forbidden"],
    ];
    for (const [code, errorCode, reason] of cases) {
      const error = await api(refusal(code, errorCode)).api.actOnTeamCatalogRequest(ORIGIN, "inst-1", SECRET, { action: "approve", requestId: ID }).catch((e: unknown) => e);
      expect((error as CatalogRequestRefused).reason, errorCode).toBe(reason);
    }
  });
});

const VERSION = {
  version: 2,
  content_hash: "b".repeat(64),
  file_count: 2,
  total_bytes: 10,
  description: "d",
  note: "fix the build",
  updated_by: "usr-ann",
  approved_by: "usr-bob",
  request_id: ID,
  changes: [{ path: "skills/a/SKILL.md", change: "modified" as const }],
  created_at_ms: 2000,
};

describe("listTeamCatalogVersions", () => {
  it("asks for the versions of one plugin and returns them newest first, with no list of changes for a version Core did not compare", async () => {
    const first = { ...VERSION, version: 1, changes: null, approved_by: null, request_id: null };
    const { api: client, calls } = api(reply({ code: 0, data: { versions: [VERSION, first] } }));
    expect(await client.listTeamCatalogVersions(ORIGIN, "inst-1", SECRET, { teamId: "team-a", name: "pack" })).toEqual([VERSION, first]);
    expect(calls[0]!.url).toBe(`${ORIGIN}/api/v1/skill/team-catalog/history/list`);
    expect(calls[0]!.body).toEqual({ user_key: SECRET, team_id: "team-a", kind: "plugin", name: "pack" });
  });

  it("maps a sign-in problem and an outage, and fails on a body without versions", async () => {
    const call = (response: () => Response) => api(response).api.listTeamCatalogVersions(ORIGIN, "inst-1", SECRET, { teamId: "team-a", name: "pack" });
    await expect(call(reply({ code: 401 }, 401))).rejects.toMatchObject({ kind: "auth_failed" });
    await expect(call(reply({ code: 50_001 }, 503))).rejects.toMatchObject({ kind: "server_unavailable" });
    await expect(call(reply({ code: 0, data: { versions: [{ version: "x" }] } }))).rejects.toMatchObject({ kind: "bad_response" });
    expect(logs.join("\n")).not.toContain(SECRET);
  });
});

describe("getTeamCatalogVersion", () => {
  it("asks for one version and returns its files", async () => {
    const file = { path: "plugin.json", content: "e30=", encoding: "base64" as const, size_bytes: 2, is_executable: false };
    const { api: client, calls } = api(reply({ code: 0, data: { version: VERSION, files: [file] } }));
    expect(await client.getTeamCatalogVersion(ORIGIN, "inst-1", SECRET, { teamId: "team-a", name: "pack", version: 2 })).toEqual({ version: VERSION, files: [file] });
    expect(calls[0]!.url).toBe(`${ORIGIN}/api/v1/skill/team-catalog/history/get`);
    expect(calls[0]!.body).toEqual({ user_key: SECRET, team_id: "team-a", kind: "plugin", name: "pack", version: 2 });
  });

  it("maps an unknown version and an outage, and fails on a body without files", async () => {
    const call = (response: () => Response) => api(response).api.getTeamCatalogVersion(ORIGIN, "inst-1", SECRET, { teamId: "team-a", name: "pack", version: 9 });
    await expect(call(reply({ code: 40_401, message: "team catalog version not found" }, 404))).rejects.toMatchObject({ kind: "bad_response" });
    await expect(call(reply({ code: 50_001 }, 503))).rejects.toMatchObject({ kind: "server_unavailable" });
    await expect(call(reply({ code: 0, data: { version: VERSION } }))).rejects.toMatchObject({ kind: "bad_response" });
  });
});

describe("getTeamCatalogRequest", () => {
  it("asks for one request and returns it with its staged files", async () => {
    const file = { path: "plugin.json", content: "e30=", encoding: "base64" as const, size_bytes: 2, is_executable: false };
    const { api: client, calls } = api(reply({ code: 0, data: { request: summary(), files: [file] } }));
    const got = await client.getTeamCatalogRequest(ORIGIN, "inst-1", SECRET, ID);
    expect(got.files).toEqual([file]);
    expect(got.request.request_id).toBe(ID);
    expect(calls[0]!.url).toBe(`${ORIGIN}/api/v1/skill/team-catalog/request/get`);
    expect(calls[0]!.body).toEqual({ user_key: SECRET, request_id: ID });
  });

  it("maps a request that is gone, an outage, and a body without files", async () => {
    const call = (response: () => Response) => api(response).api.getTeamCatalogRequest(ORIGIN, "inst-1", SECRET, ID);
    await expect(call(reply({ code: 40_401, data: { error_code: "TEAM_CATALOG_REQUEST_NOT_FOUND" } }, 404))).rejects.toMatchObject({ reason: "request_not_pending" });
    await expect(call(reply({ code: 50_001 }, 503))).rejects.toMatchObject({ kind: "server_unavailable" });
    await expect(call(reply({ code: 0, data: { request: summary() } }))).rejects.toMatchObject({ kind: "bad_response" });
  });
});

describe("a request or version call", () => {
  it("leaves the description out when none is given, so Core keeps the live one", async () => {
    const { api: client, calls } = api(reply({ code: 0, data: { request: summary(), replaced_request_ids: [] } }));
    await client.submitTeamCatalogRequest(ORIGIN, "inst-1", SECRET, { teamId: "team-a", name: "pack", files: FILES, baseVersion: 1, note: "n" });
    expect(calls[0]!.body).not.toHaveProperty("description");
    expect(calls[0]!.body).toMatchObject({ base_version: 1, note: "n" });
  });

  it("marks an unknown version, which Core answers with HTTP 404 and its envelope, as not found", async () => {
    const call = api(reply({ code: 40_401, data: {} }, 404)).api.getTeamCatalogVersion(ORIGIN, "inst-1", SECRET, { teamId: "team-a", name: "pack", version: 9 });
    await expect(call).rejects.toMatchObject({ kind: "bad_response", detail: "not_found" });
    const garbage = api(reply({ nothing: true }, 200)).api.getTeamCatalogVersion(ORIGIN, "inst-1", SECRET, { teamId: "team-a", name: "pack", version: 9 });
    await expect(garbage).rejects.toMatchObject({ kind: "bad_response", detail: undefined });
  });
});

describe("an upload in parts", () => {
  const PART = { teamId: "team-a", name: "pack", uploadId: "u".repeat(64), index: 1, total: 3, size: 600_000, sha256: "a".repeat(64) };
  const WIRE = { user_key: SECRET, team_id: "team-a", name: "pack", upload_id: "u".repeat(64), index: 1, total: 3, size: 600_000, sha256: "a".repeat(64) };
  const ZIP = { teamId: "team-a", name: "pack", baseVersion: 0, zipUpload: { uploadId: "u".repeat(64), total: 3, size: 600_000, sha256: "a".repeat(64) } };

  it("sends one part, and a probe with no data", async () => {
    const { api: client, calls } = api(reply({ code: 0, data: { have: [0, 1] } }));
    expect(await client.putTeamCatalogUploadPart(ORIGIN, "inst-1", SECRET, { ...PART, data: "QUJD" })).toEqual({ have: [0, 1] });
    expect(await client.putTeamCatalogUploadPart(ORIGIN, "inst-1", SECRET, PART)).toEqual({ have: [0, 1] });
    expect(calls[0]!.url).toBe(`${ORIGIN}/api/v1/skill/team-catalog/request/upload-part`);
    expect(calls[0]!.body).toEqual({ ...WIRE, data: "QUJD" });
    expect(calls[1]!.body).toEqual(WIRE);
  });

  it("submits a reference to the parts instead of the files", async () => {
    const { api: client, calls } = api(reply({ code: 0, data: { request: summary(), replaced_request_ids: [] } }));
    await client.submitTeamCatalogRequest(ORIGIN, "inst-1", SECRET, ZIP);
    expect(calls[0]!.body).toEqual({
      user_key: SECRET,
      team_id: "team-a",
      kind: "plugin",
      name: "pack",
      base_version: 0,
      zip_upload: { upload_id: "u".repeat(64), total: 3, size: 600_000, sha256: "a".repeat(64) },
    });
  });

  it.each([
    [{ missing: [1, 2] }, [1, 2]],
    [{ restart: true }, null],
  ])("reports the parts that are missing, or that all of them are (%o)", async (data, indexes) => {
    const { api: client } = api(reply({ code: 40901, message: "m", data: { error_code: "TEAM_CATALOG_UPLOAD_PARTS_MISSING", ...data } }, 502));
    const error = await client.submitTeamCatalogRequest(ORIGIN, "inst-1", SECRET, ZIP).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CatalogUploadIncomplete);
    expect((error as CatalogUploadIncomplete).missing).toEqual(indexes);
  });

  it("reports a server without the action as outdated", async () => {
    const { api: client } = api(reply({ code: 404, message: "UNKNOWN_SKILL_ACTION" }, 404));
    await expect(client.putTeamCatalogUploadPart(ORIGIN, "inst-1", SECRET, PART)).rejects.toEqual(new CatalogRequestRefused("server_outdated"));
  });
});
