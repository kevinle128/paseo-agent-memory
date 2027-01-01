import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scoreFromCounts } from "../client/skill-hub-view";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import english from "../client/locales/en.json";
import vietnamese from "../client/locales/vi.json";
import { resolvePaths } from "../server/harness-paths";
import { createInventoryApi } from "../server/inventory-api";
import { createManagedHome, type ManagedHomeDeps } from "../server/managed-home";
import { buildSyncReport, createSkillHub } from "../server/skill-hub";
import { createStore } from "../server/store";
import { sealTree } from "./seal-tree";
import { fakeCodex } from "./fake-tools";
import { createSkillSynced } from "../server/skill-synced";
import type { InstalledPlugin } from "../shared/plugins";
import { HubSyncReport, type HubRequest, type SkillHubSnapshot } from "../shared/skill-hub";
import type { SyncedFolder, SyncedItem, SyncedList, SyncedPeople } from "../shared/skill-synced";
import { renderSurface } from "./render-surface";

const modal = vi.hoisted(() => ({ askToClose: () => {}, title: undefined as string | undefined }));
/** Set by a test that reads the real texts; else a text is its key. */
const translation = vi.hoisted(() => ({ current: null as null | ((key: string, vars?: Record<string, unknown>) => string) }));

vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator",
  Pressable: "Pressable",
  StyleSheet: { create: (styles: unknown) => styles },
  Text: "Text",
  View: "View",
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon",
  Modal: Object.assign(function Modal(props: { children?: unknown; open?: boolean; title?: string; onOpenChange?: (next: boolean) => void }) {
    if (props.open) modal.askToClose = () => props.onOpenChange?.(false);
    if (props.open) modal.title = props.title;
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
    t: (key: string, vars?: Record<string, unknown>) => (translation.current ? translation.current(key, vars) : vars ? `${key} ${JSON.stringify(vars)}` : key),
  }),
  useRpc: (rpc: { name: string }) => async (input?: unknown) => rescanHandler(input, rpc.name),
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
  useQuery: ({ queryKey, enabled, queryFn }: { queryKey: readonly unknown[]; enabled?: boolean; queryFn?: () => Promise<unknown> }) => {
    seenQueryKeys.push({ queryKey, enabled });
    if (queryFn) seenQueryFns.set(String(queryKey[0]) + "/" + String(queryKey[1]), queryFn);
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
    if (root === "local-inventory" && queryKey[1] === "plugins") {
      return { data: installedData, isError: installedError, isFetching: false };
    }
    if (root === "skill-hub" && queryKey[2] === "synced") {
      const data = queryKey[3] === "people" ? syncedPeople : syncedLists[String(queryKey[4])];
      return { data, isError: syncedError, isFetching: false, isPending: data === undefined && !syncedError };
    }
    if (root === "skill-hub" && queryKey[1] === "team-skills") return { data: teamSkillsData, isError: false, isFetching: false };
    if (root === "skill-hub" && queryKey[2] === "change-counts") {
      countsFn = queryFn;
      return { data: countsData, isError: false, isFetching: false };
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
    cancelQueries: async (filters: { queryKey: readonly unknown[] }) => {
      queryCalls.push(`cancel:${String(filters.queryKey[0])}`);
    },
    getQueryData(key: readonly unknown[]) {
      return key[0] === "account-status" ? statusData : undefined;
    },
    setQueryData(key: readonly unknown[], value: unknown) {
      setQueryDataCalls.push({ key, value });
    },
    invalidateQueries: async (filters?: { queryKey: readonly unknown[] }) => {
      queryCalls.push(`invalidate:${String(filters?.queryKey[0])}`);
      invalidateCalls.push(true);
      hubPhase = "fresh";
    },
  }),
}));

import { MergeDialog } from "../client/merge-dialog";
import { ScoreCopy, SkillHubScreen } from "../client/skill-hub-screen";

const seenQueryKeys: Array<{ queryKey: readonly unknown[]; enabled?: boolean }> = [];
const seenQueryFns = new Map<string, () => Promise<unknown>>();
const setQueryDataCalls: Array<{ key: readonly unknown[]; value: unknown }> = [];
const invalidateCalls: boolean[] = [];
const queryCalls: string[] = [];
/** What the cards read about the changes of a copy, and the read itself, which a test runs to fill it. */
const DEFAULT_COUNTS = { "item-1": { files: 7, skills: 4 } };
let countsData: unknown = DEFAULT_COUNTS;
let countsFn: (() => Promise<unknown>) | undefined;
let rescanHandler: (input?: unknown, name?: string) => Promise<unknown> = async () => ({ state: "signed_out" });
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
let installedData: { plugins: InstalledPlugin[] } | undefined;
let syncedPeople: SyncedPeople | undefined;
let syncedLists: Record<string, SyncedList> = {};
let syncedError = false;
let teamSkillsData: { ok: true; supported: true; skills: [] } | undefined;
let installedError = false;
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

  it("renders every tab and part from inventory and catalog, and hides unsafe paths", () => {
    const home = textsFor("home").join("\n");
    expect(home).toContain("hub.nav.home");
    expect(home).toContain("hub.nav.manage");
    expect(home).not.toContain("hub.nav.skills");
    expect(home).not.toContain("hub.nav.team");
    // No separate Approvals tab: the approvals live in the Plugin part.
    expect(home).not.toContain("hub.nav.review");
    expect(home).not.toContain("hub.reviewLead");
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
      expect(team.texts.join("\n")).not.toContain("publish.pickLead");
      team.press.find((item) => item.testID === "hub-upload")?.onPress?.();
      team.rerender();
      expect(team.texts.join("\n")).toContain("publish.pickLead");
      expect(team.texts.join("\n")).not.toContain("publish.kindLabel");

      const home = renderSurface(createElement(SkillHubScreen, screenProps as unknown as PluginScreenProps));
      home.press.find((item) => item.label === "alpha-skill")?.onPress?.();
      home.rerender();
      expect(home.press.find((item) => item.testID === "hub-publish-skill")).toBeUndefined();
      home.press.find((item) => item.testID === "hub-add-to-plugin")?.onPress?.();
      home.rerender();
      expect(home.texts.join("\n")).toContain("publish.fromSkill");
      // The team plugins come from the catalog, whatever the Team's plugin search shows.
      expect(home.texts).toContain("alpha-plugin · team-1");
      home.press.find((item) => item.testID === "publish-check")?.onPress?.();
      expect(preview).toHaveBeenCalledWith({ kind: "plugin", source: { skillName: "alpha-skill", teamPlugin: "alpha-plugin", teamId: "team-1" } }, "skill.publish-preview");
      // The detail dialog closes when the upload dialog opens.
      expect(home.texts.join("\n")).not.toContain("hub.detailUsage");
      await new Promise((resolve) => setTimeout(resolve, 0));
      home.rerender();
      expect(home.texts).toContain("publishErrors.not_found");
    } finally {
      rescanHandler = async () => ({ state: "signed_out" });
    }
  });

  it("shows both versions and offers Uninstall, with the problem lines of each tool, when this machine is behind", async () => {
    const saved = hub.managed;
    const rpcSpy = vi.fn(async (_input?: unknown, _name?: string) => ({ ok: true }));
    rescanHandler = rpcSpy;
    invalidateCalls.length = 0;
    (hub as { managed: unknown }).managed = [{ kind: "plugin", name: "alpha-plugin", teamId: "team-1", version: 1 }];
    (hub as { sync?: unknown }).sync = {
      listFailed: false,
      delivered: [{ kind: "plugin", name: "alpha-plugin", teamId: "team-1", targetId: "claude" }],
      issues: [
        { kind: "plugin", name: "alpha-plugin", teamId: "team-1", code: "download_failed" },
        { kind: "plugin", name: "alpha-plugin", teamId: "team-1", code: "codex_plugin_command_failed", targetId: "codex" },
      ],
    };
    try {
      const team = renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "team" } } as unknown as PluginScreenProps));
      expect(team.texts).toContain('hub.outdated {"local":1,"version":2}');
      // No button pulls the whole catalog any more.
      expect(team.press.find((item) => item.testID === "hub-team-pull")).toBeUndefined();
      expect(team.texts.join("\n")).not.toContain("hub.pull ");
      team.press.find((item) => item.label === "alpha-plugin")?.onPress?.();
      team.rerender();
      expect(team.press.find((item) => item.testID === "hub-team-pull-item")).toBeUndefined();
      expect(team.texts).toContain("hub.issue.download_failed");
      expect(team.texts).toContain("hub.harness.codex: ");
      expect(team.texts).toContain("hub.issue.codex_plugin_command_failed");
      expect(team.texts).toContain('hub.tools {"tools":"hub.harness.claude"}');
      const uninstall = team.press.find((item) => item.testID === "hub-team-action-item");
      expect(uninstall?.label).toBe("hub.uninstallPlugin");
      uninstall?.onPress?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
      // Only that plugin is removed, then the hub reloads. No workspace rescan runs.
      expect(rpcSpy.mock.calls.map((call) => [(call as unknown[])[1], (call as unknown[])[0]])).toEqual([["team.uninstall", { teamId: "team-1", name: "alpha-plugin" }]]);
      expect(invalidateCalls.length).toBeGreaterThan(0);
    } finally {
      (hub as { managed: unknown }).managed = saved;
      delete (hub as { sync?: unknown }).sync;
      rescanHandler = async () => ({ state: "signed_out" });
    }
  });

  it("shows Not installed with an Install button, then Installing, and installs only that plugin", async () => {
    const saved = hub.managed;
    (hub as { managed: unknown }).managed = [];
    let release!: (value: unknown) => void;
    const rpcSpy = vi.fn(
      (_input?: unknown, _name?: string) =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    rescanHandler = rpcSpy;
    try {
      const team = renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "team" } } as unknown as PluginScreenProps));
      expect(team.texts).toContain("hub.notSynced");
      const install = team.press.find((item) => item.testID?.startsWith("hub-team-action:"));
      expect(install?.label).toBe("hub.installPlugin");
      install?.onPress?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
      team.rerender();
      expect(rpcSpy.mock.calls.map((call) => [(call as unknown[])[1], (call as unknown[])[0]])).toEqual([["team.install", { teamId: "team-1", name: "alpha-plugin" }]]);
      expect(team.texts).toContain("hub.installingPlugin");
      expect(team.press.find((item) => item.testID?.startsWith("hub-team-action:"))?.disabled).toBe(true);
      release({ ok: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
      team.rerender();
      expect(team.texts).not.toContain("hub.installingPlugin");
    } finally {
      (hub as { managed: unknown }).managed = saved;
      rescanHandler = async () => ({ state: "signed_out" });
    }
  });

  it("offers Retry and Cancel, not Install alone, for a requested plugin that has no copy here, and Cancel clears the request", async () => {
    const saved = hub.managed;
    (hub as { managed: unknown }).managed = [];
    (hub as { requested?: unknown }).requested = [{ teamId: "team-1", name: "alpha-plugin" }];
    (hub as { sync?: unknown }).sync = {
      listFailed: false,
      delivered: [],
      issues: [{ kind: "plugin", name: "alpha-plugin", teamId: "team-1", code: "download_failed" }],
    };
    const rpcSpy = vi.fn(async (_input?: unknown, _name?: string) => ({ ok: true }));
    rescanHandler = rpcSpy;
    try {
      const team = renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "team" } } as unknown as PluginScreenProps));
      expect(team.texts).toContain('hub.issueCount {"count":1}');
      expect(team.press.find((item) => item.testID === "hub-team-action:item-1")?.label).toBe("hub.retryPlugin");
      const cancel = team.press.find((item) => item.testID === "hub-team-action:item-1-cancel");
      expect(cancel?.label).toBe("hub.cancelPlugin");
      cancel?.onPress?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(rpcSpy.mock.calls.map((call) => [(call as unknown[])[1], (call as unknown[])[0]])).toEqual([["team.uninstall", { teamId: "team-1", name: "alpha-plugin" }]]);

      // A plugin nobody asked for keeps the plain Install button.
      delete (hub as { requested?: unknown }).requested;
      const plain = renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "team" } } as unknown as PluginScreenProps));
      expect(plain.press.find((item) => item.testID === "hub-team-action:item-1")?.label).toBe("hub.installPlugin");
      expect(plain.press.find((item) => item.testID === "hub-team-action:item-1-cancel")).toBeUndefined();
    } finally {
      (hub as { managed: unknown }).managed = saved;
      delete (hub as { requested?: unknown }).requested;
      delete (hub as { sync?: unknown }).sync;
      rescanHandler = async () => ({ state: "signed_out" });
    }
  });

  it("offers Retry and Cancel for a requested plugin whose folder is here but no tool took it, and Uninstall once a tool did", async () => {
    const saved = hub.managed;
    (hub as { managed: unknown }).managed = [{ kind: "plugin", name: "alpha-plugin", teamId: "team-1", version: 2 }];
    (hub as { requested?: unknown }).requested = [{ teamId: "team-1", name: "alpha-plugin" }];
    (hub as { sync?: unknown }).sync = {
      listFailed: false,
      delivered: [],
      issues: [{ kind: "plugin", name: "alpha-plugin", teamId: "team-1", code: "claude_plugin_command_failed", targetId: "claude" }],
    };
    try {
      const failed = renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "team" } } as unknown as PluginScreenProps));
      expect(failed.press.find((item) => item.testID === "hub-team-action:item-1")?.label).toBe("hub.retryPlugin");
      expect(failed.press.find((item) => item.testID === "hub-team-action:item-1-cancel")?.label).toBe("hub.cancelPlugin");

      (hub as { sync?: unknown }).sync = {
        listFailed: false,
        delivered: [{ kind: "plugin", name: "alpha-plugin", teamId: "team-1", targetId: "codex" }],
        issues: [{ kind: "plugin", name: "alpha-plugin", teamId: "team-1", code: "claude_plugin_command_failed", targetId: "claude" }],
      };
      const partly = renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "team" } } as unknown as PluginScreenProps));
      expect(partly.press.find((item) => item.testID === "hub-team-action:item-1")?.label).toBe("hub.uninstallPlugin");
    } finally {
      (hub as { managed: unknown }).managed = saved;
      delete (hub as { requested?: unknown }).requested;
      delete (hub as { sync?: unknown }).sync;
    }
  });

  it("cancels a hub read in flight before Rescan reloads the hub", async () => {
    rescanHandler = async () => ({ state: "connected", scanning: false, items: [] });
    try {
      const surface = renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "skills" } } as unknown as PluginScreenProps));
      queryCalls.length = 0;
      surface.press.find((item) => item.label === "hub.rescan")?.onPress?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
      const hubCalls = queryCalls.filter((call) => call.endsWith(":skill-hub"));
      expect(hubCalls).toEqual(["cancel:skill-hub", "invalidate:skill-hub"]);
    } finally {
      rescanHandler = async () => ({ state: "signed_out" });
      hubPhase = "mount";
    }
  });

  it("shows a failed install or uninstall on its card and clears it on the next try or sign-out", async () => {
    const saved = hub.managed;
    (hub as { managed: unknown }).managed = [];
    rescanHandler = async () => ({ ok: false });
    try {
      const team = renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "team" } } as unknown as PluginScreenProps));
      expect(team.texts).not.toContain("hub.installFailed");
      team.press.find((item) => item.testID?.startsWith("hub-team-action:"))?.onPress?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
      team.rerender();
      expect(team.texts).toContain("hub.installFailed");

      // A new try clears the old message first.
      let release!: (value: unknown) => void;
      rescanHandler = () => new Promise((resolve) => { release = resolve; });
      team.press.find((item) => item.testID?.startsWith("hub-team-action:"))?.onPress?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
      team.rerender();
      expect(team.texts).not.toContain("hub.installFailed");
      release({ ok: true });
      await new Promise((resolve) => setTimeout(resolve, 0));

      // A session change (sign-out) clears it too.
      rescanHandler = async () => ({ ok: false });
      team.press.find((item) => item.testID?.startsWith("hub-team-action:"))?.onPress?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
      team.rerender();
      expect(team.texts).toContain("hub.installFailed");
      statusData = { state: "signed_out", origin: "https://panel.example" };
      team.rerender();
      expect(team.texts).not.toContain("hub.installFailed");
    } finally {
      (hub as { managed: unknown }).managed = saved;
      statusData = connectedStatus;
      rescanHandler = async () => ({ state: "signed_out" });
    }
  });

  it("pulls on this machine after a request is sent, then reloads the hub", async () => {
    const calls: string[] = [];
    rescanHandler = async (_input, name) => {
      // The upload form reads the list of plugins first. It is not a step of the request.
      if (name === "plugins.detected") {
        return { plugins: [{ tool: "claude", name: "p", version: "1.0.0", source: null, choice: { claudePlugin: "p@market" } }], emptyTools: [] };
      }
      calls.push(name ?? "");
      if (name === "skill.publish-preview") {
        return { state: "ok", folder: "~/p", files: [{ path: "plugin.json", bytes: 2 }], sentBytes: 2, defaultName: "p", teams: [{ teamId: "team-1", name: "t" }] };
      }
      // The team has this plugin already, so it goes in one call.
      if (name === "publish.upload.start") return { whole: true };
      if (name === "skill.publish") return { state: "requested", fileCount: 1 };
      return { ok: true };
    };
    invalidateCalls.length = 0;
    try {
      const team = renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "team" } } as unknown as PluginScreenProps));
      team.press.find((item) => item.testID === "hub-upload")?.onPress?.();
      team.rerender();
      await new Promise((resolve) => setTimeout(resolve, 0));
      team.rerender();
      team.press.find((item) => item.testID === "publish-pick-claude-p")?.onPress?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
      team.rerender();
      team.press.find((item) => item.testID === "publish-submit")?.onPress?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(calls).toEqual(["skill.publish-preview", "publish.upload.start", "skill.publish", "team.pull"]);
      expect(invalidateCalls.length).toBeGreaterThan(0);
    } finally {
      rescanHandler = async () => ({ state: "signed_out" });
    }
  });

  it("reloads the hub once the inventory list, which syncs the team plugins first, has finished", async () => {
    const view = { state: "connected", scanning: false, items: [] };
    rescanHandler = async (_input, name) => (name === "inventory.list" ? view : { state: "signed_out" });
    try {
      seenQueryKeys.length = 0;
      renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "team" } } as unknown as PluginScreenProps));
      invalidateCalls.length = 0;
      queryCalls.length = 0;
      expect(await seenQueryFns.get("local-inventory/hub")?.()).toBe(view);
      expect(invalidateCalls.length).toBe(1);
      // A hub read already in flight is cancelled first, so the reload cannot be answered by it.
      expect(queryCalls).toEqual(["cancel:skill-hub", "invalidate:skill-hub"]);
    } finally {
      rescanHandler = async () => ({ state: "signed_out" });
    }
  });

  it("counts team plugins under their own label in the team scope, and shows a replaced copy as a note", () => {
    (hub as { sync?: unknown }).sync = {
      listFailed: false,
      delivered: [],
      issues: [{ kind: "plugin", name: "alpha-plugin", teamId: "team-1", code: "replaced_local_copy", targetId: "cursor" }],
    };
    try {
      const team = renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "team" } } as unknown as PluginScreenProps));
      expect(team.texts).toContain("hub.issue.replaced_local_copy");
      expect(team.texts.join("\n")).not.toContain("hub.issueCount");
    } finally {
      delete (hub as { sync?: unknown }).sync;
    }
    const home = renderSurface(createElement(SkillHubScreen, screenProps as unknown as PluginScreenProps));
    expect(home.texts).toContain("hub.kpiSkills");
    home.selects.find((item) => item.label === "hub.scopeLabel")?.onValueChange?.("team");
    home.rerender();
    expect(home.texts).toContain("hub.kpiTeamPlugins");
    expect(home.texts).not.toContain("hub.kpiSkills");
  });

  it("tells a held skill removal in the Inbox under both filters and in the plugin's detail", () => {
    (hub as { sync?: unknown }).sync = {
      listFailed: false,
      delivered: [],
      issues: [{ kind: "plugin", name: "alpha-plugin", teamId: "team-1", code: "removal_held", removedSkills: ["review", "ship"] }],
    };
    const sentence = 'hub.issue.removal_held {"skills":"review, ship","plugin":"alpha-plugin"}';
    try {
      const home = renderSurface(createElement(SkillHubScreen, screenProps as unknown as PluginScreenProps));
      home.press.find((item) => item.label === "hub.inbox")?.onPress?.();
      for (const filter of ["inbox-filter-action", "inbox-filter-all"]) {
        home.rerender();
        home.press.find((item) => item.testID === filter)?.onPress?.();
        home.rerender();
        expect(home.texts).toContain(sentence);
        expect(home.texts).toContain("hub.removalHeldNext");
      }
      const team = renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "team" } } as unknown as PluginScreenProps));
      team.press.find((item) => item.label === "alpha-plugin")?.onPress?.();
      team.rerender();
      expect(team.texts.join("")).toContain(sentence);
    } finally {
      delete (hub as { sync?: unknown }).sync;
    }
  });

  it("shows a held skill removal as a note on the card and in the detail, not as a problem", () => {
    // Every colour of this theme is its own name, so a red line can be told from a muted one.
    const themed = { ...screenProps, theme: { colors: new Proxy({}, { get: (_, name) => String(name) }) }, params: { tab: "team" } };
    const open = () => {
      const surface = renderSurface(createElement(SkillHubScreen, themed as unknown as PluginScreenProps));
      const red = () => surface.styles.filter((style) => style.color === "statusDanger").length;
      const card = red();
      surface.press.find((item) => item.label === "alpha-plugin")?.onPress?.();
      surface.styles.length = 0;
      surface.texts.length = 0;
      surface.rerender();
      return { surface, card, detail: red() };
    };
    const plain = open();
    (hub as { sync?: unknown }).sync = {
      listFailed: false,
      delivered: [],
      issues: [{ kind: "plugin", name: "alpha-plugin", teamId: "team-1", code: "removal_held", removedSkills: ["review"] }],
    };
    try {
      const held = open();
      const sentence = 'hub.issue.removal_held {"skills":"review","plugin":"alpha-plugin"}';
      // Once on the card and once in the detail, which is drawn over it.
      expect(held.surface.texts.filter((item) => item === sentence)).toHaveLength(2);
      expect(held.surface.texts.join("\n")).not.toContain("hub.issueCount");
      expect(held.surface.texts).not.toContain("hub.issue.replaced_local_copy");
      expect({ card: held.card, detail: held.detail }).toEqual({ card: plain.card, detail: plain.detail });
    } finally {
      delete (hub as { sync?: unknown }).sync;
    }
  });

  it("shows a failed rescan on the Team's plugin tab, since the pull did not run", () => {
    const saved = inventoryData;
    inventoryData = { state: "connected", scanning: false, items: [], error: "bad_response" };
    try {
      const team = renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "team" } } as unknown as PluginScreenProps));
      expect(team.texts).toContain("inventoryErrors.bad_response");
    } finally {
      inventoryData = saved;
    }
  });

  it("shows the local version and Uninstall in the detail when this machine is current", () => {
    const team = renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "team" } } as unknown as PluginScreenProps));
    expect(team.texts).toContain('hub.synced {"version":2}');
    team.press.find((item) => item.label === "alpha-plugin")?.onPress?.();
    team.rerender();
    expect(team.press.find((item) => item.testID === "hub-team-action-item")?.label).toBe("hub.uninstallPlugin");
  });

  it("hides Publish to team for third_party_plugin skills and closes PublishDialog on sign-out", () => {
    const skills = renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "skills" } } as unknown as PluginScreenProps));
    skills.press.find((item) => item.label === "gamma-skill")?.onPress?.();
    skills.rerender();
    expect(skills.press.find((item) => item.testID === "hub-add-to-plugin")).toBeUndefined();

    const team = renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "team" } } as unknown as PluginScreenProps));
    team.press.find((item) => item.testID === "hub-upload")?.onPress?.();
    team.rerender();
    expect(team.texts.join("\n")).toContain("publish.pickLead");
    statusData = { state: "signed_out", origin: "https://panel.example" };
    try {
      team.rerender();
      expect(team.texts.join("\n")).not.toContain("publish.pickLead");
    } finally {
      statusData = connectedStatus;
    }
  });

  it("opens the hub screen from a tab press", () => {
    const openScreen = vi.fn();
    const rendered = renderSurface(
      createElement(SkillHubScreen, { ...screenProps, openScreen } as unknown as PluginScreenProps),
    );
    expect(rendered.press.find((item) => item.testID === "hub-tab-review")).toBeUndefined();
    rendered.press.find((item) => item.testID === "hub-tab-health")?.onPress?.();
    expect(openScreen).toHaveBeenCalledWith({ screenId: "skill-hub", params: { tab: "health" } });
  });

  describe("the managing tab and its parts", () => {
    const open = (tab: string, openScreen = vi.fn()) =>
      renderSurface(createElement(SkillHubScreen, { ...screenProps, openScreen, params: { tab } } as unknown as PluginScreenProps));
    const ids = (surface: ReturnType<typeof open>, prefix: string) =>
      surface.press.flatMap((item) => (item.testID?.startsWith(prefix) ? [item.testID] : []));
    const selectedPart = (surface: ReturnType<typeof open>) =>
      surface.press.find((item) => item.testID?.startsWith("hub-part-") && item.selected)?.testID;
    const press = (surface: ReturnType<typeof open>, testID: string) => surface.press.find((item) => item.testID === testID)?.onPress?.();

    it("has three tabs, and the parts only inside the managing tab", () => {
      for (const tab of ["home", "health"]) {
        expect(ids(open(tab), "hub-tab-")).toEqual(["hub-tab-home", "hub-tab-manage", "hub-tab-health"]);
        expect(ids(open(tab), "hub-part-")).toEqual([]);
      }
      const managing = open("skills");
      expect(ids(managing, "hub-part-")).toEqual(["hub-part-skills", "hub-part-team"]);
      // The tab's label and text, and the heading.
      expect(managing.texts.filter((text) => text === "hub.nav.manage")).toHaveLength(3);
      expect(managing.texts).toContain("hub.parts.skill");
      expect(managing.texts).toContain("hub.parts.plugin");
    });

    it("opens the part an old or present address names", () => {
      expect(selectedPart(open("skills"))).toBe("hub-part-skills");
      expect(selectedPart(open("team"))).toBe("hub-part-team");
      expect(selectedPart(open("review"))).toBe("hub-part-team");
      expect(open("nope").texts.join("\n")).toContain("hub.kpiScore");
    });

    it("shows today's content in each part, and the team-only sentence in the Plugin part", () => {
      const skills = open("skills").texts.join("\n");
      expect(skills).toContain("hub.myLead");
      expect(skills).not.toContain("hub.teamLead");
      expect(skills).not.toContain("hub.pluginOnlyTeam");
      const team = open("team").texts.join("\n");
      expect(team).toContain("hub.teamLead");
      expect(team).toContain("hub.pluginOnlyTeam");
      expect(team).not.toContain("hub.myLead");
    });

    it("puts the team-only sentence after the team plugins, before the skills of teammates", () => {
      teamSkillsData = { ok: true, supported: true, skills: [] };
      try {
        const text = open("team").texts.join("\n");
        const sentence = text.indexOf("hub.pluginOnlyTeam");
        expect(sentence).toBeGreaterThan(text.indexOf("alpha-plugin"));
        expect(text.indexOf("copies.teamSkills")).toBeGreaterThan(sentence);
      } finally {
        teamSkillsData = undefined;
      }
    });

    it("opens a part on a press, and the Skill part from another tab", () => {
      const openScreen = vi.fn();
      const to = (tab: string) => ({ screenId: "skill-hub", params: { tab } });
      press(open("skills", openScreen), "hub-part-team");
      press(open("team", openScreen), "hub-part-skills");
      press(open("home", openScreen), "hub-tab-manage");
      // A press on the tab that is open keeps the part.
      press(open("team", openScreen), "hub-tab-manage");
      expect(openScreen.mock.calls.map((call) => call[0])).toEqual([to("team"), to("skills"), to("skills"), to("team")]);
    });

    it("opens the Skill part from the Home link", () => {
      const openScreen = vi.fn();
      open("home", openScreen).press.find((item) => item.label === "hub.allSkills")?.onPress?.();
      expect(openScreen).toHaveBeenCalledWith({ screenId: "skill-hub", params: { tab: "skills" } });
    });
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

describe("SkillHubScreen installed plugins", () => {
  const installed = (name: string, skills: string[], extra: Partial<InstalledPlugin> = {}): InstalledPlugin => ({
    key: `${name}@market`,
    name,
    version: "1.2.3",
    skillCount: skills.length,
    hasManifest: true,
    sizeBytes: 10,
    fileCount: 2,
    tooLarge: false,
    skills: skills.map((skill) => ({ name: skill, description: `${skill} description` })),
    ...extra,
  });
  const pluginInventoryRow = (id: number, plugin: string, skill: string) => ({
    inventory_id: id,
    machine_id: "machine-1",
    harness: "claude" as const,
    source: "third_party_plugin" as const,
    name: skill,
    root_kind: "claude_plugin",
    relative_path: `${plugin}/skills/${skill}/SKILL.md`,
    content_hash: HASH,
    reported_at_ms: NOW,
    present: 1,
  });
  const managedCopy = (id: number, plugin: string, skill: string) => ({
    ...pluginInventoryRow(id, plugin, skill),
    root_kind: "claude_third_party",
  });
  const skillsTab = () => renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "skills" } } as unknown as PluginScreenProps));
  const pressed = (surface: ReturnType<typeof renderSurface>, testID: string) => {
    const hit = surface.press.find((item) => item.testID === testID);
    expect(hit, `no button ${testID}`).toBeDefined();
    hit!.onPress?.();
    surface.rerender();
  };
  const rowIds = (surface: ReturnType<typeof renderSurface>) =>
    surface.press.filter((item) => item.testID?.startsWith("hub-skill-row-")).map((item) => item.testID!.slice("hub-skill-row-".length));

  afterEach(() => {
    installedData = undefined;
    installedError = false;
    inventoryData = inventory;
  });

  it("draws every skill as a list row and no grid card", () => {
    const surface = skillsTab();
    expect(rowIds(surface)).toEqual(["alpha-skill", "gamma-skill"]);
    // The grid card is the only layout with a flex basis.
    expect(surface.styles.some((style) => "flexBasis" in style)).toBe(false);
    expect(surface.styles.some((style) => style.flexWrap === "wrap" && style.gap === 12)).toBe(false);
  });

  it("groups the installed plugins, collapsed, and pages plugins and skills", () => {
    installedData = {
      plugins: [
        installed("p00", Array.from({ length: 13 }, (_, i) => `s${String(i).padStart(2, "0")}`)),
        ...Array.from({ length: 11 }, (_, i) => installed(`p${String(i + 1).padStart(2, "0")}`, ["only"])),
      ],
    };
    inventoryData = {
      ...inventory,
      items: [...inventory.items, ...Array.from({ length: 13 }, (_, i) => pluginInventoryRow(100 + i, "p00", `s${String(i).padStart(2, "0")}`))],
    } as typeof inventory;
    const surface = skillsTab();
    const text = () => surface.texts.join("\n");
    expect(text()).toContain('hub.installed.title {"plugins":12,"skills":24}');
    expect(surface.press.filter((item) => /^hub-plugin-p\d+$/.test(item.testID ?? ""))).toHaveLength(10);
    expect(rowIds(surface)).not.toContain("p00:s00");

    pressed(surface, "hub-plugins-more");
    expect(surface.press.filter((item) => /^hub-plugin-p\d+$/.test(item.testID ?? ""))).toHaveLength(12);
    expect(surface.press.find((item) => item.testID === "hub-plugins-more")).toBeUndefined();

    pressed(surface, "hub-plugin-p00");
    expect(rowIds(surface).filter((id) => id.startsWith("p00:"))).toHaveLength(10);
    expect(text()).toContain("s00 description");
    pressed(surface, "hub-plugin-more-skills-p00");
    expect(rowIds(surface).filter((id) => id.startsWith("p00:"))).toHaveLength(13);
    pressed(surface, "hub-plugin-p00");
    expect(rowIds(surface).filter((id) => id.startsWith("p00:"))).toHaveLength(0);
  });

  it("shows the managed tag and no Publish button for a plugin the team already holds", () => {
    installedData = { plugins: [installed("alpha-plugin", ["a"]), installed("pengi", ["pengi"])] };
    inventoryData = { ...inventory, items: [...inventory.items, managedCopy(70, "alpha-plugin", "a")] } as typeof inventory;
    const surface = skillsTab();
    const text = surface.texts.join("\n");
    expect(text).toContain("hub.installed.managed");
    expect(text).toContain("hub.installed.alsoClaude");
    expect(surface.press.find((item) => item.testID === "hub-publish-plugin-alpha-plugin")).toBeUndefined();
    expect(surface.press.find((item) => item.testID === "hub-publish-plugin-pengi")?.disabled).toBe(false);
    // The managed copy is one group, so it is not listed again under My plugins, and the section
    // does not claim there are no plugins while the installed ones are shown above it.
    expect(text).not.toContain("hub.synced");
    expect(text).not.toContain("hub.pluginsTitle");
    expect(text).not.toContain("hub.pluginsEmpty");
  });

  it("turns Publish off and says why when a plugin has no manifest or is over the limits", () => {
    installedData = { plugins: [installed("bare", ["a"], { hasManifest: false }), installed("big", ["a"], { tooLarge: true })] };
    const surface = skillsTab();
    expect(surface.press.find((item) => item.testID === "hub-publish-plugin-bare")?.disabled).toBe(true);
    expect(surface.press.find((item) => item.testID === "hub-publish-plugin-big")?.disabled).toBe(true);
    const text = surface.texts.join("\n");
    expect(text).toContain("hub.installed.blocked.no_manifest");
    expect(text).toContain("hub.installed.blocked.too_large");
  });

  it("opens the publish dialog with the plugin key from the plugin row", async () => {
    installedData = { plugins: [installed("pengi", ["pengi"])] };
    const preview = vi.fn(async () => ({ state: "error", code: "not_found" }));
    rescanHandler = preview;
    try {
      const surface = skillsTab();
      pressed(surface, "hub-publish-plugin-pengi");
      expect(preview).toHaveBeenCalledWith({ kind: "plugin", source: { claudePlugin: "pengi@market" } }, "skill.publish-preview");
      expect(surface.texts.join("\n")).toContain('publish.fromPlugin {"name":"pengi"}');
    } finally {
      rescanHandler = async () => ({ state: "signed_out" });
    }
  });

  it("opens a plugin skill's detail with one button that publishes the whole plugin", async () => {
    installedData = { plugins: [installed("pengi", ["pengi"])] };
    inventoryData = {
      ...inventory,
      items: [...inventory.items, { ...pluginInventoryRow(20, "pengi", "pengi") }, { ...pluginInventoryRow(21, "pengi", "other") }],
    } as typeof inventory;
    const preview = vi.fn(async () => ({ state: "error", code: "not_found" }));
    rescanHandler = preview;
    try {
      const surface = skillsTab();
      pressed(surface, "hub-plugin-pengi");
      pressed(surface, "hub-skill-row-pengi:pengi");
      expect(surface.texts.join("\n")).toContain('hub.installed.publishPlugin {"plugin":"pengi"}');
      expect(surface.press.find((item) => item.testID === "hub-publish-skill")).toBeUndefined();
      pressed(surface, "hub-publish-plugin");
      expect(preview).toHaveBeenCalledWith({ kind: "plugin", source: { claudePlugin: "pengi@market" } }, "skill.publish-preview");
      // The detail dialog closes when the upload dialog opens.
      expect(surface.press.find((item) => item.testID === "hub-publish-plugin")).toBeUndefined();
    } finally {
      rescanHandler = async () => ({ state: "signed_out" });
    }
  });

  it("shows a managed plugin skill's detail with the tag and no publish button", () => {
    installedData = { plugins: [installed("alpha-plugin", ["a"])] };
    inventoryData = { ...inventory, items: [...inventory.items, pluginInventoryRow(30, "alpha-plugin", "a"), managedCopy(31, "alpha-plugin", "a")] } as typeof inventory;
    const surface = skillsTab();
    pressed(surface, "hub-plugin-alpha-plugin");
    pressed(surface, "hub-skill-row-alpha-plugin:a");
    expect(surface.press.find((item) => item.testID === "hub-publish-plugin")).toBeUndefined();
    expect(surface.texts.filter((text) => text === "hub.installed.managed").length).toBeGreaterThan(1);
  });

  it("names the team that holds a different plugin of the same name and keeps Publish on", () => {
    installedData = { plugins: [installed("alpha-plugin", ["a"])] };
    inventoryData = { ...inventory, items: [...inventory.items, managedCopy(70, "alpha-plugin", "other")] } as typeof inventory;
    const surface = skillsTab();
    const text = surface.texts.join("\n");
    expect(text).toContain('hub.installed.otherTeam {"team":"team-1","plugin":"alpha-plugin"}');
    expect(text).not.toContain("hub.installed.managed");
    expect(surface.press.find((item) => item.testID === "hub-publish-plugin-alpha-plugin")?.disabled).toBe(false);
  });

  it("keeps showing plugin skills from the scan while the list loads, with Publish off", () => {
    inventoryData = { ...inventory, items: [...inventory.items, pluginInventoryRow(80, "pengi", "pengi")] } as typeof inventory;
    const surface = skillsTab();
    const text = surface.texts.join("\n");
    expect(text).toContain('hub.installed.title {"plugins":1,"skills":1}');
    expect(text).toContain("hub.installed.blocked.unavailable");
    expect(text).not.toContain("hub.installed.loadFailed");
    expect(surface.press.find((item) => item.testID === "hub-publish-plugin-pengi")?.disabled).toBe(true);

    // Expanding while installed plugins are still loading stays open once the list resolves.
    pressed(surface, "hub-plugin-pengi");
    expect(rowIds(surface)).toContain("pengi:pengi");
    installedData = { plugins: [installed("pengi", ["pengi"])] };
    surface.rerender();
    expect(rowIds(surface)).toContain("pengi:pengi");
  });

  it("says once that the plugin list could not be read, and still shows what the scan found", () => {
    installedError = true;
    inventoryData = { ...inventory, items: [...inventory.items, pluginInventoryRow(80, "pengi", "pengi")] } as typeof inventory;
    const surface = skillsTab();
    expect(surface.texts.filter((text) => text === "hub.installed.loadFailed")).toHaveLength(1);
    expect(surface.press.find((item) => item.testID === "hub-plugin-pengi")).toBeDefined();
  });

  it("marks a Claude plugin as managed from hub.managed skills even before inventory rescans", () => {
    const saved = hub.managed;
    installedData = { plugins: [installed("alpha-plugin", ["a"])] };
    (hub as { managed: unknown }).managed = [{ kind: "plugin", name: "alpha-plugin", teamId: "team-1", version: 2, skills: ["a"] }];
    try {
      const surface = skillsTab();
      const text = surface.texts.join("\n");
      expect(text).toContain("hub.installed.managed");
      expect(text).not.toContain("hub.installed.otherTeam");
      expect(surface.press.find((item) => item.testID === "hub-publish-plugin-alpha-plugin")).toBeUndefined();
    } finally {
      (hub as { managed: unknown }).managed = saved;
    }
  });

  it("says how many plugin skills were not sent to Agent-Memory", () => {
    inventoryData = { ...inventory, omitted: 12 } as unknown as typeof inventory;
    expect(skillsTab().texts.join("\n")).toContain('hub.installed.omitted {"count":12}');
    inventoryData = inventory;
    expect(skillsTab().texts.join("\n")).not.toContain("hub.installed.omitted");
  });
});

