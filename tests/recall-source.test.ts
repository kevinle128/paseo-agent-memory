import { describe, expect, it, vi } from "vitest";
import { createProxyRecallSource, gitIdentity } from "../server/recall-source";
import type { RecallInput } from "../server/injection";

const NOW = Date.UTC(2026, 11, 9, 5, 0, 0);
const credential = { origin: "https://panel.test", instanceId: "default", installId: "install-aaaa-1111", key: "device-key-aaaa", keyId: "key-1", expiresAt: new Date(NOW + 60_000).toISOString() };
const input = (over: Partial<RecallInput> = {}): RecallInput => ({
  tool: "codex",
  session: "agent-1",
  cwd: "/work/repo",
  prompt: "how do I deploy",
  signal: new AbortController().signal,
  ...over,
});

function setup(over: { response?: Response | Error; credential?: typeof credential | null; proxyOrigin?: string | null } = {}) {
  const fetch = vi.fn(async (..._args: unknown[]) => {
    if (over.response instanceof Error) throw over.response;
    return over.response ?? new Response(JSON.stringify({ text: "<tdai_recalled_l1_memories>a</tdai_recalled_l1_memories>" }), { status: 200 });
  });
  const git = vi.fn(async () => ({ toplevel: "/work/repo", remote: "https://git.example.com/org/repo.git" }));
  const source = createProxyRecallSource({
    readCredential: async () => (over.credential === undefined ? credential : over.credential),
    readProxyOrigin: async () => (over.proxyOrigin === undefined ? "https://proxy.test:8096" : over.proxyOrigin),
    fetch: fetch as unknown as typeof globalThis.fetch,
    git,
    now: () => NOW,
  });
  return { source, fetch, git };
}

describe("proxy recall source", () => {
  it("posts the prompt and the project to the device route with the device key, and returns the text", async () => {
    const { source, fetch } = setup();
    expect(await source(input())).toBe("<tdai_recalled_l1_memories>a</tdai_recalled_l1_memories>");
    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://proxy.test:8096/v1/devices/recall");
    expect(init.headers).toMatchObject({ "x-tdai-user-key": "device-key-aaaa", "x-tdai-service-id": "default", "x-tdai-install-id": "install-aaaa-1111" });
    expect(JSON.parse(String(init.body))).toEqual({
      tool: "codex",
      session_id: "agent-1",
      prompt: "how do I deploy",
      cwd: "/work/repo",
      git_toplevel: "/work/repo",
      git_remote: "https://git.example.com/org/repo.git",
      device_id: "install-aaaa-1111",
    });
  });

  it("answers null for a 204 and for any other status", async () => {
    for (const status of [204, 401, 500]) {
      const { source } = setup({ response: new Response(null, { status }) });
      expect(await source(input())).toBeNull();
    }
  });

  it("answers null when the network fails or the body is not the expected shape", async () => {
    expect(await setup({ response: new TypeError("fetch failed") }).source(input())).toBeNull();
    expect(await setup({ response: new Response("{}", { status: 200 }) }).source(input())).toBeNull();
    expect(await setup({ response: new Response("nope", { status: 200 }) }).source(input())).toBeNull();
  });

  it("asks nothing without a live login or a proxy address", async () => {
    for (const over of [{ credential: null }, { proxyOrigin: null }, { credential: { ...credential, expiresAt: new Date(NOW - 1).toISOString() } }]) {
      const { source, fetch } = setup(over);
      expect(await source(input())).toBeNull();
      expect(fetch).not.toHaveBeenCalled();
    }
  });

  it("passes the abort signal to the request", async () => {
    const { source, fetch } = setup();
    const controller = new AbortController();
    await source(input({ signal: controller.signal }));
    expect((fetch.mock.calls[0] as [string, RequestInit])[1].signal).toBe(controller.signal);
  });

  it("looks up the git identity once per folder", async () => {
    const { source, git } = setup();
    await source(input());
    await source(input());
    await source(input({ cwd: "/other" }));
    expect(git.mock.calls.map((call) => (call as unknown[])[0])).toEqual(["/work/repo", "/other"]);
  });
});

describe("git identity", () => {
  it("returns empty fields outside a git folder", async () => {
    expect(await gitIdentity("/definitely/not/a/folder/xyz")).toEqual({ toplevel: null, remote: null });
  });
});
