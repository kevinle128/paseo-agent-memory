import { providerFamily } from "../shared/provider-family";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { PluginHookContext, PluginHookPayload } from "@getpaseo/plugin/server";
import { canonicalOrigin } from "../shared/base-url";
import { credentialMatchesOrigin } from "../shared/view";
import type { InventoryHarnessId, InventorySource } from "../shared/inventory";
import type { MachineSettings } from "./login-machine";
import { InventoryApiError, type InventoryApi, type UsageEvent } from "./inventory-api";
import { CLAUDE_PLUGIN_ROOT_KIND, scanLocatedSkills, type LocatedSkill, type ScanArgs, type ScannedSkill } from "./skill-scanner";
import type { CredentialFile, Store } from "./store";
import type { SkillSync, SyncFolderKey } from "./skill-sync";
import { readSyncFolder } from "./skill-sync-read";

// shortcut: CLI and IDE sessions outside Paseo have no file-read hook, upgrade when they call /api/v1/skill/usage/record or expose their own read hook.

export interface SkillUsageDeps {
  store: Pick<Store, "readCredential" | "loadOrCreateInstallId">;
  readSettings(): Promise<MachineSettings>;
  api: Pick<InventoryApi, "recordUsage" | "sessionDefaultTeam" | "listTeams">;
  sync: Pick<SkillSync, "boundTeam" | "afterUse">;
  paths: ScanArgs["paths"];
  env?: NodeJS.ProcessEnv;
  systemDirs?: ScanArgs["systemDirs"];
  now?: () => number;
  scan?: (args: ScanArgs) => Promise<LocatedSkill[]>;
}

interface ToolEntry {
  seqStart: number;
  callId: string;
  name: string;
  detail: { type?: string; filePath?: string; input?: unknown; label?: unknown };
}

const SOURCE_RANK: Record<InventorySource, number> = {
  user: 0,
  project: 1,
  third_party_plugin: 2,
};

const HARNESS_OF_FAMILY: Record<string, InventoryHarnessId> = { antigravity: "agy", claude: "claude", codex: "codex", cursor: "cursor", omp: "omp" };

export function inventoryHarnessForProvider(provider: string): InventoryHarnessId | null {
  return HARNESS_OF_FAMILY[providerFamily(provider)] ?? null;
}

function isSkillRead(detail: ToolEntry["detail"]): detail is { type: "read"; filePath: string } {
  return detail.type === "read" && typeof detail.filePath === "string" && (detail.filePath.endsWith("/SKILL.md") || detail.filePath.endsWith("\\SKILL.md"));
}

/** Paseo shows a finished `Skill` call as plain text labelled with the skill name, and as `unknown` when it cannot read the output. */
function skillNameFromDetail(detail: ToolEntry["detail"]): string | null {
  const skill =
    detail.type === "plain_text"
      ? detail.label
      : detail.type === "unknown"
        ? (detail.input as { skill?: unknown } | null | undefined)?.skill
        : null;
  return typeof skill === "string" && skill.length > 0 ? skill : null;
}

function pathHint(filePath: string): InventoryHarnessId | "memory" | null {
  const norm = filePath.replaceAll("\\", "/");
  const markers: [string, InventoryHarnessId | "memory"][] = [
    [".agent-memory/", "memory"],
    [".claude/", "claude"],
    [".cursor/", "cursor"],
    [".gemini/", "agy"],
    [".antigravity/", "agy"],
    [".codex/", "codex"],
    [".agents/", "codex"],
    [".omp/", "omp"],
  ];
  let bestAt = -1;
  let best: InventoryHarnessId | "memory" | null = null;
  for (const [marker, harness] of markers) {
    let at = norm.startsWith(marker) ? 0 : -1;
    let from = 0;
    while (from < norm.length) {
      const found = norm.indexOf(`/${marker}`, from);
      if (found < 0) break;
      if (found + 1 > at) at = found + 1;
      from = found + 1;
    }
    if (at > bestAt) {
      bestAt = at;
      best = harness;
    }
  }
  return best;
}

/** Absolute paths stay as given. Relative paths use the agent cwd and never the daemon cwd. */
function resolveReportedPath(filePath: string, cwd: string): string | null {
  if (isAbsolute(filePath)) return filePath;
  if (!cwd) return null;
  return resolve(cwd, filePath);
}

function byIdentity(left: ScannedSkill, right: ScannedSkill): number {
  const a = `${SOURCE_RANK[left.source]}\0${left.harness}\0${left.root_kind}\0${left.relative_path}`;
  const b = `${SOURCE_RANK[right.source]}\0${right.harness}\0${right.root_kind}\0${right.relative_path}`;
  return a < b ? -1 : a > b ? 1 : 0;
}

