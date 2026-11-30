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
import {
  HUB_HARNESS_ORDER,
  SKILL_HUB_SCREEN_ID,
  type HubBranchCode,
  type HubCatalogItem,
  type HubManagedItem,
  type HubTab,
  type HubUsageEvent,
  type HubUsageOutcome,
  type SkillHubSnapshot,
} from "../shared/skill-hub";

export { SKILL_HUB_SCREEN_ID };
export const HUB_TABS: readonly HubTab[] = ["home", "skills", "team", "review", "health"];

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
  return (HUB_TABS as readonly string[]).includes(value ?? "") ? (value as HubTab) : "home";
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
  kind: "skill" | "plugin";
  name: string;
  description: string;
  version: number;
  updatedBy: string;
  synced: boolean;
}

export interface PluginCard {
  name: string;
  version: number;
  synced: true;
}

export interface HubKpis {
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
  skills: SkillCard[];
  skillTotal: number;
  plugins: PluginCard[];
  team: TeamCard[];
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
  reviewPending: 0;
  healthEmpty: true;
}

export interface HubScreenInput {
  tab: string | undefined;
  inventory: unknown;
  hub: SkillHubSnapshot | undefined;
  hubError: boolean;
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

export function buildSkillCards(
  inventory: unknown,
  usage: readonly HubUsageEvent[],
  now: number,
  periodDays: PeriodDays,
  usageAvailable = true,
): SkillCard[] {
  const grouped = new Map<
    string,
    { harnesses: Set<InventoryHarnessId>; sources: Set<InventorySource>; paths: Set<string> }
  >();
  for (const row of inventoryItems(inventory)) {
    if (!isSafeInventoryRow(row)) continue;
    const current = grouped.get(row.name) ?? {
      harnesses: new Set<InventoryHarnessId>(),
      sources: new Set<InventorySource>(),
      paths: new Set<string>(),
    };
    current.harnesses.add(row.harness);
    current.sources.add(row.source);
    current.paths.add(row.relative_path);
    grouped.set(row.name, current);
  }
  const cards: SkillCard[] = [];
  for (const [name, group] of grouped) {
    const events = usageAvailable
      ? usage.filter((event) => event.skillName === name && inPeriod(event.usedAtMs, now, periodDays))
      : [];
    cards.push({
      name,
      harnesses: orderedHarnesses(group.harnesses),
      sources: [...group.sources],
      paths: [...group.paths].sort(),
      uses: events.length,
      score: usageAvailable ? scoreEvents(events) : { kind: "unscored", uses: 0 },
    });
  }
  return cards.sort((a, b) => a.name.localeCompare(b.name));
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

function teamSynced(item: HubCatalogItem, managed: readonly HubManagedItem[]): boolean {
  return managed.some((entry) => entry.kind === item.kind && entry.name === item.name && entry.teamId === item.teamId);
}

function isConnectedInventory(view: unknown): boolean {
  if (Array.isArray(view)) return true;
  if (!view || typeof view !== "object") return false;
  return (view as { state?: unknown }).state === "connected";
}

export function buildHubScreen(input: HubScreenInput): HubScreenModel {
  const tab = hubTab(input.tab);
  const hub = input.hub?.state === "connected" ? input.hub : null;
  const effectiveInventory = hub ? input.inventory : undefined;
  const invErr = inventoryError(effectiveInventory);
  const invReady = isConnectedInventory(effectiveInventory) && !invErr;
  const usageAvailable = Boolean(hub && !hub.usageError);
  const usage = hub ? visibleUsage(hub.usage) : [];
  const cards = buildSkillCards(effectiveInventory, usage, input.now, input.periodDays, usageAvailable);
  const skills = filterSkillCards(cards, input.skillQuery, input.sourceFilter);
  const stats = usageAvailable ? sessionStats(usage, input.now, input.periodDays) : { sessions: DASH, success: DASH };
  const catalog = hub ? hub.catalog : [];
  const managed = hub ? hub.managed : [];
  const teamSkills = catalog.filter((item) => item.kind === "skill").length;
  const kpis: HubKpis =
    input.scope === "team"
      ? {
          totalSkills: hub && !hub.catalogError ? String(teamSkills) : DASH,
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
    .map((item) => ({
      itemId: item.itemId,
      kind: item.kind,
      name: item.name,
      description: item.description,
      version: item.version,
      updatedBy: item.updatedBy,
      synced: teamSynced(item, managed),
    }));
  const plugins: PluginCard[] = managed
    .filter((item) => item.kind === "plugin")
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
    skills,
    skillTotal: skills.length,
    plugins,
    team,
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
    reviewPending: 0,
    healthEmpty: true,
  };
}

/** Inbox has no backend yet. Both filters are empty on purpose. */
export function inboxMessages(_filter: InboxFilter): readonly [] {
  return [];
}

export function skillHistory(
  hub: SkillHubSnapshot | undefined,
  name: string,
  now: number,
  periodDays: PeriodDays,
): RecentUse[] {
  if (hub?.state !== "connected") return [];
  return visibleUsage(hub.usage)
    .filter((event) => event.skillName === name && inPeriod(event.usedAtMs, now, periodDays))
    .sort((a, b) => (b.usedAtMs ?? 0) - (a.usedAtMs ?? 0))
    .map((event) => ({
      skillName: event.skillName,
      ...(event.harness ? { harness: event.harness } : {}),
      ...(event.outcome ? { outcome: event.outcome } : {}),
      ...(event.usedAtMs !== undefined ? { usedAtMs: event.usedAtMs } : {}),
    }));
}
