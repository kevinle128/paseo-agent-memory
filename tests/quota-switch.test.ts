import type { PluginHookContext, PluginHookPayload } from "@getpaseo/plugin/server";
import { describe, expect, it, vi } from "vitest";
import type { AssignOutcome } from "../server/account-sync";
import type { LoginBlob, Tool } from "../server/login-store";
import { CONTINUE_PROMPT, MAX_RESENDS, createQuotaTurnHook, failedUserText, parseQuotaFailure } from "../server/quota-switch";
import { createRecorderBridge, type QuotaMove } from "../server/recorder-bridge";

// 2026-12-11 08:00 in Asia/Saigon (UTC+7) is 01:00 UTC.
const NOW = Date.parse("2026-12-11T01:00:00Z");
const HOUR = 3_600_000;

describe("parseQuotaFailure", () => {
  it("reads a 5-hour limit with a time of day in the named zone (later today)", () => {
    expect(parseQuotaFailure("claude", "You've hit your 5-hour limit · resets 5:50pm (Asia/Saigon)", NOW)).toEqual({ tool: "claude", resetAt: Date.parse("2026-12-11T10:50:00Z") });
  });

  it("takes the next day when the time of day has passed in that zone", () => {
    expect(parseQuotaFailure("claude", "You've hit your session limit · resets 7am (Asia/Saigon)", NOW)?.resetAt).toBe(Date.parse("2026-12-11T00:00:00Z") + 24 * HOUR);
  });

  it("reads a weekly limit with a date", () => {
    expect(parseQuotaFailure("claude", "You've hit your weekly limit · resets Dec 14, 9am (Asia/Saigon)", NOW)).toEqual({ tool: "claude", resetAt: Date.parse("2026-12-14T02:00:00Z") });
  });

  it("uses another zone than the machine's", () => {
    expect(parseQuotaFailure("claude", "You've hit your session limit · resets 5:20pm (Asia/Singapore)", NOW)?.resetAt).toBe(Date.parse("2026-12-11T09:20:00Z"));
  });

  it("reads the older pipe form with an epoch", () => {
    const at = Math.floor(NOW / 1000) + 7200;
    expect(parseQuotaFailure("claude", `Claude AI usage limit reached|${at}`, NOW)?.resetAt).toBe(at * 1000);
  });

  it("Codex: usage_limit_reached with resets_in_seconds, and a spoken wait", () => {
    expect(parseQuotaFailure("codex", '{"error":{"type":"usage_limit_reached","resets_in_seconds":600}}', NOW)).toEqual({ tool: "codex", resetAt: NOW + 600_000 });
    expect(parseQuotaFailure("codex", "You've hit your usage limit. Try again in 2 days 3 hours 4 minutes.", NOW)?.resetAt).toBe(NOW + ((2 * 24 + 3) * 60 + 4) * 60_000);
  });

  it("agy: RESOURCE_EXHAUSTED is a quota answer", () => {
    expect(parseQuotaFailure("antigravity", "429 RESOURCE_EXHAUSTED: quota", NOW)).toEqual({ tool: "agy", resetAt: NOW + HOUR });
  });

  it("falls back to one hour when the time cannot be read", () => {
    expect(parseQuotaFailure("claude", "You've hit your 5-hour limit", NOW)?.resetAt).toBe(NOW + HOUR);
    expect(parseQuotaFailure("claude", "You've hit your 5-hour limit · resets 5:50pm (Not/AZone)", NOW)?.resetAt).toBe(NOW + HOUR);
    expect(parseQuotaFailure("claude", "You've hit your weekly limit · resets Foo 14, 9am (Asia/Saigon)", NOW)?.resetAt).toBe(NOW + HOUR);
  });

  it("ignores an error that is not a quota answer, and a provider that is not a coding tool", () => {
    expect(parseQuotaFailure("claude", "API Error: 529 Overloaded", NOW)).toBeNull();
    expect(parseQuotaFailure("codex", "server_is_overloaded", NOW)).toBeNull();
    expect(parseQuotaFailure("antigravity", "MODEL_CAPACITY_EXHAUSTED", NOW)).toBeNull();
    expect(parseQuotaFailure("opencode", "You've hit your 5-hour limit", NOW)).toBeNull();
  });
});