function chooseRead(
  resolvedPath: string,
  reportedPath: string,
  hits: readonly LocatedSkill[],
  preferred: InventoryHarnessId | null,
): ScannedSkill | null {
  if (hits.length === 0) return null;
  const resolved = resolve(resolvedPath);
  const exact = hits.filter((hit) => resolve(hit.openedFile) === resolved);
  const hint = pathHint(reportedPath);
  const hinted = hint && hint !== "memory" ? hits.filter((hit) => hit.skill.harness === hint) : [];
  const preferredHits =
    exact.length === 0 && hinted.length === 0 && preferred
      ? hits.filter((hit) => hit.skill.harness === preferred)
      : [];
  const pool = exact.length > 0 ? exact : hinted.length > 0 ? hinted : preferredHits.length > 0 ? preferredHits : [...hits];
  pool.sort((left, right) => byIdentity(left.skill, right.skill));
  return pool[0].skill;
}

function chooseNamed(harness: InventoryHarnessId, name: string, skills: readonly ScannedSkill[]): ScannedSkill | null {
  // Claude Code calls a plugin skill `<plugin>:<skill>`. No folder name holds a colon, so this form
  // can only mean the plugin skill, and a plain name keeps matching by name alone.
  const colon = name.indexOf(":");
  if (colon > 0) {
    const plugin = name.slice(0, colon);
    const skill = name.slice(colon + 1);
    return (
      skills.find(
        (item) =>
          item.harness === harness &&
          item.root_kind === CLAUDE_PLUGIN_ROOT_KIND &&
          item.relative_path === `${plugin}/skills/${skill}/SKILL.md`,
      ) ?? null
    );
  }
  const hits = skills.filter((skill) => skill.harness === harness && skill.name === name);
  hits.sort(byIdentity);
  return hits[0] ?? null;
}

function eventId(agentId: string, turnId: string, entry: ToolEntry): string {
  return createHash("sha256").update(`${agentId}\0${turnId}\0${entry.seqStart}\0${entry.callId}`).digest("hex").slice(0, 64);
}

const scopeOf = (credential: CredentialFile) => ({ origin: canonicalOrigin(credential.origin), userId: credential.account.userId });

/**
 * The team of the task that the pane is bound to at that time, else of the person's session default, else the only
 * active team. The server uses the same order. Null: the team is not known, and it is never guessed.
 */
async function teamOfUse(deps: SkillUsageDeps, origin: string, instanceId: string, credential: CredentialFile, sessionId: string, usedAt: number): Promise<string | null> {
  const userId = credential.account.userId;
  try {
    const bound = await deps.sync.boundTeam(sessionId, scopeOf(credential), usedAt);
    // A bound pane belongs to its task's team. When that team is not known yet, no other team stands in for it.
    if (bound) return bound.teamId;
    const [preferred, teams] = await Promise.all([
      deps.api.sessionDefaultTeam(origin, instanceId, credential.key, userId),
      deps.api.listTeams(origin, instanceId, credential.key, userId),
    ]);
    if (preferred && teams.some((team) => team.teamId === preferred)) return preferred;
    return teams.length === 1 ? teams[0]!.teamId : null;
  } catch {
    // Without the pane record or the team list the team is not known. The use is still recorded, without one.
    return null;
  }
}

/** One use and the skill folder that it read. */
interface Use {
  event: UsageEvent;
  located: LocatedSkill;
}

/**
 * Records the uses with their team, then acts on the answers: a folder that the server needs is queued for a send.
 * A folder that this machine cannot send gets no answer, so its reason is queued when the server does answer.
 */
async function report(deps: SkillUsageDeps, origin: string, instanceId: string, credential: CredentialFile, team: string | null, uses: readonly Use[], workspaces: readonly string[]): Promise<void> {
  const record = () => deps.api.recordUsage(origin, instanceId, credential.key, uses.map((use) => use.event));
  if (team === null) {
    await record();
    return;
  }
  const folders = new Map<LocatedSkill, { key: SyncFolderKey; refused: boolean; hash?: string }>();
  for (const { event, located } of uses) {
    let folder = folders.get(located);
    if (!folder) {
      const read = await readSyncFolder(located);
      const { harness, root_kind: rootKind, relative_path: relativePath } = located.skill;
      folder = { key: { scope: scopeOf(credential), machineId: event.machine_id, harness, rootKind, relativePath, teamId: team }, refused: !("hash" in read), ...("hash" in read ? { hash: read.hash } : {}) };
      folders.set(located, folder);
    }
    event.team_id = team;
    if (folder.hash) event.folder_hash = folder.hash;
  }
  let answers;
  try {
    answers = await record();
  } catch (error) {
    // Nothing was stored for these uses, so their folders wait for the next use or inventory report.
    if (error instanceof InventoryApiError && (error.kind === "network" || error.kind === "server_unavailable")) {
      await deps.sync.afterUse({ wait: [...folders.values()].map((folder) => folder.key) }, workspaces);
    }
    throw error;
  }
  // A folder that can be read again has no reason left that the server already knows.
  const readable = [...folders.values()].filter((folder) => !folder.refused).map((folder) => folder.key);
  if (!answers) return;
  // A folder that was used twice in the turn is one folder.
  const send = new Set<SyncFolderKey>();
  const done = new Set<SyncFolderKey>();
  const stopped = new Set<SyncFolderKey>();
  const resumed = new Set<SyncFolderKey>();
  uses.forEach(({ located }, index) => {
    const folder = folders.get(located)!;
    const answer = answers[index];
    if (answer === "need" || folder.refused) send.add(folder.key);
    else if (answer === "have" || answer === "stopped") done.add(folder.key);
    // Kept apart from the lists above: a folder that cannot be sent is in `send` whatever the server answered.
    if (answer === "stopped") stopped.add(folder.key);
    else if (answer === "have" || answer === "need") resumed.add(folder.key);
  });
  await deps.sync.afterUse({ send: [...send], done: [...done], readable, stopped: [...stopped], resumed: [...resumed] }, workspaces);
}

