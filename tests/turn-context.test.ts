import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createInjectionLog,
  createTurnContextHook,
  hookOutputFor,
  MEMORY_SYSTEM_PROMPT,
  createMemoryPromptHook,
  recallForNativeHook,
  type RecallSource,
} from "../server/injection";

async function setup(source: RecallSource, budgetMs = 1_500) {
  const dir = await mkdtemp(join(tmpdir(), "pam-injection-"));
  const log = createInjectionLog({ dir, now: () => new Date("2026-12-09T04:00:00Z") });
  const logs: string[] = [];
  const hook = createTurnContextHook({ source, log, budgetMs, warn: (m) => logs.push(m) });
  const turn = (provider: string, promptText = "what next", agentId = "agent-1") =>
    hook({ request: { agent: { id: agentId, provider, cwd: "/project" }, promptText } });
  return { dir, log, logs, turn };
}

describe("agent.turn.request", () => {
  it("returns the recall text and records it with its position", async () => {
    const source = vi.fn<RecallSource>(async () => "<tdai_recalled_l1_memories>a</tdai_recalled_l1_memories>");
    const { turn, log } = await setup(source);

    expect(await turn("claude")).toEqual({
      appendUserContext: "<tdai_recalled_l1_memories>a</tdai_recalled_l1_memories>",
    });
    expect(source).toHaveBeenCalledWith(
      expect.objectContaining({ tool: "claude", session: "agent-1", cwd: "/project", prompt: "what next" }),
    );
    expect(await log.list("agent-1")).toEqual([
      {
        session: "agent-1",
        tool: "claude",
        turn: 0,
        text: "<tdai_recalled_l1_memories>a</tdai_recalled_l1_memories>",
        position: "trailing-text-part",
        at: "2026-12-09T04:00:00.000Z",
      },
    ]);
  });

  it("numbers the turns of one session and keeps sessions apart", async () => {
    const { turn, log } = await setup(async ({ prompt }) => `note for ${prompt}`);
    await turn("codex", "one");
    await turn("codex", "two");
    await turn("codex", "other", "agent-2");

    expect((await log.list("agent-1")).map((e) => [e.turn, e.text])).toEqual([
      [0, "note for one"],
      [1, "note for two"],
    ]);
    expect((await log.list("agent-2")).map((e) => e.turn)).toEqual([0]);
  });

  it("does not ask for a provider that is not one of the three tools", async () => {
    const source = vi.fn<RecallSource>(async () => "x");
    const { turn } = await setup(source);
    expect(await turn("opencode")).toBeUndefined();
    expect(source).not.toHaveBeenCalled();
  });

  it("adds nothing and records nothing when the source is slower than the budget", async () => {
    let aborted = false;
    const source: RecallSource = ({ signal }) =>
      new Promise(() => signal.addEventListener("abort", () => (aborted = true)));
    const { turn, log } = await setup(source, 20);

    const started = Date.now();
    expect(await turn("claude")).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(aborted).toBe(true);
    expect(await log.list("agent-1")).toEqual([]);
  });

  it("adds nothing when the source fails, and logs the error name only", async () => {
    const { turn, log, logs } = await setup(async () => {
      throw new TypeError("secret-key-value leaked");
    });
    expect(await turn("claude")).toBeUndefined();
    expect(await log.list("agent-1")).toEqual([]);
    expect(logs.join("\n")).toContain("TypeError");
    expect(logs.join("\n")).not.toContain("secret-key-value");
  });

  it.each([null, "", "   "])("adds nothing when the source answers %j", async (answer) => {
    const { turn, log } = await setup(async () => answer);
    expect(await turn("claude")).toBeUndefined();
    expect(await log.list("agent-1")).toEqual([]);
  });
});

describe("injection log", () => {
  it("keeps the file private to the user", async () => {
    const { dir, log } = await setup(async () => "x");
    await log.append({ session: "s", tool: "claude", text: "t", position: "trailing-text-part" });
    expect((await stat(join(dir, "injections.jsonl"))).mode & 0o777).toBe(0o600);
  });
});

