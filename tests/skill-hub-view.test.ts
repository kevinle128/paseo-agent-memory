import { describe, expect, it } from "vitest";
import type { LocalInventoryRow } from "../shared/inventory";
import type { InstalledPlugin } from "../shared/plugins";
import type { HubRequest, HubUsageEvent, SkillHubSnapshot } from "../shared/skill-hub";
import type { SyncedFolder, SyncedItem, SyncedList } from "../shared/skill-synced";
import en from "../client/locales/en.json";
import {
  changeCardState,
  savedCopy,
  HUB_PARTS,
  HUB_TABS,
  hubBarTab,
  buildHubScreen,
  buildSkillCards,
  explanationFor,
  filterSkillCards,
  hubTab,
  inboxMessages,
  scoreFormula,
  scoreFromCounts,
  skillHistory,
  skillHubLocation,
  historyKind,
  historyRows,
  historySkills,
  reviewBase,
  updateNotice,
  personOptions,
  shortDate,
  syncedInboxCards,
  syncedRows,
} from "../client/skill-hub-view";

const HASH = "a".repeat(64);
const NOW = 1_800_000_000_000;

function row(overrides: Partial<LocalInventoryRow>): LocalInventoryRow {
  return {
    inventory_id: 1,
    machine_id: "machine-1",
    harness: "claude",
    source: "user",
    name: "alpha-skill",
    root_kind: "claude_user",
    relative_path: "alpha-skill/SKILL.md",
    content_hash: HASH,
    reported_at_ms: NOW,
    present: 1,
    ...overrides,
  };
}

function hub(overrides: Partial<Extract<SkillHubSnapshot, { state: "connected" }>> = {}): SkillHubSnapshot {
  return {
    state: "connected",
    username: "ada",
    email: "ada@example.com",
    teams: [],
    mcpEnabled: true,
    harnesses: ["cursor", "claude", "omp"],
    catalog: [],
    usage: [],
    managed: [],
    ...overrides,
  };
}

const inventory = {
  state: "connected" as const,
  scanning: false,
  items: [
    row({}),
    row({
      inventory_id: 2,
      name: "beta-skill",
      source: "project" as const,
      harness: "codex" as const,
      relative_path: "beta-skill/SKILL.md",
    }),
    row({
      inventory_id: 3,
      name: "gamma-skill",
      source: "third_party_plugin" as const,
      harness: "agy" as const,
      relative_path: "plugins/gamma-skill/SKILL.md",
    }),
    row({
      inventory_id: 4,
      name: "hidden-skill",
      relative_path: "/Users/secret/hidden-skill/SKILL.md",
    }),
    row({
      inventory_id: 5,
      name: "home-skill",
      relative_path: "Users/secret/home-skill/SKILL.md",
    }),
  ],
  syncedAt: "2026-11-01T00:00:00.000Z",
};

