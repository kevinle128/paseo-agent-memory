import { realpath, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { InventoryHarnessId, localSkillNameError, relativeSkillPathError } from "../shared/inventory";
import {
  HUB_HARNESS_ORDER,
  SkillHubSnapshot,
  TEAM_REQUEST_ID,
  type HubBranchCode,
  type HubCatalogItem,
  type HubManagedItem,
  type HubRequest,
  type HubRequests,
  type HubSyncReport,
  type HubUsageEvent,
  type HubUsageOutcome,
} from "../shared/skill-hub";
import { credentialMatchesOrigin } from "../shared/view";
import { agentMemoryPluginsDir, type Paths } from "./harness-paths";
import { CatalogRequestRefused, InventoryApiError, UsageListUnsupported, type InventoryApi, type TeamCatalogItemSummary, type TeamCatalogRequestSummary } from "./inventory-api";
import { isStrictlyInside, listContainedSkills } from "./local-tree";
import type { MachineSettings } from "./login-machine";
import type { ManagedReport } from "./managed-home";
import type { MergeOutcome } from "./team-changes";
import { optedInOf, type Store } from "./store";
import type { CatalogSyncResult } from "./team-catalog";
import { readLocalTeamTree } from "./team-local";

export interface SkillHubDeps {
  store: Pick<Store, "readCredential" | "readManaged">;
  readSettings(): Promise<MachineSettings>;
  api: Pick<InventoryApi, "listTeamCatalog" | "listUsage"> & Partial<Pick<InventoryApi, "listTeams" | "listTeamCatalogRequests">>;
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
  // A Panel or Core without the request routes: the screen says the server does not list that data yet.
  if (error instanceof CatalogRequestRefused) return error.reason === "server_outdated" ? "unsupported" : "bad_response";
  if (error instanceof InventoryApiError) return error.kind;
  return "bad_response";
}

async function guard<T>(label: string, fn: () => Promise<T>): Promise<Branch<T>> {
  try {
    return { value: await fn() };
  } catch (error) {
    const code = branchCode(error);
    if (!(error instanceof InventoryApiError) && !(error instanceof UsageListUnsupported) && !(error instanceof CatalogRequestRefused)) {
      console.error(`skill hub ${label} failed (${error instanceof Error ? error.name : "unknown"})`);
    }
    return { value: null, error: code };
  }
}

export function hasSecret(value: string, secret: string): boolean {
  return secret.length > 0 && value.includes(secret);
}

function safeLabel(value: string, secret: string): boolean {
  if (value.length < 1 || value.length > 128) return false;
  if (hasSecret(value, secret)) return false;
  if (/[\p{C}]/u.test(value) || value.includes("/") || value.includes("\\") || value.includes("..")) return false;
  return true;
}

export function publicText(value: string, secret: string, max: number): string {
  if (hasSecret(value, secret)) return "";
  const cleaned = value.replace(/[\p{C}]/gu, "").slice(0, max);
  return hasSecret(cleaned, secret) ? "" : cleaned;
}

function acceptRequest(row: TeamCatalogRequestSummary, secret: string, teamNames: ReadonlyMap<string, string>): HubRequest | null {
  const count = (value: number) => Number.isFinite(value) && value >= 0;
  if (!TEAM_REQUEST_ID.test(row.request_id) || !safeLabel(row.team_id, secret)) return null;
  if (localSkillNameError(row.name) || hasSecret(row.name, secret)) return null;
  if (!count(row.file_count) || !count(row.total_bytes) || !Number.isFinite(row.submitted_at_ms)) return null;
  // The reason is the admin's own text for the member: control characters and the key are stripped like any label.
  const reason = row.status === "rejected" && row.reject_reason ? publicText(row.reject_reason, secret, 1000) : "";
  const note = row.note ? publicText(row.note, secret, 1000) : "";
  const decidedBy = row.decided_by ? publicText(row.decided_by, secret, 128) : "";
  return {
    requestId: row.request_id,
    teamId: row.team_id,
    ...(teamNames.has(row.team_id) ? { teamName: teamNames.get(row.team_id) } : {}),
    name: row.name,
    description: publicText(row.description, secret, 400),
    fileCount: row.file_count,
    totalBytes: row.total_bytes,
    submittedBy: publicText(row.submitted_by, secret, 128),
    submittedAtMs: row.submitted_at_ms,
    status: row.status,
    ...(row.status === "approved" && typeof row.result_version === "number" && Number.isFinite(row.result_version) ? { resultVersion: row.result_version } : {}),
    ...(reason ? { rejectReason: reason } : {}),
    ...(typeof row.base_version === "number" && Number.isFinite(row.base_version) ? { baseVersion: row.base_version } : {}),
    ...(row.content_hash && /^[0-9a-f]{64}$/i.test(row.content_hash) ? { contentHash: row.content_hash.toLowerCase() } : {}),
    ...(note ? { note } : {}),
    ...(decidedBy ? { decidedBy } : {}),
  };
}

function acceptRequests(
  raw: { review: readonly TeamCatalogRequestSummary[]; mine: readonly TeamCatalogRequestSummary[] },
  secret: string,
  teamNames: ReadonlyMap<string, string>,
): HubRequests {
  const take = (rows: readonly TeamCatalogRequestSummary[]) => rows.flatMap((row) => acceptRequest(row, secret, teamNames) ?? []);
  // The queue holds what still waits for a decision, whatever the list sent.
  return { review: take(raw.review).filter((row) => row.status === "pending"), mine: take(raw.mine) };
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
    const note = typeof row.note === "string" ? publicText(row.note, secret, 1000) : "";
    const approvedBy = typeof row.approved_by === "string" ? publicText(row.approved_by, secret, 128) : "";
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
      ...(note ? { note } : {}),
      ...(approvedBy ? { approvedBy } : {}),
    });
  }
  return out;
}

