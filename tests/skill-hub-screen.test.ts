import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { scoreFromCounts } from "../client/skill-hub-view";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import type { SkillHubSnapshot } from "../shared/skill-hub";
import { renderSurface } from "./render-surface";

vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator",
  Pressable: "Pressable",
  StyleSheet: { create: (styles: unknown) => styles },
  Text: "Text",
  View: "View",
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon",
  Modal: Object.assign(function Modal(props: { children?: unknown; open?: boolean }) {
    return props.open ? props.children ?? null : null;
  }, {
    Content: function Content(props: { children?: unknown }) {
      return props.children ?? null;
    },
  }),
  ScrollView: "ScrollView",
  SettingsSelect: "SettingsSelect",
  SettingsSwitch: "SettingsSwitch",
  TextInput: "TextInput",
}));

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: () => ({ message: (key: string) => key, resources: { en: {} } }),
  useTranslation: () => ({
    locale: "en",
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key} ${JSON.stringify(vars)}` : key),
  }),
  useRpc: () => async (input?: unknown) => rescanHandler(input),
  useSettings: () => ({
    status: "ready",
    values: { enabled: true },
    revision: 1,
    saving: false,
    saveError: null,
    save: async () => true,
  }),
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: ({ queryKey, enabled }: { queryKey: readonly unknown[]; enabled?: boolean }) => {
    seenQueryKeys.push({ queryKey, enabled });
    const root = queryKey[0];
    if (root === "account-status") {
      return {
        data: statusData,
        isError: false,
        isFetching: false,
      };
    }
    if (enabled === false) {
      return { data: undefined, isError: false, isFetching: false };
    }
    if (root === "skill-hub") {
      if (hub.state !== "connected") return { data: hub, isError: false, isFetching: false };
      const usage = hubPhase === "fresh"
        ? [...hub.usage, { skillName: "alpha-skill", harness: "claude" as const, usedAtMs: openedAt + 120_000, outcome: "completed" as const }]
        : hub.usage;
      return { data: { ...hub, usage }, isError: false, isFetching: false };
    }
    return { data: inventoryData, isError: false, isFetching: false };
  },
  useQueryClient: () => ({
    cancelQueries: async () => undefined,
    getQueryData(key: readonly unknown[]) {
      return key[0] === "account-status" ? statusData : undefined;
    },
    setQueryData(key: readonly unknown[], value: unknown) {
      setQueryDataCalls.push({ key, value });
    },
    invalidateQueries: async () => {
      invalidateCalls.push(true);
      hubPhase = "fresh";
    },
  }),
}));

import { ScoreCopy, SkillHubScreen } from "../client/skill-hub-screen";

const seenQueryKeys: Array<{ queryKey: readonly unknown[]; enabled?: boolean }> = [];
const setQueryDataCalls: Array<{ key: readonly unknown[]; value: unknown }> = [];
const invalidateCalls: boolean[] = [];
let rescanHandler: (input?: unknown) => Promise<unknown> = async () => ({ state: "signed_out" });
const connectedStatus = {
  state: "connected" as const,
  origin: "https://panel.example",
  account: { username: "ada", email: "ada@example.com" },
  teams: [],
  deviceName: "laptop",
  expiresAt: "2026-12-01T00:00:00.000Z",
  renewDue: false,
};
let statusData:
  | typeof connectedStatus
  | { state: "signed_out"; origin: string }
  | { state: "waiting_browser"; origin: string; verificationUri: string; expiresAt: string }
  | undefined = connectedStatus;
let hubPhase: "mount" | "fresh" = "mount";
let openedAt = Date.now();
const NOW = Date.now();
const HASH = "c".repeat(64);

const inventory = {
  state: "connected" as const,
  scanning: false,
  syncedAt: new Date(NOW).toISOString(),
  items: [
    {
      inventory_id: 1,
      machine_id: "machine-1",
      harness: "claude" as const,
      source: "user" as const,
      name: "alpha-skill",
      root_kind: "claude_user",
      relative_path: "alpha-skill/SKILL.md",
      content_hash: HASH,
      reported_at_ms: NOW,
      present: 1,
    },
    {
      inventory_id: 2,
      machine_id: "machine-1",
      harness: "codex" as const,
      source: "third_party_plugin" as const,
      name: "gamma-skill",
      root_kind: "codex_plugin",
      relative_path: "plugins/gamma-skill/SKILL.md",
      content_hash: HASH,
      reported_at_ms: NOW,
      present: 1,
    },
    {
      inventory_id: 3,
      machine_id: "machine-1",
      harness: "claude" as const,
      source: "user" as const,
      name: "hidden-skill",
      root_kind: "claude_user",
      relative_path: "/Users/secret/hidden-skill/SKILL.md",
      content_hash: HASH,
      reported_at_ms: NOW,
      present: 1,
    },
  ],
};
let inventoryData: typeof inventory | { state: "connected"; scanning: false; items: []; error: "bad_response" } = inventory;

const hub: SkillHubSnapshot = {
  state: "connected",
  username: "ada",
  email: "ada@example.com",
  teams: [],
  mcpEnabled: true,
  harnesses: ["claude", "codex", "agy", "cursor", "omp"],
  catalog: [
    {
      itemId: "item-1",
      teamId: "team-1",
      kind: "plugin",
      name: "alpha-plugin",
      description: "alpha plugin text",
      version: 2,
      updatedBy: "ada",
      updatedAtMs: NOW,
    },
  ],
  usage: [
    ...Array.from({ length: 8 }, () => ({
      skillName: "alpha-skill",
      harness: "claude" as const,
      usedAtMs: NOW - 1000,
      outcome: "completed" as const,
    })),
    { skillName: "alpha-skill", harness: "claude" as const, usedAtMs: NOW - 1000, outcome: "abandoned" as const },
    { skillName: "alpha-skill", harness: "claude" as const, usedAtMs: NOW - 1000, outcome: "abandoned" as const },
  ],
  managed: [{ kind: "plugin", name: "alpha-plugin", teamId: "team-1", version: 2 }],
};

const theme = { colors: new Proxy({}, { get: () => "#111" }) };
const screenProps = {
  theme,
  host: { id: "host", label: "Host" },
  layout: { compact: false, platform: "web" as const },
  params: { tab: "home" },
  openScreen: vi.fn(),
  openSettings: vi.fn(),
};

function textsFor(tab: string): string[] {
  return renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab } } as unknown as PluginScreenProps)).texts;
}

describe("SkillHubScreen", () => {
  it("shows the score formula from completed uses", () => {
    const rendered = renderSurface(createElement(ScoreCopy, { score: scoreFromCounts(10, 8) }));
    expect(rendered.texts.join("\n")).toContain("hub.scoreBody");
    expect(rendered.texts.join("\n")).toContain("hub.scoreCalc");
    expect(rendered.texts.join("\n")).toContain('"score":"80.0"');
  });

  it("renders all five tabs from inventory and catalog, and hides unsafe paths", () => {
    const home = textsFor("home").join("\n");
    expect(home).toContain("hub.nav.home");
    expect(home).toContain("hub.nav.skills");
    expect(home).toContain("hub.nav.team");
    expect(home).toContain("hub.nav.review");
    expect(home).toContain("hub.nav.health");
    expect(home).toContain("hub.kpiScore");
    expect(home).toContain("hub.whatIsScore");
    expect(home).toContain("hub.connTitle");
    expect(home).toContain("80.0");
    expect(home).toContain("alpha-skill");
    expect(home).not.toContain("/Users/secret");
    expect(home).not.toContain("hidden-skill");

    const skills = textsFor("skills").join("\n");
    expect(skills).toContain("hub.myLead");
    expect(skills).toContain("hub.filterMine");
    expect(skills).toContain("hub.filterExternal");
    expect(skills).toContain("alpha-skill");
    expect(skills).toContain("gamma-skill");
    expect(skills).toContain("hub.pluginsTitle");
    expect(skills).toContain("alpha-plugin");
    expect(skills).not.toContain("hidden-skill");

    const team = textsFor("team").join("\n");
    expect(team).toContain("hub.teamLead");
    expect(team).toContain("alpha-plugin");
    expect(team).toContain("hub.version");

    const review = textsFor("review").join("\n");
    expect(review).toContain("hub.reviewLead");
    expect(review).toContain("hub.reviewEmpty");

    const health = textsFor("health").join("\n");
    expect(health).toContain("hub.healthTitle");
    expect(health).toContain("hub.helping");
    expect(health).toContain("hub.look");
    expect(health).toContain("hub.contributors");
    expect(health).toContain("hub.healthEmpty");
  });

  it("draws My skills a page at a time and shows more on request", () => {
    const saved = inventoryData;
    inventoryData = {
      ...inventory,
      items: Array.from({ length: 100 }, (_, i) => ({
        inventory_id: i + 1,
        machine_id: "machine-1",
        harness: "claude" as const,
        source: "user" as const,
        name: `bulk-${String(i).padStart(3, "0")}`,
        root_kind: "claude_user",
        relative_path: `bulk-${String(i).padStart(3, "0")}/SKILL.md`,
        content_hash: HASH,
        reported_at_ms: NOW,
        present: 1,
      })),
    };
    try {
      const rendered = renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "skills" } } as unknown as PluginScreenProps));
      const names = () => [...new Set(rendered.texts.filter((text) => /^bulk-\d{3}$/.test(text)))];
      expect(names()).toHaveLength(60);
      rendered.press.find((item) => item.testID === "hub-skills-more")?.onPress?.();
      rendered.rerender();
      expect(names()).toHaveLength(100);
    } finally {
      inventoryData = saved;
    }
  });

  it("opens the upload dialog from the Team's plugin tab and from a skill", async () => {
    const preview = vi.fn(async () => ({ state: "error", code: "not_found" }));
    rescanHandler = preview;
    try {
      const team = renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "team" } } as unknown as PluginScreenProps));
      expect(team.texts.join("\n")).not.toContain("publish.lead");
      team.press.find((item) => item.testID === "hub-upload")?.onPress?.();
      team.rerender();
      expect(team.texts.join("\n")).toContain("publish.lead");
      expect(team.texts.join("\n")).toContain("publish.kindLabel");

      const home = renderSurface(createElement(SkillHubScreen, screenProps as unknown as PluginScreenProps));
      home.press.find((item) => item.label === "alpha-skill")?.onPress?.();
      home.rerender();
      home.press.find((item) => item.testID === "hub-publish-skill")?.onPress?.();
      home.rerender();
      expect(preview).toHaveBeenCalledWith({ kind: "skill", source: { skillName: "alpha-skill" } });
      expect(home.texts.join("\n")).toContain("publish.fromSkill");
      // The detail dialog closes when the upload dialog opens.
      expect(home.texts.join("\n")).not.toContain("hub.detailUsage");
      await new Promise((resolve) => setTimeout(resolve, 0));
      home.rerender();
      expect(home.texts).toContain("publishErrors.not_found");
    } finally {
      rescanHandler = async () => ({ state: "signed_out" });
    }
  });

  it("hides Publish to team for third_party_plugin skills and closes PublishDialog on sign-out", () => {
    const skills = renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "skills" } } as unknown as PluginScreenProps));
    skills.press.find((item) => item.label === "gamma-skill")?.onPress?.();
    skills.rerender();
    expect(skills.press.find((item) => item.testID === "hub-publish-skill")).toBeUndefined();

    const team = renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "team" } } as unknown as PluginScreenProps));
    team.press.find((item) => item.testID === "hub-upload")?.onPress?.();
    team.rerender();
    expect(team.texts.join("\n")).toContain("publish.lead");
    statusData = { state: "signed_out", origin: "https://panel.example" };
    try {
      team.rerender();
      expect(team.texts.join("\n")).not.toContain("publish.lead");
    } finally {
      statusData = connectedStatus;
    }
  });

  it("opens the hub screen from a tab press", () => {
    const openScreen = vi.fn();
    const rendered = renderSurface(
      createElement(SkillHubScreen, { ...screenProps, openScreen } as unknown as PluginScreenProps),
    );
    rendered.press.find((item) => item.testID === "hub-tab-review")?.onPress?.();
    expect(openScreen).toHaveBeenCalledWith({ screenId: "skill-hub", params: { tab: "review" } });
  });

  it("counts a use recorded after open when Rescan returns it", async () => {
    setQueryDataCalls.length = 0;
    hubPhase = "mount";
    openedAt = NOW;
    let clock = openedAt;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      const surface = renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "skills" } } as unknown as PluginScreenProps));
      expect(surface.texts.join("\n")).toContain("hub.uses {\"count\":10}");
      expect(surface.texts.join("\n")).toContain("80.0");
      expect(surface.texts.join("\n")).not.toContain("82.0");
      surface.press.find((item) => item.label === "hub.rescan")?.onPress?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(setQueryDataCalls).toHaveLength(1);
      expect(setQueryDataCalls[0]?.key.slice(0, 2)).toEqual(["local-inventory", "hub"]);
      expect(setQueryDataCalls[0]?.key[2]).not.toBe("signed_out");
      clock = openedAt + 125_000;
      surface.rerender();
      const text = surface.texts.join("\n");
      expect(text).toContain("82.0");
      expect(text).toContain("hub.uses {\"count\":11}");
      surface.press.find((item) => item.label === "alpha-skill")?.onPress?.();
      surface.rerender();
      expect(surface.texts.filter((item) => item === "hub.outcome.completed")).toHaveLength(9);
    } finally {
      spy.mockRestore();
      hubPhase = "mount";
    }
  });

  it("opens the score, skill, inbox and settings modals and changes the selects", () => {
    const home = renderSurface(createElement(SkillHubScreen, screenProps as unknown as PluginScreenProps));
    expect(home.texts.join("\n")).not.toContain("hub.scoreAvg");
    home.press.find((item) => item.label === "hub.whatIsScore")?.onPress?.();
    home.rerender();
    expect(home.texts.join("\n")).toContain("hub.scoreBody");
    expect(home.texts.join("\n")).toContain("hub.scoreAvg");

    home.press.find((item) => item.label === "alpha-skill")?.onPress?.();
    home.rerender();
    expect(home.texts.join("\n")).toContain("hub.detailUsage");
    home.press.find((item) => item.label === "hub.detailChanges")?.onPress?.();
    home.rerender();
    expect(home.texts.join("\n")).toContain("hub.noChanges");

    expect(home.texts.join("\n")).not.toContain("hub.inboxEmpty");
    home.press.find((item) => item.label === "hub.inbox")?.onPress?.();
    home.rerender();
    expect(home.texts.join("\n")).toContain("hub.inboxNeeds");
    expect(home.texts.join("\n")).toContain("hub.inboxEmpty");

    expect(home.texts.join("\n")).not.toContain("hub.settingsLead");
    home.press.find((item) => item.label === "hub.settings")?.onPress?.();
    home.rerender();
    expect(home.texts.join("\n")).toContain("hub.settingsLead");
    expect(home.texts.join("\n")).toContain("mcpSwitch");

    home.selects.find((item) => item.label === "hub.scopeLabel")?.onValueChange?.("team");
    home.rerender();
    expect(home.texts.join("\n")).toContain("hub.teamScopeEmpty");
    home.selects.find((item) => item.label === "hub.periodLabel")?.onValueChange?.("7");
    home.rerender();
    expect(home.selects.find((item) => item.label === "hub.periodLabel")?.value).toBe("7");

    const skills = renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "skills" } } as unknown as PluginScreenProps));
    skills.selects.find((item) => item.label === "hub.sourceLabel")?.onValueChange?.("external");
    skills.rerender();
    const listed = skills.texts.join("\n");
    expect(listed).toContain("gamma-skill");
    expect(listed).not.toContain("alpha-skill");
  });

  it("scopes hub queries by account session and surfaces inventory errors on Dashboard", () => {
    seenQueryKeys.length = 0;
    statusData = { state: "signed_out", origin: "https://panel.example" };
    try {
      const surface = renderSurface(createElement(SkillHubScreen, screenProps as unknown as PluginScreenProps));
      const signedOutHub = seenQueryKeys.find((entry) => entry.queryKey[0] === "skill-hub");
      const signedOutInv = seenQueryKeys.find((entry) => entry.queryKey[0] === "local-inventory");
      expect(signedOutHub).toEqual({ queryKey: ["skill-hub", "signed_out"], enabled: false });
      expect(signedOutInv).toEqual({ queryKey: ["local-inventory", "hub", "signed_out"], enabled: false });
      expect(surface.texts.join("\n")).toContain("hub.signedOut");
      expect(surface.press.find((item) => item.label === "hub.rescan")?.disabled).toBe(true);

      seenQueryKeys.length = 0;
      statusData = {
        state: "waiting_browser",
        origin: "https://panel.example",
        verificationUri: "https://panel.example/verify",
        expiresAt: "2026-12-01T00:00:00.000Z",
      };
      surface.rerender();
      const waitingHub = seenQueryKeys.find((entry) => entry.queryKey[0] === "skill-hub");
      const waitingInv = seenQueryKeys.find((entry) => entry.queryKey[0] === "local-inventory");
      expect(waitingHub).toEqual({ queryKey: ["skill-hub", "signed_out"], enabled: false });
      expect(waitingInv).toEqual({ queryKey: ["local-inventory", "hub", "signed_out"], enabled: false });
      expect(surface.texts.join("\n")).toContain("hub.signedOut");
      expect(surface.texts.join("\n")).not.toContain("alpha-skill");
      expect(surface.press.find((item) => item.label === "hub.rescan")?.disabled).toBe(true);

      seenQueryKeys.length = 0;
      statusData = connectedStatus;
      inventoryData = { state: "connected", scanning: false, items: [], error: "bad_response" };
      surface.rerender();
      const connectedHub = seenQueryKeys.find((entry) => entry.queryKey[0] === "skill-hub");
      const connectedInv = seenQueryKeys.find((entry) => entry.queryKey[0] === "local-inventory");
      expect(connectedHub?.enabled).toBe(true);
      expect(connectedHub?.queryKey[0]).toBe("skill-hub");
      expect(connectedHub?.queryKey[1]).not.toBe("signed_out");
      expect(connectedInv?.enabled).toBe(true);
      expect(connectedInv?.queryKey.slice(0, 2)).toEqual(["local-inventory", "hub"]);
      expect(connectedInv?.queryKey[2]).not.toBe("signed_out");
      expect(surface.press.find((item) => item.label === "hub.rescan")?.disabled).toBe(false);
      expect(surface.texts.join("\n")).toContain("inventoryErrors.bad_response");
    } finally {
      statusData = connectedStatus;
      inventoryData = inventory;
    }
  });

  it("skips rescan writes when disconnected, logged out, or unmounted", async () => {
    setQueryDataCalls.length = 0;
    invalidateCalls.length = 0;
    const rpcSpy = vi.fn(async () => inventory);
    rescanHandler = rpcSpy;
    try {
      statusData = {
        state: "waiting_browser",
        origin: "https://panel.example",
        verificationUri: "https://panel.example/verify",
        expiresAt: "2026-12-01T00:00:00.000Z",
      };
      const waitingSurface = renderSurface(createElement(SkillHubScreen, screenProps as unknown as PluginScreenProps));
      const waitingButton = waitingSurface.press.find((item) => item.label === "hub.rescan");
      expect(waitingButton?.disabled).toBe(true);
      waitingButton?.onPress?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(rpcSpy).not.toHaveBeenCalled();
      expect(setQueryDataCalls).toEqual([]);

      let resolveRescan!: (value: unknown) => void;
      rescanHandler = () =>
        new Promise((resolve) => {
          resolveRescan = resolve;
        });
      statusData = connectedStatus;
      const connectedSurface = renderSurface(createElement(SkillHubScreen, screenProps as unknown as PluginScreenProps));
      connectedSurface.press.find((item) => item.label === "hub.rescan")?.onPress?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
      connectedSurface.unmount();
      statusData = { state: "signed_out", origin: "https://panel.example" };
      resolveRescan(inventory);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(setQueryDataCalls).toEqual([]);
      expect(invalidateCalls).toEqual([]);
    } finally {
      statusData = connectedStatus;
      rescanHandler = async () => ({ state: "signed_out" });
      setQueryDataCalls.length = 0;
      invalidateCalls.length = 0;
    }
  });
});
