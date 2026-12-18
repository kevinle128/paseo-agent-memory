import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AssignOutcome } from "../server/account-sync";
import type { LoginBlob, Tool } from "../server/login-store";
import { createRecorderBridge } from "../server/recorder-bridge";
import { createSubEndpoint } from "../server/sub-endpoint";

const NOW = Date.parse("2026-12-09T04:00:00Z");

const blobs = {
  claude: (t: string): LoginBlob => ({ claudeAiOauth: { accessToken: t, refreshToken: `refresh-${t}`, expiresAt: NOW + 3_600_000 } }),
  codex: (t: string, id: string): LoginBlob => ({ tokens: { access_token: t, refresh_token: `refresh-${t}`, id_token: "i", account_id: id } }),
  agy: (t: string, project: string): LoginBlob => ({ token: { access_token: t, refresh_token: `refresh-${t}` }, project, id_token_email: "a@x.com" }),
};

function setup(over: { refusalOk?: boolean; recorded?: Partial<Record<Tool, LoginBlob | null>>; clock?: { at: number }; fresh?: (tool: Tool) => LoginBlob | null; applied?: Partial<Record<Tool, { account: string; email: string; version: number }>>; assign?: (tool: Tool) => Promise<AssignOutcome>; reportOk?: boolean } = {}) {
  const calls: string[] = [];
  const reports: Record<string, unknown>[] = [];
  const logs: string[] = [];
  const stores: Record<Tool, { current: LoginBlob | null; read(): Promise<LoginBlob | null> }> = {
    claude: { current: blobs.claude("old-claude"), read: async () => stores.claude.current },
    codex: { current: blobs.codex("old-codex", "acct-old"), read: async () => stores.codex.current },
    agy: { current: blobs.agy("old-agy", "projaaaaaaaaaaaa1"), read: async () => stores.agy.current },
  };
  const bridge = createRecorderBridge({
    sync: {
      applied: async () => over.applied ?? { claude: { account: "claude:a@x.com", email: "a@x.com", version: 1 }, codex: { account: "codex:a", email: "a@x.com", version: 1 }, agy: { account: "agy:a@x.com", email: "a@x.com", version: 1 } },
      reportQuota: (r) => {
        calls.push("quota");
        reports.push(r as unknown as Record<string, unknown>);
        return over.reportOk ?? true;
      },
      appliedLogin: async (tool) => {
        const blob = over.recorded && tool in over.recorded ? over.recorded[tool] : stores[tool].current;
        return blob ? { account: `${tool}:a@x.com`, blob } : null;
      },
      reportRefusal: (r) => {
        calls.push("refusal");
        reports.push(r as unknown as Record<string, unknown>);
        return over.refusalOk ?? true;
      },
      freshLogin: async (tool) => {
        calls.push(`fresh:${tool}`);
        return over.fresh ? over.fresh(tool) : null;
      },
      assign: async (tool) => {
        calls.push("assign");
        if (over.assign) return over.assign(tool);
        if (tool === "claude") stores.claude.current = blobs.claude("new-claude");
        if (tool === "codex") stores.codex.current = blobs.codex("new-codex", "acct-new");
        if (tool === "agy") stores.agy.current = blobs.agy("new-agy", "projbbbbbbbbbbbb2");
        return { kind: "use", account: `${tool}:b@x.com`, email: "b@x.com" };
      },
    },
    stores,
    log: (m) => logs.push(m),
    now: () => over.clock?.at ?? NOW,
  });
  return { bridge, calls, reports, stores, logs };
}

