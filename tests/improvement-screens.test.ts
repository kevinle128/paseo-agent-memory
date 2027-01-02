/**
 * The screens of a suggestion for a personal skill: the Inbox card, the mark on the row and the dialog with each of its
 * states, in both languages and with a fake server.
 */
import { createElement, type ComponentType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import english from "../client/locales/en.json";
import vietnamese from "../client/locales/vi.json";
import type { Improvement, SyncedFolder, SyncedList } from "../shared/skill-synced";
import { renderSurface } from "./render-surface";

const shown = vi.hoisted(() => ({ title: undefined as string | undefined }));
const rpc = vi.hoisted(() => ({ calls: [] as [string, unknown][], answers: {} as Record<string, unknown> }));
const language = vi.hoisted(() => ({ current: null as object | null }));
const drawn = vi.hoisted(() => [] as { type: string; props: any }[]);

vi.mock("react-native", async () => {
  const { createElement } = await import("react");
  const native = (type: string) => (props: object) => {
    drawn.push({ type, props });
    return createElement(`${type}Host`, props);
  };
  return { Pressable: native("Pressable"), Text: native("Text"), View: native("View") };
});
vi.mock("@getpaseo/plugin/client/ui", () => ({
  Modal: Object.assign(
    function Modal(props: { children?: unknown; open?: boolean; title?: string }) {
      if (props.open) shown.title = props.title;
      return props.open ? (props.children ?? null) : null;
    },
    { Content: (props: { children?: unknown }) => props.children ?? null },
  ),
  ScrollView: "ScrollView",
  TextInput: "TextInput",
  SettingsSelect: "SettingsSelect",
  Icon: "Icon",
}));
vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: () => ({ message: (key: string) => key, resources: { en: {} } }),
  useTranslation: () => ({
    t: (key: string, vars: Record<string, unknown> = {}) => {
      const text = key.split(".").reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], language.current!);
      return typeof text === "string" ? text.replace(/{{(\w+)}}/g, (_match, name: string) => String(vars[name])) : key;
    },
  }),
  useRpc: (called: { name: string }) => async (input: unknown) => {
    rpc.calls.push([called.name, input]);
    const answer = rpc.answers[called.name];
    if (answer instanceof Error) throw answer;
    return typeof answer === "function" ? (answer as (input: unknown) => unknown)(input) : answer;
  },
}));

import { ImprovementDialog } from "../client/improvement-dialog";
import { SkillInbox } from "../client/skill-inbox";
import { SyncedSkillsSection } from "../client/synced-skills-section";
import { improvementTarget, inboxMessages, syncedInboxCards, type ImprovementTarget } from "../client/skill-hub-view";

const styles = new Proxy({}, { get: (_target, name) => ({ name }) }) as never;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const day = (date: number) => new Date(2026, 11, date, 10).getTime();

const use = (over: Partial<Improvement["uses"][number]> = {}): Improvement["uses"][number] => ({
  at_ms: day(17),
  tool: "claude",
  task: "Release 0.13",
  goal: "no",
  follow: "broken",
  corrected: false,
  step: "3. Build",
  problem: "No such command.",
  note: "Stopped there.",
  ...over,
});
const changes = (added = 1, removed = 1): NonNullable<Improvement["changes"]> => ({
  baseVersion: 2,
  files: [{ path: "SKILL.md", skill: null, status: "M", added, removed, binary: false, hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [{ kind: "del", oldNo: 1, text: "run build:image" }, { kind: "add", newNo: 1, text: "run image:build" }] }] }],
  totals: { files: 1, skills: 0, added, removed },
});
const suggestion = (over: Partial<Improvement> = {}): Improvement => ({
  proposal_id: "p1",
  skill_id: "skl-1",
  name: "deploy-notes",
  base_version: 2,
  can_decide: true,
  reason: "The build command is out of date.",
  kind: "outdated_command",
  numbers: { sessions: 3, uses: 3, judged: 7 },
  uses: [use()],
  good_uses: [{ at_ms: day(13), tool: "codex", task: "Release 0.12" }],
  protected_fields: [],
  changes: changes(),
  ...over,
});
const folder = (over: Partial<SyncedFolder> = {}): SyncedFolder => ({
  machine_id: "this",
  harness: "claude",
  root_kind: "claude_user",
  relative_path: "deploy-notes/SKILL.md",
  folder_hashes: ["h1"],
  synced_version: 2,
  present: true,
  reason: null,
  machine_name: "LAPTOP-01",
  ...over,
});
const BOTH = [folder(), folder({ harness: "codex", root_kind: "codex_user" })];
const AWAY = [folder({ machine_id: "other", machine_name: "DESK-02" })];
const list = (improvements: Improvement[], folders: SyncedFolder[] = BOTH): SyncedList => ({
  state: "connected",
  machineId: "this",
  toSync: [],
  stopped: [],
  teams: [{ teamId: "T1", name: "Team One", isAdmin: false, items: [{ skill_id: "skl-1", name: "deploy-notes", version: 2, stopped: null, folders }], ...(improvements.length ? { improvements } : {}) }],
});
const targetOf = (over: Partial<Improvement> = {}, folders: SyncedFolder[] = BOTH, own = true): ImprovementTarget =>
  improvementTarget("T1", suggestion(over), [{ skill_id: "skl-1", name: "deploy-notes", version: 2, stopped: null, folders }], "this", own);

