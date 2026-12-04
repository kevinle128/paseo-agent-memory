import { sep } from "node:path";
import type { ManagedTargetId } from "./harness-paths";
import type { ManagedReport } from "./managed-home";
import type { ManagedFile, OptedInPlugin, Store } from "./store";
import type { OptInChange, TeamCatalogSync } from "./team-catalog";
import type { WorkQueue } from "./work-queue";

/**
 * Why an Install or an Uninstall is not done. `not_in_catalog` and `still_in_catalog`: the folder under
 * `~/.agent-memory` is missing after Install, or still there after Uninstall. `tool_not_done`: a tool that can take
 * the plugin does not hold it installed and on (Install), or still holds it (Uninstall). `link_retained`: skill links
 * of the plugin stay in a tool folder that is reached through a link. `name_taken`: another team's plugin of this
 * name is on this machine. `failed`: the step threw.
 */
export type ChangeProblemCode = "not_signed_in" | "name_taken" | "not_in_catalog" | "still_in_catalog" | "tool_not_done" | "link_retained" | "failed";

export interface ChangeProblem {
  code: ChangeProblemCode;
  targetId?: ManagedTargetId;
  teamId?: string;
}

export interface ChangeResult {
  ok: boolean;
  problems: ChangeProblem[];
}

const TOOL_RECORDS = { claude: "claudePlugins", codex: "codexPlugins", agy: "agyPlugins", cursor: "cursorPlugins" } as const;

/** True when a link points into the folder of the plugin `name` under `~/.agent-memory/plugins`. */
function belongsToPlugin(source: string, name: string): boolean {
  const marker = `${sep}plugins${sep}${name}`;
  return source.endsWith(marker) || source.includes(`${marker}${sep}`);
}

/**
 * Whether an Install or an Uninstall did what it was asked, from what the sync left. Install: the folder is in the
 * catalog and every tool that can take the plugin holds it installed and on. Uninstall: the folder is gone, no
 * tool that is on this machine still records a copy, and no skill link of the plugin is left. A tool the plugin does
 * not fit, or that is not on this machine, does not count.
 */
export function judgeChange(args: { file: ManagedFile | null; report: ManagedReport | null; item: OptedInPlugin; installed: boolean }): ChangeProblem[] {
  const { file, report, item, installed } = args;
  const problems: ChangeProblem[] = [];
  const plugin = (row: { kind: string; name: string }) => row.kind === "plugin" && row.name === item.name;
  const inCatalog = file?.catalogItems.some((row) => plugin(row) && row.teamId === item.teamId) ?? false;
  if (installed) {
    if (!inCatalog) problems.push({ code: "not_in_catalog" });
    if (!report) problems.push({ code: "failed" });
    for (const row of report?.tools ?? []) if (row.name === item.name && row.state === "problem") problems.push({ code: "tool_not_done", targetId: row.targetId });
    return problems;
  }
  if (inCatalog) problems.push({ code: "still_in_catalog" });
  // The copies in the tools carry the plugin name only: when another team's plugin of this name is installed they are its copies.
  if (file?.catalogItems.some((row) => plugin(row) && row.teamId !== item.teamId)) return problems;
  for (const targetId of report?.targets ?? []) {
    if (file?.[TOOL_RECORDS[targetId]].some((row) => row.pluginName === item.name)) problems.push({ code: "tool_not_done", targetId });
  }
  if (file?.symlinks.some((link) => belongsToPlugin(link.source, item.name))) problems.push({ code: "link_retained" });
  return problems;
}

export interface PluginChangeDeps {
  /** Shared with the sync, so the opt-in change and the sync that acts on it share one slot. */
  enqueue: WorkQueue;
  teamCatalog: Pick<TeamCatalogSync, "changeOptIn">;
  /** Runs the catalog sync and the reconcile. Null when there was no usable session. */
  sync: (options: { force: boolean }) => Promise<ManagedReport | null>;
  store: Pick<Store, "readManaged">;
}

function refusal(change: Exclude<OptInChange, { ok: true }>): ChangeProblem {
  if (change.reason === "name_taken") return { code: "name_taken", teamId: change.teamId };
  if (change.reason === "signed_out") return { code: "not_signed_in" };
  // A catalog that cannot be read cannot vouch for the request, so it is refused as a failure.
  return { code: change.reason === "not_in_catalog" ? "not_in_catalog" : "failed" };
}

/** Install or Uninstall of one team plugin: records the request, syncs, and reports what did not reach the asked state. */
export function createPluginChange(deps: PluginChangeDeps) {
  return (item: OptedInPlugin, on: boolean): Promise<ChangeResult> =>
    deps.enqueue(async (): Promise<ChangeResult> => {
      const change = await deps.teamCatalog.changeOptIn(item, on, true);
      if (!change.ok) return { ok: false, problems: [refusal(change)] };
      const report = await deps.sync({ force: true });
      const problems = judgeChange({ file: await deps.store.readManaged(), report, item, installed: on });
      return { ok: problems.length === 0, problems };
    });
}
