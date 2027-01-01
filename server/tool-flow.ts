import { createHash } from "node:crypto";
import type { HubCommandFailure } from "../shared/skill-hub";
import type { ManagedTargetId } from "./harness-paths";
import type { LocalPlugin } from "./local-tree";
import type { ManagedToolPlugin } from "./store";

export type ToolFailure = "cli_missing" | "command_failed";

/** A plugin of the local catalog. `team`: the team catalog installed this folder, so it may replace a copy the tool already holds. */
export interface ToolPlugin extends LocalPlugin {
  team: boolean;
}

/** One plugin as the tool lists it. */
export interface ToolCopy {
  /** The name the tool gives it. The slot of a plugin in the tool is where its copy sits. */
  slot: string;
  name: string;
  /** From the Agent-Memory marketplace of the tool. Left out when the tool cannot tell: the records then do. */
  ours?: boolean;
  /** The same plugin installed from elsewhere (another marketplace), next to the slot of the team copy. */
  foreign?: boolean;
  /** The tool holds the copy but does not load it. It is not installed until `enable` ran. */
  disabled?: boolean;
  /** The version the tool runs for this copy. Left out when the tool does not say. */
  version?: string;
}

/**
 * Why the hooks of a plugin are not on. `generated_files`: only files that programs write make the copy of the tool
 * differ from the team plugin. `copy_differs`: any other difference. `failed`: all other causes.
 */
export type HooksOffReason = "generated_files" | "copy_differs" | "failed";

/**
 * What differs between Claude Code, Codex, Antigravity and Cursor: how to find the tool, how to list what it holds,
 * and how to install and remove one plugin. The steps around these calls are the same for every tool (`syncTool`).
 */
export interface ToolAdapter {
  id: ManagedTargetId;
  /** The plugin can be installed in full in this tool. */
  supports(plugin: ToolPlugin): boolean;
  /** Why `supports` is false, when the user can fix it. */
  unsupportedCode?(plugin: ToolPlugin): ToolIssueCode | null;
  /**
   * Makes the tool ready for these plugins. `kept` names the plugins with a record that the pass may not touch: what
   * the tool holds of them stays. `cli_missing`: no plugin can be installed at all. Throws when the tool fails.
   */
  open(wanted: readonly ToolPlugin[], kept: readonly string[]): Promise<"ready" | "cli_missing">;
  list(): Promise<ToolCopy[]>;
  /** True when the last `list` could not read every other source, so a copy of another source may be unseen. */
  listIncomplete?(): boolean;
  /** The slot of the team copy of this plugin. */
  slot(plugin: Pick<ToolPlugin, "name" | "installedName">): string;
  /** Two slots that are one entry in the tool (a disk that ignores case). */
  sameSlot(left: string, right: string): Promise<boolean>;
  /** True when a copy at this slot can be replaced or removed: it is not reached through a link. */
  guard(slot: string): Promise<boolean>;
  /**
   * The version of the plugin as this tool reads it from the plugin's own files. A copy that reports another version
   * is reinstalled: the record only says what Agent-Memory last asked for, not what the tool runs.
   */
  expectedVersion?(plugin: ToolPlugin): string | undefined;
  /** Installs the plugin, or updates the copy that `existing` says is there. */
  install(plugin: ToolPlugin, existing: boolean): Promise<void>;
  /**
   * `install` swaps the new copy in for whatever sits at the slot, after it was written whole beside it. A copy that
   * Agent-Memory did not install is then not removed first: nothing is lost when the new copy cannot be written.
   */
  replacesInPlace?: boolean;
  remove(copy: ToolCopy): Promise<void>;
  /** Turns a disabled copy on. Left out: the tool has no disabled copies. */
  enable?(copy: ToolCopy): Promise<void>;
  /**
   * Turns on the hooks of installed team plugins, and returns those whose hooks are not on, by name. It writes nothing
   * when all are on. Left out: the tool runs the hooks of an installed plugin by itself.
   */
  turnOnHooks?(plugins: readonly ToolPlugin[]): Promise<Map<string, HooksOffReason>>;
  /** The cause of a failed command, when the card can name it. */
  causeOf?(error: unknown): HubCommandFailure | undefined;
  /** Where the slot is, for a report. */
  where(slot: string): string;
  /** A cheap measure of the tool's own state, so an unchanged pass can skip its commands. */
  stamp?(): Promise<string>;
  /** Skill links that stand in for a plugin the tool could not install. Left out: the tool has no such fallback. */
  fallbackLinks?(plugin: ToolPlugin): { name: string; source: string }[];
}