describe("SkillHubScreen team requests", () => {
  const ID = "tcreq-AbCdEf123456";
  const OTHER = "tcreq-ZzYyXx987654";
  const request = (extra: Partial<HubRequest> = {}): HubRequest => ({
    requestId: ID,
    teamId: "team-1",
    teamName: "studio",
    name: "pack",
    description: "pack text",
    fileCount: 3,
    totalBytes: 2048,
    submittedBy: "usr-ann",
    submittedAtMs: NOW,
    status: "pending",
    ...extra,
  });
  const teamTab = () => renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "team" } } as unknown as PluginScreenProps));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const withRequests = async (requests: { review: HubRequest[]; mine: HubRequest[] } | undefined, run: () => Promise<void> | void) => {
    (hub as { requests?: unknown }).requests = requests;
    try {
      await run();
    } finally {
      (hub as { requests?: unknown }).requests = undefined;
      rescanHandler = async () => ({ state: "signed_out" });
      queryCalls.length = 0;
    }
  };

  it("shows an admin the queue at the top of the team tab, with the facts to decide on, and a count on the tab", () =>
    withRequests({ review: [request(), request({ requestId: OTHER, name: "other" })], mine: [] }, () => {
      const team = teamTab();
      const text = team.texts.join("\n");
      expect(text).toContain('hub.requests.queueTitle {"count":2}');
      expect(text).toContain("pack · studio");
      expect(text).toContain("pack text");
      expect(text).toContain('hub.requests.by {"name":"usr-ann"}');
      expect(text).toContain('"count":3,"size":"2.0 KB"');
      expect(text).toContain("hub.requests.sentAt");
      // The queue comes before the plugin cards.
      expect(text.indexOf("hub.requests.queueTitle")).toBeLessThan(text.indexOf("alpha-plugin"));
      expect(team.press.find((item) => item.testID === "hub-tab-manage")?.label).toBe('hub.nav.teamWaiting {"count":2}');
      // A badge is a bare number. Other bare numbers on the screen are there without requests too.
      const twos = (tab: string) =>
        renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab } } as unknown as PluginScreenProps))
          .texts.filter((text) => text === "2").length;
      const tabs = ["home", "skills", "team"];
      const withTwo = tabs.map(twos);
      (hub as { requests?: unknown }).requests = { review: [], mine: [] };
      // The count is on the tab from every tab, and on the Plugin part while either part is open.
      expect(tabs.map((tab, index) => withTwo[index]! - twos(tab))).toEqual([1, 2, 2]);
      (hub as { requests?: unknown }).requests = { review: [request(), request({ requestId: OTHER, name: "other" })], mine: [] };
      // Not on the other tabs, and not for a member with nothing to decide.
      expect(renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "skills" } } as unknown as PluginScreenProps)).texts.join("\n")).not.toContain("hub.requests.queueTitle");
    }));

  it("shows no queue, no badge and no uploads when there is nothing", () =>
    withRequests({ review: [], mine: [] }, () => {
      const team = teamTab();
      expect(team.texts.join("\n")).not.toContain("hub.requests.");
      expect(team.press.find((item) => item.testID === "hub-tab-manage")?.label).toBe("hub.nav.manage");
      expect(team.press.some((item) => item.testID === "hub-tab-badge")).toBe(false);
    }));

  it("approves a request with its id, then reloads the hub", () =>
    withRequests({ review: [request()], mine: [] }, async () => {
      const rpcSpy = vi.fn(async (_input?: unknown, _name?: string) => ({ state: "ok" }));
      rescanHandler = rpcSpy;
      const team = teamTab();
      team.press.find((item) => item.testID === `hub-request-approve:${ID}`)?.onPress?.();
      await settle();
      expect(rpcSpy.mock.calls.map((call) => [(call as unknown[])[1], (call as unknown[])[0]])).toEqual([["team.request", { action: "approve", requestId: ID }]]);
      expect(queryCalls).toContain("invalidate:skill-hub");
    }));

  it("rejects with an optional reason typed in a bounded box, and sends nothing before the confirmation", () =>
    withRequests({ review: [request()], mine: [] }, async () => {
      const rpcSpy = vi.fn(async (_input?: unknown, _name?: string) => ({ state: "ok" }));
      rescanHandler = rpcSpy;
      const team = teamTab();
      team.press.find((item) => item.testID === `hub-request-reject:${ID}`)?.onPress?.();
      team.rerender();
      expect(rpcSpy).not.toHaveBeenCalled();
      const box = team.inputs.find((input) => input.placeholder === "hub.requests.reasonPlaceholder");
      expect(box).toBeDefined();
      box?.onChangeText("x".repeat(1500));
      team.rerender();
      expect(team.inputs.find((input) => input.placeholder === "hub.requests.reasonPlaceholder")?.value).toHaveLength(1000);
      expect(team.texts.join("\n")).toContain('hub.requests.reasonCount {"count":1000,"max":1000}');
      team.inputs.find((input) => input.placeholder === "hub.requests.reasonPlaceholder")?.onChangeText("too big");
      team.rerender();
      team.press.find((item) => item.testID === `hub-request-reject-confirm:${ID}`)?.onPress?.();
      await settle();
      expect(rpcSpy.mock.calls.map((call) => [(call as unknown[])[1], (call as unknown[])[0]])).toEqual([["team.request", { action: "reject", requestId: ID, reason: "too big" }]]);
      team.rerender();
      expect(team.inputs.find((input) => input.placeholder === "hub.requests.reasonPlaceholder")).toBeUndefined();
    }));

  it("rejects without a reason when the box is left empty, and Cancel sends nothing", () =>
    withRequests({ review: [request()], mine: [] }, async () => {
      const rpcSpy = vi.fn(async (_input?: unknown, _name?: string) => ({ state: "ok" }));
      rescanHandler = rpcSpy;
      const team = teamTab();
      team.press.find((item) => item.testID === `hub-request-reject:${ID}`)?.onPress?.();
      team.rerender();
      team.press.find((item) => item.testID === `hub-request-reject-cancel:${ID}`)?.onPress?.();
      team.rerender();
      expect(team.press.some((item) => item.testID === `hub-request-approve:${ID}`)).toBe(true);
      team.press.find((item) => item.testID === `hub-request-reject:${ID}`)?.onPress?.();
      team.rerender();
      team.press.find((item) => item.testID === `hub-request-reject-confirm:${ID}`)?.onPress?.();
      await settle();
      expect(rpcSpy.mock.calls.map((call) => (call as unknown[])[0])).toEqual([{ action: "reject", requestId: ID }]);
    }));

  it("says why Core refused, and disables the buttons of a request while it is being decided", () =>
    withRequests({ review: [request()], mine: [] }, async () => {
      let release!: (value: unknown) => void;
      rescanHandler = () => new Promise((resolve) => { release = resolve; });
      const team = teamTab();
      team.press.find((item) => item.testID === `hub-request-approve:${ID}`)?.onPress?.();
      await settle();
      team.rerender();
      expect(team.press.find((item) => item.testID === `hub-request-approve:${ID}`)?.disabled).toBe(true);
      expect(team.press.find((item) => item.testID === `hub-request-reject:${ID}`)?.disabled).toBe(true);
      release({ state: "error", code: "request_stale" });
      await settle();
      team.rerender();
      expect(team.texts).toContain("requestErrors.request_stale");
      expect(team.press.find((item) => item.testID === `hub-request-approve:${ID}`)?.disabled).toBe(false);
    }));

  it("shows a member where each upload stands, with the reason of a rejection, and Withdraw only while it waits", () =>
    withRequests(
      {
        review: [],
        mine: [
          request({ status: "pending" }),
          request({ requestId: OTHER, name: "two", status: "rejected", rejectReason: "needs tests" }),
          request({ requestId: "tcreq-AAAAAAAAAAAA", name: "three", status: "approved", resultVersion: 5 }),
          request({ requestId: "tcreq-BBBBBBBBBBBB", name: "four", status: "stale" }),
          request({ requestId: "tcreq-CCCCCCCCCCCC", name: "five", status: "expired" }),
          request({ requestId: "tcreq-DDDDDDDDDDDD", name: "six", status: "withdrawn" }),
        ],
      },
      () => {
        const team = teamTab();
        const text = team.texts.join("\n");
        expect(text).toContain("hub.requests.mineTitle");
        expect(text).not.toContain("hub.requests.queueTitle");
        for (const expected of [
          "hub.requests.status.pending",
          'hub.requests.status.rejectedReason {"reason":"needs tests"}',
          'hub.requests.status.approved {"version":5}',
          "hub.requests.status.stale",
          "hub.requests.status.expired",
          "hub.requests.status.withdrawn",
        ]) {
          expect(text, expected).toContain(expected);
        }
        expect(team.press.filter((item) => item.testID?.startsWith("hub-request-withdraw:")).map((item) => item.testID)).toEqual([`hub-request-withdraw:${ID}`]);
        // A member decides nothing.
        expect(team.press.some((item) => item.testID?.startsWith("hub-request-approve:"))).toBe(false);
        expect(team.press.find((item) => item.testID === "hub-tab-manage")?.label).toBe("hub.nav.manage");
      },
    ));

  it("withdraws a pending upload by its id", () =>
    withRequests({ review: [], mine: [request()] }, async () => {
      const rpcSpy = vi.fn(async (_input?: unknown, _name?: string) => ({ state: "ok" }));
      rescanHandler = rpcSpy;
      teamTab().press.find((item) => item.testID === `hub-request-withdraw:${ID}`)?.onPress?.();
      await settle();
      expect(rpcSpy.mock.calls.map((call) => [(call as unknown[])[1], (call as unknown[])[0]])).toEqual([["team.request", { action: "withdraw", requestId: ID }]]);
    }));

  it("says the server does not list requests yet, and still shows the plugins", () =>
    withRequests(undefined, () => {
      (hub as { requestsError?: unknown }).requestsError = "unsupported";
      try {
        const text = teamTab().texts.join("\n");
        expect(text).toContain("hub.requests.unavailable");
        expect(text).toContain("hub.unsupported");
        expect(text).toContain("alpha-plugin");
      } finally {
        (hub as { requestsError?: unknown }).requestsError = undefined;
      }
    }));
});

describe("SkillHubScreen own changes on a team plugin card", () => {
  const ID = "tcreq-AbCdEf123456";
  const HASH_A = "a".repeat(64);
  const HASH_B = "b".repeat(64);
  const card = () => renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "team" } } as unknown as PluginScreenProps));
  const request = (extra: Partial<HubRequest> = {}): HubRequest => ({
    requestId: ID, teamId: "team-1", name: "alpha-plugin", description: "d", fileCount: 7, totalBytes: 1, submittedBy: "ada", submittedAtMs: NOW, status: "pending", baseVersion: 2, contentHash: HASH_A, ...extra,
  });
  const withState = async (
    managed: Record<string, unknown> | null,
    mine: HubRequest[],
    run: (surface: ReturnType<typeof card>) => Promise<void> | void,
  ) => {
    const saved = { managed: hub.managed };
    (hub as { managed: unknown }).managed = [{ kind: "plugin", name: "alpha-plugin", teamId: "team-1", version: 2, ...(managed ?? {}) }];
    (hub as { requests?: unknown }).requests = { review: [], mine };
    try {
      await run(card());
    } finally {
      (hub as { managed: unknown }).managed = saved.managed;
      (hub as { requests?: unknown }).requests = undefined;
      rescanHandler = async () => ({ state: "signed_out" });
    }
  };
  const ids = (surface: ReturnType<typeof card>) => surface.press.map((item) => item.testID).filter((id) => id?.startsWith("hub-change-"));

  it("offers review and discard for a changed copy that was not sent", () =>
    withState({ local: "changed", localHash: HASH_A }, [], (surface) => {
      expect(surface.texts.join("\n")).toContain('changes.cardLocal {"files":7,"skills":4}');
      expect(ids(surface)).toEqual(["hub-change-review:item-1", "hub-change-discard:item-1"]);
    }));

  it("shows a pending request with view, withdraw, and update only when the copy differs from what was sent", () =>
    withState({ local: "changed", localHash: HASH_B }, [request()], (surface) => {
      expect(surface.texts.join("\n")).toContain("changes.cardPending");
      expect(ids(surface)).toEqual(["hub-change-view:item-1", "hub-change-update:item-1", "hub-change-withdraw:item-1"]);
    }).then(() =>
      withState({ local: "changed", localHash: HASH_A }, [request()], (surface) => {
        expect(ids(surface)).toEqual(["hub-change-view:item-1", "hub-change-withdraw:item-1"]);
      }),
    ));

  it("withdraws a pending request from the card by its id", () =>
    withState({ local: "changed", localHash: HASH_A }, [request()], async (surface) => {
      const spy = vi.fn(async (_input?: unknown, _name?: string) => ({ state: "ok" }));
      rescanHandler = spy;
      surface.press.find((item) => item.testID === "hub-change-withdraw:item-1")?.onPress?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(spy.mock.calls.map((call) => [(call as unknown[])[1], (call as unknown[])[0]])).toEqual([["team.request", { action: "withdraw", requestId: ID }]]);
    }));

  it("says an approved change was approved when the copy is that version", () =>
    withState({ version: 3 }, [request({ status: "approved", resultVersion: 3 })], (surface) => {
      expect(surface.texts.join("\n")).toContain('changes.cardApproved {"version":3}');
      expect(ids(surface)).toEqual([]);
    }));

  it("keeps the changes after a rejection and offers review and discard", () =>
    withState({ local: "changed", localHash: HASH_A }, [request({ status: "rejected", decidedBy: "usr-9x1a", rejectReason: "still used" })], (surface) => {
      expect(surface.texts.join("\n")).toContain('changes.cardRejected {"by":"usr-9x1a","reason":"still used"}');
      expect(ids(surface)).toEqual(["hub-change-review:item-1", "hub-change-discard:item-1"]);
    }));

  it("says a request is not used when a newer version came out", () =>
    withState({ version: 1, local: "changed", localHash: HASH_A }, [request({ status: "stale" })], (surface) => {
      expect(surface.texts.join("\n")).toContain('changes.newVersion {"version":2}');
      expect(ids(surface)).toEqual(["hub-change-compare:item-1", "hub-change-use:item-1"]);
      expect(surface.texts).toContain("changes.seeDifferences");
    }));

  it("says a new version is there for a changed copy, and offers the comparison and the new version", () =>
    withState({ version: 1, local: "changed", localHash: HASH_A }, [], (surface) => {
      expect(surface.texts.join("\n")).toContain('changes.newVersion {"version":2}');
      expect(ids(surface)).toEqual(["hub-change-compare:item-1", "hub-change-use:item-1"]);
    }));

  it("returns to the changed state once a merge based the copy on the server version, and says of a pending request that it cannot be approved", () =>
    withState({ version: 2, local: "changed", localHash: HASH_B }, [request({ status: "stale" })], (surface) => {
      expect(surface.texts.join("\n")).toContain("changes.cardLocal");
      expect(ids(surface)).toEqual(["hub-change-review:item-1", "hub-change-discard:item-1"]);
    }).then(() =>
      withState({ version: 2, local: "changed", localHash: HASH_B }, [request({ baseVersion: 1 })], (surface) => {
        expect(surface.texts.join("\n")).toContain("changes.resendMerged");
        expect(surface.texts.join("\n")).not.toContain("changes.cardPending");
      }),
    ));

  it("opens the comparison from the card", () =>
    withState({ version: 1, local: "changed", localHash: HASH_A }, [], (surface) => {
      surface.press.find((item) => item.testID === "hub-change-compare:item-1")?.onPress?.();
      surface.rerender();
      expect(surface.press.map((item) => item.testID)).toContain("compare-merge");
    }));

  it("discards with the hash of the copy it showed", () =>
    withState({ local: "changed", localHash: HASH_A }, [], async (surface) => {
      const spy = vi.fn(async (_input?: unknown, _name?: string) => ({ state: "ok" }));
      rescanHandler = spy;
      surface.press.find((item) => item.testID === "hub-change-discard:item-1")?.onPress?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(spy.mock.calls.map((call) => [(call as unknown[])[1], (call as unknown[])[0]])).toEqual([["team.discard", { teamId: "team-1", name: "alpha-plugin", treeHash: HASH_A }]]);
    }));

  it("shows nothing for an unchanged copy", () =>
    withState(null, [], (surface) => {
      expect(ids(surface)).toEqual([]);
      expect(surface.texts.join("\n")).not.toContain("changes.card");
    }));
});

