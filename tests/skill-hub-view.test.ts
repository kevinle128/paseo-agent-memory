import { describe, expect, it } from "vitest";
import type { LocalInventoryRow } from "../shared/inventory";
import type { HubUsageEvent, SkillHubSnapshot } from "../shared/skill-hub";
import en from "../client/locales/en.json";
import {
  HUB_TABS,
  buildHubScreen,
  buildSkillCards,
  explanationFor,
  filterSkillCards,
  hubTab,
  inboxMessages,
  scoreFormula,
  scoreFromCounts,
  skillHubLocation,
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
  it("keeps the five tabs and opens the hub on Dashboard", () => {
    expect(HUB_TABS).toEqual(["home", "skills", "team", "review", "health"]);
    expect(hubTab(undefined)).toBe("home");
    expect(hubTab("nope")).toBe("home");
    expect(hubTab("review")).toBe("review");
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

  it("builds every tab from real rows and leaves team health and approvals empty", () => {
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
      expect.objectContaining({ name: "alpha-plugin", version: 4, updatedBy: "ada", synced: true }),
    ]);
    expect(buildHubScreen({ ...homeInput(connected), tab: "team", teamQuery: "missing" }).team).toEqual([]);

    const review = buildHubScreen({ ...homeInput(connected), tab: "review" });
    expect(review.reviewPending).toBe(0);
    const health = buildHubScreen({ ...homeInput(connected), tab: "health" });
    expect(health.healthEmpty).toBe(true);

    const teamScope = buildHubScreen({ ...homeInput(connected), scope: "team" });
    expect(teamScope.kpis.teamNote).toBe(true);
    expect(teamScope.kpis.averageScore).toBe("—");
    expect(teamScope.kpis.sessions).toBe("—");
    expect(teamScope.kpis.totalSkills).toBe("0");
    expect(teamScope.top).toEqual([]);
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

  it("keeps the inbox empty for both filters", () => {
    expect(inboxMessages("action")).toEqual([]);
    expect(inboxMessages("all")).toEqual([]);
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
