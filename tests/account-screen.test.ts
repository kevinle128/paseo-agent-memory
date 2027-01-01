import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { renderSurface } from "./render-surface";

const ops: string[] = [];
let statusMode: "connected" | "signed_out" = "connected";
let rpcReply: unknown;
const rpcInputs: unknown[] = [];
const saved: unknown[] = [];

vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator",
  Pressable: "Pressable",
  StyleSheet: { create: (styles: unknown) => styles },
  Text: "Text",
  View: "View",
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  ScrollView: "ScrollView",
  SettingsAction: "SettingsAction",
  SettingsCard: "SettingsCard",
  SettingsInput: "SettingsInput",
  SettingsRow: "SettingsRow",
  SettingsSection: "SettingsSection",
  SettingsSwitch: "SettingsSwitch",
  TextInput: "TextInput",
  copyText: async (text: string) => void ops.push(`copy:${text}`),
  useToast: () => ({ show() {}, error: (message: string) => void ops.push(`toast:${message}`) }),
}));

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: () => ({ message: (key: string) => key, resources: { en: {} } }),
  openExternalUrl: async () => undefined,
  useTranslation: () => ({ locale: "en", t: (key: string) => key }),
  useRpc: (contract: { name: string }) => async (input?: unknown) => {
    ops.push(`rpc:${contract.name}`);
    rpcInputs.push(input);
    return rpcReply ?? signedOut;
  },
  useSettings: (definition: { id: string }) => ({
    status: "ready",
    values: definition.id === "mcp"
      ? { enabled: true }
      : definition.id === "git-capture"
      ? { enabled: false }
      : { baseUrl: "https://panel.example", deviceName: "", instanceId: "default" },
    revision: 1,
    saving: false,
    saveError: null,
    error: null,
    save: async (values: unknown) => {
      ops.push(`save:${definition.id}`);
      saved.push(values);
      return true;
    },
    reload() {},
    reset() {},
  }),
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({
    data: statusMode === "connected" ? connected : signedOut,
    isError: false,
    isFetching: false,
  }),
  useQueryClient: () => ({
    getQueryData: () => undefined,
    cancelQueries: async (filters?: { queryKey: readonly unknown[] }) => {
      if (filters) ops.push(`cancel:${filters.queryKey[0]}`);
    },
    setQueryData() {},
    removeQueries(filters: { queryKey: readonly unknown[]; type?: string }) {
      ops.push(`remove:${filters.queryKey[0]}:${filters.type ?? "all"}`);
    },
    resetQueries(filters: { queryKey: readonly unknown[]; type?: string }) {
      ops.push(`reset:${filters.queryKey[0]}:${filters.type ?? "all"}`);
    },
    invalidateQueries(filters: { queryKey: readonly unknown[] }) {
      ops.push(`invalidate:${filters.queryKey[0]}`);
    },
  }),
}));

import { AccountScreen } from "../client/account-screen";

const connected = {
  state: "connected" as const,
  origin: "https://panel.example",
  account: { username: "ada", email: "ada@example.com" },
  teams: [{ name: "studio" }],
  deviceName: "laptop",
  expiresAt: "2026-12-01T00:00:00.000Z",
  renewDue: false,
  setup: {
    configuredAt: "2026-01-01T00:00:00.000Z",
    harnesses: [{ id: "claude" as const, state: "configured" as const }],
  },
};

const signedOut = {
  state: "signed_out" as const,
  origin: "https://panel.example",
};

const props = {
  theme: { colors: new Proxy({}, { get: () => "#111" }) },
  host: { id: "host", label: "Host" },
  layout: { compact: true, platform: "web" as const },
} as PluginSurfaceProps;