describe("native hook recall", () => {
  const body = { client: "claude-code", session_id: "native-1", cwd: "/p", prompt: "hello" };

  it.each([
    ["claude-code", "claude", { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "R" } }],
    ["codex", "codex", { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "R" } }],
    ["antigravity", "agy", { injectSteps: [{ ephemeralMessage: "R" }] }],
  ] as const)("shapes the answer for %s", async (client, tool, shape) => {
    expect(hookOutputFor(client, "R")).toEqual(shape);
    const source = vi.fn<RecallSource>(async () => "R");
    const { log } = await setup(source);
    const answer = await recallForNativeHook({ source, log, budgetMs: 500, warn: () => {} }, { ...body, client });
    expect(answer).toEqual(shape);
    expect(source).toHaveBeenCalledWith(expect.objectContaining({ tool, session: "native-1" }));
    expect((await log.list("native-1"))[0]).toMatchObject({ tool, text: "R", position: "hook-context" });
  });

  it("answers null for an unknown client, an empty prompt, or no recall", async () => {
    const source = vi.fn<RecallSource>(async () => null);
    const { log } = await setup(source);
    const deps = { source, log, budgetMs: 500, warn: () => {} };
    expect(await recallForNativeHook(deps, { ...body, client: "pi" })).toBeNull();
    expect(await recallForNativeHook(deps, { ...body, prompt: "" })).toBeNull();
    expect(await recallForNativeHook(deps, body)).toBeNull();
  });
});

describe("system prompt at open", () => {
  const hook = createMemoryPromptHook();

  it.each(["claude", "codex", "antigravity"])("adds one fixed note for %s after the prompts already there", async (provider) => {
    const result = await hook({ request: { provider, appendSystemPrompt: ["earlier"] } });
    expect(result?.appendSystemPrompt).toEqual(["earlier", MEMORY_SYSTEM_PROMPT]);
  });

  it("adds the note to a request that had no prompts, without changing the request it was given", async () => {
    const request = { provider: "claude" };
    expect((await hook({ request }))?.appendSystemPrompt).toEqual([MEMORY_SYSTEM_PROMPT]);
    expect(request).toEqual({ provider: "claude" });
  });

  it("leaves other providers alone", async () => {
    expect(await hook({ request: { provider: "opencode" } })).toBeUndefined();
  });

  it("names the block that the recall puts at the end of a message", () => {
    expect(MEMORY_SYSTEM_PROMPT).toContain("tdai_recalled_l1_memories");
  });
});

describe("one recall per Paseo turn, none for a slash prompt", () => {
  it("silences the native hook in every Paseo-opened session of the three tools, and keeps the other env", async () => {
    const hook = createMemoryPromptHook();
    for (const provider of ["claude", "codex", "antigravity"]) {
      const result = await hook({ request: { provider, env: { KEEP: "1" } } });
      expect(result?.env).toEqual({ KEEP: "1", AGENT_MEMORY_RECALL: "0" });
    }
    expect(await hook({ request: { provider: "opencode", env: {} } })).toBeUndefined();
  });

  it.each(["/review", "  /sub claude", "\n\t/compact now"])("gives no recall to the slash prompt %j, native or Paseo", async (prompt) => {
    const source = vi.fn<RecallSource>(async () => "R");
    const { log, turn } = await setup(source);
    const deps = { source, log, budgetMs: 500, warn: () => {} };
    expect(await recallForNativeHook(deps, { client: "claude-code", session_id: "s", cwd: "/p", prompt })).toBeNull();
    expect(await turn("claude", prompt)).toBeUndefined();
    expect(source).not.toHaveBeenCalled();
  });

  it("still recalls a prompt that only contains a slash", async () => {
    const source = vi.fn<RecallSource>(async () => "R");
    const { turn } = await setup(source);
    expect(await turn("claude", "what is a/b")).toEqual({ appendUserContext: "R" });
  });
});