describe("SkillHubScreen card of a new version for a changed plugin", () => {
  const HUB_HASH = "a".repeat(64);
  const READ_HASH = "d".repeat(64);
  const SENT_AT = NOW - 60_000;
  const TIME = new Date(SENT_AT).toLocaleTimeString("en", { hour: "2-digit", minute: "2-digit" });
  const named = { colors: new Proxy({}, { get: (_target, key) => String(key) }) };
  const paths = (count: number) => Array.from({ length: count }, (_, index) => `skills/pack/file-${String(index + 1).padStart(2, "0")}.md`);
  const read = (files: string[], extra: Record<string, unknown> = {}, baseVersion: number | null = 1) => ({
    state: "ok",
    treeHash: READ_HASH,
    changes: {
      baseVersion,
      files: files.map((path) => ({ path, skill: null, status: "M", added: 1, removed: 0, binary: false, hunks: [] })),
      totals: { files: files.length, skills: 0, added: files.length, removed: 0 },
    },
    ...extra,
  });
  const request = (extra: Partial<HubRequest> = {}): HubRequest => ({
    requestId: "tcreq-AbCdEf123456", teamId: "team-1", name: "alpha-plugin", description: "d", fileCount: 1, totalBytes: 1, submittedBy: "ada", submittedAtMs: SENT_AT, status: "pending", baseVersion: 1, contentHash: HUB_HASH, ...extra,
  });
  const calls: Array<[string | undefined, unknown]> = [];
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const say = (messages: object) => {
    translation.current = (key, vars = {}) => {
      const text = key.split(".").reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], messages);
      return typeof text === "string" ? text.replace(/{{(\w+)}}/g, (_match, name: string) => String(vars[name])) : key;
    };
  };

  interface Setup {
    managed?: Record<string, unknown>;
    mine?: HubRequest[];
    /** The answer of the read of the copy; `"pending"` leaves it unread. */
    local?: unknown;
    discard?: unknown;
    /** What the last sync says of the merge; left out: it says nothing. */
    merge?: Record<string, unknown>;
  }
  afterEach(() => {
    (hub as { managed: unknown }).managed = [{ kind: "plugin", name: "alpha-plugin", teamId: "team-1", version: 2 }];
    (hub as { requests?: unknown }).requests = undefined;
    (hub as { sync?: unknown }).sync = undefined;
    countsData = DEFAULT_COUNTS;
    statusData = connectedStatus;
    translation.current = null;
    calls.length = 0;
    queryCalls.length = 0;
    rescanHandler = async () => ({ state: "signed_out" });
  });
  async function show(setup: Setup = {}) {
    (hub as { managed: unknown }).managed = [{ kind: "plugin", name: "alpha-plugin", teamId: "team-1", version: 1, local: "changed", localHash: HUB_HASH, ...setup.managed }];
    (hub as { requests?: unknown }).requests = { review: [], mine: setup.mine ?? [] };
    (hub as { sync?: unknown }).sync = setup.merge
      ? { listFailed: false, delivered: [], issues: [], merges: [{ name: "alpha-plugin", teamId: "team-1", version: 2, ...setup.merge }] }
      : undefined;
    countsData = undefined;
    rescanHandler = async (input, name) => {
      calls.push([name, input]);
      if (name === "team.changes") return (input as { source: string }).source === "local" ? (setup.local === "pending" ? read([]) : (setup.local ?? read(paths(1)))) : read(paths(1), {}, 2);
      return setup.discard ?? { state: "ok" };
    };
    const view = renderSurface(createElement(SkillHubScreen, { ...screenProps, theme: named, params: { tab: "team" } } as unknown as PluginScreenProps));
    if (setup.local !== "pending") countsData = await countsFn!();
    view.styles.length = 0;
    view.rerender();
    return view;
  }
  type View = Awaited<ReturnType<typeof show>>;
  const control = (view: View, id: string) => view.press.find((item) => item.testID === id);
  const text = (view: View) => view.texts.join("\n");
  const ids = (view: View) => view.press.map((item) => item.testID).filter((id) => id?.startsWith("hub-change-"));
  const press = async (view: View, id: string) => {
    control(view, id)!.onPress?.();
    await settle();
    view.rerender();
  };
  const discards = () => calls.filter(([name]) => name === "team.discard").map(([, input]) => input);
  /** How often the version is named outside the controls. */
  const namings = (view: View, needle: string) => {
    const inControls = view.press.flatMap((item) => [item.label, ...item.text]).filter((entry) => entry?.includes(needle)).length;
    return view.texts.filter((entry) => entry.includes(needle)).length - inControls;
  };

  it("shows no difference and reads no copy when the hub gives a copy as the catalog version", async () => {
    // The hub answer: the managed item is the catalog version, with no `local`.
    (hub as { managed: unknown }).managed = [{ kind: "plugin", name: "alpha-plugin", teamId: "team-1", version: 2 }];
    (hub as { requests?: unknown }).requests = { review: [], mine: [request({ status: "approved", resultVersion: 2 })] };
    countsData = undefined;
    countsFn = undefined;
    const view = renderSurface(createElement(SkillHubScreen, { ...screenProps, theme: named, params: { tab: "team" } } as unknown as PluginScreenProps));
    expect(text(view)).toContain('changes.cardApproved {"version":2}');
    expect(view.texts).toContain('hub.synced {"version":2}');
    expect(ids(view)).toEqual([]);
    expect(view.styles.some((style) => style.backgroundColor === "statusWarning26")).toBe(false);
    expect(text(view)).not.toContain("changes.reason");
    // No read of the copy is set up.
    expect(countsFn).toBeUndefined();
  });

  it("shows the new version once, the real file names and two actions in the warning color", async () => {
    say(vietnamese);
    const view = await show({ local: read(["skills/pengi/SKILL.md"]) });
    expect(view.texts).toContain("Có bản mới: version 2.");
    expect(view.texts).toContain("skills/pengi/SKILL.md");
    expect(namings(view, "version 2")).toBe(1);
    expect(ids(view)).toEqual(["hub-change-compare:item-1", "hub-change-use:item-1"]);
    expect(control(view, "hub-change-compare:item-1")?.label).toBe("Xem khác nhau");
    expect(control(view, "hub-change-use:item-1")?.label).toBe("Bỏ thay đổi của tôi, lấy version 2");
    expect(view.styles.some((style) => style.color === "statusDanger" || style.backgroundColor === "statusDanger26")).toBe(false);
    expect(view.styles.some((style) => style.backgroundColor === "statusWarning26")).toBe(true);
    // The second action has an outline of the warning color, which shows on the block in both themes.
    expect(view.styles.filter((style) => style.borderColor === "statusWarning")).toHaveLength(1);
    expect(view.styles.some((style) => style.fontFamily === "Menlo")).toBe(true);
    expect(view.texts).toContain(vietnamese.hub.synced.replace("{{version}}", "1"));
    expect(view.texts).not.toContain(vietnamese.hub.version.replace("{{version}}", "2"));
  });

  it.each([
    ["vi", vietnamese, "App chưa tự cập nhật vì file này trên máy bạn khác bản gốc:", "App chưa tự cập nhật vì các file này trên máy bạn khác bản gốc:"],
    ["en", english, "The app did not update by itself because this file on your machine differs from the original:", "The app did not update by itself because these files on your machine differ from the original:"],
  ])("says the reason for one file and for more files in %s", async (_language, messages, one, many) => {
    say(messages);
    expect((await show({ local: read(paths(1)) })).texts).toContain(one);
    expect((await show({ local: read(paths(2)) })).texts).toContain(many);
  });

  it("names a file that a request cannot carry when it is the only difference", async () => {
    const view = await show({ local: read([], { unsendable: ["x.env"] }) });
    expect(view.texts).toContain("x.env");
    expect(view.texts).toContain("changes.reasonOne");
  });

  it.each([
    ["a changed copy", []],
    ["a request that a newer version overtook", [request({ status: "stale" })]],
  ])("sends the hash of the read that gave the names, and the version it names, for %s", async (_label, mine) => {
    const view = await show({ mine });
    await press(view, "hub-change-use:item-1");
    expect(discards()).toEqual([{ teamId: "team-1", name: "alpha-plugin", treeHash: READ_HASH, serverVersion: 2 }]);
  });

  it("keeps the new version off while the names load, while it runs, and when signed out", async () => {
    const loading = await show({ local: "pending" });
    expect(control(loading, "hub-change-use:item-1")?.disabled).toBe(true);
    expect(loading.texts).not.toContain("changes.reasonOne");

    const running = await show({ discard: new Promise(() => {}) });
    control(running, "hub-change-use:item-1")!.onPress?.();
    running.rerender();
    expect(control(running, "hub-change-use:item-1")?.disabled).toBe(true);
    expect(control(running, "hub-change-compare:item-1")?.disabled).toBe(true);

    const signedOut = await show();
    expect(control(signedOut, "hub-change-use:item-1")?.disabled).toBe(false);
    statusData = { state: "signed_out", origin: "https://panel.example" };
    signedOut.rerender();
    expect(control(signedOut, "hub-change-use:item-1")).toBeUndefined();
  });

  const BACKUP = "~/data/skill-backups/alpha-plugin-1";
  it.each([
    ["server_moved", undefined, ["changes.useServerMoved"]],
    ["changed_again", undefined, ["changeErrors.changed_again"]],
    ["write_failed", undefined, ["changeErrors.write_failed"]],
    ["write_failed", BACKUP, ["changes.useUnfinished", BACKUP]],
    ["changed_again", BACKUP, ["changeErrors.changed_again", "changes.useUnfinished", BACKUP]],
  ])("says why %s stopped it (saved copy: %s) and reads the hub again", async (code, backup, expected) => {
    const view = await show({ discard: { state: "error", code, ...(backup ? { backup } : {}) } });
    await press(view, "hub-change-use:item-1");
    for (const part of expected) expect(text(view)).toContain(part);
    if (backup && code === "write_failed") expect(text(view)).not.toContain("changeErrors.write_failed");
    expect(queryCalls).toContain("invalidate:skill-hub");
  });

  it("still says where the saved copy is when the plugin folder is gone", async () => {
    const view = await show({ discard: { state: "error", code: "write_failed", backup: BACKUP } });
    await press(view, "hub-change-use:item-1");
    (hub as { managed: unknown }).managed = [{ kind: "plugin", name: "alpha-plugin", teamId: "team-1", version: 1 }];
    view.rerender();
    expect(text(view)).toContain(BACKUP);
  });

  it("says where the saved copy is in the compare view", async () => {
    const view = await show({ discard: { state: "error", code: "write_failed", backup: BACKUP } });
    await press(view, "hub-change-compare:item-1");
    await settle();
    view.rerender();
    await press(view, "compare-use-server");
    expect(text(view)).toContain("changes.useUnfinished");
    expect(text(view)).toContain(BACKUP);
    expect(queryCalls).toContain("invalidate:skill-hub");
  });

  it("drops the failure of the card once the compare view replaced the copy", async () => {
    const setup: Setup = { discard: { state: "error", code: "write_failed", backup: BACKUP } };
    const view = await show(setup);
    await press(view, "hub-change-use:item-1");
    expect(text(view)).toContain(BACKUP);
    setup.discard = { state: "ok" };
    await press(view, "hub-change-compare:item-1");
    await settle();
    view.rerender();
    await press(view, "compare-use-server");
    (hub as { managed: unknown }).managed = [{ kind: "plugin", name: "alpha-plugin", teamId: "team-1", version: 2 }];
    view.rerender();
    expect(discards()).toHaveLength(2);
    expect(text(view)).not.toContain(BACKUP);
    expect(text(view)).not.toContain("changes.useUnfinished");
  });

  const WITHDRAW = "hub-request-withdraw:tcreq-AbCdEf123456";
  const sentAt = (messages: typeof vietnamese) => messages.hub.requests.sentAt.replace("{{time}}", new Date(SENT_AT).toLocaleString("en"));
  const merged = { version: 2, local: "changed", localHash: HUB_HASH };
  it.each([
    ["vi", vietnamese, `Yêu cầu bạn gửi lúc ${TIME} dựa trên version cũ nên không duyệt được nữa.`],
    ["en", english, `The request you sent at ${TIME} is based on an older version, so it cannot be approved any more.`],
  ])("says in %s in the list of the member's requests that an overtaken one cannot be approved", async (_language, messages, sentence) => {
    say(messages);
    // The changes are on the server version here, so the card says it of its own request, and so does the list.
    const view = await show({ managed: merged, mine: [request()] });
    expect(view.texts.filter((entry) => entry === sentence)).toHaveLength(2);
    expect(view.texts).not.toContain(messages.hub.requests.status.pending);
    expect(view.texts).toContain(sentAt(messages));
    expect(control(view, WITHDRAW)).toBeDefined();

    view.inputs.find((input) => input.placeholder === messages.hub.teamSearch)!.onChangeText("nothing matches this");
    view.rerender();
    expect(ids(view)).toEqual([]);
    expect(view.texts).toContain(sentence);
  });

  it.each([
    ["on the current version", { baseVersion: 2 }],
    ["for a plugin that is not in the catalog", { name: "other-plugin" }],
    ["without a base version", { baseVersion: undefined }],
  ])("still says in the list that a request %s waits for an admin", async (_label, extra) => {
    const view = await show({ managed: merged, mine: [request(extra)] });
    expect(view.texts).toContain("hub.requests.status.pending");
    expect(text(view)).not.toContain("changes.cardOvertaken");
  });

  const runs = (messages: typeof vietnamese, version: number) => (messages.changes as Record<string, string>).toolsRun!.replace("{{version}}", String(version));
  const onServer = { version: 2 };
  /** Each open edit a card can show: what the hub gives of the copy, and the requests of the member. */
  const openEdits: Array<[string, Record<string, unknown>, HubRequest[]]> = [
    ["local", onServer, []],
    ["pending", onServer, [request({ baseVersion: 2 })]],
    ["rejected", onServer, [request({ status: "rejected", baseVersion: 2 })]],
    ["stale", {}, [request()]],
    ["conflict", {}, []],
    ["resend", onServer, [request()]],
  ];

  it.each(openEdits)("says in the %s state which version the tools run, only when the hub knows it", async (kind, managed, mine) => {
    for (const messages of [vietnamese, english]) {
      say(messages);
      const without = await show({ managed, mine });
      expect(text(without)).not.toContain(runs(messages, 2));
      const view = await show({ managed: { ...managed, toolsVersion: 2 }, mine });
      const said = view.texts.filter((entry) => entry === runs(messages, 2));
      // In the conflict state one line says both: what the tools run and what the folder holds.
      if (kind === "conflict") {
        expect(said).toHaveLength(0);
        expect(view.texts).toContain((messages.changes as Record<string, string>).toolsAheadOne!.replace("{{version}}", "2").replace("{{base}}", "1"));
        expect(text(view)).not.toContain(messages.changes.reasonOne);
      } else {
        expect(said).toHaveLength(1);
        // Only this line is new, and it stands where the block starts: before the first line that the block had.
        const at = view.texts.indexOf(runs(messages, 2));
        expect(view.texts.filter((entry) => entry !== runs(messages, 2))).toEqual(without.texts);
        const block = messages.changes;
        const first: Record<string, string> = { local: block.cardLocal, pending: block.cardPending, rejected: block.cardRejected, stale: block.newVersion, resend: block.cardOvertaken };
        expect(view.texts[at + 1]!.startsWith(first[kind]!.split("{{")[0]!)).toBe(true);
      }
    }
  });

  it.each([
    ["one file", paths(1), "toolsAheadOne"],
    ["more files", paths(2), "toolsAheadMany"],
    ["no names", [], "toolsAheadNoNames"],
  ])("says that the tools are ahead of the folder for %s", async (_label, files, key) => {
    say(english);
    const view = await show({ managed: { toolsVersion: 2 }, local: read(files) });
    expect(view.texts).toContain((english.changes as Record<string, string>)[key]!.replace("{{version}}", "2").replace("{{base}}", "1"));
  });

  it("keeps the reason that the app did not update while the tools run an older version than the server has", async () => {
    say(vietnamese);
    const view = await show({ managed: { toolsVersion: 1 } });
    expect(view.texts).toContain(vietnamese.changes.reasonOne);
    expect(view.texts).toContain(runs(vietnamese, 1));
    expect(text(view)).not.toContain("Các công cụ đã chạy version");
  });

  it.each([
    ["while the file names load", "pending"],
    ["when the copy cannot be read", { state: "error", code: "write_failed" }],
  ])("still says which version the tools run %s", async (_label, local) => {
    say(english);
    const view = await show({ managed: { toolsVersion: 2 }, local });
    expect(view.texts).toContain(runs(english, 2));
  });

  it("says nothing of the tools once the edit is closed", async () => {
    say(english);
    const view = await show({ managed: { local: undefined, localHash: undefined, version: 2 } });
    expect(text(view)).not.toContain("Your tools run");
  });

  it.each([
    ["vi", vietnamese, "đang chờ admin"],
    ["en", english, "waiting for a team admin"],
  ])("says in %s after a merge that the request cannot be approved, and lets the member send again", async (_language, messages, waiting) => {
    say(messages);
    const mine = [request()];
    const view = await show({ managed: merged, mine });
    const resend = (messages.changes as Record<string, string>).resendMerged!.replace("{{version}}", "2");
    const overtaken = messages.changes.cardOvertaken.replace("{{time}}", TIME);
    expect(view.texts).toContain(resend);
    // Once on the card and once in the list of the member's requests.
    expect(view.texts.filter((entry) => entry === overtaken)).toHaveLength(2);
    expect(text(view)).not.toContain(waiting);
    expect(ids(view)).toEqual(["hub-change-review:item-1", "hub-change-view:item-1", "hub-change-withdraw:item-1"]);
    expect(control(view, "hub-change-review:item-1")?.label).toBe(messages.changes.review);
    for (const id of ids(view)) expect(control(view, id!)?.disabled).toBe(false);

    await press(view, "hub-change-withdraw:item-1");
    expect(calls.filter(([name]) => name === "team.request").map(([, input]) => input)).toEqual([{ action: "withdraw", requestId: "tcreq-AbCdEf123456" }]);

    // After a new send the new request waits as any request does.
    const sent = await show({ managed: merged, mine: [request({ baseVersion: 2 })] });
    expect(text(sent)).toContain(waiting);
    expect(text(sent)).not.toContain(resend);
  });

  it.each([
    ["hub-change-review:item-1", "changes.sendTitle"],
    ["hub-change-view:item-1", "changes.viewTitle"],
  ])("opens the dialog of %s for a request that a merge overtook", async (id, title) => {
    const view = await show({ managed: merged, mine: [request()] });
    await press(view, id);
    expect(modal.title).toContain(title);
  });

  it("leaves a copy that is only behind as it was", async () => {
    const view = await show({ managed: { local: undefined, localHash: undefined } });
    expect(text(view)).toContain('hub.outdated {"local":1,"version":2}');
    expect(text(view)).toContain('hub.version {"version":2}');
    expect(ids(view)).toEqual([]);
  });

  it.each([
    ["vi", vietnamese, `Yêu cầu thay đổi bạn gửi lúc ${TIME} dựa trên version cũ nên không duyệt được nữa. Thay đổi của bạn vẫn còn trên máy này, ở file:`, "Muốn gửi lại: bấm Xem khác nhau, gộp, rồi gửi.", "Bỏ thay đổi của tôi, lấy version 2"],
    ["en", english, `The change request you sent at ${TIME} is based on an older version, so it cannot be approved any more. Your changes are still on this machine, in the file:`, "To send again: press See the differences, merge, then send.", "Drop my changes, take version 2"],
  ])("tells a member in %s that the sent request cannot be approved any more", async (_language, messages, sentence, again, use) => {
    say(messages);
    const view = await show({ mine: [request()] });
    expect(view.texts).toContain(sentence);
    expect(view.texts).toContain(again);
    expect(control(view, "hub-change-use:item-1")?.label).toBe(use);
    expect(namings(view, "version 2")).toBe(1);
    expect(text(view)).not.toContain(messages.hub.version.replace("{{version}}", "2"));
  });

  it.each([
    ["vi", vietnamese, `Yêu cầu bạn gửi lúc ${TIME} dựa trên version cũ nên không duyệt được nữa.`, "đang chờ admin"],
    ["en", english, `The request you sent at ${TIME} is based on an older version, so it cannot be approved any more.`, "waiting for a team admin"],
  ])("says in %s the same of an overtaken request on an unchanged copy, with view and withdraw", async (_language, messages, sentence, waiting) => {
    say(messages);
    const view = await show({ managed: { version: 2, local: undefined, localHash: undefined }, mine: [request()] });
    expect(view.texts).toContain(sentence);
    expect(text(view)).not.toContain(waiting);
    expect(ids(view)).toEqual(["hub-change-view:item-1", "hub-change-withdraw:item-1"]);
  });

  it("leaves a request on the current version as it was", async () => {
    const view = await show({ managed: { version: 2, local: undefined, localHash: undefined }, mine: [request({ baseVersion: 2 })] });
    expect(text(view)).toContain("changes.cardPending");
  });

  it.each([
    [5, null],
    [6, 'and {{count}} more file'],
    [17, 'and {{count}} more files'],
  ])("shows the first five of %i names", async (count, more) => {
    say(english);
    const view = await show({ local: read(paths(count)) });
    for (const path of paths(count).slice(0, 5)) expect(view.texts).toContain(path);
    for (const path of paths(count).slice(5)) expect(view.texts).not.toContain(path);
    if (more === null) expect(text(view)).not.toContain("more file");
    else expect(view.texts).toContain(more.replace("{{count}}", String(count - 5)));
  });

  it("names the old copy while its version is installed, and not after a newer one came out", async () => {
    say(vietnamese);
    const after = { version: 2, local: undefined, localHash: undefined, backup: BACKUP };
    const view = await show({ managed: after });
    expect(view.texts).toContain("Đã dùng version 2. Bản cũ ở:");
    expect(view.texts).toContain(BACKUP);
    expect((await show({ managed: after })).texts).toContain(BACKUP);
    expect((await show({ managed: { ...after, version: 1 } })).texts).not.toContain(BACKUP);
    expect((await show({ managed: { ...after, local: "changed", localHash: HUB_HASH } })).texts).toContain(BACKUP);
  });

  describe("the merge that the app runs by itself", () => {
    const VI = vietnamese.changes as Record<string, string>;
    const EN = english.changes as Record<string, string>;
    const at2 = (text: string) => text.replace("{{version}}", "2").replace("{{base}}", "1");
    const USE = "hub-change-use:item-1";
    const ahead = { toolsVersion: 2 };
    const files = (count: number) => paths(count).map((path) => `merge/${path}`);

    it.each([
      ["one file", 1, "mergeConflictOne"],
      ["more files", 2, "mergeConflictMany"],
    ])("names %s that both changed, in place of the line that the tools are ahead", async (_label, count, key) => {
      for (const messages of [vietnamese, english]) {
        say(messages);
        const view = await show({ managed: ahead, merge: { outcome: "conflict", paths: files(count) } });
        const changes = messages.changes as Record<string, string>;
        expect(view.texts).toContain(at2(changes[key]!));
        for (const path of files(count)) expect(view.texts).toContain(path);
        expect(view.texts).toContain(runs(messages, 2));
        expect(view.texts).not.toContain(at2(changes.toolsAheadOne!));
        expect(view.texts).not.toContain(changes.reasonOne);
        expect(control(view, USE)).toBeDefined();
      }
    });

    it("says that it merges when the member stops editing, and keeps the button", async () => {
      say(vietnamese);
      const view = await show({ managed: ahead, merge: { outcome: "waiting" } });
      expect(view.texts).toContain(at2(VI.mergeWaiting!));
      expect(view.texts).toContain(runs(vietnamese, 2));
      expect(text(view)).not.toContain("Các công cụ đã chạy version");
      expect(control(view, USE)!.disabled).toBeFalsy();
    });

    it("keeps the line that the tools are ahead when it cannot name a conflict, for want of the old version", async () => {
      say(english);
      const view = await show({ managed: ahead, merge: { outcome: "conflict", paths: [] } });
      expect(view.texts).toContain(at2(EN.toolsAheadOne!));
      expect(text(view)).not.toContain("both changed");
      const behind = await show({ managed: { toolsVersion: 1 }, merge: { outcome: "conflict", paths: [] } });
      expect(behind.texts).toContain(EN.reasonOne);
    });

    it.each([
      ["a file that the app never sends", { code: "unsendable_files", paths: ["merge/.env"] }, "unsendable_files"],
      ["no Git", { code: "git_missing" }, "git_missing"],
    ])("says why it cannot merge: %s", async (_label, entry, code) => {
      say(english);
      const view = await show({ managed: ahead, merge: { outcome: "not_possible", ...entry } });
      expect(view.texts).toContain((english.changeErrors as Record<string, string>)[code]!);
      for (const path of (entry as { paths?: string[] }).paths ?? []) expect(view.texts).toContain(path);
      expect(view.texts).not.toContain(at2(EN.toolsAheadOne!));
      expect(view.texts).not.toContain(EN.useUnfinished);
    });

    it("names the saved copy that stayed after a write that failed, with no other reason", async () => {
      say(english);
      const view = await show({ managed: ahead, merge: { outcome: "not_possible", code: "write_failed", backup: BACKUP } });
      expect(view.texts).toContain(EN.useUnfinished);
      expect(view.texts).toContain(BACKUP);
      expect(view.texts).not.toContain(english.changeErrors.write_failed);
    });

    it("says after a folder that changed during the merge that the app merges when the member stops, and keeps the saved copy in view", async () => {
      say(vietnamese);
      const view = await show({ managed: ahead, merge: { outcome: "not_possible", code: "changed_again", backup: BACKUP } });
      expect(view.texts).toContain(at2(VI.mergeWaiting!));
      // Nobody looked at the folder, so the text of the dialogs is not true here.
      expect(view.texts).not.toContain(vietnamese.changeErrors.changed_again);
      expect(view.texts).toContain(VI.useUnfinished);
      expect(view.texts).toContain(BACKUP);
    });

    it("says of an old request first that it cannot be approved, and then what the merge found", async () => {
      say(english);
      const view = await show({ managed: ahead, mine: [request()], merge: { outcome: "conflict", paths: files(1) } });
      const stale = view.texts.findIndex((entry) => entry.startsWith(EN.staleOne!.split("{{")[0]!));
      const merge = view.texts.indexOf(at2(EN.mergeConflictOne!));
      expect(stale).toBeGreaterThan(-1);
      expect(merge).toBeGreaterThan(stale);
    });

    it("uses no entry of an older version", async () => {
      say(english);
      const view = await show({ managed: ahead, merge: { outcome: "waiting", version: 1 } });
      expect(view.texts).toContain(at2(EN.toolsAheadOne!));
      expect(view.texts).not.toContain(at2(EN.mergeWaiting!));
    });

    it("says after a merge that the changes were merged, and after the button that the version is in use", async () => {
      say(vietnamese);
      const merged = { version: 2, backup: BACKUP, updatedFrom: 1 };
      const view = await show({ managed: merged });
      expect(view.texts).toContain(at2(VI.merged!));
      expect(view.texts).toContain(BACKUP);
      expect(text(view)).not.toContain("Đã dùng version");
      // The edit is closed now, and the line stays until the next version.
      expect((await show({ managed: { ...merged, local: undefined, localHash: undefined } })).texts).toContain(at2(VI.merged!));
      expect((await show({ managed: { ...merged, version: 1 } })).texts).not.toContain(at2(VI.merged!));
      const used = await show({ managed: { version: 2, backup: BACKUP } });
      expect(used.texts).toContain(at2(VI.used!));
      expect(used.texts).not.toContain(at2(VI.merged!));
    });
  });

  it("shows no names when the base version is not known, and both actions stay", async () => {
    say(vietnamese);
    const view = await show({ local: read(paths(3), {}, null) });
    expect(view.texts).toContain("App chưa tự cập nhật vì bản trên máy bạn khác bản gốc.");
    expect(view.texts).not.toContain(paths(3)[0]);
    expect(control(view, "hub-change-use:item-1")?.disabled).toBe(false);
    expect(control(view, "hub-change-compare:item-1")?.disabled).toBe(false);
  });

  it("says why the names are not read, and keeps the new version off", async () => {
    const view = await show({ local: { state: "error", code: "git_missing" } });
    expect(text(view)).toContain('changes.newVersion {"version":2}');
    expect(view.texts).toContain("changeErrors.git_missing");
    expect(control(view, "hub-change-use:item-1")?.disabled).toBe(true);
    expect(control(view, "hub-change-compare:item-1")?.disabled).toBe(false);
  });

  const REFUSED = { state: "error", code: "unsendable_files", paths: Array.from({ length: 6 }, (_, index) => `f${index}.env`) };
  it("names the files that stopped the press, in the card and in the compare view", async () => {
    say(vietnamese);
    const view = await show({ discard: REFUSED });
    await press(view, "hub-change-use:item-1");
    const expected = ["Chưa thay gì. Hãy chuyển các file này ra khỏi thư mục plugin rồi bấm lại:", "f0.env", "f4.env", "và 1 file khác"];
    for (const part of expected) expect(view.texts).toContain(part);
    expect(view.texts).not.toContain("f5.env");

    const other = await show({ discard: REFUSED });
    await press(other, "hub-change-compare:item-1");
    await settle();
    other.rerender();
    await press(other, "compare-use-server");
    for (const part of expected) expect(other.texts).toContain(part);
  });

  it("names the files when the older discard button is refused", async () => {
    say(vietnamese);
    const view = await show({ managed: { version: 2 }, discard: REFUSED });
    await press(view, "hub-change-discard:item-1");
    expect(view.texts).toContain("Chưa thay gì. Hãy chuyển các file này ra khỏi thư mục plugin rồi bấm lại:");
    expect(view.texts).toContain("f0.env");
  });
});