async function acceptManaged(
  file: Awaited<ReturnType<Store["readManaged"]>>,
  secret: string,
  paths?: Paths,
  catalog: readonly TeamCatalogItemSummary[] = [],
): Promise<HubManagedItem[]> {
  if (!file) return [];
  const pluginsRoot = paths ? await realpath(agentMemoryPluginsDir(paths)).catch(() => null) : null;
  const out: HubManagedItem[] = [];
  for (const item of file.catalogItems) {
    if (localSkillNameError(item.name) || !safeLabel(item.teamId, secret) || !safeLabel(item.itemId, secret) || hasSecret(item.name, secret)) continue;
    let skills: string[] | undefined;
    let changed: { hash: string } | undefined;
    let version = item.version;
    if (pluginsRoot && item.kind === "plugin") {
      try {
        const pluginReal = await realpath(join(pluginsRoot, item.name));
        if (isStrictlyInside(pluginsRoot, pluginReal) && basename(pluginReal) === item.name && (await stat(pluginReal)).isDirectory()) {
          const contained = await listContainedSkills(pluginReal, join(pluginReal, "skills"));
          skills = contained.map((skill) => skill.name).filter((name) => !localSkillNameError(name) && !hasSecret(name, secret));
          const local = await readLocalTeamTree(pluginReal, item, process.platform);
          if (local?.changed) {
            // The rule of the sync, which records it a moment later: a copy that equals the server version is that version.
            const equal =
              local.unsendable.length === 0
                ? catalog.find((row) => row.team_id === item.teamId && row.kind === item.kind && row.name === item.name && row.content_hash.toLowerCase() === local.hash)
                : undefined;
            if (equal) version = equal.version;
            else changed = { hash: local.hash };
          }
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
      version,
      ...(skills !== undefined ? { skills } : {}),
      ...(changed ? { local: "changed" as const, localHash: changed.hash, ...(item.held ? { toolsVersion: item.held.version } : {}) } : {}),
      // Both belong to the recorded version.
      ...(version === item.version && item.updatedFrom !== undefined ? { updatedFrom: item.updatedFrom } : {}),
      ...(version === item.version && item.backup !== undefined && !hasSecret(item.backup, secret) ? { backup: item.backup } : {}),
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
    const [catalog, usage, managed, mcpFlag, harnesses, teamList, requests] = await Promise.all([
      guard("catalog", () => deps.api.listTeamCatalog(origin, settings.instanceId, secret)),
      guard("usage", () => deps.api.listUsage(origin, settings.instanceId, secret)),
      guard("managed", () => deps.store.readManaged()),
      guard("mcp", () => deps.readMcpEnabled()),
      guard("harnesses", () => deps.detectHarnesses()),
      // Only names a team in a note, so a failure leaves the id to show instead.
      guard("teams", async () => (await deps.api.listTeams?.(origin, settings.instanceId, secret, credential.account.userId)) ?? []),
      guard("requests", async () => (await deps.api.listTeamCatalogRequests?.(origin, settings.instanceId, secret)) ?? null),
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
      ...(requests.value ? { requests: acceptRequests(requests.value, secret, teamNames) } : {}),
      ...(requests.error ? { requestsError: requests.error } : {}),
      managed: await acceptManaged(managed.error ? null : managed.value, secret, deps.paths, catalog.value ?? []),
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
  const merges = (report.merges ?? []).filter(valid).flatMap(({ paths, backup, ...merge }) => {
    const shown = paths?.filter((path) => !hasSecret(path, secret));
    // A conflict that lost every name would read as one that the app cannot name, which is another thing.
    if (merge.outcome === "conflict" && paths?.length && !shown?.length) return [];
    return [{ ...merge, ...(shown && (shown.length > 0 || merge.outcome === "conflict") ? { paths: shown } : {}), ...(backup && !hasSecret(backup, secret) ? { backup } : {}) }];
  });
  return {
    sync: {
      ...(merges.length > 0 ? { merges } : {}),
      listFailed: report.listFailed,
      delivered: report.delivered.filter(valid),
      // A skill name comes from a server file path, so it passes the same checks as any name shown here.
      issues: report.issues.filter(valid).flatMap((issue) => {
        // The file name comes from what a command printed. One that may not be shown takes the whole cause with it.
        if (issue.cause?.reason === "settings" && !safeLabel(issue.cause.file, secret)) {
          const { cause: _, ...plain } = issue;
          return [plain];
        }
        if (!issue.removedSkills) return [issue];
        const removedSkills = issue.removedSkills.filter((skill) => !localSkillNameError(skill) && !hasSecret(skill, secret));
        return removedSkills.length > 0 ? [{ ...issue, removedSkills }] : [];
      }),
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
  merges?: readonly MergeOutcome[];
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
  // A merged plugin needs no entry: the card reads that from its record.
  const merges = (args.merges ?? []).flatMap((row) => (row.outcome === "merged" ? [] : [row]));
  const merged = new Set((args.merges ?? []).flatMap((row) => (row.outcome === "merged" ? [`${row.teamId}\0${row.name}`] : [])));
  const seen = new Set<string>();
  const issues = [
    // The sync found the removed skills before the merge took them out of the folder.
    ...pulled.issues.filter((row) => row.code !== "removal_held" || !merged.has(`${row.teamId}\0${row.name}`)),
    ...report.limitations.flatMap((row) => owned({ kind: "plugin" as const, name: row.name, code: row.code, targetId: row.targetId, ...(row.cause ? { cause: row.cause } : {}) })),
    ...report.conflicts.flatMap((row) => owned({ kind: row.kind, name: row.item, code: "tool_folder_taken" as const, targetId: row.targetId })),
    ...report.replaced.flatMap((row) => owned({ kind: row.kind, name: row.name, code: "replaced_local_copy" as const, targetId: row.targetId })),
    ...carried,
  ].filter((issue) => {
    const key = `${issue.kind}\0${issue.name}\0${issue.teamId}\0${issue.code}\0${"targetId" in issue ? (issue.targetId ?? "") : ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { listFailed: pulled.listFailed, delivered: report.delivered.flatMap(owned), issues, ...(merges.length > 0 ? { merges } : {}) };
}