describe("Skill Hub view", () => {
  it("shows three tabs, with skills and team as the two parts of the managing tab", () => {
    expect(HUB_TABS).toEqual(["home", "manage", "health"]);
    expect(HUB_PARTS).toEqual(["skills", "team"]);
    expect(HUB_PARTS.map(hubBarTab)).toEqual(["manage", "manage"]);
    expect([hubBarTab("home"), hubBarTab("health")]).toEqual(["home", "health"]);
  });

  it("opens the hub on Dashboard, keeps the old addresses, and sends an old approvals route to the team part", () => {
    for (const tab of ["home", "skills", "team", "health"]) expect(hubTab(tab)).toBe(tab);
    expect(hubTab("manage")).toBe("home");
    expect(hubTab(undefined)).toBe("home");
    expect(hubTab("nope")).toBe("home");
    expect(hubTab("review")).toBe("team");
    expect(skillHubLocation()).toEqual({ screenId: "skill-hub", params: { tab: "home" } });
    expect(skillHubLocation("health").params).toEqual({ tab: "health" });
  });

  it("drops unsafe inventory paths and filters search and source", () => {
    const cards = buildSkillCards(inventory, [], NOW, 30);
    const names = cards.map((card) => card.name);
    expect(names).toEqual(["alpha-skill", "beta-skill", "gamma-skill"]);
    expect(JSON.stringify(cards)).not.toContain("/Users/");
    expect(JSON.stringify(cards)).not.toContain("Users/secret");
    expect(filterSkillCards(cards, "beta", "all").map((card) => card.name)).toEqual(["beta-skill"]);
    expect(filterSkillCards(cards, "", "mine").map((card) => card.name)).toEqual(["alpha-skill", "beta-skill"]);
    expect(filterSkillCards(cards, "", "external").map((card) => card.name)).toEqual(["gamma-skill"]);
  });

  it("explains the score as effectiveness times 100 and withholds it under 5 uses", () => {
    expect(scoreFormula(8, 10)).toEqual({ pct: 80, score: "80.0" });
    expect(scoreFromCounts(4, 3)).toEqual({ kind: "insufficient", uses: 4 });
    expect(scoreFromCounts(6, null)).toEqual({ kind: "unscored", uses: 6 });
    const scored = scoreFromCounts(10, 8);
    expect(scored).toMatchObject({ kind: "scored", pct: 80, score: "80.0", completed: 8, uses: 10 });
    expect(explanationFor(scored)).toEqual({
      calcKey: "hub.scoreCalc",
      vars: { completed: 8, uses: 10, pct: 80, score: "80.0" },
    });
    expect(explanationFor(scoreFromCounts(2, 1)).calcKey).toBe("hub.notEnough");
    expect(explanationFor("average").calcKey).toBe("hub.scoreAvg");
    expect(en.hub.scoreBody).toContain("Score = Effectiveness × 100");
  });

  it("builds every tab from real rows and leaves team health empty", () => {
    const usage: HubUsageEvent[] = [
      ...Array.from({ length: 8 }, (_, index) => ({
        skillName: "alpha-skill",
        harness: "claude" as const,
        usedAtMs: NOW - index * 1000,
        outcome: "completed" as const,
      })),
      { skillName: "alpha-skill", harness: "claude", usedAtMs: NOW - 500, outcome: "abandoned" },
      { skillName: "alpha-skill", harness: "codex", usedAtMs: NOW - 400, outcome: "abandoned" },
    ];
    const connected = hub({
      usage,
      harnesses: ["claude", "codex", "agy", "cursor", "omp"],
      catalog: [
        {
          itemId: "item-1",
          teamId: "team-1",
          kind: "plugin",
          name: "alpha-plugin",
          description: "ships alpha",
          version: 4,
          updatedBy: "ada",
          updatedAtMs: NOW,
        },
      ],
      managed: [{ kind: "plugin", name: "alpha-plugin", teamId: "team-1", version: 4 }],
    });
    const home = buildHubScreen({
      tab: "home",
      inventory,
      hub: connected,
      hubError: false,
      now: NOW,
      periodDays: 30,
      scope: "mine",
      skillQuery: "",
      sourceFilter: "all",
      teamQuery: "",
    });
    expect(home.tab).toBe("home");
    expect(home.kpis.totalSkills).toBe("3");
    expect(home.kpis.averageScore).toBe("80.0");
    expect(home.kpis.sessions).toBe("10");
    expect(home.kpis.success).toBe("80.0%");
    expect(home.top[0]?.name).toBe("alpha-skill");
    expect(home.top[0]?.harnesses).toEqual(["claude"]);
    expect(home.recent).toHaveLength(6);
    expect(home.connection.email).toBe("ada@example.com");
    expect(home.connection.harnesses).toEqual(["claude", "codex", "agy", "cursor", "omp"]);
    expect(home.connection.lastSync).toBe("2026-11-01T00:00:00.000Z");
    expect(home.plugins.map((plugin) => plugin.name)).toEqual(["alpha-plugin"]);

    const skills = buildHubScreen({ ...homeInput(connected), tab: "skills", skillQuery: "gamma", sourceFilter: "external" });
    expect(skills.skills.map((card) => card.name)).toEqual(["gamma-skill"]);
    expect(skills.skillTotal).toBe(1);

    const team = buildHubScreen({ ...homeInput(connected), tab: "team", teamQuery: "alpha" });
    expect(team.team).toEqual([
      expect.objectContaining({ name: "alpha-plugin", version: 4, updatedBy: "ada", localVersion: 4, status: "current" }),
    ]);
    expect(buildHubScreen({ ...homeInput(connected), tab: "team", teamQuery: "missing" }).team).toEqual([]);

    const teamCatalog = connected.state === "connected" ? connected.catalog : [];
    // A failed download keeps the older copy, so the card must name both versions.
    const older = buildHubScreen({
      ...homeInput(hub({ catalog: teamCatalog, managed: [{ kind: "plugin", name: "alpha-plugin", teamId: "team-1", version: 3 }] })),
      tab: "team",
    });
    expect(older.team[0]).toMatchObject({ version: 4, localVersion: 3, status: "outdated" });
    const otherTeam = buildHubScreen({
      ...homeInput(hub({ catalog: teamCatalog, managed: [{ kind: "plugin", name: "alpha-plugin", teamId: "team-2", version: 4 }] })),
      tab: "team",
    });
    expect(otherTeam.team[0]).toMatchObject({ localVersion: null, status: "missing", tools: [], issues: [{ code: "other_team" }] });

    // Tools are only those the last pull delivered to, for this team's copy. Reasons and
    // deliveries of another team's item with the same name stay on that team's card.
    const teamTwo = { ...teamCatalog[0]!, itemId: "item-2", teamId: "team-2" };
    const pulled = buildHubScreen({
      ...homeInput(
        hub({
          catalog: [...teamCatalog, teamTwo],
          managed: [{ kind: "plugin", name: "alpha-plugin", teamId: "team-1", version: 4 }],
          sync: {
            listFailed: false,
            delivered: [
              { kind: "plugin", name: "alpha-plugin", teamId: "team-1", targetId: "codex" },
              { kind: "plugin", name: "alpha-plugin", teamId: "team-1", targetId: "claude" },
              { kind: "plugin", name: "alpha-plugin", teamId: "team-2", targetId: "cursor" },
            ],
            issues: [
              { kind: "plugin", name: "alpha-plugin", teamId: "team-1", code: "claude_plugin_command_failed", targetId: "claude" },
              { kind: "plugin", name: "alpha-plugin", teamId: "team-1", code: "agy_cli_missing", targetId: "agy" },
              { kind: "plugin", name: "alpha-plugin", teamId: "team-2", code: "download_failed" },
            ],
          },
        }),
      ),
      tab: "team",
    });
    expect(pulled.teamPullListFailed).toBe(false);
    expect(pulled.team[0]).toMatchObject({
      status: "current",
      tools: ["claude", "codex"],
      issues: [
        { code: "claude_plugin_command_failed", targetId: "claude" },
        { code: "agy_cli_missing", targetId: "agy" },
      ],
    });
    expect(pulled.team[1]).toMatchObject({ status: "missing", tools: [], issues: [{ code: "download_failed" }, { code: "other_team" }] });
    expect(older.team[0]).toMatchObject({ tools: [], issues: [] });
    const listFailed = buildHubScreen({
      ...homeInput(hub({ catalog: teamCatalog, sync: { listFailed: true, delivered: [], issues: [] } })),
      tab: "team",
    });
    expect(listFailed.teamPullListFailed).toBe(true);

    // Rolled-back version (local > server) is outdated; a replaced item with a different itemId is missing.
    const rolledBack = buildHubScreen({
      ...homeInput(hub({ catalog: [{ ...teamCatalog[0]!, version: 1 }], managed: [{ kind: "plugin", name: "alpha-plugin", teamId: "team-1", itemId: "item-1", version: 3 }] })),
      tab: "team",
    });
    expect(rolledBack.team[0]).toMatchObject({ version: 1, localVersion: 3, status: "outdated" });

    const replaced = buildHubScreen({
      ...homeInput(
        hub({
          catalog: [{ ...teamCatalog[0]!, itemId: "item-new", version: 1 }],
          managed: [{ kind: "plugin", name: "alpha-plugin", teamId: "team-1", itemId: "item-1", version: 1 }],
          sync: {
            listFailed: false,
            delivered: [{ kind: "plugin", name: "alpha-plugin", teamId: "team-1", targetId: "cursor" }],
            issues: [
              { kind: "plugin", name: "alpha-plugin", teamId: "team-1", code: "claude_plugin_command_failed", targetId: "claude" },
              { kind: "plugin", name: "alpha-plugin", teamId: "team-1", code: "download_failed" },
            ],
          },
        }),
      ),
      tab: "team",
    });
    expect(replaced.team[0]).toMatchObject({
      version: 1,
      localVersion: null,
      status: "missing",
      tools: [],
      issues: [{ code: "download_failed" }],
    });

    // Duplicate tool issues for the same item and tool are collapsed so UI keys stay unique.
    const dupIssues = buildHubScreen({
      ...homeInput(
        hub({
          catalog: teamCatalog,
          managed: [{ kind: "plugin", name: "alpha-plugin", teamId: "team-1", itemId: "item-1", version: 4 }],
          sync: {
            listFailed: false,
            delivered: [],
            issues: [
              { kind: "plugin", name: "alpha-plugin", teamId: "team-1", code: "tool_folder_taken", targetId: "codex" },
              { kind: "plugin", name: "alpha-plugin", teamId: "team-1", code: "tool_folder_taken", targetId: "codex" },
            ],
          },
        }),
      ),
      tab: "team",
    });
    expect(dupIssues.team[0]?.issues).toEqual([{ code: "tool_folder_taken", targetId: "codex" }]);

    // A held copy reaches no tool. Its removed skills are listed, and it is not taken for a failed install.
    const held = buildHubScreen({
      ...homeInput(
        hub({
          catalog: teamCatalog,
          managed: [{ kind: "plugin", name: "alpha-plugin", teamId: "team-1", itemId: "item-1", version: 3, local: "changed" }],
          requested: [{ teamId: "team-1", name: "alpha-plugin" }],
          sync: { listFailed: false, delivered: [], issues: [{ kind: "plugin", name: "alpha-plugin", teamId: "team-1", code: "removal_held", removedSkills: ["review"] }] },
        }),
      ),
      tab: "team",
    });
    expect(held.team[0]).toMatchObject({ installed: true, issues: [{ code: "removal_held", removedSkills: ["review"] }] });

    // The approvals live in the team tab: a snapshot without a request list shows none.
    expect(buildHubScreen({ ...homeInput(connected), tab: "review" }).tab).toBe("team");
    expect(buildHubScreen({ ...homeInput(connected), tab: "team" }).requests).toEqual({ review: [], mine: [], pending: 0 });
    const health = buildHubScreen({ ...homeInput(connected), tab: "health" });
    expect(health.healthEmpty).toBe(true);

    // A skill item from an older server is neither listed nor counted: the team catalog holds plugins only.
    const withSkillItem = hub({
      ...(connected.state === "connected" ? connected : {}),
      catalog: [
        ...(connected.state === "connected" ? connected.catalog : []),
        { itemId: "item-s", teamId: "team-1", kind: "skill", name: "old-skill", description: "", version: 1, updatedBy: "", updatedAtMs: 0 },
      ],
    });
    const teamScope = buildHubScreen({ ...homeInput(withSkillItem), scope: "team" });
    expect(teamScope.kpis.teamNote).toBe(true);
    expect(teamScope.kpis.averageScore).toBe("—");
    expect(teamScope.kpis.sessions).toBe("—");
    expect(teamScope.kpis.totalSkills).toBe("1");
    expect(teamScope.top).toEqual([]);
    expect(buildHubScreen({ ...homeInput(withSkillItem), tab: "team" }).team.map((item) => item.name)).toEqual(["alpha-plugin"]);
  });

  it("reads the local change, the update line, the note and the newest own request of a team card", () => {
    const item = { itemId: "item-1", teamId: "team-1", kind: "plugin" as const, name: "alpha-plugin", description: "d", version: 4, updatedBy: "ada", updatedAtMs: 1, note: "fix the build" };
    const base = { kind: "plugin" as const, name: "alpha-plugin", teamId: "team-1", itemId: "item-1" };
    const request = (requestId: string, submittedAtMs: number, name = "alpha-plugin") => ({
      requestId, teamId: "team-1", name, description: "d", fileCount: 1, totalBytes: 1, submittedBy: "ada", submittedAtMs, status: "pending" as const,
    });
    const card = (managed: Extract<SkillHubSnapshot, { state: "connected" }>["managed"], mine: ReturnType<typeof request>[] = []) =>
      buildHubScreen({ ...homeInput(hub({ catalog: [item], managed, requests: { review: [], mine } })), tab: "team" }).team[0]!;

    expect(card([{ ...base, version: 4 }])).toMatchObject({ localChange: "none", updatedFrom: null, note: "fix the build", myRequest: null });
    expect(card([{ ...base, version: 4, local: "changed", localHash: HASH }]).localChange).toBe("changed");
    // The catalog moved on while the copy has changes: that is the conflict.
    expect(card([{ ...base, version: 3, local: "changed", localHash: HASH }]).localChange).toBe("conflict");
    expect(card([{ ...base, version: 4, updatedFrom: 3 }]).updatedFrom).toBe(3);
    expect(card([{ ...base, version: 3, local: "changed", localHash: HASH, toolsVersion: 4 }]).toolsVersion).toBe(4);
    expect(card([{ ...base, version: 3, local: "changed", localHash: HASH }]).toolsVersion).toBeNull();
    expect(card([], []).localChange).toBe("none");
    const mine = [request("tcreq-AAAAAAAAAAAA", 10), request("tcreq-BBBBBBBBBBBB", 30), request("tcreq-CCCCCCCCCCCC", 20), request("tcreq-DDDDDDDDDDDD", 99, "other-plugin")];
    expect(card([{ ...base, version: 4 }], mine).myRequest?.requestId).toBe("tcreq-BBBBBBBBBBBB");
  });

  it("gives a card the merge of the last sync only for its own plugin and the version of the server", () => {
    const item = { itemId: "item-1", teamId: "team-1", kind: "plugin" as const, name: "alpha-plugin", description: "d", version: 4, updatedBy: "ada", updatedAtMs: 1 };
    const managed = [{ kind: "plugin" as const, name: "alpha-plugin", teamId: "team-1", itemId: "item-1", version: 3, local: "changed" as const, localHash: HASH }];
    const entry = { name: "alpha-plugin", teamId: "team-1", version: 4, outcome: "waiting" as const };
    const card = (merges?: (typeof entry)[]) =>
      buildHubScreen({ ...homeInput(hub({ catalog: [item], managed, sync: { listFailed: false, delivered: [], issues: [], ...(merges ? { merges } : {}) } })), tab: "team" }).team[0]!;
    expect(card([entry]).merge).toEqual(entry);
    expect(card([{ ...entry, version: 3 }, { ...entry, teamId: "team-2" }, { ...entry, name: "other" }]).merge).toBeNull();
    expect(card().merge).toBeNull();
  });

  it("knows a pending request that no admin can approve any more, and where the replaced copy is", () => {
    const request = { requestId: "tcreq-AAAAAAAAAAAA", teamId: "team-1", name: "alpha-plugin", description: "d", fileCount: 1, totalBytes: 1, submittedBy: "ada", submittedAtMs: 1, status: "pending" as const, baseVersion: 1 };
    const state = (localChange: "none" | "changed" | "conflict", baseVersion: number) =>
      changeCardState({ localChange, localVersion: localChange === "conflict" ? 1 : 2, version: 2, myRequest: { ...request, baseVersion }, localHash: localChange === "none" ? null : HASH })?.kind;
    expect(state("none", 1)).toBe("overtaken");
    expect(state("none", 2)).toBe("pending");
    // The copy is on the server version after a merge: the request before it cannot be approved, so it does not wait.
    expect(state("changed", 1)).toBe("resend");
    expect(state("changed", 2)).toBe("pending");
    expect(state("conflict", 1)).toBe("stale");
    expect(savedCopy({ backup: "~/copy", localVersion: 2, version: 2 })).toBe("~/copy");
    expect(savedCopy({ backup: "~/copy", localVersion: 2, version: 3 })).toBeNull();
    expect(savedCopy({ backup: null, localVersion: 2, version: 2 })).toBeNull();
  });

  it("scores only judged uses and keeps unjudged uses in the count", () => {
    const day = 86_400_000;
    const mixed = hub({
      usage: [
        ...Array.from({ length: 4 }, () => ({ skillName: "alpha-skill", usedAtMs: NOW - 1000, outcome: "completed" as const })),
        { skillName: "alpha-skill", usedAtMs: NOW - 1000, outcome: "abandoned" as const },
        ...Array.from({ length: 3 }, () => ({ skillName: "alpha-skill", usedAtMs: NOW - 1000 })),
      ],
    });
    const model = buildHubScreen(homeInput(mixed));
    const alpha = model.skills.find((card) => card.name === "alpha-skill");
    expect(alpha?.uses).toBe(8);
    expect(alpha?.score).toMatchObject({ kind: "scored", completed: 4, uses: 5, pct: 80, score: "80.0" });
    expect(model.kpis.sessions).toBe("8");
    expect(model.kpis.success).toBe("80.0%");
    expect(model.kpis.averageScore).toBe("80.0");

    const pending = hub({
      usage: [
        ...Array.from({ length: 4 }, () => ({ skillName: "alpha-skill", usedAtMs: NOW - 1000, outcome: "completed" as const })),
        ...Array.from({ length: 2 }, () => ({ skillName: "alpha-skill", usedAtMs: NOW - 1000 })),
      ],
    });
    const withheld = buildHubScreen(homeInput(pending)).skills.find((card) => card.name === "alpha-skill");
    expect(withheld?.uses).toBe(6);
    expect(withheld?.score).toEqual({ kind: "unscored", uses: 6 });

    const ignored = hub({
      usage: Array.from({ length: 6 }, () => ({
        skillName: "alpha-skill",
        usedAtMs: NOW - 1000,
        outcome: "not_applied" as const,
      })),
    });
    const notApplied = buildHubScreen(homeInput(ignored));
    expect(notApplied.skills.find((card) => card.name === "alpha-skill")?.score).toEqual({ kind: "unscored", uses: 6 });
    expect(notApplied.kpis.sessions).toBe("6");
    expect(notApplied.kpis.success).toBe("—");

    const windowed = hub({
      usage: [
        { skillName: "alpha-skill", usedAtMs: NOW - 6 * day, outcome: "completed" as const },
        { skillName: "alpha-skill", usedAtMs: NOW - 8 * day, outcome: "completed" as const },
        { skillName: "alpha-skill", usedAtMs: NOW - 31 * day, outcome: "completed" as const },
        { skillName: "alpha-skill", usedAtMs: NOW + 1000, outcome: "completed" as const },
        { skillName: "alpha-skill", usedAtMs: NOW + 5 * 60_000, outcome: "completed" as const },
      ],
    });
    const week = buildHubScreen({ ...homeInput(windowed), periodDays: 7 });
    const month = buildHubScreen({ ...homeInput(windowed), periodDays: 30 });
    expect(week.skills.find((card) => card.name === "alpha-skill")?.uses).toBe(2);
    expect(month.skills.find((card) => card.name === "alpha-skill")?.uses).toBe(3);
    expect(week.recent.map((item) => item.usedAtMs)).toEqual([NOW + 1000, NOW - 6 * day]);
    expect(month.recent.map((item) => item.usedAtMs)).toEqual([NOW + 1000, NOW - 6 * day, NOW - 8 * day]);
  });

  it("shows not enough data when usage has no completed or abandoned outcome", () => {
    const connected = hub({
      usage: Array.from({ length: 6 }, () => ({ skillName: "alpha-skill", usedAtMs: NOW - 1000 })),
    });
    const model = buildHubScreen(homeInput(connected));
    expect(model.skills.find((card) => card.name === "alpha-skill")?.score).toEqual({ kind: "unscored", uses: 6 });
    expect(model.kpis.averageScore).toBe("—");
    expect(model.kpis.success).toBe("—");
    expect(model.kpis.sessions).toBe("6");
  });

  it("counts the requests that wait for this account, and passes the account's own uploads on", () => {
    const request = (extra: Partial<HubRequest> = {}): HubRequest => ({
      requestId: "tcreq-AbCdEf123456",
      teamId: "team-1",
      name: "pack",
      description: "",
      fileCount: 2,
      totalBytes: 10,
      submittedBy: "ann",
      submittedAtMs: 1,
      status: "pending",
      ...extra,
    });
    const waiting = [request(), request({ requestId: "tcreq-ZzYyXx987654", name: "other" })];
    const mine = [request({ status: "rejected", rejectReason: "too big" })];
    const model = buildHubScreen({ ...homeInput(hub({ requests: { review: waiting, mine } })), tab: "team" });
    expect(model.requests).toEqual({ review: waiting, mine, pending: 2 });
    const failed = buildHubScreen({ ...homeInput(hub({ requestsError: "unsupported" })), tab: "team" });
    expect(failed.requests).toEqual({ review: [], mine: [], pending: 0, error: "unsupported" });
    // Signed out: nothing is shown.
    expect(buildHubScreen({ ...homeInput({ state: "signed_out" }), tab: "team" }).requests.pending).toBe(0);
  });

  it("keeps the inbox empty while there is no copy state", () => {
    expect(inboxMessages("action", undefined)).toEqual([]);
    expect(inboxMessages("all", undefined)).toEqual([]);
  });

  it("hides inventory when signed out and shows dashes while inventory is loading or errored", () => {
    const signedOut = buildHubScreen({
      ...homeInput({ state: "signed_out" }),
      inventory,
    });
    expect(signedOut.signedOut).toBe(true);
    expect(signedOut.skills).toEqual([]);
    expect(signedOut.top).toEqual([]);
    expect(signedOut.kpis.totalSkills).toBe("—");
    expect(signedOut.connection.tracked).toBe("—");
    expect(signedOut.connection.lastSync).toBeNull();

    const loadingInv = buildHubScreen({
      ...homeInput(hub()),
      inventory: undefined,
    });
    expect(loadingInv.kpis.totalSkills).toBe("—");
    expect(loadingInv.connection.tracked).toBe("—");
    expect(loadingInv.connection.inventoryError).toBeUndefined();

    const failedInv = buildHubScreen({
      ...homeInput(hub()),
      inventory: { state: "connected", scanning: false, items: [], error: "bad_response" },
    });
    expect(failedInv.kpis.totalSkills).toBe("—");
    expect(failedInv.connection.tracked).toBe("—");
    expect(failedInv.connection.inventoryError).toBe("bad_response");

    const signedOutInv = buildHubScreen({
      ...homeInput(hub()),
      inventory: { state: "signed_out" },
    });
    expect(signedOutInv.kpis.totalSkills).toBe("—");
    expect(signedOutInv.connection.tracked).toBe("—");
    expect(signedOutInv.connection.inventoryError).toBeUndefined();
  });

  it("does not mark hub as signed out when the hub RPC fails", () => {
    const failed = buildHubScreen({
      ...homeInput(hub()),
      hub: undefined,
      hubError: true,
    });
    expect(failed.loading).toBe(false);
    expect(failed.loadFailed).toBe(true);
    expect(failed.signedOut).toBe(false);
  });

  it("marks skill cards unscored rather than insufficient when usage is unavailable", () => {
    const unsupported = buildHubScreen(homeInput(hub({ usageError: "unsupported", usage: [] })));
    const alpha = unsupported.skills.find((card) => card.name === "alpha-skill");
    expect(alpha?.uses).toBe(0);
    expect(alpha?.score).toEqual({ kind: "unscored", uses: 0 });
  });
});