describe("SkillHubScreen compare and merge of a changed copy", () => {
  const HASH_A = "a".repeat(64);
  const sided = (path: string, skill: string, side: "mine" | "server" | "both") => ({ path, skill, status: "M" as const, added: 1, removed: 1, binary: false, side, hunks: [] });
  const COMPARE = {
    state: "ok",
    treeHash: HASH_A,
    changes: {
      baseVersion: 2,
      files: [sided("skills/watch-pr/SKILL.md", "watch-pr", "both"), sided("skills/release-notes/SKILL.md", "release-notes", "server")],
      totals: { files: 2, skills: 2, added: 2, removed: 2 },
    },
  };
  const diffRow = (path: string, skill: string, lines: { kind: "context" | "add" | "del"; oldNo?: number; newNo?: number; text: string }[], start = 1) => ({
    path,
    skill,
    status: "M" as const,
    added: lines.filter((line) => line.kind === "add").length,
    removed: lines.filter((line) => line.kind === "del").length,
    binary: false,
    hunks: [{ oldStart: start, oldLines: lines.filter((line) => line.kind !== "add").length, newStart: start, newLines: lines.filter((line) => line.kind !== "del").length, lines }],
  });
  const diffOf = (...files: ReturnType<typeof diffRow>[]) => ({
    baseVersion: null,
    files,
    totals: { files: files.length, skills: files.length, added: files.reduce((sum, file) => sum + file.added, 0), removed: files.reduce((sum, file) => sum + file.removed, 0) },
  });
  const CHANGES = diffOf(
    diffRow("skills/release-notes/SKILL.md", "release-notes", [
      { kind: "del", oldNo: 1, text: "old line" },
      { kind: "add", newNo: 1, text: "new line" },
    ]),
    diffRow(
      "skills/watch-pr/SKILL.md",
      "watch-pr",
      [
        { kind: "context", oldNo: 18, newNo: 18, text: "before" },
        { kind: "context", oldNo: 19, newNo: 19, text: "mine text" },
        { kind: "add", newNo: 20, text: "server text" },
        { kind: "context", oldNo: 20, newNo: 21, text: "after" },
      ],
      18,
    ),
  );
  const previewOf = (text: string) => ({ state: "ok", changes: diffOf(diffRow("skills/watch-pr/SKILL.md", "watch-pr", [{ kind: "add", newNo: 1, text }])) });
  const PREPARED = {
    state: "ok",
    treeHash: HASH_A,
    baseVersion: 1,
    serverVersion: 2,
    files: [
      { path: "skills/watch-pr/SKILL.md", skill: "watch-pr", side: "both", state: "conflict", binary: false, conflicts: [{ index: 0, line: 19, mine: "mine text\n", server: "server text\n", base: "base text\n" }] },
      { path: "skills/logo/icon.png", skill: "logo", side: "both", state: "conflict", binary: true, conflicts: [] },
      { path: "skills/release-notes/SKILL.md", skill: "release-notes", side: "server", state: "auto", binary: false, conflicts: [] },
    ],
    changes: CHANGES,
  };
  /** The same merge with one more file that only my copy changed, so it has no row in the diff. */
  const WITH_MINE = { ...PREPARED, files: [...PREPARED.files, { path: "skills/watch-pr/notes.md", skill: "watch-pr", side: "mine", state: "auto", binary: false, conflicts: [] }] };
  const calls: Array<[string | undefined, unknown]> = [];
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const open = async (answers: Record<string, unknown> = {}) => {
    (hub as { managed: unknown }).managed = [{ kind: "plugin", name: "alpha-plugin", teamId: "team-1", version: 1, local: "changed", localHash: HASH_A }];
    (hub as { requests?: unknown }).requests = { review: [], mine: [] };
    rescanHandler = async (input, name) => {
      calls.push([name, input]);
      const given = name && name in answers ? answers[name] : name === "team.changes" ? COMPARE : name === "team.merge.prepare" ? PREPARED : name === "team.merge.preview" ? previewOf("previewed") : { state: "ok" };
      return typeof given === "function" ? given(input) : given;
    };
    const team = renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "team" } } as unknown as PluginScreenProps));
    team.press.find((item) => item.testID === "hub-change-compare:item-1")?.onPress?.();
    team.rerender();
    await settle();
    team.rerender();
    return team;
  };
  const finish = () => {
    (hub as { requests?: unknown }).requests = undefined;
    rescanHandler = async () => ({ state: "signed_out" });
    calls.length = 0;
  };
  const press = (team: Awaited<ReturnType<typeof open>>, id: string) => team.press.find((item) => item.testID === id)?.onPress?.();
  type View = ReturnType<typeof renderSurface>;
  const WATCH = "skills/watch-pr/SKILL.md";
  const LOGO = "skills/logo/icon.png";
  const at = `${WATCH}\u00000`;
  const click = (view: View, id: string) => {
    const hit = view.press.find((item) => item.testID === id);
    if (!hit) throw new Error(`no control ${id}`);
    if (!hit.disabled) hit.onPress?.();
    view.rerender();
  };
  const button = (view: View, id: string) => view.press.find((item) => item.testID === id);
  const wait = async (view: View) => {
    await settle();
    view.rerender();
  };
  const openMerge = async (answers: Record<string, unknown> = {}) => {
    const team = await open(answers);
    click(team, "compare-merge");
    await wait(team);
    return team;
  };
  /** A side for the binary file and a button for the text conflict, so the result can be asked for. */
  const decide = (view: View, watch: "mine" | "server" | "both" = "both") => {
    click(view, `merge-file:${LOGO}`);
    click(view, `merge-take-server:${LOGO}`);
    click(view, `merge-file:${WATCH}`);
    click(view, `merge-take-${watch}:${at}`);
  };
  const viewResult = async (view: View) => {
    click(view, "merge-view-result");
    await wait(view);
  };
  const sent = (name: string) => calls.filter(([called]) => called === name).map(([, input]) => input);
  /** Answers that the test gives when it wants to, one for each call. */
  const held = () => {
    const release: ((value: unknown) => void)[] = [];
    return { release, answer: () => new Promise((resolve) => release.push(resolve)) };
  };
  const shownText = (view: View) => view.texts.join("\n");

  it("compares the copy with the server version, labels each file, and offers both ways on", async () => {
    try {
      const team = await open();
      expect(calls.filter(([name]) => name === "team.changes")).toEqual([["team.changes", { source: "compare", teamId: "team-1", name: "alpha-plugin" }]]);
      const text = team.texts.join("\n");
      expect(text).toContain("compare.both");
      expect(text).toContain("compare.server");
      expect(text).toContain('compare.useServer {"version":2}');
      expect(team.press.map((item) => item.testID)).toEqual(expect.arrayContaining(["compare-use-server", "compare-merge"]));
    } finally {
      finish();
    }
  });

  it("goes back to the server version with the hash of the view it showed", async () => {
    try {
      const team = await open();
      press(team, "compare-use-server");
      await settle();
      team.rerender();
      expect(calls.filter(([name]) => name === "team.discard")).toEqual([["team.discard", { teamId: "team-1", name: "alpha-plugin", treeHash: HASH_A, serverVersion: 2 }]]);
      expect(queryCalls).toContain("invalidate:skill-hub");
      expect(team.press.some((item) => item.testID === "compare-merge")).toBe(false);
    } finally {
      finish();
    }
  });

  it("keeps the view open and says why when the server version cannot be used", async () => {
    try {
      const team = await open({ "team.discard": { state: "error", code: "unsendable_files", paths: ["x.env"] } });
      press(team, "compare-use-server");
      await settle();
      team.rerender();
      expect(team.texts.join("\n")).toContain("changes.useMoveOut");
      expect(team.press.some((item) => item.testID === "compare-merge")).toBe(true);
    } finally {
      finish();
    }
  });

  it("opens the merge with its counts, the conflict, and the take buttons; the result starts as both texts", async () => {
    try {
      const team = await open();
      press(team, "compare-merge");
      team.rerender();
      await settle();
      team.rerender();
      expect(calls.filter(([name]) => name === "team.merge.prepare")).toEqual([["team.merge.prepare", { teamId: "team-1", name: "alpha-plugin" }]]);
      const text = team.texts.join("\n");
      expect(text).toContain("merge.autoOne");
      expect(text).toContain('merge.needMany {"count":2}');
      // The first file that needs the member is open: the one with no text.
      expect(text).toContain("merge.wholeTitle");
      press(team, "merge-file:skills/watch-pr/SKILL.md");
      team.rerender();
      const shownNow = team.texts.join("\n");
      expect(shownNow).toContain('merge.conflictTitle {"path":"skills/watch-pr/SKILL.md","line":19,"index":1,"count":1}');
      const result = () => team.inputs[team.inputs.length - 1]!;
      expect(result().value).toBe("mine text\nserver text\n");
      const ids = team.press.map((item) => item.testID);
      expect(ids).toEqual(expect.arrayContaining(["merge-take-mine:skills/watch-pr/SKILL.md\u00000", "merge-take-server:skills/watch-pr/SKILL.md\u00000", "merge-take-both:skills/watch-pr/SKILL.md\u00000", "merge-cancel", "merge-view-result"]));
      press(team, "merge-take-server:skills/watch-pr/SKILL.md\u00000");
      team.rerender();
      expect(result().value).toBe("server text\n");
      press(team, "merge-take-mine:skills/watch-pr/SKILL.md\u00000");
      team.rerender();
      expect(result().value).toBe("mine text\n");
      press(team, "merge-take-both:skills/watch-pr/SKILL.md\u00000");
      team.rerender();
      result().onChangeText("edited");
      team.rerender();
      expect(result().value).toBe("edited");
    } finally {
      finish();
    }
  });

  it("accepts only after every conflict is decided and the result was shown, and sends the answers", async () => {
    try {
      const team = await open();
      press(team, "compare-merge");
      team.rerender();
      await settle();
      team.rerender();
      expect(button(team, "merge-view-result")?.disabled).toBe(true);
      expect(button(team, "merge-accept")).toBeUndefined();
      press(team, "merge-file:skills/logo/icon.png");
      team.rerender();
      press(team, "merge-take-server:skills/logo/icon.png");
      team.rerender();
      expect(button(team, "merge-view-result")?.disabled).toBe(true);
      click(team, `merge-file:${WATCH}`);
      click(team, `merge-take-both:${at}`);
      expect(button(team, "merge-view-result")?.disabled).toBe(false);
      await viewResult(team);
      press(team, "merge-accept");
      await settle();
      team.rerender();
      expect(calls.filter(([name]) => name === "team.merge.accept")).toEqual([
        [
          "team.merge.accept",
          {
            teamId: "team-1",
            name: "alpha-plugin",
            treeHash: HASH_A,
            serverVersion: 2,
            results: [{ path: "skills/watch-pr/SKILL.md", index: 0, text: "mine text\nserver text\n" }],
            takes: [{ path: "skills/logo/icon.png", side: "server" }],
          },
        ],
      ]);
      expect(queryCalls).toContain("invalidate:skill-hub");
      expect(team.press.some((item) => item.testID === "merge-accept")).toBe(false);
    } finally {
      finish();
    }
  });

  it("says 1 file for one, and the count for more", async () => {
    try {
      const one = { ...PREPARED, files: [PREPARED.files[0]!, PREPARED.files[2]!] };
      const team = await open({ "team.merge.prepare": one });
      press(team, "compare-merge");
      team.rerender();
      await settle();
      team.rerender();
      expect(team.texts.join("\n")).toContain("merge.autoOne");
      expect(team.texts.join("\n")).toContain("merge.needOne");
      expect(team.texts.join("\n")).not.toContain("merge.needMany");
    } finally {
      finish();
    }
  });

  it("cannot be cancelled while the merge is being written", async () => {
    try {
      let release: (value: unknown) => void = () => undefined;
      const team = await openMerge({ "team.merge.accept": new Promise((resolve) => (release = resolve)) });
      decide(team);
      await viewResult(team);
      click(team, "merge-accept");
      expect(button(team, "merge-back")?.disabled).toBe(true);
      expect(button(team, "merge-accept")?.disabled).toBe(true);
      modal.askToClose();
      team.rerender();
      expect(button(team, "merge-accept")).toBeDefined();
      release({ state: "ok" });
      await wait(team);
      expect(button(team, "merge-accept")).toBeUndefined();
    } finally {
      finish();
    }
  });

  it("keeps the merge open and says why when the daemon refuses, and Cancel closes it without a call", async () => {
    try {
      const team = await openMerge({ "team.merge.accept": { state: "error", code: "changed_again" } });
      decide(team, "mine");
      await viewResult(team);
      click(team, "merge-accept");
      await wait(team);
      expect(team.texts).toContain("changeErrors.changed_again");
      expect(button(team, "merge-accept")?.disabled).toBe(false);
      click(team, "merge-back");
      expect(team.inputs[team.inputs.length - 1]!.value).toBe("mine text\n");
      expect(team.texts).not.toContain("changeErrors.changed_again");
      expect(button(team, "merge-view-result")?.disabled).toBe(false);
      click(team, "merge-cancel");
      expect(button(team, "merge-view-result")).toBeUndefined();
      expect(sent("team.merge.accept")).toHaveLength(1);
    } finally {
      finish();
    }
  });

  it("lets every file be selected and shows its rows with their status and line counts", async () => {
    try {
      const team = await openMerge();
      expect(team.texts).toContain('changes.summary {"files":2,"skills":2,"added":2,"removed":1}');
      expect(button(team, "merge-file:skills/release-notes/SKILL.md")?.text).toEqual(["M", "SKILL.md", "+1", " ", "−1"]);
      expect(button(team, `merge-file:${WATCH}`)?.text).toEqual(["M", "SKILL.md", "⚠", "+1", " ", "−0"]);
      click(team, "merge-file:skills/release-notes/SKILL.md");
      expect(team.texts).toEqual(expect.arrayContaining(["skills/release-notes/SKILL.md", "merge.autoTag", "-old line", "+new line"]));
      click(team, `merge-file:${WATCH}`);
      expect(team.texts).toEqual(expect.arrayContaining([WATCH, 'merge.toChoose {"count":1}', " before", " after"]));
      // The lines of the conflict are in its panel, so the rows do not draw them a second time.
      expect(team.texts).not.toContain("+server text");
      expect(team.texts).not.toContain(" mine text");
    } finally {
      finish();
    }
  });

  it("says that a file only my copy changed is kept, with my side's name in place of its status", async () => {
    try {
      const team = await openMerge({ "team.merge.prepare": WITH_MINE });
      expect(button(team, "merge-file:skills/watch-pr/notes.md")?.text).toEqual(["merge.mine", "notes.md"]);
      click(team, "merge-file:skills/watch-pr/notes.md");
      expect(team.texts).toContain('merge.kept {"side":"merge.mine"}');
      expect(team.texts).toContain('changes.summary {"files":2,"skills":2,"added":2,"removed":1}');
    } finally {
      finish();
    }
  });

  it("shows a whole-file conflict without status or counts until a side is taken, then the side's name", async () => {
    try {
      const team = await openMerge();
      expect(button(team, `merge-file:${LOGO}`)?.text).toEqual(["icon.png", "⚠"]);
      expect(team.texts).toContain("changes.binaryFile");
      click(team, `merge-take-server:${LOGO}`);
      expect(button(team, `merge-file:${LOGO}`)?.text).toEqual(['merge.server {"version":2}', "icon.png"]);
      click(team, `merge-take-mine:${LOGO}`);
      expect(button(team, `merge-file:${LOGO}`)?.text).toEqual(["merge.mine", "icon.png"]);
    } finally {
      finish();
    }
  });

  it("shows the base, my text, the server text and the result of a conflict in that order", async () => {
    try {
      const team = await openMerge();
      click(team, `merge-file:${WATCH}`);
      const panel = team.texts.slice(team.texts.findIndex((text) => text.startsWith("merge.conflictTitle")));
      const order = ["merge.base", "base text", "merge.mine", "mine text", 'merge.server {"version":2}', "server text", "merge.result", "merge.resultHelp"].map((text) => panel.indexOf(text));
      expect(order).not.toContain(-1);
      expect(order).toEqual([...order].sort((a, b) => a - b));
    } finally {
      finish();
    }
  });

  it("keeps the panel of a conflict whose server part is empty, though the file has no row in the diff", async () => {
    try {
      // The server removed the line that my copy changed: the start text equals my text, so nothing differs from my copy.
      const [watch, ...others] = PREPARED.files;
      const files = [{ ...watch!, conflicts: [{ ...watch!.conflicts[0]!, server: "" }] }, ...others];
      const changes = diffOf(CHANGES.files[0]!);
      const team = await openMerge({ "team.merge.prepare": { ...PREPARED, files, changes } });
      expect(button(team, `merge-file:${WATCH}`)?.text).toEqual(["merge.mine", "SKILL.md", "⚠"]);
      click(team, `merge-file:${WATCH}`);
      expect(team.texts).toEqual(expect.arrayContaining(["merge.base", "base text", "mine text", 'merge.server {"version":2}', "merge.result", 'merge.toChoose {"count":1}']));
      expect(team.texts.some((text) => text.startsWith("merge.conflictTitle"))).toBe(true);
      for (const pick of ["mine", "server", "both"]) expect(button(team, `merge-take-${pick}:${at}`)).toBeDefined();
      // The note about a kept version is only for a file that merged on its own: here the member still chooses.
      expect(team.texts.some((text) => text.startsWith("merge.kept"))).toBe(false);
      click(team, `merge-take-server:${at}`);
      expect(team.inputs[team.inputs.length - 1]!.value).toBe("");
      expect(team.texts.some((text) => text.startsWith("merge.kept"))).toBe(false);
    } finally {
      finish();
    }
  });

  it("marks my text and the server text as changed only when they differ from the base", async () => {
    // Every colour of the test theme is "#111", so the tint of a changed text is that colour with the low opacity.
    const tinted = (view: View) => view.styles.filter((style) => Object.keys(style).join() === "backgroundColor" && style.backgroundColor === "#11126").length;
    try {
      const team = await openMerge();
      click(team, `merge-file:${WATCH}`);
      expect(tinted(team)).toBe(2);
      click(team, "merge-cancel");
      const [watch, ...others] = PREPARED.files;
      const files = [{ ...watch!, conflicts: [{ ...watch!.conflicts[0]!, base: "server text\n" }] }, ...others];
      const same = await openMerge({ "team.merge.prepare": { ...PREPARED, files } });
      click(same, `merge-file:${WATCH}`);
      expect(tinted(same)).toBe(1);
    } finally {
      finish();
    }
  });

  it("says so when the base of a conflict is empty", async () => {
    try {
      const [watch, ...others] = PREPARED.files;
      const team = await openMerge({ "team.merge.prepare": { ...PREPARED, files: [{ ...watch!, conflicts: [{ ...watch!.conflicts[0]!, base: "" }] }, ...others] } });
      click(team, `merge-file:${WATCH}`);
      expect(team.texts).toContain("merge.baseEmpty");
    } finally {
      finish();
    }
  });

  it("opens the result only after each part has a button or an edit, and says what is missing", async () => {
    try {
      const team = await openMerge();
      expect(team.texts).toContain("merge.pickFirst");
      click(team, `merge-take-mine:${LOGO}`);
      expect(button(team, "merge-view-result")?.disabled).toBe(true);
      click(team, `merge-file:${WATCH}`);
      team.inputs[team.inputs.length - 1]!.onChangeText("by hand\n");
      team.rerender();
      expect(button(team, "merge-view-result")?.disabled).toBe(false);
      expect(team.texts).not.toContain("merge.pickFirst");
    } finally {
      finish();
    }
  });

  /** The merge with three conflict parts in one file. */
  const [watched, ...rest] = PREPARED.files;
  const THREE = {
    ...PREPARED,
    files: [{ ...watched!, conflicts: [19, 30, 41].map((line, index) => ({ ...watched!.conflicts[0]!, index, line })) }, ...rest],
  };
  /** For each conflict panel in view, whether its title carries the open mark. */
  const marked = (view: View) => view.texts.flatMap((text, i) => (text.startsWith("merge.conflictTitle") ? [view.texts[i - 1] === "⚠ "] : []));
  const tags = (view: View) => view.texts.filter((text) => text.startsWith("merge.toChoose") || text === "merge.autoTag");
  const rowMarked = (view: View, path: string) => button(view, `merge-file:${path}`)!.text.includes("⚠");

  it("counts and marks only the open parts of a file, and shows no tag once all are decided", async () => {
    try {
      const team = await openMerge({ "team.merge.prepare": THREE });
      click(team, `merge-file:${WATCH}`);
      expect(tags(team)).toEqual(['merge.toChoose {"count":3}']);
      expect(marked(team)).toEqual([true, true, true]);
      click(team, `merge-take-mine:${WATCH}\u00001`);
      expect(tags(team)).toEqual(['merge.toChoose {"count":2}']);
      expect(marked(team)).toEqual([true, false, true]);
      expect(rowMarked(team, WATCH)).toBe(true);
      // The result boxes of the three parts are the last three inputs: this is the box of the first part.
      team.inputs[team.inputs.length - 3]!.onChangeText("by hand\n");
      team.rerender();
      expect(tags(team)).toEqual(['merge.toChoose {"count":1}']);
      expect(marked(team)).toEqual([false, false, true]);
      click(team, `merge-take-both:${WATCH}\u00002`);
      expect(tags(team)).toEqual([]);
      expect(marked(team)).toEqual([false, false, false]);
      expect(rowMarked(team, WATCH)).toBe(false);
      // The counts line still counts the files that had a conflict.
      expect(team.texts.join("\n")).toContain('merge.needMany {"count":2}');
    } finally {
      finish();
    }
  });

  it("drops the mark and the tag of a whole-file conflict once a side is taken", async () => {
    try {
      const team = await openMerge();
      expect(tags(team)).toEqual(['merge.toChoose {"count":1}']);
      expect(rowMarked(team, LOGO)).toBe(true);
      click(team, `merge-take-server:${LOGO}`);
      expect(tags(team)).toEqual([]);
      expect(rowMarked(team, LOGO)).toBe(false);
      expect(rowMarked(team, WATCH)).toBe(true);
    } finally {
      finish();
    }
  });

  it("keeps the counts and the marks of the current choices after the way back and after a refused accept", async () => {
    try {
      const team = await openMerge({ "team.merge.prepare": THREE, "team.merge.accept": { state: "error", code: "changed_again" } });
      click(team, `merge-take-server:${LOGO}`);
      click(team, `merge-file:${WATCH}`);
      for (const index of [0, 1, 2]) click(team, `merge-take-mine:${WATCH}\u0000${index}`);
      await viewResult(team);
      click(team, "merge-accept");
      await wait(team);
      expect(team.texts).toContain("changeErrors.changed_again");
      click(team, "merge-back");
      expect(tags(team)).toEqual([]);
      expect(marked(team)).toEqual([false, false, false]);
      expect(rowMarked(team, WATCH)).toBe(false);
      expect(rowMarked(team, LOGO)).toBe(false);
    } finally {
      finish();
    }
  });

  it("shows the result from the preview route before anything is accepted", async () => {
    try {
      queryCalls.length = 0;
      const team = await openMerge();
      decide(team);
      await viewResult(team);
      expect(sent("team.merge.preview")).toHaveLength(1);
      expect(sent("team.merge.accept")).toEqual([]);
      expect(queryCalls).not.toContain("invalidate:skill-hub");
      expect(team.texts).toContain('merge.notWritten {"side":"merge.mine"}');
      expect(team.texts).toContain("+previewed");
      click(team, "merge-accept");
      await wait(team);
      expect(sent("team.merge.accept")).toEqual(sent("team.merge.preview"));
      expect(queryCalls).toContain("invalidate:skill-hub");
    } finally {
      finish();
    }
  });

  it("keeps the texts, the taken sides and the decisions on the way back from the result", async () => {
    try {
      const team = await openMerge();
      decide(team, "server");
      await viewResult(team);
      click(team, "merge-back");
      expect(team.inputs[team.inputs.length - 1]!.value).toBe("server text\n");
      expect(button(team, `merge-file:${LOGO}`)?.text).toEqual(['merge.server {"version":2}', "icon.png"]);
      expect(button(team, "merge-view-result")?.disabled).toBe(false);
    } finally {
      finish();
    }
  });

  it("shows why the preview was refused on the result page and keeps the choices", async () => {
    try {
      const team = await openMerge({ "team.merge.preview": { state: "error", code: "too_large", paths: ["skills/watch-pr/SKILL.md"] } });
      decide(team);
      await viewResult(team);
      expect(team.texts).toEqual(expect.arrayContaining(["changeErrors.too_large", " skills/watch-pr/SKILL.md"]));
      expect(button(team, "merge-accept")?.disabled).toBe(true);
      click(team, "merge-back");
      expect(button(team, "merge-view-result")?.disabled).toBe(false);
    } finally {
      finish();
    }
  });

  it("drops the preview answer for choices that are no longer on screen", async () => {
    try {
      const preview = held();
      const team = await openMerge({ "team.merge.preview": preview.answer });
      decide(team);
      click(team, "merge-view-result");
      expect(button(team, "merge-accept")?.disabled).toBe(true);
      click(team, "merge-back");
      team.inputs[team.inputs.length - 1]!.onChangeText("edited\n");
      team.rerender();
      preview.release[0]!(previewOf("stale"));
      await wait(team);
      // Still the merge view, with the edit.
      expect(team.inputs[team.inputs.length - 1]!.value).toBe("edited\n");
      expect(team.texts).not.toContain("+stale");

      click(team, "merge-view-result");
      click(team, "merge-back");
      team.inputs[team.inputs.length - 1]!.onChangeText("edited again\n");
      team.rerender();
      click(team, "merge-view-result");
      preview.release[2]!(previewOf("newest"));
      await wait(team);
      preview.release[1]!(previewOf("older"));
      await wait(team);
      expect(team.texts).toContain("+newest");
      expect(team.texts).not.toContain("+older");
      click(team, "merge-accept");
      await wait(team);
      expect(sent("team.merge.accept")).toEqual([sent("team.merge.preview")[2]]);
      expect(sent("team.merge.accept")).toMatchObject([{ results: [{ text: "edited again\n" }] }]);
    } finally {
      finish();
    }
  });

  const styles = new Proxy({}, { get: () => ({}) }) as Parameters<typeof MergeDialog>[0]["styles"];
  const TARGET = { teamId: "team-1", name: "alpha-plugin" };
  const dialog = async (answers: Record<string, unknown>) => {
    rescanHandler = async (input, name) => {
      calls.push([name, input]);
      const given = name && name in answers ? answers[name] : name === "team.merge.prepare" ? PREPARED : name === "team.merge.preview" ? previewOf("previewed") : { state: "ok" };
      return typeof given === "function" ? given(input) : given;
    };
    const onClose = vi.fn();
    const onAccepted = vi.fn();
    const node = (target: typeof TARGET | null) => createElement(MergeDialog, { target, styles, onClose, onAccepted });
    const view = renderSurface(node(TARGET));
    await wait(view);
    const show = (target: typeof TARGET | null) => view.rerender(node(target));
    return { view, show, onClose, onAccepted };
  };

  it("shows nothing when the preview answers after the dialog closed", async () => {
    try {
      const preview = held();
      const { view, show } = await dialog({ "team.merge.preview": preview.answer });
      decide(view);
      click(view, "merge-view-result");
      show(null);
      preview.release[0]!(previewOf("late"));
      await wait(view);
      expect(view.texts).toEqual([]);
      // Opened again, it starts from the merge view with nothing decided.
      show(TARGET);
      await wait(view);
      expect(button(view, "merge-view-result")?.disabled).toBe(true);
      expect(view.texts).not.toContain("+late");
    } finally {
      finish();
    }
  });

  it("does not let a prepare answer for an earlier target replace the newer merge", async () => {
    try {
      const prepare = held();
      const { view, show } = await dialog({ "team.merge.prepare": prepare.answer });
      show(null);
      show({ teamId: "team-1", name: "other-plugin" });
      view.rerender();
      prepare.release[1]!({ ...PREPARED, serverVersion: 9 });
      await wait(view);
      prepare.release[0]!(PREPARED);
      await wait(view);
      expect(view.texts).toContain('merge.takeServer {"version":9}');
      expect(shownText(view)).not.toContain('"version":2');
    } finally {
      finish();
    }
  });

  it("neither refreshes the hub nor shows anything when accept answers after the dialog is gone", async () => {
    try {
      const accept = held();
      const { view, show, onClose, onAccepted } = await dialog({ "team.merge.accept": accept.answer });
      decide(view);
      await viewResult(view);
      click(view, "merge-accept");
      modal.askToClose();
      expect(onClose).not.toHaveBeenCalled();
      show(null);
      accept.release[0]!({ state: "ok" });
      await wait(view);
      expect(onAccepted).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      expect(view.texts).toEqual([]);
    } finally {
      finish();
    }
  });
});

