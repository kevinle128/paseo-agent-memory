import { createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PublishInput, PublishPreview, PublishPreviewInput, PublishResult } from "../shared/publish";
import type { DetectedPlugins } from "../shared/plugins";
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
    rpc.name.startsWith("publish.upload.")
      ? uploadHandler(rpc.name.slice("publish.upload.".length), input as { index?: number })
      : rpc.name === "plugins.detected"
      ? detectHandler()
      : rpc.name === "skill.publish-preview"
        ? previewHandler(input as PublishPreviewInput)
        : publishHandler(input as PublishInput),
}));

import { PublishDialog, formatBytes, type TeamPluginChoice } from "../client/publish-dialog";

let previewHandler: (input: PublishPreviewInput) => Promise<PublishPreview>;
let publishHandler: (input: PublishInput) => Promise<PublishResult>;
/** The hub calls of an upload in parts, by step name. */
let uploadHandler: (step: string, input: { index?: number }) => Promise<unknown>;

/** A server that takes no parts, so the dialog sends in one call, as `publishHandler` sees it. */
beforeEach(() => {
  uploadHandler = async (step) => (step === "start" ? { handle: "upload-1", total: 1 } : step === "probe" ? { outdated: true } : {});
});

/** One row the form lists: a Claude Code plugin called like the team plugin the preview answers with. */
const ROW: DetectedPlugins["plugins"][number] = {
  tool: "claude",
  name: "cocos-build-ios",
  version: "1.2.0",
  source: { kind: "github", repo: "acme/tools" },
  choice: { claudePlugin: "cocos-build-ios@market" },
};
const PICKED = { claudePlugin: "cocos-build-ios@market" };
const PICK = "publish-pick-claude-cocos-build-ios";
const DETECTED: DetectedPlugins = { plugins: [ROW], emptyTools: [] };
let detectHandler: () => Promise<DetectedPlugins> = async () => DETECTED;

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
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

/** Opens the upload form, waits for its list and chooses the row `testID`. */
async function choose(surface: ReturnType<typeof renderSurface>, testID = PICK) {
  await flush();
  surface.rerender();
  press(surface, testID);
  await flush();
  surface.rerender();
}

function press(surface: ReturnType<typeof renderSurface>, testID: string) {
  const hit = surface.press.find((item) => item.testID === testID);
  expect(hit, `no button ${testID}`).toBeDefined();
  hit!.onPress?.();
}