function homeInput(snapshot: SkillHubSnapshot) {
  return {
    tab: "home",
    inventory,
    hub: snapshot,
    hubError: false,
    now: NOW,
    periodDays: 30 as const,
    scope: "mine" as const,
    skillQuery: "",
    sourceFilter: "all" as const,
    teamQuery: "",
  };
}

describe("a team plugin card with hooks that are not on", () => {
  const item = { itemId: "item-1", teamId: "team-1", kind: "plugin" as const, name: "alpha-plugin", description: "ships alpha", version: 4, updatedBy: "ada", updatedAtMs: NOW };
  const row = { kind: "plugin" as const, name: "alpha-plugin", teamId: "team-1" };
  const card = (...tools: ("claude" | "codex" | "agy" | "cursor")[]) =>
    buildHubScreen({
      ...homeInput(
        hub({
          catalog: [item],
          managed: [{ ...row, itemId: "item-1", version: 4 }],
          requested: [{ teamId: "team-1", name: "alpha-plugin" }],
          sync: {
            listFailed: false,
            delivered: tools.map((targetId) => ({ ...row, targetId })),
            issues: tools.map((targetId) => ({ ...row, code: "plugin_hooks_off" as const, targetId })),
          },
        }),
      ),
      tab: "team",
    }).team[0]!;

  it("names the tools in their order and keeps the plugin installed", () => {
    expect(card("cursor", "codex")).toMatchObject({ hooksOff: ["codex", "cursor"], installed: true, tools: ["codex", "cursor"] });
    expect(card().hooksOff).toEqual([]);
  });
});