const changeFile = (path: string, skill: string) => ({ path, skill, status: "M" as const, added: 1, removed: 0, binary: false, hunks: [] });
const CHANGE_SET = {
  baseVersion: 1,
  files: [changeFile("skills/watch-pr/SKILL.md", "watch-pr"), changeFile("skills/release-notes/SKILL.md", "release-notes")],
  totals: { files: 2, skills: 2, added: 2, removed: 0 },
};

describe("SkillHubScreen admin review of a change request", () => {
  const ID = "tcreq-AbCdEf123456";
  const request = (extra: Partial<HubRequest> = {}): HubRequest => ({
    requestId: ID, teamId: "team-1", name: "alpha-plugin", description: "d", fileCount: 2, totalBytes: 1, submittedBy: "usr-ann", submittedAtMs: NOW, status: "pending", baseVersion: 2, note: "watch-pr waits longer", ...extra,
  });
  const teamTab = () => renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "team" } } as unknown as PluginScreenProps));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const calls: Array<[string | undefined, unknown]> = [];
  const open = async (row: HubRequest, answer: unknown = { state: "ok" }) => {
    (hub as { requests?: unknown }).requests = { review: [row], mine: [] };
    rescanHandler = async (input, name) => {
      calls.push([name, input]);
      return name === "team.changes" ? { state: "ok", changes: CHANGE_SET } : answer;
    };
    const team = teamTab();
    team.press.find((item) => item.testID === `hub-request-open:${ID}`)?.onPress?.();
    team.rerender();
    await settle();
    team.rerender();
    return team;
  };
  const finish = () => {
    (hub as { requests?: unknown }).requests = undefined;
    rescanHandler = async () => ({ state: "signed_out" });
    calls.length = 0;
    queryCalls.length = 0;
  };

  it("opens from a queue row with the note, the base version marked current, the files and the next version", async () => {
    try {
      const team = await open(request());
      const text = team.texts.join("\n");
      expect(text).toContain('review.basedOnCurrent {"version":2,"time":');
      expect(text).toContain('review.note {"note":"watch-pr waits longer"}');
      expect(text).toContain('review.approve {"version":3}');
      expect(team.press.some((item) => item.testID === "review-reject")).toBe(true);
      expect(team.press.map((item) => item.testID)).toContain("change-file:skills/watch-pr/SKILL.md");
      expect(calls.filter(([name]) => name === "team.changes")).toEqual([["team.changes", { source: "request", requestId: ID }]]);
      // The row buttons stay as they were.
      expect(team.press.some((item) => item.testID === `hub-request-approve:${ID}`)).toBe(true);
    } finally {
      finish();
    }
  });

  it("leaves out current when a newer version came out since the request was built", async () => {
    try {
      const text = (await open(request({ baseVersion: 1 }))).texts.join("\n");
      expect(text).toContain('review.basedOn {"version":1,"time":');
      expect(text).not.toContain("review.basedOnCurrent");
      expect(text).toContain('review.approve {"version":3}');
    } finally {
      finish();
    }
  });

  it("approves with the request id, closes, and reloads the hub, also for the admin's own request", async () => {
    try {
      const team = await open(request({ submittedBy: "ada" }));
      team.press.find((item) => item.testID === "review-approve")?.onPress?.();
      await settle();
      team.rerender();
      expect(calls.filter(([name]) => name === "team.request")).toEqual([["team.request", { action: "approve", requestId: ID }]]);
      expect(queryCalls).toContain("invalidate:skill-hub");
      expect(team.press.some((item) => item.testID === "review-approve")).toBe(false);
    } finally {
      finish();
    }
  });

  it("rejects with the typed reason after a confirmation, and sends nothing before it", async () => {
    try {
      const team = await open(request());
      team.press.find((item) => item.testID === "review-reject")?.onPress?.();
      team.rerender();
      expect(calls.some(([name]) => name === "team.request")).toBe(false);
      team.inputs.find((input) => input.placeholder === "hub.requests.reasonPlaceholder")?.onChangeText("still used");
      team.rerender();
      team.press.find((item) => item.testID === "review-reject-confirm")?.onPress?.();
      await settle();
      team.rerender();
      expect(calls.filter(([name]) => name === "team.request")).toEqual([["team.request", { action: "reject", requestId: ID, reason: "still used" }]]);
      expect(team.press.some((item) => item.testID === "review-reject-confirm")).toBe(false);
    } finally {
      finish();
    }
  });

  it("keeps a reason typed in another row when the dialog rejects its own request", async () => {
    try {
      const other = request({ requestId: "tcreq-ZzYyXx987654", name: "beta-plugin" });
      const team = await open(request());
      (hub as { requests?: unknown }).requests = { review: [request(), other], mine: [] };
      team.rerender();
      team.press.find((item) => item.testID === `hub-request-reject:${other.requestId}`)?.onPress?.();
      team.rerender();
      team.inputs.find((input) => input.placeholder === "hub.requests.reasonPlaceholder")?.onChangeText("typed elsewhere");
      team.rerender();
      team.press.find((item) => item.testID === "review-reject")?.onPress?.();
      team.rerender();
      team.press.find((item) => item.testID === "review-reject-confirm")?.onPress?.();
      await settle();
      team.rerender();
      expect(team.inputs.find((input) => input.placeholder === "hub.requests.reasonPlaceholder")?.value).toBe("typed elsewhere");
    } finally {
      finish();
    }
  });

  it("keeps the dialog open and says why when Core refuses", async () => {
    try {
      const team = await open(request(), { state: "error", code: "request_stale" });
      team.press.find((item) => item.testID === "review-approve")?.onPress?.();
      await settle();
      team.rerender();
      expect(team.texts).toContain("requestErrors.request_stale");
      expect(team.press.some((item) => item.testID === "review-approve")).toBe(true);
    } finally {
      finish();
    }
  });
});

describe("SkillHubScreen update notice and version history", () => {
  const teamTab = () => renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "team" } } as unknown as PluginScreenProps));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const item = hub.catalog[0] as { note?: string };
  const withManaged = (managed: Record<string, unknown>, note: string | undefined, run: () => void) => {
    const saved = hub.managed;
    (hub as { managed: unknown }).managed = [{ kind: "plugin", name: "alpha-plugin", teamId: "team-1", version: 2, ...managed }];
    item.note = note;
    try {
      run();
    } finally {
      (hub as { managed: unknown }).managed = saved;
      delete item.note;
    }
  };

  it("shows the notice with the note for an unchanged copy that was updated, until a newer version replaces it", () => {
    withManaged({ updatedFrom: 1 }, "why it changed", () => {
      const text = teamTab().texts.join("\n");
      expect(text).toContain('history.notice {"version":2,"by":"ada","time":');
      expect(text).toContain('"note":"why it changed"');
    });
    withManaged({ updatedFrom: 1 }, undefined, () => expect(teamTab().texts.join("\n")).toContain("history.noticeNoNote"));
  });

  it("shows no notice without updatedFrom, or when the copy is older than the catalog", () => {
    withManaged({}, "why", () => expect(teamTab().texts.join("\n")).not.toContain("history.notice"));
    withManaged({ version: 1, updatedFrom: 0 }, "why", () => expect(teamTab().texts.join("\n")).not.toContain("history.notice"));
  });

  const version = (n: number, extra: Record<string, unknown> = {}) => ({
    version: n, updatedBy: `usr-${n}`, approvedBy: "usr-9x1a", atMs: n * 1000, note: `note ${n}`, fileCount: n, skills: ["watch-pr"], baseline: false, first: false, ...extra,
  });
  const calls: Array<[string | undefined, unknown]> = [];
  const openHistory = async (versions: unknown[]) => {
    rescanHandler = async (input, name) => {
      calls.push([name, input]);
      if (name === "team.history") return { state: "ok", versions };
      return name === "team.changes" ? { state: "ok", changes: CHANGE_SET } : { state: "signed_out" };
    };
    const team = teamTab();
    team.press.find((hit) => hit.testID === "hub-history:item-1")?.onPress?.();
    team.rerender();
    await settle();
    team.rerender();
    await settle();
    team.rerender();
    return team;
  };
  const finish = () => {
    rescanHandler = async () => ({ state: "signed_out" });
    calls.length = 0;
  };
  const listed = (team: ReturnType<typeof teamTab>) => team.press.map((hit) => hit.testID).filter((id) => id?.startsWith("history-version:"));

  it("gives a member the History button, lists versions newest first, and opens the newest", async () => {
    try {
      const team = await openHistory([version(3), version(2, { skills: ["watch-pr", "release-notes"] }), version(1, { first: true })]);
      expect(listed(team)).toEqual(["history-version:3", "history-version:2", "history-version:1"]);
      const text = team.texts.join("\n");
      expect(text).toContain('history.rowFiles {"by":"usr-2","count":2}');
      expect(text).toContain('history.rowFirst {"by":"usr-1"}');
      expect(text).toContain('history.selected {"version":3,"by":"usr-3","approver":"usr-9x1a"}');
      expect(calls.filter(([name]) => name === "team.history")).toEqual([["team.history", { teamId: "team-1", name: "alpha-plugin" }]]);
      expect(calls.filter(([name]) => name === "team.changes")).toEqual([["team.changes", { source: "version", teamId: "team-1", name: "alpha-plugin", version: 3 }]]);
    } finally {
      finish();
    }
  });

  it("opens the version that was picked, and says earlier versions are not kept for the baseline row", async () => {
    try {
      const team = await openHistory([version(3), version(2, { baseline: true, approvedBy: "", skills: [], fileCount: 9 })]);
      team.press.find((hit) => hit.testID === "history-version:2")?.onPress?.();
      team.rerender();
      await settle();
      team.rerender();
      const text = team.texts.join("\n");
      expect(text).toContain('history.selectedNoApprover {"version":2,"by":"usr-2"}');
      expect(text).toContain("history.baseline");
      expect(calls.filter(([name]) => name === "team.changes").map(([, input]) => (input as { version: number }).version)).toEqual([3]);
    } finally {
      finish();
    }
  });

  it("lists only the versions that touch the chosen skill and passes the skill to the viewer", async () => {
    try {
      const team = await openHistory([version(3), version(2, { skills: ["watch-pr", "release-notes"] }), version(1, { first: true })]);
      const select = team.selects.find((hit) => hit.label === "history.skillLabel");
      expect(team.texts).toContain("release-notes");
      select?.onValueChange?.("release-notes");
      team.rerender();
      await settle();
      team.rerender();
      expect(listed(team)).toEqual(["history-version:2"]);
      const files = team.press.map((hit) => hit.testID).filter((id) => id?.startsWith("change-file:"));
      expect(files).toEqual(["change-file:skills/release-notes/SKILL.md"]);
    } finally {
      finish();
    }
  });
});

