/**
 * The confirm of a pull of a newer version, and the way back from it, with the Vietnamese texts and a fake server.
 */
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import vietnamese from "../client/locales/vi.json";
import { renderSurface } from "./render-surface";

const shown = vi.hoisted(() => ({ title: undefined as string | undefined }));
const rpc = vi.hoisted(() => ({ calls: [] as [string, unknown][], answers: {} as Record<string, unknown> }));

vi.mock("react-native", () => ({ Pressable: "Pressable", Text: "Text", View: "View" }));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  Modal: Object.assign(
    function Modal(props: { children?: unknown; open?: boolean; title?: string }) {
      if (props.open) shown.title = props.title;
      return props.open ? (props.children ?? null) : null;
    },
    { Content: (props: { children?: unknown }) => props.children ?? null },
  ),
}));
vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: () => ({ message: (key: string) => key, resources: { en: {} } }),
  useTranslation: () => ({
    t: (key: string, vars: Record<string, unknown> = {}) => {
      const text = key.split(".").reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], vietnamese);
      return typeof text === "string" ? text.replace(/{{(\w+)}}/g, (_match, name: string) => String(vars[name])) : key;
    },
  }),
  useRpc: (called: { name: string }) => async (input: unknown) => {
    rpc.calls.push([called.name, input]);
    const answer = rpc.answers[called.name];
    if (answer instanceof Error) throw answer;
    return answer;
  },
}));

import { SyncedPullDialog } from "../client/synced-pull-dialog";

const FOLDER = { harness: "codex", rootKind: "codex_user", relativePath: "release-notes/SKILL.md" };
const TARGET = { teamId: "T1", skillId: "skl-r", name: "release-notes", version: 5, current: 4, folder: FOLDER, path: "~/.codex/skills/release-notes" };
const BACKUP = "skill-backups/release-notes-2026-12-25T14-12-00-000Z";
const styles = new Proxy({}, { get: () => ({}) }) as never;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function open(answers: Record<string, unknown> = {}) {
  rpc.answers = {
    "skills.synced.pull": { state: "ok", version: 5, backup: BACKUP, pulledHash: "e".repeat(64) },
    "skills.synced.restore": { state: "ok" },
    ...answers,
  };
  const closed = vi.fn();
  const changed = vi.fn(async () => undefined);
  const view = renderSurface(createElement(SyncedPullDialog, { target: TARGET, styles, onClose: closed, onChanged: changed }));
  const press = async (label: string) => {
    view.press.find((hit) => hit.label === label)!.onPress!();
    view.rerender();
    await settle();
    view.rerender();
  };
  return { view, press, closed, changed, text: () => view.texts.join("\n") };
}

afterEach(() => {
  rpc.calls.length = 0;
  shown.title = undefined;
});

describe("the pull of a newer version", () => {
  it("says what it will replace, and makes no call on Huỷ", async () => {
    const dialog = open();
    expect(shown.title).toBe("Lấy release-notes Bản 5 về máy này?");
    for (const words of [
      "Thư mục ~/.codex/skills/release-notes được thay bằng Bản 5.",
      "Trước khi thay, thư mục hiện tại (Bản 4) được lưu một bản sao.",
      "Nếu thư mục đã đổi sau Bản 4, hệ thống không thay gì và báo cho bạn.",
    ]) expect(dialog.text()).toContain(words);
    await dialog.press("Huỷ");
    expect(dialog.closed).toHaveBeenCalled();
    expect(rpc.calls).toEqual([]);
  });

  it("pulls into the folder of the row, shows the backup, and brings it back", async () => {
    const dialog = open();
    await dialog.press("Lấy bản mới");
    expect(rpc.calls).toEqual([["skills.synced.pull", { teamId: "T1", skillId: "skl-r", folder: FOLDER }]]);
    expect(shown.title).toBe("Máy này đã dùng release-notes Bản 5.");
    expect(dialog.text()).toContain(`Thư mục cũ (Bản 4) được lưu ở ${BACKUP}. Hệ thống giữ 3 bản sao gần nhất của thư mục này.`);
    expect(dialog.text()).toContain("Quay lại chỉ thay thư mục trên máy này. Bản 5 vẫn ở trên server.");
    expect(dialog.changed).toHaveBeenCalled();
    await dialog.press("Quay lại bản trước");
    expect(rpc.calls[1]).toEqual(["skills.synced.restore", { teamId: "T1", skillId: "skl-r", folder: FOLDER, pulledHash: "e".repeat(64) }]);
    expect(shown.title).toBe("Lấy release-notes Bản 5 về máy này?");
  });

  it.each([
    [{ state: "error", code: "changed", n: 4 }, "Không lấy bản mới được: thư mục trên máy đã đổi sau Bản 4. Chưa thay gì trên máy."],
    [{ state: "error", code: "read_failed" }, "Không đọc được các bản trên server. Chưa gửi gì. Chưa sửa file nào. Hãy thử lại."],
    [{ state: "error", code: "write_failed" }, vietnamese.changeErrors.write_failed],
  ])("writes its own text when the pull gives %o", async (answer, words) => {
    const dialog = open({ "skills.synced.pull": answer });
    await dialog.press("Lấy bản mới");
    expect(dialog.text()).toContain(words);
    expect(dialog.view.press.map((hit) => hit.label)).not.toContain("Quay lại bản trước");
  });

  const UNKNOWN = "Không nhận được trả lời nên chưa biết thư mục trên máy đã được thay hay chưa. Nếu đã thay, bản cũ có trong skill-backups. Hãy mở thư mục của skill để kiểm tra.";

  it.each([
    ["the call of the screen gets no answer", new Error("server-detail-marker")],
    ["the plugin cannot tell what is on the disk", { state: "error", code: "unknown" }],
  ])("does not say that nothing was lost, on a pull and on a way back, when %s", async (_name, answer) => {
    const pullOnly = open({ "skills.synced.pull": answer });
    await pullOnly.press("Lấy bản mới");
    expect(pullOnly.text()).toContain(UNKNOWN);
    expect(pullOnly.text()).not.toContain("Không mất gì");
    expect(pullOnly.text()).not.toContain("server-detail-marker");

    const back = open({ "skills.synced.restore": answer });
    await back.press("Lấy bản mới");
    await back.press("Quay lại bản trước");
    expect(back.text()).toContain(UNKNOWN);
    expect(back.text()).not.toContain("Không mất gì");
  });

  it("offers no way back after a press that wrote nothing", async () => {
    const dialog = open({ "skills.synced.pull": { state: "ok", version: 5, pulledHash: "e".repeat(64) } });
    await dialog.press("Lấy bản mới");
    expect(shown.title).toBe("Máy này đã dùng release-notes Bản 5.");
    expect(dialog.text()).not.toContain("Thư mục cũ");
    expect(dialog.view.press.map((hit) => hit.label)).not.toContain("Quay lại bản trước");
    expect(dialog.changed).toHaveBeenCalled();
  });

  it("says that nothing was replaced when the folder changed before the way back", async () => {
    const dialog = open({ "skills.synced.restore": { state: "error", code: "changed" } });
    await dialog.press("Lấy bản mới");
    await dialog.press("Quay lại bản trước");
    expect(dialog.text()).toContain("Không lấy bản mới được: thư mục trên máy đã đổi sau Bản 5. Chưa thay gì trên máy.");
  });
});