describe("failedUserText", () => {
  const rows = (items: object[], turnId = "t1") => items.map((item) => ({ turnId, item }));
  it("takes the user message of the turn and drops the recall block", () => {
    const text = "fix it\n<tdai_recalled_l1_memories>\nnotes\n</tdai_recalled_l1_memories>";
    expect(failedUserText(rows([{ type: "user_message", text }, { type: "assistant_message", text: "x" }]), "t1")).toBe("fix it");
  });
  it("is null for another turn, a null turn, or no message", () => {
    expect(failedUserText(rows([{ type: "user_message", text: "a" }], "t2"), "t1")).toBeNull();
    expect(failedUserText(rows([{ type: "user_message", text: "a" }]), null)).toBeNull();
    expect(failedUserText(rows([{ type: "assistant_message", text: "a" }]), "t1")).toBeNull();
    expect(failedUserText(undefined, "t1")).toBeNull();
  });
});

const LIMIT = "You've hit your 5-hour limit · resets 5:50pm (Asia/Saigon)";

function hookSetup(over: { move?: QuotaMove | (() => Promise<QuotaMove>); active?: boolean; entries?: unknown[]; refetchFails?: boolean; now?: () => number } = {}) {
  const logs: string[] = [];
  const calls: string[] = [];
  const move: QuotaMove = (typeof over.move === "object" ? over.move : undefined) ?? { ok: true, fromAccount: "claude:a", account: "claude:b", email: "b@x.com", from: {}, to: { authorization: "Bearer n" } };
  const moveAfterQuota = vi.fn(async () => (typeof over.move === "function" ? over.move() : move));
  const send = vi.fn(async (text: string) => void calls.push(`send:${text}`));
  const reload = vi.fn(async () => void calls.push("reload"));
  const refetch = vi.fn(async () => {
    if (over.refetchFails) throw new Error("gone");
    return { entries: over.entries ?? [{ turnId: "t1", item: { type: "user_message", text: "build the thing" } }] };
  });
  const state = { active: over.active ?? false };
  const refresh = vi.fn(async () => {
    calls.push("refresh");
    return null;
  });
  const handle = { send, reload, refresh, timeline: { refetch }, get activeTurn() { return state.active ? { turnId: "u1" } : null; } };
  const context = { signal: new AbortController().signal, paseo: { agents: { ref: () => handle } } } as unknown as PluginHookContext;
  const hook = createQuotaTurnHook({ moveAfterQuota, log: (m) => logs.push(m), now: over.now ?? (() => NOW) });
  const fail = (provider = "claude", turnId: string | null = "t1", message = LIMIT, background = false) =>
    hook(
      { agent: { id: "agent-1", provider, background, cwd: "/w", workspaceId: null, parentAgentId: null, title: null, metadata: {} }, turnId, outcome: { kind: "failed", error: { message } } } as PluginHookPayload<"agent.turn.after">,
      context,
    );
  return { state, hook, fail, moveAfterQuota, send, reload, refetch, logs, calls, context };
}