describe("the synced skills of a person in the Skill part", () => {
  const folder = (over: Partial<SyncedFolder> = {}): SyncedFolder => ({
    machine_id: "this-install",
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
  const stoppedItem = item({
    skill_id: "skl-old", name: null, version: null, stopped: { by: "u-admin", at_ms: 1 },
    folders: [folder({ relative_path: "old-notes/SKILL.md" })],
  });
  const people = (isAdmin: boolean): SyncedPeople => ({
    state: "connected",
    self: { userId: "u-an", username: "An" },
    teams: [{ teamId: "T1", name: "Một", isAdmin, members: isAdmin ? [{ userId: "u-an", username: "An" }, { userId: "u-binh", username: "Bình" }] : [] }],
  });
  const listOf = (teams: { teamId: string; name: string; isAdmin: boolean; items?: SyncedItem[]; error?: "refused" | "unavailable" }[], over: object = {}): SyncedList => ({
    state: "connected", machineId: "this-install", teams, toSync: [], stopped: [], ...over,
  });
  const one = (isAdmin: boolean, items: SyncedItem[]) => listOf([{ teamId: "T1", name: "Một", isAdmin, items }]);
  const open = (tab = "skills") => renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab } } as unknown as PluginScreenProps));
  const person = (rendered: ReturnType<typeof open>) => rendered.selects.find((hit) => hit.label === "synced.person")!;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  /** One press of an admin button; the delete button is confirmed in its dialog. */
  const press = (rendered: ReturnType<typeof open>, action: "stop" | "allow") => {
    rendered.press.find((hit) => hit.testID?.startsWith(`synced-${action}:`))!.onPress?.();
    if (action === "allow") return;
    rendered.rerender();
    rendered.press.find((hit) => hit.testID === "synced-confirm-stop")!.onPress?.();
  };
  const useLanguage = (messages: object) => {
    translation.current = (key, vars = {}) => {
      const text = key.split(".").reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], messages);
      return typeof text === "string" ? text.replace(/{{(\w+)}}/g, (_match, name: string) => String(vars[name])) : key;
    };
  };
  const useVietnamese = () => useLanguage(vietnamese);

  afterEach(() => {
    queryCalls.length = 0;
    syncedPeople = undefined;
    syncedLists = {};
    syncedError = false;
    translation.current = null;
    rescanHandler = async () => ({ state: "signed_out" });
  });

  it("gives an admin a select of the members, and the heading and intro name the chosen person", () => {
    syncedPeople = people(true);
    syncedLists = { "u-an": one(true, []), "u-binh": one(true, []) };
    const rendered = open();
    expect(person(rendered)).toMatchObject({ disabled: false, value: "u-an" });
    expect(person(rendered).options.map((option) => option.label)).toEqual(["An", "Bình"]);
    expect(rendered.texts).toContain("synced.adminHint");
    expect(rendered.texts).toContain('synced.title {"person":"An"}');
    person(rendered).onValueChange?.("u-binh");
    rendered.rerender();
    expect(rendered.texts).toContain('synced.title {"person":"Bình"}');
    expect(rendered.texts).toContain("synced.intro synced.introAdmin");
    expect(rendered.texts).toContain("synced.empty");
  });

  it("gives a member a disabled select with their own name, no admin sentence and no button", () => {
    syncedPeople = people(false);
    syncedLists = { "u-an": one(false, [item(), stoppedItem]) };
    const rendered = open();
    expect(person(rendered)).toMatchObject({ disabled: true, value: "u-an" });
    expect(person(rendered).options.map((option) => option.label)).toEqual(["An"]);
    expect(rendered.texts).toContain("synced.memberHint");
    expect(rendered.texts).toContain("synced.adminOnly");
    expect(rendered.texts).toContain("synced.intro");
    expect(rendered.texts.join("\n")).not.toContain("synced.introAdmin");
    expect(rendered.press.filter((hit) => hit.testID?.startsWith("synced-stop") || hit.testID?.startsWith("synced-allow"))).toEqual([]);
  });

  it("draws one row for each machine with its name, version and state", () => {
    syncedPeople = people(false);
    syncedLists = {
      "u-an": one(false, [
        item({ folders: [folder({ reason: { code: "secret_found", path: "examples/run.sh" } })] }),
        item({ skill_id: "skl-2", name: "perf-trace", version: 3, folders: [
          folder({ machine_id: "bbbbbb-2222", harness: "codex", machine_name: "WIN-07", folder_hashes: ["h1"], synced_version: 1, synced_at_ms: new Date(2026, 11, 18, 10).getTime() }),
          folder({ machine_id: "cccccc-3333", folder_hashes: ["h1", "h2"], synced_version: 3 }),
        ] }),
        stoppedItem,
      ]),
    };
    const texts = open().texts;
    for (const head of ["synced.skill", "synced.machine", "synced.server", "synced.local"]) expect(texts).toContain(head);
    expect(texts).toContain("synced.thisMachine · hub.harness.claude");
    expect(texts).toContain("WIN-07 · hub.harness.codex");
    expect(texts).toContain('synced.machineName {"name":"cccccc"} · hub.harness.claude');
    // The folder of WIN-07 is behind, so its row shows the version that the server has now.
    expect(texts).not.toContain('synced.versionDate {"n":1,"date":"18/12"}');
    expect(texts.filter((text) => text === 'synced.version {"n":3}')).toHaveLength(2);
    expect(texts).toContain("synced.removed");
    expect(texts).toContain('synced.reason.secret_found_path {"path":"examples/run.sh"}');
    expect(texts).toContain('synced.state.old {"machine":"synced.machineName {\\"name\\":\\"WIN-07\\"}","n":1}');
    expect(texts).toContain("synced.state.same");
    expect(texts).toContain("synced.state.stopped");
    expect(texts).toContain("old-notes");
  });

  it("calls this install this machine also when the server has a name for it", () => {
    useVietnamese();
    syncedPeople = people(false);
    syncedLists = {
      "u-an": one(false, [
        item({
          version: 2,
          folders: [
            folder({ machine_name: "MBP-02", folder_hashes: ["h1"], synced_version: 1 }),
            folder({ machine_id: "other", machine_name: "WIN-07", folder_hashes: ["h1", "h2"], synced_version: 2 }),
          ],
        }),
      ]),
    };
    const texts = open().texts;
    expect(texts).toContain("Máy này · Claude Code");
    expect(texts).toContain("Máy này đang dùng bản cũ (bản 1)");
    expect(texts.join("\n")).not.toContain("MBP-02");
  });

  it("says under the select that a team could not be read, and keeps the other teams", () => {
    useVietnamese();
    syncedPeople = {
      state: "connected",
      self: { userId: "u-an", username: "An" },
      teams: [{ teamId: "T1", name: "Một", isAdmin: false, members: [], failed: true }],
    };
    syncedLists = { "u-an": one(false, [item()]) };
    const texts = open().texts;
    expect(texts).toContain("Không đọc được danh sách skill đồng bộ. Hãy thử lại.");
    expect(texts).toContain("deploy-notes");
  });

  it("shows the dash and the deleted name for a removed copy with no folder", () => {
    syncedPeople = people(true);
    syncedLists = { "u-an": one(true, [item({ skill_id: "gone", name: null, version: null, stopped: { by: "a", at_ms: 1 }, folders: [] })]) };
    const rendered = open();
    expect(rendered.texts).toContain("synced.deletedName");
    expect(rendered.texts).toContain("hub.dash");
    expect(rendered.press.some((hit) => hit.testID === "synced-allow:T1:gone")).toBe(true);
  });

  it("names the team in the heading only when there are two or more sections", () => {
    syncedPeople = people(false);
    syncedLists = { "u-an": listOf([{ teamId: "T1", name: "Một", isAdmin: false, items: [] }]) };
    expect(open().texts).toContain('synced.title {"person":"An"}');
    syncedLists = { "u-an": listOf([{ teamId: "T1", name: "Một", isAdmin: false, items: [] }, { teamId: "T2", name: "Hai", isAdmin: false, items: [] }]) };
    const texts = open().texts;
    expect(texts).toContain('synced.title {"person":"An"} · Một');
    expect(texts).toContain('synced.title {"person":"An"} · Hai');
  });

  it("says when it loads and when the list cannot be read", () => {
    syncedPeople = people(false);
    expect(open().texts).toContain("synced.loading");
    syncedLists = { "u-an": listOf([{ teamId: "T1", name: "Một", isAdmin: false, error: "unavailable" }]) };
    expect(open().texts).toContain("synced.readFailed");
    syncedLists = { "u-an": listOf([{ teamId: "T1", name: "Một", isAdmin: false, error: "refused" }]) };
    expect(open().texts).toContain("synced.readFailed");
    expect(open().texts).not.toContain("synced.notAdmin");
    syncedLists = { "u-an": listOf([], { failed: true }) };
    expect(open().texts).toContain("synced.readFailed");
    syncedLists = {};
    syncedError = true;
    expect(open().texts).toContain("synced.readFailed");
  });

  it("asks the server to remove a copy, holds the button while it runs, and reads the list again", async () => {
    syncedPeople = people(true);
    syncedLists = { "u-an": one(true, [item()]) };
    let answer: (value: unknown) => void = () => {};
    const calls: unknown[] = [];
    rescanHandler = async (input, name) => {
      calls.push([name, input]);
      return new Promise((resolve) => (answer = resolve));
    };
    const rendered = open();
    const button = () => rendered.press.find((hit) => hit.testID === "synced-stop:T1:skl-1")!;
    expect(button().label).toBe("synced.stop");
    queryCalls.length = 0;
    button().onPress?.();
    rendered.rerender();
    expect(calls).toEqual([]);
    const confirm = rendered.press.find((hit) => hit.testID === "synced-confirm-stop")!;
    confirm.onPress?.();
    confirm.onPress?.();
    rendered.rerender();
    expect(button().disabled).toBe(true);
    expect(rendered.press.find((hit) => hit.testID === "synced-confirm-stop")).toBeUndefined();
    button().onPress?.();
    rendered.rerender();
    rendered.press.find((hit) => hit.testID === "synced-confirm-stop")?.onPress?.();
    expect(calls).toEqual([["skills.synced.stop", { teamId: "T1", skillId: "skl-1" }]]);
    answer({ ok: true });
    await settle();
    rendered.rerender();
    expect(queryCalls).toContain("invalidate:skill-hub");
    expect(button().disabled).toBe(false);
  });

  it.each([
    ["stop", { ok: false, reason: "failed" }, "synced.stopFailed"],
    ["stop", { ok: false, reason: "shared_copy" }, "synced.stopFailed"],
    ["allow", { ok: false, reason: "not_found" }, "synced.allowFailed"],
    ["allow", { ok: false, reason: "not_admin" }, "synced.notAdmin"],
    ["stop", { ok: false, reason: "not_admin" }, "synced.notAdmin"],
  ] as const)("says why %s did not work (%o)", async (action, result, text) => {
    syncedPeople = people(true);
    syncedLists = { "u-an": one(true, action === "stop" ? [item()] : [stoppedItem]) };
    rescanHandler = async () => result;
    const rendered = open();
    press(rendered, action);
    await settle();
    rendered.rerender();
    expect(rendered.texts).toContain(text);
  });

  it("shows only its own text when the call itself fails", async () => {
    syncedPeople = people(true);
    syncedLists = { "u-an": one(true, [item()]) };
    rescanHandler = async () => {
      throw new Error("server-detail-marker");
    };
    const rendered = open();
    press(rendered, "stop");
    await settle();
    rendered.rerender();
    expect(rendered.texts).toContain("synced.stopFailed");
    expect(rendered.texts.join("\n")).not.toContain("server-detail-marker");
  });

  it("shows the card of a removed copy in the Inbox of its owner, also from another tab", () => {
    syncedPeople = people(true);
    syncedLists = { "u-an": one(true, [stoppedItem]), "u-binh": one(true, []) };
    const home = open("home");
    home.press.find((hit) => hit.label === "hub.inbox")?.onPress?.();
    home.rerender();
    expect(home.texts).toContain("synced.inboxTag");
    expect(home.texts).toContain("synced.inboxBody");
    expect(home.texts).toContain("old-notes");
    home.press.find((hit) => hit.testID === "inbox-filter-action")?.onPress?.();
    home.rerender();
    expect(home.texts).toContain("synced.inboxTag");
  });

  it("shows the card of a folder that this machine knows is stopped, also when the teams cannot be read", () => {
    syncedPeople = { state: "failed", self: { userId: "u-an", username: "An" } };
    syncedLists = { "u-an": listOf([], { failed: true, stopped: [{ teamId: "T1", harness: "claude", rootKind: "claude_user", relativePath: "old-notes/SKILL.md" }] }) };
    const rendered = open();
    expect(rendered.texts).toContain("synced.readFailed");
    rendered.press.find((hit) => hit.label === "hub.inbox")?.onPress?.();
    rendered.rerender();
    expect(rendered.texts).toContain("synced.inboxTag");
    expect(rendered.texts).toContain("old-notes");
  });

  it("does not put the copies of another person in the Inbox", () => {
    syncedPeople = people(true);
    syncedLists = { "u-an": one(true, []), "u-binh": one(true, [stoppedItem]) };
    const rendered = open();
    person(rendered).onValueChange?.("u-binh");
    rendered.rerender();
    rendered.press.find((hit) => hit.label === "hub.inbox")?.onPress?.();
    rendered.rerender();
    expect(rendered.texts).not.toContain("synced.inboxTag");
  });

  it("hides the cards of this machine while another person is chosen, and shows them again for the person", () => {
    syncedPeople = people(true);
    syncedLists = { "u-an": one(true, []), "u-binh": one(true, []) };
    const rendered = open();
    const local = () => ({
      search: rendered.inputs.some((input) => input.placeholder === "hub.searchSkills"),
      source: rendered.selects.some((hit) => hit.label === "hub.sourceLabel"),
      card: rendered.press.some((hit) => hit.testID === "hub-skill-row-alpha-skill"),
      lead: rendered.texts.includes("hub.myLead"),
      plugins: rendered.texts.includes("hub.pluginsTitle"),
    });
    const shown = local();
    expect(Object.values(shown)).not.toContain(false);
    person(rendered).onValueChange?.("u-binh");
    rendered.rerender();
    expect(Object.values(local())).not.toContain(true);
    expect(person(rendered).value).toBe("u-binh");
    expect(rendered.texts).toContain('synced.title {"person":"Bình"}');
    person(rendered).onValueChange?.("u-an");
    rendered.rerender();
    expect(local()).toEqual(shown);
  });

  it("asks before it deletes a copy, and Huỷ sends nothing", async () => {
    useVietnamese();
    syncedPeople = people(true);
    syncedLists = { "u-an": one(true, [item()]) };
    const calls: unknown[] = [];
    rescanHandler = async (input, name) => {
      calls.push([name, input]);
      return { ok: true };
    };
    const rendered = renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "skills" } } as unknown as PluginScreenProps));
    const ask = () => rendered.press.find((hit) => hit.testID === "synced-stop:T1:skl-1")!.onPress?.();
    const question = "Xoá bản trên server của deploy-notes? File trên máy không đổi. Bản trên server, lịch sử phiên bản và gợi ý của skill này bị xoá.";
    ask();
    rendered.rerender();
    expect(rendered.texts).toContain(question);
    const cancel = rendered.press.find((hit) => hit.testID === "synced-confirm-cancel")!;
    expect(cancel.label).toBe("Huỷ");
    cancel.onPress?.();
    rendered.rerender();
    expect(rendered.texts).not.toContain(question);
    expect(calls).toEqual([]);
    ask();
    rendered.rerender();
    const confirm = rendered.press.find((hit) => hit.testID === "synced-confirm-stop")!;
    expect(confirm.label).toBe("Xoá");
    confirm.onPress?.();
    await settle();
    expect(calls).toEqual([["skills.synced.stop", { teamId: "T1", skillId: "skl-1" }]]);
  });

  it("names a removed copy with no folder and lets an admin allow it again by its skill", async () => {
    syncedPeople = people(true);
    syncedLists = { "u-an": one(true, [item({ skill_id: "gone", name: null, version: null, stopped: { by: "a", at_ms: 1 }, folders: [] })]) };
    const calls: unknown[] = [];
    rescanHandler = async (input, name) => {
      calls.push([name, input]);
      return { ok: true };
    };
    const rendered = open();
    press(rendered, "allow");
    await settle();
    expect(calls).toEqual([["skills.synced.allow", { teamId: "T1", skillId: "gone" }]]);
  });

  it.each([
    ["while the list loads", undefined, "Đang tải…"],
    ["after an outage", { teamId: "T1", name: "Một", isAdmin: false, error: "unavailable" as const }, "Không đọc được danh sách skill đồng bộ. Hãy thử lại."],
    ["after a refused read of the person's own list", { teamId: "T1", name: "Một", isAdmin: false, error: "refused" as const }, "Không đọc được danh sách skill đồng bộ. Hãy thử lại."],
  ])("writes its own text %s", (_name, team, text) => {
    useVietnamese();
    syncedPeople = people(false);
    syncedLists = team ? { "u-an": listOf([team]) } : {};
    expect(open().texts).toContain(text);
  });

  it.each([
    ["that one team refuses", listOf([{ teamId: "T1", name: "Một", isAdmin: true, error: "refused" }])],
    ["that no team allows", { state: "refused" } as SyncedList],
  ])("writes the not-admin text after an admin's read of another person %s", (_name, list) => {
    useVietnamese();
    syncedPeople = people(true);
    syncedLists = { "u-an": one(true, []), "u-binh": list };
    const rendered = open();
    rendered.selects.find((hit) => hit.label === "Người dùng")!.onValueChange?.("u-binh");
    rendered.rerender();
    expect(rendered.texts).toContain("Bạn không còn là admin của team này.");
    expect(rendered.texts).not.toContain("Không đọc được danh sách skill đồng bộ. Hãy thử lại.");
  });

  it.each([
    ["stop", "failed", "Không xoá được bản trên server. Hãy thử lại."],
    ["allow", "failed", "Không cho đồng bộ lại được. Hãy thử lại."],
    ["stop", "not_admin", "Bạn không còn là admin của team này."],
    ["allow", "not_admin", "Bạn không còn là admin của team này."],
  ] as const)("writes its own text after %s answers %s", async (action, reason, text) => {
    useVietnamese();
    syncedPeople = people(true);
    syncedLists = { "u-an": one(true, action === "stop" ? [item()] : [stoppedItem]) };
    rescanHandler = async () => ({ ok: false, reason });
    const rendered = open();
    press(rendered, action);
    await settle();
    rendered.rerender();
    expect(rendered.texts).toContain(text);
  });

  it("writes the two names and the other machine on both rows of two copies of one name", () => {
    useVietnamese();
    syncedPeople = people(false);
    syncedLists = {
      "u-an": one(false, [
        item({ folders: [folder({ machine_id: "laptop", machine_name: "MBP-02", folder_hashes: ["a1"] })] }),
        item({ skill_id: "skl-2", folders: [folder({ machine_id: "other", machine_name: "WIN-07", folder_hashes: ["b1"] })] }),
      ]),
    };
    const texts = open().texts;
    for (const machine of ["MBP-02", "WIN-07"]) {
      expect(texts).toContain(`Trùng tên: cùng tên với deploy-notes trên ${machine} nhưng khác nội dung, nên là một skill riêng`);
    }
  });

  it("does not show a shared marketplace copy, and lets an admin delete a personal third-party copy", async () => {
    const plugin = (root_kind: string, name: string) => folder({ root_kind, relative_path: `p/skills/${name}/SKILL.md` });
    const api = {
      listTeams: async () => [{ teamId: "T1", name: "Một" }],
      listTeamMembers: async () => [{ userId: "u-an", username: "An", role: "admin" }],
      listSyncedSkills: async () => ({
        items: [
          item({ skill_id: "skl-pdf", name: "pdf", folders: [plugin("claude_plugin", "pdf")] }),
          item({ skill_id: "skl-chart", name: "chart", folders: [plugin("codex_third_party", "chart")] }),
        ],
      }),
    };
    const credential = { origin: "https://panel.example", key: "fake-login-key", expiresAt: "2099-01-01T00:00:00.000Z", account: { userId: "u-an", username: "An" } };
    const service = createSkillSynced({
      store: { readCredential: async () => credential, loadOrCreateInstallId: async () => "this-install", readSkillSync: async () => null },
      readSettings: async () => ({ origin: "https://panel.example", deviceName: "laptop", instanceId: "i" }),
      sync: { afterUse: async () => undefined, idle: async () => undefined },
      api,
    } as unknown as Parameters<typeof createSkillSynced>[0]);
    syncedPeople = people(true);
    syncedLists = { "u-an": await service.list({ ownerUserId: "u-an" }, []) };
    const rendered = open();
    expect(rendered.texts).toContain("chart");
    expect(rendered.texts).not.toContain("pdf");
    expect(rendered.press.some((hit) => hit.testID === "synced-stop:T1:skl-chart")).toBe(true);
  });

  it("does not load without end when the server says that the person is signed out", () => {
    syncedPeople = { state: "signed_out" };
    expect(open().texts).not.toContain("synced.loading");
  });

  const december = (day: number) => new Date(2026, 11, day, 10).getTime();
  /** Two skills of one name: MBP-02 sent its one first, this machine (WIN-07) later. */
  const twoNames = (win: Partial<SyncedFolder> = {}, firstAt: number | null = december(18)) => [
    item({
      skill_id: "skl-a",
      first_at_ms: december(3),
      folders: [folder({ machine_id: "mbp", machine_name: "MBP-02", folder_hashes: ["a1"], synced_at_ms: december(12), skill_dir: "~/.claude/skills/deploy-notes" })],
    }),
    item({
      skill_id: "skl-b",
      version: 1,
      ...(firstAt === null ? {} : { first_at_ms: firstAt }),
      folders: [
        folder({
          machine_name: "WIN-07", harness: "codex", root_kind: "codex_user", folder_hashes: ["b1"], synced_version: 1, synced_at_ms: december(18),
          skill_dir: "~/.codex/skills/deploy-notes", ...win,
        }),
      ],
    }),
  ];
  const changedOnTwo = item({
    skill_id: "skl-r",
    name: "release-notes",
    version: 4,
    folders: [
      folder({ machine_name: "WIN-07", relative_path: "release-notes/SKILL.md", folder_hashes: ["h0", "h2"], synced_version: 4, synced_at_ms: december(22) }),
      folder({ machine_id: "mbp", machine_name: "MBP-02", relative_path: "release-notes/SKILL.md", folder_hashes: ["h0", "h1"], synced_version: 3, synced_at_ms: december(20) }),
    ],
  });
  const compareButtons = (rendered: ReturnType<typeof open>) => rendered.press.filter((hit) => hit.testID?.startsWith("synced-compare:"));
  const button = (rendered: ReturnType<typeof open>, label: string) => rendered.press.find((hit) => hit.label === label);
  const tap = (rendered: ReturnType<typeof open>, label: string) => {
    button(rendered, label)!.onPress!();
    rendered.rerender();
  };
  const inbox = () => {
    const home = open("home");
    tap(home, translation.current!("hub.inbox"));
    return home;
  };
  const changes = {
    baseVersion: null,
    files: [
      {
        path: "SKILL.md", skill: null, status: "M" as const, added: 1, removed: 1, binary: false,
        hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [{ kind: "del" as const, oldNo: 1, text: "make old" }, { kind: "add" as const, newNo: 1, text: "make release" }] }],
      },
      { path: "notes/windows.md", skill: null, status: "A" as const, added: 1, removed: 0, binary: false, hunks: [] },
    ],
    totals: { files: 2, skills: 0, added: 2, removed: 1 },
  };
  const answerCompare = (result: unknown = { state: "ok", changes }) => {
    const calls: unknown[] = [];
    rescanHandler = async (input, name) => {
      if (name !== "skills.synced.compare") return { state: "signed_out" };
      calls.push(input);
      if (result instanceof Error) throw result;
      return result;
    };
    return calls;
  };
  const openCompare = async (rendered: ReturnType<typeof open>) => {
    compareButtons(rendered)[0]!.onPress!();
    rendered.rerender();
    await settle();
    rendered.rerender();
  };

  it("gives the owner a compare button on each row of two skills of one name and of a skill changed on two machines", () => {
    useVietnamese();
    syncedPeople = people(false);
    syncedLists = { "u-an": one(false, [...twoNames(), changedOnTwo]) };
    expect(compareButtons(open()).map((hit) => hit.label)).toEqual(Array(4).fill("So sánh 2 bản"));
  });

  it("gives no compare button to a row of another state", () => {
    syncedPeople = people(false);
    syncedLists = { "u-an": one(false, [item(), stoppedItem, item({ skill_id: "skl-9", name: "other", folders: [folder({ present: false })] })]) };
    expect(compareButtons(open())).toEqual([]);
  });

  it("keeps the admin button next to the compare button on the admin's own list", () => {
    syncedPeople = people(true);
    syncedLists = { "u-an": one(true, twoNames()), "u-binh": one(true, []) };
    const rendered = open();
    expect(compareButtons(rendered)).toHaveLength(2);
    expect(rendered.press.filter((hit) => hit.testID?.startsWith("synced-stop:"))).toHaveLength(2);
  });

  it("gives an admin the rows of another person, with no compare button and no card", () => {
    useVietnamese();
    syncedPeople = people(true);
    syncedLists = { "u-an": one(true, []), "u-binh": one(true, [...twoNames(), changedOnTwo]) };
    const rendered = open();
    rendered.selects.find((hit) => hit.label === "Người dùng")!.onValueChange?.("u-binh");
    rendered.rerender();
    expect(rendered.texts).toContain("Skill này đã sửa khác nhau trên 2 máy");
    expect(compareButtons(rendered)).toEqual([]);
    tap(rendered, vietnamese.hub.inbox);
    expect(rendered.texts).not.toContain("Cần bạn xem");
    expect(button(rendered, "So sánh 2 bản")).toBeUndefined();
  });

  it("puts one card for two skills of one name in the owner's Inbox", () => {
    useVietnamese();
    syncedPeople = people(false);
    syncedLists = { "u-an": one(false, twoNames()) };
    const home = inbox();
    expect(home.texts.filter((text) => text === "Hai skill trùng tên “deploy-notes”")).toHaveLength(1);
    for (const text of [
      "Cần bạn xem",
      "Máy MBP-02 và máy WIN-07 đều có skill tên deploy-notes, nhưng nội dung khác nhau và chưa từng có bản nào giống nhau. Gợi ý: đổi tên skill trên máy WIN-07 (máy gửi lên sau), ví dụ deploy-notes-win07. Hệ thống không tự đổi tên.",
      "Đến khi bạn đổi tên: cả 2 skill vẫn đồng bộ như 2 skill riêng, có dấu “Trùng tên”. Nếu một máy chỉ giữ bản cũ của cùng skill, hệ thống chỉ báo “máy đang dùng bản cũ”, không gợi ý đổi tên.",
      "Thẻ này mất đi khi chỉ còn một skill tên deploy-notes trên các máy của bạn.",
    ])
      expect(home.texts).toContain(text);
    expect(button(home, "So sánh 2 bản")).toBeDefined();
    expect(button(home, "Xem cách đổi tên")).toBeDefined();
  });

  it("suggests no name and gives no rename steps while the later copy is not known", () => {
    useVietnamese();
    syncedPeople = people(false);
    syncedLists = { "u-an": one(false, twoNames({}, null)) };
    const home = inbox();
    // With no send times, this machine is named first.
    expect(home.texts).toContain(
      "Máy WIN-07 và máy MBP-02 đều có skill tên deploy-notes, nhưng nội dung khác nhau và chưa từng có bản nào giống nhau. Hệ thống không tự đổi tên.",
    );
    expect(home.texts.join("\n")).not.toContain("Gợi ý:");
    expect(button(home, "Xem cách đổi tên")).toBeUndefined();
    expect(button(home, "So sánh 2 bản")).toBeDefined();
  });

  const steps = (from: string) => [
    "1. Trên máy WIN-07, đóng các phiên Codex đang dùng skill này.",
    `2. Đổi tên thư mục ${from} thành ${from}-win07.`,
    "3. Trong file SKILL.md của thư mục đó, đổi dòng name: deploy-notes thành name: deploy-notes-win07.",
    "4. Mở phiên mới và dùng skill một lần. Skill mới được đồng bộ ở lần dùng đó.",
  ];

  it("opens the rename steps from the card, with the real folder of this machine and both name lines", () => {
    useVietnamese();
    syncedPeople = people(false);
    syncedLists = { "u-an": one(false, twoNames()) };
    const home = inbox();
    tap(home, "Xem cách đổi tên");
    expect(modal.title).toBe("Cách đổi tên skill deploy-notes trên máy WIN-07");
    for (const text of [
      "Bạn tự đổi trên máy. Hệ thống không tự đổi tên.",
      ...steps("~/.codex/skills/deploy-notes"),
      "Sau khi đổi tên",
      "Dòng cũ “deploy-notes · WIN-07” còn trên server, chỉ xem, với “Không còn trên máy”. Skill mới “deploy-notes-win07” là một dòng mới, bắt đầu từ Bản 1.",
    ])
      expect(home.texts).toContain(text);
    expect(home.texts.join("\n")).not.toContain("Đường dẫn mặc định");
    tap(home, "Quay lại");
    expect(home.texts).toContain("Cần bạn xem");
    expect(home.texts).not.toContain("Sau khi đổi tên");
  });

  it.each([
    ["another machine", { machine_id: "win" }, "~/.codex/skills/deploy-notes", "Đường dẫn mặc định của Codex trên máy đó."],
    [
      "a project",
      { root_kind: "codex_project", relative_path: "ws-1/deploy-notes/SKILL.md", skill_dir: undefined },
      ".agents/skills/deploy-notes",
      "Thư mục .agents/skills/deploy-notes trong dự án trên máy đó.",
    ],
  ])("says for %s that the folder is not a real one of this machine", (_name, over, from, line) => {
    useVietnamese();
    syncedPeople = people(false);
    syncedLists = { "u-an": one(false, twoNames(over)) };
    const home = inbox();
    tap(home, "Xem cách đổi tên");
    for (const text of [...steps(from), line]) expect(home.texts).toContain(text);
  });

  it("compares two skills of one name: the heading, both boxes, the changes, and nothing to change", async () => {
    useVietnamese();
    syncedPeople = people(false);
    syncedLists = { "u-an": one(false, twoNames()) };
    const calls = answerCompare();
    const rendered = open();
    compareButtons(rendered)[0]!.onPress!();
    rendered.rerender();
    expect(rendered.texts).toContain("Đang đọc các thay đổi...");
    await settle();
    rendered.rerender();
    expect(calls).toEqual([{ teamId: "T1", left: { skillId: "skl-a", version: 2 }, right: { skillId: "skl-b", version: 1 } }]);
    expect(modal.title).toBe("So sánh 2 skill trùng tên: deploy-notes");
    for (const text of [
      "Hai skill riêng, chưa từng có bản nào giống nhau. Bên trái là bản mới nhất trên server của MBP-02, bên phải của WIN-07.",
      "deploy-notes trên MBP-02 · Claude Code",
      "Bản 2 · 12/12",
      "Gửi lên lần đầu 03/12",
      "deploy-notes trên WIN-07 · Codex",
      "Bản 1 · 18/12",
      "Gửi lên lần đầu 18/12 (gửi lên sau)",
      "notes/windows.md",
      "+make release",
      "A: thêm · D: bỏ · M: khác nhau. File nhị phân hoặc quá lớn chỉ báo “khác nhau”.",
      "Chỉ xem. Màn này không đổi gì trên server và trên máy.",
    ])
      expect(rendered.texts).toContain(text);
    const all = rendered.texts.join("\n");
    for (const text of ["Merge", "File của plugin", "0 skill"]) expect(all).not.toContain(text);
    tap(rendered, "Xem cách đổi tên");
    expect(rendered.texts).toContain("Sau khi đổi tên");
    tap(rendered, "So sánh 2 bản");
    expect(modal.title).toBe("So sánh 2 skill trùng tên: deploy-notes");
    tap(rendered, "Quay lại");
    expect(rendered.texts).not.toContain("Chỉ xem. Màn này không đổi gì trên server và trên máy.");
  });

  it("compares a skill changed on two machines, without the common version", async () => {
    useVietnamese();
    syncedPeople = people(false);
    syncedLists = { "u-an": one(false, [changedOnTwo]) };
    const calls = answerCompare();
    const rendered = open();
    await openCompare(rendered);
    expect(calls).toEqual([{ teamId: "T1", left: { skillId: "skl-r", version: 3 }, right: { skillId: "skl-r", version: 4 } }]);
    expect(modal.title).toBe("So sánh 2 bản: release-notes");
    for (const text of ["Cùng một skill.", "release-notes trên MBP-02", "Bản 3 · 20/12", "release-notes trên máy này (WIN-07)", "Bản 4 · 22/12"]) {
      expect(rendered.texts).toContain(text);
    }
    const all = rendered.texts.join("\n");
    for (const text of ["Bản chung", "Sửa trên", "Gửi lên lần đầu", "Merge", "Xem cách đổi tên"]) expect(all).not.toContain(text);
  });

  it("closes the compare when another account signs in, so that no name of the earlier account stays", async () => {
    useVietnamese();
    syncedPeople = people(false);
    syncedLists = { "u-an": one(false, twoNames()) };
    answerCompare();
    const rendered = open();
    await openCompare(rendered);
    expect(rendered.texts).toContain("Chỉ xem. Màn này không đổi gì trên server và trên máy.");
    statusData = { ...connectedStatus, account: { username: "chi", email: "chi@example.com" } };
    try {
      rendered.rerender();
      expect(rendered.texts).not.toContain("Chỉ xem. Màn này không đổi gì trên server và trên máy.");
      rendered.rerender();
      statusData = connectedStatus;
      rendered.rerender();
      // The same account again does not get the closed dialog back.
      expect(rendered.texts).not.toContain("Chỉ xem. Màn này không đổi gì trên server và trên máy.");
    } finally {
      statusData = connectedStatus;
    }
  });

  it("writes this machine in lower case inside a sentence, and with a capital where it stands alone", async () => {
    useVietnamese();
    syncedPeople = people(false);
    syncedLists = { "u-an": one(false, twoNames()) };
    const texts = open().texts;
    // The row of MBP-02 names the machine of the other copy, which is this one.
    expect(texts).toContain("Trùng tên: cùng tên với deploy-notes trên máy này nhưng khác nội dung, nên là một skill riêng");
    expect(texts).toContain("Máy này · Codex");
    expect(texts.join("\n")).not.toContain("trên Máy này");

    // A machine with no name has no name to add in the box of the compare.
    syncedLists = {
      "u-an": one(false, [
        item({
          ...changedOnTwo,
          folders: changedOnTwo.folders.map((row) => (row.machine_id === "this-install" ? { ...row, machine_name: null } : row)),
        }),
      ]),
    };
    answerCompare();
    const rendered = open();
    await openCompare(rendered);
    expect(rendered.texts).toContain("release-notes trên máy này");
  });

  /** The same items with no machine name. The other machine gets an id that is easy to see. */
  const unnamed = (items: SyncedItem[]) =>
    items.map((row) => ({
      ...row,
      folders: row.folders.map((entry) => ({ ...entry, machine_name: null, machine_id: entry.machine_id === "mbp" ? "aaaaaa-1111" : entry.machine_id })),
    }));
  const sameNameRow = (machine: string) => `Trùng tên: cùng tên với deploy-notes trên ${machine} nhưng khác nội dung, nên là một skill riêng`;

  it("writes a machine with no name in lower case in a row text, and with a capital in the machine column", () => {
    useVietnamese();
    syncedPeople = people(false);
    syncedLists = { "u-an": one(false, unnamed(twoNames())) };
    const texts = open().texts;
    for (const text of [sameNameRow("máy aaaaaa"), sameNameRow("máy này"), "Máy aaaaaa · Claude Code", "Máy này · Codex"]) expect(texts).toContain(text);

    // The old-version text starts with the machine, so it has the capital of a sentence.
    const old = folder({ machine_id: "cccccc-3333", folder_hashes: ["h1"], synced_version: 1 });
    syncedLists = { "u-an": one(false, [item({ folders: [old, folder({ folder_hashes: ["h1", "h2"] })] })]) };
    expect(open().texts).toContain("Máy cccccc đang dùng bản cũ (bản 1)");
  });

  /** The later copy is on one of four machines: this one or another one, with a name or with none. */
  it.each([
    ["this machine with a name", {}, "máy WIN-07", "WIN-07", "win07"],
    ["this machine with no name", { machine_name: null }, "máy này", "máy này", "2"],
    ["another machine with a name", { machine_id: "bbbbbb-2222" }, "máy WIN-07", "WIN-07", "win07"],
    ["another machine with no name", { machine_id: "bbbbbb-2222", machine_name: null }, "máy bbbbbb", "máy bbbbbb", "2"],
  ])("names %s on the card, in the compare of two skills and in the rename steps", async (_case, over, afterWord, alone, ending) => {
    useVietnamese();
    syncedPeople = people(false);
    syncedLists = { "u-an": one(false, twoNames(over)) };
    answerCompare();
    const home = inbox();
    expect(home.texts).toContain(
      `Máy MBP-02 và ${afterWord} đều có skill tên deploy-notes, nhưng nội dung khác nhau và chưa từng có bản nào giống nhau. Gợi ý: đổi tên skill trên ${afterWord} (máy gửi lên sau), ví dụ deploy-notes-${ending}. Hệ thống không tự đổi tên.`,
    );
    tap(home, "So sánh 2 bản");
    await settle();
    home.rerender();
    for (const text of [
      `Hai skill riêng, chưa từng có bản nào giống nhau. Bên trái là bản mới nhất trên server của MBP-02, bên phải của ${alone}.`,
      `deploy-notes trên ${alone} · Codex`,
    ])
      expect(home.texts).toContain(text);
    tap(home, "Xem cách đổi tên");
    expect(modal.title).toBe(`Cách đổi tên skill deploy-notes trên ${afterWord}`);
    expect(home.texts).toContain(`1. Trên ${afterWord}, đóng các phiên Codex đang dùng skill này.`);
    expect(home.texts).toContain(
      `Dòng cũ “deploy-notes · ${alone}” còn trên server, chỉ xem, với “Không còn trên máy”. Skill mới “deploy-notes-${ending}” là một dòng mới, bắt đầu từ Bản 1.`,
    );
  });

  it("starts the card with a capital when its first machine has no name", () => {
    useVietnamese();
    syncedPeople = people(false);
    const start = (over: Partial<SyncedFolder>) => {
      syncedLists = { "u-an": one(false, twoNames(over, null)) };
      return inbox().texts.find((text) => text.includes("đều có skill tên"))!.split(" và ")[0];
    };
    // With no send times this machine comes first.
    expect(start({ machine_name: null })).toBe("Máy này");
    expect(start({})).toBe("Máy WIN-07");
  });

  it.each([
    ["this machine with a name", {}, "machine WIN-07", "WIN-07", "win07"],
    ["this machine with no name", { machine_name: null }, "this machine", "this machine", "2"],
    ["another machine with a name", { machine_id: "bbbbbb-2222" }, "machine WIN-07", "WIN-07", "win07"],
    ["another machine with no name", { machine_id: "bbbbbb-2222", machine_name: null }, "machine bbbbbb", "machine bbbbbb", "2"],
  ])("names %s in English on the card, in the compare of two skills and in the rename steps", async (_case, over, afterWord, alone, ending) => {
    useLanguage(english);
    syncedPeople = people(false);
    syncedLists = { "u-an": one(false, twoNames(over)) };
    answerCompare();
    const home = inbox();
    expect(home.texts).toContain(
      `Machine MBP-02 and ${afterWord} both have a skill named deploy-notes, but the content differs and they never had a version in common. Suggestion: rename the skill on ${afterWord} (it was sent later), for example to deploy-notes-${ending}. The system renames nothing.`,
    );
    tap(home, "Compare the 2 versions");
    await settle();
    home.rerender();
    for (const text of [
      `Two separate skills that never had a version in common. The left side is the newest version on the server from MBP-02, the right side from ${alone}.`,
      `deploy-notes on ${alone} · Codex`,
    ])
      expect(home.texts).toContain(text);
    tap(home, "How to rename");
    expect(modal.title).toBe(`How to rename the skill deploy-notes on ${afterWord}`);
    expect(home.texts).toContain(`1. On ${afterWord}, close the Codex sessions that use this skill.`);
    expect(home.texts).toContain(
      `The old row “deploy-notes · ${alone}” stays on the server, view only, with “No longer on the machine”. The new skill “deploy-notes-${ending}” is a new row that starts at version 1.`,
    );
  });

  it("starts the English card with a capital when its first machine has no name", () => {
    useLanguage(english);
    syncedPeople = people(false);
    const start = (over: Partial<SyncedFolder>) => {
      syncedLists = { "u-an": one(false, twoNames(over, null)) };
      return inbox().texts.find((text) => text.includes("both have a skill named"))!.split(" and ")[0];
    };
    // With no send times this machine comes first.
    expect(start({ machine_name: null })).toBe("This machine");
    expect(start({})).toBe("Machine WIN-07");
  });

  it("writes another machine with no name in lower case in the box of a skill changed on two machines", async () => {
    useVietnamese();
    syncedPeople = people(false);
    syncedLists = { "u-an": one(false, unnamed([changedOnTwo])) };
    answerCompare();
    const rendered = open();
    await openCompare(rendered);
    expect(rendered.texts).toContain("release-notes trên máy aaaaaa");
    expect(rendered.texts).toContain("release-notes trên máy này");
  });

  it.each([
    [{ state: "error", code: "git_missing" }, vietnamese.changeErrors.git_missing],
    [{ state: "error", code: "diff_failed" }, vietnamese.changeErrors.diff_failed],
    [{ state: "error", code: "read_failed" }, "Không đọc được các bản trên server. Hãy thử lại."],
    [{ state: "error", code: "not_owner" }, "Không đọc được các bản trên server. Hãy thử lại."],
    [new Error("server-detail-marker"), "Không đọc được các bản trên server. Hãy thử lại."],
  ])("writes its own text when the compare gives %o", async (result, text) => {
    useVietnamese();
    syncedPeople = people(false);
    syncedLists = { "u-an": one(false, [changedOnTwo]) };
    answerCompare(result);
    const rendered = open();
    await openCompare(rendered);
    expect(rendered.texts).toContain(text);
    expect(rendered.texts.join("\n")).not.toContain("server-detail-marker");
  });

  /** What the prepare of the merge of `changedOnTwo` answers: two places in SKILL.md, a picture, and two files of one side. */
  const HEX = (letter: string) => letter.repeat(64);
  const conflictPart = (index: number, line: number, mine: string, other: string) => ({ index, line, mine, server: other, base: "1. Chạy npm run build\n" });
  const mergeFiles = [
    { path: "SKILL.md", skill: null, side: "both" as const, state: "conflict" as const, binary: false, conflicts: [conflictPart(0, 5, "1. Chạy make release\n", "1. Chạy npm run build:docker\n"), conflictPart(1, 11, "3. Ghi số bản vào CHANGELOG.md\n", "3. Gửi ghi chú vào kênh\n")] },
    { path: "assets/flow.png", skill: null, side: "both" as const, state: "conflict" as const, binary: true, conflicts: [] },
    { path: "notes/windows.md", skill: null, side: "mine" as const, state: "auto" as const, binary: false, conflicts: [] },
    { path: "templates/notes.md", skill: null, side: "server" as const, state: "auto" as const, binary: false, conflicts: [] },
  ];
  const TREES = { base: HEX("b"), mine: HEX("c"), other: HEX("d") };
  const preparedMerge = { state: "ok", baseVersion: 2, expectedHeadVersion: 4, treeHashes: TREES, files: mergeFiles, changes };
  const sideChanges = (path: string) => ({ baseVersion: null, files: [{ path, skill: null, status: "M" as const, added: 0, removed: 0, binary: false, hunks: [] }], totals: { files: 1, skills: 0, added: 0, removed: 0 } });
  const previewed = { state: "ok", changes: { mine: sideChanges("against-mine.md"), other: sideChanges("against-other.md") }, resultVersion: 5, files: 4, bytes: 59392 };
  const REF = { teamId: "T1", skillId: "skl-r", mineVersion: 4, otherVersion: 3 };

  /** The merge screens of the owner: every RPC answers from `answers`, and each call is kept. */
  const answerMerge = (answers: Record<string, unknown> = {}) => {
    const calls: [string, any][] = [];
    const answered = (given: unknown) => {
      if (given instanceof Error) throw given;
      return given;
    };
    const defaults: Record<string, unknown> = {
      "skills.synced.compare": { state: "ok", changes, base: 2 },
      "skills.synced.merge.prepare": preparedMerge,
      "skills.synced.merge.preview": previewed,
      "skills.synced.merge.accept": { state: "ok", version: 5 },
      "skills.synced.list": { state: "signed_out" },
    };
    rescanHandler = async (input, name) => {
      calls.push([name!, input]);
      const given = { ...defaults, ...answers }[name!];
      return answered(given) ?? { state: "signed_out" };
    };
    return (name: string) => calls.filter(([called]) => called === name).map(([, input]) => input);
  };
  const mergeScreen = async (over: Partial<SyncedItem> = {}, listOver: object = {}) => {
    useVietnamese();
    syncedPeople = people(false);
    syncedLists = { "u-an": listOf([{ teamId: "T1", name: "Một", isAdmin: false, items: [{ ...changedOnTwo, ...over }] }], listOver) };
    const rendered = open();
    await openCompare(rendered);
    await settle();
    rendered.rerender();
    return rendered;
  };
  const byId = (rendered: ReturnType<typeof open>, id: string) => rendered.press.find((hit) => hit.testID === id);
  /** The result boxes of the merge; the other inputs of the screen have a placeholder. */
  const results = (rendered: ReturnType<typeof open>) => rendered.inputs.filter((input) => input.placeholder === undefined);
  const clickId = async (rendered: ReturnType<typeof open>, id: string) => {
    const hit = byId(rendered, id);
    if (!hit) throw new Error(`no control ${id}`);
    if (!hit.disabled) hit.onPress?.();
    rendered.rerender();
    await settle();
    rendered.rerender();
  };
  const openSyncedMerge = async () => {
    const rendered = await mergeScreen();
    await clickId(rendered, "synced-merge");
    return rendered;
  };
  /** The other side for the first place, both for the second, and this machine's picture. */
  const decideAll = async (rendered: ReturnType<typeof open>) => {
    await clickId(rendered, "merge-take-server:SKILL.md\u00000");
    await clickId(rendered, "merge-take-both:SKILL.md\u00001");
    await clickId(rendered, "merge-file:assets/flow.png");
    await clickId(rendered, "merge-take-mine:assets/flow.png");
  };
  const toResult = async () => {
    const rendered = await openSyncedMerge();
    await decideAll(rendered);
    await clickId(rendered, "merge-view-result");
    return rendered;
  };

  it("names the shared version and what each machine did after it, on the compare of a skill changed on two machines", async () => {
    answerMerge();
    const rendered = await mergeScreen();
    expect(rendered.texts).toContain("Cùng một skill. Bản chung cuối cùng là Bản 2. Cả 2 máy đã sửa sau đó.");
    expect(rendered.texts).toContain("Sửa trên MBP-02 sau Bản 2");
    expect(rendered.texts).toContain("Sửa trên máy này sau Bản 2");
  });

  it("says what the merge will take and ask, under the compare", async () => {
    const sent = answerMerge();
    const rendered = await mergeScreen();
    expect(sent("skills.synced.merge.prepare")).toEqual([REF]);
    for (const text of [
      "Gộp 2 bản",
      "Gộp Bản 4 (máy này) và Bản 3 (MBP-02), dựa trên Bản 2 (bản chung). File chỉ đổi ở một máy được lấy luôn. Chỗ cả hai máy cùng sửa: bạn chọn. Bạn xem bản gộp trước khi gửi.",
      "2 file chỉ đổi ở một máy: lấy luôn.",
      "SKILL.md: 2 chỗ cả hai máy cùng sửa: bạn chọn.",
      "assets/flow.png: file nhị phân, đổi ở cả hai máy: bạn chọn một bản.",
      "Chưa gửi gì lên hub và chưa sửa file nào trên máy cho đến khi bạn bấm.",
    ]) expect(rendered.texts.join("\n")).toContain(text);
    expect(byId(rendered, "synced-merge")!.label).toBe("Merge 2 bản");
    expect(byId(rendered, "synced-merge-close")!.label).toBe("Đóng");
  });

  it.each([
    [{ state: "error", code: "unsynced" }, "Máy này có bản mới của release-notes chưa đồng bộ. Dùng skill một lần để đồng bộ, rồi gộp. Chưa đổi gì."],
    [{ state: "error", code: "git_missing" }, "Không gộp được: máy này không có git. Chưa gửi gì. Chưa sửa file nào."],
    [{ state: "error", code: "read_failed" }, "Không đọc được các bản trên server. Chưa gửi gì. Chưa sửa file nào. Hãy thử lại."],
  ])("gives no merge button when the merge cannot start: %o", async (answer, text) => {
    answerMerge({ "skills.synced.merge.prepare": answer });
    const rendered = await mergeScreen();
    expect(rendered.texts).toContain(text);
    expect(byId(rendered, "synced-merge")).toBeUndefined();
  });

  it("sends the person to a machine of one of the two lines, on any other machine", async () => {
    const sent = answerMerge();
    const rendered = await mergeScreen({}, { machineId: "third" });
    expect(rendered.texts).toContain("Mở trên máy MBP-02 hoặc WIN-07 để gộp");
    expect(byId(rendered, "synced-merge")).toBeUndefined();
    expect(sent("skills.synced.merge.prepare")).toEqual([]);
  });

  it("offers no merge of two different skills of one name", async () => {
    const sent = answerMerge();
    useVietnamese();
    syncedPeople = people(false);
    syncedLists = { "u-an": one(false, twoNames()) };
    const rendered = open();
    await openCompare(rendered);
    expect(rendered.texts).not.toContain("Gộp 2 bản");
    expect(sent("skills.synced.merge.prepare")).toEqual([]);
  });

  it("draws the choices with the two machines named, and keeps each place open until a press or an edit", async () => {
    answerMerge();
    const rendered = await openSyncedMerge();
    expect(modal.title).toBe("Gộp release-notes: Bản 4 (máy này) và Bản 3 (MBP-02)");
    const text = () => rendered.texts.join("\n");
    for (const words of ["Còn 3 chỗ cần chọn. Chưa gửi gì. Chưa sửa file nào trên máy.", "SKILL.md · dòng 5 · cả hai máy cùng sửa → bạn chọn", "Gốc (Bản 2)", "Của tôi (Bản 4 · máy này)", "Bản kia (Bản 3 · MBP-02)", "Kết quả (bạn có thể sửa)", "⚠ 2", "tự gộp", "Chọn các chỗ có dấu ⚠ trước.", "Mỗi chỗ ⚠ cần một lần bấm hoặc một lần sửa."]) expect(text()).toContain(words);
    const part = "SKILL.md\u00000";
    expect([byId(rendered, `merge-take-mine:${part}`)!.label, byId(rendered, `merge-take-server:${part}`)!.label, byId(rendered, `merge-take-both:${part}`)!.label]).toEqual(["Lấy của tôi", "Lấy bản kia", "Lấy cả hai"]);
    // Both texts are there from the start, and that is no decision.
    expect(results(rendered)[0]!.value).toBe("1. Chạy make release\n1. Chạy npm run build:docker\n");
    expect(byId(rendered, "merge-view-result")!.disabled).toBe(true);
    await clickId(rendered, `merge-take-server:${part}`);
    expect(results(rendered)[0]!.value).toBe("1. Chạy npm run build:docker\n");
    results(rendered)[1]!.onChangeText("3. Một dòng khác\n");
    rendered.rerender();
    await clickId(rendered, "merge-file:assets/flow.png");
    expect(text()).toContain("assets/flow.png: file nhị phân, đổi ở cả hai máy");
    expect(text()).toContain("Không gộp được từng dòng. Chọn một bản cho cả file.");
    expect(rendered.press.filter((hit) => hit.testID?.startsWith("merge-take-")).map((hit) => hit.label)).toEqual(["Lấy của tôi", "Lấy bản kia"]);
    await clickId(rendered, "merge-take-mine:assets/flow.png");
    expect(text()).toContain("Đã chọn hết. Chưa gửi gì. Chưa sửa file nào trên máy.");
    expect(text()).toContain("đã chọn");
    expect(byId(rendered, "merge-view-result")!.disabled).toBe(false);
    await clickId(rendered, "merge-file:templates/notes.md");
    expect(text()).toContain("templates/notes.md: chỉ đổi ở một máy, lấy luôn.");
    expect(byId(rendered, "merge-cancel")!.label).toBe("Huỷ");
    // The files are those of one skill, not of a plugin.
    expect(text()).not.toContain(vietnamese.changes.pluginFiles);
  });

  it("shows the merged result against each side before anything is sent", async () => {
    const sent = answerMerge();
    const rendered = await toResult();
    expect(sent("skills.synced.merge.preview")).toEqual([
      { ...REF, baseVersion: 2, expectedHeadVersion: 4, treeHashes: TREES, results: [{ path: "SKILL.md", index: 0, text: "1. Chạy npm run build:docker\n" }, { path: "SKILL.md", index: 1, text: "3. Ghi số bản vào CHANGELOG.md\n3. Gửi ghi chú vào kênh\n" }], takes: [{ path: "assets/flow.png", side: "mine" }] },
    ]);
    expect(modal.title).toBe("Kết quả trước khi gửi: release-notes Bản 4 + Bản 3 → Bản 5");
    for (const words of ["So với:", "Đã kiểm tra: không thấy bí mật", "4 file · 58 KB", "Bấm “Đẩy lên hub”: bản gộp thành Bản 5 trên server. Bản 3 và Bản 4 vẫn còn trên server. Chưa file nào trên máy bị sửa: mỗi máy lấy Bản 5 khi bạn bấm “Lấy bản mới”.", "Chưa gửi gì."]) expect(rendered.texts.join("\n")).toContain(words);
    expect(rendered.texts.join("\n")).toContain("against-mine.md");
    await clickId(rendered, "synced-merge-side:other");
    expect(rendered.texts.join("\n")).toContain("against-other.md");
    expect(byId(rendered, "synced-merge-side:mine")!.label).toBe("Bản 4 (máy này)");
    expect(byId(rendered, "synced-merge-side:other")!.label).toBe("Bản 3 (MBP-02)");
    expect(byId(rendered, "merge-accept")!.label).toBe("Đẩy lên hub");
    expect(byId(rendered, "merge-back")!.label).toBe("Quay lại sửa");
    expect(sent("skills.synced.merge.accept")).toEqual([]);
    await clickId(rendered, "merge-back");
    expect(byId(rendered, "merge-view-result")!.disabled).toBe(false);
    await clickId(rendered, "merge-file:SKILL.md");
    expect(results(rendered)[0]!.value).toBe("1. Chạy npm run build:docker\n");
  });

  it("stops the push of a result that can hold a secret, with its path", async () => {
    answerMerge({ "skills.synced.merge.preview": { state: "error", code: "secret", paths: ["scripts/push.sh"] } });
    const rendered = await toResult();
    expect(rendered.texts).toContain("Bản gộp có thể có bí mật trong scripts/push.sh. Chưa gửi gì lên hub. Hãy sửa rồi gộp lại.");
    expect(byId(rendered, "merge-accept")!.disabled).toBe(true);
  });

  it("says which version the push made, and that the merged versions stay", async () => {
    const sent = answerMerge();
    const rendered = await toResult();
    await clickId(rendered, "merge-accept");
    expect(sent("skills.synced.merge.accept")).toEqual(sent("skills.synced.merge.preview"));
    expect(rendered.texts).toContain("Đã đẩy lên hub: release-notes Bản 5.");
    expect(rendered.texts).toContain("Bản 3 và Bản 4 vẫn còn trên server. Chưa file nào trên máy bị sửa.");
    expect(byId(rendered, "merge-accept")).toBeUndefined();
    expect(queryCalls).toContain("invalidate:skill-hub");
  });

  it.each([
    ["the server cannot tell", { state: "error", code: "unknown" }],
    ["the call of the screen itself gets no answer", new Error("server-detail-marker")],
  ])("never says that nothing was sent when %s", async (_name, answer) => {
    answerMerge({ "skills.synced.merge.accept": answer });
    const rendered = await toResult();
    await clickId(rendered, "merge-accept");
    expect(rendered.texts).toContain("Chưa biết bản gộp đã lên hub hay chưa vì mất kết nối khi đang gửi. Chưa sửa file nào trên máy. Hãy so sánh lại.");
    expect(byId(rendered, "synced-compare-again")!.label).toBe("So sánh lại");
    expect(rendered.texts.join("\n")).not.toContain("Chưa gửi gì");
    await clickId(rendered, "merge-back");
    expect(rendered.texts.join("\n")).not.toContain("Chưa gửi gì");
  });

  it("asks for a new compare when the copy moved before the push", async () => {
    const sent = answerMerge({ "skills.synced.merge.accept": { state: "error", code: "head_moved" }, "skills.synced.list": one(false, [{ ...changedOnTwo, version: 5 }]) });
    const rendered = await toResult();
    await clickId(rendered, "merge-accept");
    expect(rendered.texts).toContain("Không đẩy lên được: release-notes trên server đã đổi sau khi bạn so sánh. Chưa gửi gì. Hãy so sánh lại.");
    expect(byId(rendered, "synced-compare-again")!.label).toBe("So sánh lại");
    await clickId(rendered, "synced-compare-again");
    await settle();
    rendered.rerender();
    expect(sent("skills.synced.list")).toEqual([{ ownerUserId: "u-an" }]);
    expect(modal.title).toBe("So sánh 2 bản: release-notes");
  });

  /** `changedOnTwo` after its merge: head 5 holds the versions 3 and 4, and no folder has it yet. */
  const merged = (over: Partial<SyncedItem> = {}): SyncedItem => ({ ...changedOnTwo, version: 5, head_at_ms: december(25), merges: [{ version: 5, from: [4, 3] }], ...over });
  const [winFolder, mbpFolder] = changedOnTwo.folders as [SyncedFolder, SyncedFolder];
  const pullButtons = (rendered: ReturnType<typeof open>) => rendered.press.filter((hit) => hit.testID?.startsWith("synced-pull:"));
  const rowsOf = (copy: SyncedItem, listOver: object = {}) => {
    useVietnamese();
    syncedPeople = people(false);
    syncedLists = { "u-an": listOf([{ teamId: "T1", name: "Một", isAdmin: false, items: [copy] }], listOver) };
    return open();
  };
  const count = (rendered: ReturnType<typeof open>, text: string) => rendered.texts.filter((line) => line === text).length;
  const DIVERGED = "Skill này đã sửa khác nhau trên 2 máy";

  it("says after a merge that both machines use an old version, with the button on this machine only", () => {
    const rendered = rowsOf(merged());
    expect(rendered.texts).toContain("Máy này đang dùng bản cũ (bản 4)");
    expect(rendered.texts).toContain("Máy MBP-02 đang dùng bản cũ (bản 3)");
    expect(rendered.texts).not.toContain(DIVERGED);
    expect(compareButtons(rendered)).toEqual([]);
    expect(pullButtons(rendered).map((hit) => hit.label)).toEqual(["Lấy bản mới"]);
    expect(rendered.texts).toContain("Lấy trên máy MBP-02");
  });

  it("shows the newest version of the server on an old row, and the version of the folder on a row of two changes", () => {
    const after = rowsOf(merged());
    expect(count(after, "Bản 5 · 25/12")).toBe(2);
    expect(after.texts).not.toContain("Bản 4 · 22/12");
    const before = rowsOf(changedOnTwo);
    expect(before.texts).toContain("Bản 4 · 22/12");
    expect(before.texts).toContain("Bản 3 · 20/12");
  });

  it("dates the newest version by the folder that has it, where the list says no time for it", () => {
    // As for an admin, or after a failed read of the versions.
    const older = item({ folders: [folder({ folder_hashes: ["h1"], synced_version: 1, synced_at_ms: december(18) }), folder({ machine_id: "mbp", folder_hashes: ["h1", "h2"], synced_at_ms: december(25) })] });
    expect(count(rowsOf(older), "Bản 2 · 25/12")).toBe(2);
  });

  it("offers no pull of a folder that is a link, and keeps what the row says", () => {
    const rendered = rowsOf(merged({ folders: [{ ...winFolder, linked: true }, mbpFolder] }));
    expect(rendered.texts).toContain("Máy này đang dùng bản cũ (bản 4)");
    expect(rendered.texts).toContain("Lấy trên máy MBP-02");
    expect(pullButtons(rendered)).toEqual([]);
  });

  it("puts no card in the Inbox for a folder that is a link, and one for a plain folder of the same copy", () => {
    rowsOf(merged({ folders: [winFolder, { ...mbpFolder, linked: true }] }), { machineId: "mbp" });
    expect(inbox().texts.join("\n")).not.toContain("có bản mới trên hub");
    rowsOf(merged({ folders: [winFolder, { ...mbpFolder, linked: true }, { ...mbpFolder, harness: "codex", root_kind: "codex_user" }] }), { machineId: "mbp" });
    expect(inbox().texts).toContain("release-notes có bản mới trên hub");
  });

  it("offers the pull on the Inbox card too, with the same question for the folder of the card", async () => {
    const calls: [string, unknown][] = [];
    rescanHandler = async (input, name) => {
      calls.push([name!, input]);
      return name === "skills.synced.pull" ? { state: "ok", version: 5, backup: "skill-backups/release-notes-x", pulledHash: "a".repeat(64) } : { state: "signed_out" };
    };
    rowsOf(merged({ folders: [winFolder, { ...mbpFolder, skill_dir: "~/.claude/skills/release-notes" }] }), { machineId: "mbp" });
    const home = inbox();
    const button = () => home.press.find((hit) => hit.testID?.startsWith("inbox-pull:"));
    expect(button()!.label).toBe("Lấy bản mới");
    button()!.onPress!();
    home.rerender();
    expect(modal.title).toBe("Lấy release-notes Bản 5 về máy này?");
    expect(home.texts.join("\n")).toContain("Thư mục ~/.claude/skills/release-notes được thay bằng Bản 5.");
    // Closing it brings the Inbox back, and nothing was called.
    tap(home, "Huỷ");
    expect(home.texts).toContain("release-notes có bản mới trên hub");
    expect(calls.filter(([name]) => name === "skills.synced.pull")).toEqual([]);
    button()!.onPress!();
    home.rerender();
    tap(home, "Lấy bản mới");
    await settle();
    expect(calls.filter(([name]) => name === "skills.synced.pull")).toEqual([
      ["skills.synced.pull", { teamId: "T1", skillId: "skl-r", folder: { harness: "claude", rootKind: "claude_user", relativePath: "release-notes/SKILL.md" } }],
    ]);
  });

  it("opens the question of the pull for the folder of the row", () => {
    const rendered = rowsOf(merged({ folders: [{ ...winFolder, skill_dir: "~/.codex/skills/release-notes" }, mbpFolder] }));
    pullButtons(rendered)[0]!.onPress!();
    rendered.rerender();
    expect(modal.title).toBe("Lấy release-notes Bản 5 về máy này?");
    expect(rendered.texts.join("\n")).toContain("Thư mục ~/.codex/skills/release-notes được thay bằng Bản 5.");
    expect(rendered.texts.join("\n")).toContain("thư mục hiện tại (Bản 4)");
  });

  it("gives the state of two changed machines, and no pull, when no merge is known", () => {
    const rendered = rowsOf(merged({ merges: undefined }));
    expect(count(rendered, DIVERGED)).toBe(2);
    expect(compareButtons(rendered)).toHaveLength(2);
    expect(pullButtons(rendered)).toEqual([]);
  });

  it("compares the folder left behind with the newest version when the head no longer holds the merge", async () => {
    // This machine sent a change without taking version 5, so the server counts no merge.
    const sent = answerMerge();
    const rendered = rowsOf(merged({ version: 6, merges: undefined, folders: [{ ...winFolder, folder_hashes: ["h0", "h2", "h6"], synced_version: 6 }, mbpFolder] }), { machineId: "mbp" });
    expect(rendered.texts).toContain(DIVERGED);
    expect(pullButtons(rendered)).toEqual([]);
    await openCompare(rendered);
    expect(sent("skills.synced.merge.prepare")).toEqual([{ teamId: "T1", skillId: "skl-r", mineVersion: 3, otherVersion: 6 }]);
  });

  it("gives an admin no pull button for another person", () => {
    useVietnamese();
    syncedPeople = people(true);
    // The server says the merges of the own list only. A plain older folder is still behind for an admin.
    const older = item({ folders: [folder({ folder_hashes: ["h1"], synced_version: 1 }), folder({ machine_id: "mbp", folder_hashes: ["h1", "h2"] })] });
    syncedLists = { "u-an": one(true, []), "u-binh": one(true, [older]) };
    const rendered = open();
    rendered.selects.find((hit) => hit.label === "Người dùng")!.onValueChange?.("u-binh");
    rendered.rerender();
    expect(rendered.texts).toContain("Máy này đang dùng bản cũ (bản 1)");
    expect(pullButtons(rendered)).toEqual([]);
    expect(rendered.texts.join("\n")).not.toContain("Lấy trên máy");
  });

  it("puts a card in the Inbox of a machine that the merge passed by", () => {
    rowsOf(merged(), { machineId: "mbp" });
    const texts = inbox().texts;
    for (const words of [
      "release-notes có bản mới trên hub",
      "Cần bạn xem",
      "Bản 5 là bản gộp của Bản 3 (máy này) và Bản 4 (WIN-07). Máy này còn dùng Bản 3. Bấm “Lấy bản mới” để dùng Bản 5; thư mục hiện tại được lưu bản sao trước.",
      "Nếu bạn sửa skill trên máy này sau Bản 3, hệ thống không thay gì và đề nghị “So sánh 2 bản” lại.",
    ]) expect(texts).toContain(words);
  });

  it.each([
    ["no merge is known", merged({ merges: undefined })],
    ["the head is not the merge", merged({ version: 6 })],
    ["this machine took the merge", merged({ folders: [{ ...winFolder, folder_hashes: ["h0", "h2", "h5"], synced_version: 5 }, mbpFolder] })],
  ])("gives no card when %s", (_name, copy) => {
    rowsOf(copy);
    expect(inbox().texts.join("\n")).not.toContain("có bản mới trên hub");
  });

  const suggested = {
    proposal_id: "p1",
    skill_id: "skl-1",
    name: "deploy-notes",
    base_version: 2,
    can_decide: true,
    reason: "Lệnh build cũ không còn nữa.",
    kind: "outdated_command",
    numbers: { sessions: 3, uses: 3, judged: 7 },
    uses: [],
    good_uses: [],
    protected_fields: [],
    changes: { baseVersion: 2, files: [], totals: { files: 1, skills: 0, added: 1, removed: 1 } },
  };
  const withSuggestion = (isAdmin: boolean, canDecide = true) =>
    listOf([{ teamId: "T1", name: "Một", isAdmin, items: [item()], improvements: [{ ...suggested, can_decide: canDecide }] } as never]);
  const APPROVED = { state: "ok", version: 3, folders: [{ folder: { harness: "claude", rootKind: "claude_user", relativePath: "deploy-notes/SKILL.md" }, result: "written", pulledHash: "a".repeat(64) }] };
  const answerApply = () => {
    const calls: [string, unknown][] = [];
    rescanHandler = async (input, name) => {
      if (name !== "skills.improvements.apply") return { state: "signed_out" };
      calls.push([name, input]);
      return APPROVED;
    };
    return calls;
  };

  it("opens a suggestion from its Inbox card, approves it, and brings the Inbox back when it closes", async () => {
    useVietnamese();
    syncedPeople = people(false);
    syncedLists = { "u-an": withSuggestion(false) };
    const calls = answerApply();
    const home = inbox();
    expect(home.texts).toContain("Gợi ý sửa skill");
    tap(home, "Xem gợi ý");
    expect(modal.title).toBe("Gợi ý sửa deploy-notes");
    expect(home.texts).toContain("Skill riêng của An");
    // The Inbox is closed while the dialog is open.
    expect(home.texts).not.toContain("Cần xử lý");
    tap(home, "Duyệt");
    await settle();
    home.rerender();
    expect(calls).toEqual([["skills.improvements.apply", { teamId: "T1", skillId: "skl-1", proposalId: "p1" }]]);
    expect(queryCalls).toContain("invalidate:skill-hub");
    expect(home.texts).toContain("Claude Code trên máy này: đã dùng bản mới.");
    modal.askToClose!();
    home.rerender();
    expect(home.texts).toContain("Cần xử lý");
  });

  it("opens a suggestion from the mark on the row, and an admin who reads another person cannot decide", () => {
    useVietnamese();
    syncedPeople = people(true);
    syncedLists = { "u-an": withSuggestion(true), "u-binh": withSuggestion(true, false) };
    const own = open();
    tap(own, "1 gợi ý sửa");
    expect(modal.title).toBe("Gợi ý sửa deploy-notes");
    expect(button(own, "Duyệt")).toBeDefined();
    modal.askToClose!();
    own.rerender();
    expect(button(own, "Duyệt")).toBeUndefined();

    const other = open();
    other.selects.find((hit) => hit.label === "Người dùng")!.onValueChange?.("u-binh");
    other.rerender();
    tap(other, "1 gợi ý sửa");
    expect(other.texts).toContain("Chờ Bình quyết định");
    expect(button(other, "Duyệt")).toBeUndefined();
    expect(button(other, "Từ chối")).toBeUndefined();
  });
});

