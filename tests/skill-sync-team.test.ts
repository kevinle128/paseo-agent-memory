/** Which team a use belongs to, what the use event carries, and what the answers of the server do. */
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTaskSessionReporter } from "../server/task-session";
import { hashTeamCatalogFiles } from "../server/team-catalog";
import { canonicalOrigin } from "../shared/base-url";
import { SCOPE_USER, T0, ok, refusal, sessionDefault, syncHarness, teams, type SyncHarness } from "./support/skill-sync-harness";

let h: SyncHarness;
beforeEach(async () => {
  h = await syncHarness();
});
afterEach(() => h.close());

const scope = () => ({ origin: canonicalOrigin(h.panel.origin), userId: SCOPE_USER });

const agent = () => ({
  id: "agent-1", workspaceId: null, parentAgentId: null, provider: "claude", cwd: h.workspace, title: null, background: false,
  metadata: { plane: { host: "https://plane.example.com", workspace_slug: "w", work_item_id: "w1", key: "K-1", title: "t", url: "https://plane.example.com/w/browse/K-1" } },
});

/** One turn start as the task session reporter sends it to the server. */
async function reportTurnStart(): Promise<void> {
  const reporter = createTaskSessionReporter({
    store: h.store,
    api: h.api,
    readSettingsOrigin: async () => h.panel.origin,
    now: () => h.clock.now,
    onBound: (sessionId, boundScope, teamId) => h.sync.noteBinding(sessionId, boundScope, teamId),
    log: () => {},
  });
  const context = { paseo: { agents: { list: async () => ({ entries: [{ agent: { id: "agent-1", status: "running", archivedAt: null } }], pageInfo: { hasMore: false } }) } } };
  await reporter.turnBefore({ agent: agent(), turnId: "turn-0" } as never, context as never);
  await reporter.idle();
  await reporter.stop();
}

/** A pane that an earlier version of the plugin bound: its record says so, and no reply with a team was kept. */
const boundBefore = () =>
  h.store.writeTaskSessions({
    version: 1,
    sessions: {
      "agent-1": {
        scope: scope(), taskId: "w1", planeHost: "https://plane.example.com", workspaceSlug: "w", key: "K-1", title: "t",
        url: "https://plane.example.com/w/browse/K-1", harness: "Claude Code", repo: null, startedAt: T0, endedAt: null, state: "idle",
        turns: 1, currentTurnId: null, boundTaskId: "w1", dirty: false, generation: 1, refused: false, refusedCode: null, rebinds: 0, updatedAt: T0,
      },
    },
  });
const eventTeam = () => h.lastEvents()[0]?.team_id;