const WRITTEN = {
  state: "ok",
  version: 3,
  folders: [
    { folder: { harness: "claude", rootKind: "claude_user", relativePath: "deploy-notes/SKILL.md" }, result: "written", pulledHash: "c".repeat(64) },
    { folder: { harness: "codex", rootKind: "codex_user", relativePath: "deploy-notes/SKILL.md" }, result: "written", pulledHash: "d".repeat(64) },
  ],
};
const folders = (...results: string[]) => ({
  state: "ok",
  version: null,
  folders: results.map((result, at) => ({ ...WRITTEN.folders[at]!, result, pulledHash: undefined })),
});

function mount<P extends object>(component: ComponentType<P>, props: P) {
  const view = renderSurface(createElement(component, props));
  const press = async (label: string) => {
    const hit = view.press.find((row) => row.label === label);
    if (!hit) throw new Error(`no button ${label}: ${view.press.map((row) => row.label).join(", ")}`);
    hit.onPress!();
    view.rerender();
    await settle();
    view.rerender();
  };
  return { view, press, text: () => view.texts.join("\n"), button: (label: string) => view.press.find((row) => row.label === label) };
}

function open(target: ImprovementTarget = targetOf(), answers: Record<string, unknown> = {}) {
  rpc.answers = {
    "skills.improvements.apply": WRITTEN,
    "skills.improvements.reject": { ok: true },
    "skills.synced.restore": { state: "ok" },
    ...answers,
  };
  const closed = vi.fn();
  const changed = vi.fn(async () => undefined);
  return { ...mount(ImprovementDialog, { target, owner: "Binh", styles, onClose: closed, onChanged: changed }), closed, changed };
}

const look = (label: string) => {
  const { props } = drawn.findLast((row) => row.type === "Pressable" && row.props.accessibilityLabel === label)!;
  const opacity = [props.style].flat(Infinity).reduce<number>((last, style: any) => style?.opacity ?? last, 1);
  return { disabled: props.disabled, state: props.accessibilityState?.disabled ?? false, faded: opacity === 0.5 };
};
const OFF = { disabled: true, state: true, faded: true };
const ON = { disabled: false, state: false, faded: false };
/** The warning boxes that hold a reason of the place; the dialog can have other warning boxes. */
const placeWarnings = ({ elsewhere, notHere }: { elsewhere: string; notHere: string }) =>
  drawn
    .filter((row) => row.type === "View" && row.props.style?.name === "warning")
    .flatMap(({ props }) => [props.children].flat())
    .filter((child) => [elsewhere, notHere].includes(child?.props?.children))
    .map((child) => [child.props.style.name, child.props.children]);
const styleOf = (text: string) => drawn.findLast((row) => row.type === "Text" && row.props.children === text)?.props.style.name;

afterEach(() => {
  drawn.length = 0;
  rpc.calls.length = 0;
  shown.title = undefined;
});

