import type { PluginOpenScreenInput } from "@getpaseo/plugin/client";
import {
  isSafeInventoryRow,
} from "./local-skills-view";
import {
  InventoryErrorCode,
  relativeSkillPathError,
  type InventoryHarnessId,
  type InventorySource,
  type LocalInventoryView,
} from "../shared/inventory";
import type { InstalledPlugin } from "../shared/plugins";
import type { CopyView, SkillCopiesState, TeamSkill } from "../shared/skill-copies";
import {
  HUB_HARNESS_ORDER,
  SKILL_HUB_SCREEN_ID,
  type HubBranchCode,
  type HubCatalogItem,
  type HubManagedItem,
  type HubRequest,
  type HubCommandFailure,
  type HubSyncIssueCode,
  type HubSyncMerge,
  type HubSyncReport,
  type HubSyncTarget,
  HubTab,
  type HubUsageEvent,
  type HubUsageOutcome,
  type SkillHubSnapshot,
} from "../shared/skill-hub";
import type { ChangeSet, TeamHistoryVersion } from "../shared/team-changes";
import { divergedFrom, mergedInto, namesakes, type Improvement, type LocalMark, type SyncedFolder, type SyncedFolderKey, type SyncedItem, type SyncedList, type SyncedPeople } from "../shared/skill-synced";

export { SKILL_HUB_SCREEN_ID };
/** The tab bar. The tab `manage` has no address of its own: each of its parts is a screen tab. */
export const HUB_TABS = ["home", "manage", "health"] as const;
export const HUB_PARTS = ["skills", "team"] as const;

export function hubBarTab(tab: HubTab): (typeof HUB_TABS)[number] {
  return tab === "skills" || tab === "team" ? "manage" : tab;
}

/** A skill score needs this many uses. Below that the hub shows "Not enough data". */
export const MIN_USES_FOR_SCORE = 5;
const DAY_MS = 86_400_000;
/** Events this far ahead of the local clock still count. Farther ahead is not this period. */
const CLOCK_SKEW_MS = 60_000;

export type SourceFilter = "all" | "mine" | "external";
export type ScopeFilter = "mine" | "team";
export type PeriodDays = 7 | 30;
export type InboxFilter = "action" | "all";

export function hubTab(value: string | undefined): HubTab {
  // The approvals tab was folded into the team tab: an old route to it lands where the approvals are now.
  if (value === "review") return "team";
  const tab = HubTab.safeParse(value);
  return tab.success ? tab.data : "home";
}

export function skillHubLocation(tab: HubTab = "home"): PluginOpenScreenInput {
  return { screenId: SKILL_HUB_SCREEN_ID, params: { tab } };
}

/**
 * Score = Effectiveness × 100. Effectiveness = completed ÷ uses.
 * The percent is rounded the same way the hub mockup rounds it, then shown with one decimal.
 */
export function scoreFormula(completed: number, uses: number): { pct: number; score: string } {
  const pct = Math.round((completed / uses) * 100);
  return { pct, score: pct.toFixed(1) };
}

export type ScoreView =
  | { kind: "insufficient"; uses: number }
  | { kind: "unscored"; uses: number }
  | { kind: "scored"; uses: number; completed: number; pct: number; score: string };

export function scoreFromCounts(uses: number, completed: number | null): ScoreView {
  if (uses < MIN_USES_FOR_SCORE) return { kind: "insufficient", uses };
  if (completed === null) return { kind: "unscored", uses };
  const formula = scoreFormula(completed, uses);
  return { kind: "scored", uses, completed, pct: formula.pct, score: formula.score };
}

export interface ScoreExplanation {
  calcKey: "hub.scoreCalc" | "hub.notEnough" | "hub.noScore" | "hub.scoreAvg";
  vars?: { completed: number; uses: number; pct: number; score: string } | { uses: number };
}

export function explanationFor(score: ScoreView | "average"): ScoreExplanation {
  if (score === "average") return { calcKey: "hub.scoreAvg" };
  if (score.kind === "insufficient") return { calcKey: "hub.notEnough", vars: { uses: score.uses } };
  if (score.kind === "unscored") return { calcKey: "hub.noScore" };
  return {
    calcKey: "hub.scoreCalc",
    vars: { completed: score.completed, uses: score.uses, pct: score.pct, score: score.score },
  };
}

export function inventoryItems(view: unknown): unknown[] {
  if (Array.isArray(view)) return view;
  if (!view || typeof view !== "object") return [];
  const record = view as Partial<LocalInventoryView>;
  if (record.state === "connected" && Array.isArray(record.items)) return record.items;
  return [];
}

export function inventorySyncedAt(view: unknown): string | null {
  if (!view || typeof view !== "object") return null;
  const record = view as Partial<Extract<LocalInventoryView, { state: "connected" }>> & { state?: string };
  if (record.state !== "connected" || typeof record.syncedAt !== "string") return null;
  return record.syncedAt;
}

export function inventoryOmitted(view: unknown): number {
  if (!view || typeof view !== "object") return 0;
  const record = view as { state?: string; omitted?: unknown };
  return record.state === "connected" && typeof record.omitted === "number" && record.omitted > 0 ? record.omitted : 0;
}

export function inventoryError(view: unknown): InventoryErrorCode | null {
  if (!view || typeof view !== "object") return null;
  const record = view as { state?: string; error?: unknown };
  if (record.state !== "connected") return null;
  const parsed = InventoryErrorCode.safeParse(record.error);
  return parsed.success ? parsed.data : null;
}

function inPeriod(usedAtMs: number | undefined, now: number, days: PeriodDays): boolean {
  if (usedAtMs === undefined || !Number.isFinite(usedAtMs)) return false;
  return usedAtMs >= now - days * DAY_MS && usedAtMs <= now + CLOCK_SKEW_MS;
}

function isTerminal(outcome: HubUsageOutcome | undefined): boolean {
  return outcome === "completed" || outcome === "abandoned";
}

/**
 * `uses` on the card is every in-period event. The score divides only events that already
 * have an outcome, and only after that judged set reaches the minimum and includes a
 * completed or abandoned result.
 */
function scoreEvents(events: readonly HubUsageEvent[]): ScoreView {
  const uses = events.length;
  if (uses < MIN_USES_FOR_SCORE) return { kind: "insufficient", uses };
  const judged = events.filter((event) => event.outcome !== undefined);
  if (judged.length < MIN_USES_FOR_SCORE || !judged.some((event) => isTerminal(event.outcome))) {
    return { kind: "unscored", uses };
  }
  const completed = judged.filter((event) => event.outcome === "completed").length;
  const formula = scoreFormula(completed, judged.length);
  return { kind: "scored", uses: judged.length, completed, pct: formula.pct, score: formula.score };
}

function orderedHarnesses(ids: Iterable<InventoryHarnessId>): InventoryHarnessId[] {
  const present = new Set(ids);
  return HUB_HARNESS_ORDER.filter((id) => present.has(id));
}

export interface SkillCard {
  /** Unique per card. A plugin skill is `<plugin>:<skill>`, so it never merges with a user skill of the same name. */
  key: string;
  /** What the card is called on screen: the skill name, or `<plugin>:<skill>` for a plugin skill. */
  label: string;
  /** The Claude Code plugin this skill belongs to, or null for a skill that is not part of one. */
  plugin: string | null;
  name: string;
  harnesses: InventoryHarnessId[];
  sources: InventorySource[];
  paths: string[];
  uses: number;
  score: ScoreView;
}

export interface RecentUse {
  skillName: string;
  harness?: InventoryHarnessId;
  outcome?: HubUsageOutcome;
  usedAtMs?: number;
}