describe("installed Claude Code plugins in the hub", () => {
  const plugin = (name: string, skills: string[], extra: Partial<InstalledPlugin> = {}): InstalledPlugin => ({
    key: `${name}@market`,
    name,
    version: "1.0.0",
    skillCount: skills.length,
    hasManifest: true,
    sizeBytes: 100,
    fileCount: 3,
    tooLarge: false,
    skills: skills.map((skill) => ({ name: skill, description: `${skill} does a thing` })),
    ...extra,
  });
  const pluginRow = (id: number, pluginName: string, skill: string, extra: Partial<LocalInventoryRow> = {}) =>
    row({
      inventory_id: id,
      name: skill,
      source: "third_party_plugin",
      root_kind: "claude_plugin",
      relative_path: `${pluginName}/skills/${skill}/SKILL.md`,
      ...extra,
    });
  const withRows = (...extra: LocalInventoryRow[]) => ({ ...inventory, items: [...inventory.items, ...extra] });
  const input = (overrides: Record<string, unknown> = {}) => ({
    ...homeInput(hub()),
    tab: "skills",
    ...overrides,
  });

  it("keeps a plugin skill and a user skill with the same name as two cards with their own uses", () => {
    const sameName = row({ inventory_id: 9, name: "pengi", relative_path: "pengi/SKILL.md" });
    const events: HubUsageEvent[] = [
      ...Array.from({ length: 3 }, () => ({ skillName: "pengi", usedAtMs: NOW - 1000, outcome: "completed" as const, relativePath: "pengi/skills/pengi/SKILL.md" })),
      { skillName: "pengi", usedAtMs: NOW - 1000, outcome: "completed" as const, relativePath: "pengi/SKILL.md" },
      { skillName: "pengi", usedAtMs: NOW - 1000, outcome: "completed" as const },
    ];
    const model = buildHubScreen(
      input({
        inventory: withRows(sameName, pluginRow(10, "pengi", "pengi")),
        hub: hub({ usage: events }),
        installedPlugins: [plugin("pengi", ["pengi"])],
      }),
    );
    const mine = model.cards.find((card) => card.key === "pengi");
    const theirs = model.cards.find((card) => card.key === "pengi:pengi");
    expect(mine).toMatchObject({ plugin: null, label: "pengi", uses: 2 });
    expect(theirs).toMatchObject({ plugin: "pengi", label: "pengi:pengi", uses: 3, paths: ["pengi/skills/pengi/SKILL.md"] });
    expect(model.skills.map((card) => card.key)).not.toContain("pengi:pengi");
    expect(model.skills.map((card) => card.key)).toContain("pengi");
    expect(model.installed.groups[0]?.skills[0]).toMatchObject({ key: "pengi:pengi", uses: 3, hasCard: true });
    // The plugin skill counts in the totals like any other skill.
    expect(model.kpis.totalSkills).toBe("5");

    const detail = skillHistory(hub({ usage: events }), theirs!, NOW, 30);
    expect(detail).toHaveLength(3);
    expect(skillHistory(hub({ usage: events }), mine!, NOW, 30)).toHaveLength(2);
  });

  it("scores a plugin skill like a user skill once it has enough judged uses", () => {
    const events: HubUsageEvent[] = Array.from({ length: 5 }, (_, i) => ({
      skillName: "architect",
      usedAtMs: NOW - 1000,
      outcome: i < 4 ? ("completed" as const) : ("abandoned" as const),
      relativePath: "pengi/skills/architect/SKILL.md",
    }));
    const model = buildHubScreen(
      input({ inventory: withRows(pluginRow(10, "pengi", "architect")), hub: hub({ usage: events }), installedPlugins: [plugin("pengi", ["architect"])] }),
    );
    expect(model.installed.groups[0]?.skills[0]?.score).toMatchObject({ kind: "scored", score: "80.0" });
    expect(model.kpis.averageScore).toBe("80.0");
  });

  it("lists a skill that is not in the inventory yet without a card and with no score", () => {
    const model = buildHubScreen(input({ hub: hub(), installedPlugins: [plugin("pengi", ["new-skill"])] }));
    expect(model.installed.groups[0]?.skills).toEqual([
      expect.objectContaining({ key: "pengi:new-skill", hasCard: false, uses: 0, score: { kind: "insufficient", uses: 0 } }),
    ]);
  });

  it("marks a plugin managed when the team holds it with the same skills, and folds the managed copy into the group", () => {
    const catalogItem = { itemId: "i", teamId: "t", kind: "plugin" as const, name: "pengi", description: "", version: 3, updatedBy: "ada", updatedAtMs: NOW };
    const managedCopy = row({
      inventory_id: 11,
      name: "pengi",
      source: "third_party_plugin",
      root_kind: "claude_third_party",
      relative_path: "pengi/skills/pengi/SKILL.md",
    });
    const model = buildHubScreen(
      input({
        inventory: withRows(pluginRow(10, "pengi", "pengi"), managedCopy),
        hub: hub({ catalog: [catalogItem], managed: [{ kind: "plugin", name: "pengi", teamId: "t", version: 3 }] }),
        installedPlugins: [plugin("pengi", ["pengi"]), plugin("other", ["x"])],
      }),
    );
    expect(model.installed.groups.map((group) => [group.name, group.managed])).toEqual([["other", false], ["pengi", true]]);
    // One card holds both copies, and the managed plugin is not listed a second time under My plugins.
    expect(model.cards.filter((card) => card.plugin === "pengi")).toHaveLength(1);
    expect(model.cards.find((card) => card.key === "pengi:pengi")?.paths).toEqual(["pengi/skills/pengi/SKILL.md"]);
    expect(model.plugins.map((item) => item.name)).not.toContain("pengi");
    expect(model.skills.map((card) => card.key)).not.toContain("pengi");
    // A catalog entry with no copy on this machine cannot be compared, so the name alone does not make it managed.
    const catalogOnly = buildHubScreen(input({ hub: hub({ catalog: [catalogItem] }), installedPlugins: [plugin("pengi", ["pengi"])] }));
    expect(catalogOnly.installed.groups[0]?.managed).toBe(false);
  });

  it("says why a plugin cannot be published", () => {
    const model = buildHubScreen(
      input({
        installedPlugins: [
          plugin("bare", ["a"], { hasManifest: false }),
          plugin("big", ["a"], { tooLarge: true }),
          plugin("both", ["a"], { hasManifest: false, tooLarge: true }),
          plugin("fine", ["a"]),
        ],
      }),
    );
    expect(Object.fromEntries(model.installed.groups.map((group) => [group.name, group.block]))).toEqual({
      bare: "no_manifest",
      big: "too_large",
      both: "no_manifest",
      fine: null,
    });
  });

  it("filters the installed plugins by the search and hides them for Mine", () => {
    const installedPlugins = [plugin("pengi", ["architect", "pengi"]), plugin("figma", ["design"])];
    const byPlugin = buildHubScreen(input({ installedPlugins, skillQuery: "fig" }));
    expect(byPlugin.installed.groups.map((group) => group.name)).toEqual(["figma"]);
    expect(byPlugin.installed.groups[0]?.skills).toHaveLength(1);
    const bySkill = buildHubScreen(input({ installedPlugins, skillQuery: "archi" }));
    expect(bySkill.installed.groups.map((group) => [group.name, group.skills.map((skill) => skill.name)])).toEqual([["pengi", ["architect"]]]);
    expect(bySkill.installed.all).toHaveLength(2);
    expect(bySkill.installed).toMatchObject({ pluginTotal: 1, skillTotal: 1 });
    const mine = buildHubScreen(input({ installedPlugins, sourceFilter: "mine" }));
    expect(mine.installed.groups).toEqual([]);
    expect(mine.installed.all).toHaveLength(2);
    expect(buildHubScreen(input({ installedPlugins, sourceFilter: "external" })).installed.groups).toHaveLength(2);
  });

  it("shows no installed plugin while signed out", () => {
    const model = buildHubScreen({ ...input({ installedPlugins: [plugin("pengi", ["a"])] }), hub: { state: "signed_out" } });
    expect(model.installed.groups).toEqual([]);
  });

  it("gives a plugin use to no user skill, even when that plugin is not on this machine", () => {
    const review = row({ inventory_id: 40, name: "review", relative_path: "review/SKILL.md" });
    const events: HubUsageEvent[] = [
      { skillName: "review", usedAtMs: NOW - 1000, outcome: "completed", relativePath: "foo/skills/review/SKILL.md" },
      { skillName: "review", usedAtMs: NOW - 1000, outcome: "completed", relativePath: "review/SKILL.md" },
    ];
    const model = buildHubScreen(input({ inventory: withRows(review), hub: hub({ usage: events }) }));
    expect(model.cards.find((card) => card.key === "review")?.uses).toBe(1);
    const copy = row({ inventory_id: 41, name: "kept", root_kind: "claude_third_party", source: "third_party_plugin", relative_path: "foo/skills/kept/SKILL.md" });
    const own = buildHubScreen(
      input({ inventory: withRows(copy), hub: hub({ usage: [{ skillName: "kept", usedAtMs: NOW - 1000, relativePath: "foo/skills/kept/SKILL.md" }] }) }),
    );
    // A copy that is not folded into a plugin group keeps the uses at its own path.
    expect(own.cards.find((card) => card.key === "kept")?.uses).toBe(1);
  });

  describe("while the installed list is missing", () => {
    const rows = [pluginRow(50, "pengi", "b"), pluginRow(51, "pengi", "a")];

    it("builds the groups from the inventory with Publish off, so My skills and Home count the same skills", () => {
      const loading = buildHubScreen(input({ inventory: withRows(...rows) }));
      expect(loading.installed.error).toBe(false);
      expect(loading.installed.groups).toHaveLength(1);
      expect(loading.installed.groups[0]).toMatchObject({ name: "pengi", key: "pengi", version: "", skillCount: 2, block: "unavailable", managed: false });
      expect(loading.installed.groups[0]?.skills.map((skill) => [skill.name, skill.hasCard])).toEqual([["a", true], ["b", true]]);
      expect(loading.installed.skillTotal).toBe(2);
      expect(loading.kpis.totalSkills).toBe("5");
      const home = buildHubScreen({ ...input({ inventory: withRows(...rows) }), tab: "home" });
      expect(home.kpis.totalSkills).toBe(loading.kpis.totalSkills);
    });

    it("reports a failed read once, and still shows the groups from the inventory", () => {
      const failed = buildHubScreen(input({ inventory: withRows(...rows), installedError: true }));
      expect(failed.installed.error).toBe(true);
      expect(failed.installed.groups[0]?.block).toBe("unavailable");
      const recovered = buildHubScreen(input({ inventory: withRows(...rows), installedError: true, installedPlugins: [plugin("pengi", ["a", "b"])] }));
      expect(recovered.installed.error).toBe(false);
      expect(recovered.installed.groups[0]?.block).toBeNull();
    });
  });

  describe("a plugin name that the team also holds", () => {
    const catalogItem = { itemId: "i", teamId: "t1", teamName: "game-studio", kind: "plugin" as const, name: "pengi", description: "", version: 3, updatedBy: "ada", updatedAtMs: NOW };
    const managedRow = (id: number, skill: string) =>
      row({ inventory_id: id, name: skill, source: "third_party_plugin", root_kind: "claude_third_party", relative_path: `pengi/skills/${skill}/SKILL.md` });

    it("is managed when the team's copy has the same skills as the local plugin", () => {
      const model = buildHubScreen(
        input({
          inventory: withRows(pluginRow(60, "pengi", "a"), pluginRow(61, "pengi", "b"), managedRow(62, "a"), managedRow(63, "b")),
          hub: hub({ catalog: [catalogItem] }),
          installedPlugins: [plugin("pengi", ["a", "b"])],
        }),
      );
      expect(model.installed.groups[0]).toMatchObject({ managed: true, otherTeam: null });
      expect(model.cards.filter((card) => card.plugin === "pengi").map((card) => card.key)).toEqual(["pengi:a", "pengi:b"]);
    });

    it("is not managed when the skills differ: Publish stays, the rows are not merged, and the team is named", () => {
      const model = buildHubScreen(
        input({
          inventory: withRows(pluginRow(60, "pengi", "a"), managedRow(62, "a"), managedRow(63, "other")),
          hub: hub({ catalog: [catalogItem], managed: [{ kind: "plugin", name: "pengi", teamId: "t1", version: 3 }] }),
          installedPlugins: [plugin("pengi", ["a"])],
        }),
      );
      expect(model.installed.groups[0]).toMatchObject({ managed: false, otherTeam: "game-studio", block: null });
      // The team's copy stays its own cards and its own entry under My plugins.
      expect(model.skills.map((card) => card.key)).toEqual(expect.arrayContaining(["a", "other"]));
      expect(model.cards.find((card) => card.key === "pengi:a")?.paths).toEqual(["pengi/skills/a/SKILL.md"]);
      expect(model.plugins.map((item) => item.name)).toEqual(["pengi"]);
    });

    it("never treats a plugin with no skills as managed, and keeps the team's plugin in My plugins", () => {
      const noSkills = buildHubScreen(
        input({ hub: hub({ catalog: [catalogItem], managed: [{ kind: "plugin", name: "pengi", teamId: "t1", version: 3 }] }), installedPlugins: [plugin("pengi", [])] }),
      );
      expect(noSkills.installed.groups[0]).toMatchObject({ managed: false, block: null, otherTeam: "game-studio" });
      expect(noSkills.plugins.map((item) => item.name)).toEqual(["pengi"]);
      // The inventory fallback applies the same rule.
      const copyOnly = buildHubScreen(
        input({ inventory: withRows(managedRow(70, "a")), hub: hub({ catalog: [catalogItem] }), installedPlugins: [plugin("pengi", [])] }),
      );
      expect(copyOnly.installed.groups[0]?.managed).toBe(false);
    });

    it("names the team by id when its name is unknown, and is not managed with no copy here to compare", () => {
      const noName = { ...catalogItem, teamName: undefined };
      delete (noName as { teamName?: string }).teamName;
      const model = buildHubScreen(input({ hub: hub({ catalog: [noName] }), installedPlugins: [plugin("pengi", ["a"])] }));
      expect(model.installed.groups[0]).toMatchObject({ managed: false, otherTeam: "t1" });
    });

    it("does not fall back to stale inventory when a pulled managed plugin has zero skills", () => {
      const model = buildHubScreen(
        input({
          inventory: withRows(pluginRow(60, "pengi", "a"), managedRow(62, "a")),
          hub: hub({
            catalog: [catalogItem],
            managed: [{ kind: "plugin", name: "pengi", teamId: "t1", version: 4, skills: [] }],
          }),
          installedPlugins: [plugin("pengi", ["a"])],
        }),
      );
      expect(model.installed.groups[0]).toMatchObject({ managed: false, otherTeam: "game-studio" });
    });
  });

  it("reports how many skills were left out of the report", () => {
    expect(buildHubScreen(input({ inventory: { ...inventory, omitted: 7 } })).omittedSkills).toBe(7);
    expect(buildHubScreen(input()).omittedSkills).toBe(0);
  });
});


