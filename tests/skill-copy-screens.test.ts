/**
 * The screens of skill copy: the teammates' list and the copy dialog, the Inbox, the sidebar count and
 * the pill above the composer.
 */
import { createElement, type ComponentType } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginClientContext, PluginScreenProps } from "@getpaseo/plugin/client";
import { CopySkillDialog } from "../client/copy-skill-dialog";
import { SkillInbox } from "../client/skill-inbox";
import { NoticeCount, skillNoticePill } from "../client/skill-notices";
import { SkillHubScreen } from "../client/skill-hub-screen";
import { inboxMessages, skillInboxLocation, startingInboxFilter, teamSkillRows, versionTitles } from "../client/skill-hub-view";
import { TeamSkillsSection } from "../client/team-skills-section";
import contribute from "../index.client";
import type { CopyView, SkillCopiesState, TeamSkill, TeamSkillsResult } from "../shared/skill-copies";
import { renderSurface, type Surface } from "./render-surface";

vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator",
  Pressable: "Pressable",
  StyleSheet: { create: (styles: unknown) => styles },
  Text: "Text",
  View: "View",
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  ComposerPill: "ComposerPill",
  Icon: "Icon",
  Modal: Object.assign(function Modal(props: { children?: unknown; open?: boolean }) {
    return props.open ? (props.children ?? null) : null;
  }, {
    Content: function Content(props: { children?: unknown }) {
      return props.children ?? null;
    },
  }),
  ScrollView: "ScrollView",
  SettingsSelect: "SettingsSelect",
  SettingsSwitch: "SettingsSwitch",
  SidebarRow: "SidebarRow",
  TextInput: "TextInput",
}));

