import { describe, expect, it, vi } from "vitest";
import type { PluginClientContext } from "@getpaseo/plugin/client";

vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator",
  Pressable: "Pressable",
  StyleSheet: { create: (styles: unknown) => styles },
  Text: "Text",
  View: "View",
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon",
  Modal: Object.assign(function Modal(props: { children?: unknown }) {
    return props.children;
  }, { Content: function Content(props: { children?: unknown }) { return props.children; } }),
  ScrollView: "ScrollView",
  SettingsAction: "SettingsAction",
  SettingsCard: "SettingsCard",
  SettingsInput: "SettingsInput",
  SettingsRow: "SettingsRow",
  SettingsSection: "SettingsSection",
  SettingsSelect: "SettingsSelect",
  SettingsSwitch: "SettingsSwitch",
  SidebarRow: "SidebarRow",
  TextInput: "TextInput",
  copyText: async () => undefined,
  useToast: () => ({ show() {}, error() {} }),
}));

vi.mock("../client/skill-hub-screen", () => ({
  SkillHubScreen: () => null,
}));

import contribute, { AgentMemorySidebarItem } from "../index.client";
import { messages } from "../client/messages";

function host(fail?: "screen" | "sidebar" | "cleanup") {
  const removed: string[] = [];
  const added: Array<{ kind: string; id: string; title: unknown; Component?: (props: unknown) => unknown }> = [];
  const client = {
    addSettingsScreen(input: { id: string; title: unknown }) {
      added.push({ kind: "settings", id: input.id, title: input.title });
      return () => {
        removed.push("account");
      };
    },
    addScreen(input: { id: string; title: unknown; Component?: (props: unknown) => unknown }) {
      if (fail === "screen") throw new Error("screen failed");
      added.push({ kind: "screen", id: input.id, title: input.title, Component: input.Component });
      return () => removed.push("screen");
    },
    addSidebarHeaderItem(input: { id: string; title: unknown }) {
      if (fail === "sidebar") throw new Error("sidebar failed");
      added.push({ kind: "sidebar", id: input.id, title: input.title });
      return () => {
        removed.push("sidebar");
        if (fail === "cleanup") throw new Error("cleanup");
      };
    },
    openScreen: vi.fn(),
    openSettings: vi.fn(),
  };
  return { client: client as unknown as PluginClientContext, added, removed, openScreen: client.openScreen };
}

describe("client registration", () => {
  it("registers account, the skill hub screen and the agent-memory sidebar", () => {
    const { client, added } = host();
    const cleanup = contribute(client);
    expect(added.map((item) => [item.kind, item.id])).toEqual([
      ["settings", "account"],
      ["screen", "skill-hub"],
      ["sidebar", "agent-memory"],
    ]);
    expect(added[0]?.title).toEqual(messages.message("screenTitle"));
    expect(added[1]?.title).toEqual(messages.message("hub.title"));
    expect(added[2]?.title).toBe("agent-memory");
    cleanup();
  });

  it("opens the skill hub from the sidebar and marks that screen active", () => {
    const openScreen = vi.fn();
    const idle = AgentMemorySidebarItem({ currentScreen: null, openScreen } as never);
    expect(idle.props.icon).toBe("Brain");
    expect(idle.props.active).toBe(false);
    idle.props.onPress();
    expect(openScreen).toHaveBeenCalledWith({ screenId: "skill-hub", params: { tab: "home" } });

    const active = AgentMemorySidebarItem({
      currentScreen: { screenId: "skill-hub", params: { tab: "skills" } },
      openScreen,
    } as never);
    expect(active.props.active).toBe(true);
  });

  it("rolls back earlier registrations when a later one throws", () => {
    const screen = host("screen");
    expect(() => contribute(screen.client)).toThrow(/screen failed/);
    expect(screen.removed).toEqual(["account"]);

    const sidebar = host("sidebar");
    expect(() => contribute(sidebar.client)).toThrow(/sidebar failed/);
    expect(sidebar.removed).toEqual(["screen", "account"]);
  });

  it("cleans up every registration once, even when one remover throws", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const { client, removed } = host("cleanup");
      const cleanup = contribute(client);
      cleanup();
      cleanup();
      expect(removed).toEqual(["sidebar", "screen", "account"]);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps openScreen and openSettings stable and catches a rejected cleanup", async () => {
    const { client, added } = host();
    const cleanup = contribute(client);
    const screen = added.find((item) => item.kind === "screen");
    const props = { params: { tab: "home" } };
    const first = screen?.Component?.(props) as { props?: { openScreen?: unknown; openSettings?: unknown } };
    const second = screen?.Component?.(props) as { props?: { openScreen?: unknown; openSettings?: unknown } };
    expect(first.props?.openScreen).toBeTypeOf("function");
    expect(first.props?.openScreen).toBe(second.props?.openScreen);
    expect(first.props?.openSettings).toBe(second.props?.openSettings);
    cleanup();

    const errors: unknown[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((message: unknown) => {
      errors.push(message);
    });
    const removed: string[] = [];
    const asyncClient = {
      addSettingsScreen() {
        return () => Promise.reject(new Error("secret-path"));
      },
      addScreen() {
        return () => removed.push("screen");
      },
      addSidebarHeaderItem() {
        return () => removed.push("sidebar");
      },
      openScreen() {},
      openSettings() {},
    };
    try {
      const asyncCleanup = contribute(asyncClient as unknown as PluginClientContext);
      asyncCleanup();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(removed).toEqual(["sidebar", "screen"]);
      expect(errors.join("\n")).toContain("client cleanup failed (Error)");
      expect(errors.join("\n")).not.toContain("secret-path");
    } finally {
      spy.mockRestore();
    }
  });
});
