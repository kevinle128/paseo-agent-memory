/** The lines of the upload form for Codex sources that cannot be listed, in the Vietnamese words of the form. */
import { createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CodexRepairResult, CodexSourceProblem, DetectedPlugins } from "../shared/plugins";
import viWords from "../client/locales/vi.json";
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

const word = (key: string, vars: Record<string, unknown> = {}) => {
  const text = key.split(".").reduce<unknown>((at, part) => (at as Record<string, unknown> | undefined)?.[part], viWords);
  return typeof text === "string" ? text.replace(/{{(\w+)}}/g, (_, name: string) => String(vars[name])) : key;
};

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: () => ({ message: (key: string) => key, resources: { en: {} } }),
  useTranslation: () => ({ locale: "vi", t: word }),
  useRpc: (rpc: { name: string }) => (input: unknown) => (rpc.name === "plugins.detected" ? list() : repair(input)),
}));

import { PublishDialog } from "../client/publish-dialog";

let list: ReturnType<typeof vi.fn<() => Promise<DetectedPlugins>>>;
let repair: ReturnType<typeof vi.fn<(input: unknown) => Promise<CodexRepairResult>>>;

const row: DetectedPlugins["plugins"][number] = { tool: "codex", name: "warp", version: "0.4.3", source: null, choice: { codexMarketplace: "good", codexPlugin: "warp" } };
const answer = (extra: Partial<DetectedPlugins> = {}): DetectedPlugins => ({ plugins: [row], emptyTools: ["cursor"], ...extra });

const studio: CodexSourceProblem = { name: "studio-tools", kind: "local", cause: "folder", place: "~/work/studio-tools", folder: "~/work/studio-tools", plugins: ["studio-release"], actions: ["remove"] };
const figma: CodexSourceProblem = { name: "figma-tools", kind: "git", cause: "folder", place: "~/.codex/.tmp/marketplaces/figma-tools", folder: "~/.codex/.tmp/marketplaces/figma-tools", plugins: ["figma-helper"], actions: ["upgrade", "remove"] };
const team: CodexSourceProblem = { name: "agent-memory-team", kind: "team", cause: "invalid_json", place: "~/team/.agents/plugins/marketplace.json", actions: ["register"] };

const styles = new Proxy({}, { get: () => ({}) }) as never;
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

async function open(...answers: DetectedPlugins[]) {
  list = vi.fn(async () => answers[Math.min(list.mock.calls.length, answers.length) - 1]!);
  const surface = renderSurface(createElement(PublishDialog, { open: true, styles, onClose: () => {}, onPublished: () => {} }));
  const draw = async () => {
    await flush();
    surface.rerender();
  };
  await draw();
  const press = async (label: string) => {
    const hit = surface.press.find((item) => item.label === label);
    expect(hit, `no button ${label}`).toBeDefined();
    hit!.onPress?.();
    await draw();
  };
  /** The drawn words: the accessibility label of a button comes before its text, so it is taken out. */
  const shown = () => {
    const labels = new Set(surface.press.map((item) => item.label));
    return surface.texts.filter((text, at) => !(labels.has(text) && surface.texts[at + 1] === text)).join(" ").replace(/\s+/g, " ");
  };
  /** Without the row of the listed plugin. */
  const buttons = () => surface.press.map((item) => item.label).filter((label) => !label?.startsWith("warp "));
  return { surface, press, shown, buttons };
}

const OTHERS = "Plugin của nguồn này không có trong danh sách. Các nguồn khác vẫn hiện bình thường.";
const MOVED = "Nếu thư mục chỉ bị chuyển chỗ: đưa nó về chỗ cũ rồi bấm “Thử lại”.";
const FIX = "Sửa tệp này rồi bấm “Thử lại”, hoặc xoá nguồn khỏi Codex.";
// The team source has no removal, so its line does not name one.
const FIX_TEAM = "Sửa tệp này rồi bấm “Thử lại”.";
const FILE = "~/work/design-kit/.agents/plugins/marketplace.json";
const kit = (cause: CodexSourceProblem["cause"], extra: Partial<CodexSourceProblem> = {}): CodexSourceProblem => ({ name: "design-kit", kind: "local", cause, place: FILE, actions: ["remove"], ...extra });
const HEAD = "⚠ Nguồn plugin Codex “design-kit” bị lỗi.";
const HOME_FILE = "~/.agents/plugins/marketplace.json";
const RETRY = "Thử lại";
const REMOVE = "Xoá nguồn khỏi Codex…";
const UPGRADE = "Tải lại nguồn từ git…";
const REGISTER = "Đăng ký lại nguồn của team…";

