import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ManagedReport } from "../server/managed-home";
import { createPluginChange, judgeChange } from "../server/plugin-change";
import type { ManagedFile } from "../server/store";
import { createWorkQueue } from "../server/work-queue";

const HASH = "a".repeat(64);
const item = { teamId: "team-a", name: "pengi" };
const base: ManagedFile = { version: 1, symlinks: [], agyPlugins: [], cursorPlugins: [], claudePlugins: [], codexPlugins: [], catalogItems: [] };
const row = (extra: Record<string, unknown> = {}) => ({ kind: "plugin" as const, name: "pengi", teamId: "team-a", itemId: "i", version: 1, contentHash: HASH, ...extra });
const tool = { pluginName: "pengi", contentHash: HASH };
const report = (extra: Partial<ManagedReport> = {}): ManagedReport => ({
  targets: ["claude", "codex", "agy", "cursor"],
  tools: [],
  conflicts: [],
  limitations: [],
  delivered: [],
  replaced: [],
  ...extra,
});
const installed = { ...base, catalogItems: [row()] };

describe("whether Install and Uninstall reached the asked state", () => {
  it("counts an Install as done only when the folder is there and every tool that can take the plugin has it on", () => {
    const done = report({ tools: [{ targetId: "claude", name: "pengi", state: "done" }, { targetId: "cursor", name: "pengi", state: "unsupported" }] });
    expect(judgeChange({ file: installed, report: done, item, installed: true })).toEqual([]);
    // The catalog download worked but Claude Code rejected the install.
    const rejected = report({ tools: [{ targetId: "claude", name: "pengi", state: "problem" }, { targetId: "codex", name: "pengi", state: "done" }] });
    expect(judgeChange({ file: installed, report: rejected, item, installed: true })).toEqual([{ code: "tool_not_done", targetId: "claude" }]);
    expect(judgeChange({ file: base, report: done, item, installed: true })).toEqual([{ code: "not_in_catalog" }]);
    expect(judgeChange({ file: installed, report: null, item, installed: true })).toEqual([{ code: "failed" }]);
    // Another plugin of the same sync does not count.
    expect(judgeChange({ file: installed, report: report({ tools: [{ targetId: "claude", name: "other", state: "problem" }] }), item, installed: true })).toEqual([]);
  });

  it("counts an Uninstall as done only when the folder, every tool copy and every skill link of the plugin are gone", () => {
    expect(judgeChange({ file: base, report: report(), item, installed: false })).toEqual([]);
    expect(judgeChange({ file: installed, report: report(), item, installed: false })).toEqual([{ code: "still_in_catalog" }]);
    for (const [key, targetId] of [["claudePlugins", "claude"], ["codexPlugins", "codex"], ["agyPlugins", "agy"], ["cursorPlugins", "cursor"]] as const) {
      expect(judgeChange({ file: { ...base, [key]: [tool] }, report: report(), item, installed: false })).toEqual([{ code: "tool_not_done", targetId }]);
    }
    // A tool that is not on this machine keeps its record, and does not hold the Uninstall back.
    expect(judgeChange({ file: { ...base, cursorPlugins: [tool] }, report: report({ targets: ["claude"] }), item, installed: false })).toEqual([]);
    // The skills directory of the tool was moved behind a link, so the cleanup kept the skill link of the plugin.
    const link = { target: "/home/u/.claude/skills/child", source: join("/home/u/.agent-memory/plugins/pengi/skills/child") };
    expect(judgeChange({ file: { ...base, symlinks: [link] }, report: report(), item, installed: false })).toEqual([{ code: "link_retained" }]);
    expect(judgeChange({ file: { ...base, symlinks: [{ ...link, source: "/home/u/.agent-memory/plugins/pengi-two/skills/child" }] }, report: report(), item, installed: false })).toEqual([]);
    // The tool copies of this name belong to another team's plugin that is still installed.
    expect(judgeChange({ file: { ...base, claudePlugins: [tool], catalogItems: [row({ teamId: "team-b" })] }, report: report(), item, installed: false })).toEqual([]);
  });

  it("refuses a name that another team holds and a signed-out machine, and syncs nothing", async () => {
    let synced = 0;
    const store = { readManaged: async () => installed };
    const make = (change: Awaited<ReturnType<Parameters<typeof createPluginChange>[0]["teamCatalog"]["changeOptIn"]>>) =>
      createPluginChange({
        enqueue: createWorkQueue(),
        teamCatalog: { changeOptIn: async () => change },
        sync: async () => {
          synced++;
          return report({ tools: [{ targetId: "claude", name: "pengi", state: "done" }] });
        },
        store,
      });
    expect(await make({ ok: false, reason: "name_taken", teamId: "team-b" })(item, true)).toEqual({ ok: false, problems: [{ code: "name_taken", teamId: "team-b" }] });
    expect(await make({ ok: false, reason: "signed_out" })(item, true)).toEqual({ ok: false, problems: [{ code: "not_signed_in" }] });
    expect(await make({ ok: false, reason: "not_in_catalog" })(item, true)).toEqual({ ok: false, problems: [{ code: "not_in_catalog" }] });
    expect(await make({ ok: false, reason: "catalog_unavailable" })(item, true)).toEqual({ ok: false, problems: [{ code: "failed" }] });
    expect(synced).toBe(0);
    expect(await make({ ok: true })(item, true)).toEqual({ ok: true, problems: [] });
    expect(synced).toBe(1);
  });
});