export type ToolIssueCode = "codex_manifest_missing";

export interface ToolPassInput {
  adapter: ToolAdapter;
  /** False when the tool is not on this machine: nothing runs and the records stay. */
  active: boolean;
  plugins: readonly ToolPlugin[];
  records: readonly ManagedToolPlugin[];
  /** Names that are in the catalog folder but unreadable now: a record of one stays and nothing is removed. */
  unreadable: ReadonlySet<string>;
  /** True when two spellings of a plugin name are one folder of the catalog on this disk. Left out: only equal names are one. */
  sameName?: (left: string, right: string) => Promise<boolean>;
  /** What the last complete pass measured, and whether this pass must run its commands anyway. */
  fingerprint?: string;
  force: boolean;
}

export interface ToolPassResult {
  records: ManagedToolPlugin[];
  /** Plugins the tool holds in full, so their skills are not linked as a fallback. */
  installed: Set<string>;
  /** Plugin name to what failed. An installed plugin can be in here too, when only its update failed. */
  failed: Map<string, ToolFailure>;
  /** Plugin name to why its command failed, for the failures that have a known cause. */
  causes: Map<string, HubCommandFailure>;
  /** Plugin name to the slot that another entry holds. */
  conflicts: Map<string, string>;
  /** Plugins whose same-name copy that Agent-Memory did not install was removed for the team copy. */
  replaced: Set<string>;
  /** Plugins this tool cannot take in full, with the reason when there is one. */
  unsupported: Map<string, ToolIssueCode | null>;
  /** Installed team plugins whose hooks are not on. */
  hooksOff: Set<string>;
  fingerprint?: string;
}

const slotOf = (record: ManagedToolPlugin) => record.installedName ?? record.pluginName;

/** Names the failed step and the kind of failure only: a command's own message can quote what the tool printed. */
function logStep(tool: string, step: string, error: unknown): void {
  const kind = error instanceof Error ? ((error as { code?: unknown }).code ?? error.name) : "unknown";
  console.error(`tool pass: ${tool} ${step} failed (${String(kind)})`);
}

/** Records a failed command of one plugin. */
function commandFailed(adapter: ToolAdapter, result: ToolPassResult, name: string, error: unknown): void {
  result.failed.set(name, "command_failed");
  const cause = adapter.causeOf?.(error);
  if (cause) result.causes.set(name, cause);
}

/**
 * One pass for one tool: find what the tool holds, remove a same-name copy that Agent-Memory did not install,
 * install or update the team copy, record it, and remove the copy of a plugin that left the catalog.
 * A failure is returned for its plugin and the other plugins continue. Nothing is thrown: a command that was stopped
 * (the plugin shuts down) fails like any other, and the commands after it refuse at once.
 */
export async function syncTool(input: ToolPassInput): Promise<ToolPassResult> {
  const { adapter, plugins, records } = input;
  const result: ToolPassResult = { records: [], installed: new Set(), failed: new Map(), causes: new Map(), conflicts: new Map(), replaced: new Set(), unsupported: new Map(), hooksOff: new Set() };
  const wanted: ToolPlugin[] = [];
  for (const plugin of plugins) {
    if (adapter.supports(plugin)) wanted.push(plugin);
    else result.unsupported.set(plugin.name, adapter.unsupportedCode?.(plugin) ?? null);
  }
  // A plugin the tool cannot take in full any more stays where it is.
  const keep = await keptOf(input, [...input.unreadable, ...result.unsupported.keys()]);

  const unreachable = (reason: ToolFailure, error?: unknown): ToolPassResult => {
    for (const plugin of wanted) {
      if (reason === "command_failed") commandFailed(adapter, result, plugin.name, error);
      else result.failed.set(plugin.name, reason);
      if (records.some((record) => record.pluginName === plugin.name)) result.installed.add(plugin.name);
    }
    for (const record of keep.records) result.installed.add(record.pluginName);
    result.records = [...records];
    return result;
  };
  if (!input.active || (wanted.length === 0 && records.length === 0)) {
    result.records = [...records];
    return result;
  }
  try {
    return await pass(input, wanted, keep, result, unreachable);
  } catch (error) {
    // A tool that fails in a way no step expected must not stop the other tools.
    logStep(adapter.id, "pass", error);
    return unreachable("command_failed");
  }
}