describe("team update notice, review base and history rows", () => {
  const card = { updatedFrom: 1, localVersion: 2, version: 2, updatedBy: "usr-3", updatedAtMs: 5, note: "why" };

  it("shows the notice only for an updated copy that is at the catalog version", () => {
    expect(updateNotice(card)).toEqual({ version: 2, by: "usr-3", atMs: 5, note: "why" });
    expect(updateNotice({ ...card, updatedFrom: null })).toBeNull();
    expect(updateNotice({ ...card, localVersion: 1 })).toBeNull();
    expect(updateNotice({ ...card, localVersion: null })).toBeNull();
  });

  it("marks the base current only when it equals the catalog version, and counts the next version from the catalog", () => {
    expect(reviewBase({ baseVersion: 2 }, 2)).toEqual({ baseVersion: 2, current: true, nextVersion: 3 });
    expect(reviewBase({ baseVersion: 1 }, 2)).toEqual({ baseVersion: 1, current: false, nextVersion: 3 });
    expect(reviewBase({}, null)).toEqual({ baseVersion: null, current: false, nextVersion: 1 });
    expect(reviewBase({ baseVersion: 4 }, null)).toEqual({ baseVersion: 4, current: false, nextVersion: 5 });
  });

  const row = (version: number, skills: string[], extra = {}) => ({
    version, updatedBy: "u", approvedBy: "", atMs: 0, note: "", fileCount: 1, skills, baseline: false, first: false, ...extra,
  });
  const versions = [row(3, ["b"]), row(2, [], { baseline: true }), row(1, ["a", "b"], { first: true })];

  it("lists every skill once, filters versions by skill, and tells the kind of each row", () => {
    expect(historySkills(versions)).toEqual(["a", "b"]);
    expect(historyRows(versions, null).map((item) => item.version)).toEqual([3, 2, 1]);
    expect(historyRows(versions, "a").map((item) => item.version)).toEqual([1]);
    expect(historyRows(versions, "b").map((item) => item.version)).toEqual([3, 1]);
    expect(versions.map(historyKind)).toEqual(["files", "baseline", "first"]);
  });
});

