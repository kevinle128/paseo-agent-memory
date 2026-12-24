import { realpath } from "node:fs/promises";
import { join } from "node:path";
import type { DetectedPlugin, DetectedPlugins } from "../shared/plugins";
import { PublishSource } from "../shared/publish";
import { readMarketplaceSources, type ClaudePlugin } from "./claude-plugins";
import { agyPluginsDir, cursorLocalPluginsDir, MARKETPLACE_NAME, type Paths } from "./harness-paths";
import type { CodexDetected, CodexProblems } from "./provider-marketplace";
import type { ManagedFile } from "./store";
import { listToolPlugins, type FolderTool } from "./tool-adapters";

export interface DetectPluginsDeps {
  paths: Paths;
  claudePlugins(): Promise<readonly ClaudePlugin[]>;
  /** `report` gets the Codex sources that could not be listed. */
  codexPlugins(report: (problems: CodexProblems) => void): Promise<readonly CodexDetected[]>;
  readManaged(): Promise<ManagedFile | null>;
}

/** A row carries a choice only when the publish request accepts it. */
function choice(source: PublishSource): Pick<DetectedPlugin, "choice"> {
  return PublishSource.safeParse(source).success ? { choice: source } : {};
}

async function claudeRows(deps: DetectPluginsDeps): Promise<DetectedPlugin[]> {
  const [plugins, sources] = await Promise.all([deps.claudePlugins(), readMarketplaceSources(deps.paths)]);
  return plugins.map((plugin) => {
    const base = { tool: "claude" as const, name: plugin.name, version: plugin.version };
    // A plugin of the Agent-Memory marketplace came from the team.
    if (plugin.marketplace === MARKETPLACE_NAME) return { ...base, source: { kind: "team" as const } };
    return { ...base, source: sources.get(plugin.marketplace) ?? null, ...choice({ claudePlugin: plugin.key }) };
  });
}

async function codexRows(deps: DetectPluginsDeps, report: (problems: CodexProblems) => void): Promise<DetectedPlugin[]> {
  try {
    return (await deps.codexPlugins(report)).map(({ name, marketplace, version, source, dir, blocked }) => ({
      tool: "codex" as const,
      name,
      version,
      source,
      ...(dir ? choice({ codexMarketplace: marketplace, codexPlugin: name }) : {}),
      ...(blocked ? { blocked } : {}),
    }));
  } catch (error) {
    // The command's own message can quote a path or an address, so only the kind of failure is logged.
    console.error(`codex plugin list failed (${error instanceof Error ? error.name : "unknown"})`);
    return [];
  }
}

/** The plugins of one tool, without the copies that Agent-Memory installed from the team. */
async function folderRows(deps: DetectPluginsDeps, tool: FolderTool, managed: ManagedFile | null): Promise<DetectedPlugin[]> {
  const root = tool === "cursor" ? cursorLocalPluginsDir(deps.paths) : agyPluginsDir(deps.paths);
  const teamNames = new Set((managed?.catalogItems ?? []).filter((item) => item.kind === "plugin").map((item) => item.name));
  const teamDirs = new Set<string>();
  for (const record of (tool === "cursor" ? managed?.cursorPlugins : managed?.agyPlugins) ?? []) {
    // A record of a plugin the team catalog did not install is a plugin the member wrote.
    if (!teamNames.has(record.pluginName)) continue;
    // Compared by real folder, so another spelling of the name on a disk that ignores case is the same copy.
    const real = await realpath(join(root, record.installedName ?? record.pluginName)).catch(() => null);
    if (real) teamDirs.add(real);
  }
  return (await listToolPlugins(deps.paths, tool))
    .filter((row) => !teamDirs.has(row.dir))
    .map((row) => ({ tool, name: row.slot, version: row.version, source: { kind: "local" as const }, ...choice({ tool, slot: row.slot }) }));
}

/**
 * Every plugin that the upload form lists: one row per plugin and tool. A row names no folder. Only a broken Codex
 * source names its place, so that the person can repair it.
 */
export async function detectPlugins(deps: DetectPluginsDeps): Promise<DetectedPlugins> {
  const managed = await deps.readManaged();
  let problems: CodexProblems | undefined;
  const report = (found: CodexProblems) => void (problems = found);
  const [claude, codex, cursor, agy] = await Promise.all([claudeRows(deps), codexRows(deps, report), folderRows(deps, "cursor", managed), folderRows(deps, "agy", managed)]);
  const emptyTools: FolderTool[] = [];
  if (cursor.length === 0) emptyTools.push("cursor");
  if (agy.length === 0) emptyTools.push("agy");
  return {
    plugins: [...claude, ...codex, ...cursor, ...agy],
    emptyTools,
    ...(problems?.sources.length ? { codexSources: problems.sources } : {}),
    ...(problems?.unavailable ? { codexUnavailable: problems.unavailable } : {}),
  };
}