/** The plugins that a pass may not touch: the records it keeps, and the names that have one. */
interface Kept {
  records: ReadonlySet<ManagedToolPlugin>;
  names: readonly string[];
}

/** A record belongs to a kept name when both are the same folder of the catalog, so on some disks `Pack` is `pack`. */
async function keptOf({ records, sameName }: ToolPassInput, kept: readonly string[]): Promise<Kept> {
  const found = new Set<ManagedToolPlugin>();
  const names: string[] = [];
  for (const name of new Set(kept)) {
    let held = false;
    for (const record of records) {
      if (record.pluginName !== name && !(await sameName?.(record.pluginName, name))) continue;
      found.add(record);
      held = true;
    }
    if (held) names.push(name);
  }
  return { records: found, names };
}

/**
 * Turns on the hooks of the team plugins that this pass left installed. A copy that differs only in files that
 * programs write is installed once more, and in a forced pass also a copy that was changed. There is no third try.
 * A failure here leaves the plugin installed.
 */
async function turnOnHooks({ adapter, force }: ToolPassInput, wanted: readonly ToolPlugin[], result: ToolPassResult): Promise<void> {
  const given = wanted.filter((plugin) => plugin.team && result.installed.has(plugin.name) && !result.failed.has(plugin.name) && !result.conflicts.has(plugin.name));
  if (!adapter.turnOnHooks || given.length === 0) return;
  const ask = async (plugins: readonly ToolPlugin[]): Promise<Map<string, HooksOffReason>> => {
    try {
      return await adapter.turnOnHooks!(plugins);
    } catch (error) {
      logStep(adapter.id, "hooks", error);
      return new Map(plugins.map((plugin) => [plugin.name, "failed"]));
    }
  };
  const off = await ask(given);
  const again: ToolPlugin[] = [];
  for (const plugin of given) {
    const reason = off.get(plugin.name);
    if (reason !== "generated_files" && !(reason === "copy_differs" && force)) continue;
    try {
      await adapter.install(plugin, true);
      again.push(plugin);
    } catch (error) {
      logStep(adapter.id, "install", error);
      commandFailed(adapter, result, plugin.name, error);
    }
  }
  if (again.length > 0) {
    const still = await ask(again);
    for (const plugin of again) if (!still.has(plugin.name)) off.delete(plugin.name);
  }
  for (const name of off.keys()) result.hooksOff.add(name);
}