describe("recorder bridge: a refused token", () => {
  const rejected = { tool: "claude", state: "rejected", authorization: "Bearer old-claude" };

  it("reports once when the header is the recorded pool login and the live login", async () => {
    const h = setup();
    expect(await h.bridge.handle(rejected)).toEqual({ ok: true });
    expect(h.reports).toEqual([{ account: "claude:a@x.com", tool: "claude", reason: "unauthorized" }]);
    expect(h.logs.join("\n")).not.toContain("old-claude");
  });

  it("reports an account again only after the throttle time", async () => {
    const clock = { at: NOW };
    const h = setup({ clock });
    await h.bridge.handle(rejected);
    clock.at += 59_000;
    await h.bridge.handle(rejected);
    expect(h.reports).toHaveLength(1);
    clock.at += 2_000;
    await h.bridge.handle(rejected);
    expect(h.reports).toHaveLength(2);
  });

  it("does not report a personal login that is in the store while an older pool login is recorded", async () => {
    const h = setup({ recorded: { claude: blobs.claude("pool-login") } });
    expect(await h.bridge.handle({ ...rejected, authorization: "Bearer old-claude" })).toEqual({ ok: true });
    expect(h.reports).toEqual([]);
  });

  it("does not report a recorded pool login the store no longer holds", async () => {
    const h = setup({ recorded: { claude: blobs.claude("pool-login") } });
    await h.bridge.handle({ ...rejected, authorization: "Bearer pool-login" });
    expect(h.reports).toEqual([]);
  });

  it("does not report while another place the tool keeps a login holds a personal login", async () => {
    const h = setup();
    const personal = blobs.claude("personal-login");
    (h.stores.claude as { readAll?: () => Promise<LoginBlob[]> }).readAll = async () => [h.stores.claude.current!, personal];
    await h.bridge.handle(rejected);
    expect(h.reports).toEqual([]);
  });

  it("does not report when the other places the tool keeps a login cannot be read", async () => {
    const h = setup();
    (h.stores.claude as { readAll?: () => Promise<LoginBlob[]> }).readAll = async () => {
      throw new Error("keychain_locked");
    };
    await h.bridge.handle(rejected);
    expect(h.reports).toEqual([]);
  });

  it("does not report when the pool login is gone from every place by the second read", async () => {
    const h = setup();
    (h.stores.claude as { readAll?: () => Promise<LoginBlob[]> }).readAll = async () => [];
    await h.bridge.handle(rejected);
    expect(h.reports).toEqual([]);
  });

  it("reports when every place the tool keeps a login holds the pool login", async () => {
    const h = setup();
    (h.stores.claude as { readAll?: () => Promise<LoginBlob[]> }).readAll = async () => [h.stores.claude.current!, blobs.claude("old-claude")];
    await h.bridge.handle(rejected);
    expect(h.reports).toHaveLength(1);
  });

  it("answers ok and reports nothing when no account is applied", async () => {
    const h = setup({ recorded: { claude: null } });
    expect(await h.bridge.handle(rejected)).toEqual({ ok: true });
    expect(h.reports).toEqual([]);
  });

  it("does not count a report the channel could not send, so the next refusal can try again", async () => {
    const h = setup({ refusalOk: false });
    await h.bridge.handle(rejected);
    await h.bridge.handle(rejected);
    expect(h.calls).toEqual(["refusal", "refusal"]);
  });

  it("refuses a bad tool, an empty header or an unknown reason", async () => {
    const h = setup();
    expect(await h.bridge.handle({ ...rejected, tool: "nope" })).toEqual({ ok: false, reason: "bad_request" });
    expect(await h.bridge.handle({ ...rejected, authorization: "" })).toEqual({ ok: false, reason: "bad_request" });
    expect(await h.bridge.handle({ ...rejected, reason: "whatever" })).toEqual({ ok: false, reason: "bad_request" });
    expect(h.reports).toEqual([]);
  });

  it("passes an organisation refusal on with its reason", async () => {
    const h = setup();
    await h.bridge.handle({ ...rejected, reason: "org-refused" });
    expect(h.reports).toEqual([{ account: "claude:a@x.com", tool: "claude", reason: "org-refused" }]);
  });

  it("a 401 and a 403 of the same account share the throttle", async () => {
    const h = setup();
    await h.bridge.handle({ ...rejected, reason: "unauthorized" });
    await h.bridge.handle({ ...rejected, reason: "org-refused" });
    expect(h.reports).toHaveLength(1);
  });

  it("frames, logs and replies carry no login", async () => {
    const h = setup();
    const reply = await h.bridge.handle({ ...rejected, reason: "org-refused" });
    expect(JSON.stringify([h.reports, h.logs, reply])).not.toMatch(/old-claude|Bearer/);
  });
});