export interface TeamCard {
  itemId: string;
  teamId: string;
  kind: "skill" | "plugin";
  name: string;
  description: string;
  version: number;
  updatedBy: string;
  updatedAtMs: number;
  /** Version of the copy Agent-Memory installed on this machine, or null when there is none. */
  localVersion: number | null;
  /** Installed on this machine: the card offers Uninstall. Otherwise it offers Install. */
  installed: boolean;
  /** The member asked to install it. Without a copy here, the install did not finish, so the card offers Retry and Cancel. */
  requested: boolean;
  /** `outdated` also covers a failed download: sync keeps the previous copy in place. */
  status: TeamSyncStatus;
  /** Tools the last pull set this item up in. Empty before the first pull or when the item is missing. */
  tools: HubSyncTarget[];
  /** Why the item is missing, behind, or only partly set up, from the last pull. */
  issues: TeamIssue[];
  /** The tools that hold the plugin but do not run the parts of it that start by themselves, in tool order. */
  hooksOff: HubSyncTarget[];
  /** `conflict`: the copy on this machine has changes and the catalog has a newer version. */
  localChange: "none" | "changed" | "conflict";
  /** The version an unchanged copy was updated from, or null. */
  updatedFrom: number | null;
  /** Where the copy that the installed version replaced was saved, or null. */
  backup: string | null;
  /** The note of the request behind the catalog version. */
  note: string;
  /** The newest request of this account for this plugin, in any status. */
  myRequest: HubRequest | null;
  /** Catalog hash of the changed copy on this machine, or null when it is not changed. */
  localHash: string | null;
  /** The team version that the tools run while the copy has changes, or null when the app does not know it. */
  toolsVersion: number | null;
  /** What the last sync says of the merge of the server version into the copy, or null. */
  merge: HubSyncMerge | null;
}

/** A request on an older version than the catalog's: the server refuses its approval, so no admin can take it. */
export function overtaken(request: Pick<HubRequest, "baseVersion">, catalogVersion: number): boolean {
  return request.baseVersion !== undefined && request.baseVersion < catalogVersion;
}

/** What the plugin card says about the edits of the member, with the buttons that go with it. */
export type ChangeCardState =
  | { kind: "local" }
  | { kind: "pending"; request: HubRequest; canUpdate: boolean }
  | { kind: "approved"; version: number }
  | { kind: "rejected"; by: string; reason: string }
  | { kind: "stale"; version: number; request: HubRequest }
  | { kind: "conflict"; version: number }
  /** A pending request on an older version than the catalog's, with no change left on this machine: no admin can approve it. */
  | { kind: "overtaken"; request: HubRequest }
  /** The same request while the changes are on the catalog version, as after a merge: the member can send them again. */
  | { kind: "resend"; version: number; request: HubRequest };

export function changeCardState(card: Pick<TeamCard, "localChange" | "localVersion" | "version" | "myRequest" | "localHash">): ChangeCardState | null {
  const request = card.myRequest;
  const changed = card.localChange !== "none";
  // The server is ahead of a changed copy. After a merge the copy is based on the server version, so this ends.
  const behind = card.localChange === "conflict";
  if (request?.status === "pending") {
    const old = overtaken(request, card.version);
    if (behind && old) return { kind: "stale", version: card.version, request };
    if (!changed && old) return { kind: "overtaken", request };
    if (old) return { kind: "resend", version: card.version, request };
    return { kind: "pending", request, canUpdate: changed && card.localHash !== null && card.localHash !== request.contentHash };
  }
  if (request?.status === "stale" && behind) return { kind: "stale", version: card.version, request };
  if (behind) return { kind: "conflict", version: card.version };
  if (request?.status === "approved" && !changed && request.resultVersion !== undefined && card.localVersion === request.resultVersion) {
    return { kind: "approved", version: request.resultVersion };
  }
  if (request?.status === "rejected" && changed) return { kind: "rejected", by: request.decidedBy ?? "", reason: request.rejectReason ?? "" };
  return card.localChange === "changed" ? { kind: "local" } : null;
}

/** Where the copy that the member replaced is, while the version that replaced it is still the newest. */
export function savedCopy(card: Pick<TeamCard, "backup" | "localVersion" | "version">): string | null {
  return card.localVersion === card.version ? card.backup : null;
}

/** The line on a card whose unchanged copy was updated to the catalog version; it stays until the next version replaces it. */
export function updateNotice(card: Pick<TeamCard, "updatedFrom" | "localVersion" | "version" | "updatedBy" | "updatedAtMs" | "note">) {
  if (card.updatedFrom === null || card.localVersion !== card.version) return null;
  return { version: card.version, by: card.updatedBy, atMs: card.updatedAtMs, note: card.note };
}

/** What an admin reads about the base of a request. `current` is true when no newer version came out since. */
export function reviewBase(request: Pick<HubRequest, "baseVersion">, catalogVersion: number | null) {
  return {
    baseVersion: request.baseVersion ?? null,
    current: request.baseVersion !== undefined && request.baseVersion === catalogVersion,
    nextVersion: (catalogVersion ?? request.baseVersion ?? 0) + 1,
  };
}

/** The skill names in the listed versions, for the history filter. */
export function historySkills(versions: readonly TeamHistoryVersion[]): string[] {
  return [...new Set(versions.flatMap((row) => row.skills))].sort();
}

/** The versions that touch the skill, or all of them with no skill; the order is kept (newest first). */
export function historyRows(versions: readonly TeamHistoryVersion[], skill: string | null): TeamHistoryVersion[] {
  return skill ? versions.filter((row) => row.skills.includes(skill)) : [...versions];
}

/** How a history row counts its files: the first upload, the baseline (no count), or the files that changed. */
export function historyKind(row: Pick<TeamHistoryVersion, "baseline" | "first">): "first" | "baseline" | "files" {
  return row.first ? "first" : row.baseline ? "baseline" : "files";
}

/** `other_team`: another team's item with the same name is the copy on this machine. */
export interface TeamIssue {
  /** With `removal_held`: the skills the newer version removes. */
  removedSkills?: string[];
  code: HubSyncIssueCode | "other_team";
  targetId?: HubSyncTarget;
  /** With a failed claude or codex command: why it failed. */
  cause?: HubCommandFailure;
}


export type TeamSyncStatus = "current" | "outdated" | "missing";

export interface PluginCard {
  name: string;
  version: number;
  synced: true;
}

/** Why a plugin cannot be published from this machine. */
export type PluginBlock = "no_manifest" | "too_large" | "unavailable";

export interface InstalledSkillRow {
  /** Matches `SkillCard.key` when the skill is in the inventory. A row without a card is not selectable. */
  key: string;
  name: string;
  description: string;
  uses: number;
  score: ScoreView;
  hasCard: boolean;
}

export interface InstalledPluginGroup {
  key: string;
  name: string;
  version: string;
  skillCount: number;
  /** A team catalog copy exists, so Agent-Memory installs and updates it. */
  managed: boolean;
  block: PluginBlock | null;
  /** Team that holds a different plugin with this name, so Publish would add a version to that one. */
  otherTeam: string | null;
  skills: InstalledSkillRow[];
}

export interface InstalledPluginsModel {
  /** The groups the search and the source select leave visible. */
  groups: InstalledPluginGroup[];
  /** Every installed plugin, for a button that must not vanish when the search hides its group. */
  all: InstalledPluginGroup[];
  pluginTotal: number;
  skillTotal: number;
  /** The plugin list could not be read, so the groups come from the inventory and cannot be published. */
  error: boolean;
}

export interface HubKpis {
  /** Skills on this machine, or the team's plugins when the scope is the team (`teamNote`). */
  totalSkills: string;
  averageScore: string;
  sessions: string;
  success: string;
  teamNote: boolean;
}

export interface HubScreenModel {
  tab: HubTab;
  loading: boolean;
  loadFailed: boolean;
  signedOut: boolean;
  kpis: HubKpis;
  /** Every card, plugin skills included: KPIs, the top list and the detail dialog read this. */
  cards: SkillCard[];
  /** The cards of My skills: skills that are not part of an installed plugin, after the search and the source select. */
  skills: SkillCard[];
  skillTotal: number;
  installed: InstalledPluginsModel;
  /** Skills left out of the report to Agent-Memory because of its item limit. */
  omittedSkills: number;
  plugins: PluginCard[];
  team: TeamCard[];
  /** The last pull could not list the team catalog. */
  teamPullListFailed: boolean;
  top: SkillCard[];
  recent: RecentUse[];
  connection: {
    connected: boolean;
    email: string | null;
    username: string | null;
    lastSync: string | null;
    harnesses: InventoryHarnessId[];
    tracked: string;
    inventoryError?: InventoryErrorCode;
    usageError?: HubBranchCode;
    catalogError?: HubBranchCode;
  };
  /** Requests that wait for this account to decide, and this account's own uploads to the team. */
  requests: {
    review: HubRequest[];
    mine: HubRequest[];
    /** The count on the managing tab and on its Plugin part. */
    pending: number;
    error?: HubBranchCode;
  };
  healthEmpty: true;
}

