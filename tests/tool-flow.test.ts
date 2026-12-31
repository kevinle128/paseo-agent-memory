import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { copyDifference, hashTree } from "../server/local-tree";
import type { ManagedToolPlugin } from "../server/store";
import { syncTool, type HooksOffReason, type ToolAdapter, type ToolCopy, type ToolPassInput, type ToolPlugin } from "../server/tool-flow";

const HASH = (letter: string) => letter.repeat(64);

function plugin(name: string, extra: Partial<ToolPlugin> = {}): ToolPlugin {
  return {
    name,
    real: `/catalog/${name}`,
    contentHash: HASH("a"),
    modeHash: HASH("b"),
    installedName: name,
    hasClaudeManifest: true,
    codexOnly: false,
    skills: [],
    hasCodexManifest: true,
    hasCodexParts: false,
    team: true,
    ...extra,
  };
}

const record = (name: string, extra: Partial<ManagedToolPlugin> = {}): ManagedToolPlugin => ({
  pluginName: name,
  installedName: name,
  contentHash: HASH("a"),
  treeHash: HASH("b"),
  ...extra,
});

/** A tool kept in memory: what it holds, what was asked of it, and what it can be made to refuse. */
function fakeTool(held: ToolCopy[] = []) {
  const copies = new Map(held.map((copy) => [copy.slot, copy]));
  const calls: string[] = [];
  const refuse = { open: "" as "" | "cli_missing" | "throws", install: new Set<string>(), remove: new Set<string>(), enable: new Set<string>(), guard: new Set<string>(), unexpected: false };
  const adapter: ToolAdapter = {
    id: "cursor",
    supports: () => true,
    open: async () => {
      calls.push("open");
      if (refuse.open === "cli_missing") return "cli_missing";
      if (refuse.open === "throws") throw new Error("open failed");
      return "ready";
    },
    list: async () => {
      if (refuse.unexpected) throw new TypeError("not what the tool printed");
      return [...copies.values()];
    },
    slot: (p) => p.installedName,
    sameSlot: async (left, right) => left.toLowerCase() === right.toLowerCase(),
    guard: async (slot) => !refuse.guard.has(slot),
    install: async (p, existing) => {
      calls.push(`install ${p.name} ${existing ? "update" : "new"}`);
      if (refuse.install.has(p.name)) throw new Error("install failed");
      copies.set(p.installedName, { slot: p.installedName, name: p.name });
    },
    enable: async (copy) => {
      calls.push(`enable ${copy.slot}`);
      if (refuse.enable.has(copy.slot)) throw new Error("enable failed");
      copies.set(copy.slot, { slot: copy.slot, name: copy.name });
    },
    remove: async (copy) => {
      calls.push(`remove ${copy.slot}`);
      if (refuse.remove.has(copy.slot)) throw new Error("remove failed");
      copies.delete(copy.slot);
    },
    where: (slot) => `/tool/${slot}`,
  };
  return { adapter, copies, calls, refuse };
}

function pass(tool: ReturnType<typeof fakeTool>, input: Partial<Omit<ToolPassInput, "adapter">> = {}) {
  return syncTool({
    adapter: tool.adapter,
    active: true,
    plugins: [],
    records: [],
    unreadable: new Set(),
    force: false,
    ...input,
  });
}