describe("why a plugin command failed, on the team plugin card", () => {
  const SECRET = "sk-test-0123456789";
  let root = "";

  beforeEach(() => vi.spyOn(console, "error").mockImplementation(() => {}));

  afterEach(async () => {
    vi.restoreAllMocks();
    translation.current = null;
    delete (hub as { sync?: unknown }).sync;
    if (root) await rm(root, { recursive: true, force: true });
    root = "";
  });

  /** A team plugin in a new home folder, and one pass of the real reconcile for one tool. */
  async function machine(tool: "claude" | "codex") {
    root = await realpath(await mkdtemp(join(tmpdir(), "plugin-failure-")));
    const home = join(root, "home");
    const codexHome = join(home, "codex-home");
    await mkdir(codexHome, { recursive: true });
    await mkdir(join(root, "store"), { recursive: true });
    const store = createStore(join(root, "store"));
    const dir = join(home, ".agent-memory", "plugins", "alpha-plugin");
    for (const manifest of [".claude-plugin", ".codex-plugin"]) {
      await mkdir(join(dir, manifest), { recursive: true });
      await writeFile(join(dir, manifest, "plugin.json"), JSON.stringify({ name: "alpha-plugin", version: "1.0.0" }));
    }
    await store.writeManaged({
      version: 1,
      symlinks: [],
      agyPlugins: [],
      cursorPlugins: [],
      claudePlugins: [],
      codexPlugins: [],
      catalogItems: [{ kind: "plugin", name: "alpha-plugin", teamId: "team-1", itemId: "item-1", version: 2, ...(await sealTree(dir)) }],
    });
    const paths = resolvePaths({ SHELL: "/bin/zsh", CODEX_HOME: codexHome }, home);
    const binary = join(root, "bin", tool);
    await mkdir(join(root, "bin"), { recursive: true });
    /** Puts a shell script in the place of the command. */
    const script = async (...lines: string[]) => {
      await writeFile(binary, ["#!/bin/sh", ...lines].join("\n"));
      await chmod(binary, 0o755);
    };
    const pass = async (deps: Partial<ManagedHomeDeps> = {}) => {
      const report = await createManagedHome({
        store,
        paths,
        env: { PATH: join(root, "no-such-bin") },
        systemDirs: [],
        detect: async () => [tool],
        findClaude: async () => binary,
        findCodex: async () => binary,
        ...deps,
      }).reconcile();
      const sync = buildSyncReport({
        pulled: { userId: "u-1", listFailed: false, issues: [] } as unknown as Parameters<typeof buildSyncReport>[0]["pulled"],
        report,
        owners: new Map([["plugin\0alpha-plugin", "team-1"]]),
        previous: undefined,
      });
      return HubSyncReport.parse(sync);
    };
    return { home, codexHome, store, script, pass };
  }

  /** The texts of the team tab and of the detail of the plugin, in one locale. */
  function card(sync: HubSyncReport, locale: unknown) {
    translation.current = (key, vars = {}) => {
      const text = key.split(".").reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], locale);
      return typeof text === "string" ? text.replace(/{{(\w+)}}/g, (_match, name: string) => String(vars[name])) : key;
    };
    (hub as { sync?: unknown }).sync = sync;
    const team = renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "team" } } as unknown as PluginScreenProps));
    const grid = [...team.texts];
    team.press.find((item) => item.label === "alpha-plugin")?.onPress?.();
    team.rerender();
    // The dialog draws over the grid, so its texts are the ones that the grid did not have.
    const detail = [...team.texts];
    for (const text of grid) detail.splice(detail.indexOf(text), detail.includes(text) ? 1 : 0);
    return { grid, detail };
  }

  /** Nothing of the command output or of the folders reaches the report, the card or the log. */
  function expectClean(sync: HubSyncReport, texts: string[]) {
    const seen = JSON.stringify([sync, texts, vi.mocked(console.error).mock.calls.map((call) => call.map(String))]);
    for (const hidden of [root, "codex-home", SECRET, "duplicate key"]) expect(seen).not.toContain(hidden);
  }

  const settingsError = (codexHome: string, line: boolean) => [
    "/bin/cat >&2 <<'END'",
    "Error: failed to load bootstrap configuration",
    "",
    "Caused by:",
    `    0: ${join(codexHome, "config.toml")}${line ? ":136:1" : ":1:1"}: duplicate key ${SECRET}`,
    ...(line ? ["    1: TOML parse error at line 136, column 1"] : []),
    "END",
    "exit 1",
  ];

  it.each([
    [true, "config.toml, dòng 136", "config.toml, line 136"],
    [false, "config.toml", "config.toml"],
  ])("says that Codex cannot read its settings file, with a line number: %s", async (line, vi_, en_) => {
    const m = await machine("codex");
    await m.script(...settingsError(m.codexHome, line));
    const sync = await m.pass();
    const viText = `Codex không đọc được file cấu hình (${vi_}), nên không lệnh codex plugin nào chạy được. Sửa file rồi bấm Quét lại.`;
    const enText = `Codex cannot read its settings file (${en_}), so no codex plugin command can run. Fix the file, then press Rescan.`;
    for (const [locale, text] of [[vietnamese, viText], [english, enText]] as const) {
      const shown = card(sync, locale);
      expect(shown.grid).toContain(text);
      expect(shown.detail).toContain(text);
      expectClean(sync, [...shown.grid, ...shown.detail]);
    }
  });

  it.each(["claude", "codex"] as const)("says that the %s command could not be started", async (tool) => {
    const m = await machine(tool);
    // No file at the path of the command: the process cannot be started.
    const sync = await m.pass();
    const app = tool === "claude" ? "Claude Code" : "Codex";
    const viText = `Không khởi động được lệnh ${tool} nên ${app} chưa có bản mới nhất của plugin này. Bấm Quét lại; nếu vẫn lỗi, chạy ${tool} plugin list trong terminal.`;
    const enText = `The ${tool} command could not be started, so ${app} does not have the latest version of this plugin. Press Rescan; if it keeps failing, run ${tool} plugin list in a terminal.`;
    for (const [locale, text] of [[vietnamese, viText], [english, enText]] as const) {
      const shown = card(sync, locale);
      expect(shown.grid).toContain(text);
      expect(shown.detail).toContain(text);
      expectClean(sync, [...shown.grid, ...shown.detail]);
    }
  });

  it.each(["claude", "codex"] as const)("says that the %s command took too long", async (tool) => {
    const m = await machine(tool);
    await m.script(`echo '${SECRET}' >&2`, "exec /bin/sleep 30");
    const sync = await m.pass({ agyTimeoutMs: 200 });
    const app = tool === "claude" ? "Claude Code" : "Codex";
    const viText = `Lệnh ${tool} chạy quá lâu nên đã dừng, ${app} chưa có bản mới nhất của plugin này. Bấm Quét lại.`;
    const enText = `The ${tool} command took too long and was stopped, so ${app} does not have the latest version of this plugin. Press Rescan.`;
    for (const [locale, text] of [[vietnamese, viText], [english, enText]] as const) {
      const shown = card(sync, locale);
      expect(shown.grid).toContain(text);
      expect(shown.detail).toContain(text);
      expectClean(sync, [...shown.grid, ...shown.detail]);
    }
  });

  it("says why when only the install command fails to finish", async () => {
    const m = await machine("claude");
    await m.script('case "$*" in', '  "plugin marketplace list --json"|"plugin list --json") echo "[]" ;;', '  "plugin install"*) exec /bin/sleep 30 ;;', '  *) echo "{}" ;;', "esac");
    const sync = await m.pass({ agyTimeoutMs: 1_000 });
    expect(card(sync, english).detail).toContain("The claude command took too long and was stopped, so Claude Code does not have the latest version of this plugin. Press Rescan.");
  });

  it.each(["claude", "codex"] as const)("keeps the text for every other failure of %s: an exit and an unexpected error", async (tool) => {
    const m = await machine(tool);
    await m.script(`echo '${SECRET} duplicate key' >&2`, "exit 1");
    const unexpected = async () => {
      throw new Error(SECRET);
    };
    const present = (english.hub.issue as Record<string, string>)[`${tool}_plugin_command_failed`];
    for (const sync of [await m.pass(), await m.pass(tool === "claude" ? { runClaude: unexpected } : { runCodex: unexpected })]) {
      const shown = card(sync, english);
      expect(shown.detail).toContain(present);
      expect(shown.grid.join("\n")).not.toContain("command");
      expectClean(sync, [...shown.grid, ...shown.detail]);
    }
  });

  it("drops the reason once a pass works again", async () => {
    const m = await machine("claude");
    const broken = await m.pass();
    expect(card(broken, english).grid.join("\n")).toContain("could not be started");
    await m.script('case "$*" in', '  "plugin marketplace list --json"|"plugin list --json") echo "[]" ;;', '  *) echo "{}" ;;', "esac");
    const fixed = await m.pass();
    expect(fixed.issues).toEqual([]);
    const shown = card(fixed, english);
    expect([...shown.grid, ...shown.detail].join("\n")).not.toContain("could not be started");
  });

  it.each([
    ["holds the account secret", `config-${SECRET}.toml`],
    ["holds a control character", "config\u0007.toml"],
  ])("keeps the present text when the name of the Codex settings file %s", async (_case, file) => {
    const m = await machine("codex");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await m.script(
      "/bin/cat >&2 <<'END'",
      "Error: failed to load bootstrap configuration",
      "",
      "Caused by:",
      `    0: ${join(m.codexHome, file)}:136:1: duplicate key`,
      "    1: TOML parse error at line 136, column 1",
      "END",
      "exit 1",
    );
    const report = await m.pass();
    await m.store.writeCredential({
      version: 1,
      origin: "https://panel.example",
      instanceId: "inst-1",
      installId: "install-1234",
      keyId: "key-1234",
      key: SECRET,
      expiresAt: "2026-12-01T00:00:00.000Z",
      account: { userId: "u-1", username: "ada" },
      teams: [],
      deviceName: "laptop",
      savedAt: "2026-01-01T00:00:00.000Z",
    });
    const snapshot = await createSkillHub({
      store: m.store,
      readSettings: async () => ({ origin: "https://panel.example", deviceName: "laptop", instanceId: "inst-1" }),
      api: createInventoryApi({
        fetch: async () => new Response(JSON.stringify({ code: 0, data: { items: [] } }), { headers: { "content-type": "application/json" } }),
        signal: new AbortController().signal,
      }),
      readMcpEnabled: async () => true,
      detectHarnesses: async () => ["codex"],
      readSyncReport: () => ({ userId: "u-1", report }),
      now: () => Date.parse("2026-06-01T00:00:00.000Z"),
    }).read();
    if (snapshot.state !== "connected" || !snapshot.sync) throw new Error("expected a sync report");
    const shown = card(snapshot.sync, english);
    const texts = [...shown.grid, ...shown.detail];
    expect(shown.detail).toContain(english.hub.issue.codex_plugin_command_failed);
    expect(texts.join("\n")).not.toContain("settings file");
    const seen = JSON.stringify([snapshot, texts, log.mock.calls, vi.mocked(console.error).mock.calls.map((call) => call.map(String))]);
    expect(seen).not.toContain(SECRET);
    expect(seen).not.toContain(JSON.stringify(file).slice(1, -1));
  });

  it("draws the present text for an issue that has no cause", () => {
    for (const tool of ["claude", "codex"] as const) {
      const sync = HubSyncReport.parse({
        listFailed: false,
        delivered: [],
        issues: [{ kind: "plugin", name: "alpha-plugin", teamId: "team-1", code: `${tool}_plugin_command_failed`, targetId: tool }],
      });
      expect(card(sync, vietnamese).detail).toContain((vietnamese.hub.issue as Record<string, string>)[`${tool}_plugin_command_failed`]);
    }
  });
});

