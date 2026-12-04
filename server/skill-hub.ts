import { realpath, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { InventoryHarnessId, localSkillNameError, relativeSkillPathError } from "../shared/inventory";
import {
  HUB_HARNESS_ORDER,
  SkillHubSnapshot,
  type HubBranchCode,
  type HubCatalogItem,
  type HubManagedItem,
  type HubSyncReport,
  type HubUsageEvent,
  type HubUsageOutcome,
} from "../shared/skill-hub";
import { credentialMatchesOrigin } from "../shared/view";
import { agentMemoryPluginsDir, type Paths } from "./harness-paths";
import { InventoryApiError, UsageListUnsupported, type InventoryApi } from "./inventory-api";
import { isStrictlyInside, listContainedSkills } from "./local-tree";
import type { MachineSettings } from "./login-machine";
import type { ManagedReport } from "./managed-home";
import { optedInOf, type Store } from "./store";
import type { CatalogSyncResult } from "./team-catalog";

export interface SkillHubDeps {
  store: Pick<Store, "readCredential" | "readManaged">;
  readSettings(): Promise<MachineSettings>;
  api: Pick<InventoryApi, "listTeamCatalog" | "listUsage"> & Partial<Pick<InventoryApi, "listTeams">>;
  readMcpEnabled(): Promise<boolean>;
  detectHarnesses(): Promise<readonly string[]>;
  /** Local catalog paths, used to list the skills inside each managed plugin without a workspace scan. */
  paths?: Paths;
  /** The last team catalog pull in this daemon and the user it ran for, or undefined before the first one. */
  readSyncReport?(): { userId: string; report: HubSyncReport } | undefined;
  now?: () => number;
}

interface Branch<T> {
  value: T | null;
  error?: HubBranchCode;
}

function branchCode(error: unknown): HubBranchCode {
  if (error instanceof UsageListUnsupported) return "unsupported";
  if (error instanceof InventoryApiError) return error.kind;
  return "bad_response";
}

async function guard<T>(label: string, fn: () => Promise<T>): Promise<Branch<T>> {
  try {
    return { value: await fn() };
  } catch (error) {
    const code = branchCode(error);
    if (!(error instanceof InventoryApiError) && !(error instanceof UsageListUnsupported)) {
      console.error(`skill hub ${label} failed (${error instanceof Error ? error.name : "unknown"})`);
    }
    return { value: null, error: code };
  }
}

function hasSecret(value: string, secret: string): boolean {
  return secret.length > 0 && value.includes(secret);
}

function safeLabel(value: string, secret: string): boolean {
  if (value.length < 1 || value.length > 128) return false;
  if (hasSecret(value, secret)) return false;
  if (/[\p{C}]/u.test(value) || value.includes("/") || value.includes("\\") || value.includes("..")) return false;
  return true;
}

function publicText(value: string, secret: string, max: number): string {
  if (hasSecret(value, secret)) return "";
  const cleaned = value.replace(/[\p{C}]/gu, "").slice(0, max);
  return hasSecret(cleaned, secret) ? "" : cleaned;
}

function acceptUsage(row: unknown, secret: string): HubUsageEvent | null {
  if (!row || typeof row !== "object") return null;
  const record = row as Record<string, unknown>;
  const name = record.skill_name ?? record.skillName;
  if (typeof name !== "string" || localSkillNameError(name) || hasSecret(name, secret)) return null;
  const event: HubUsageEvent = { skillName: name };
  const harness = InventoryHarnessId.safeParse(record.harness);
  if (harness.success) event.harness = harness.data;
  const sourceRaw = record.source;
  if (sourceRaw === "user" || sourceRaw === "project" || sourceRaw === "third_party_plugin") event.source = sourceRaw;
  const used = record.used_at_ms ?? record.usedAtMs;
  if (typeof used === "number" && Number.isFinite(used)) event.usedAtMs = used;
  const outcomeRaw = record.outcome === "done" ? "completed" : record.outcome;
  if (outcomeRaw === "completed" || outcomeRaw === "abandoned" || outcomeRaw === "not_applied") {
    event.outcome = outcomeRaw satisfies HubUsageOutcome;
  }
  const relative = record.relative_path ?? record.relativePath;
  if (typeof relative === "string") {
    if (relativeSkillPathError(relative) || hasSecret(relative, secret)) return null;
    event.relativePath = relative;
  }
  return event;
}

function acceptCatalog(items: unknown, secret: string, teamNames: ReadonlyMap<string, string>): HubCatalogItem[] {
  if (!Array.isArray(items)) return [];
  const out: HubCatalogItem[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const name = typeof row.name === "string" ? row.name : "";
    const itemId = typeof row.item_id === "string" ? row.item_id : "";
    const teamId = typeof row.team_id === "string" ? row.team_id : "";
    if (localSkillNameError(name) || hasSecret(name, secret) || !safeLabel(itemId, secret) || !safeLabel(teamId, secret)) continue;
    // The team catalog holds plugins only; a skill item from before is not shown.
    if (row.kind !== "plugin") continue;
    if (typeof row.version !== "number" || !Number.isFinite(row.version)) continue;
    const updatedAt = typeof row.updated_at_ms === "number" && Number.isFinite(row.updated_at_ms) ? row.updated_at_ms : 0;
    out.push({
      itemId,
      teamId,
      ...(teamNames.has(teamId) ? { teamName: teamNames.get(teamId) } : {}),
      kind: row.kind,
      name,
      description: publicText(typeof row.description === "string" ? row.description : "", secret, 400),
      version: row.version,
      updatedBy: publicText(typeof row.updated_by === "string" ? row.updated_by : "", secret, 128),
      updatedAtMs: updatedAt,
    });
  }
  return out;
}

async function acceptManaged(
  file: Awaited<ReturnType<Store["readManaged"]>>,
  secret: string,
  paths?: Paths,
): Promise<HubManagedItem[]> {
  if (!file) return [];
  const pluginsRoot = paths ? await realpath(agentMemoryPluginsDir(paths)).catch(() => null) : null;
  const out: HubManagedItem[] = [];
  for (const item of file.catalogItems) {
    if (localSkillNameError(item.name) || !safeLabel(item.teamId, secret) || !safeLabel(item.itemId, secret) || hasSecret(item.name, secret)) continue;
    let skills: string[] | undefined;
    if (pluginsRoot && item.kind === "plugin") {
      try {
        const pluginReal = await realpath(join(pluginsRoot, item.name));
        if (isStrictlyInside(pluginsRoot, pluginReal) && basename(pluginReal) === item.name && (await stat(pluginReal)).isDirectory()) {
          const contained = await listContainedSkills(pluginReal, join(pluginReal, "skills"));
          skills = contained.map((skill) => skill.name).filter((name) => !localSkillNameError(name) && !hasSecret(name, secret));
        }
      } catch {
        // Missing or unreadable plugin directory leaves skills unset.
      }
    }
    out.push({
      kind: item.kind,
      name: item.name,
      teamId: item.teamId,
      itemId: item.itemId,
      version: item.version,
      ...(skills !== undefined ? { skills } : {}),
    });
  }
  return out;
}

export function createSkillHub(deps: SkillHubDeps) {
  const now = deps.now ?? Date.now;

  async function read(): Promise<SkillHubSnapshot> {
    let credential: Awaited<ReturnType<Store["readCredential"]>>;
    let settings: MachineSettings;
    try {
      [credential, settings] = await Promise.all([deps.store.readCredential(), deps.readSettings()]);
    } catch (error) {
      console.error(`skill hub session failed (${error instanceof Error ? error.name : "unknown"})`);
      return { state: "signed_out" };
    }
    if (!credential || !settings.origin) return { state: "signed_out" };
    const origin = settings.origin;
    if (!credentialMatchesOrigin(origin, credential.origin)) return { state: "signed_out" };
    const expiresAt = Date.parse(credential.expiresAt);
    if (!(expiresAt > now())) return { state: "signed_out" };

    const secret = credential.key;
    const [catalog, usage, managed, mcpFlag, harnesses, teamList] = await Promise.all([
      guard("catalog", () => deps.api.listTeamCatalog(origin, settings.instanceId, secret)),
      guard("usage", () => deps.api.listUsage(origin, settings.instanceId, secret)),
      guard("managed", () => deps.store.readManaged()),
      guard("mcp", () => deps.readMcpEnabled()),
      guard("harnesses", () => deps.detectHarnesses()),
      // Only names a team in a note, so a failure leaves the id to show instead.
      guard("teams", async () => (await deps.api.listTeams?.(origin, settings.instanceId, secret, credential.account.userId)) ?? []),
    ]);
    const teamNames = new Map<string, string>();
    for (const team of teamList.value ?? []) {
      const name = publicText(team.name, secret, 128);
      if (name && safeLabel(team.teamId, secret)) teamNames.set(team.teamId, name);
    }

    const harnessList = (harnesses.value ?? []).filter((id): id is (typeof HUB_HARNESS_ORDER)[number] =>
      (HUB_HARNESS_ORDER as readonly string[]).includes(id),
    );
    const ordered = HUB_HARNESS_ORDER.filter((id) => harnessList.includes(id));
    const username = safeLabel(credential.account.username, secret) ? credential.account.username : "account";
    const email =
      credential.account.email && safeLabel(credential.account.email, secret) ? credential.account.email : undefined;
    const teams = credential.teams.flatMap((team) => {
      if (!safeLabel(team.name, secret)) return [];
      const next: { name: string; role?: string } = { name: team.name };
      if (team.role && safeLabel(team.role, secret)) next.role = team.role;
      return [next];
    });

    const snapshot: SkillHubSnapshot = {
      state: "connected",
      ...(email ? { email } : {}),
      username,
      teams,
      mcpEnabled: mcpFlag.value === true,
      harnesses: ordered,
      catalog: acceptCatalog(catalog.value, secret, teamNames),
      ...(catalog.error ? { catalogError: catalog.error } : {}),
      usage: (usage.value ?? []).flatMap((row) => {
        const event = acceptUsage(row, secret);
        return event ? [event] : [];
      }),
      ...(usage.error ? { usageError: usage.error } : {}),
      managed: await acceptManaged(managed.error ? null : managed.value, secret, deps.paths),
      ...(managed.error ? { managedError: managed.error } : {}),
      ...(managed.value
        ? {
            requested: optedInOf(managed.value, credential.account.userId)
              .filter((row) => !localSkillNameError(row.name) && !hasSecret(row.name, secret) && safeLabel(row.teamId, secret))
              .map(({ teamId, name }) => ({ teamId, name })),
          }
        : {}),
      ...acceptSync(deps.readSyncReport?.(), credential.account.userId, secret),
    };
    return SkillHubSnapshot.parse(snapshot);
  }

  return { read };
}

/** A report from another account, or from before a sign-in, is never shown. */
function acceptSync(
  entry: { userId: string; report: HubSyncReport } | undefined,
  userId: string,
  secret: string,
): { sync?: HubSyncReport } {
  if (!entry || entry.userId !== userId) return {};
  const { report } = entry;
  const valid = (row: { name: string; teamId: string }) =>
    !localSkillNameError(row.name) && !hasSecret(row.name, secret) && safeLabel(row.teamId, secret);
  return {
    sync: {
      listFailed: report.listFailed,
      delivered: report.delivered.filter(valid),
      issues: report.issues.filter(valid),
    },
  };
}

/**
 * The report of one pull: the catalog sync and the link into each tool, named by the team whose copy is
 * installed. A replaced local copy is reported once by the pull that moved it, so the note is carried
 * into later pulls of the same user while that team copy stays installed.
 */
export function buildSyncReport(args: {
  pulled: CatalogSyncResult & { userId: string };
  report: ManagedReport;
  owners: ReadonlyMap<string, string>;
  previous: { userId: string; report: HubSyncReport } | undefined;
}): HubSyncReport {
  const { pulled, report, owners } = args;
  const owned = <T extends { kind: "skill" | "plugin"; name: string }>(row: T): (T & { teamId: string })[] => {
    const teamId = owners.get(`${row.kind}\0${row.name}`);
    return teamId ? [{ ...row, teamId }] : [];
  };
  const carried =
    args.previous?.userId === pulled.userId
      ? args.previous.report.issues.filter((row) => row.code === "replaced_local_copy" && owners.get(`${row.kind}\0${row.name}`) === row.teamId)
      : [];
  const seen = new Set<string>();
  const issues = [
    ...pulled.issues,
    ...report.limitations.flatMap((row) => owned({ kind: "plugin" as const, name: row.name, code: row.code, targetId: row.targetId })),
    ...report.conflicts.flatMap((row) => owned({ kind: row.kind, name: row.item, code: "tool_folder_taken" as const, targetId: row.targetId })),
    ...report.replaced.flatMap((row) => owned({ kind: row.kind, name: row.name, code: "replaced_local_copy" as const, targetId: row.targetId })),
    ...carried,
  ].filter((issue) => {
    const key = `${issue.kind}\0${issue.name}\0${issue.teamId}\0${issue.code}\0${"targetId" in issue ? (issue.targetId ?? "") : ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { listFailed: pulled.listFailed, delivered: report.delivered.flatMap(owned), issues };
}