describe("quota turn hook", () => {
  it("moves the tool and sends the failed message once", async () => {
    const h = hookSetup();
    await h.fail();
    expect(h.moveAfterQuota).toHaveBeenCalledWith("claude", { resetAt: Date.parse("2026-12-11T10:50:00Z"), observedAt: NOW });
    expect(h.send).toHaveBeenCalledExactlyOnceWith("build the thing");
    expect(h.logs.at(-1)).toMatch(/re-sent to agent agent-1 \(failed message\)/);
    await h.fail();
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.logs.at(-1)).toMatch(/already sent again/);
  });

  it("asks the agent to continue when the message cannot be read back", async () => {
    const h = hookSetup({ refetchFails: true });
    await h.fail();
    expect(h.send).toHaveBeenCalledExactlyOnceWith(CONTINUE_PROMPT);
    const none = hookSetup({ entries: [] });
    await none.fail("claude", null);
    expect(none.send).toHaveBeenCalledExactlyOnceWith(CONTINUE_PROMPT);
  });

  it("does nothing for a turn that is not a quota failure", async () => {
    const h = hookSetup();
    await h.fail("claude", "t1", "API Error: 529 Overloaded");
    await h.hook({ agent: { id: "a", provider: "claude" }, turnId: "t", outcome: { kind: "completed" } } as PluginHookPayload<"agent.turn.after">, h.context);
    await h.hook({ agent: { id: "a", provider: "claude" }, turnId: "t", outcome: { kind: "canceled", reason: "user" } } as PluginHookPayload<"agent.turn.after">, h.context);
    expect(h.moveAfterQuota).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
  });

  it.each([
    ["no account with quota", { ok: false, reason: "none" } as QuotaMove],
    ["the move failed", { ok: false, reason: "offline" } as QuotaMove],
    ["the account is the same", { ok: true, fromAccount: "claude:a", account: "claude:a", email: "a@x.com", from: {}, to: {} } as QuotaMove],
  ])("never sends again when %s", async (_name, move) => {
    const h = hookSetup({ move });
    await h.fail();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.logs.at(-1)).toMatch(/^no re-send for agent agent-1/);
  });

  it("does not send again for a background agent", async () => {
    const h = hookSetup();
    await h.fail("claude", "t1", LIMIT, true);
    expect(h.moveAfterQuota).toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
  });

  it("stops after a few re-sends when each re-sent turn fails again, and starts over after a completed turn", async () => {
    const h = hookSetup();
    for (let i = 1; i <= MAX_RESENDS + 2; i++) await h.fail("claude", `t${i}`);
    expect(h.send).toHaveBeenCalledTimes(MAX_RESENDS);
    expect(h.logs.at(-1)).toMatch(/automatic re-sends in the last hour/);
    await h.hook({ agent: { id: "agent-1", provider: "claude" }, turnId: "ok", outcome: { kind: "completed" } } as PluginHookPayload<"agent.turn.after">, h.context);
    await h.fail("claude", "t9");
    expect(h.send).toHaveBeenCalledTimes(MAX_RESENDS + 1);
  });

  it("Codex: reopens the session before it sends, so the new login is used", async () => {
    const h = hookSetup({ move: { ok: true, fromAccount: "codex:a", account: "codex:b", email: "b@x.com", from: {}, to: {} } });
    await h.fail("codex", "t1", '{"error":{"type":"usage_limit_reached"}}');
    expect(h.calls).toEqual(["refresh", "reload", "send:build the thing"]);
  });

  it("Claude: also reopens the session, so a cached token does not matter", async () => {
    const h = hookSetup();
    await h.fail();
    expect(h.calls).toEqual(["refresh", "reload", "send:build the thing"]);
  });

  it("does not interrupt or repeat a message when the agent already runs a new turn", async () => {
    const h = hookSetup({ active: true });
    await h.fail();
    expect(h.reload).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.logs.at(-1)).toMatch(/a new turn is running/);
  });

  it("a skipped re-send for a running turn does not use up a slot or mark the turn as sent", async () => {
    const h = hookSetup({ active: true });
    for (let i = 0; i < MAX_RESENDS; i++) await h.fail("claude", "t1");
    h.state.active = false;
    await h.fail("claude", "t1");
    expect(h.send).toHaveBeenCalledExactlyOnceWith("build the thing");
  });

  it("a send that failed is not counted as sent again after the move", async () => {
    const h = hookSetup({ move: { ok: true, joined: true, fromAccount: "claude:a", account: "claude:b", email: "b@x.com", from: {}, to: {} } });
    h.send.mockRejectedValueOnce(new Error("daemon gone"));
    await h.fail("claude", "t1");
    await h.fail("claude", "t2");
    expect(h.send).toHaveBeenCalledTimes(2);
    expect(h.send).toHaveBeenLastCalledWith(CONTINUE_PROMPT);
  });

  it("does not send again when the agent was sent again after this move and the answer only joined it", async () => {
    let joined = false;
    const h = hookSetup({ move: async () => ({ ok: true, joined, fromAccount: "claude:a", account: "claude:b", email: "b@x.com", from: {}, to: {} }) });
    await h.fail("claude", "t1");
    expect(h.send).toHaveBeenCalledTimes(1);
    joined = true;
    await h.fail("claude", "t2");
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.logs.at(-1)).toMatch(/already sent again after this claude move/);
  });

  it("never throws, and says so in one line", async () => {
    const h = hookSetup();
    h.send.mockRejectedValueOnce(new Error("daemon gone"));
    await expect(h.fail()).resolves.toBeUndefined();
    expect(h.logs.at(-1)).toMatch(/quota switch for agent agent-1 failed \(Error\)/);
  });
});