const rpcCalls: Array<{ name: string; input: unknown }> = [];
let rpcReply: (name: string, input: unknown) => unknown = () => undefined;

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: () => ({ message: (key: string) => key, resources: { en: {} } }),
  useTranslation: () => ({
    locale: "en",
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key} ${JSON.stringify(vars)}` : key),
  }),
  useRpc: (rpc: { name: string }) => async (input: unknown) => {
    rpcCalls.push({ name: rpc.name, input });
    return rpcReply(rpc.name, input);
  },
  useSettings: () => ({ status: "ready", values: { enabled: true }, revision: 1, saving: false, saveError: null, save: async () => true }),
}));

let copiesData: SkillCopiesState | undefined;
let teamData: TeamSkillsResult | undefined;
const cacheWrites: Array<{ key: readonly unknown[]; value: unknown }> = [];

vi.mock("@tanstack/react-query", () => ({
  useQuery: ({ queryKey }: { queryKey: readonly unknown[] }) => {
    const idle = { isError: false, isFetching: false };
    if (queryKey[0] === "account-status") {
      return {
        ...idle,
        data: {
          state: "connected", origin: "https://panel.example", account: { username: "binh" }, teams: [],
          deviceName: "laptop", expiresAt: "2027-01-01T00:00:00.000Z", renewDue: false,
        },
      };
    }
    if (queryKey[0] === "skill-copies") return { ...idle, data: copiesData };
    if (queryKey[0] === "skill-hub" && queryKey[1] === "team-skills") return { ...idle, data: teamData };
    return { ...idle, data: undefined };
  },
  useQueryClient: () => ({
    cancelQueries: async () => undefined,
    invalidateQueries: async () => undefined,
    getQueryData: () => undefined,
    setQueryData: (key: readonly unknown[], value: unknown) => void cacheWrites.push({ key, value }),
  }),
}));

const skill = (over: Partial<TeamSkill> = {}): TeamSkill => ({
  inventory_id: 1,
  owner_user_id: "an",
  owner_name: "An",
  name: "notes",
  content_hash: "a".repeat(64),
  harness: "claude",
  online: false,
  reported_at_ms: 100,
  ...over,
});

const copy = (over: Partial<CopyView> = {}): CopyView => ({
  copyId: "skcp-1",
  name: "notes",
  ownerName: "An",
  ownerOnline: true,
  status: "waiting",
  reason: null,
  needsChoice: false,
  changed: false,
  unseen: false,
  at: 10,
  ...over,
});

const state = (over: Partial<SkillCopiesState> = {}): SkillCopiesState => ({
  supported: true, copies: [], given: [], count: 0, fresh: false, ...over,
});

const theme = { colors: new Proxy({}, { get: () => "#111" }) };
const styles = new Proxy({}, { get: (_target, key) => ({ key }) }) as never;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const text = (surface: Surface) => surface.texts.join("\n");
const press = (surface: Surface, id: string) => surface.press.find((hit) => hit.testID === id);

beforeEach(() => {
  rpcCalls.length = 0;
  cacheWrites.length = 0;
  rpcReply = () => undefined;
  copiesData = state();
  teamData = undefined;
});

describe("teammates' skills", () => {
  const skills = [
    skill({ inventory_id: 1 }),
    skill({ inventory_id: 2, owner_user_id: "chi", owner_name: "Chi", online: true, reported_at_ms: 50 }),
    skill({ inventory_id: 3, owner_user_id: "chi", owner_name: "Chi", content_hash: "b".repeat(64) }),
    skill({ inventory_id: 4, name: "deploy" }),
  ];

  it("groups by name and by hash, counts people once, and puts an online owner first", () => {
    const rows = teamSkillRows(skills, "");
    expect(rows.map((row) => [row.name, row.versions.length, row.people])).toEqual([["deploy", 1, 1], ["notes", 2, 2]]);
    expect(rows[1]!.versions[0]!.owners.map((owner) => [owner.name, owner.online, owner.inventoryId])).toEqual([
      ["Chi", true, 2],
      ["An", false, 1],
    ]);
    expect(teamSkillRows(skills, "DEP").map((row) => row.name)).toEqual(["deploy"]);
  });

  it("numbers the second version of one owner, so the two can be told apart", () => {
    const two = [skill({ inventory_id: 1 }), skill({ inventory_id: 2, content_hash: "b".repeat(64) })];
    expect(versionTitles(teamSkillRows(two, "")[0]!.versions)).toEqual([
      { name: "An", again: "" },
      { name: "An", again: " (2)" },
    ]);
  });

  it("lists one row per name, searches, and opens a row", () => {
    const opened: string[] = [];
    const surface = renderSurface(
      createElement(TeamSkillsSection, { skills, failed: false, styles, onOpen: (row) => opened.push(row.name) }),
    );
    expect(text(surface)).toContain('copies.row {"versions":2,"people":2}');
    expect(text(surface)).toContain("copies.teamSkills");
    press(surface, "team-skill:notes")!.onPress!();
    expect(opened).toEqual(["notes"]);

    surface.inputs[0]!.onChangeText("nothing");
    surface.rerender();
    expect(text(surface)).toContain("copies.none");
  });
});

describe("copy dialog", () => {
  const row = teamSkillRows(
    [skill({ inventory_id: 9, online: true }), skill({ inventory_id: 8, content_hash: "b".repeat(64), owner_name: "Chi" })],
    "",
  )[0]!;

  function dialog(copies: CopyView[] = [], onCopy = vi.fn(async (): Promise<SkillCopiesState | null> => state({ copies: [copy()] }))) {
    const onCancel = vi.fn(async () => true);
    const surface = renderSurface(createElement(CopySkillDialog, { skill: row, copies, styles, onCopy, onCancel, onClose: () => {} }));
    return { surface, onCopy, onCancel };
  }

  it("warns before the press and asks the online owner of the chosen version", async () => {
    const { surface, onCopy } = dialog();
    expect(text(surface)).toContain('copies.choose {"count":2}');
    expect(text(surface)).toContain('copies.versionOf {"name":"An"}');
    expect(text(surface)).toContain('copies.versionOnline {"count":1}');
    expect(text(surface)).toContain("copies.warning");
    expect(text(surface)).toContain("copies.copyNow");
    expect(text(surface)).not.toContain("copies.offlineNote");
    expect(press(surface, "copy-close")).toBeDefined();
    press(surface, "copy-confirm")!.onPress!();
    await tick();
    expect(onCopy).toHaveBeenLastCalledWith(9);

    const other = dialog();
    press(other.surface, "copy-version:1")!.onPress!();
    other.surface.rerender();
    // Chi's machine is off: the dialog says so before the press, and names what the press will do.
    expect(text(other.surface)).toContain('copies.offlineNote {"name":"Chi"}');
    expect(text(other.surface)).toContain('copies.copyWhenOn {"name":"Chi"}');
    press(other.surface, "copy-confirm")!.onPress!();
    await tick();
    expect(other.onCopy).toHaveBeenLastCalledWith(8);
  });

  it.each([
    [copy({ ownerOnline: true }), "copies.copyingTitle"],
    [copy({ ownerOnline: false }), "copies.waitingTitle"],
  ])("shows the state of an open copy with Cancel", async (open, expected) => {
    const { surface, onCancel } = dialog([open]);
    expect(text(surface)).toContain(expected);
    expect(press(surface, "copy-confirm")).toBeUndefined();
    press(surface, "copy-cancel")!.onPress!();
    await tick();
    expect(onCancel).toHaveBeenCalledWith("skcp-1");
  });

  it("offers Cancel while the files are on their way", () => {
    const { surface } = dialog([copy({ status: "ready" })]);
    expect(text(surface)).toContain("copies.copyingTitle");
    expect(press(surface, "copy-cancel")).toBeDefined();
  });

  it("drops an answer for a skill that was closed meanwhile", async () => {
    let answer: (value: SkillCopiesState) => void = () => {};
    const other = teamSkillRows([skill({ name: "deploy" })], "")[0]!;
    const props = {
      copies: [copy({ status: "installed" })],
      styles,
      onCopy: () => new Promise<SkillCopiesState>((resolve) => (answer = resolve)),
      onCancel: async () => true,
      onClose: () => {},
    };
    const surface = renderSurface(createElement(CopySkillDialog, { ...props, skill: row }));
    press(surface, "copy-confirm")!.onPress!();
    surface.rerender(createElement(CopySkillDialog, { ...props, skill: other }));
    answer(state({ copies: [copy()] }));
    await tick();
    surface.rerender();

    expect(press(surface, "copy-confirm")).toBeDefined();
    expect(press(surface, "copy-cancel")).toBeUndefined();
  });

  it("sends a name that is taken to the Inbox", () => {
    const { surface } = dialog([copy({ status: "ready", needsChoice: true })]);
    expect(text(surface)).toContain("copies.conflictTitle");
    expect(text(surface)).toContain("copies.chooseInInbox");
    expect(press(surface, "copy-cancel")).toBeUndefined();
  });

  it("says when the request did not go through", async () => {
    const { surface } = dialog([], vi.fn(async () => null));
    press(surface, "copy-confirm")!.onPress!();
    await tick();
    surface.rerender();
    expect(text(surface)).toContain("copies.requestFailed");
  });
});

describe("inbox", () => {
  const full = state({
    copies: [
      copy({ copyId: "c-choice", status: "ready", needsChoice: true, at: 5 }),
      copy({ copyId: "c-arrived", status: "installed", at: 4 }),
      copy({ copyId: "c-waiting", ownerOnline: false, at: 3 }),
      copy({ copyId: "c-failed", status: "failed", reason: "secret_found", at: 2 }),
      copy({ copyId: "c-kept", status: "kept_existing", at: 9 }),
      copy({ copyId: "c-cancelled", status: "cancelled", at: 9 }),
    ],
    given: [{ copyId: "g-1", name: "deploy", requesterName: "Chi", at: 1 }],
  });

  it("holds the choices under Needs action and everything else under All", () => {
    expect(inboxMessages("action", full).map((entry) => entry.kind)).toEqual(["choice"]);
    expect(inboxMessages("all", full).map((entry) => entry.kind)).toEqual(["choice", "arrived", "waiting", "failed", "given"]);
    expect(startingInboxFilter(full)).toBe("action");
    expect(startingInboxFilter(state({ copies: [copy({ status: "installed" })] }))).toBe("all");
    expect(startingInboxFilter(state())).toBe("action");
    // An unseen arrival next to a choice: opening marks it seen, so it must be shown.
    const both = [copy({ status: "ready", needsChoice: true }), copy({ copyId: "c-2", status: "installed", unseen: true })];
    expect(startingInboxFilter(state({ copies: both }))).toBe("all");
  });

  it("words each notice and offers only the actions it has", async () => {
    const chosen: string[] = [];
    const surface = renderSurface(
      createElement(SkillInbox, {
        entries: inboxMessages("all", full),
        styles,
        onChoose: async (copyId, choice) => {
          chosen.push(`${copyId} ${choice}`);
          return false;
        },
      }),
    );
    for (const key of ["copies.conflictTitle", "copies.arrivedNote", "copies.waitingNote", "copies.reason.secret_found", "copies.given "]) {
      expect(text(surface)).toContain(key);
    }
    expect(surface.press.map((hit) => hit.testID)).toEqual(["inbox-replace:c-choice", "inbox-keep:c-choice", "inbox-cancel:c-waiting"]);

    press(surface, "inbox-replace:c-choice")!.onPress!();
    await tick();
    surface.rerender();
    expect(chosen).toEqual(["c-choice replace"]);
    expect(text(surface)).toContain("copies.actionFailed");
  });
});

describe("a skill the owner changed after the choice", () => {
  const inbox = (changed: boolean) =>
    renderSurface(
      createElement(SkillInbox, {
        entries: inboxMessages("all", state({ copies: [copy({ status: "installed", changed })] })),
        styles,
        onChoose: async () => true,
      }),
    );

  it.each([true, false])("says so on the arrival notice only when it was edited: %s", (changed) => {
    const shown = expect(text(inbox(changed)));
    (changed ? shown : shown.not).toContain('copies.changed {"name":"An"}');
  });

  it.each([true, false])("says so in the dialog that asked for it only when it was edited: %s", async (changed) => {
    const row = teamSkillRows([skill()], "")[0]!;
    const props = {
      skill: row,
      styles,
      onCopy: async () => state({ copies: [copy()] }),
      onCancel: async () => true,
      onClose: () => {},
    };
    const surface = renderSurface(createElement(CopySkillDialog, { ...props, copies: [] }));
    press(surface, "copy-confirm")!.onPress!();
    await tick();
    surface.rerender(createElement(CopySkillDialog, { ...props, copies: [copy({ status: "installed", changed })] }));

    const shown = expect(text(surface));
    expect(text(surface)).toContain("copies.arrivedTitle");
    (changed ? shown : shown.not).toContain('copies.changed {"name":"An"}');
  });
});

const screenProps = (params: Record<string, string>) =>
  ({
    theme,
    host: { id: "host", label: "Host" },
    layout: { compact: false, platform: "web" },
    params,
    openScreen: vi.fn(),
    openSettings: vi.fn(),
  }) as unknown as PluginScreenProps;

describe("skill hub with copies", () => {
  it("shows teammates' skills on the Team tab", () => {
    teamData = { supported: true, ok: true, skills: [skill()] };
    const surface = renderSurface(createElement(SkillHubScreen, screenProps({ tab: "team" })));
    expect(text(surface)).toContain("copies.teamSkills");
    expect(press(surface, "team-skill:notes")).toBeDefined();
  });

  it("hides the feature on a server without skill copy", () => {
    teamData = { supported: false, ok: false, skills: [] };
    copiesData = state({ supported: false });
    const surface = renderSurface(createElement(SkillHubScreen, screenProps({ tab: "team", inbox: "1" })));
    surface.rerender();
    expect(text(surface)).not.toContain("copies.");
    expect(text(surface)).toContain("hub.inboxEmpty");
    expect(rpcCalls.filter((call) => call.name.startsWith("skills."))).toEqual([]);
  });

  it("opens the Inbox from the pill's location and marks the notices seen", async () => {
    copiesData = state({ copies: [copy({ status: "installed", unseen: true })], count: 1, fresh: true });
    const seen = state({ copies: [copy({ status: "installed" })] });
    rpcReply = () => seen;
    const surface = renderSurface(createElement(SkillHubScreen, screenProps(skillInboxLocation(5).params as Record<string, string>)));
    surface.rerender();
    await tick();

    expect(text(surface)).toContain("copies.arrivedTitle");
    expect(rpcCalls.map((call) => call.name)).toContain("skills.copies.seen");
    expect(cacheWrites).toContainEqual({ key: ["skill-copies"], value: seen });
  });

  it("keeps the list it opened on after the arrivals are marked seen", async () => {
    const choice = copy({ status: "ready", needsChoice: true });
    copiesData = state({ copies: [choice, copy({ copyId: "c-2", status: "installed", unseen: true })], count: 2, fresh: true });
    rpcReply = () => undefined;
    const surface = renderSurface(createElement(SkillHubScreen, screenProps({ tab: "home", inbox: "1" })));
    surface.rerender();
    copiesData = state({ copies: [choice, copy({ copyId: "c-2", status: "installed" })], count: 1 });
    surface.rerender();
    expect(text(surface)).toContain("copies.arrivedTitle");
  });

  it("marks which list of the Inbox is on", () => {
    copiesData = state({ copies: [copy({ status: "ready", needsChoice: true })], count: 1 });
    const surface = renderSurface(createElement(SkillHubScreen, screenProps({ tab: "home", inbox: "1" })));
    surface.rerender();
    const colorOf = () =>
      ["action", "all"].map((filter) => press(surface, `inbox-filter-${filter}`)!.selected);
    expect(colorOf()).toEqual([true, false]);
    press(surface, "inbox-filter-all")!.onPress!();
    surface.rerender();
    expect(colorOf()).toEqual([false, true]);
  });

  it("does not mark anything while the Inbox is closed", () => {
    copiesData = state({ copies: [copy({ status: "installed", unseen: true })], count: 1, fresh: true });
    renderSurface(createElement(SkillHubScreen, screenProps({ tab: "home" }))).rerender();
    expect(rpcCalls.map((call) => call.name)).not.toContain("skills.copies.seen");
  });

  it("asks the server every few seconds only while a copy is open", async () => {
    vi.useFakeTimers();
    try {
      rpcReply = () => state();
      copiesData = state({ copies: [copy({ status: "installed" })] });
      const idle = renderSurface(createElement(SkillHubScreen, screenProps({ tab: "home" })));
      await vi.advanceTimersByTimeAsync(12_000);
      expect(rpcCalls.filter((call) => call.name === "skills.copies")).toEqual([]);
      idle.unmount();

      copiesData = state({ copies: [copy()] });
      const open = renderSurface(createElement(SkillHubScreen, screenProps({ tab: "home" })));
      await vi.advanceTimersByTimeAsync(10_500);
      expect(rpcCalls.filter((call) => call.name === "skills.copies").map((call) => call.input)).toEqual([
        { refresh: true },
        { refresh: true },
      ]);
      open.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("sidebar count and composer pill", () => {
  const Pill = skillNoticePill("ComposerPill" as never) as ComponentType<{ openScreen: (input: unknown) => void; theme: unknown }>;

  it("shows the count in the sidebar, and nothing at zero", () => {
    copiesData = state({ count: 2 });
    expect(renderSurface(createElement(NoticeCount, { theme: theme as never })).texts).toEqual(["2"]);
    copiesData = state();
    expect(renderSurface(createElement(NoticeCount, { theme: theme as never })).texts).toEqual([]);
  });

  it("shows the pill while a notice is new, opens the Inbox, and comes back on a new state", () => {
    copiesData = state({ count: 2, fresh: true });
    const openScreen = vi.fn();
    const surface = renderSurface(createElement(Pill, { openScreen, theme }));
    expect(text(surface)).toContain('copies.pill {"count":2}');
    // The host cuts a long label: the pill holds the short form, the tooltip and accessible label the sentence.
    expect(surface.texts).toEqual(['copies.pill {"count":2}', 'copies.pillFull {"count":2}']);
    surface.press[0]!.onPress!();
    expect(openScreen).toHaveBeenCalledWith({ screenId: "skill-hub", params: { tab: "home", inbox: expect.any(String) } });

    // Seen: the choice still counts, and the pill is gone.
    copiesData = state({ count: 1, fresh: false });
    surface.rerender();
    expect(text(surface)).toBe("");

    copiesData = state({ count: 1, fresh: true });
    surface.rerender();
    expect(surface.texts).toEqual(["copies.pillOne", "copies.pillFullOne"]);
  });

  function host(extra: Record<string, unknown>) {
    const remove = () => () => {};
    return { addSettingsScreen: remove, addScreen: remove, addSidebarHeaderItem: remove, ...extra } as unknown as PluginClientContext;
  }

  it("registers the pill where the host has composer pill items, and removes it on cleanup", () => {
    const removed = vi.fn();
    const addComposerPillItem = vi.fn(() => removed);
    const cleanup = contribute(host({ addComposerPillItem }));
    expect(addComposerPillItem).toHaveBeenCalledWith(expect.objectContaining({ id: "skill-notices" }));
    cleanup();
    expect(removed).toHaveBeenCalled();
  });

  it("registers everything else on an older Paseo, or one that refuses the pill", () => {
    expect(() => contribute(host({}))()).not.toThrow();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const refusing = host({
      addComposerPillItem: () => {
        throw new Error("unknown");
      },
    });
    expect(() => contribute(refusing)()).not.toThrow();
  });
});