describe("the one flow every tool goes through", () => {
  it("installs a plugin that is absent, records it, and reports it as installed", async () => {
    const tool = fakeTool();
    const result = await pass(tool, { plugins: [plugin("pack")] });
    expect(tool.calls).toEqual(["open", "install pack new"]);
    expect(result.records).toEqual([record("pack")]);
    expect([...result.installed]).toEqual(["pack"]);
    expect(result.failed.size).toBe(0);
    expect(result.replaced.size).toBe(0);
  });

  it("changes nothing for a plugin that is installed and unchanged, and updates one whose content changed", async () => {
    const tool = fakeTool([{ slot: "pack", name: "pack" }]);
    const same = await pass(tool, { plugins: [plugin("pack")], records: [record("pack")] });
    expect(tool.calls).toEqual(["open"]);
    expect(same.records).toEqual([record("pack")]);

    const changed = await pass(tool, { plugins: [plugin("pack", { contentHash: HASH("c") })], records: [record("pack")] });
    expect(tool.calls).toEqual(["open", "open", "install pack update"]);
    expect(changed.records).toEqual([record("pack", { contentHash: HASH("c") })]);
  });

  it("installs again a plugin whose copy the user removed by hand", async () => {
    const tool = fakeTool();
    const result = await pass(tool, { plugins: [plugin("pack")], records: [record("pack")] });
    expect(tool.calls).toEqual(["open", "install pack new"]);
    expect([...result.installed]).toEqual(["pack"]);
  });

  it("removes a same-name copy that Agent-Memory did not install, then installs the team copy", async () => {
    const tool = fakeTool([{ slot: "pack", name: "pack" }]);
    const result = await pass(tool, { plugins: [plugin("pack")] });
    expect(tool.calls).toEqual(["open", "remove pack", "install pack new"]);
    expect([...result.replaced]).toEqual(["pack"]);
    expect(result.records).toEqual([record("pack")]);
  });

  it("removes the same plugin from another source, but not a copy of another name", async () => {
    const tool = fakeTool([
      { slot: "pack@other", name: "pack", foreign: true },
      { slot: "keep@other", name: "keep", foreign: true },
    ]);
    const result = await pass(tool, { plugins: [plugin("pack")] });
    expect(tool.calls).toEqual(["open", "remove pack@other", "install pack new"]);
    expect([...tool.copies.keys()].sort()).toEqual(["keep@other", "pack"]);
    expect([...result.replaced]).toEqual(["pack"]);
  });

  it("does not let a plugin the user wrote by hand replace anything", async () => {
    const tool = fakeTool([{ slot: "pack", name: "pack" }]);
    const result = await pass(tool, { plugins: [plugin("pack", { team: false })] });
    expect(tool.calls).toEqual(["open"]);
    expect([...result.conflicts]).toEqual([["pack", "pack"]]);
    expect(result.replaced.size).toBe(0);
    expect(tool.copies.has("pack")).toBe(true);
  });

  it("takes a copy of its own that the tool lists as ours without removing it", async () => {
    const tool = fakeTool([{ slot: "pack", name: "pack", ours: true }]);
    await pass(tool, { plugins: [plugin("pack")] });
    expect(tool.calls).toEqual(["open", "install pack update"]);
  });

  it("does not install on top of a copy it could not remove, reports the plugin, and keeps going with the others", async () => {
    const tool = fakeTool([
      { slot: "pack", name: "pack" },
      { slot: "ready", name: "ready" },
    ]);
    tool.refuse.remove.add("pack");
    const result = await pass(tool, { plugins: [plugin("pack"), plugin("ready")] });
    expect(tool.calls).toEqual(["open", "remove pack", "remove ready", "install ready new"]);
    expect(result.failed.get("pack")).toBe("command_failed");
    expect(result.failed.has("ready")).toBe(false);
    expect(result.records.map((row) => row.pluginName)).toEqual(["ready"]);
    expect(result.replaced.has("pack")).toBe(false);
  });

  it("updates the copy when the version the tool runs differs from the team plugin, although the record matches", async () => {
    const tool = fakeTool([{ slot: "pack", name: "pack", ours: true, version: "1.0.0" }]);
    tool.adapter.expectedVersion = () => "2.0.0";
    const result = await pass(tool, { plugins: [plugin("pack")], records: [record("pack")] });
    expect(tool.calls).toEqual(["open", "install pack update"]);
    expect(result.records).toEqual([record("pack")]);
    expect([...result.installed]).toEqual(["pack"]);
  });

  it("leaves a copy alone when its version matches, or when the tool or the plugin names no version", async () => {
    const same = fakeTool([{ slot: "pack", name: "pack", ours: true, version: "2.0.0" }]);
    same.adapter.expectedVersion = () => "2.0.0";
    await pass(same, { plugins: [plugin("pack")], records: [record("pack")] });
    expect(same.calls).toEqual(["open"]);

    const unreported = fakeTool([{ slot: "pack", name: "pack", ours: true }]);
    unreported.adapter.expectedVersion = () => "2.0.0";
    await pass(unreported, { plugins: [plugin("pack")], records: [record("pack")] });
    expect(unreported.calls).toEqual(["open"]);

    const undeclared = fakeTool([{ slot: "pack", name: "pack", ours: true, version: "1.0.0" }]);
    undeclared.adapter.expectedVersion = () => undefined;
    await pass(undeclared, { plugins: [plugin("pack")], records: [record("pack")] });
    expect(undeclared.calls).toEqual(["open"]);
  });

  it("still updates its own copy when a same-name copy of another source cannot be removed, and reports the plugin", async () => {
    const tool = fakeTool([
      { slot: "pack@team", name: "pack", ours: true, version: "1.0.0" },
      { slot: "pack@other", name: "pack", foreign: true },
    ]);
    tool.adapter.slot = () => "pack@team";
    tool.refuse.remove.add("pack@other");
    const result = await pass(tool, { plugins: [plugin("pack", { contentHash: HASH("c") })], records: [record("pack", { installedName: "pack@team" })] });
    expect(tool.calls).toEqual(["open", "remove pack@other", "install pack update"]);
    expect(result.failed.get("pack")).toBe("command_failed");
    expect(result.records).toEqual([record("pack", { installedName: "pack@team", contentHash: HASH("c") })]);
    expect(result.replaced.has("pack")).toBe(false);
    // A pass with a failure leaves no fingerprint, so the next sync runs its commands again.
    expect(result.fingerprint).toBeUndefined();
  });

  it("keeps the old install and its record when an update fails, and drops the record when a fresh install fails", async () => {
    const tool = fakeTool([{ slot: "old", name: "old" }]);
    tool.refuse.install.add("old");
    tool.refuse.install.add("fresh");
    const result = await pass(tool, {
      plugins: [plugin("old", { contentHash: HASH("c") }), plugin("fresh")],
      records: [record("old")],
    });
    expect(result.failed.get("old")).toBe("command_failed");
    expect(result.failed.get("fresh")).toBe("command_failed");
    expect(result.records).toEqual([record("old")]);
    expect([...result.installed]).toEqual(["old"]);
  });

  it("removes the copy of a plugin that left the catalog or was uninstalled, restores nothing, and drops the record", async () => {
    const tool = fakeTool([{ slot: "gone", name: "gone" }, { slot: "mine", name: "mine" }]);
    const result = await pass(tool, { plugins: [], records: [record("gone")] });
    expect(tool.calls).toEqual(["open", "remove gone"]);
    expect([...tool.copies.keys()]).toEqual(["mine"]);
    expect(result.records).toEqual([]);
    expect(result.installed.size).toBe(0);
  });

  it("keeps the record and reports the plugin when the copy of a removed plugin cannot be removed", async () => {
    const tool = fakeTool([{ slot: "gone", name: "gone" }]);
    tool.refuse.remove.add("gone");
    const result = await pass(tool, { plugins: [], records: [record("gone")] });
    expect(result.records).toEqual([record("gone")]);
    expect(result.failed.get("gone")).toBe("command_failed");
  });

  it("drops the record of a removed plugin whose copy is already gone", async () => {
    const tool = fakeTool();
    const result = await pass(tool, { plugins: [], records: [record("gone")] });
    expect(tool.calls).toEqual(["open"]);
    expect(result.records).toEqual([]);
    expect(result.failed.size).toBe(0);
  });

  it("never removes the copy of a plugin whose folder is unreadable right now", async () => {
    const tool = fakeTool([{ slot: "blur", name: "blur" }]);
    const result = await pass(tool, { plugins: [], records: [record("blur")], unreadable: new Set(["blur"]) });
    expect(tool.calls).toEqual(["open"]);
    expect(result.records).toEqual([record("blur")]);
    expect([...result.installed]).toEqual(["blur"]);
  });

  it("leaves a plugin the tool cannot take in full any more where it is, and says why when it can", async () => {
    const tool = fakeTool([{ slot: "pack", name: "pack" }]);
    tool.adapter.supports = (p) => p.hasCodexManifest;
    tool.adapter.unsupportedCode = (p) => (p.hasCodexParts ? "codex_manifest_missing" : null);
    const result = await pass(tool, {
      plugins: [plugin("pack", { hasCodexManifest: false, hasCodexParts: true }), plugin("plain", { hasCodexManifest: false })],
      records: [record("pack")],
    });
    expect(tool.calls).toEqual(["open"]);
    expect(result.records).toEqual([record("pack")]);
    expect(result.unsupported.get("pack")).toBe("codex_manifest_missing");
    expect(result.unsupported.get("plain")).toBeNull();
    expect([...result.installed]).toEqual(["pack"]);
  });

  it("gives a slot to the first plugin that wants it, and reports the next as a conflict", async () => {
    const tool = fakeTool();
    const result = await pass(tool, { plugins: [plugin("alpha", { installedName: "shared" }), plugin("beta", { installedName: "shared" })] });
    expect(tool.calls).toEqual(["open", "install alpha new"]);
    expect([...result.conflicts]).toEqual([["beta", "shared"]]);
  });

  it("treats two spellings of a name as one slot", async () => {
    const tool = fakeTool([{ slot: "Pack", name: "Pack", ours: true }]);
    const result = await pass(tool, { plugins: [plugin("pack")], records: [record("Pack")] });
    // The record under the old spelling is renewed by an install, and is not removed afterwards.
    expect(tool.calls).toEqual(["open", "install pack update"]);
    expect(result.records.map((row) => row.pluginName)).toEqual(["pack"]);
  });

  it("removes the old copy of a plugin that got another name in the tool", async () => {
    const tool = fakeTool([{ slot: "old-name", name: "old-name" }]);
    const result = await pass(tool, { plugins: [plugin("pack", { installedName: "new-name" })], records: [record("pack", { installedName: "old-name" })] });
    expect(tool.calls).toEqual(["open", "install pack new", "remove old-name"]);
    expect(result.records).toEqual([record("pack", { installedName: "new-name" })]);
  });

  it("does not touch a slot that is reached through a link, and keeps the old install", async () => {
    const tool = fakeTool([{ slot: "pack", name: "pack" }]);
    tool.refuse.guard.add("pack");
    const result = await pass(tool, { plugins: [plugin("pack", { contentHash: HASH("c") })], records: [record("pack")] });
    expect(tool.calls).toEqual(["open"]);
    expect([...result.conflicts]).toEqual([["pack", "pack"]]);
    expect(result.records).toEqual([record("pack")]);

    // The same for a plugin that left the catalog.
    const removal = await pass(tool, { plugins: [], records: [record("pack")] });
    expect(tool.calls).toEqual(["open", "open"]);
    expect(removal.records).toEqual([record("pack")]);
    expect([...removal.conflicts]).toEqual([["pack", "pack"]]);
  });

  describe("a tool that cannot be used", () => {
    it("reports the missing command for every plugin and keeps what was installed", async () => {
      const tool = fakeTool();
      tool.refuse.open = "cli_missing";
      const result = await pass(tool, { plugins: [plugin("pack"), plugin("fresh")], records: [record("pack")] });
      expect(tool.calls).toEqual(["open"]);
      expect([...result.failed]).toEqual([["pack", "cli_missing"], ["fresh", "cli_missing"]]);
      expect(result.records).toEqual([record("pack")]);
      expect([...result.installed]).toEqual(["pack"]);
    });

    it("reports a failed command as a failure of that tool only", async () => {
      const tool = fakeTool();
      tool.refuse.open = "throws";
      const result = await pass(tool, { plugins: [plugin("pack")] });
      expect(result.failed.get("pack")).toBe("command_failed");
      expect(result.records).toEqual([]);
    });

    it("turns a step nobody expected into a failure of that tool instead of throwing", async () => {
      const tool = fakeTool();
      tool.refuse.unexpected = true;
      const result = await pass(tool, { plugins: [plugin("pack")], records: [record("pack")] });
      expect(result.failed.get("pack")).toBe("command_failed");
      expect(result.records).toEqual([record("pack")]);
    });

    it("treats a command that was stopped like any failed command, and keeps the old install", async () => {
      const tool = fakeTool([{ slot: "pack", name: "pack" }]);
      tool.adapter.install = async () => {
        throw new Error("aborted");
      };
      const result = await pass(tool, { plugins: [plugin("pack", { contentHash: HASH("c") })], records: [record("pack")] });
      expect(result.failed.get("pack")).toBe("command_failed");
      expect(result.records).toEqual([record("pack")]);
    });

    it("runs nothing and keeps the records when the tool is not on this machine", async () => {
      const tool = fakeTool();
      const result = await pass(tool, { active: false, plugins: [plugin("pack")], records: [record("old")] });
      expect(tool.calls).toEqual([]);
      expect(result.records).toEqual([record("old")]);
      expect(result.installed.size).toBe(0);
    });
  });

  describe("a copy that is swapped in whole", () => {
    it("is not removed first, so a failed write loses nothing, and is reported as replaced once it is in place", async () => {
      const tool = fakeTool([{ slot: "pack", name: "pack" }]);
      tool.adapter.replacesInPlace = true;
      tool.refuse.install.add("pack");
      const failed = await pass(tool, { plugins: [plugin("pack")] });
      expect(tool.calls).toEqual(["open", "install pack update"]);
      expect(tool.copies.has("pack")).toBe(true);
      expect(failed.replaced.size).toBe(0);
      expect(failed.failed.get("pack")).toBe("command_failed");

      tool.refuse.install.clear();
      const done = await pass(tool, { plugins: [plugin("pack")] });
      expect([...done.replaced]).toEqual(["pack"]);
      expect(tool.calls.filter((call) => call.startsWith("remove"))).toEqual([]);
    });
  });

  describe("an unchanged pass", () => {
    it("skips the tool's commands while its own state is as the last pass left it, and runs them when forced or changed", async () => {
      const tool = fakeTool([{ slot: "pack", name: "pack" }]);
      let state = "one";
      tool.adapter.stamp = async () => state;
      const first = await pass(tool, { plugins: [plugin("pack")], records: [record("pack")] });
      expect(first.fingerprint).toBeTruthy();
      expect(tool.calls).toEqual(["open"]);

      const quiet = await pass(tool, { plugins: [plugin("pack")], records: [record("pack")], fingerprint: first.fingerprint });
      expect(tool.calls).toEqual(["open"]);
      expect([...quiet.installed]).toEqual(["pack"]);
      expect(quiet.fingerprint).toBe(first.fingerprint);

      await pass(tool, { plugins: [plugin("pack")], records: [record("pack")], fingerprint: first.fingerprint, force: true });
      expect(tool.calls).toEqual(["open", "open"]);
      state = "two";
      await pass(tool, { plugins: [plugin("pack")], records: [record("pack")], fingerprint: first.fingerprint });
      expect(tool.calls).toEqual(["open", "open", "open"]);
      // A new version is never skipped.
      await pass(tool, { plugins: [plugin("pack", { contentHash: HASH("c") })], records: [record("pack")], fingerprint: first.fingerprint });
      expect(tool.calls.at(-1)).toBe("install pack update");
    });

    it("leaves no fingerprint after a failed pass, so the next pass retries", async () => {
      const tool = fakeTool();
      tool.adapter.stamp = async () => "state";
      tool.refuse.install.add("pack");
      const result = await pass(tool, { plugins: [plugin("pack")] });
      expect(result.fingerprint).toBeUndefined();
    });
  });

  it("never removes or replaces the copy that another catalog item holds, even when both give the tool one name", async () => {
    const tool = fakeTool([{ slot: "shared", name: "shared" }]);
    const result = await pass(tool, {
      plugins: [plugin("a-pack", { installedName: "shared" }), plugin("z-pack", { installedName: "shared" })],
      records: [record("z-pack", { installedName: "shared" })],
    });
    expect(tool.calls).toEqual(["open"]);
    expect([...result.conflicts]).toEqual([["a-pack", "shared"]]);
    expect(result.records).toEqual([record("z-pack", { installedName: "shared" })]);
    expect([...result.installed]).toEqual(["z-pack"]);
    expect(tool.copies.has("shared")).toBe(true);
  });

  it("turns on a copy the tool holds but does not load, and reports the plugin when that fails", async () => {
    const tool = fakeTool([{ slot: "pack", name: "pack", ours: true, disabled: true }]);
    const turnedOn = await pass(tool, { plugins: [plugin("pack")], records: [record("pack")] });
    expect(tool.calls).toEqual(["open", "enable pack"]);
    expect(turnedOn.failed.size).toBe(0);

    const stuck = fakeTool([{ slot: "pack", name: "pack", ours: true, disabled: true }]);
    stuck.refuse.enable.add("pack");
    const failed = await pass(stuck, { plugins: [plugin("pack", { contentHash: HASH("c") })], records: [record("pack")] });
    expect(stuck.calls).toEqual(["open", "install pack update", "enable pack"]);
    expect(failed.failed.get("pack")).toBe("command_failed");
    // The copy is on disk but off: its record stays for a later Uninstall, and the tool is not counted as delivered.
    expect(failed.records.map((row) => row.pluginName)).toEqual(["pack"]);
    expect(failed.installed.has("pack")).toBe(false);
  });

  it("does not count an unchanged copy as installed when turning it on fails", async () => {
    const stuck = fakeTool([{ slot: "pack", name: "pack", ours: true, disabled: true }]);
    stuck.refuse.enable.add("pack");
    const result = await pass(stuck, { plugins: [plugin("pack")], records: [record("pack")] });
    expect(stuck.calls).toEqual(["open", "enable pack"]);
    expect(result.failed.get("pack")).toBe("command_failed");
    expect(result.records.map((row) => row.pluginName)).toEqual(["pack"]);
    expect(result.installed.has("pack")).toBe(false);
  });

  describe("the hooks of installed team plugins", () => {
    afterEach(() => vi.restoreAllMocks());

    /** Gives the tool the hook step. `answers` holds what each call returns, the last one for every call after it. */
    function withHooks(tool: ReturnType<typeof fakeTool>, ...answers: [string, HooksOffReason][][]) {
      tool.adapter.turnOnHooks = async (plugins) => {
        tool.calls.push(`hooks ${plugins.map((p) => p.name).join(",")}`);
        return new Map(answers.length > 1 ? answers.shift() : answers[0]);
      };
      return tool;
    }
    const installed = () => fakeTool([{ slot: "pack", name: "pack", ours: true }]);
    const current = { plugins: [plugin("pack")], records: [record("pack")] };

    it("gives an installed plugin with a current record to the hook step, with no new install", async () => {
      const tool = withHooks(installed(), []);
      const result = await pass(tool, current);
      expect(tool.calls).toEqual(["open", "hooks pack"]);
      expect(result.hooksOff.size).toBe(0);
    });

    it("does not give the hook step a plugin that is not from the team", async () => {
      const tool = withHooks(fakeTool(), []);
      await pass(tool, { plugins: [plugin("pack", { team: false })] });
      expect(tool.calls).toEqual(["open", "install pack new"]);
    });

    it("does not give the hook step a plugin whose update failed, whose old copy stays", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const tool = withHooks(installed(), []);
      tool.refuse.install.add("pack");
      const result = await pass(tool, { plugins: [plugin("pack", { contentHash: HASH("c") })], records: [record("pack")] });
      expect([...result.installed]).toEqual(["pack"]);
      expect(tool.calls).toEqual(["open", "install pack update"]);
    });

    it("does not give the hook step a plugin with a conflict", async () => {
      const tool = withHooks(installed(), []);
      tool.refuse.guard.add("pack");
      const result = await pass(tool, current);
      expect([...result.installed]).toEqual(["pack"]);
      expect(tool.calls).toEqual(["open"]);
    });

    it("does not call the hook step when the tool cannot be opened or listed, or is not active", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const closed = withHooks(installed(), []);
      closed.refuse.open = "throws";
      await pass(closed, { ...current, force: true });
      expect(closed.calls).toEqual(["open"]);

      const unread = withHooks(installed(), []);
      unread.refuse.unexpected = true;
      await pass(unread, { ...current, force: true });
      expect(unread.calls).toEqual(["open"]);

      const away = withHooks(installed(), []);
      await pass(away, { ...current, active: false, force: true });
      expect(away.calls).toEqual([]);
    });

    it("keeps the plugin installed when the hook step throws, reports its hooks as off and stores no fingerprint", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const tool = installed();
      tool.adapter.stamp = async () => "state";
      tool.adapter.turnOnHooks = async () => {
        throw new Error("no answer");
      };
      const result = await pass(tool, { ...current, force: true });
      expect([...result.installed]).toEqual(["pack"]);
      expect([...result.hooksOff]).toEqual(["pack"]);
      expect(result.failed.size).toBe(0);
      expect(result.fingerprint).toBeUndefined();
      // A failure of the step itself is no reason to install again.
      expect(tool.calls).toEqual(["open"]);
    });

    it("stores the fingerprint when all hooks are on, and the next pass makes no call", async () => {
      const tool = withHooks(installed(), []);
      tool.adapter.stamp = async () => "state";
      const first = await pass(tool, current);
      expect(first.fingerprint).toBeTruthy();
      await pass(tool, { ...current, fingerprint: first.fingerprint });
      expect(tool.calls).toEqual(["open", "hooks pack"]);
    });

    it("runs one full pass over a fingerprint that an app without the hook step stored", async () => {
      const tool = withHooks(installed(), []);
      tool.adapter.stamp = async () => "state";
      const older = createHash("sha256")
        .update(JSON.stringify([tool.adapter.id, [["pack", HASH("a"), HASH("b")]], [record("pack")], "state"]))
        .digest("hex");
      const first = await pass(tool, { ...current, fingerprint: older });
      expect(tool.calls).toEqual(["open", "hooks pack"]);
      await pass(tool, { ...current, fingerprint: first.fingerprint });
      expect(tool.calls).toEqual(["open", "hooks pack"]);
    });

    it("installs once more in a forced pass when the copy differs, and asks once more", async () => {
      const tool = withHooks(installed(), [["pack", "copy_differs"]]);
      const result = await pass(tool, { ...current, force: true });
      expect(tool.calls).toEqual(["open", "hooks pack", "install pack update", "hooks pack"]);
      expect([...result.hooksOff]).toEqual(["pack"]);

      const repaired = withHooks(installed(), [["pack", "copy_differs"]], []);
      expect((await pass(repaired, { ...current, force: true })).hooksOff.size).toBe(0);
    });

    it("does not install again for a failed step, or for a changed copy in a pass that is not forced", async () => {
      const failed = withHooks(installed(), [["pack", "failed"]]);
      await pass(failed, { ...current, force: true });
      await pass(failed, current);
      expect(failed.calls).toEqual(["open", "hooks pack", "open", "hooks pack"]);

      const changed = withHooks(installed(), [["pack", "copy_differs"]]);
      const result = await pass(changed, current);
      expect(changed.calls).toEqual(["open", "hooks pack"]);
      expect([...result.hooksOff]).toEqual(["pack"]);
    });

    it("installs once more for machine-made files in a pass that is not forced, and tries no third time", async () => {
      const tool = withHooks(installed(), [["pack", "generated_files"]], []);
      const result = await pass(tool, current);
      expect(tool.calls).toEqual(["open", "hooks pack", "install pack update", "hooks pack"]);
      expect(result.hooksOff.size).toBe(0);

      const stuck = withHooks(installed(), [["pack", "generated_files"]]);
      stuck.adapter.stamp = async () => "state";
      for (let round = 0; round < 2; round++) {
        const again = await pass(stuck, current);
        expect([...again.hooksOff]).toEqual(["pack"]);
        expect(again.fingerprint).toBeUndefined();
      }
      const one = ["open", "hooks pack", "install pack update", "hooks pack"];
      expect(stuck.calls).toEqual([...one, ...one]);
    });

    it("reports a failed second install as a failed command, and asks no second time", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const tool = withHooks(installed(), [["pack", "generated_files"]]);
      tool.refuse.install.add("pack");
      const result = await pass(tool, current);
      expect(tool.calls).toEqual(["open", "hooks pack", "install pack update"]);
      expect(result.failed.get("pack")).toBe("command_failed");
      expect([...result.hooksOff]).toEqual(["pack"]);
    });

    describe("with a copy on disk", () => {
      const roots: string[] = [];
      afterEach(async () => {
        for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
      });

      async function write(dir: string, rel: string, text: string) {
        await mkdir(join(dir, rel, ".."), { recursive: true });
        await writeFile(join(dir, rel), text);
      }

      /** A team plugin on disk and a tool that holds a copy of it. The hooks go on only for an exact copy. */
      async function onDisk(extra: Record<string, string> = {}) {
        const root = await realpath(await mkdtemp(join(tmpdir(), "hooks-pass-")));
        roots.push(root);
        const team = join(root, "team");
        const copy = join(root, "copy");
        for (const [rel, text] of Object.entries({ "plugin.json": "{}", "hooks/start.js": "start", ...extra })) await write(team, rel, text);
        await cp(team, copy, { recursive: true });
        const hashed = await hashTree(team);
        if (!hashed.ok) throw new Error("unreadable");
        const pack = plugin("pack", { real: team, contentHash: hashed.hash, modeHash: hashed.modeHash });
        const tool = installed();
        const state = { on: false, afterInstall: async () => {} };
        tool.adapter.install = async () => {
          tool.calls.push("install");
          await rm(copy, { recursive: true, force: true });
          await cp(team, copy, { recursive: true });
          await state.afterInstall();
        };
        tool.adapter.turnOnHooks = async () => {
          tool.calls.push("hooks");
          if (state.on) return new Map();
          const reason = await copyDifference(copy, pack, process.platform);
          state.on = reason === null;
          return new Map(reason ? [["pack", reason]] : []);
        };
        const run = (input: Partial<ToolPassInput> = {}) =>
          pass(tool, { plugins: [pack], records: [record("pack", { contentHash: pack.contentHash, treeHash: pack.modeHash })], ...input });
        return { tool, state, copy, run, compiled: () => write(copy, "scripts/cached.pyc", "compiled") };
      }

      it("puts the team copy back once while the hooks are off, and not when they are on", async () => {
        const disk = await onDisk();
        disk.tool.adapter.stamp = async () => "state";
        await disk.compiled();
        const first = await disk.run();
        expect(disk.tool.calls).toEqual(["open", "hooks", "install", "hooks"]);
        expect(first.hooksOff.size).toBe(0);

        await disk.compiled();
        const second = await disk.run();
        expect(disk.tool.calls.slice(4)).toEqual(["open", "hooks"]);
        await disk.run({ fingerprint: second.fingerprint });
        expect(disk.tool.calls.slice(6)).toEqual([]);
      });

      it("installs one time per pass when the file is written again right after each install", async () => {
        const disk = await onDisk();
        disk.tool.adapter.stamp = async () => "state";
        disk.state.afterInstall = disk.compiled;
        await disk.compiled();
        for (let round = 0; round < 2; round++) {
          const result = await disk.run();
          expect([...result.hooksOff]).toEqual(["pack"]);
          expect(result.fingerprint).toBeUndefined();
        }
        const one = ["open", "hooks", "install", "hooks"];
        expect(disk.tool.calls).toEqual([...one, ...one]);
      });

      it("never turns the hooks on for a changed or added compiled file without the new install", async () => {
        for (const rel of ["cached.pyc", "lib/added.pyc"]) {
          const disk = await onDisk({ "cached.pyc": "shipped" });
          await write(disk.copy, rel, "other code");
          await disk.run();
          expect(disk.tool.calls).toEqual(["open", "hooks", "install", "hooks"]);
          expect(await readFile(join(disk.copy, "cached.pyc"), "utf8")).toBe("shipped");
        }
      });

      it("keeps a copy with a changed script, also next to a compiled file, in a pass that is not forced", async () => {
        const disk = await onDisk();
        await disk.compiled();
        await write(disk.copy, "hooks/start.js", "edited");
        const result = await disk.run();
        expect(disk.tool.calls).toEqual(["open", "hooks"]);
        expect([...result.hooksOff]).toEqual(["pack"]);
        expect(await readFile(join(disk.copy, "hooks", "start.js"), "utf8")).toBe("edited");
      });
    });
  });

  describe("the log of a failed step", () => {
    afterEach(() => vi.restoreAllMocks());

    it("names the tool, the step and the kind of failure, never the command's own message", async () => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const off = fakeTool([{ slot: "pack", name: "pack", ours: true, disabled: true }]);
      off.refuse.enable.add("pack");
      await pass(off, { plugins: [plugin("pack")], records: [record("pack")] });
      const gone = fakeTool([{ slot: "gone", name: "gone" }]);
      gone.refuse.remove.add("gone");
      await pass(gone, { plugins: [], records: [record("gone")] });
      const id = off.adapter.id;
      // Exactly these lines: the error's message ("enable failed", "remove failed") is never printed after the kind.
      expect(log.mock.calls).toEqual([[`tool pass: ${id} enable failed (Error)`], [`tool pass: ${id} remove failed (Error)`]]);
    });
  });
});