describe("the rows of the synced skills", () => {
  const folder = (over: Partial<SyncedFolder> = {}): SyncedFolder => ({
    machine_id: "aaaaaa-1111",
    harness: "claude",
    root_kind: "claude_user",
    relative_path: "deploy-notes/SKILL.md",
    folder_hashes: ["h1"],
    synced_version: 2,
    present: true,
    reason: null,
    ...over,
  });
  const item = (over: Partial<SyncedItem> = {}): SyncedItem => ({ skill_id: "skl-1", name: "deploy-notes", version: 2, stopped: null, folders: [folder()], ...over });
  const stopped = { by: "u-admin", at_ms: 1 };
  const rowsOf = (items: SyncedItem[], over: Partial<Parameters<typeof syncedRows>[1]> = {}) => syncedRows(items, {
      machineId: "this-install",
      isAdmin: false,
      toSync: [],
      label: (machine) => (machine.own ? "Máy này" : (machine.name ?? `Máy ${machine.id.slice(0, 6)}`)),
      ...over,
    });
  const states = (items: SyncedItem[], over?: Partial<Parameters<typeof syncedRows>[1]>) => rowsOf(items, over).map((row) => row.state);

  it("is stopped for every row of a copy that an admin removed, also with a reason", () => {
    const rows = rowsOf([item({ name: null, version: null, stopped, folders: [folder({ reason: { code: "too_large", path: null }, present: false })] })]);
    expect(rows.map((row) => [row.state, row.server])).toEqual([[{ kind: "stopped" }, { kind: "removed" }]]);
  });

  it("is gone for a folder that is not on the machine, also with a reason, and for a copy with no folder", () => {
    expect(states([item({ folders: [folder({ present: false, reason: { code: "too_large", path: null } })] })])).toEqual([{ kind: "gone" }]);
    const [row] = rowsOf([item({ folders: [] })]);
    expect(row).toMatchObject({ name: "deploy-notes", machine: null, harness: null, state: { kind: "gone" }, server: { kind: "version", n: 2, at: null } });
  });

  it.each([
    ["secret_found", "examples/run.sh"],
    ["too_large", null],
    ["too_many_files", null],
    ["secret_found", null],
    ["unreadable", null],
    ["not_found", null],
    ["not_a_skill", null],
    ["case_collision", null],
  ] as const)("shows the reason %s", (code, path) => {
    expect(states([item({ folders: [folder({ reason: { code, path } })] })])).toEqual([{ kind: "reason", code, path }]);
  });

  it("waits when there is no copy, and no version is on the server", () => {
    const [row] = rowsOf([item({ skill_id: null, name: null, version: null, folders: [folder({ synced_version: null, folder_hashes: [] })] })]);
    expect(row).toMatchObject({ name: "deploy-notes", state: { kind: "waiting" }, server: { kind: "none" } });
  });

  it("waits, and does not claim a match, for a folder of a copy with no synced version", () => {
    expect(states([item({ folders: [folder({ synced_version: null })] })])).toEqual([{ kind: "waiting" }]);
  });

  it("matches the folder when its synced version is the newest one", () => {
    const [row] = rowsOf([item()]);
    expect(row).toMatchObject({ state: { kind: "same" }, server: { kind: "version", n: 2 }, machine: { id: "aaaaaa-1111", name: null, own: false } });
  });

  it("waits instead of matching for a folder of this machine that still has to be sent", () => {
    const mine = item({ folders: [folder({ machine_id: "this-install" })] });
    const marks = [{ teamId: "T1", harness: "claude", rootKind: "claude_user", relativePath: "deploy-notes/SKILL.md" }];
    expect(states([mine], { toSync: marks })).toEqual([{ kind: "waiting" }]);
    expect(states([item()], { toSync: marks })).toEqual([{ kind: "same" }]);
  });

  it("says that a machine uses an old version when its content is an earlier one of another folder", () => {
    const old = folder({ machine_id: "old-machine", folder_hashes: ["h1"], synced_version: 1 });
    const fresh = folder({ machine_id: "new-machine", folder_hashes: ["h1", "h2"], synced_version: 2 });
    const rows = rowsOf([item({ folders: [old, fresh] })]);
    expect(Object.fromEntries(rows.map((row) => [row.machine!.id, row.state]))).toEqual({
      "old-machine": { kind: "old", n: 1 },
      "new-machine": { kind: "same" },
    });
  });

  it("says that the skill changed differently when two folders went on from one version", () => {
    const left = folder({ machine_id: "left", folder_hashes: ["h0", "h1"], synced_version: 2 });
    const right = folder({ machine_id: "right", folder_hashes: ["h0", "h2"], synced_version: 3 });
    expect(states([item({ version: 3, folders: [left, right] })])).toEqual([{ kind: "diverged" }, { kind: "diverged" }]);
  });

  const nameTest = (other: Partial<SyncedItem>, mine: string[] = ["a1"]) =>
    rowsOf([
      item({ folders: [folder({ machine_id: "left", machine_name: "MBP-02", folder_hashes: mine })] }),
      item({ skill_id: "skl-2", folders: [folder({ machine_id: "right", machine_name: "WIN-07", folder_hashes: ["b1"] })], ...other }),
    ]).map((row) => row.state);

  it("marks both rows of two copies of one name that share no content, each with the machine of the other", () => {
    expect(nameTest({})).toEqual([
      { kind: "sameName", name: "deploy-notes", machine: { id: "right", name: "WIN-07", own: false } },
      { kind: "sameName", name: "deploy-notes", machine: { id: "left", name: "MBP-02", own: false } },
    ]);
  });

  it("does not mark two copies of one name that share an earlier content", () => {
    expect(nameTest({ folders: [folder({ machine_id: "right", folder_hashes: ["h0", "h2"] })] }, ["h0", "h1"])).toEqual([{ kind: "same" }, { kind: "same" }]);
  });

  it("does not mark copies of different names, a waiting folder, or a copy whose other has no folder to name", () => {
    expect(nameTest({ name: "other-notes" })).toEqual([{ kind: "same" }, { kind: "same" }]);
    expect(nameTest({ skill_id: null, name: null, version: null })).toEqual([{ kind: "same" }, { kind: "waiting" }]);
    expect(nameTest({ folders: [] }).filter((state) => state.kind === "sameName")).toEqual([]);
  });

  it("puts a reason before the name mark", () => {
    const states = nameTest({ folders: [folder({ machine_id: "right", folder_hashes: ["b1"], reason: { code: "too_large", path: null } })] });
    expect(states.map((state) => state.kind).sort()).toEqual(["reason", "sameName"]);
  });

  it("takes the name from the folder, also for a plugin layout, and has no name without a folder", () => {
    const named = (relative_path: string) => rowsOf([item({ name: null, folders: [folder({ relative_path })] })])[0]!.name;
    expect(named("old-notes/SKILL.md")).toBe("old-notes");
    expect(named("ws-0123/.claude/old-notes/SKILL.md")).toBe("old-notes");
    expect(rowsOf([item({ skill_id: "skl-9", name: null, version: null, stopped, folders: [] })])[0]).toMatchObject({ name: null, machine: null, state: { kind: "stopped" } });
  });

  it("has no delete button on a copy that a marketplace plugin folder feeds, because the server keeps it", () => {
    const plugin = (root_kind: string) => folder({ root_kind, relative_path: "p/skills/pdf/SKILL.md" });
    expect(rowsOf([item({ folders: [plugin("claude_plugin"), folder()] })], { isAdmin: true }).map((row) => row.action)).toEqual([null, null]);
    expect(rowsOf([item({ folders: [plugin("codex_third_party"), folder()] })], { isAdmin: true }).map((row) => row.action)).toEqual(["stop", "stop"]);
  });

  it("orders the other machines by the label that is shown, also for a machine with no name", () => {
    const at = (machine_id: string, name: string, machine_name?: string) => item({ skill_id: name, name, folders: [folder({ machine_id, ...(machine_name ? { machine_name } : {}) })] });
    const rows = rowsOf([at("a2", "third", "WIN-07"), at("z9zzzz", "second"), at("a1", "first", "LAB-01")]);
    expect(rows.map((row) => row.name)).toEqual(["first", "second", "third"]);
  });

  it("keeps the rows of two machines with one name apart", () => {
    const at = (machine_id: string, name: string) => item({ skill_id: `${machine_id}-${name}`, name, folders: [folder({ machine_id, machine_name: "MBP-02" })] });
    expect(rowsOf([at("m2", "alpha"), at("m1", "beta"), at("m2", "gamma"), at("m1", "delta")]).map((row) => row.name)).toEqual(["beta", "delta", "alpha", "gamma"]);
  });

  it("orders by machine, this one first, then by skill name, with rows of no machine last", () => {
    const at = (machine_id: string, name: string, machine_name?: string) => item({ skill_id: `${machine_id}-${name}`, name, folders: [folder({ machine_id, ...(machine_name ? { machine_name } : {}) })] });
    const rows = rowsOf([item({ name: "a-gone", skill_id: "x", folders: [] }), at("m2", "zeta", "WIN-07"), at("m1", "beta", "MBP-02"), at("m1", "alpha", "MBP-02"), at("this-install", "omega")]);
    expect(rows.map((row) => row.name)).toEqual(["omega", "alpha", "beta", "zeta", "a-gone"]);
  });

  it("gives the admin one button for each state of the copy, and a member none", () => {
    const items = [
      item({ skill_id: "live" }),
      item({ skill_id: "off", name: null, version: null, stopped }),
      item({ skill_id: null, name: null, version: null }),
    ];
    expect(rowsOf(items, { isAdmin: true }).map((row) => row.action).sort()).toEqual(["allow", "stop", null].sort());
    expect(rowsOf(items).map((row) => row.action)).toEqual([null, null, null]);
  });

  it("carries the version time and writes it as day and month", () => {
    const [row] = rowsOf([item({ folders: [folder({ synced_at_ms: 5 })] })]);
    expect(row!.server).toEqual({ kind: "version", n: 2, at: 5 });
    expect(shortDate(new Date(2026, 11, 12, 10).getTime())).toBe("12/12");
    expect(shortDate(new Date(2026, 2, 5, 10).getTime())).toBe("05/03");
  });
});

