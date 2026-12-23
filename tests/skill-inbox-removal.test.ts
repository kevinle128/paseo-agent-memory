/** The Inbox notice of skills that an admin removed while this machine holds an edited copy, in Vietnamese. */
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { SkillInbox } from "../client/skill-inbox";
import { inboxMessages } from "../client/skill-hub-view";
import type { HubSyncReport } from "../shared/skill-hub";
import { renderSurface } from "./render-surface";

vi.mock("react-native", () => ({ Pressable: "Pressable", StyleSheet: { create: (styles: unknown) => styles }, Text: "Text", View: "View" }));
vi.mock("@getpaseo/plugin/client/ui", () => ({ Icon: "Icon", Modal: "Modal", ScrollView: "ScrollView", SettingsSelect: "SettingsSelect", SettingsSwitch: "SettingsSwitch", TextInput: "TextInput" }));
vi.mock("@getpaseo/plugin/client", async () => {
  const { default: resource } = await import("../client/locales/vi.json");
  const lookup = (key: string) => key.split(".").reduce<unknown>((node, part) => (node as Record<string, unknown>)[part], resource) as string;
  return {
    defineTranslations: () => ({ message: (key: string) => key, resources: {} }),
    useTranslation: () => ({ locale: "vi", t: (key: string, vars: Record<string, unknown> = {}) => lookup(key).replace(/{{(\w+)}}/g, (_, name: string) => String(vars[name])) }),
  };
});

const styles = new Proxy({}, { get: () => ({}) }) as never;
const report: HubSyncReport = {
  listFailed: false,
  delivered: [],
  issues: [{ kind: "plugin", name: "pengi", teamId: "team-a", code: "removal_held", removedSkills: ["review", "ship"] }],
};

describe("the notice of a held skill removal", () => {
  it.each(["action", "all"] as const)("is shown under %s with the skill and plugin names", (filter) => {
    const surface = renderSurface(createElement(SkillInbox, { entries: inboxMessages(filter, undefined, report), styles, onChoose: async () => true }));

    expect(surface.texts).toEqual([
      "Admin đã xoá skill review, ship khỏi plugin pengi; máy này còn giữ vì bạn đang sửa plugin.",
      "pengi",
      "Muốn gửi bản sửa, bạn cần gộp với bản mới trước. Khi gộp, skill này bị bỏ, trừ khi bạn đã sửa nó và chọn giữ. Bỏ bản sửa cũng bỏ skill này.",
    ]);
  });

  it("is gone when the last sync holds no such issue", () => {
    expect(inboxMessages("all", undefined, { ...report, issues: [] })).toEqual([]);
  });
});
