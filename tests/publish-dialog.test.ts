import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import type { PublishInput, PublishPreview, PublishPreviewInput, PublishResult } from "../shared/publish";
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

import { PublishDialog, formatBytes } from "../client/publish-dialog";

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

function mount(props: { open?: boolean; skillName?: string | null; pluginKey?: string | null; onPublished?: () => void; onClose?: () => void } = {}) {
  const onPublished = props.onPublished ?? vi.fn();
  const onClose = props.onClose ?? vi.fn();
  const element = (open: boolean) =>
    createElement(PublishDialog, { open, skillName: props.skillName ?? null, pluginKey: props.pluginKey ?? null, styles, onClose, onPublished });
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

    expect(previewHandler).toHaveBeenCalledWith({ kind: "skill", source: { path: "~/skills/cocos-build-ios" } });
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
      kind: "skill",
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
    const { surface } = mount({ skillName: "cocos-build-ios" });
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
    expect(publishHandler).toHaveBeenCalledWith(expect.objectContaining({ source: { path: "/folder-a" }, kind: "skill" }));
  });

  it("sends one publish for a fast double press", async () => {
    previewHandler = vi.fn(async () => READY);
    let release: (value: PublishResult) => void = () => {};
    publishHandler = vi.fn(() => new Promise<PublishResult>((resolve) => { release = resolve; }));
    const { surface } = mount({ skillName: "cocos-build-ios" });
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
    const { surface, onPublished, element } = mount({ skillName: "cocos-build-ios" });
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
    const { surface } = mount({ skillName: "cocos-build-ios" });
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

  it("reads an installed skill by name without asking for a path", async () => {
    previewHandler = vi.fn(async () => READY);
    publishHandler = vi.fn();
    const { surface } = mount({ skillName: "cocos-build-ios" });
    await flush();
    surface.rerender();
    expect(previewHandler).toHaveBeenCalledWith({ kind: "skill", source: { skillName: "cocos-build-ios" } });
    expect(surface.inputs.find((item) => item.placeholder === "publish.sourcePlaceholder")).toBeUndefined();
    expect(surface.press.find((item) => item.testID === "publish-kind-plugin")).toBeUndefined();
  });

  it("shows the reason when the folder cannot be read, and when Core refuses the publish", async () => {
    previewHandler = vi.fn(async () => ({ state: "error", code: "not_a_skill" }) as PublishPreview);
    publishHandler = vi.fn(async () => ({ state: "error", code: "forbidden" }) as PublishResult);
    const first = mount();
    first.surface.inputs.find((item) => item.placeholder === "publish.sourcePlaceholder")!.onChangeText("/x");
    first.surface.rerender();
    press(first.surface, "publish-check");
    await flush();
    first.surface.rerender();
    expect(first.surface.texts).toContain("publishErrors.not_a_skill");

    previewHandler = vi.fn(async () => READY);
    const { surface, onPublished } = mount({ skillName: "cocos-build-ios" });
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
    const { surface } = mount({ skillName: "x" });
    await flush();
    surface.rerender();
    expect(surface.texts).toContain("publishErrors.bad_response");
  });

  it("ignores an old preview that arrives after the dialog was closed and opened again", async () => {
    const pending: ((value: PublishPreview) => void)[] = [];
    previewHandler = vi.fn(() => new Promise<PublishPreview>((resolve) => { pending.push(resolve); }));
    publishHandler = vi.fn();
    const { surface, element } = mount({ skillName: "cocos-build-ios" });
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

  it("lets a skill-name dialog retry a failed preview and re-check after a changed error", async () => {
    let calls = 0;
    previewHandler = vi.fn(async () => (++calls === 1 ? ({ state: "error", code: "network" } as PublishPreview) : READY));
    publishHandler = vi.fn(async () => ({ state: "error", code: "changed" }) as PublishResult);
    const { surface } = mount({ skillName: "cocos-build-ios" });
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

  it("switches to plugin kind and selects a non-default team when multiple teams exist", async () => {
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
    press(surface, "publish-kind-plugin");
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

  it("does not show the approval note for a skill or a typed folder", async () => {
    previewHandler = vi.fn(async () => READY);
    const { surface } = mount({ skillName: "cocos-build-ios" });
    await flush();
    surface.rerender();
    expect(surface.texts.join("\n")).not.toContain("publish.afterText");

    previewHandler = vi.fn(async () => PLUGIN_READY);
    const typed = mount();
    press(typed.surface, "publish-kind-plugin");
    typed.surface.inputs.find((item) => item.placeholder === "publish.sourcePlaceholder")!.onChangeText("/plugins/pengi");
    typed.surface.rerender();
    press(typed.surface, "publish-check");
    await flush();
    typed.surface.rerender();
    expect(typed.surface.texts.join("\n")).toContain(".claude-plugin/plugin.json");
    expect(typed.surface.texts.join("\n")).not.toContain("publish.afterText");
  });
});