async function pass(
  input: ToolPassInput,
  wanted: readonly ToolPlugin[],
  keep: Kept,
  result: ToolPassResult,
  unreachable: (reason: ToolFailure, error?: unknown) => ToolPassResult,
): Promise<ToolPassResult> {
  const { adapter, records } = input;
  const asked = (name: string) => records.find((record) => record.pluginName === name);
  const measure = async (kept: readonly ManagedToolPlugin[]): Promise<string | undefined> => {
    if (!adapter.stamp) return undefined;
    const listed = wanted.map((plugin) => [plugin.name, plugin.contentHash, plugin.modeHash]);
    // The fixed word makes a fingerprint that was stored without the hook step differ, so that one full pass runs.
    // The kept names count: when one stops being kept, neither the wanted plugins nor the records change.
    return createHash("sha256").update(JSON.stringify([adapter.id, "hooks", listed, [...keep.names].sort(), kept, await adapter.stamp()])).digest("hex");
  };

  // Nothing the last complete pass left has moved: no command is needed. A forced pass repairs what was changed by hand.
  if (!input.force && input.fingerprint && wanted.every((plugin) => asked(plugin.name))) {
    const known = input.fingerprint;
    if ((await measure(records)) === known) {
      result.records = [...records];
      for (const record of records) if (wanted.some((plugin) => plugin.name === record.pluginName) || keep.records.has(record)) result.installed.add(record.pluginName);
      result.fingerprint = known;
      return result;
    }
  }

  let copies: ToolCopy[];
  try {
    if ((await adapter.open(wanted, keep.names)) === "cli_missing") return unreachable("cli_missing");
    copies = await adapter.list();
  } catch (error) {
    // The card names the tool; the log says which step of it failed, so a pass that fails every time can be traced.
    logStep(adapter.id, "open or list", error);
    return unreachable("command_failed", error);
  }

  // The entry of the exact slot comes first: another entry that merely resolves to the same folder is not the slot.
  const findSlotCopy = async (slot: string) => {
    const own = copies.filter((copy) => !copy.foreign);
    const exact = own.find((copy) => copy.slot === slot);
    if (exact) return exact;
    for (const copy of own) if (await adapter.sameSlot(copy.slot, slot)) return copy;
    return undefined;
  };
  // The record of this plugin, or of another spelling of its name that is the very entry of its slot.
  const handled = new Set<ManagedToolPlugin>();
  const recordOf = async (plugin: ToolPlugin, slot: string) => {
    const exact = asked(plugin.name);
    if (exact) return exact;
    for (const record of records) {
      if (record.pluginName.toLowerCase() !== plugin.name.toLowerCase() || wanted.some((other) => other.name === record.pluginName)) continue;
      if (await adapter.sameSlot(slotOf(record), slot)) return record;
    }
    return undefined;
  };
  const claimed = new Set<string>();
  const claimedSlots: string[] = [];

  for (const plugin of wanted) {
    const slot = adapter.slot(plugin);
    let prior = await recordOf(plugin, slot);
    // A plugin that now has another name in the tool: its old copy leaves in step 3, and the new slot starts empty.
    if (prior && !(await adapter.sameSlot(slotOf(prior), slot))) prior = undefined;
    if (prior) handled.add(prior);
    // The old install stays when this pass cannot touch the slot.
    const stay = (here: ToolCopy | undefined) => {
      if (prior && here) {
        result.records.push(prior);
        result.installed.add(plugin.name);
      }
    };
    const here = await findSlotCopy(slot);
    // A slot an earlier plugin of this pass took stays with it.
    if (claimed.has(slot.toLowerCase()) || !(await adapter.guard(slot))) {
      result.conflicts.set(plugin.name, slot);
      stay(here);
      continue;
    }
    // The slot is held by the recorded copy of another catalog item: it is not this plugin's to replace or remove.
    let rival = false;
    for (const record of records) rival ||= record !== prior && record.pluginName !== plugin.name && (await adapter.sameSlot(slotOf(record), slot));
    if (rival) {
      result.conflicts.set(plugin.name, slot);
      continue;
    }
    claimed.add(slot.toLowerCase());
    claimedSlots.push(slot);

    // 1. The slot holds a copy that Agent-Memory did not install, and the same plugin may sit in another source.
    const unmanaged: ToolCopy[] = [];
    if (here && !(prior !== undefined || here.ours === true)) unmanaged.push(here);
    unmanaged.push(...copies.filter((copy) => copy.foreign && copy.name === plugin.name));
    if (unmanaged.length > 0 && !plugin.team) {
      // A plugin the user put in ~/.agent-memory by hand may not replace anything.
      result.conflicts.set(plugin.name, slot);
      continue;
    }
    const ownInPlace = here !== undefined && !unmanaged.includes(here);
    // A first install is not made next to a copy that may exist but cannot be seen. Nothing is removed either:
    // without the team copy, that would leave the person with no copy of the plugin.
    if (!ownInPlace && adapter.listIncomplete?.()) {
      result.failed.set(plugin.name, "command_failed");
      stay(here);
      continue;
    }
    let removed = true;
    let slotBlocked = false;
    for (const copy of unmanaged) {
      if (copy === here && adapter.replacesInPlace) continue;
      try {
        await adapter.remove(copy);
      } catch (error) {
        logStep(adapter.id, "remove of another install", error);
        removed = false;
        slotBlocked ||= copy === here;
        commandFailed(adapter, result, plugin.name, error);
      }
    }
    // The team copy is not put on top of a copy that stays in its own slot, and a first install is not made next to a
    // copy of another source that stays. Its own copy that is already there is still updated: leaving it would keep the
    // tool on an old version for as long as the other copy cannot be removed. The failure is reported and retried.
    if (!removed && (slotBlocked || !ownInPlace)) {
      stay(here);
      continue;
    }

    // 2. Install, or update when the record is not this content.
    const swapped = here !== undefined && unmanaged.includes(here) && adapter.replacesInPlace === true;
    const slotCopy = here !== undefined && unmanaged.includes(here) && !swapped ? undefined : here;
    const expected = adapter.expectedVersion?.(plugin);
    // The version is judged only when both sides name one. A copy on another version is not the copy the record describes.
    const drifted = expected !== undefined && slotCopy?.version !== undefined && slotCopy.version !== expected;
    // A record under another spelling of the name or the slot is renewed by an install, so it names what is there.
    const current =
      !drifted &&
      prior !== undefined &&
      slotCopy !== undefined &&
      prior.pluginName === plugin.name &&
      slotOf(prior) === slot &&
      prior.contentHash === plugin.contentHash &&
      prior.treeHash === plugin.modeHash;
    // A copy the tool holds but does not load is turned on: it is not installed until it is. False when turning it on failed.
    const enable = async (): Promise<boolean> => {
      if (!slotCopy?.disabled || !adapter.enable) return true;
      try {
        await adapter.enable(slotCopy);
        return true;
      } catch (error) {
        logStep(adapter.id, "enable", error);
        commandFailed(adapter, result, plugin.name, error);
        return false;
      }
    };
    if (current && prior) {
      const on = await enable();
      result.records.push(prior);
      if (on) result.installed.add(plugin.name);
      continue;
    }
    try {
      await adapter.install(plugin, slotCopy !== undefined);
    } catch (error) {
      logStep(adapter.id, "install", error);
      commandFailed(adapter, result, plugin.name, error);
      stay(slotCopy);
      continue;
    }
    const on = await enable();
    // The copy is on disk, so its record stays and a later Uninstall finds it. A copy that is still off is not delivered.
    result.records.push({
      pluginName: plugin.name,
      installedName: slot,
      contentHash: plugin.contentHash,
      treeHash: plugin.modeHash,
    });
    if (on) result.installed.add(plugin.name);
    // Reported only once the team copy is in place: the other copy is gone either way, but the card says it was replaced.
    if (unmanaged.length > 0 && removed) result.replaced.add(plugin.name);
  }

  // 3. A plugin that left the catalog, or was uninstalled: its copy is removed and nothing is put back.
  for (const old of records) {
    if (handled.has(old)) continue;
    if (keep.records.has(old)) {
      result.records.push(old);
      result.installed.add(old.pluginName);
      continue;
    }
    const slot = slotOf(old);
    // Another spelling of a claimed slot is the same copy only when the disk says so: Pack and pack are two folders on a case-sensitive disk.
    let taken = false;
    for (const mine of claimedSlots) taken ||= mine === slot || (await adapter.sameSlot(mine, slot));
    if (taken) continue;
    const copy = await findSlotCopy(slot);
    if (!copy) continue;
    if (!(await adapter.guard(slot))) {
      result.conflicts.set(old.pluginName, slot);
      result.records.push(old);
      continue;
    }
    try {
      await adapter.remove(copy);
    } catch (error) {
      logStep(adapter.id, "remove", error);
      commandFailed(adapter, result, old.pluginName, error);
      result.records.push(old);
    }
  }

  await turnOnHooks(input, wanted, result);

  // Measured after the commands, which changed the tool's files. A failed pass leaves none, so the next one retries.
  if (result.failed.size === 0 && result.hooksOff.size === 0) result.fingerprint = await measure(result.records);
  return result;
}