describe("recorder bridge", () => {
  it("reports exhaustion first, then asks for the next account, and answers with its login fields", async () => {
    const h = setup();
    const reply = await h.bridge.handle({ tool: "claude", state: "exhausted", reset_at: NOW + 3_600_000, observed_at: NOW });
    expect(h.calls).toEqual(["quota", "assign"]);
    expect(h.reports[0]).toEqual({ account: "claude:a@x.com", tool: "claude", state: "exhausted", resetAt: NOW + 3_600_000, observedAt: NOW });
    expect(reply).toEqual({ ok: true, account: "claude:b@x.com", email: "b@x.com", from: {}, to: { authorization: "Bearer new-claude" } });
  });

  it("Codex: the account header comes from the new login", async () => {
    const reply = await setup().bridge.handle({ tool: "codex", state: "exhausted", reset_at: NOW + 1000, observed_at: NOW });
    expect(reply).toMatchObject({ ok: true, to: { authorization: "Bearer new-codex", accountId: "acct-new" } });
  });

  it("agy: the old project id is read before the move and the new one after it", async () => {
    const reply = await setup().bridge.handle({ tool: "agy", state: "exhausted", reset_at: NOW + 1000, observed_at: NOW });
    expect(reply).toMatchObject({ ok: true, from: { project: "projaaaaaaaaaaaa1" }, to: { authorization: "Bearer new-agy", project: "projbbbbbbbbbbbb2" } });
  });

  it("never sends a refresh token to the recorder", async () => {
    for (const tool of ["claude", "codex", "agy"] as const) {
      const reply = await setup().bridge.handle({ tool, state: "exhausted", reset_at: NOW + 1000, observed_at: NOW });
      expect(JSON.stringify(reply)).not.toMatch(/refresh|id_token/);
    }
  });

  it("uses the account the recorder names, when it moved the tool before", async () => {
    const h = setup();
    await h.bridge.handle({ tool: "claude", state: "exhausted", reset_at: NOW + 1000, observed_at: NOW, account: "claude:b@x.com" });
    expect(h.reports[0]).toMatchObject({ account: "claude:b@x.com" });
  });

  it("says no when no account has quota, and when the channel is down", async () => {
    const none = setup({ assign: async () => ({ kind: "none", earliestResetAt: NOW + 5000 }) });
    expect(await none.bridge.handle({ tool: "claude", state: "exhausted", reset_at: NOW + 1000, observed_at: NOW })).toEqual({ ok: false, reason: "none" });
    const down = setup({ reportOk: false });
    expect(await down.bridge.handle({ tool: "claude", state: "exhausted", reset_at: NOW + 1000, observed_at: NOW })).toEqual({ ok: false, reason: "offline" });
    expect(down.calls).toEqual(["quota"]);
  });

  it("has nothing to move when the tool has no account on this machine", async () => {
    const h = setup({ applied: {} });
    expect(await h.bridge.handle({ tool: "claude", state: "exhausted", reset_at: NOW + 1000, observed_at: NOW })).toEqual({ ok: false, reason: "no_account" });
    expect(h.calls).toEqual([]);
  });

  it("passes a served reply to Core as an ok report", async () => {
    const h = setup();
    expect(await h.bridge.handle({ tool: "codex", state: "ok", observed_at: NOW })).toEqual({ ok: true, account: "codex:a", to: { authorization: "Bearer old-codex", accountId: "acct-old" } });
    expect(h.reports[0]).toEqual({ account: "codex:a", tool: "codex", state: "ok", observedAt: NOW });
    expect(h.calls).toEqual(["quota"]);
  });

  it("refuses a request that is not well formed", async () => {
    const h = setup();
    for (const body of [{ tool: "gpt", state: "ok", observed_at: NOW }, { tool: "claude", state: "exhausted", observed_at: NOW }, { tool: "claude", state: "ok" }, { tool: "claude", state: "later", observed_at: NOW }]) {
      expect(await h.bridge.handle(body as never)).toEqual({ ok: false, reason: "bad_request" });
    }
    expect(h.calls).toEqual([]);
  });
});

describe("reusing a move that was just made", () => {
  const exhausted = (account?: string) => ({ tool: "claude", state: "exhausted", reset_at: NOW + 3_600_000, observed_at: NOW, ...(account ? { account } : {}) });
  /** The fake plugin applies the account an assign picks, as the real one does. */
  const applying = () => {
    const applied: Partial<Record<Tool, { account: string; email: string; version: number }>> = { claude: { account: "claude:a@x.com", email: "a@x.com", version: 1 } };
    const h = setup({
      applied,
      assign: async (tool) => {
        applied[tool] = { account: `${tool}:b@x.com`, email: "b@x.com", version: 1 };
        return { kind: "use", account: `${tool}:b@x.com`, email: "b@x.com" };
      },
    });
    return { h, applied };
  };

  it("joins a second caller that fails with the old account while the tool still runs on the new one", async () => {
    const { h } = applying();
    await h.bridge.handle(exhausted());
    const second = await h.bridge.handle(exhausted("claude:a@x.com"));
    expect(second).toMatchObject({ ok: true, account: "claude:b@x.com" });
    expect(h.calls.filter((c) => c === "assign")).toHaveLength(1);
  });

  it("assigns again when the owner applied the old account again and that account runs out within the window", async () => {
    const { h, applied } = applying();
    await h.bridge.handle(exhausted());
    applied.claude = { account: "claude:a@x.com", email: "a@x.com", version: 1 };
    const again = await h.bridge.handle(exhausted("claude:a@x.com"));
    expect(again).toMatchObject({ ok: true, account: "claude:b@x.com" });
    expect(h.calls.filter((c) => c === "assign")).toHaveLength(2);
    expect(h.calls.filter((c) => c === "quota")).toHaveLength(2);
  });
});