describe("the names a pass keeps", () => {
  const spelled = async (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

  it("gives the tool the kept names that have a record, and only those", async () => {
    const tool = fakeTool([{ slot: "blur", name: "blur", ours: true }]);
    const seen: (readonly string[])[] = [];
    tool.adapter.open = async (_wanted, kept) => {
      seen.push(kept);
      return "ready";
    };
    await pass(tool, { plugins: [], records: [record("blur")], unreadable: new Set(["blur", "never-installed"]) });
    expect(seen).toEqual([["blur"]]);
  });

  it("keeps a record whose plugin is the same disk entry as a kept name, and reports it as installed", async () => {
    const tool = fakeTool([{ slot: "Pack", name: "Pack", ours: true }]);
    const result = await pass(tool, { plugins: [], records: [record("Pack")], unreadable: new Set(["pack"]), sameName: spelled });
    expect(tool.calls).toEqual(["open"]);
    expect(result.records).toEqual([record("Pack")]);
    expect([...result.installed]).toEqual(["Pack"]);
  });

  it("removes the copy when the two spellings are two entries on the disk", async () => {
    const tool = fakeTool([{ slot: "Pack", name: "Pack", ours: true }]);
    const result = await pass(tool, { plugins: [], records: [record("Pack")], unreadable: new Set(["pack"]), sameName: async () => false });
    expect(tool.calls).toEqual(["open", "remove Pack"]);
    expect(result.records).toEqual([]);
  });

  it("counts a kept copy as installed when the tool cannot be reached", async () => {
    const tool = fakeTool();
    tool.refuse.open = "throws";
    const result = await pass(tool, { plugins: [], records: [record("Pack")], unreadable: new Set(["pack"]), sameName: spelled });
    expect([...result.installed]).toEqual(["Pack"]);
    expect(result.records).toEqual([record("Pack")]);
  });
});