describe("hooks that are not on, on the team plugin card", () => {
  const row = { kind: "plugin" as const, name: "alpha-plugin", teamId: "team-1" };
  type Tool = "claude" | "codex" | "agy" | "cursor";
  const report = (off: Tool[], more: { code: "claude_plugin_command_failed"; targetId: Tool }[] = []) =>
    HubSyncReport.parse({
      listFailed: false,
      delivered: ["claude", "codex", "cursor"].map((targetId) => ({ ...row, targetId })),
      issues: [...off.map((targetId) => ({ ...row, code: "plugin_hooks_off", targetId })), ...more.map((issue) => ({ ...row, ...issue }))],
    });
  const setSync = (sync: HubSyncReport) => ((hub as { sync?: unknown }).sync = sync);
  const readIn = (locale: unknown) =>
    (translation.current = (key, vars = {}) => {
      const text = key.split(".").reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], locale);
      return typeof text === "string" ? text.replace(/{{(\w+)}}/g, (_match, name: string) => String(vars[name])) : key;
    });
  const draw = () => renderSurface(createElement(SkillHubScreen, { ...screenProps, params: { tab: "team" } } as unknown as PluginScreenProps));
  const line = (tool: string) => `The parts of this plugin that start by themselves are not on in ${tool}.`;
  const retries = (surface: ReturnType<typeof draw>) => surface.press.filter((item) => item.testID === "hub-hooks-retry:item-1");
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  let root = "";

  beforeEach(() => {
    readIn(english);
    statusData = connectedStatus;
    countsData = DEFAULT_COUNTS;
  });
  afterEach(async () => {
    translation.current = null;
    delete (hub as { sync?: unknown }).sync;
    rescanHandler = async () => ({ state: "signed_out" });
    statusData = connectedStatus;
    vi.restoreAllMocks();
    if (root) await rm(root, { recursive: true, force: true });
    root = "";
  });

  it("names Codex only after a real pass in which Codex did not answer and Cursor turned its hooks on", async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "hooks-card-")));
    const home = join(root, "home");
    const codexHome = join(home, "codex-home");
    await mkdir(codexHome, { recursive: true });
    await mkdir(join(root, "store"), { recursive: true });
    const store = createStore(join(root, "store"));
    const dir = join(home, ".agent-memory", "plugins", "alpha-plugin");
    const files: [string, unknown][] = [
      ["plugin.json", { name: "alpha-plugin", version: "1.0.0" }],
      [".codex-plugin/plugin.json", { name: "alpha-plugin", version: "1.0.0" }],
      ["hooks/cursor-hooks.json", { version: 1, hooks: { sessionStart: [{ command: 'node "alpha-plugin_DIR/hooks/start.js"' }] } }],
    ];
    for (const [rel, value] of files) {
      await mkdir(join(dir, rel, ".."), { recursive: true });
      await writeFile(join(dir, rel), JSON.stringify(value));
    }
    await store.writeManaged({
      version: 1,
      symlinks: [],
      agyPlugins: [],
      cursorPlugins: [],
      claudePlugins: [],
      codexPlugins: [],
      catalogItems: [{ ...row, itemId: "item-1", version: 2, ...(await sealTree(dir)) }],
    });
    const codex = fakeCodex(join(codexHome, "config.toml"), [], join(codexHome, "plugins", "cache"));
    const managed = await createManagedHome({
      store,
      paths: resolvePaths({ SHELL: "/bin/zsh", CODEX_HOME: codexHome }, home),
      env: { PATH: join(root, "no-such-bin") },
      systemDirs: [],
      detect: async () => ["codex", "cursor"],
      runCodex: codex.run,
      listCodexHooks: async () => "no_answer",
    }).reconcile();
    const sync = buildSyncReport({
      pulled: { userId: "u-1", listFailed: false, issues: [] } as unknown as Parameters<typeof buildSyncReport>[0]["pulled"],
      report: managed,
      owners: new Map([["plugin\0alpha-plugin", "team-1"]]),
      previous: undefined,
    });
    setSync(HubSyncReport.parse(sync));
    expect(await readFile(join(home, ".cursor", "plugins", "local", "alpha-plugin", ".cursor-plugin", "plugin.json"), "utf8")).toContain("sessionStart");

    const surface = draw();
    const text = surface.texts.join("\n");
    expect(surface.texts).toContain(line("Codex"));
    expect(text).not.toContain(line("Cursor"));
    expect(text).not.toContain("problem(s)");
    expect(retries(surface)).toHaveLength(1);
  });

  it("draws one line for each tool in the order of the tools, one button, and no count for them", () => {
    setSync(report(["cursor", "codex"]));
    const surface = draw();
    const lines = surface.texts.filter((text) => text.startsWith("The parts of this plugin"));
    expect(lines).toEqual([line("Codex"), line("Cursor")]);
    expect(retries(surface).map((item) => [item.label, item.disabled])).toEqual([["Try again", false]]);
    expect(surface.texts.join("\n")).not.toContain("problem(s)");

    setSync(report(["cursor", "codex"], [{ code: "claude_plugin_command_failed", targetId: "claude" }]));
    surface.rerender();
    expect(surface.texts).toContain("1 problem(s): open for details");
  });

  it("lists each tool once in the detail, with the text that names it", () => {
    setSync(report(["codex", "cursor"]));
    const surface = draw();
    const grid = surface.texts.length;
    surface.press.find((item) => item.label === "alpha-plugin")?.onPress?.();
    surface.rerender();
    const detail = surface.texts.slice(grid);
    expect(detail.filter((text) => text.includes("start by themselves"))).toEqual([line("Codex"), line("Cursor")]);
    expect(detail.join("")).not.toContain("Codex: ");
  });

  it("asks for one install at a press, waits with the button off, and goes when the next report has no hooks off", async () => {
    setSync(report(["codex"]));
    let release!: (value: unknown) => void;
    const calls: unknown[][] = [];
    rescanHandler = (input, name) => {
      calls.push([name, input]);
      return new Promise((resolve) => (release = resolve));
    };
    const surface = draw();
    retries(surface)[0]!.onPress!();
    await settle();
    surface.rerender();
    expect(calls).toEqual([["team.install", { teamId: "team-1", name: "alpha-plugin" }]]);
    expect(retries(surface)[0]!.disabled).toBe(true);
    expect(surface.texts).toContain("Installing…");

    // It still fails: the line and the button stay, and the button works again.
    release({ ok: true });
    await settle();
    surface.rerender();
    expect(surface.texts).toContain(line("Codex"));
    expect(retries(surface)[0]!.disabled).toBe(false);

    retries(surface)[0]!.onPress!();
    await settle();
    setSync(report([]));
    release({ ok: true });
    await settle();
    surface.rerender();
    expect(calls).toHaveLength(2);
    expect(surface.texts.join("\n")).not.toContain("start by themselves");
    expect(retries(surface)).toEqual([]);
  });

  it("has the button off while another change of the plugin runs, and no button without a connection", async () => {
    setSync(report(["codex"]));
    rescanHandler = () => new Promise(() => {});
    const surface = draw();
    surface.press.find((item) => item.testID === "hub-team-action:item-1")!.onPress!();
    await settle();
    surface.rerender();
    expect(retries(surface)[0]!.disabled).toBe(true);

    statusData = { state: "signed_out", origin: "https://panel.example" };
    surface.rerender();
    expect(retries(surface)).toEqual([]);
  });

  it("says the same in Vietnamese", () => {
    readIn(vietnamese);
    setSync(report(["agy"]));
    const surface = draw();
    expect(surface.texts).toContain("Phần tự chạy của plugin chưa bật được ở Antigravity.");
    expect(retries(surface).map((item) => item.label)).toEqual(["Thử lại"]);
  });
});