beforeEach(() => {
  repair = vi.fn(async () => ({ ok: true }) as CodexRepairResult);
});

describe("the line of a broken Codex source", () => {
  it.each([
    ["a folder that is gone", studio, ["⚠ Nguồn plugin Codex “studio-tools” bị lỗi.", "Thư mục của nguồn không còn trên máy hoặc không đọc được:", "~/work/studio-tools", OTHERS, RETRY, REMOVE, MOVED]],
    ["a file that is not JSON", kit("invalid_json"), [HEAD, "Tệp mô tả của nguồn không phải JSON hợp lệ:", FILE, FIX, RETRY, REMOVE]],
    ["a file of the wrong shape", kit("wrong_shape"), [HEAD, "Tệp mô tả của nguồn sai dạng:", FILE, FIX, RETRY, REMOVE]],
    ["a file without a field", kit("wrong_shape", { detail: "plugins" }), [HEAD, "Tệp mô tả của nguồn sai dạng:", FILE, "(thiếu mục “plugins”)", FIX, RETRY, REMOVE]],
    ["a file without permission", kit("permission"), [HEAD, "Codex không có quyền đọc tệp mô tả của nguồn:", FILE, RETRY, REMOVE]],
    ["a git source", figma, ["⚠ Nguồn plugin Codex “figma-tools” (lấy từ git) bị lỗi.", "Bản sao của nguồn trên máy bị mất hoặc hỏng.", UPGRADE, REMOVE]],
    ["a registration without address", { name: "design-kit", kind: "local", cause: "no_address", actions: ["remove"] } as CodexSourceProblem, [HEAD, "Mục nguồn trong cài đặt Codex thiếu địa chỉ.", REMOVE]],
    ["a text that is not known", kit("unknown"), [HEAD, "Codex không đọc được nguồn này.", FILE, OTHERS, RETRY, REMOVE]],
    ["a git source that nothing can repair", { ...figma, actions: [] } as CodexSourceProblem, ["Bản sao của nguồn trên máy bị mất hoặc hỏng.", RETRY]],
    ["a registration without address that nothing can repair", { name: "design-kit", kind: "local", cause: "no_address", actions: [] } as CodexSourceProblem, [HEAD, "Mục nguồn trong cài đặt Codex thiếu địa chỉ.", RETRY]],
    ["the home file", { name: HOME_FILE, kind: "home", cause: "invalid_json", place: HOME_FILE, actions: [] } as CodexSourceProblem, ["⚠ Tệp nguồn plugin Codex trong thư mục nhà bị lỗi.", "Tệp mô tả của nguồn không phải JSON hợp lệ:", HOME_FILE, "Sửa hoặc xoá tệp này bằng tay rồi bấm “Thử lại”.", RETRY]],
    ["the team source", team, ["⚠ Nguồn plugin Codex “agent-memory-team” bị lỗi.", "Tệp mô tả của nguồn không phải JSON hợp lệ:", "~/team/.agents/plugins/marketplace.json", FIX_TEAM, RETRY, REGISTER]],
    ["the team source with the wrong shape", { ...team, cause: "wrong_shape" } as CodexSourceProblem, ["Tệp mô tả của nguồn sai dạng:", "~/team/.agents/plugins/marketplace.json", FIX_TEAM, RETRY, REGISTER]],
    ["a folder source that nothing can repair", { ...studio, actions: [] } as CodexSourceProblem, ["⚠ Nguồn plugin Codex “studio-tools” bị lỗi.", "Thư mục của nguồn không còn trên máy hoặc không đọc được:", "~/work/studio-tools", OTHERS, RETRY, MOVED]],
  ])("says what is wrong and offers its buttons for %s", async (_, source, words) => {
    const dialog = await open(answer({ codexSources: [source] }));

    expect(dialog.shown()).toContain(words.join(" "));
    expect(dialog.buttons()).toEqual(words.filter((text) => [RETRY, REMOVE, UPGRADE, REGISTER].includes(text)));
  });

  it("comes after the plugins and before the line of the tools without plugins", async () => {
    const dialog = await open(answer({ codexSources: [studio] }));
    const text = dialog.shown();

    expect(text.indexOf("warp")).toBeLessThan(text.indexOf("studio-tools"));
    expect(text.indexOf(MOVED)).toBeLessThan(text.indexOf("Không tìm thấy plugin nào của"));
    expect(text).not.toContain("Không có plugin Codex nào trong danh sách.");
  });

  it("loads the list again on “Thử lại”, and runs nothing", async () => {
    const dialog = await open(answer({ codexSources: [studio] }), answer());

    await dialog.press(RETRY);

    expect(list).toHaveBeenCalledTimes(2);
    expect(repair).not.toHaveBeenCalled();
    expect(dialog.shown()).not.toContain("studio-tools");
  });

  it.each([
    ["the settings file, with the line", { reason: "settings", place: "~/.codex/config.toml", line: 12 }, "⚠ Codex không đọc được tệp cài đặt của nó, nên không có plugin Codex nào trong danh sách. ~/.codex/config.toml Sửa tệp này (lỗi: dòng 12 không đúng dạng TOML) rồi bấm “Thử lại”. Thử lại"],
    ["the settings file, without a line", { reason: "settings", place: "~/.codex/config.toml" }, "~/.codex/config.toml Sửa tệp này rồi bấm “Thử lại”. Thử lại"],
    ["the command", { reason: "command" }, "⚠ Không chạy được lệnh codex Thử lại"],
  ] as const)("says that no Codex plugin can be listed because of %s", async (_, codexUnavailable, words) => {
    const dialog = await open(answer({ plugins: [], codexUnavailable }));

    expect(dialog.shown()).toContain(words);
    expect(dialog.buttons()).toEqual([RETRY]);
  });

  it("names each source and says that none is listed when all are broken", async () => {
    const dialog = await open(answer({ plugins: [], codexSources: [studio, figma], codexUnavailable: { reason: "sources" } }));

    expect(dialog.shown()).toContain("studio-tools");
    expect(dialog.shown()).toContain("figma-tools");
    expect(dialog.shown()).toContain("Không có plugin Codex nào trong danh sách.");
  });

  it("does not say that the other sources show when none is listed", async () => {
    const unknown = kit("unknown");
    const dialog = await open(answer({ plugins: [], codexSources: [studio, unknown], codexUnavailable: { reason: "sources" } }));

    expect(dialog.shown()).not.toContain("Các nguồn khác vẫn hiện bình thường.");
    expect(dialog.shown()).not.toContain("Plugin của nguồn này không có trong danh sách.");
    expect(dialog.shown()).toContain("~/work/studio-tools " + RETRY);
    expect(dialog.shown()).toContain(MOVED);
  });
});