/** Every text of the two languages; the two have the same meaning. */
const TEXTS = {
  vi: {
    messages: vietnamese,
    card: ["Gợi ý sửa skill", "3 trong 7 lần dùng gặp lỗi này"],
    cardBody: "The build command is out of date. Lỗi này lặp lại trong 3 phiên của bạn. Hệ thống đề nghị sửa 1 dòng.",
    cardButton: "Xem gợi ý",
    mark: "1 gợi ý sửa",
    title: "Gợi ý sửa deploy-notes",
    detail: [
      "bản 2",
      "Chờ bạn quyết định",
      "Skill riêng của Binh",
      "Sửa gì",
      "Bản 2 → bản 3 · 1 dòng thay đổi",
      "Vì sao",
      "Lệnh trong skill đã cũ",
      "The build command is out of date.",
      "3 trong 7 lần dùng bản 2 gặp lỗi này.",
      "Các phiên gặp lỗi này",
      "17/12 · Claude Code · Release 0.13",
      "Việc xong không?",
      "Không",
      "Có theo skill không?",
      "Bỏ hoặc làm sai bước bắt buộc",
      "3. Build",
      "No such command.",
      "Các lần skill chạy tốt",
      "13/12 · Codex · Release 0.12",
      "Hệ thống chưa tự thử bản sửa này. Bạn đọc kỹ trước khi duyệt.",
      "Nếu skill này do một bộ cài sẵn đưa vào máy, sau khi sửa, nó có thể không nhận bản cập nhật của bộ đó nữa, hoặc bị bản cập nhật ghi đè.",
      "Khi bạn duyệt: hệ thống cất bản cũ, sửa skill cho Claude Code và Codex trên máy này, rồi gửi bản mới lên server.",
    ],
    approve: "Duyệt",
    reject: "Từ chối",
    done: [
      "Đã sửa deploy-notes",
      "Claude Code trên máy này: đã dùng bản mới.",
      "Codex trên máy này: đã dùng bản mới.",
      "Server đã có bản 3. Có hiệu lực từ lần mở skill tiếp theo.",
      "Bản cũ đã được cất trên máy này.",
      "bản 3",
    ],
    back: "Quay lại bản trước",
    wentBack: "Đã quay lại bản 2 trên máy này. Bản 3 vẫn ở trên server.",
    offline: "Đã sửa trên máy. Sẽ gửi lên server ở lần đồng bộ sau. Có hiệu lực từ lần mở skill tiếp theo.",
    changed: ["Skill đã đổi trên máy từ lúc có gợi ý. Chưa ghi gì.", "Gợi ý này sẽ hết hiệu lực ở lần đồng bộ sau. Bản bạn đang có được giữ nguyên."],
    link: "Không ghi được vì thư mục skill là một đường dẫn tắt. Chưa ghi gì.",
    half: "Codex trên máy này: chưa sửa, vì thư mục đã đổi từ lúc có gợi ý. Bản đang có được giữ nguyên.",
    notSendable: "Bản sửa có chữ giống mật khẩu hoặc khoá, hoặc quá lớn, nên không gửi lên server được. Chưa ghi gì.",
    elsewhere: "Skill này nằm ở máy DESK-02. Mở Skill Hub trên máy đó để duyệt.",
    notHere: "Máy này chưa có bản 2 của skill. Lấy bản mới ở “Quản lý Skill” rồi duyệt.",
    why: "Vì sao bạn từ chối?",
    placeholder: "Ví dụ: lệnh mới chỉ có ở nhánh dev",
    send: "Từ chối gợi ý",
    cancel: "Huỷ",
    needed: "Cần có lý do.",
    rejected: [
      "Đã từ chối. Skill giữ nguyên.",
      "Lý do của bạn: “only on dev”.",
      "Hệ thống chỉ viết gợi ý khác cho bản này khi có thêm 3 phiên gặp lỗi mới, và nó sẽ đọc lý do này.",
    ],
    gone: "Các phiên này đã bị xoá nên không xem lại được. Bạn vẫn có thể đọc thay đổi ở trên và quyết định.",
    corrected: ["Phiên bạn đã sửa lại agent"],
    permission: "Bản sửa này đổi quyền của skill: skill được phép chạy lệnh trên máy bạn. Hãy chắc là bạn muốn vậy.",
    fields: "Bản sửa này đổi phần cần chú ý của skill: model, hooks. Hãy chắc là bạn muốn vậy.",
    readOnly: "Bạn chỉ đọc được. Đây là skill riêng của Binh, nên chỉ Binh duyệt hoặc từ chối được.",
    waitsOwner: "Chờ Binh quyết định",
    adminNote: "Bạn đang xem skill của Binh. Admin đọc được gợi ý, nhưng chỉ Binh duyệt hoặc từ chối được.",
  },
  en: {
    messages: english,
    card: ["Suggestion for a skill", "3 of 7 uses had this problem"],
    cardBody: "The build command is out of date. This problem repeated in 3 of your sessions. The system suggests to change 1 line(s).",
    cardButton: "See the suggestion",
    mark: "1 suggestion(s)",
    title: "Suggestion for deploy-notes",
    detail: [
      "version 2",
      "Waits for your decision",
      "Personal skill of Binh",
      "What changes",
      "Version 2 → version 3 · 1 line(s) changed",
      "Why",
      "A command in the skill is out of date",
      "3 of 7 uses of version 2 had this problem.",
      "Sessions with this problem",
      "Was the task done?",
      "No",
      "Did the agent follow the skill?",
      "Skipped or broke a required step",
      "Uses where the skill worked",
      "The system has not tried this change yet. Read it with care before you approve.",
      "If a kit installed this skill on the machine, after the change it may not take updates of that kit any more, or an update may write over it.",
      "When you approve: the system keeps the old version, changes the skill for Claude Code and Codex on this machine, then sends the new version to the server.",
    ],
    approve: "Approve",
    reject: "Reject",
    done: [
      "deploy-notes is changed",
      "Claude Code on this machine: uses the new version.",
      "Codex on this machine: uses the new version.",
      "The server has version 3. It counts from the next time the skill is opened.",
      "The old version is kept on this machine.",
      "version 3",
    ],
    back: "Go back to the previous version",
    wentBack: "This machine is back on version 2. Version 3 stays on the server.",
    offline: "Changed on this machine. It goes to the server at the next sync. It counts from the next time the skill is opened.",
    changed: ["The skill changed on this machine after the suggestion. Nothing was written.", "This suggestion ends at the next sync. The version that you have stays."],
    link: "Cannot write, because the skill folder is a link. Nothing was written.",
    half: "Codex on this machine: not changed, because the folder changed after the suggestion. The present version stays.",
    notSendable: "The change has text that looks like a password or a key, or is too large, so it cannot be sent to the server. Nothing was written.",
    elsewhere: "This skill is on the machine DESK-02. Open the Skill Hub on that machine to approve.",
    notHere: "This machine does not have version 2 of the skill. Take the newer version in “Manage skills”, then approve.",
    why: "Why do you reject it?",
    placeholder: "Example: the new command is on the dev branch only",
    send: "Reject the suggestion",
    cancel: "Cancel",
    needed: "A reason is needed.",
    rejected: [
      "Rejected. The skill stays as it is.",
      "Your reason: “only on dev”.",
      "The system writes another suggestion for this version only after 3 more sessions with a new problem, and it reads this reason.",
    ],
    gone: "These sessions were deleted, so they cannot be opened again. You can still read the change above and decide.",
    corrected: ["Sessions where you corrected the agent"],
    permission: "This change alters the rights of the skill: the skill may run commands on your machine. Be sure that you want this.",
    fields: "This change alters sensitive settings of the skill: model, hooks. Be sure that you want this.",
    readOnly: "You can only read. This is a personal skill of Binh, so only Binh can approve or reject.",
    waitsOwner: "Waits for Binh",
    adminNote: "You look at the skills of Binh. An admin can read a suggestion, but only Binh can approve or reject it.",
  },
} as const;

