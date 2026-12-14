import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TASK_SESSION_ROUTES, classifyMetaResult, createInventoryApi } from "../server/inventory-api";
import { createTaskSessionReporter } from "../server/task-session";
import type { CredentialFile, TaskSessionsFile } from "../server/store";

const ORIGIN = "https://panel.example";
const SECRET = "pam-test-key-9f3a/SECRET";

let logs: string[];
beforeEach(() => {
  logs = [];
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(" ")));
});
afterEach(() => vi.restoreAllMocks());

function api(response: () => Response) {
  const calls: { url: string; method: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, method: String(init.method), headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) });
    return response();
  }) as unknown as typeof fetch;
  return { api: createInventoryApi({ fetch: impl, signal: new AbortController().signal }), calls };
}

const ok = () => new Response(JSON.stringify({ code: 0, message: "ok", data: {} }), { status: 200 });
const envelope = (status: number, code: number, message: string) => new Response(JSON.stringify({ code, message, request_id: "r", data: null }), { status });

describe("task session routes", () => {
  it("posts the three actions to the Panel meta routes with the device key headers", async () => {
    const { api: client, calls } = api(ok);
    await client.upsertTask(ORIGIN, "default", SECRET, { task_id: "t1", plane_host: "https://plane.example.com", workspace_slug: "vtc", source_type: "plane", source_key: "VTC-1", source_url: "https://plane.example.com/vtc/browse/VTC-1", title: "Fix" });
    await client.bindSession(ORIGIN, "default", SECRET, { session_id: "agent-1", task_id: "t1" });
    await client.updateSession(ORIGIN, "default", SECRET, { session_id: "agent-1", state: "active", turns: 1 });
    expect(calls.map((call) => call.url)).toEqual([`${ORIGIN}/api/v1/meta/task/upsert`, `${ORIGIN}/api/v1/meta/session/bind`, `${ORIGIN}/api/v1/meta/session/update`]);
    expect(TASK_SESSION_ROUTES).toEqual({ upsert: "task/upsert", bind: "session/bind", update: "session/update" });
    for (const call of calls) {
      expect(call.method).toBe("POST");
      expect(call.headers["x-tdai-user-key"]).toBe(SECRET);
      expect(call.headers["x-tdai-service-id"]).toBe("default");
    }
    expect(calls[0]!.body).toMatchObject({ task_id: "t1", source_type: "plane", source_key: "VTC-1", workspace_slug: "vtc" });
    expect(calls[0]!.body).not.toHaveProperty("team_id");
    expect(calls[1]!.body).toEqual({ session_id: "agent-1", task_id: "t1" });
  });

  it("returns ok on a success and never throws", async () => {
    const { api: client } = api(ok);
    await expect(client.bindSession(ORIGIN, "default", SECRET, { session_id: "a", task_id: "t" })).resolves.toEqual({ ok: true });
  });

  it("maps a thrown fetch to network without the key in any log", async () => {
    const failing = createInventoryApi({ fetch: (async () => { throw new Error(`boom ${SECRET}`); }) as unknown as typeof fetch, signal: new AbortController().signal });
    await expect(failing.bindSession(ORIGIN, "default", SECRET, { session_id: "a", task_id: "t" })).resolves.toEqual({ ok: false, kind: "network" });
    expect(logs.join("\n")).not.toContain(SECRET);
  });
});