describe("the confirmation of a repair", () => {
  it.each([
    [
      "removing a folder source",
      studio,
      REMOVE,
      "Xoá nguồn “studio-tools” khỏi Codex? Codex sẽ quên nguồn này. Sẽ mất: • mục “studio-tools” trong danh sách nguồn của Codex. Không mất: thư mục ~/work/studio-tools trên máy. Plugin đã cài từ nguồn này ( studio-release ) vẫn nằm trong Codex nhưng không cập nhật được nữa. Huỷ Xoá nguồn",
    ],
    [
      "removing a git source",
      figma,
      REMOVE,
      "Xoá nguồn “figma-tools” khỏi Codex? Codex sẽ quên nguồn này. Sẽ mất: • mục “figma-tools” trong danh sách nguồn của Codex; • thư mục bản sao của nguồn trên máy: ~/.codex/.tmp/marketplaces/figma-tools . Không mất: nguồn trên git. Plugin đã cài từ nguồn này ( figma-helper ) vẫn nằm trong Codex nhưng không cập nhật được nữa. Huỷ Xoá nguồn",
    ],
    [
      "removing a source without folder or known plugins",
      { name: "design-kit", kind: "local", cause: "no_address", actions: ["remove"] } as CodexSourceProblem,
      REMOVE,
      "• mục “design-kit” trong danh sách nguồn của Codex. Plugin đã cài từ nguồn này vẫn nằm trong Codex nhưng không cập nhật được nữa. Huỷ Xoá nguồn",
    ],
    [
      "fetching a git source again",
      figma,
      UPGRADE,
      "Tải lại nguồn “figma-tools” từ git? Bản sao hiện tại của nguồn trên máy sẽ được thay bằng bản mới tải từ địa chỉ git của nguồn. Plugin đã cài không bị gỡ. Huỷ Tải lại",
    ],
    [
      "registering the team source again",
      team,
      REGISTER,
      "Đăng ký lại nguồn của team trong Codex? Agent-Memory sẽ xoá mục nguồn của team trong Codex rồi thêm lại từ thư mục plugin của team trên máy. Plugin đã cài không bị gỡ. Huỷ Đăng ký lại",
    ],
  ])("names what goes away and what stays for %s", async (_, source, button, words) => {
    const dialog = await open(answer({ codexSources: [source] }));

    await dialog.press(button);

    expect(dialog.shown()).toContain(words);
    expect(repair).not.toHaveBeenCalled();
  });

  it("changes nothing on “Huỷ”", async () => {
    const dialog = await open(answer({ codexSources: [studio] }));

    await dialog.press(REMOVE);
    await dialog.press("Huỷ");

    expect(repair).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledTimes(1);
    expect(dialog.shown()).toContain(MOVED);
  });

  it.each([
    [studio, REMOVE, "Xoá nguồn", "remove"],
    [figma, UPGRADE, "Tải lại", "upgrade"],
    [team, REGISTER, "Đăng ký lại", "register"],
  ])("runs the repair once, then loads the list again", async (source, button, confirm, action) => {
    const dialog = await open(answer({ codexSources: [source] }), answer());

    await dialog.press(button);
    // A second press before the form draws again must not run the command again.
    dialog.surface.press.find((item) => item.label === confirm)!.onPress?.();
    await dialog.press(confirm);

    expect(repair).toHaveBeenCalledTimes(1);
    expect(repair).toHaveBeenCalledWith({ action, name: source.name });
    expect(list).toHaveBeenCalledTimes(2);
    expect(dialog.shown()).not.toContain(source.name);
  });

  it.each([
    ["a removal", studio, REMOVE, "Xoá nguồn", "failed", "Không xoá được nguồn “studio-tools”. Nguồn vẫn còn lỗi.", [RETRY, REMOVE]],
    ["a reload that cannot connect", figma, UPGRADE, "Tải lại", "unreachable", "Không tải lại được nguồn “figma-tools”. Không kết nối được tới địa chỉ git của nguồn. Nguồn vẫn còn lỗi.", [RETRY, REMOVE]],
    ["another failed reload", figma, UPGRADE, "Tải lại", "failed", "Không tải lại được nguồn “figma-tools”. Nguồn vẫn còn lỗi.", [RETRY, REMOVE]],
    ["a registration that changed nothing", team, REGISTER, "Đăng ký lại", "failed", "Không đăng ký lại được nguồn của team. Nguồn vẫn còn lỗi.", [RETRY, REGISTER]],
  ] as const)("shows the result of %s that failed in place of the line", async (_, source, button, confirm, code, words, buttons) => {
    repair = vi.fn(async () => ({ ok: false, code }) as CodexRepairResult);
    const dialog = await open(answer({ codexSources: [source] }));

    await dialog.press(button);
    await dialog.press(confirm);

    expect(list).toHaveBeenCalledTimes(2);
    expect(dialog.shown()).toContain(words);
    expect(dialog.shown()).not.toContain("⚠");
    expect(dialog.buttons()).toEqual(buttons);
  });

  const GONE_LINE = "Không đăng ký lại được nguồn của team. Nguồn của team không còn trong Codex.";
  const ADD_ONLY = "Đăng ký lại nguồn của team trong Codex? Agent-Memory sẽ thêm lại nguồn của team từ thư mục plugin của team trên máy. Plugin đã cài không bị gỡ. Huỷ Đăng ký lại";

  /** The team source was removed and not added, and the form now shows that. */
  async function teamGone(...after: DetectedPlugins[]) {
    repair = vi.fn(async () => ({ ok: false, code: "unregistered" }) as CodexRepairResult);
    const dialog = await open(answer({ codexSources: [team] }), ...after);
    await dialog.press(REGISTER);
    await dialog.press("Đăng ký lại");
    return dialog;
  }

  it("keeps the line and its button after “Thử lại” while the team source is not registered", async () => {
    const dialog = await teamGone(answer());

    expect(dialog.shown()).toContain(GONE_LINE);
    await dialog.press(RETRY);

    expect(list).toHaveBeenCalledTimes(3);
    expect(dialog.shown()).toContain(GONE_LINE);
    expect(dialog.buttons()).toEqual([RETRY, REGISTER]);
  });

  it("says in the confirmation that the source is only added, when it is not registered", async () => {
    const dialog = await teamGone(answer());

    await dialog.press(RETRY);
    await dialog.press(REGISTER);

    expect(dialog.shown()).toContain(ADD_ONLY);
    expect(dialog.shown()).not.toContain("sẽ xoá mục nguồn của team");
  });

  it.each([
    ["a registration that succeeds", { ok: true }],
    ["an answer that the source needs no registration", { ok: false, code: "refused" }],
  ] as const)("drops the line after %s", async (_, result) => {
    const dialog = await teamGone(answer());
    repair = vi.fn(async () => result as CodexRepairResult);

    await dialog.press(REGISTER);
    await dialog.press("Đăng ký lại");

    expect(repair).toHaveBeenCalledWith({ action: "register", name: team.name });
    expect(dialog.shown()).not.toContain("nguồn của team");
  });

  it.each([["failed"], ["unregistered"]] as const)("keeps the line when the add is %s again", async (code) => {
    const dialog = await teamGone(answer());
    repair = vi.fn(async () => ({ ok: false, code }) as CodexRepairResult);

    await dialog.press(REGISTER);
    await dialog.press("Đăng ký lại");

    expect(dialog.shown()).toContain(GONE_LINE);
    expect(dialog.buttons()).toEqual([RETRY, REGISTER]);
  });

  it("keeps the line while another source is repaired", async () => {
    const dialog = await teamGone(answer({ codexSources: [studio] }), answer());
    repair = vi.fn(async () => ({ ok: true }) as CodexRepairResult);

    await dialog.press(REMOVE);
    await dialog.press("Xoá nguồn");

    expect(dialog.shown()).toContain(GONE_LINE);
    expect(dialog.shown()).not.toContain("studio-tools");
  });

  it("drops the line when the list holds a plugin of the team again", async () => {
    const teamRow: DetectedPlugins["plugins"][number] = { tool: "codex", name: "shared", version: "1.0.0", source: { kind: "team" } };
    const dialog = await teamGone(answer(), answer({ plugins: [row, teamRow] }));

    await dialog.press(RETRY);

    expect(dialog.shown()).not.toContain(GONE_LINE);
  });

  it("shows the line of the team source, not that it is gone, when the list has it again", async () => {
    repair = vi.fn(async () => ({ ok: false, code: "unregistered" }) as CodexRepairResult);
    const dialog = await open(answer({ codexSources: [team] }));

    await dialog.press(REGISTER);
    await dialog.press("Đăng ký lại");

    expect(dialog.shown()).not.toContain("không còn trong Codex");
    expect(dialog.shown()).toContain("⚠ Nguồn plugin Codex “agent-memory-team” bị lỗi.");
  });

  it.each([
    ["refused", { codexSources: [studio] }],
    ["failed", {}],
  ] as const)("shows no result line when the answer is %s and the list shows why", async (code, after) => {
    repair = vi.fn(async () => ({ ok: false, code }) as CodexRepairResult);
    const dialog = await open(answer({ codexSources: [studio] }), answer(after as Partial<DetectedPlugins>));

    await dialog.press(REMOVE);
    await dialog.press("Xoá nguồn");

    expect(dialog.shown()).not.toContain("Không xoá được");
  });

  it("treats a call that fails like a repair that failed", async () => {
    repair = vi.fn(async () => Promise.reject(new Error("offline")));
    const dialog = await open(answer({ codexSources: [studio] }));

    await dialog.press(REMOVE);
    await dialog.press("Xoá nguồn");

    expect(dialog.shown()).toContain("Không xoá được nguồn “studio-tools”. Nguồn vẫn còn lỗi.");
  });
});