export interface HubScreenInput {
  tab: string | undefined;
  inventory: unknown;
  hub: SkillHubSnapshot | undefined;
  hubError: boolean;
  /** Plugins Claude Code installed. Undefined until the list is read. */
  installedPlugins?: readonly InstalledPlugin[];
  /** The installed plugin list failed to load. */
  installedError?: boolean;
  now: number;
  periodDays: PeriodDays;
  scope: ScopeFilter;
  skillQuery: string;
  sourceFilter: SourceFilter;
  teamQuery: string;
}

const DASH = "—";

function matchesSource(sources: readonly InventorySource[], filter: SourceFilter): boolean {
  if (filter === "all") return true;
  if (filter === "mine") return sources.some((source) => source === "user" || source === "project");
  return sources.includes("third_party_plugin");
}

function matchesQuery(card: SkillCard, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  if (card.name.toLowerCase().includes(needle)) return true;
  return card.paths.some((path) => path.toLowerCase().includes(needle));
}

const PLUGIN_SKILL_PATH = /^([^/]+)\/skills\/([^/]+)\/SKILL\.md$/;

/**
 * The plugin and skill an inventory row belongs to. A row counts when it was scanned in a Claude Code
 * plugin, or when a copy that Agent-Memory installed sits at the path of a plugin that is the same
 * plugin as the one Claude Code installed (`foldNames`), so a plugin held in both places is one group.
 */
function pluginSkillOf(
  row: { root_kind: string; relative_path: string },
  foldNames: ReadonlySet<string>,
): { plugin: string; skill: string } | null {
  const match = PLUGIN_SKILL_PATH.exec(row.relative_path);
  if (!match) return null;
  if (row.root_kind !== "claude_plugin" && !foldNames.has(match[1]!)) return null;
  return { plugin: match[1]!, skill: match[2]! };
}

/**
 * Usage events of one card. A user skill's path is always `<name>/SKILL.md` (or under a workspace), so
 * an event at a plugin skill path is a use of that plugin skill, whether or not this machine has the
 * plugin. A card keeps the events at its own paths, which covers a managed copy that is not folded.
 */
function eventsFor(card: Pick<SkillCard, "name" | "plugin" | "paths">, usage: readonly HubUsageEvent[]): HubUsageEvent[] {
  return usage.filter((event) => {
    if (event.skillName !== card.name) return false;
    if (card.plugin !== null) return event.relativePath !== undefined && card.paths.includes(event.relativePath);
    if (event.relativePath === undefined || card.paths.includes(event.relativePath)) return true;
    return !PLUGIN_SKILL_PATH.test(event.relativePath);
  });
}

export function buildSkillCards(
  inventory: unknown,
  usage: readonly HubUsageEvent[],
  now: number,
  periodDays: PeriodDays,
  usageAvailable = true,
  foldNames: ReadonlySet<string> = new Set(),
): SkillCard[] {
  const grouped = new Map<
    string,
    { name: string; plugin: string | null; harnesses: Set<InventoryHarnessId>; sources: Set<InventorySource>; paths: Set<string> }
  >();
  for (const row of inventoryItems(inventory)) {
    if (!isSafeInventoryRow(row)) continue;
    const inPlugin = pluginSkillOf(row, foldNames);
    const key = inPlugin ? `${inPlugin.plugin}:${inPlugin.skill}` : row.name;
    const current = grouped.get(key) ?? {
      name: row.name,
      plugin: inPlugin?.plugin ?? null,
      harnesses: new Set<InventoryHarnessId>(),
      sources: new Set<InventorySource>(),
      paths: new Set<string>(),
    };
    current.harnesses.add(row.harness);
    current.sources.add(row.source);
    current.paths.add(row.relative_path);
    grouped.set(key, current);
  }
  const inPeriodUsage = usageAvailable ? usage.filter((event) => inPeriod(event.usedAtMs, now, periodDays)) : [];
  const cards: SkillCard[] = [];
  for (const [key, group] of grouped) {
    const card = { name: group.name, plugin: group.plugin, paths: [...group.paths].sort() };
    const events = eventsFor(card, inPeriodUsage);
    cards.push({
      key,
      label: key,
      plugin: group.plugin,
      name: group.name,
      harnesses: orderedHarnesses(group.harnesses),
      sources: [...group.sources],
      paths: card.paths,
      uses: events.length,
      score: usageAvailable ? scoreEvents(events) : { kind: "unscored", uses: 0 },
    });
  }
  return cards.sort((a, b) => a.key.localeCompare(b.key));
}

export function filterSkillCards(cards: readonly SkillCard[], query: string, source: SourceFilter): SkillCard[] {
  return cards.filter((card) => matchesSource(card.sources, source) && matchesQuery(card, query));
}

function averageScore(cards: readonly SkillCard[]): string {
  const scored = cards.flatMap((card) => (card.score.kind === "scored" ? [Number(card.score.score)] : []));
  if (scored.length === 0) return DASH;
  const mean = scored.reduce((sum, value) => sum + value, 0) / scored.length;
  return mean.toFixed(1);
}

function sessionStats(usage: readonly HubUsageEvent[], now: number, periodDays: PeriodDays): { sessions: string; success: string } {
  const events = usage.filter((event) => inPeriod(event.usedAtMs, now, periodDays));
  if (events.length === 0) return { sessions: "0", success: DASH };
  const judged = events.filter((event) => event.outcome !== undefined);
  if (!judged.some((event) => isTerminal(event.outcome))) return { sessions: String(events.length), success: DASH };
  const completed = judged.filter((event) => event.outcome === "completed").length;
  return { sessions: String(events.length), success: `${((completed / judged.length) * 100).toFixed(1)}%` };
}

function visibleUsage(events: readonly HubUsageEvent[]): HubUsageEvent[] {
  return events.filter((event) => !event.relativePath || relativeSkillPathError(event.relativePath) === null);
}

function localTeamEntry(item: HubCatalogItem, managed: readonly HubManagedItem[]): HubManagedItem | undefined {
  return managed.find(
    (row) =>
      row.kind === item.kind &&
      row.name === item.name &&
      row.teamId === item.teamId &&
      (row.itemId === undefined || row.itemId === item.itemId),
  );
}

function teamSyncStatus(serverVersion: number, localVersion: number | null): TeamSyncStatus {
  if (localVersion === null) return "missing";
  return localVersion !== serverVersion ? "outdated" : "current";
}

function newestRequest(mine: readonly HubRequest[] | undefined, item: HubCatalogItem): HubRequest | null {
  let newest: HubRequest | null = null;
  for (const row of mine ?? []) {
    if (row.teamId === item.teamId && row.name === item.name && (!newest || row.submittedAtMs > newest.submittedAtMs)) newest = row;
  }
  return newest;
}

function sameItem(row: { kind: string; name: string; teamId: string }, item: HubCatalogItem): boolean {
  return row.kind === item.kind && row.name === item.name && row.teamId === item.teamId;
}