describe("the team of a use", () => {
  beforeEach(() => {
    h.panel.always("team-list", teams("T1", "T2"));
    h.panel.always("session-default", sessionDefault("T2"));
  });

  it("is the team of the task that the pane is bound to, not the session default", async () => {
    await h.sync.noteBinding("agent-1", scope(), "T1");
    await h.use(await h.skill("alpha"));
    expect(eventTeam()).toBe("T1");
    expect(h.sends()[0]?.team_id).toBe("T1");
  });

  it("is the team that was bound at the time of the use when the pane changes task", async () => {
    const dir = await h.skill("alpha");
    await h.sync.noteBinding("agent-1", scope(), "T1");
    h.clock.now = T0 + 1_000;
    await h.use(dir);
    expect(eventTeam()).toBe("T1");
    h.clock.now = T0 + 2_000;
    await h.sync.noteBinding("agent-1", scope(), "T2");
    h.clock.now = T0 + 3_000;
    await h.use(dir);
    expect(eventTeam()).toBe("T2");
    // A use whose time is before the second bind still belongs to the first team.
    h.clock.now = T0 + 1_500;
    await h.use(dir);
    expect(eventTeam()).toBe("T1");
  });

  it("survives a restart of the plugin, because a bound pane is not bound again", async () => {
    await h.sync.noteBinding("agent-1", scope(), "T1");
    h.restart();
    await h.use(await h.skill("alpha"));
    expect(eventTeam()).toBe("T1");
  });

  it("is written once when later replies name the same team", async () => {
    const write = vi.spyOn(h.store, "writeSkillSync");
    await h.sync.noteBinding("agent-1", scope(), "T1");
    await h.sync.noteBinding("agent-1", scope(), "T1");
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("does not come from a bind of another account", async () => {
    await h.sync.noteBinding("agent-1", { ...scope(), userId: "someone-else" }, "T1");
    await h.use(await h.skill("alpha"));
    expect(eventTeam()).toBe("T2");
  });

  it("comes from the bind reply that the task session reporter gets", async () => {
    h.panel.always("task-upsert", { body: ok() });
    h.panel.always("session-bind", { body: ok({ session_id: "agent-1", team_id: "T1", task_id: "w1" }) });
    h.panel.always("session-update", { body: ok() });
    await reportTurnStart();
    expect(h.panel.count("session-bind")).toBe(1);
    await h.use(await h.skill("alpha"));
    expect(eventTeam()).toBe("T1");
  });

  it("is unknown for a pane bound before this version, and comes from its next update reply", async () => {
    h.panel.always("session-default", sessionDefault("T1"));
    h.panel.always("session-update", { body: ok({ session_id: "agent-1", team_id: "T2", task_id: "w1" }) });
    await boundBefore();
    const dir = await h.skill("alpha");
    await h.use(dir);
    expect(h.lastEvents()[0]).not.toHaveProperty("team_id");
    expect(h.sends()).toEqual([]);
    expect(h.panel.count("session-default")).toBe(0);
    await reportTurnStart();
    expect(h.panel.count("session-bind")).toBe(0);
    await h.use(dir);
    expect(eventTeam()).toBe("T2");
  });

  it("is the team of the session default when no pane is bound", async () => {
    await h.use(await h.skill("alpha"));
    expect(eventTeam()).toBe("T2");
    const asked = h.panel.requests.find((request) => request.route === "session-default");
    expect(asked?.body).toEqual({ user_id: SCOPE_USER });
  });

  it("is the only active team when the default names a team that the person left", async () => {
    h.panel.always("team-list", teams("T1"));
    h.panel.always("session-default", sessionDefault("T9"));
    await h.use(await h.skill("alpha"));
    expect(eventTeam()).toBe("T1");
  });

  it("is the only active team when the default cannot be read", async () => {
    h.panel.always("team-list", teams("T1"));
    h.panel.always("session-default", refusal(50_000));
    await h.use(await h.skill("alpha"));
    expect(eventTeam()).toBe("T1");
  });

  it("is unknown with several active teams and no default: the use is stored as before and nothing is synced", async () => {
    h.panel.always("session-default", sessionDefault(null));
    await h.use(await h.skill("alpha"));
    expect(h.lastEvents()).toHaveLength(1);
    expect(h.lastEvents()[0]).not.toHaveProperty("team_id");
    expect(h.lastEvents()[0]).not.toHaveProperty("folder_hash");
    expect(h.sends()).toEqual([]);
  });

  it("still records the use when the kept teams cannot be read, and guesses no team", async () => {
    vi.spyOn(h.store, "readSkillSync").mockRejectedValue(new Error("EACCES"));
    await h.use(await h.skill("alpha"));
    expect(h.lastEvents()).toHaveLength(1);
    expect(h.lastEvents()[0]).not.toHaveProperty("team_id");
  });

  it("reads the session default and the team list at most once in one turn", async () => {
    await h.use([await h.skill("alpha"), await h.skill("beta")]);
    expect(h.lastEvents()).toHaveLength(2);
    expect(h.panel.count("session-default")).toBe(1);
    expect(h.panel.count("team-list")).toBe(1);
  });
});

describe("the use event", () => {
  it("carries the hash of the files that the sync sends, without a file with a secret name", async () => {
    const dir = await h.skill("alpha", { "ref/notes.md": "notes", ".env": "A=1", "key.pem": "x" });
    await h.use(dir);
    const file = (path: string, text: string) => ({ path, bytes: Buffer.from(text), executable: false });
    const expected = hashTeamCatalogFiles([file("SKILL.md", "# alpha\n"), file("ref/notes.md", "notes")]);
    expect(h.lastEvents()[0]?.folder_hash).toBe(expected);
    expect(h.sends()[0]?.folder_hash).toBe(expected);
    expect((h.sends()[0]?.files as { path: string }[]).map((item) => item.path)).toEqual(["SKILL.md", "ref/notes.md"]);
  });
});

describe("the answers to a use", () => {
  it("need: sends the folder once", async () => {
    // A read and a second read of one skill are two events and one folder.
    const dir = await h.skill("alpha");
    await h.use([dir, dir]);
    expect(h.sends()).toEqual([
      {
        user_key: expect.any(String),
        team_id: "T1",
        machine_id: h.credential.installId,
        harness: "claude",
        root_kind: "claude_user",
        relative_path: "alpha/SKILL.md",
        folder_hash: h.lastEvents()[0]?.folder_hash,
        files: [{ path: "SKILL.md", content: "# alpha\n", encoding: "utf-8", is_executable: false }],
      },
    ]);
  });

  it.each([["have"], ["stopped"], [null]] as const)("%s: sends nothing and leaves the folder as it is", async (answer) => {
    h.answers.of = () => answer;
    const dir = await h.skill("alpha", { "ref/a.md": "a" });
    const before = await h.snapshot(dir);
    await h.use(dir);
    await h.report();
    expect(h.sends()).toEqual([]);
    expect(await h.snapshot(dir)).toEqual(before);
  });

  it.each([
    ["no answers field", { recorded: 1, duplicates: 0 }],
    ["answers that are not a list", { recorded: 1, answers: "need" }],
    ["answers of another count", { recorded: 1, answers: ["need", "need"] }],
    ["an answer of an unknown kind", { recorded: 1, answers: [{ answer: "need" }] }],
    ["no data", null],
  ])("an older server with %s: records the use, sends nothing, and does not fail", async (_name, data) => {
    h.panel.always("usage-record", { body: ok(data) });
    await h.use(await h.skill("alpha"));
    await h.report();
    expect(h.panel.count("usage-record")).toBe(1);
    expect(h.sends()).toEqual([]);
    expect(h.logs).toEqual([]);
  });

  it.each([
    ["a 5xx answer", refusal(50_001)],
    ["a 503 answer", refusal(50_301)],
    ["no connection", { raw: "<html>", status: 503 }],
  ])("%s to the use: the folder waits and goes at the next inventory report", async (_name, response) => {
    h.panel.queue("usage-record", response);
    await h.use(await h.skill("alpha"));
    expect(h.sends()).toEqual([]);
    await h.report();
    expect(h.sends()).toHaveLength(1);
    expect(h.sends()[0]?.relative_path).toBe("alpha/SKILL.md");
  });

  it("a refused use is not marked: the server would refuse it again", async () => {
    h.panel.queue("usage-record", refusal(40_001));
    await h.use(await h.skill("alpha"));
    await h.report();
    expect(h.sends()).toEqual([]);
  });

  it("keeps the uses of a folder that the person reads outside the user folders", async () => {
    const dir = await h.folder(join(h.workspace, ".claude", "skills", "local"));
    await h.use(dir);
    expect(h.sends()[0]).toMatchObject({ root_kind: "claude_project" });
  });
});