describe("local endpoint route", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });
  it("hands /recorder/quota to the bridge, behind the same token as /sub", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pam-ep-"));
    dirs.push(dir);
    const seen: unknown[] = [];
    const ep = await createSubEndpoint({
      dir,
      applied: async () => ({}),
      needsLogin: async () => [],
      foreign: async () => ({}),
     
      move: async () => ({ kind: "none", earliestResetAt: null }),
      recorderQuota: async (body) => {
        seen.push(body);
        return { ok: true, account: "x" };
      },
    });
    const file = await readFile(join(dir, "sub-endpoint"), "utf8");
    const token = /token=(\S+)/.exec(file)![1]!;
    const call = (headers: Record<string, string>) => fetch(`http://127.0.0.1:${ep.port}/recorder/quota`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ tool: "claude", state: "ok", observed_at: NOW }) });
    expect((await call({})).status).toBe(401);
    const ok = await call({ "x-pam-token": token });
    expect(await ok.json()).toEqual({ ok: true, account: "x" });
    expect(seen).toHaveLength(1);
    await ep.close();
  });

  describe("renew", () => {
    const ended = { claudeAiOauth: { accessToken: "old-claude", refreshToken: "", expiresAt: NOW - 1000 } } as LoginBlob;
    const endingSoon = { claudeAiOauth: { accessToken: "old-claude", refreshToken: "", expiresAt: NOW + 30_000 } } as LoginBlob;
    const renewed = { claudeAiOauth: { accessToken: "renewed-claude", refreshToken: "", expiresAt: NOW + 3_600_000 } } as LoginBlob;

    it("gives the renewed token when the request carries the ended token of the login in use", async () => {
      for (const current of [ended, endingSoon]) {
        const h = setup({ fresh: () => renewed });
        h.stores.claude.current = current;
        const reply = await h.bridge.handle({ tool: "claude", state: "renew", authorization: "Bearer old-claude" });
        expect(reply).toEqual({ ok: true, to: { authorization: "Bearer renewed-claude" } });
        expect(h.calls).toEqual(["fresh:claude"]);
        expect(h.logs.join("\n")).not.toContain("claude-");
      }
    });

    it("answers with no change when the login is still valid", async () => {
      const h = setup({ fresh: () => renewed });
      expect(await h.bridge.handle({ tool: "claude", state: "renew", authorization: "Bearer old-claude" })).toEqual({ ok: true });
      expect(h.calls).toEqual([]);
    });

    it("answers with no change when the request does not carry the login in use, or no new login comes", async () => {
      const h = setup({ fresh: () => null });
      h.stores.claude.current = ended;
      expect(await h.bridge.handle({ tool: "claude", state: "renew", authorization: "Bearer someone-else" })).toEqual({ ok: true });
      expect(h.calls).toEqual([]);
      expect(await h.bridge.handle({ tool: "claude", state: "renew", authorization: "Bearer old-claude" })).toEqual({ ok: true });
      expect(h.calls).toEqual(["fresh:claude"]);
    });

    it("renews agy from the expiry of its token and refuses Codex", async () => {
      const h = setup({ fresh: () => blobs.agy("renewed-agy", "p") });
      h.stores.agy.current = { token: { access_token: "old-agy", expiry: new Date(NOW - 5000).toISOString() }, project: "p" } as LoginBlob;
      expect(await h.bridge.handle({ tool: "agy", state: "renew", authorization: "Bearer old-agy" })).toEqual({ ok: true, to: { authorization: "Bearer renewed-agy" } });
      expect(await h.bridge.handle({ tool: "codex", state: "renew", authorization: "Bearer x" })).toEqual({ ok: false, reason: "bad_request" });
    });
  });
});