describe.each(Object.entries(TEXTS))("a suggestion in %s", (_code, words) => {
  const speak = () => (language.current = words.messages);
  const has = (screen: { view: { texts: string[] } }, ...texts: readonly string[]) => {
    for (const text of texts) expect(screen.view.texts).toContain(text);
  };

  it("is a card of the Inbox, also under the filter of what needs action", () => {
    speak();
    const opened = vi.fn();
    const entries = inboxMessages("action", { copies: [], given: [] } as never, undefined, syncedInboxCards(list([suggestion()])));
    const inbox = mount(SkillInbox, { entries, styles, onChoose: async () => true, onImprove: opened });
    has(inbox, ...words.card, words.cardBody, "deploy-notes");
    inbox.button(words.cardButton)!.onPress!();
    expect(opened).toHaveBeenCalledWith(expect.objectContaining({ target: targetOf() }));
  });

  it("marks the first row of the skill, and an admin reads it on the rows of another person", () => {
    speak();
    const opened = vi.fn();
    const props = { person: "Binh", failed: false, styles, onChanged: async () => undefined, onCompare: () => undefined, onPull: () => undefined, onImprove: opened, pushed: null };
    const own = mount(SyncedSkillsSection, { ...props, own: true, list: list([suggestion()]) });
    expect(own.view.press.filter((hit) => hit.label === words.mark)).toHaveLength(1);
    expect(own.view.texts).not.toContain(words.adminNote);
    own.button(words.mark)!.onPress!();
    expect(opened).toHaveBeenLastCalledWith(targetOf());

    const other = mount(SyncedSkillsSection, { ...props, own: false, list: list([suggestion({ can_decide: false })], AWAY) });
    has(other, words.adminNote);
    other.button(words.mark)!.onPress!();
    expect(opened).toHaveBeenLastCalledWith(expect.objectContaining({ canDecide: false }));
  });

  it("shows the change, the reason, the sessions, the good uses and the two buttons", () => {
    speak();
    const dialog = open();
    expect(shown.title).toBe(words.title);
    has(dialog, ...words.detail);
    expect(dialog.text()).toContain("run image:build");
    expect(dialog.button(words.approve)!.disabled).toBe(false);
    expect(dialog.button(words.reject)).toBeDefined();
    expect(dialog.view.texts).not.toContain(words.permission);
  });

  it("says what was written, and goes back", async () => {
    speak();
    const dialog = open();
    await dialog.press(words.approve);
    has(dialog, ...words.done);
    expect(dialog.button(words.approve)).toBeUndefined();
    expect(dialog.changed).toHaveBeenCalledTimes(1);
    await dialog.press(words.back);
    has(dialog, words.wentBack);
    expect(dialog.button(words.back)).toBeUndefined();
    expect(rpc.calls).toEqual([
      ["skills.improvements.apply", { teamId: "T1", skillId: "skl-1", proposalId: "p1" }],
      ["skills.synced.restore", { teamId: "T1", skillId: "skl-1", folder: WRITTEN.folders[0]!.folder, pulledHash: "c".repeat(64) }],
      ["skills.synced.restore", { teamId: "T1", skillId: "skl-1", folder: WRITTEN.folders[1]!.folder, pulledHash: "d".repeat(64) }],
    ]);
  });

  it.each([
    ["the server does not have it yet", { ...WRITTEN, version: null }, [words.offline]],
    ["every folder changed", folders("changed", "changed"), words.changed],
    ["every folder is a link", folders("link", "link"), [words.link]],
    ["one folder changed", { ...WRITTEN, folders: [WRITTEN.folders[0]!, folders("changed", "changed").folders[1]!] }, [words.done[1]!, words.half]],
  ])("says so when %s", async (_name, answer, texts) => {
    speak();
    const dialog = open(targetOf(), { "skills.improvements.apply": answer });
    await dialog.press(words.approve);
    has(dialog, ...texts);
    expect(dialog.button(words.approve)).toBeUndefined();
  });

  it("says why nothing was written for a text that cannot be sent", async () => {
    speak();
    const dialog = open(targetOf(), { "skills.improvements.apply": { state: "error", code: "not_sendable" } });
    await dialog.press(words.approve);
    has(dialog, words.notSendable);
    expect(dialog.view.texts).not.toContain(words.done[0]);
  });

  it("offers no way back for a folder that changed while it was written", async () => {
    speak();
    const { pulledHash: _none, ...changedToo } = WRITTEN.folders[1]!;
    const only = open(targetOf(), { "skills.improvements.apply": { ...WRITTEN, folders: [changedToo] } });
    await only.press(words.approve);
    has(only, words.done[2]!, words.done[4]!);
    expect(only.button(words.back)).toBeUndefined();

    // The other folder can go back; this one still says that it has the new version.
    const both = open(targetOf(), { "skills.improvements.apply": { ...WRITTEN, folders: [WRITTEN.folders[0]!, changedToo] } });
    rpc.calls.length = 0;
    await both.press(words.approve);
    await both.press(words.back);
    has(both, words.wentBack, words.done[2]!);
    expect(both.view.texts).not.toContain(words.done[1]);
    expect(rpc.calls.filter(([name]) => name === "skills.synced.restore")).toHaveLength(1);
  });

  it.each([
    ["is on another machine", AWAY, words.elsewhere],
    ["is on no known machine", [folder({ synced_version: 1 })], words.notHere],
  ])("shows Approve as off, with the reason in a warning box above the buttons, when the skill %s", (_name, places, reason) => {
    speak();
    const dialog = open(targetOf({}, places));
    expect(look(words.approve)).toEqual(OFF);
    expect(look(words.reject)).toEqual(ON);
    expect(placeWarnings(words)).toEqual([["warnNote", reason]]);
    expect(dialog.view.texts.filter((text) => text === reason)).toHaveLength(1);
    expect(dialog.view.texts[dialog.view.texts.indexOf(reason) + 1]).toBe(words.approve);
  });

  it("shows Approve as on, with the plan as muted text, when the skill is on this machine", () => {
    speak();
    open();
    expect(look(words.approve)).toEqual(ON);
    expect(look(words.reject)).toEqual(ON);
    expect(placeWarnings(words)).toEqual([]);
    expect(styleOf(words.detail.at(-1)!)).toBe("muted");
  });

  it("shows both buttons as off while a call runs", async () => {
    speak();
    let answer!: (result: unknown) => void;
    const dialog = open(targetOf(), { "skills.improvements.apply": () => new Promise((resolve) => (answer = resolve)) });
    dialog.button(words.approve)!.onPress!();
    dialog.view.rerender();
    expect(look(words.approve)).toEqual(OFF);
    expect(look(words.reject)).toEqual(OFF);
    answer({ state: "error", code: "gone" });
    await settle();
    dialog.view.rerender();
    expect(look(words.approve)).toEqual(ON);
    expect(look(words.reject)).toEqual(ON);
  });

  it("asks for the reason of a rejection, which must not be empty", async () => {
    speak();
    const dialog = open();
    await dialog.press(words.reject);
    has(dialog, words.why, words.needed);
    expect(dialog.view.inputs[0]!.placeholder).toBe(words.placeholder);
    expect(look(words.send)).toEqual(OFF);
    dialog.view.inputs[0]!.onChangeText("   ");
    dialog.view.rerender();
    expect(dialog.button(words.send)!.disabled).toBe(true);
    await dialog.press(words.cancel);
    expect(dialog.view.inputs).toEqual([]);
    await dialog.press(words.reject);
    dialog.view.inputs[0]!.onChangeText(" only on dev ");
    dialog.view.rerender();
    expect(look(words.send)).toEqual(ON);
    await dialog.press(words.send);
    has(dialog, ...words.rejected);
    expect(dialog.button(words.approve)).toBeUndefined();
    expect(dialog.changed).toHaveBeenCalledTimes(1);
    expect(rpc.calls).toEqual([["skills.improvements.reject", { teamId: "T1", skillId: "skl-1", proposalId: "p1", reason: "only on dev" }]]);
  });

  it("has the forms for a correction, for deleted sessions and for a change of rights", () => {
    speak();
    const corrected = open(targetOf({ numbers: { sessions: 1, uses: 1, judged: 1 }, uses: [use({ corrected: true })] }));
    has(corrected, ...words.corrected);
    // No line of the counts and no good uses in this form.
    expect(corrected.view.texts).not.toContain(words.detail[8]);
    expect(corrected.view.texts).not.toContain(words.detail[17]);

    const gone = open(targetOf({ numbers: { sessions: 0, uses: 0, judged: 7 }, uses: [] }));
    has(gone, words.gone);
    expect(gone.text()).not.toMatch(/\b0 (trong|of) /);

    has(open(targetOf({ protected_fields: ["allowed-tools"] })), words.permission);
    // Another field does not let the skill run commands, so the sentence names the field and says no more.
    const other = open(targetOf({ protected_fields: ["model", "hooks"] }));
    has(other, words.fields);
    expect(other.view.texts).not.toContain(words.permission);
    // With both, each change is named: the one that lets the skill run commands, and the others.
    has(open(targetOf({ protected_fields: ["model", "allowed-tools", "hooks"] })), words.permission, words.fields);
  });

  it("lets an admin read, with no button to decide", () => {
    speak();
    const dialog = open(targetOf({ can_decide: false }, AWAY, false));
    has(dialog, words.readOnly, words.waitsOwner);
    expect(dialog.button(words.approve)).toBeUndefined();
    expect(dialog.button(words.reject)).toBeUndefined();
  });
});