describe("shared move path", () => {
  const blob = (t: string): LoginBlob => ({ claudeAiOauth: { accessToken: t, refreshToken: `r-${t}`, expiresAt: NOW + HOUR } });
  function bridgeSetup(assign?: () => Promise<AssignOutcome>) {
    let account = "claude:a";
    let store: LoginBlob = blob("old");
    const reports: Record<string, unknown>[] = [];
    const assigns: number[] = [];
    let at = NOW;
    const bridge = createRecorderBridge({
      sync: {
        applied: async () => ({ claude: { account, email: "x", version: 1 } }),
        reportQuota: (r) => (reports.push(r as unknown as Record<string, unknown>), true),
        appliedLogin: async () => null,
        reportRefusal: () => true,
        freshLogin: async () => null,
        assign: async (tool: Tool) => {
          assigns.push(1);
          if (assign) return assign();
          await new Promise((r) => setTimeout(r, 5));
          account = `${tool}:b`;
          store = blob("new");
          return { kind: "use", account, email: "b@x.com" };
        },
      },
      stores: { claude: { read: async () => store }, codex: { read: async () => null }, agy: { read: async () => null } },
      log: () => undefined,
      now: () => at,
    });
    return { bridge, reports, assigns, advance: (ms: number) => void (at += ms) };
  }

  it("the hook path reports the applied account exhausted, then applies the next one", async () => {
    const h = bridgeSetup();
    const move = await h.bridge.moveAfterQuota("claude", { resetAt: NOW + HOUR, observedAt: NOW });
    expect(move).toMatchObject({ ok: true, fromAccount: "claude:a", account: "claude:b", to: { authorization: "Bearer new" } });
    expect(h.reports).toEqual([{ account: "claude:a", tool: "claude", state: "exhausted", resetAt: NOW + HOUR, observedAt: NOW }]);
  });

  it("sessions that fail together move the tool once", async () => {
    const h = bridgeSetup();
    const moves = await Promise.all([1, 2, 3].map(() => h.bridge.moveAfterQuota("claude", { resetAt: NOW + HOUR, observedAt: NOW })));
    expect(h.assigns).toHaveLength(1);
    expect(h.reports).toHaveLength(1);
    expect(new Set(moves.map((m) => (m.ok ? m.account : "")))).toEqual(new Set(["claude:b"]));
  });

  it("a failure that arrives after the move is not charged to the new account, but a later one is", async () => {
    const h = bridgeSetup();
    await h.bridge.moveAfterQuota("claude", { resetAt: NOW + HOUR, observedAt: NOW });
    h.advance(10_000);
    const late = await h.bridge.moveAfterQuota("claude", { resetAt: NOW + HOUR, observedAt: NOW + 10_000 });
    expect(late).toMatchObject({ ok: true, fromAccount: "claude:a", account: "claude:b" });
    expect(h.reports).toHaveLength(1);
    h.advance(120_000);
    await h.bridge.moveAfterQuota("claude", { resetAt: NOW + HOUR, observedAt: NOW + 130_000 });
    expect(h.reports).toHaveLength(2);
    expect(h.reports[1]).toMatchObject({ account: "claude:b" });
  });

  it("the recorder and the hook share one move for the same old account", async () => {
    const h = bridgeSetup();
    const reply = await h.bridge.handle({ tool: "claude", state: "exhausted", reset_at: NOW + HOUR, observed_at: NOW, account: "claude:a" });
    expect(reply).toMatchObject({ ok: true, account: "claude:b", to: { authorization: "Bearer new" } });
    const move = await h.bridge.moveAfterQuota("claude", { resetAt: NOW + HOUR, observedAt: NOW });
    expect(move).toMatchObject({ ok: true, account: "claude:b" });
    expect(h.assigns).toHaveLength(1);
  });

  it("a re-sent turn that fails again within the window joins the move: no second report, no second re-send", async () => {
    const h = bridgeSetup();
    const logs: string[] = [];
    const sends: string[] = [];
    const hook = createQuotaTurnHook({ moveAfterQuota: (tool, input) => h.bridge.moveAfterQuota(tool, input), log: (m) => logs.push(m), now: () => NOW });
    const handle = { refresh: async () => null, activeTurn: null, reload: async () => undefined, send: async (t: string) => void sends.push(t), timeline: { refetch: async () => ({ entries: [{ turnId: "t1", item: { type: "user_message", text: "go" } }] }) } };
    const context = { signal: new AbortController().signal, paseo: { agents: { ref: () => handle } } } as unknown as PluginHookContext;
    const failed = (turnId: string) => ({ agent: { id: "agent-1", provider: "claude", background: false }, turnId, outcome: { kind: "failed", error: { message: LIMIT } } }) as PluginHookPayload<"agent.turn.after">;
    await hook(failed("t1"), context);
    expect(sends).toEqual(["go"]);
    h.advance(20_000);
    await hook(failed("t2"), context);
    expect(sends).toEqual(["go"]);
    expect(h.reports).toHaveLength(1);
    expect(h.assigns).toHaveLength(1);
    expect(logs.at(-1)).toMatch(/already sent again after this claude move/);
  });

  it("a failed move is not kept: the next failure tries again", async () => {
    const h = bridgeSetup(async () => ({ kind: "none", earliestResetAt: null }));
    expect(await h.bridge.moveAfterQuota("claude", { resetAt: NOW + HOUR, observedAt: NOW })).toEqual({ ok: false, reason: "none" });
    await h.bridge.moveAfterQuota("claude", { resetAt: NOW + HOUR, observedAt: NOW });
    expect(h.assigns).toHaveLength(2);
  });
});