function teamIssues(
  item: HubCatalogItem,
  status: TeamSyncStatus,
  managed: readonly HubManagedItem[],
  sync: HubSyncReport | undefined,
): TeamIssue[] {
  const seen = new Set<string>();
  const issues: TeamIssue[] = [];
  for (const issue of sync?.issues ?? []) {
    if (!sameItem(issue, item)) continue;
    if (status === "missing" && issue.targetId !== undefined) continue;
    const key = `${issue.code}\0${issue.targetId ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    issues.push({ code: issue.code, ...(issue.targetId ? { targetId: issue.targetId } : {}), ...(issue.removedSkills ? { removedSkills: issue.removedSkills } : {}), ...(issue.cause ? { cause: issue.cause } : {}) });
  }
  if (managed.some((row) => row.kind === item.kind && row.name === item.name && row.teamId !== item.teamId)) {
    issues.push({ code: "other_team" });
  }
  return issues;
}

function teamTools(item: HubCatalogItem, status: TeamSyncStatus, sync: HubSyncReport | undefined): HubSyncTarget[] {
  if (status === "missing" || !sync) return [];
  const targets = new Set(sync.delivered.filter((row) => sameItem(row, item)).map((row) => row.targetId));
  return HUB_HARNESS_ORDER.filter((id): id is HubSyncTarget => (targets as Set<string>).has(id));
}

function isConnectedInventory(view: unknown): boolean {
  if (Array.isArray(view)) return true;
  if (!view || typeof view !== "object") return false;
  return (view as { state?: unknown }).state === "connected";
}

/** A plugin on this machine, from the installed list or, while that list is missing, from the inventory. */
interface LocalPlugin {
  key: string;
  name: string;
  version: string;
  skillCount: number;
  block: PluginBlock | null;
  skills: { name: string; description: string }[];
}

function localPlugins(installed: readonly InstalledPlugin[] | undefined, inventory: unknown): LocalPlugin[] {
  if (installed) {
    return installed.map((plugin) => ({
      key: plugin.key,
      name: plugin.name,
      version: plugin.version,
      skillCount: plugin.skillCount,
      block: !plugin.hasManifest ? "no_manifest" : plugin.tooLarge ? "too_large" : null,
      skills: plugin.skills,
    }));
  }
  // The list is loading or failed: what the scan already reported still shows, but it cannot be published.
  const byPlugin = new Map<string, Set<string>>();
  for (const row of inventoryItems(inventory)) {
    if (!isSafeInventoryRow(row) || row.root_kind !== "claude_plugin") continue;
    const match = PLUGIN_SKILL_PATH.exec(row.relative_path);
    if (match) byPlugin.set(match[1]!, (byPlugin.get(match[1]!) ?? new Set()).add(match[2]!));
  }
  return [...byPlugin].map(([name, skills]) => ({
    key: name,
    name,
    version: "",
    skillCount: skills.size,
    block: "unavailable" as const,
    skills: [...skills].sort().map((skill) => ({ name: skill, description: "" })),
  }));
}

interface TeamState {
  managed: boolean;
  otherTeam: string | null;
}

/**
 * Whether the team holds this very plugin. A name alone does not say so: another plugin can share it.
 * It is the same plugin when the copy Agent-Memory installed here has exactly the skills of the local
 * one. With no copy here to compare, or a copy with no skills, the plugin is not treated as managed.
 */
function teamState(
  plugin: LocalPlugin,
  inventory: unknown,
  hub: Extract<SkillHubSnapshot, { state: "connected" }> | null,
): TeamState {
  if (!hub) return { managed: false, otherTeam: null };
  const teamNames = new Map(hub.catalog.flatMap((item) => (item.teamName ? [[item.teamId, item.teamName] as const] : [])));
  const holders = [
    ...hub.catalog.filter((item) => item.kind === "plugin" && item.name === plugin.name).map((item) => item.teamId),
    ...hub.managed.filter((item) => item.kind === "plugin" && item.name === plugin.name).map((item) => item.teamId),
  ];
  if (holders.length === 0) return { managed: false, otherTeam: null };
  const copy = new Set<string>();
  let hasManagedSkills = false;
  for (const item of hub.managed) {
    if (item.kind === "plugin" && item.name === plugin.name && item.skills !== undefined) {
      hasManagedSkills = true;
      for (const skill of item.skills) copy.add(skill);
    }
  }
  if (!hasManagedSkills) {
    for (const row of inventoryItems(inventory)) {
      if (!isSafeInventoryRow(row) || row.root_kind === "claude_plugin") continue;
      const match = PLUGIN_SKILL_PATH.exec(row.relative_path);
      if (match?.[1] === plugin.name) copy.add(match[2]!);
    }
  }
  const local = new Set(plugin.skills.map((skill) => skill.name));
  // Two plugins with no skills at all are not shown to be the same plugin, so an empty copy never counts.
  const same = copy.size > 0 && copy.size === local.size && [...local].every((name) => copy.has(name));
  if (same) return { managed: true, otherTeam: null };
  return { managed: false, otherTeam: teamNames.get(holders[0]!) ?? holders[0]! };
}

function buildInstalledGroups(
  plugins: readonly LocalPlugin[],
  states: ReadonlyMap<string, TeamState>,
  cards: readonly SkillCard[],
): InstalledPluginGroup[] {
  const byKey = new Map(cards.filter((card) => card.plugin !== null).map((card) => [card.key, card]));
  return plugins
    .map((plugin) => ({
      key: plugin.key,
      name: plugin.name,
      version: plugin.version,
      skillCount: plugin.skillCount,
      managed: states.get(plugin.name)?.managed ?? false,
      otherTeam: states.get(plugin.name)?.otherTeam ?? null,
      block: plugin.block,
      skills: plugin.skills.map((skill) => {
        const key = `${plugin.name}:${skill.name}`;
        const card = byKey.get(key);
        return {
          key,
          name: skill.name,
          description: skill.description,
          uses: card?.uses ?? 0,
          score: card?.score ?? ({ kind: "insufficient", uses: 0 } as const),
          hasCard: card !== undefined,
        };
      }),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** A plugin shows when its name matches, or one of its skills does; a name match keeps all its skills. */
function filterInstalledGroups(groups: readonly InstalledPluginGroup[], query: string, source: SourceFilter): InstalledPluginGroup[] {
  if (source === "mine") return [];
  const needle = query.trim().toLowerCase();
  if (!needle) return [...groups];
  return groups.flatMap((group) => {
    if (group.name.toLowerCase().includes(needle)) return [group];
    const skills = group.skills.filter((skill) => skill.name.toLowerCase().includes(needle) || skill.description.toLowerCase().includes(needle));
    return skills.length > 0 ? [{ ...group, skills }] : [];
  });
}

export function buildHubScreen(input: HubScreenInput): HubScreenModel {
  const tab = hubTab(input.tab);
  const hub = input.hub?.state === "connected" ? input.hub : null;
  const effectiveInventory = hub ? input.inventory : undefined;
  const invErr = inventoryError(effectiveInventory);
  const invReady = isConnectedInventory(effectiveInventory) && !invErr;
  const usageAvailable = Boolean(hub && !hub.usageError);
  const usage = hub ? visibleUsage(hub.usage) : [];
  const local = hub ? localPlugins(input.installedPlugins, effectiveInventory) : [];
  const states = new Map(local.map((plugin) => [plugin.name, teamState(plugin, effectiveInventory, hub)] as const));
  const foldNames = new Set(local.filter((plugin) => states.get(plugin.name)?.managed).map((plugin) => plugin.name));
  const cards = buildSkillCards(effectiveInventory, usage, input.now, input.periodDays, usageAvailable, foldNames);
  const skills = filterSkillCards(cards.filter((card) => card.plugin === null), input.skillQuery, input.sourceFilter);
  const allGroups = buildInstalledGroups(local, states, cards);
  const groups = filterInstalledGroups(allGroups, input.skillQuery, input.sourceFilter);
  const stats = usageAvailable ? sessionStats(usage, input.now, input.periodDays) : { sessions: DASH, success: DASH };
  // The team catalog holds plugins only; a skill item from an older server is not shown or counted.
  const catalog = hub ? hub.catalog.filter((item) => item.kind === "plugin") : [];
  const managed = hub ? hub.managed : [];
  const sync = hub ? hub.sync : undefined;
  const kpis: HubKpis =
    input.scope === "team"
      ? {
          totalSkills: hub && !hub.catalogError ? String(catalog.length) : DASH,
          averageScore: DASH,
          sessions: DASH,
          success: DASH,
          teamNote: true,
        }
      : {
          totalSkills: hub && invReady ? String(cards.length) : DASH,
          averageScore: usageAvailable ? averageScore(cards) : DASH,
          sessions: stats.sessions,
          success: stats.success,
          teamNote: false,
        };
  const needle = input.teamQuery.trim().toLowerCase();
  const team = catalog
    .filter((item) => {
      if (!needle) return true;
      return item.name.toLowerCase().includes(needle) || item.description.toLowerCase().includes(needle);
    })
    .map((item) => {
      const entry = localTeamEntry(item, managed);
      const localVersion = entry ? entry.version : null;
      const status = teamSyncStatus(item.version, localVersion);
      const issues = teamIssues(item, status, managed, sync);
      const tools = teamTools(item, status, sync);
      const requested = hub?.requested?.some((row) => row.teamId === item.teamId && row.name === item.name) ?? false;
      // A folder with no tool that took it, and a reported problem, is a failed install: it needs Retry and Cancel.
      // A held copy is installed, so the notice about it is not a failed install.
      const failedInTools =
        requested && sync !== undefined && tools.length === 0 && issues.some((issue) => issue.code !== "replaced_local_copy" && issue.code !== "other_team" && issue.code !== "removal_held");
      return {
        itemId: item.itemId,
        teamId: item.teamId,
        kind: item.kind,
        name: item.name,
        description: item.description,
        version: item.version,
        updatedBy: item.updatedBy,
        updatedAtMs: item.updatedAtMs,
        localVersion,
        installed: localVersion !== null && !failedInTools,
        requested,
        status,
        tools,
        issues,
        hooksOff: HUB_HARNESS_ORDER.filter((id): id is HubSyncTarget => issues.some((issue) => issue.code === "plugin_hooks_off" && issue.targetId === id)),
        localChange: entry?.local !== "changed" ? ("none" as const) : item.version > entry.version ? ("conflict" as const) : ("changed" as const),
        updatedFrom: entry?.updatedFrom ?? null,
        backup: entry?.backup ?? null,
        note: item.note ?? "",
        myRequest: newestRequest(hub?.requests?.mine, item),
        localHash: entry?.local === "changed" ? (entry.localHash ?? null) : null,
        toolsVersion: entry?.toolsVersion ?? null,
        merge: sync?.merges?.find((row) => row.teamId === item.teamId && row.name === item.name && row.version === item.version) ?? null,
      };
    });
  // A managed plugin that Claude Code also installed is one group in the installed section, not two.
  const plugins: PluginCard[] = managed
    .filter((item) => item.kind === "plugin" && !foldNames.has(item.name))
    .map((item) => ({ name: item.name, version: item.version, synced: true as const }));
  const top = [...cards].sort((a, b) => {
    const as = a.score.kind === "scored" ? Number(a.score.score) : -1;
    const bs = b.score.kind === "scored" ? Number(b.score.score) : -1;
    if (as !== bs) return bs - as;
    return b.uses - a.uses;
  }).slice(0, 4);
  const recent = usage
    .filter((event) => inPeriod(event.usedAtMs, input.now, input.periodDays))
    .sort((a, b) => (b.usedAtMs ?? 0) - (a.usedAtMs ?? 0))
    .slice(0, 6)
    .map((event) => ({
      skillName: event.skillName,
      ...(event.harness ? { harness: event.harness } : {}),
      ...(event.outcome ? { outcome: event.outcome } : {}),
      ...(event.usedAtMs !== undefined ? { usedAtMs: event.usedAtMs } : {}),
    }));
  const tracked = hub && invReady ? String(cards.length) : DASH;
  return {
    tab,
    loading: input.hub === undefined && !input.hubError,
    loadFailed: input.hubError,
    signedOut: input.hub?.state === "signed_out",
    kpis,
    cards,
    skills,
    skillTotal: skills.length,
    installed: {
      groups,
      all: allGroups,
      pluginTotal: groups.length,
      skillTotal: groups.reduce((sum, group) => sum + group.skills.length, 0),
      error: Boolean(hub && input.installedError && input.installedPlugins === undefined),
    },
    omittedSkills: inventoryOmitted(effectiveInventory),
    plugins,
    team,
    teamPullListFailed: sync?.listFailed === true,
    top: input.scope === "team" ? [] : top,
    recent: input.scope === "team" || !usageAvailable ? [] : recent,
    connection: {
      connected: hub !== null,
      email: hub?.email ?? null,
      username: hub?.username ?? null,
      lastSync: inventorySyncedAt(effectiveInventory),
      harnesses: hub ? orderedHarnesses(hub.harnesses) : [],
      tracked,
      ...(invErr ? { inventoryError: invErr } : {}),
      ...(hub?.usageError ? { usageError: hub.usageError } : {}),
      ...(hub?.catalogError ? { catalogError: hub.catalogError } : {}),
    },
    requests: {
      review: hub?.requests?.review ?? [],
      mine: hub?.requests?.mine ?? [],
      pending: hub?.requests?.review.length ?? 0,
      ...(hub?.requestsError ? { error: hub.requestsError } : {}),
    },
    healthEmpty: true,
  };
}

/** A waiting suggestion with what the screens need to draw it and to offer "Duyệt". */
export interface ImprovementTarget {
  teamId: string;
  improvement: Improvement;
  /** The person who is signed in owns the copy, so the dialog has the two buttons. */
  canDecide: boolean;
  /** The tools whose folder on this machine has the version of the suggestion: what "Duyệt" writes. */
  tools: string[];
  /** A machine that has that version, when this one does not; null when no machine is known to have it. */
  elsewhere: SyncedMachine | null;
}

export interface ImprovementCard {
  key: string;
  /** The skill, as each card of a synced copy names it. */
  name: string;
  target: ImprovementTarget;
}

export function improvementTarget(teamId: string, improvement: Improvement, items: readonly SyncedItem[], machineId: string, own: boolean): ImprovementTarget {
  const folders = (items.find((item) => item.skill_id === improvement.skill_id)?.folders ?? []).filter(
    (folder) => folder.present && folder.synced_version === improvement.base_version,
  );
  const tools = [...new Set(folders.filter((folder) => folder.machine_id === machineId).map((folder) => folder.harness))];
  const away = tools.length === 0 ? folders.find((folder) => folder.machine_id !== machineId) : undefined;
  return { teamId, improvement, canDecide: own && improvement.can_decide, tools, elsewhere: away ? machineOf(away, machineId) : null };
}

/**
 * The suggestion comes from a correction by the person: few sessions, and a shown use with one. The counts alone do not
 * say it, because a deleted session lowers them.
 */
export const fromCorrection = ({ numbers, uses }: Improvement) => numbers.sessions < 3 && uses.some((use) => use.corrected);

/** How many lines of SKILL.md change: one changed line is one removed and one added. */
export const changedLines = ({ totals }: ChangeSet) => Math.max(totals.added, totals.removed);

export type InboxEntry =
  | { kind: "choice" | "arrived" | "waiting" | "failed"; key: string; at: number; copy: CopyView }
  | { kind: "given"; key: string; at: number; given: SkillCopiesState["given"][number] }
  /** A team plugin whose removed skills stay here because of the member's edits. */
  | { kind: "removal_held"; key: string; plugin: string; skills: string[] }
  /** An admin removed the server copy of a skill of the person. */
  | ({ kind: "sync_stopped" } & RemovedCopyCard)
  /** Two different skills of the person have one name. */
  | ({ kind: "same_name" } & SameNameCard)
  /** A merge made a new version of a skill that this machine still has an older one of. */
  | ({ kind: "merged" } & MergedCard)
  /** The system suggests a change of a personal skill. */
  | ({ kind: "improvement" } & ImprovementCard);

/**
 * "Needs action" holds the cards of the synced copies (removed by an admin, two skills of one name), the held removals of
 * the last sync and the arrivals that wait for a choice; "All" adds what only informs. The first two are the state now,
 * so they come first; the rest is newest first.
 */
export function inboxMessages(filter: InboxFilter, state: SkillCopiesState | undefined, sync?: HubSyncReport, synced: readonly SyncedCard[] = []): InboxEntry[] {
  const held: InboxEntry[] = [
    ...synced.map((card) => {
      if ("target" in card) return { kind: "improvement" as const, ...card };
      return "pair" in card ? { kind: "same_name" as const, ...card } : "version" in card ? { kind: "merged" as const, ...card } : { kind: "sync_stopped" as const, ...card };
    }),
    ...(sync?.issues ?? []).flatMap((issue) =>
      issue.removedSkills ? [{ kind: "removal_held" as const, key: `removal_held:${issue.teamId}:${issue.name}`, plugin: issue.name, skills: issue.removedSkills }] : [],
    ),
  ];
  if (!state) return held;
  const entries: Extract<InboxEntry, { at: number }>[] = [];
  for (const copy of state.copies) {
    if (copy.status === "kept_existing" || copy.status === "cancelled") continue;
    const kind = copy.needsChoice ? "choice" : copy.status === "installed" ? "arrived" : copy.status === "failed" ? "failed" : "waiting";
    if (filter === "action" && kind !== "choice") continue;
    entries.push({ kind, key: copy.copyId, at: copy.at, copy });
  }
  if (filter === "all") {
    for (const given of state.given) entries.push({ kind: "given", key: `given:${given.copyId}`, at: given.at, given });
  }
  return [...held, ...entries.sort((left, right) => right.at - left.at)];
}

/**
 * Opening the Inbox marks arrivals as seen, so it opens on everything while one is unseen. Else it opens on what
 * needs a choice, and with nothing to choose on everything.
 */
export function startingInboxFilter(state: SkillCopiesState | undefined): InboxFilter {
  if (!state) return "action";
  if (state.copies.some((copy) => copy.unseen)) return "all";
  if (state.copies.some((copy) => copy.needsChoice)) return "action";
  return inboxMessages("all", state).length > 0 ? "all" : "action";
}

/** The Skill Hub with the Inbox open. The stamp makes a second press open it again. */
export function skillInboxLocation(stamp: number = Date.now()): PluginOpenScreenInput {
  return { screenId: SKILL_HUB_SCREEN_ID, params: { tab: "home", inbox: String(stamp) } };
}

export const isOpenCopy = (copy: CopyView): boolean => copy.status === "waiting" || copy.status === "ready";

const COPY_REASONS = [
  "not_found",
  "too_large",
  "too_many_files",
  "secret_found",
  "unreadable",
  "not_a_skill",
  "case_collision",
  "bad_package",
  "install_failed",
  "expired",
] as const;

export function copyReasonKey(reason: string | null): `copies.reason.${(typeof COPY_REASONS)[number] | "other"}` {
  const known = COPY_REASONS.find((item) => item === reason);
  return `copies.reason.${known ?? "other"}`;
}

export interface TeamSkillOwner {
  inventoryId: number;
  name: string;
  online: boolean;
}

/** One SKILL.md hash of a name, with the people who have it. The first owner is the one a copy asks. */
export interface TeamSkillVersion {
  hash: string;
  owners: TeamSkillOwner[];
}

export interface TeamSkillRow {
  name: string;
  versions: TeamSkillVersion[];
  people: number;
}

/** A version is named after the owner that is asked; a number tells two of one owner apart. */
export function versionTitles(versions: readonly TeamSkillVersion[]): { name: string; again: string }[] {
  const seen = new Map<string, number>();
  return versions.map((version) => {
    const name = version.owners[0]?.name ?? "";
    const count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    return { name, again: count > 1 ? ` (${count})` : "" };
  });
}

/** One row per name. An online owner comes first, then the newest report. */
export function teamSkillRows(skills: readonly TeamSkill[], query: string): TeamSkillRow[] {
  const needle = query.trim().toLowerCase();
  const ordered = [...skills]
    .filter((skill) => skill.name.toLowerCase().includes(needle))
    .sort((left, right) => Number(right.online) - Number(left.online) || right.reported_at_ms - left.reported_at_ms);
  const rows = new Map<string, TeamSkillRow & { ids: Set<string> }>();
  for (const skill of ordered) {
    let row = rows.get(skill.name);
    if (!row) rows.set(skill.name, (row = { name: skill.name, versions: [], people: 0, ids: new Set() }));
    let version = row.versions.find((item) => item.hash === skill.content_hash);
    if (!version) row.versions.push((version = { hash: skill.content_hash, owners: [] }));
    version.owners.push({ inventoryId: skill.inventory_id, name: skill.owner_name, online: skill.online });
    row.ids.add(skill.owner_user_id);
  }
  return [...rows.values()]
    .map(({ ids, ...row }) => ({ ...row, people: ids.size }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

export function skillHistory(
  hub: SkillHubSnapshot | undefined,
  card: Pick<SkillCard, "name" | "plugin" | "paths"> | null,
  now: number,
  periodDays: PeriodDays,
): RecentUse[] {
  if (hub?.state !== "connected" || card === null) return [];
  return eventsFor(card, visibleUsage(hub.usage).filter((event) => inPeriod(event.usedAtMs, now, periodDays)))
    .sort((a, b) => (b.usedAtMs ?? 0) - (a.usedAtMs ?? 0))
    .map((event) => ({
      skillName: event.skillName,
      ...(event.harness ? { harness: event.harness } : {}),
      ...(event.outcome ? { outcome: event.outcome } : {}),
      ...(event.usedAtMs !== undefined ? { usedAtMs: event.usedAtMs } : {}),
    }));
}

/** The folder of a skill: the part of its path before `SKILL.md`. */
function folderName(relativePath: string): string | null {
  const parts = relativePath.split("/").filter(Boolean);
  if (parts.at(-1) === "SKILL.md") parts.pop();
  return parts.at(-1) ?? null;
}

export type SyncedMachine = { id: string; name: string | null; own: boolean };

/** Another copy of the same name that shares no content with a copy, and the machine that feeds it. */
type Namesake = { name: string; machine: SyncedMachine };

export type SyncedState =
  | { kind: "stopped" | "gone" | "waiting" | "diverged" | "same" }
  | { kind: "reason"; code: NonNullable<SyncedFolder["reason"]>["code"]; path: string | null }
  | ({ kind: "sameName" } & Namesake)
  | { kind: "old"; n: number };

/** One skill on one machine, or a copy that no folder feeds. */
export interface SyncedRow {
  key: string;
  skillId: string | null;
  /** Null: a removed copy with no folder, so no name is left. */
  name: string | null;
  machine: SyncedMachine | null;
  harness: string | null;
  server: { kind: "version"; n: number; at: number | null } | { kind: "none" } | { kind: "removed" };
  state: SyncedState;
  action: "stop" | "allow" | null;
  /** What the owner can compare from this row; null for a state with nothing to compare. */
  pair: ComparePair | null;
  /** What a pull of the newest version would replace; only on a row of this machine that is behind. */
  pull: PullTarget | null;
}

/** One folder of this machine and the version that a pull puts in it. */
export interface PullTarget {
  skillId: string;
  name: string;
  version: number;
  /** The version that the folder has now. */
  current: number;
  folder: SyncedFolderKey;
  /** The folder as a person finds it. */
  path: string;
}

const machineOf = (folder: SyncedFolder, machineId: string): SyncedMachine => ({
  id: folder.machine_id,
  name: folder.machine_name || null,
  own: folder.machine_id === machineId,
});

type MachineLabel = (machine: SyncedMachine) => string;

/** This machine first, then by the label of the machine; the id keeps two machines of one label apart. */
const machineOrder = (label: MachineLabel) => (left: SyncedMachine, right: SyncedMachine) =>
  Number(right.own) - Number(left.own) || label(left).localeCompare(label(right)) || left.id.localeCompare(right.id);

function namesakeOf(item: SyncedItem, items: readonly SyncedItem[], machineId: string, label: MachineLabel): Namesake | null {
  const other = namesakes(item, items)[0];
  if (!other) return null;
  const machines = other.folders.map((folder) => machineOf(folder, machineId)).sort(machineOrder(label));
  return { name: item.name!, machine: machines[0]! };
}

/** One side of a compare: a version of a synced copy, and the machine and tool that have it. */
export interface CompareSide {
  skillId: string;
  version: number;
  machine: SyncedMachine;
  harness: string;
  /** When this version was synced; null when no folder tells. */
  at: number | null;
  /** When version 1 of the copy was made; only for two skills of one name. */
  firstAt: number | null;
}

/** What the user renames: the folder of the copy that was sent later. */
export interface RenameSteps {
  machine: SyncedMachine;
  harness: string;
  name: string;
  newName: string;
  from: string;
  to: string;
  /** The real folder of this machine, the default folder of another machine, or a folder inside a project. */
  place: "this" | "default" | "project";
}

export type ComparePair =
  | {
      kind: "names";
      name: string;
      left: CompareSide;
      /** The later copy when `laterKnown`. */
      right: CompareSide;
      laterKnown: boolean;
      suggested: string | null;
      /** Null when the later copy is not known, or when its folder cannot be named. */
      rename: RenameSteps | null;
    }
  /** Two versions of one copy that two machines changed, the lower version on the left. */
  | { kind: "diverged"; name: string; left: CompareSide; right: CompareSide };

const PROJECT_SKILLS: Readonly<Record<string, string>> = { claude_project: ".claude/skills", codex_project: ".agents/skills", cursor_project: ".cursor/skills" };

/** The name of a machine, else the first characters of its id. */
export const shortMachineName = (machine: SyncedMachine) => machine.name ?? machine.id.slice(0, 6);

const byMachineName = machineOrder((machine) => machine.name ?? machine.id);

/** When a folder took the head of a copy; null when no folder has it. */
const headSyncedAt = (item: SyncedItem) => item.folders.find((folder) => folder.synced_version === item.version)?.synced_at_ms ?? null;

/** The head of a copy, on the first machine that still has a folder of it. */
function copySide(item: SyncedItem, machineId: string): { side: CompareSide; folder: SyncedFolder } | null {
  const [first] = item.folders
    .filter((folder) => folder.present)
    .map((folder) => ({ folder, machine: machineOf(folder, machineId) }))
    .sort((left, right) => byMachineName(left.machine, right.machine));
  if (!first || item.skill_id === null || item.version === null) return null;
  const at = headSyncedAt(item);
  const side = { skillId: item.skill_id, version: item.version, machine: first.machine, harness: first.folder.harness, at, firstAt: item.first_at_ms ?? null };
  return { side, folder: first.folder };
}

/** A machine name as a part of a skill name, which holds only a to z, digits and hyphens: accents go, letters stay. */
const nameSlug = (machine: string) => machine.toLowerCase().normalize("NFD").replaceAll("đ", "d").replace(/[^a-z0-9]/g, "");

function renameSteps(name: string, newName: string, folder: SyncedFolder, machine: SyncedMachine): RenameSteps | null {
  const directory = folderName(folder.relative_path);
  const project = PROJECT_SKILLS[folder.root_kind];
  const from = project ? `${project}/${directory}` : folder.skill_dir;
  if (!directory || !from) return null;
  const place = project ? "project" : machine.own ? "this" : "default";
  return { machine, harness: folder.harness, name, newName, from, to: `${from.slice(0, -directory.length)}${newName}`, place };
}

/** Two different skills of one name. */
function namesPair(one: SyncedItem, two: SyncedItem, machineId: string): ComparePair | null {
  const first = copySide(one, machineId);
  const second = copySide(two, machineId);
  if (!first || !second) return null;
  const laterKnown = first.side.firstAt !== null && second.side.firstAt !== null && first.side.firstAt !== second.side.firstAt;
  const [earlier, later] = [first, second].sort((left, right) =>
    laterKnown
      ? left.side.firstAt! - right.side.firstAt!
      : byMachineName(left.side.machine, right.side.machine) || left.side.skillId.localeCompare(right.side.skillId),
  ) as [typeof first, typeof second];
  const name = one.name!;
  const suggested = laterKnown ? `${name}-${nameSlug(later.side.machine.name ?? "") || "2"}` : null;
  const rename = suggested === null ? null : renameSteps(name, suggested, later.folder, later.side.machine);
  return { kind: "names", name, left: earlier.side, right: later.side, laterKnown, suggested, rename };
}

/**
 * True when `other` went another way than `folder`. A folder whose version `folder` already has through a merge did
 * not.
 */
const otherWay = (item: SyncedItem, folder: SyncedFolder, other: SyncedFolder): boolean =>
  divergedFrom(folder, other) && !(folder.synced_version !== null && other.synced_version !== null && mergedInto(item.merges, other.synced_version, folder.synced_version));

/** The versions of one folder and of the folder that went another way. */
function divergedPair(item: SyncedItem, folder: SyncedFolder, machineId: string): ComparePair | null {
  const others = item.folders.filter((row) => row !== folder && row.synced_version !== null && otherWay(item, folder, row));
  // A line that no merge holds yet comes first: it is the one that can be merged.
  const other = others.find((row) => !mergedInto(item.merges, row.synced_version!)) ?? others[0];
  const name = item.name ?? folderName(folder.relative_path);
  if (!other || folder.synced_version === null || item.skill_id === null || name === null) return null;
  const side = (row: SyncedFolder): CompareSide => ({
    skillId: item.skill_id!,
    version: row.synced_version!,
    machine: machineOf(row, machineId),
    harness: row.harness,
    at: row.synced_at_ms ?? null,
    firstAt: null,
  });
  const [left, right] = [side(folder), side(other)].sort((a, b) => a.version - b.version) as [CompareSide, CompareSide];
  return { kind: "diverged", name, left, right };
}

/** The first state that holds for a folder, in the order of the checks. */
function folderState(item: SyncedItem, folder: SyncedFolder, toSync: boolean, namesake: Namesake | null): SyncedState {
  if (item.stopped) return { kind: "stopped" };
  if (!folder.present) return { kind: "gone" };
  if (folder.reason) return { kind: "reason", code: folder.reason.code, path: folder.reason.path };
  if (item.skill_id === null) return { kind: "waiting" };
  if (namesake) return { kind: "sameName", ...namesake };
  if (folder.synced_version === null) return { kind: "waiting" };
  // A merge of this version made a later one, so the folder is behind it.
  if (item.version !== null && folder.synced_version < item.version && mergedInto(item.merges, folder.synced_version)) {
    return { kind: "old", n: folder.synced_version };
  }
  const others = item.folders.filter((other) => other !== folder);
  const mine = folder.folder_hashes;
  const last = mine.at(-1);
  if (last !== undefined) {
    // It had this content before a newer one, as after a way back; or another folder had it and went on.
    const hadBefore = mine.indexOf(last) < mine.length - 1 || others.some((other) => other.folder_hashes.includes(last));
    if (item.version !== null && folder.synced_version < item.version && hadBefore) return { kind: "old", n: folder.synced_version };
    if (others.some((other) => otherWay(item, folder, other))) return { kind: "diverged" };
  }
  return { kind: toSync ? "waiting" : "same" };
}

function pullTarget(item: SyncedItem, folder: SyncedFolder): PullTarget | null {
  // A pull refuses a linked folder, so none is offered.
  if (item.skill_id === null || item.version === null || folder.synced_version === null || folder.linked) return null;
  const directory = folderName(folder.relative_path) ?? folder.relative_path;
  const project = PROJECT_SKILLS[folder.root_kind];
  return {
    skillId: item.skill_id,
    name: item.name ?? directory,
    version: item.version,
    current: folder.synced_version,
    folder: { harness: folder.harness, rootKind: folder.root_kind, relativePath: folder.relative_path },
    path: project ? `${project}/${directory}` : (folder.skill_dir ?? directory),
  };
}

/** The rows of one team: one machine after the other with this one first, then by skill name. */
export function syncedRows(
  items: readonly SyncedItem[],
  view: { machineId: string; isAdmin: boolean; toSync: readonly LocalMark[]; label: MachineLabel },
): SyncedRow[] {
  const rows = items.flatMap((item): SyncedRow[] => {
    // A marketplace plugin folder makes the copy shared, and the server does not delete a shared copy.
    const shared = item.folders.some((folder) => folder.root_kind === "claude_plugin");
    const action: SyncedRow["action"] =
      !view.isAdmin || item.skill_id === null ? null : item.stopped ? "allow" : item.version !== null && !shared ? "stop" : null;
    const namesake = namesakeOf(item, items, view.machineId, view.label);
    const base = { skillId: item.skill_id, action };
    if (item.folders.length === 0) {
      const server = item.stopped ? { kind: "removed" as const } : item.version !== null ? { kind: "version" as const, n: item.version, at: null } : { kind: "none" as const };
      return [{ ...base, key: item.skill_id ?? "", name: item.name, machine: null, harness: null, server, state: { kind: item.stopped ? "stopped" : "gone" }, pair: null, pull: null }];
    }
    return item.folders.map((folder) => {
      const machine = machineOf(folder, view.machineId);
      const toSync =
        machine.own && view.toSync.some((mark) => mark.harness === folder.harness && mark.rootKind === folder.root_kind && mark.relativePath === folder.relative_path);
      const state = folderState(item, folder, toSync, namesake);
      const pair =
        state.kind === "sameName" ? namesPair(item, namesakes(item, items)[0]!, view.machineId) : state.kind === "diverged" ? divergedPair(item, folder, view.machineId) : null;
      return {
        ...base,
        key: [item.skill_id, folder.machine_id, folder.harness, folder.root_kind, folder.relative_path].join(":"),
        name: item.name ?? folderName(folder.relative_path),
        machine,
        harness: folder.harness,
        server: item.stopped
          ? { kind: "removed" as const }
          : // A folder that is behind says what the server has now; its own version is in the text of its state.
            state.kind === "old"
            ? { kind: "version" as const, n: item.version!, at: item.head_at_ms ?? headSyncedAt(item) }
            : folder.synced_version === null
            ? { kind: "none" as const }
            : { kind: "version" as const, n: folder.synced_version, at: folder.synced_at_ms ?? null },
        state,
        pair,
        pull: state.kind === "old" && machine.own ? pullTarget(item, folder) : null,
      };
    });
  });
  const byMachine = machineOrder(view.label);
  const place = (left: SyncedRow, right: SyncedRow) =>
    left.machine && right.machine ? byMachine(left.machine, right.machine) : Number(!left.machine) - Number(!right.machine);
  return rows.sort((left, right) => place(left, right) || (left.name ?? "").localeCompare(right.name ?? ""));
}

/** Day and month, as `18/12`. */
export function shortDate(atMs: number): string {
  const date = new Date(atMs);
  const two = (value: number) => String(value).padStart(2, "0");
  return `${two(date.getDate())}/${two(date.getMonth() + 1)}`;
}

/** The person first, then the members of each team where the person is admin, each once. */
export function personOptions(people: Extract<SyncedPeople, { state: "connected" }>): { isAdmin: boolean; options: { value: string; label: string }[] } {
  const names = new Map([[people.self.userId, people.self.username]]);
  for (const team of people.teams) for (const member of team.members) names.set(member.userId, names.get(member.userId) ?? member.username);
  return { isAdmin: people.teams.some((team) => team.isAdmin), options: [...names].map(([value, label]) => ({ value, label })) };
}

export interface RemovedCopyCard {
  key: string;
  name: string | null;
}

export interface SameNameCard {
  key: string;
  name: string;
  teamId: string;
  pair: Extract<ComparePair, { kind: "names" }>;
}

/** The head of a copy is a merge that holds the version of a folder of this machine. */
export interface MergedCard {
  key: string;
  teamId: string;
  /** The pull of the folder of the card. */
  pull: PullTarget;
  name: string;
  version: number;
  /** The version of the folder here. */
  mine: number;
  other: number;
  machine: SyncedMachine;
}

export type SyncedCard = RemovedCopyCard | SameNameCard | MergedCard | ImprovementCard;

/** One card for each copy of the team whose newest version is a merge of what a folder of this machine holds. */
function mergedCards(teamId: string, items: readonly SyncedItem[], machineId: string): MergedCard[] {
  return items.flatMap((item): MergedCard[] => {
    const head = item.merges?.find((merge) => merge.version === item.version);
    // A row of two skills of one name has no pull, so it gets no card that asks for one.
    if (!head || item.stopped || item.skill_id === null || item.name === null || namesakes(item, items).length > 0) return [];
    const folder = item.folders.find(
      (row) => row.machine_id === machineId && row.present && !row.reason && !row.linked && row.synced_version !== null && head.from.includes(row.synced_version),
    );
    const pull = folder ? pullTarget(item, folder) : null;
    if (!folder || !pull) return [];
    const mine = folder.synced_version!;
    const other = head.from.find((version) => version !== mine);
    const rest = item.folders.filter((row) => row !== folder);
    // The machine of the other line: the folder that still has its version, else the only other folder.
    const theirs = rest.find((row) => row.synced_version === other) ?? (rest.length === 1 ? rest[0] : undefined);
    if (other === undefined || !theirs) return [];
    return [{ key: `merged:${teamId}:${item.skill_id}`, teamId, pull, name: item.name, version: head.version, mine, other, machine: machineOf(theirs, machineId) }];
  });
}

/** One card for each two copies of the team that are different skills of one name. */
function sameNameCards(teamId: string, items: readonly SyncedItem[], machineId: string): SameNameCard[] {
  return items.flatMap((item) => {
    if (!item.folders.some((folder) => folder.present)) return [];
    return namesakes(item, items).flatMap((other) => {
      // Each pair is met from both sides; one side makes the card.
      if (item.skill_id! > other.skill_id!) return [];
      const pair = namesPair(item, other, machineId);
      return pair?.kind === "names" ? [{ key: `same_name:${teamId}:${item.skill_id}:${other.skill_id}`, name: pair.name, teamId, pair }] : [];
    });
  });
}

/**
 * The cards of the person's own synced copies. A removed copy gets one card for each team, and a folder of this machine
 * that the server stopped and that the list does not hold at all gets one for each folder name. Two copies that are
 * different skills of one name get one card for each pair and team.
 */
export function syncedInboxCards(list: SyncedList | undefined): SyncedCard[] {
  if (list?.state !== "connected") return [];
  const cards = list.teams.flatMap((team) =>
    (team.items ?? []).flatMap((item) =>
      item.stopped && item.skill_id !== null
        ? [{ key: `sync_stopped:${team.teamId}:${item.skill_id}`, name: item.name ?? (item.folders[0] ? folderName(item.folders[0].relative_path) : null) }]
        : [],
    ),
  );
  const listed = (mark: LocalMark) =>
    list.teams.some(
      (team) =>
        team.teamId === mark.teamId &&
        team.items?.some((item) =>
          item.folders.some(
            (folder) =>
              folder.machine_id === list.machineId && folder.harness === mark.harness && folder.root_kind === mark.rootKind && folder.relative_path === mark.relativePath,
          ),
        ),
    );
  const local = new Set(list.stopped.filter((mark) => !listed(mark)).flatMap((mark) => folderName(mark.relativePath) ?? []));
  // The list is the person's own, so each suggestion that they can decide is a card.
  const suggestions = list.teams.flatMap((team) =>
    (team.improvements ?? [])
      .filter((row) => row.can_decide)
      .map((row) => ({ key: `improvement:${team.teamId}:${row.proposal_id}`, name: row.name, target: improvementTarget(team.teamId, row, team.items ?? [], list.machineId, true) })),
  );
  return [
    ...suggestions,
    ...cards,
    ...[...local].map((name) => ({ key: `sync_stopped:local:${name}`, name })),
    ...list.teams.flatMap((team) => sameNameCards(team.teamId, team.items ?? [], list.machineId)),
    ...list.teams.flatMap((team) => mergedCards(team.teamId, team.items ?? [], list.machineId)),
  ];
}