describe("the people of the person select", () => {
  const people = {
    state: "connected" as const,
    self: { userId: "u-an", username: "An" },
    teams: [
      { teamId: "T1", name: "Một", isAdmin: true, members: [{ userId: "u-an", username: "An" }, { userId: "u-binh", username: "Bình" }] },
      { teamId: "T2", name: "Hai", isAdmin: true, members: [{ userId: "u-binh", username: "Bình" }, { userId: "u-chi", username: "Chi" }] },
      { teamId: "T3", name: "Ba", isAdmin: false, members: [] },
    ],
  };

  it("puts the person first, then each member of the admin teams once", () => {
    expect(personOptions(people)).toEqual({
      isAdmin: true,
      options: [{ value: "u-an", label: "An" }, { value: "u-binh", label: "Bình" }, { value: "u-chi", label: "Chi" }],
    });
  });

  it("holds only the person when the person is admin of no team", () => {
    expect(personOptions({ ...people, teams: [people.teams[2]!] })).toEqual({ isAdmin: false, options: [{ value: "u-an", label: "An" }] });
  });
});

describe("the inbox cards of removed copies", () => {
  const here = (teamId: string, relativePath: string) => ({ teamId, harness: "claude", rootKind: "claude_user", relativePath });
  const folder = (relative_path: string, machine_id = "this-install"): SyncedFolder => ({
    machine_id, harness: "claude", root_kind: "claude_user", relative_path, folder_hashes: ["h1"], synced_version: 1, present: true, reason: null,
  });
  const removed = (skill_id: string, folders: SyncedFolder[]): SyncedItem => ({ skill_id, name: null, version: null, stopped: { by: "u-admin", at_ms: 1 }, folders });
  const list = (over: Partial<Extract<SyncedList, { state: "connected" }>> = {}): SyncedList => ({
    state: "connected", machineId: "this-install", teams: [], toSync: [], stopped: [], ...over,
  });
  const team = (teamId: string, items: SyncedItem[]) => ({ teamId, name: teamId, isAdmin: false, items });
  const names = (value: SyncedList) => syncedInboxCards(value).map((card) => card.name);

  it("gives one card for one removed copy, also with several folders and a local mark", () => {
    const value = list({
      teams: [team("T1", [removed("skl-1", [folder("old-notes/SKILL.md"), folder("old-notes/SKILL.md", "other")])])],
      stopped: [here("T1", "old-notes/SKILL.md")],
    });
    expect(names(value)).toEqual(["old-notes"]);
  });

  it("gives one card for each team of a removed copy", () => {
    const value = list({ teams: [team("T1", [removed("a", [folder("old-notes/SKILL.md")])]), team("T2", [removed("b", [folder("old-notes/SKILL.md")])])] });
    expect(names(value)).toEqual(["old-notes", "old-notes"]);
    expect(new Set(syncedInboxCards(value).map((card) => card.key)).size).toBe(2);
  });

  it("gives a card for a local mark with no copy on the server, one for each folder name", () => {
    const value = list({ stopped: [here("T1", "old-notes/SKILL.md"), { ...here("T1", "old-notes/SKILL.md"), harness: "codex" }, here("T1", "other/SKILL.md")] });
    expect(names(value)).toEqual(["old-notes", "other"]);
  });

  it("gives no card for a copy that is not removed, also when a local mark is left", () => {
    const live: SyncedItem = { skill_id: "skl-1", name: "old-notes", version: 1, stopped: null, folders: [folder("old-notes/SKILL.md")] };
    const waiting: SyncedItem = { skill_id: null, name: null, version: null, stopped: null, folders: [folder("again/SKILL.md")] };
    expect(names(list({ teams: [team("T1", [live, waiting])], stopped: [here("T1", "old-notes/SKILL.md"), here("T1", "again/SKILL.md")] }))).toEqual([]);
  });

  it("keeps a removed copy with no name and no folder, and gives nothing when there is no list", () => {
    expect(names(list({ teams: [team("T1", [removed("skl-1", [])])] }))).toEqual([null]);
    expect(syncedInboxCards(undefined)).toEqual([]);
    expect(syncedInboxCards({ state: "signed_out" })).toEqual([]);
  });

  it("shows the cards in both filters, also before the copy state is read", () => {
    const cards = syncedInboxCards(list({ stopped: [here("T1", "old-notes/SKILL.md")] }));
    for (const filter of ["action", "all"] as const) {
      expect(inboxMessages(filter, undefined, undefined, cards).map((entry) => entry.kind)).toEqual(["sync_stopped"]);
      expect(inboxMessages(filter, { copies: [], given: [] } as unknown as Parameters<typeof inboxMessages>[1], undefined, cards)).toHaveLength(1);
    }
  });
});