describe("AccountScreen", () => {
  it("keeps login, MCP, tool setup and connection, and does not render local skills", () => {
    statusMode = "signed_out";
    const loggedOut = renderSurface(createElement(AccountScreen, props)).texts.join("\n");
    expect(loggedOut).toContain("loginBtn");
    expect(loggedOut).toContain("connTitle");
    expect(loggedOut).not.toContain("localSkillsTitle");

    statusMode = "connected";
    const loggedIn = renderSurface(createElement(AccountScreen, props)).texts.join("\n");
    expect(loggedIn).toContain("okTitle");
    expect(loggedIn).toContain("mcpSwitch");
    expect(loggedIn).toContain("setupTitle");
    expect(loggedIn).toContain("harness.claude");
    expect(loggedIn).toContain("logout");
    expect(loggedIn).toContain("connTitle");
    expect(loggedIn).not.toContain("localSkillsTitle");
    expect(loggedIn).not.toContain("LocalSkillsSection");
  });

  it("saves each switch of the connected screen in its own document", () => {
    statusMode = "connected";
    ops.length = 0;
    saved.length = 0;
    const { selects } = renderSurface(createElement(AccountScreen, props));
    // A switch sends a boolean; the renderer types every changed value as text.
    const change = (label: string, value: boolean) => (selects.find((item) => item.label === label)?.onValueChange as ((value: boolean) => void) | undefined)?.(value);
    change("gitSwitch", true);
    change("mcpSwitch", false);
    expect(ops).toEqual(["save:git-capture", "save:mcp"]);
    expect(saved).toEqual([{ enabled: true }, { enabled: false }]);
  });

  it("shows the key login next to the VTC login and that sends the key once and clears the field", async () => {
    statusMode = "signed_out";
    ops.length = 0;
    const closed = renderSurface(createElement(AccountScreen, props));
    // Both choices are visible at once, with a separator between them.
    expect(closed.press.map((item) => item.label)).toEqual(expect.arrayContaining(["loginBtn", "keyLoginBtn"]));
    expect(closed.texts).toContain("loginOr");
    // The screen's other inputs (the connection form) stay; the key field is the one with the key placeholder.
    const field = () => closed.inputs.find((item) => item.placeholder === "keyLoginPlaceholder");
    expect(field()).toBeDefined();
    field()?.onChangeText("  personal-key-xyz  ");
    closed.rerender();
    expect(field()?.value).toBe("  personal-key-xyz  ");
    rpcInputs.length = 0;
    await closed.press.find((item) => item.label === "keyLoginBtn")?.onPress?.();
    expect(ops).toContain("rpc:account.login-key");
    expect(rpcInputs).toEqual([{ userKey: "personal-key-xyz" }]);
    closed.rerender();
    expect(field()?.value).toBe("");
  });

  it("copies the device key without rendering it", async () => {
    statusMode = "connected";
    ops.length = 0;
    rpcReply = { key: "device-key-xyz" };
    try {
      const rendered = renderSurface(createElement(AccountScreen, props));
      await rendered.press.find((item) => item.label === "keyCopyBtn")?.onPress?.();
      expect(ops).toEqual(["rpc:account.copy-key", "copy:device-key-xyz"]);
      rendered.rerender();
      expect(rendered.texts.join("\n")).not.toContain("device-key-xyz");
      rpcReply = { key: null };
      ops.length = 0;
      await rendered.press.find((item) => item.label === "keyCopyBtn")?.onPress?.();
      expect(ops).toEqual(["rpc:account.copy-key", "toast:keyCopyNone"]);
    } finally {
      rpcReply = undefined;
    }
  });

  it("shows Codex hooks that Codex does not trust with their own message and a Try again button that runs the installer", async () => {
    statusMode = "connected";
    ops.length = 0;
    const saved = connected.setup.harnesses;
    connected.setup.harnesses = [{ id: "codex", state: "partial", error: "codex_hooks_untrusted", failures: [{ step: "hook", error: "codex_hooks_untrusted" }] }] as never;
    try {
      const rendered = renderSurface(createElement(AccountScreen, props));
      const text = rendered.texts.join("\n");
      expect(text).toContain("harnessErrors.codex_hooks_untrusted");
      expect(text).toContain("harnessFixes.codex_hooks_untrusted");
      expect(rendered.press.map((item) => item.label)).toContain("tryAgain");
      expect(rendered.press.map((item) => item.label)).not.toContain("installHook");
      rpcInputs.length = 0;
      await rendered.press.find((item) => item.label === "tryAgain")?.onPress?.();
      expect(ops).toContain("rpc:account.install-hook");
      expect(rpcInputs).toEqual([{ id: "codex" }]);
    } finally {
      connected.setup.harnesses = saved;
    }
  });

  it("has no add-account card and no account-in-use card: accounts come from the team pool", async () => {
    statusMode = "connected";
    ops.length = 0;
    const rendered = renderSurface(createElement(AccountScreen, props));
    const text = rendered.texts.join("\n");
    expect(text).not.toContain("addTitle");
    expect(text).not.toContain("swTitle");
    expect(rendered.press.filter((item) => item.label?.startsWith("swBtn"))).toEqual([]);
    expect(ops.filter((op) => op.startsWith("rpc:account.add") || op.startsWith("rpc:account.switch"))).toEqual([]);
  });

  it("clears inventory and skill hub caches on logout and after the connection save", async () => {
    statusMode = "connected";
    ops.length = 0;
    const rendered = renderSurface(createElement(AccountScreen, props));
    rendered.press.find((item) => item.label === "logout")?.onPress?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(ops).toContain("cancel:local-inventory");
    expect(ops).toContain("cancel:skill-hub");
    expect(ops).toContain("remove:local-inventory:all");
    expect(ops).toContain("remove:skill-hub:all");

    ops.length = 0;
    const again = renderSurface(createElement(AccountScreen, props));
    await again.press.find((item) => item.label === "save")?.onPress?.();
    expect(ops).toContain("save:connection");
    expect(ops).toContain("cancel:local-inventory");
    expect(ops).toContain("cancel:skill-hub");
    expect(ops).toContain("remove:local-inventory:inactive");
    expect(ops).toContain("remove:skill-hub:inactive");
    expect(ops).toContain("reset:local-inventory:active");
    expect(ops).toContain("reset:skill-hub:active");
    expect(ops).toContain("invalidate:account-status");
  });
});
