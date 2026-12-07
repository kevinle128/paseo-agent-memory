import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import type { PublishInput, PublishPreview, PublishPreviewInput, PublishResult } from "../shared/publish";
import type { HubBranchCode } from "../shared/skill-hub";
import { renderSurface } from "./render-surface";

vi.mock("react-native", () => ({
  Pressable: "Pressable",
  StyleSheet: { create: (styles: unknown) => styles },
  Text: "Text",
  View: "View",
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Modal: Object.assign(function Modal(props: { children?: unknown; open?: boolean }) {
    return props.open ? props.children ?? null : null;
  }, {
    Content: function Content(props: { children?: unknown }) {
      return props.children ?? null;
    },
  }),
  SettingsSelect: "SettingsSelect",
  TextInput: "TextInput",
}));

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: () => ({ message: (key: string) => key, resources: { en: {} } }),
  useTranslation: () => ({
    locale: "en",
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key} ${JSON.stringify(vars)}` : key),
  }),
  useRpc: (rpc: { name: string }) => (input: unknown) =>
    rpc.name === "skill.publish-preview" ? previewHandler(input as PublishPreviewInput) : publishHandler(input as PublishInput),
}));

import { PublishDialog, formatBytes, type TeamPluginChoice } from "../client/publish-dialog";

let previewHandler: (input: PublishPreviewInput) => Promise<PublishPreview>;
let publishHandler: (input: PublishInput) => Promise<PublishResult>;

const READY: PublishPreview = {
  state: "ok",
  folder: "~/skills/cocos-build-ios",
  files: [
    { path: "SKILL.md", bytes: 3100 },
    { path: "scripts/build.sh", bytes: 1400 },
    { path: ".env", bytes: 20, skipped: "secret" },
    { path: ".git/", bytes: 0, skipped: "git" },
  ],
  sentBytes: 4500,
  defaultName: "cocos-build-ios",
  teams: [{ teamId: "team-a", name: "game-studio" }],
};

const styles = new Proxy({}, { get: () => ({}) }) as never;

function mount(
  props: {
    open?: boolean;
    skillName?: string | null;
    pluginKey?: string | null;
    teamPlugins?: TeamPluginChoice[];
    catalogError?: HubBranchCode;
    onPublished?: () => void;
    onClose?: () => void;
  } = {},
) {
  const onPublished = props.onPublished ?? vi.fn();
  const onClose = props.onClose ?? vi.fn();
  const element = (open: boolean) =>
    createElement(PublishDialog, {
      open,
      skillName: props.skillName ?? null,
      pluginKey: props.pluginKey ?? null,
      ...(props.teamPlugins ? { teamPlugins: props.teamPlugins } : {}),
      ...(props.catalogError ? { catalogError: props.catalogError } : {}),
      styles,
      onClose,
      onPublished,
    });
  const surface = renderSurface(element(props.open ?? true));
  return { surface, onPublished, onClose, element };
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

function press(surface: ReturnType<typeof renderSurface>, testID: string) {
  const hit = surface.press.find((item) => item.testID === testID);
  expect(hit, `no button ${testID}`).toBeDefined();
  hit!.onPress?.();
}

describe("PublishDialog", () => {
  it("checks a typed folder, then publishes it and reports the version", async () => {
    previewHandler = vi.fn(async () => READY);
    publishHandler = vi.fn(async () => ({ state: "ok", version: 4, fileCount: 2, unchanged: false }) as PublishResult);
    const { surface, onPublished } = mount();
    expect(surface.press.find((item) => item.testID === "publish-check")?.disabled).toBe(true);

    surface.inputs.find((item) => item.placeholder === "publish.sourcePlaceholder")!.onChangeText("  ~/skills/cocos-build-ios  ");
    surface.rerender();
    press(surface, "publish-check");
    await flush();
    surface.rerender();

    expect(previewHandler).toHaveBeenCalledWith({ kind: "plugin", source: { path: "~/skills/cocos-build-ios" } });
    const shown = surface.texts.join("\n");
    expect(shown).toContain("SKILL.md");
    expect(shown).toContain(".env");
    expect(shown).toContain("publish.reasons.secret");
    expect(shown).toContain("publish.reasons.git");
    expect(shown).toContain('publish.folder {"folder":"~/skills/cocos-build-ios"}');
    expect(shown).toContain('publish.filesTitle {"count":2,"size":"4.4 KB"}');
    expect(surface.inputs.find((item) => item.value === "cocos-build-ios")).toBeDefined();

    press(surface, "publish-submit");
    await flush();
    surface.rerender();
    expect(publishHandler).toHaveBeenCalledWith({
      kind: "plugin",
      source: { path: "~/skills/cocos-build-ios" },
      name: "cocos-build-ios",
      description: "",
      teamId: "team-a",
      reviewedPaths: ["SKILL.md", "scripts/build.sh"],
      includePaths: ["SKILL.md", "scripts/build.sh"],
    });
    expect(surface.texts.join("\n")).toContain("publish.doneTitle");
    expect(surface.texts.join("\n")).toContain('publish.done {"name":"cocos-build-ios","version":4}');
    expect(onPublished).toHaveBeenCalledTimes(1);
  });

  it("drops a file the admin unticks, and will not publish with nothing left", async () => {
    previewHandler = vi.fn(async () => READY);
    publishHandler = vi.fn(async () => ({ state: "ok", version: 1, fileCount: 1, unchanged: false }) as PublishResult);
    const { surface } = mount({ pluginKey: "cocos-build-ios@market" });
    await flush();
    surface.rerender();
    press(surface, "publish-file-scripts/build.sh");
    surface.rerender();
    expect(surface.texts.join("\n")).toContain('"count":1');
    press(surface, "publish-submit");
    await flush();
    expect((publishHandler as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toMatchObject({
      reviewedPaths: ["SKILL.md", "scripts/build.sh"],
      includePaths: ["SKILL.md"],
    });
  });

  it("publishes the folder it showed, even when the path field changed while it was reading", async () => {
    let release: (value: PublishPreview) => void = () => {};
    previewHandler = vi.fn(() => new Promise<PublishPreview>((resolve) => { release = resolve; }));
    publishHandler = vi.fn(async () => ({ state: "ok", version: 1, fileCount: 2, unchanged: false }) as PublishResult);
    const { surface } = mount();
    const field = () => surface.inputs.find((item) => item.placeholder === "publish.sourcePlaceholder")!;
    field().onChangeText("/folder-a");
    surface.rerender();
    press(surface, "publish-check");
    surface.rerender();
    expect(field().editable).toBe(false);
    field().onChangeText("/folder-b");
    release(READY);
    await flush();
    surface.rerender();
    press(surface, "publish-submit");
    await flush();
    expect(publishHandler).toHaveBeenCalledWith(expect.objectContaining({ source: { path: "/folder-a" }, kind: "plugin" }));
  });

  it("sends one publish for a fast double press", async () => {
    previewHandler = vi.fn(async () => READY);
    let release: (value: PublishResult) => void = () => {};
    publishHandler = vi.fn(() => new Promise<PublishResult>((resolve) => { release = resolve; }));
    const { surface } = mount({ pluginKey: "cocos-build-ios@market" });
    await flush();
    surface.rerender();
    press(surface, "publish-submit");
    press(surface, "publish-submit");
    expect(publishHandler).toHaveBeenCalledTimes(1);
    release({ state: "ok", version: 1, fileCount: 2, unchanged: false });
    await flush();
  });

  it("reloads the hub when the dialog was closed while the publish was running", async () => {
    previewHandler = vi.fn(async () => READY);
    let release: (value: PublishResult) => void = () => {};
    publishHandler = vi.fn(() => new Promise<PublishResult>((resolve) => { release = resolve; }));
    const { surface, onPublished, element } = mount({ pluginKey: "cocos-build-ios@market" });
    await flush();
    surface.rerender();
    press(surface, "publish-submit");
    surface.rerender(element(false));
    release({ state: "ok", version: 2, fileCount: 2, unchanged: false });
    await flush();
    expect(onPublished).toHaveBeenCalledTimes(1);
  });

  it("will not publish when every file is unticked", async () => {
    previewHandler = vi.fn(async () => READY);
    publishHandler = vi.fn();
    const { surface } = mount({ pluginKey: "cocos-build-ios@market" });
    await flush();
    surface.rerender();
    expect(surface.press.find((item) => item.testID === "publish-submit")?.disabled).toBe(false);
    press(surface, "publish-file-SKILL.md");
    surface.rerender();
    press(surface, "publish-file-scripts/build.sh");
    surface.rerender();
    expect(surface.press.find((item) => item.testID === "publish-submit")?.disabled).toBe(true);
    expect(publishHandler).not.toHaveBeenCalled();
  });

  it("offers only a plugin folder for a typed upload", async () => {
    previewHandler = vi.fn(async () => READY);
    const { surface } = mount();
    expect(surface.press.find((item) => item.testID?.startsWith("publish-kind-"))).toBeUndefined();
    expect(surface.texts.join("\n")).not.toContain("publish.kindLabel");
    expect(surface.texts).toContain("publish.lead");
  });

  it("shows the reason when the folder cannot be read, and when Core refuses the publish", async () => {
    previewHandler = vi.fn(async () => ({ state: "error", code: "not_a_plugin" }) as PublishPreview);
    publishHandler = vi.fn(async () => ({ state: "error", code: "forbidden" }) as PublishResult);
    const first = mount();
    first.surface.inputs.find((item) => item.placeholder === "publish.sourcePlaceholder")!.onChangeText("/x");
    first.surface.rerender();
    press(first.surface, "publish-check");
    await flush();
    first.surface.rerender();
    expect(first.surface.texts).toContain("publishErrors.not_a_plugin");

    previewHandler = vi.fn(async () => READY);
    const { surface, onPublished } = mount({ pluginKey: "cocos-build-ios@market" });
    await flush();
    surface.rerender();
    press(surface, "publish-submit");
    await flush();
    surface.rerender();
    expect(surface.texts).toContain("publishErrors.forbidden");
    expect(surface.texts.join("\n")).not.toContain("publish.doneTitle");
    expect(onPublished).not.toHaveBeenCalled();
    // The review stays, so the admin can fix the name and try again.
    expect(surface.press.find((item) => item.testID === "publish-submit")).toBeDefined();
  });

  it("treats a thrown RPC as an unexpected answer", async () => {
    previewHandler = vi.fn(async () => {
      throw new Error("boom");
    });
    const { surface } = mount({ pluginKey: "x@market" });
    await flush();
    surface.rerender();
    expect(surface.texts).toContain("publishErrors.bad_response");
  });

  it("ignores an old preview that arrives after the dialog was closed and opened again", async () => {
    const pending: ((value: PublishPreview) => void)[] = [];
    previewHandler = vi.fn(() => new Promise<PublishPreview>((resolve) => { pending.push(resolve); }));
    publishHandler = vi.fn();
    const { surface, element } = mount({ pluginKey: "cocos-build-ios@market" });
    surface.rerender(element(false));
    surface.rerender(element(true));
    expect(pending).toHaveLength(2);
    // The first read finishes now. Without the guard it would show its list and hide the second read.
    pending[0]!({ ...READY, defaultName: "old-copy" } as PublishPreview);
    await flush();
    surface.rerender();
    expect(surface.texts).toContain("publish.checking");
    expect(surface.texts.join("\n")).not.toContain("SKILL.md");
    pending[1]!(READY);
    await flush();
    surface.rerender();
    expect(surface.texts.join("\n")).toContain("SKILL.md");
    expect(surface.inputs.find((item) => item.value === "cocos-build-ios")).toBeDefined();
  });

  it("lets a fixed-source dialog retry a failed preview and re-check after a changed error", async () => {
    let calls = 0;
    previewHandler = vi.fn(async () => (++calls === 1 ? ({ state: "error", code: "network" } as PublishPreview) : READY));
    publishHandler = vi.fn(async () => ({ state: "error", code: "changed" }) as PublishResult);
    const { surface } = mount({ pluginKey: "cocos-build-ios@market" });
    await flush();
    surface.rerender();
    expect(surface.texts).toContain("publishErrors.network");
    press(surface, "publish-retry");
    await flush();
    surface.rerender();
    expect(surface.texts.join("\n")).toContain("SKILL.md");

    press(surface, "publish-submit");
    await flush();
    surface.rerender();
    expect(surface.texts).toContain("publishErrors.changed");
    press(surface, "publish-recheck");
    await flush();
    surface.rerender();
    expect(previewHandler).toHaveBeenCalledTimes(3);
  });

  it("ignores Back pressed before busy re-renders during an in-flight publish", async () => {
    previewHandler = vi.fn(async () => READY);
    let release: (value: PublishResult) => void = () => {};
    publishHandler = vi.fn(() => new Promise<PublishResult>((resolve) => { release = resolve; }));
    const { surface } = mount();
    surface.inputs.find((item) => item.placeholder === "publish.sourcePlaceholder")!.onChangeText("/folder-a");
    surface.rerender();
    press(surface, "publish-check");
    await flush();
    surface.rerender();
    // Press submit and immediately press Back before a rerender disables Back.
    press(surface, "publish-submit");
    press(surface, "publish-back");
    release({ state: "error", code: "forbidden" });
    await flush();
    surface.rerender();
    // Dialog stayed in review and is no longer stuck busy: publish can run again.
    expect(surface.press.find((item) => item.testID === "publish-submit")?.disabled).toBe(false);
  });

  it("selects a non-default team when multiple teams exist", async () => {
    const multiTeam: PublishPreview = {
      ...READY,
      teams: [
        { teamId: "team-a", name: "game-studio" },
        { teamId: "team-b", name: "tools" },
      ],
    };
    previewHandler = vi.fn(async () => multiTeam);
    publishHandler = vi.fn(async () => ({ state: "ok", version: 1, fileCount: 2, unchanged: false }) as PublishResult);
    const { surface } = mount();
    surface.inputs.find((item) => item.placeholder === "publish.sourcePlaceholder")!.onChangeText("/plugins/my-plugin");
    surface.rerender();
    press(surface, "publish-check");
    await flush();
    surface.rerender();
    expect(previewHandler).toHaveBeenCalledWith({ kind: "plugin", source: { path: "/plugins/my-plugin" } });

    surface.selects.find((item) => item.label === "publish.teamLabel")?.onValueChange?.("team-b");
    surface.rerender();
    press(surface, "publish-submit");
    await flush();
    expect(publishHandler).toHaveBeenCalledWith(expect.objectContaining({ kind: "plugin", teamId: "team-b" }));
  });
});

describe("formatBytes", () => {
  it("prints bytes, KB and MB", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(4500)).toBe("4.4 KB");
    expect(formatBytes(2_500_000)).toBe("2.4 MB");
  });
});

const PACK: TeamPluginChoice = { teamId: "team-a", name: "pack", teamName: "game-studio", description: "team pack" };

describe("PublishDialog for a plugin Claude Code installed", () => {
  const PLUGIN_READY: PublishPreview = {
    ...READY,
    folder: "~/.claude/plugins/cache/market/pengi/5.3.3",
    files: [
      { path: ".claude-plugin/plugin.json", bytes: 600 },
      { path: "skills/pengi/SKILL.md", bytes: 9800 },
    ],
    defaultName: "pengi",
  };

  it("checks the plugin by key alone, explains what happens after approval, and publishes the same source", async () => {
    previewHandler = vi.fn(async () => PLUGIN_READY);
    publishHandler = vi.fn(async () => ({ state: "ok", version: 1, fileCount: 2, unchanged: false }) as PublishResult);
    const { surface, onPublished } = mount({ pluginKey: "pengi@market" });
    surface.rerender();
    expect(surface.texts.join("\n")).toContain('publish.fromPlugin {"name":"pengi"}');
    await flush();
    surface.rerender();

    expect(previewHandler).toHaveBeenCalledWith({ kind: "plugin", source: { claudePlugin: "pengi@market" } });
    const shown = surface.texts.join("\n");
    expect(shown).toContain("publish.afterTitle");
    expect(shown).toContain("publish.afterText");
    expect(surface.inputs.find((item) => item.placeholder === "publish.sourcePlaceholder")).toBeUndefined();
    expect(surface.inputs.find((item) => item.value === "pengi")).toBeDefined();

    press(surface, "publish-submit");
    await flush();
    surface.rerender();
    expect(publishHandler).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "plugin", source: { claudePlugin: "pengi@market" }, name: "pengi", reviewedPaths: [".claude-plugin/plugin.json", "skills/pengi/SKILL.md"] }),
    );
    expect(onPublished).toHaveBeenCalledTimes(1);
  });

  it("checks the same plugin again from the review and from an error", async () => {
    previewHandler = vi.fn(async () => ({ state: "error", code: "too_large" }) as PublishPreview);
    const { surface } = mount({ pluginKey: "pengi@market" });
    await flush();
    surface.rerender();
    expect(surface.texts).toContain("publishErrors.too_large");
    previewHandler = vi.fn(async () => PLUGIN_READY);
    press(surface, "publish-retry");
    await flush();
    surface.rerender();
    expect(previewHandler).toHaveBeenCalledWith({ kind: "plugin", source: { claudePlugin: "pengi@market" } });
    previewHandler = vi.fn(async () => PLUGIN_READY);
    press(surface, "publish-recheck");
    await flush();
    expect(previewHandler).toHaveBeenCalledWith({ kind: "plugin", source: { claudePlugin: "pengi@market" } });
  });

  it("does not show the approval note for a skill added to a team plugin or a typed folder", async () => {
    previewHandler = vi.fn(async () => READY);
    const { surface } = mount({ skillName: "cocos-build-ios", teamPlugins: [PACK] });
    press(surface, "publish-check");
    await flush();
    surface.rerender();
    expect(surface.texts.join("\n")).toContain("SKILL.md");
    expect(surface.texts.join("\n")).not.toContain("publish.afterText");

    previewHandler = vi.fn(async () => PLUGIN_READY);
    const typed = mount();
    typed.surface.inputs.find((item) => item.placeholder === "publish.sourcePlaceholder")!.onChangeText("/plugins/pengi");
    typed.surface.rerender();
    press(typed.surface, "publish-check");
    await flush();
    typed.surface.rerender();
    expect(typed.surface.texts.join("\n")).toContain(".claude-plugin/plugin.json");
    expect(typed.surface.texts.join("\n")).not.toContain("publish.afterText");
  });
});

describe("PublishDialog for a plugin Claude Code installed, with other copies", () => {
  const WITH_COPY: PublishPreview = {
    ...READY,
    folder: "~/.claude/plugins/cache/market/pengi/5.3.3",
    defaultName: "pengi",
    otherCopies: [
      { tool: "agy", folder: "~/.gemini/config/plugins/pengi", differ: 2, onlyThere: 1, managed: false },
      { tool: "cursor", folder: "~/.cursor/plugins/local/pengi", differ: 1, onlyThere: 0, managed: true },
    ],
  };

  it("names the other copy and publishes that copy instead when asked", async () => {
    previewHandler = vi.fn(async (input: PublishPreviewInput) =>
      "claudePlugin" in input.source ? WITH_COPY : ({ ...READY, folder: "~/.gemini/config/plugins/pengi", defaultName: "pengi" } as PublishPreview),
    );
    publishHandler = vi.fn(async () => ({ state: "ok", version: 3, fileCount: 2, unchanged: false }) as PublishResult);
    const { surface } = mount({ pluginKey: "pengi@market" });
    await flush();
    surface.rerender();
    expect(surface.texts).toContain('publish.folder {"folder":"~/.claude/plugins/cache/market/pengi/5.3.3"}');
    expect(surface.texts).toContain('publish.otherCopy {"tool":"hub.harness.agy","differ":2,"only":1}');
    // An edited copy that Agent-Memory installed is shown too, with its own label and action.
    expect(surface.texts).toContain('publish.otherCopyManaged {"tool":"hub.harness.cursor","differ":1,"only":0}');
    expect(surface.press.find((item) => item.testID === "publish-use-copy-~/.cursor/plugins/local/pengi")).toBeDefined();
    press(surface, "publish-use-copy-~/.gemini/config/plugins/pengi");
    await flush();
    surface.rerender();
    expect(previewHandler).toHaveBeenLastCalledWith({ kind: "plugin", source: { path: "~/.gemini/config/plugins/pengi" } });
    expect(surface.texts).toContain('publish.folder {"folder":"~/.gemini/config/plugins/pengi"}');
    // Checking again reads the copy now shown, not the Claude copy.
    press(surface, "publish-recheck");
    await flush();
    surface.rerender();
    expect(previewHandler).toHaveBeenLastCalledWith({ kind: "plugin", source: { path: "~/.gemini/config/plugins/pengi" } });
    press(surface, "publish-submit");
    await flush();
    expect(publishHandler).toHaveBeenCalledWith(expect.objectContaining({ source: { path: "~/.gemini/config/plugins/pengi" }, name: "pengi" }));
  });
});

describe("PublishDialog adding a skill to a team plugin", () => {
  const ADD_READY: PublishPreview = {
    state: "ok",
    folder: "~/.claude/skills/cocos-build-ios",
    files: [
      { path: ".claude-plugin/plugin.json", bytes: 30 },
      { path: "skills/cocos-build-ios/SKILL.md", bytes: 3100 },
    ],
    sentBytes: 3130,
    defaultName: "pack",
    teams: [{ teamId: "team-a", name: "game-studio" }],
  };
  const OTHER: TeamPluginChoice = { teamId: "team-b", name: "tools-pack", teamName: "tools", description: "tools" };

  it("picks a team plugin, checks the merged package, and publishes it under the plugin's name", async () => {
    previewHandler = vi.fn(async () => ADD_READY);
    publishHandler = vi.fn(async () => ({ state: "ok", version: 4, fileCount: 2, unchanged: false, personalCopy: "deleted" }) as PublishResult);
    const { surface, onPublished } = mount({ skillName: "cocos-build-ios", teamPlugins: [PACK, OTHER] });
    // Nothing is read until a plugin is picked and checked.
    expect(previewHandler).not.toHaveBeenCalled();
    expect(surface.texts).toContain("publish.addLead {\"name\":\"cocos-build-ios\"}");
    const select = surface.selects.find((item) => item.label === "publish.pluginLabel");
    expect(surface.texts).toEqual(expect.arrayContaining(["pack · game-studio", "tools-pack · tools"]));
    select?.onValueChange?.(`team-b\0tools-pack`);
    surface.rerender();
    select?.onValueChange?.(`team-a\0pack`);
    surface.rerender();
    press(surface, "publish-check");
    await flush();
    surface.rerender();
    expect(previewHandler).toHaveBeenCalledWith({ kind: "plugin", source: { skillName: "cocos-build-ios", teamPlugin: "pack", teamId: "team-a" } });
    // The name is the plugin's, so there is no name field; the description the team sees is kept.
    expect(surface.inputs.find((item) => item.value === "pack")).toBeUndefined();
    expect(surface.inputs.find((item) => item.value === "team pack")).toBeDefined();
    press(surface, "publish-submit");
    await flush();
    surface.rerender();
    expect(publishHandler).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "plugin", name: "pack", description: "team pack", teamId: "team-a", source: { skillName: "cocos-build-ios", teamPlugin: "pack", teamId: "team-a" } }),
    );
    expect(surface.texts).toContain('publish.personal.deleted {"name":"cocos-build-ios"}');
    expect(onPublished).toHaveBeenCalledTimes(1);
  });

  it("says why when the team has no plugin yet, or when the catalog failed to load", () => {
    previewHandler = vi.fn(async () => ADD_READY);
    const { surface } = mount({ skillName: "cocos-build-ios", teamPlugins: [] });
    expect(surface.texts).toContain("publish.noTeamPlugins");
    expect(surface.press.find((item) => item.testID === "publish-check")).toBeUndefined();

    const failed = mount({ skillName: "cocos-build-ios", teamPlugins: [], catalogError: "network" });
    expect(failed.surface.texts.join(" ")).toContain("hub.catalogUnavailable");
    expect(failed.surface.texts.join(" ")).toContain("inventoryErrors.network");
    expect(failed.surface.texts).not.toContain("publish.noTeamPlugins");
  });

  it("uses defaultDescription from preview over the truncated card description", async () => {
    const fullDesc = `Full line 1\n\tLine 2\n${"z".repeat(450)}`;
    previewHandler = vi.fn(async () => ({ ...ADD_READY, defaultDescription: fullDesc }));
    publishHandler = vi.fn(async () => ({ state: "ok", version: 4, fileCount: 2, unchanged: false }) as PublishResult);
    const { surface } = mount({ skillName: "cocos-build-ios", teamPlugins: [PACK] });
    press(surface, "publish-check");
    await flush();
    surface.rerender();
    expect(surface.inputs.find((item) => item.value === fullDesc)).toBeDefined();
    press(surface, "publish-submit");
    await flush();
    expect(publishHandler).toHaveBeenCalledWith(expect.objectContaining({ description: fullDesc }));
  });

  it("shows what a replaced skill folder changes, asks again after a tick change, and sends the token of the final files", async () => {
    const files = [
      { path: ".claude-plugin/plugin.json", bytes: 30 },
      { path: "skills/cocos-build-ios/SKILL.md", bytes: 3100 },
      { path: "skills/cocos-build-ios/notes.md", bytes: 10 },
    ];
    const ALL = { added: ["notes.md"], changed: ["SKILL.md"], removed: ["old.md"], token: "token-all" };
    const FEWER = { added: [], changed: ["SKILL.md"], removed: ["old.md"], token: "token-fewer" };
    previewHandler = vi.fn(async (input: PublishPreviewInput) =>
      ({ ...ADD_READY, files, replacedSkill: input.includePaths && !input.includePaths.includes("skills/cocos-build-ios/notes.md") ? FEWER : ALL }) as PublishPreview,
    );
    publishHandler = vi.fn(async () => ({ state: "ok", version: 5, fileCount: 2, unchanged: false, personalCopy: "kept_project" }) as PublishResult);
    const { surface } = mount({ skillName: "cocos-build-ios", teamPlugins: [PACK] });
    press(surface, "publish-check");
    await flush();
    surface.rerender();
    let shown = surface.texts.join("\n");
    expect(shown).toContain('publish.replaceSummary {"added":1,"changed":1,"removed":1}');
    expect(shown).toContain("+ notes.md");
    expect(shown).toContain("~ SKILL.md");
    expect(shown).toContain("- old.md");
    expect(surface.press.find((item) => item.testID === "publish-submit")?.disabled).toBe(true);
    press(surface, "publish-confirm-replace");
    surface.rerender();
    expect(surface.press.find((item) => item.testID === "publish-submit")?.disabled).toBe(false);

    // Unticking a skill file drops the confirmation and reads the summary of the new selection.
    press(surface, "publish-file-skills/cocos-build-ios/notes.md");
    surface.rerender();
    expect(surface.press.find((item) => item.testID === "publish-submit")?.disabled).toBe(true);
    await flush();
    surface.rerender();
    expect(previewHandler).toHaveBeenLastCalledWith({
      kind: "plugin",
      source: { skillName: "cocos-build-ios", teamPlugin: "pack", teamId: "team-a" },
      includePaths: [".claude-plugin/plugin.json", "skills/cocos-build-ios/SKILL.md"],
    });
    shown = surface.texts.join("\n");
    expect(shown).toContain('publish.replaceSummary {"added":0,"changed":1,"removed":1}');
    expect(shown).not.toContain("+ notes.md");
    expect(surface.press.find((item) => item.testID === "publish-submit")?.disabled).toBe(true);
    press(surface, "publish-confirm-replace");
    surface.rerender();
    press(surface, "publish-submit");
    await flush();
    surface.rerender();
    expect(publishHandler).toHaveBeenCalledWith(expect.objectContaining({ confirmReplace: "token-fewer", includePaths: [".claude-plugin/plugin.json", "skills/cocos-build-ios/SKILL.md"] }));
    expect(surface.texts).toContain('publish.personal.kept_project {"name":"cocos-build-ios"}');
  });

  it("stops showing checking on toggle error, ignores stale toggle replies after Back, and ignores toggle during publish", async () => {
    const files = [
      { path: ".claude-plugin/plugin.json", bytes: 30 },
      { path: "skills/cocos-build-ios/SKILL.md", bytes: 3100 },
      { path: "skills/cocos-build-ios/notes.md", bytes: 10 },
    ];
    const ALL = { added: ["notes.md"], changed: ["SKILL.md"], removed: ["old.md"], token: "token-all" };
    const pending: ((value: PublishPreview) => void)[] = [];
    let call = 0;
    previewHandler = vi.fn(() => {
      call++;
      if (call === 1) return Promise.resolve({ ...ADD_READY, files, replacedSkill: ALL } as PublishPreview);
      return new Promise<PublishPreview>((resolve) => { pending.push(resolve); });
    });
    let releasePublish: (value: PublishResult) => void = () => {};
    publishHandler = vi.fn(() => new Promise<PublishResult>((resolve) => { releasePublish = resolve; }));

    const { surface } = mount({ skillName: "cocos-build-ios", teamPlugins: [PACK] });
    press(surface, "publish-check");
    await flush();
    surface.rerender();

    // Error on re-preview must stop showing publish.checking; next toggle clears error.
    press(surface, "publish-file-skills/cocos-build-ios/notes.md");
    surface.rerender();
    expect(surface.texts).toContain("publish.checking");
    pending.shift()!({ state: "error", code: "network" });
    await flush();
    surface.rerender();
    expect(surface.texts).toContain("publishErrors.network");
    expect(surface.texts).not.toContain("publish.checking");

    // Toggle again, then press Back before it resolves: stale error must not leak.
    press(surface, "publish-file-skills/cocos-build-ios/notes.md");
    surface.rerender();
    expect(surface.texts).not.toContain("publishErrors.network");
    press(surface, "publish-back");
    surface.rerender();
    pending.shift()!({ state: "error", code: "bad_response" });
    await flush();
    surface.rerender();
    expect(surface.texts).not.toContain("publishErrors.bad_response");

    // Re-enter review, start publish, and ensure toggle/confirm are ignored while publish is in flight.
    call = 0;
    press(surface, "publish-check");
    await flush();
    surface.rerender();
    press(surface, "publish-confirm-replace");
    surface.rerender();
    press(surface, "publish-submit");
    press(surface, "publish-file-skills/cocos-build-ios/notes.md");
    press(surface, "publish-confirm-replace");
    expect(pending).toHaveLength(0);
    releasePublish({ state: "ok", version: 6, fileCount: 2, unchanged: false });
    await flush();
  });
});

describe("PublishDialog as a member", () => {
  const MEMBER: PublishPreview = { ...READY, teams: [{ teamId: "team-a", name: "game-studio", admin: false }] };
  const start = async () => {
    const mounted = mount();
    mounted.surface.inputs.find((item) => item.placeholder === "publish.sourcePlaceholder")!.onChangeText("~/skills/cocos-build-ios");
    mounted.surface.rerender();
    press(mounted.surface, "publish-check");
    await flush();
    mounted.surface.rerender();
    return mounted;
  };

  it("says the package goes to the admins, and the button sends it for approval", async () => {
    previewHandler = vi.fn(async () => MEMBER);
    const { surface } = await start();
    const shown = surface.texts.join("\n");
    expect(shown).toContain("publish.memberNote");
    expect(shown).not.toContain("publish.adminNote");
    expect(shown).toContain("publish.request");
    expect(surface.press.find((item) => item.testID === "publish-submit")?.label).toBe("publish.request");
  });

  it("keeps the publish wording for an admin and for a role that is not known", async () => {
    for (const admin of [true, undefined]) {
      previewHandler = vi.fn(async () => ({ ...READY, teams: [{ teamId: "team-a", name: "game-studio", ...(admin === undefined ? {} : { admin }) }] }));
      const { surface } = await start();
      expect(surface.texts.join("\n")).toContain("publish.adminNote");
      expect(surface.press.find((item) => item.testID === "publish-submit")?.label).toBe("publish.publish");
    }
  });

  it("reports that the package was sent to the admins, and that the user's own copy stays", async () => {
    previewHandler = vi.fn(async () => MEMBER);
    publishHandler = vi.fn(async () => ({ state: "requested", fileCount: 2, personalCopy: "kept_pending" }) as PublishResult);
    const { surface, onPublished } = await start();
    press(surface, "publish-submit");
    await flush();
    surface.rerender();
    const shown = surface.texts.join("\n");
    expect(shown).toContain("publish.requestedTitle");
    expect(shown).toContain('publish.requested {"name":"cocos-build-ios"}');
    expect(shown).toContain("publish.personal.kept_pending");
    expect(shown).not.toContain("publish.doneTitle");
    // The hub reloads, and the personal folder was not deleted.
    expect(onPublished).toHaveBeenCalledTimes(1);
    expect(onPublished).toHaveBeenCalledWith(false);
  });

  it("shows why a request was refused", async () => {
    previewHandler = vi.fn(async () => MEMBER);
    for (const code of ["request_stale", "request_limit", "member_required", "server_outdated"] as const) {
      publishHandler = vi.fn(async () => ({ state: "error", code }) as PublishResult);
      const { surface, onPublished } = await start();
      press(surface, "publish-submit");
      await flush();
      surface.rerender();
      expect(surface.texts.join("\n")).toContain(`publishErrors.${code}`);
      expect(onPublished).not.toHaveBeenCalled();
    }
  });
});