describe("classifyMetaResult", () => {
  it.each([
    ["409 workspace not mapped", 409, { code: 409, message: "plane_workspace_not_mapped: workspace vtc on https://plane.example.com has no team", request_id: "r", data: null }, { ok: false, kind: "refused", code: "plane_workspace_not_mapped" }],
    ["409 team mismatch", 409, { code: 409, message: "task_team_mismatch: the task belongs to another team" }, { ok: false, kind: "refused", code: "task_team_mismatch" }],
    ["Core business code behind a Panel 502", 502, { code: 40_901, message: "task_team_mismatch: x" }, { ok: false, kind: "refused", code: "task_team_mismatch" }],
    ["session not found", 404, { code: 404, message: "session_not_found: no such session" }, { ok: false, kind: "missing_session", code: "session_not_found" }],
    ["task not found behind 502", 502, { code: 40_401, message: "task_not_found: no such task" }, { ok: false, kind: "missing_task", code: "task_not_found" }],
    ["Panel allowlist refusal", 404, { code: 404, message: "UNKNOWN_META_ACTION" }, { ok: false, kind: "server_outdated" }],
    ["404 without a prefix", 404, { code: 404, message: "not found" }, { ok: false, kind: "server_outdated" }],
    ["401 by status", 401, { code: 401, message: "bad key" }, { ok: false, kind: "auth_failed" }],
    ["401 by code only", 200, { code: 401, message: "bad key" }, { ok: false, kind: "auth_failed" }],
    ["Core 50000 behind a 502", 502, { code: 50_000, message: "internal: x" }, { ok: false, kind: "server_unavailable" }],
    ["429 by status", 429, { code: 429, message: "rate_limited: slow down" }, { ok: false, kind: "server_unavailable" }],
    ["429 by code behind a 502", 502, { code: 429, message: "rate_limited: slow down" }, { ok: false, kind: "server_unavailable" }],
    ["500", 500, { code: 500, message: "oops" }, { ok: false, kind: "server_unavailable" }],
    ["5xx with no envelope", 503, "<html>", { ok: false, kind: "server_unavailable" }],
    ["200 with a bad body", 200, "nope", { ok: false, kind: "server_unavailable" }],
    ["success", 200, { code: 0, message: "ok" }, { ok: true }],
  ])("%s", (_name, status, body, expected) => {
    expect(classifyMetaResult(status, body)).toEqual(expected);
  });

  it("does not put the message text in the result", () => {
    const result = classifyMetaResult(409, { code: 409, message: "plane_workspace_not_mapped: secret-title-text" });
    expect(JSON.stringify(result)).not.toContain("secret-title-text");
  });
});

describe("reporter over the real api", () => {
  const credential = {
    version: 1 as const, origin: ORIGIN, instanceId: "default", installId: "i", keyId: "k1", key: SECRET, expiresAt: "2027-01-01T00:00:00.000Z",
    account: { userId: "u1", username: "an" }, teams: [], deviceName: "d", savedAt: "2026-12-14T00:00:00.000Z",
  } satisfies CredentialFile;

  it.each([
    ["https://plane.example.com/", "https://plane.example.com"],
    ["https://plane.example.com:8443/x", "https://plane.example.com:8443"],
  ])("sends plane_host %s as the bare origin and maps both 409 refusals to a refusal", async (host, origin) => {
    const bodies: Record<string, unknown>[] = [];
    const impl = (async (url: string, init: RequestInit) => {
      bodies.push({ url, ...JSON.parse(init.body as string) });
      return envelope(409, 409, "plane_workspace_not_mapped: server-detail-text-xyz");
    }) as unknown as typeof fetch;
    let saved: TaskSessionsFile | null = null;
    const reporter = createTaskSessionReporter({
      store: { readCredential: async () => credential, readTaskSessions: async () => null, writeTaskSessions: async (file) => void (saved = file) },
      api: createInventoryApi({ fetch: impl, signal: new AbortController().signal }),
      readSettingsOrigin: async () => ORIGIN,
      now: () => 1_000,
      log: (message) => logs.push(message),
    });
    const agent = { id: "a1", provider: "claude", cwd: "/w", background: false, metadata: { plane: { host, workspace_slug: "vtc", project_id: "p", work_item_id: "w1", key: "VTC-1", title: "T", url: "https://plane.example.com/vtc/browse/VTC-1" } } };
    await reporter.turnBefore({ agent, turnId: "t1" } as never, {} as never);
    await reporter.idle();
    reporter.stop();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ url: `${ORIGIN}/api/v1/meta/task/upsert`, plane_host: origin });
    expect(logs.join("\n")).not.toContain("server-detail-text-xyz");
    expect(logs.join("\n")).not.toContain(SECRET);
    expect(saved!.sessions.a1).toMatchObject({ refused: true, refusedCode: "plane_workspace_not_mapped" });
  });
});