describe("the dialog of a suggestion", () => {
  const vi_ = TEXTS.vi;

  it("takes a second press before the next draw as one", async () => {
    language.current = vietnamese;
    const dialog = open();
    const button = dialog.button(vi_.approve)!;
    button.onPress!();
    button.onPress!();
    await settle();
    expect(rpc.calls.map(([name]) => name)).toEqual(["skills.improvements.apply"]);
  });

  it("shows no tag for a value that is not known, and no name for a kind that is not known", () => {
    language.current = vietnamese;
    const dialog = open(targetOf({ kind: "new_kind", uses: [use({ goal: "unknown", follow: "unknown" })] }));
    expect(dialog.view.texts).not.toContain("Việc xong không?");
    expect(dialog.view.texts).not.toContain("Có theo skill không?");
    expect(dialog.text()).not.toContain("improve.kind");
  });

  it("keeps the buttons and says that nothing was written when the approval is refused", async () => {
    language.current = vietnamese;
    const dialog = open(targetOf(), { "skills.improvements.apply": { state: "error", code: "gone" } });
    await dialog.press(vi_.approve);
    expect(dialog.view.texts).toContain("Gợi ý này không còn chờ nữa. Chưa ghi gì.");
    expect(dialog.button(vi_.approve)).toBeDefined();
  });

  it("says that it cannot tell when the call has no answer", async () => {
    language.current = vietnamese;
    const dialog = open(targetOf(), { "skills.improvements.apply": new Error("closed") });
    await dialog.press(vi_.approve);
    expect(dialog.view.texts).toContain("Không rõ đã sửa hay chưa. Hãy xem lại thư mục skill rồi thử lại.");
    expect(dialog.changed).toHaveBeenCalled();
  });

  it("keeps the way back for a folder that did not go back", async () => {
    language.current = vietnamese;
    const dialog = open(targetOf(), {
      "skills.synced.restore": (input: { folder: { harness: string } }) => (input.folder.harness === "codex" ? { state: "error", code: "changed" } : { state: "ok" }),
    });
    await dialog.press(vi_.approve);
    await dialog.press(vi_.back);
    expect(dialog.text()).toContain("Codex: ");
    expect(dialog.view.texts).not.toContain(vi_.wentBack);
    rpc.answers["skills.synced.restore"] = { state: "ok" };
    rpc.calls.length = 0;
    await dialog.press(vi_.back);
    expect(rpc.calls).toHaveLength(1);
    expect(dialog.view.texts).toContain(vi_.wentBack);
  });

  it("goes back in each of two project folders of one tool", async () => {
    language.current = vietnamese;
    const inProject = (path: string, hash: string) => ({ folder: { harness: "claude", rootKind: "claude_project", relativePath: path }, result: "written", pulledHash: hash.repeat(64) });
    const dialog = open(targetOf(), {
      "skills.improvements.apply": { state: "ok", version: 3, folders: [inProject("one/deploy-notes/SKILL.md", "c"), inProject("two/deploy-notes/SKILL.md", "d")] },
    });
    await dialog.press(vi_.approve);
    rpc.calls.length = 0;
    await dialog.press(vi_.back);
    expect(rpc.calls.map(([, input]) => (input as { folder: { relativePath: string } }).folder.relativePath)).toEqual(["one/deploy-notes/SKILL.md", "two/deploy-notes/SKILL.md"]);
    expect(dialog.view.texts).toContain(vi_.wentBack);
  });

  it("keeps the suggestion when the server does not take the rejection", async () => {
    language.current = vietnamese;
    const dialog = open(targetOf(), { "skills.improvements.reject": { ok: false } });
    await dialog.press(vi_.reject);
    dialog.view.inputs[0]!.onChangeText("no");
    dialog.view.rerender();
    await dialog.press(vi_.send);
    expect(dialog.view.texts).toContain("Không gửi được lời từ chối. Hãy thử lại.");
    expect(dialog.button(vi_.send)).toBeDefined();
  });

  it("has Duyệt off when the change cannot be drawn", () => {
    language.current = vietnamese;
    const dialog = open(targetOf({ changes: undefined, diff_error: "git_missing" }));
    expect(dialog.view.texts).toContain(vietnamese.changeErrors.git_missing);
    expect(dialog.button(vi_.approve)!.disabled).toBe(true);
  });

  it("asks for the newer version first when no folder anywhere has the version of the suggestion", () => {
    language.current = vietnamese;
    const dialog = open(targetOf({}, [folder({ synced_version: 1 })]));
    expect(dialog.view.texts).toContain("Máy này chưa có bản 2 của skill. Lấy bản mới ở “Quản lý Skill” rồi duyệt.");
    expect(dialog.button(vi_.approve)!.disabled).toBe(true);
  });
});