describe("PublishDialog", () => {
  it("chooses a detected plugin, then sends it for approval", async () => {
    previewHandler = vi.fn(async () => READY);
    publishHandler = vi.fn(async () => ({ state: "requested", fileCount: 2 }) as PublishResult);
    const { surface, onPublished } = mount();
    expect(surface.inputs).toEqual([]);
    await choose(surface);

    expect(previewHandler).toHaveBeenCalledWith({ kind: "plugin", source: PICKED });
    const shown = surface.texts.join("\n");
    expect(shown).toContain("SKILL.md");
    expect(shown).toContain(".env");
    expect(shown).toContain("publish.reasons.secret");
    expect(shown).toContain("publish.reasons.git");
    // The list flow shows no folder of this machine.
    expect(shown).not.toContain("publish.folder");
    expect(shown).toContain('publish.checkSize {"count":2,"size":"4.4 KB"}');
    expect(surface.inputs.find((item) => item.value === "cocos-build-ios")).toBeDefined();

    press(surface, "publish-submit");
    await flush();
    surface.rerender();
    expect(publishHandler).toHaveBeenCalledWith({
      kind: "plugin",
      source: PICKED,
      name: "cocos-build-ios",
      description: "",
      teamId: "team-a",
      reviewedPaths: ["SKILL.md", "scripts/build.sh"],
      includePaths: ["SKILL.md", "scripts/build.sh"],
    });
    expect(surface.texts.join("\n")).toContain("publish.requestedTitle");
    expect(surface.texts.join("\n")).toContain('publish.requested {"name":"cocos-build-ios"}');
    expect(onPublished).toHaveBeenCalledTimes(1);
  });

  it("drops a file the admin unticks, and will not publish with nothing left", async () => {
    previewHandler = vi.fn(async () => READY);
    publishHandler = vi.fn(async () => ({ state: "requested", fileCount: 1 }) as PublishResult);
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

  it("publishes the plugin chosen last, even when an earlier read answers after it", async () => {
    const pending: ((value: PublishPreview) => void)[] = [];
    previewHandler = vi.fn(() => new Promise<PublishPreview>((resolve) => { pending.push(resolve); }));
    publishHandler = vi.fn(async () => ({ state: "requested", fileCount: 2 }) as PublishResult);
    detectHandler = async () => ({ plugins: [ROW, { ...ROW, name: "other", choice: { claudePlugin: "other@market" } }], emptyTools: [] });
    const { surface } = mount();
    await choose(surface);
    press(surface, "publish-pick-claude-other");
    pending[1]!(READY);
    await flush();
    pending[0]!({ ...READY, defaultName: "stale" } as PublishPreview);
    await flush();
    surface.rerender();
    press(surface, "publish-submit");
    await flush();
    expect(publishHandler).toHaveBeenCalledWith(expect.objectContaining({ source: { claudePlugin: "other@market" }, name: "cocos-build-ios" }));
    detectHandler = async () => DETECTED;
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
    await flush();
    expect(publishHandler).toHaveBeenCalledTimes(1);
    release({ state: "requested", fileCount: 2 });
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
    await flush();
    surface.rerender(element(false));
    release({ state: "requested", fileCount: 2 });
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

  it("has no folder path field and takes no other kind than a plugin", async () => {
    previewHandler = vi.fn(async () => READY);
    const { surface } = mount();
    await flush();
    surface.rerender();
    expect(surface.inputs).toEqual([]);
    expect(surface.press.find((item) => item.testID?.startsWith("publish-kind-"))).toBeUndefined();
    expect(surface.press.find((item) => item.testID === "publish-check")).toBeUndefined();
    expect(surface.texts.join("\n")).not.toContain("publish.sourceLabel");
    expect(surface.texts).toContain("publish.pickLead");
    expect(previewHandler).not.toHaveBeenCalled();
  });

  it("shows the reason when the folder cannot be read, and when Core refuses the publish", async () => {
    previewHandler = vi.fn(async () => ({ state: "error", code: "not_a_plugin" }) as PublishPreview);
    publishHandler = vi.fn(async () => ({ state: "error", code: "rejected" }) as PublishResult);
    const first = mount();
    await choose(first.surface);
    expect(first.surface.texts).toContain("publishErrors.not_a_plugin");

    previewHandler = vi.fn(async () => READY);
    const { surface, onPublished } = mount({ pluginKey: "cocos-build-ios@market" });
    await flush();
    surface.rerender();
    press(surface, "publish-submit");
    await flush();
    surface.rerender();
    expect(surface.texts).toContain("publishErrors.rejected");
    expect(surface.texts.join("\n")).not.toContain("publish.requestedTitle");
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
    const { surface } = mount({ skillName: "cocos-build-ios", teamPlugins: [PACK] });
    press(surface, "publish-check");
    await flush();
    surface.rerender();
    // Press submit and immediately press Back before a rerender disables Back.
    press(surface, "publish-submit");
    press(surface, "publish-back");
    release({ state: "error", code: "rejected" });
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
    publishHandler = vi.fn(async () => ({ state: "requested", fileCount: 2 }) as PublishResult);
    const { surface } = mount();
    await choose(surface);
    expect(previewHandler).toHaveBeenCalledWith({ kind: "plugin", source: PICKED });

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
    publishHandler = vi.fn(async () => ({ state: "requested", fileCount: 2 }) as PublishResult);
    const { surface, onPublished } = mount({ pluginKey: "pengi@market" });
    surface.rerender();
    expect(surface.texts.join("\n")).toContain('publish.fromPlugin {"name":"pengi"}');
    await flush();
    surface.rerender();

    expect(previewHandler).toHaveBeenCalledWith({ kind: "plugin", source: { claudePlugin: "pengi@market" } });
    const shown = surface.texts.join("\n");
    expect(shown).toContain("publish.afterRequestTitle");
    expect(shown).toContain("publish.afterRequestText");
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

  it("does not show the approval note for a skill added to a team plugin or a plugin chosen in the list", async () => {
    previewHandler = vi.fn(async () => READY);
    const { surface } = mount({ skillName: "cocos-build-ios", teamPlugins: [PACK] });
    press(surface, "publish-check");
    await flush();
    surface.rerender();
    expect(surface.texts.join("\n")).toContain("SKILL.md");
    expect(surface.texts.join("\n")).not.toContain("publish.afterText");

    previewHandler = vi.fn(async () => PLUGIN_READY);
    const listed = mount();
    await choose(listed.surface);
    expect(listed.surface.texts.join("\n")).toContain(".claude-plugin/plugin.json");
    expect(listed.surface.texts.join("\n")).not.toContain("publish.afterText");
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
      "claudePlugin" in input.source ? WITH_COPY : ({ ...READY, folder: "", defaultName: "pengi" } as PublishPreview),
    );
    publishHandler = vi.fn(async () => ({ state: "requested", fileCount: 2 }) as PublishResult);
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
    expect(previewHandler).toHaveBeenLastCalledWith({ kind: "plugin", source: { tool: "agy", slot: "pengi" } });
    expect(surface.texts).toContain('publish.folder {"folder":"~/.gemini/config/plugins/pengi"}');
    // Checking again reads the copy now shown, not the Claude copy.
    press(surface, "publish-recheck");
    await flush();
    surface.rerender();
    expect(previewHandler).toHaveBeenLastCalledWith({ kind: "plugin", source: { tool: "agy", slot: "pengi" } });
    press(surface, "publish-submit");
    await flush();
    expect(publishHandler).toHaveBeenCalledWith(expect.objectContaining({ source: { tool: "agy", slot: "pengi" }, name: "pengi" }));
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
    publishHandler = vi.fn(async () => ({ state: "requested", fileCount: 2, personalCopy: "kept_pending" }) as PublishResult);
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
    expect(surface.texts).toContain('publish.personal.kept_pending {"name":"cocos-build-ios"}');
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
    publishHandler = vi.fn(async () => ({ state: "requested", fileCount: 2 }) as PublishResult);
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
    publishHandler = vi.fn(async () => ({ state: "requested", fileCount: 2, personalCopy: "kept_project" }) as PublishResult);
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
    releasePublish({ state: "requested", fileCount: 2 });
    await flush();
  });
});

describe("PublishDialog request wording", () => {
  const MEMBER: PublishPreview = READY;
  const start = async () => {
    const mounted = mount();
    await choose(mounted.surface);
    return mounted;
  };

  it("says the package goes to the admins, and the button sends it for approval", async () => {
    previewHandler = vi.fn(async () => MEMBER);
    const { surface } = await start();
    const shown = surface.texts.join("\n");
    expect(shown).toContain("publish.memberNote");
    expect(surface.press.find((item) => item.testID === "publish-submit")?.label).toBe("publish.requestForAdmin");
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
    // The hub reloads, and the personal folder was not deleted.
    expect(onPublished).toHaveBeenCalledTimes(1);
    expect(onPublished).toHaveBeenCalledWith();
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

describe("PublishDialog list of the plugins found on this machine", () => {
  const LIST: DetectedPlugins = {
    plugins: [
      ROW,
      { tool: "claude", name: "studio", version: "4.0.0", source: { kind: "team" } },
      { tool: "claude", name: "pack", version: "0.3.0", source: { kind: "local" }, choice: { claudePlugin: "pack@mine" } },
      { tool: "codex", name: "warp", version: "", source: { kind: "marketplace", name: "warp-market" }, choice: { codexMarketplace: "warp-market", codexPlugin: "warp" } },
      { tool: "codex", name: "no-folder", version: "1.0.0", source: null, blocked: { reason: "no_folder" } },
      { tool: "codex", name: "gone", version: "1.0.0", source: null, blocked: { reason: "folder_missing" } },
      { tool: "codex", name: "newer", version: "1.0.0", source: null, blocked: { reason: "version_differs", marketplaceVersion: "1.1.0", installedVersion: "1.0.0" } },
      { tool: "codex", name: "elsewhere", version: "1.0.0", source: null, blocked: { reason: "outside_marketplace" } },
    ],
    emptyTools: ["cursor", "agy"],
  };

  const open = async (props: Parameters<typeof mount>[0] = { teamPlugins: [PACK] }) => {
    detectHandler = async () => LIST;
    previewHandler = vi.fn(async () => READY);
    publishHandler = vi.fn(async () => ({ state: "requested", fileCount: 2 }) as PublishResult);
    const mounted = mount(props);
    expect(mounted.surface.texts).toContain("publish.detecting");
    await flush();
    mounted.surface.rerender();
    detectHandler = async () => DETECTED;
    return mounted;
  };

  const row = (surface: ReturnType<typeof renderSurface>, testID: string) => surface.press.find((item) => item.testID === testID);

  it("shows name, tool, version, source and whether the team has each plugin", async () => {
    const { surface } = await open();
    expect(row(surface, PICK)?.text).toEqual([
      "cocos-build-ios",
      "hub.harness.claude",
      'publish.version {"version":"1.2.0"}',
      "github.com/acme/tools",
      "publish.inTeam.no",
    ]);
    // A team plugin of the same name is named, and the row can still be chosen.
    expect(row(surface, "publish-pick-claude-pack")?.text).toEqual([
      "pack",
      "hub.harness.claude",
      'publish.version {"version":"0.3.0"}',
      "publish.source.local",
      "publish.inTeam.same",
    ]);
    expect(row(surface, "publish-pick-codex-warp")?.text).toEqual([
      "warp",
      "hub.harness.codex",
      "—",
      'publish.source.marketplace {"name":"warp-market"}',
      "publish.inTeam.no",
    ]);
    expect(surface.texts).toContain('publish.noPlugins {"tools":"hub.harness.cursor, hub.harness.agy"}');
    expect(surface.inputs).toEqual([]);
  });

  it("gives no choice control to a plugin installed from the team, or to a row that says why it is off", async () => {
    const { surface } = await open();
    for (const id of ["publish-pick-claude-studio", "publish-pick-codex-no-folder", "publish-pick-codex-gone", "publish-pick-codex-newer", "publish-pick-codex-elsewhere"]) {
      expect(row(surface, id), id).toBeUndefined();
    }
    expect(surface.texts).toContain("publish.source.team");
    expect(surface.texts).toContain("publish.inTeam.installed");
    expect(surface.texts).toContain("publish.blocked.no_folder");
    expect(surface.texts).toContain("publish.blocked.folder_missing");
    expect(surface.texts).toContain("publish.blocked.outside_marketplace");
    expect(surface.texts).toContain('publish.blocked.version_differs {"marketplace":"1.1.0","installed":"1.0.0"}');
    expect(surface.texts.filter((text) => text === "—").length).toBeGreaterThan(0);
  });

  it("does not claim the team lacks a plugin when the team catalog did not load", async () => {
    const { surface } = await open({ teamPlugins: [], catalogError: "network" });
    expect(row(surface, PICK)?.text.at(-1)).toBe("—");
    expect(surface.texts).not.toContain("publish.inTeam.no");
  });

  it("reads the chosen plugin, shows what will be sent, and sends nothing before the button", async () => {
    const { surface } = await open();
    expect(row(surface, "publish-pick-codex-warp")?.selected).toBe(false);
    press(surface, "publish-pick-codex-warp");
    await flush();
    surface.rerender();
    expect(previewHandler).toHaveBeenCalledWith({ kind: "plugin", source: { codexMarketplace: "warp-market", codexPlugin: "warp" } });
    expect(row(surface, "publish-pick-codex-warp")?.selected).toBe(true);
    expect(surface.texts).toContain('publish.checkTitle {"name":"warp"}');
    expect(surface.texts).toContain('publish.checkSize {"count":2,"size":"4.4 KB"}');
    expect(surface.texts).toContain('publish.checkSecrets {"files":".env"}');
    expect(publishHandler).not.toHaveBeenCalled();

    press(surface, "publish-submit");
    await flush();
    const sent = (publishHandler as ReturnType<typeof vi.fn>).mock.calls[0]![0] as PublishInput;
    expect(Object.keys(sent).sort()).toEqual(["description", "includePaths", "kind", "name", "reviewedPaths", "source", "teamId"]);
  });

  it("says when the list cannot be read", async () => {
    detectHandler = async () => {
      throw new Error("boom");
    };
    const { surface } = mount();
    await flush();
    surface.rerender();
    detectHandler = async () => DETECTED;
    expect(surface.texts).toContain("publishErrors.bad_response");
    expect(surface.texts).not.toContain("publish.detecting");
  });
});

describe("PublishDialog with a new plugin, sent in parts", () => {
  /** Every hub call waits until the test answers it, so the test sees which call comes next. */
  function held() {
    const calls: string[] = [];
    let answer: ((value: unknown) => void) | undefined;
    uploadHandler = (step, input) => {
      calls.push(input.index === undefined ? step : `${step} ${input.index}`);
      if (step === "cancel") return Promise.resolve({});
      return new Promise((resolve) => (answer = resolve));
    };
    return {
      calls,
      async answer(value: unknown) {
        answer!(value);
        await flush();
      },
    };
  }

  async function submit() {
    previewHandler = vi.fn(async () => READY);
    publishHandler = vi.fn(async () => ({ state: "requested", fileCount: 2 }) as PublishResult);
    const hub = held();
    const mounted = mount();
    await choose(mounted.surface);
    press(mounted.surface, "publish-submit");
    await flush();
    const shown = () => {
      mounted.surface.rerender();
      return mounted.surface.texts.join("\n");
    };
    return { ...mounted, hub, shown };
  }

  it("calls one step at a time, sends only the parts the server does not hold, and shows each part", async () => {
    const { hub, shown, onPublished } = await submit();
    expect(hub.calls).toEqual(["start"]);
    await hub.answer({ handle: "upload-1", total: 3 });
    expect(hub.calls).toEqual(["start", "probe"]);
    await hub.answer({ have: [0] });
    expect(hub.calls).toEqual(["start", "probe", "part 1"]);
    await hub.answer({ sent: 1 });
    expect(shown()).toContain('publish.inParts.part {"part":2,"total":3}');
    expect(hub.calls).toEqual(["start", "probe", "part 1", "part 2"]);
    await hub.answer({ sent: 2 });
    expect(shown()).toContain('publish.inParts.part {"part":3,"total":3}');
    expect(hub.calls).toEqual(["start", "probe", "part 1", "part 2", "finish"]);
    await hub.answer({ state: "requested", fileCount: 2 });
    expect(shown()).toContain("publish.requestedTitle");
    expect(onPublished).toHaveBeenCalledTimes(1);
    expect(publishHandler).not.toHaveBeenCalled();
  });

  it("says where the upload stopped and why", async () => {
    const { hub, shown, onPublished } = await submit();
    await hub.answer({ handle: "upload-1", total: 3 });
    await hub.answer({ have: [0] });
    for (let i = 0; i < 3; i++) await hub.answer({ state: "error", code: "server_unavailable" });
    expect(shown()).toContain('publish.inParts.stopped {"part":2,"total":3}');
    expect(shown()).toContain("publishErrors.server_unavailable");
    expect(hub.calls).toEqual(["start", "probe", "part 1", "part 1", "part 1", "cancel"]);
    expect(onPublished).not.toHaveBeenCalled();
  });

  it("says that the upload starts again", async () => {
    const { hub, shown } = await submit();
    await hub.answer({ handle: "upload-1", total: 1 });
    await hub.answer({ have: [] });
    await hub.answer({ sent: 0 });
    await hub.answer({ restart: true });
    expect(shown()).toContain("publish.inParts.restart");
    expect(hub.calls.at(-1)).toBe("start");
  });

  it("cancels the upload when it is closed while a part is on its way, and calls nothing more", async () => {
    const { hub, surface, element, onPublished } = await submit();
    await hub.answer({ handle: "upload-1", total: 3 });
    await hub.answer({ have: [] });
    surface.rerender(element(false));
    expect(hub.calls).toEqual(["start", "probe", "part 0", "cancel"]);
    await hub.answer({ sent: 0 });
    expect(hub.calls).toEqual(["start", "probe", "part 0", "cancel"]);
    expect(onPublished).not.toHaveBeenCalled();
    expect(publishHandler).not.toHaveBeenCalled();
  });

  it("cancels an upload whose start answers after it was closed", async () => {
    const { hub, surface, element } = await submit();
    surface.rerender(element(false));
    await hub.answer({ handle: "upload-1", total: 3 });
    expect(hub.calls).toEqual(["start", "cancel"]);
  });

  it("cancels the upload and sends in one call to a server that takes no parts", async () => {
    const { hub, onPublished } = await submit();
    await hub.answer({ handle: "upload-1", total: 3 });
    await hub.answer({ outdated: true });
    expect(hub.calls).toEqual(["start", "probe", "cancel"]);
    expect(publishHandler).toHaveBeenCalledTimes(1);
    expect(onPublished).toHaveBeenCalledTimes(1);
  });

  it("sends a plugin that the team has already in one call", async () => {
    const { hub, onPublished } = await submit();
    await hub.answer({ whole: true });
    expect(hub.calls).toEqual(["start"]);
    expect(publishHandler).toHaveBeenCalledTimes(1);
    expect(onPublished).toHaveBeenCalledTimes(1);
  });

  it("sends a skill that joins a team plugin in one call, with no upload step", async () => {
    previewHandler = vi.fn(async () => READY);
    publishHandler = vi.fn(async () => ({ state: "requested", fileCount: 2 }) as PublishResult);
    const hub = held();
    const { surface } = mount({ skillName: "cocos-build-ios", teamPlugins: [{ teamId: "team-a", name: "pack", teamName: "game-studio", description: "d" }] });
    press(surface, "publish-check");
    await flush();
    surface.rerender();
    press(surface, "publish-submit");
    await flush();
    expect(publishHandler).toHaveBeenCalledTimes(1);
    expect(hub.calls).toEqual([]);
  });
});