function toEvent(machineId: string, skill: ScannedSkill, id: string, usedAt: number): UsageEvent {
  return {
    event_id: id,
    machine_id: machineId,
    harness: skill.harness,
    source: skill.source,
    skill_name: skill.name,
    root_kind: skill.root_kind,
    relative_path: skill.relative_path,
    content_hash: skill.content_hash,
    used_at_ms: usedAt,
  };
}

function completedTools(entries: unknown, turnId: string): ToolEntry[] {
  if (!Array.isArray(entries)) return [];
  const tools: ToolEntry[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as { turnId?: unknown; seqStart?: unknown; item?: unknown };
    if (row.turnId !== turnId) continue;
    if (!row.item || typeof row.item !== "object") continue;
    const item = row.item as { type?: unknown; status?: unknown; callId?: unknown; name?: unknown; detail?: unknown };
    if (item.type !== "tool_call" || item.status !== "completed") continue;
    if (typeof item.callId !== "string" || typeof row.seqStart !== "number") continue;
    if (!item.detail || typeof item.detail !== "object") continue;
    tools.push({
      seqStart: row.seqStart,
      callId: item.callId,
      name: typeof item.name === "string" ? item.name : "",
      detail: item.detail as ToolEntry["detail"],
    });
  }
  return tools;
}

/**
 * `agent.turn.after` handler. It reports a real read of `SKILL.md` or a real
 * `Skill` tool call. A turn with neither does not scan disk or call the network.
 * Failures are logged by name and never thrown.
 */
export function createSkillUsageHook(deps: SkillUsageDeps) {
  const scan = deps.scan ?? scanLocatedSkills;
  const now = deps.now ?? Date.now;

  return async (payload: PluginHookPayload<"agent.turn.after">, context: PluginHookContext): Promise<void> => {
    try {
      if (payload.turnId == null) return;
      const settings = await deps.readSettings();
      const credential = await deps.store.readCredential();
      if (!credential || !settings.origin || !credentialMatchesOrigin(settings.origin, credential.origin)) return;
      if (!(Date.parse(credential.expiresAt) > now())) return;
      const page = await context.paseo.agents.ref(payload.agent.id).timeline.refetch({
        direction: "tail",
        limit: 1,
        wholeTurns: true,
      });
      const tools = completedTools(page.entries, payload.turnId);
      const reads = tools.filter((entry) => isSkillRead(entry.detail));
      const calls = tools.filter((entry) => entry.name === "Skill" && skillNameFromDetail(entry.detail));
      if (reads.length === 0 && calls.length === 0) return;
      const workspaces = payload.agent.cwd ? [payload.agent.cwd] : [];
      const located = await scan({
        paths: deps.paths,
        env: deps.env,
        ...(deps.systemDirs !== undefined ? { systemDirs: deps.systemDirs } : {}),
        workspaces,
      });
      const uses: Use[] = [];
      const machineId = await deps.store.loadOrCreateInstallId();
      const usedAt = now();
      const harness = inventoryHarnessForProvider(payload.agent.provider);
      for (const entry of reads) {
        const filePath = (entry.detail as { filePath: string }).filePath;
        const opened = resolveReportedPath(filePath, payload.agent.cwd);
        if (!opened) continue;
        let fileReal: string;
        try {
          fileReal = await realpath(opened);
        } catch {
          continue;
        }
        const hits = located.filter((item) => item.fileReal === fileReal);
        const skill = chooseRead(opened, filePath, hits, harness);
        if (!skill) continue;
        uses.push({ event: toEvent(machineId, skill, eventId(payload.agent.id, payload.turnId, entry), usedAt), located: located.find((item) => item.skill === skill)! });
      }
      if (harness) {
        const skills = located.map((item) => item.skill);
        for (const entry of calls) {
          const name = skillNameFromDetail(entry.detail);
          if (!name) continue;
          const skill = chooseNamed(harness, name, skills);
          if (!skill) continue;
          uses.push({ event: toEvent(machineId, skill, eventId(payload.agent.id, payload.turnId, entry), usedAt), located: located.find((item) => item.skill === skill)! });
        }
      }
      if (uses.length === 0) return;
      const team = await teamOfUse(deps, settings.origin, settings.instanceId, credential, payload.agent.id, usedAt);
      await report(deps, settings.origin, settings.instanceId, credential, team, uses, workspaces);
    } catch (error) {
      const name = error instanceof InventoryApiError ? error.kind : error instanceof Error ? error.name : "unknown";
      console.error(`skill usage failed (${name})`);
    }
  };
}