describe("two different skills of one name, and the pair that a compare shows", () => {
  const folder = (over: Partial<SyncedFolder> = {}): SyncedFolder => ({
    machine_id: "mbp", machine_name: "MBP-02", harness: "claude", root_kind: "claude_user", relative_path: "deploy-notes/SKILL.md",
    folder_hashes: ["a1"], synced_version: 2, present: true, reason: null, synced_at_ms: 20,
    skill_dir: "~/.claude/skills/deploy-notes", ...over,
  });
  const win = (over: Partial<SyncedFolder> = {}) =>
    folder({
      machine_id: "this-install", machine_name: "WIN-07", harness: "codex", root_kind: "codex_user",
      folder_hashes: ["b1"], synced_version: 1, synced_at_ms: 90, skill_dir: "~/.codex/skills/deploy-notes", ...over,
    });
  const mbp: SyncedItem = { skill_id: "skl-a", name: "deploy-notes", version: 2, stopped: null, first_at_ms: 100, folders: [folder()] };
  const other: SyncedItem = { skill_id: "skl-b", name: "deploy-notes", version: 1, stopped: null, first_at_ms: 900, folders: [win()] };
  const listOf = (items: SyncedItem[]): SyncedList => ({
    state: "connected", machineId: "this-install", toSync: [], stopped: [], teams: [{ teamId: "T1", name: "Một", isAdmin: false, items }],
  });
  const cards = (items: SyncedItem[]) => syncedInboxCards(listOf(items)).flatMap((card) => ("pair" in card ? [card] : []));
  const rows = (items: SyncedItem[]) => syncedRows(items, { machineId: "this-install", isAdmin: false, toSync: [], label: (machine) => machine.name ?? machine.id });

  it("gives one card for the pair, with the copy that was sent first on the left and the later one to rename", () => {
    // The order of the server list does not decide which copy is the later one.
    for (const items of [[mbp, other], [other, mbp]]) {
      const [card, ...rest] = cards(items);
      expect(rest).toEqual([]);
      expect(card).toMatchObject({
        teamId: "T1",
        pair: {
          kind: "names",
          name: "deploy-notes",
          laterKnown: true,
          left: { skillId: "skl-a", version: 2, at: 20, firstAt: 100, harness: "claude", machine: { name: "MBP-02", own: false } },
          right: { skillId: "skl-b", version: 1, at: 90, firstAt: 900, harness: "codex", machine: { name: "WIN-07", own: true } },
          suggested: "deploy-notes-win07",
          rename: {
            harness: "codex", name: "deploy-notes", newName: "deploy-notes-win07",
            from: "~/.codex/skills/deploy-notes", to: "~/.codex/skills/deploy-notes-win07", place: "this",
          },
        },
      });
    }
  });

  it.each([
    // A skill name holds only a to z, digits and hyphens, so an accent is dropped and not the letter.
    ["MBP 02 (của An)", "deploy-notes-mbp02cuaan"],
    ["Đức-PC", "deploy-notes-ducpc"],
    ["机器", "deploy-notes-2"],
    [null, "deploy-notes-2"],
    ["—", "deploy-notes-2"],
  ])("suggests a name from the machine %s", (machine_name, suggested) => {
    const [card] = cards([mbp, { ...other, folders: [win({ machine_name })] }]);
    expect(card!.pair).toMatchObject({ suggested, rename: { newName: suggested } });
  });

  it.each([
    ["one time is missing", { first_at_ms: undefined }],
    ["both times are the same", { first_at_ms: 100 }],
  ])("marks no later copy when %s", (_name, over) => {
    const [card] = cards([mbp, { ...other, ...over }]);
    expect(card!.pair).toMatchObject({ laterKnown: false, suggested: null, rename: null });
  });

  it.each([
    ["another machine", { machine_id: "win" }, { place: "default", from: "~/.codex/skills/deploy-notes", to: "~/.codex/skills/deploy-notes-win07" }],
    ["a Windows folder of this machine", { skill_dir: "~\\.codex\\skills\\deploy-notes" }, { place: "this", to: "~\\.codex\\skills\\deploy-notes-win07" }],
    ["a Claude project", { harness: "claude", root_kind: "claude_project", relative_path: "ws-1/deploy-notes/SKILL.md", skill_dir: undefined }, { place: "project", from: ".claude/skills/deploy-notes", to: ".claude/skills/deploy-notes-win07" }],
    ["a Codex project", { root_kind: "codex_project", relative_path: "ws-1/deploy-notes/SKILL.md", skill_dir: undefined }, { place: "project", from: ".agents/skills/deploy-notes" }],
    ["a Cursor project", { harness: "cursor", root_kind: "cursor_project", relative_path: "ws-1/deploy-notes/SKILL.md", skill_dir: undefined }, { place: "project", from: ".cursor/skills/deploy-notes" }],
  ])("gives the rename folder of %s", (_name, over, rename) => {
    const [card] = cards([mbp, { ...other, folders: [win(over)] }]);
    expect(card!.pair).toMatchObject({ rename });
  });

  it("has no rename steps for a folder that a plugin owns", () => {
    const [card] = cards([mbp, { ...other, folders: [win({ root_kind: "codex_third_party", skill_dir: undefined })] }]);
    expect(card!.pair).toMatchObject({ suggested: "deploy-notes-win07", rename: null });
  });

  it("gives one card for each pair of three copies, and none for copies that share a content", () => {
    const third: SyncedItem = { ...mbp, skill_id: "skl-c", first_at_ms: 500, folders: [folder({ machine_id: "lab", machine_name: "LAB-01", folder_hashes: ["c1"] })] };
    expect(cards([mbp, other, third]).map((card) => card.key).sort()).toEqual([
      "same_name:T1:skl-a:skl-b",
      "same_name:T1:skl-a:skl-c",
      "same_name:T1:skl-b:skl-c",
    ]);
    expect(cards([mbp, { ...other, folders: [win({ folder_hashes: ["a1", "b1"] })] }])).toEqual([]);
  });

  it("takes the card away, and shows the remaining row as matching, when the other copy is on no machine", () => {
    const gone = { ...other, folders: [win({ present: false })] };
    const renamed: SyncedItem = { ...other, skill_id: "skl-new", name: "deploy-notes-win07", folders: [win({ folder_hashes: ["c1"], relative_path: "deploy-notes-win07/SKILL.md" })] };
    expect(cards([mbp, gone, renamed])).toEqual([]);
    expect(rows([mbp, gone, renamed]).map((row) => [row.name, row.state.kind])).toEqual([
      ["deploy-notes", "gone"],
      ["deploy-notes-win07", "same"],
      ["deploy-notes", "same"],
    ]);
    // A copy with one folder that is still there is a namesake.
    expect(cards([mbp, { ...other, folders: [win({ present: false }), win({ machine_id: "win" })] }])).toHaveLength(1);
  });

  it("does not take a copy that an admin removed as a skill of the same name, also with its folder still there", () => {
    const removed: SyncedItem = { ...other, stopped: { by: "u-admin", at_ms: 1 } };
    for (const items of [[mbp, removed], [removed, mbp]]) {
      expect(cards(items)).toEqual([]);
      expect(rows(items).map((row) => [row.state.kind, row.pair])).toEqual([["stopped", null], ["same", null]]);
    }
  });

  it("gives each row of the pair the same compare, and no compare to a row of another state", () => {
    const marked = rows([mbp, other, { ...mbp, skill_id: "skl-x", name: "release-notes", folders: [folder({ folder_hashes: ["x1"] })] }]);
    expect(marked.map((row) => [row.name, row.pair?.left.skillId, row.pair?.right.skillId])).toEqual([
      ["deploy-notes", "skl-a", "skl-b"],
      ["deploy-notes", "skl-a", "skl-b"],
      ["release-notes", undefined, undefined],
    ]);
  });

  it("compares the two versions of one copy that two machines changed, the lower version on the left", () => {
    const item: SyncedItem = {
      skill_id: "skl-r", name: "release-notes", version: 4, stopped: null,
      folders: [win({ folder_hashes: ["h0", "h2"], synced_version: 4 }), folder({ folder_hashes: ["h0", "h1"], synced_version: 3 })],
    };
    const marked = rows([item]);
    expect(marked.map((row) => row.state.kind)).toEqual(["diverged", "diverged"]);
    for (const row of marked) {
      expect(row.pair).toMatchObject({
        kind: "diverged",
        name: "release-notes",
        left: { skillId: "skl-r", version: 3, at: 20, machine: { name: "MBP-02" } },
        right: { skillId: "skl-r", version: 4, at: 90, machine: { name: "WIN-07", own: true } },
      });
    }
  });
});
