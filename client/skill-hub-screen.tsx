import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useRpc,
  useSettings,
  useTranslation,
  type PluginOpenScreenInput,
  type PluginScreenProps,
} from "@getpaseo/plugin/client";
import {
  Icon,
  Modal,
  ScrollView,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
} from "@getpaseo/plugin/client/ui";
import {
  INSTALLED_PLUGINS_QUERY_KEY,
  INVENTORY_HUB_QUERY_KEY,
  SKILL_COPIES_QUERY_KEY,
  SKILL_HUB_QUERY_KEY,
  STATUS_QUERY_KEY,
  TEAM_SKILLS_QUERY_KEY,
} from "./query-keys";
import { CopySkillDialog } from "./copy-skill-dialog";
import { ImprovementDialog } from "./improvement-dialog";
import { SkillInbox } from "./skill-inbox";
import { useSkillCopies } from "./skill-notices";
import { SyncedDialog, type SyncedDialogTarget } from "./synced-dialog";
import { SyncedMergeDialog, type SyncedMergeTarget } from "./synced-merge-dialog";
import { SyncedPullDialog } from "./synced-pull-dialog";
import { SyncedPersonSelect, SyncedSkillsSection, type PushedMerge } from "./synced-skills-section";
import { TeamSkillsSection } from "./team-skills-section";
import { messages } from "./messages";
import { PublishDialog, formatBytes } from "./publish-dialog";
import { CompareDialog, discardRefusal, fileNames, type CompareTarget, type DiscardRefusal } from "./compare-dialog";
import { HistoryDialog } from "./history-dialog";
import { MergeDialog } from "./merge-dialog";
import { ReviewRequestDialog } from "./review-request-dialog";
import { SendChangeDialog, changeErrorKey, type ChangeTarget } from "./send-change-dialog";
import {
  HUB_PARTS,
  HUB_TABS,
  hubBarTab,
  buildHubScreen,
  changeCardState,
  savedCopy,
  overtaken,
  explanationFor,
  inboxMessages,
  isOpenCopy,
  startingInboxFilter,
  syncedInboxCards,
  syncedRows,
  shortMachineName,
  type PullTarget,
  teamSkillRows,
  skillHistory,
  skillHubLocation,
  type ImprovementTarget,
  type InboxFilter,
  type PeriodDays,
  type ScopeFilter,
  type ScoreView,
  type SourceFilter,
  type TeamCard,
  updateNotice,
} from "./skill-hub-view";
import { TEAM_REQUEST_REASON_MAX, type HubBranchCode, type HubCommandFailure, type HubRequest, type HubSyncMerge, type HubSyncTarget, type HubTab, type TeamRequestErrorCode } from "../shared/skill-hub";
import type { InventoryHarnessId } from "../shared/inventory";
import type { TeamChangeErrorCode, TeamChangesInput } from "../shared/team-changes";
import type { AccountStatus } from "../shared/status";
import { inventoryListRpc, inventoryRescanRpc, pluginsInstalledRpc, skillHubRpc, statusRpc, teamInstallRpc, teamChangesRpc, teamDiscardRpc, teamPullRpc, teamRequestRpc, teamUninstallRpc, type TeamChangeResult, skillCopiesRpc, skillCopiesSeenRpc, skillCopyResolveRpc, skillCopyRpc, teamSkillsRpc, skillsSyncedListRpc, skillsSyncedPeopleRpc } from "../shared/rpc";
import type { CopyChoice, SkillCopiesState } from "../shared/skill-copies";
import { mcp } from "../shared/settings";
import { mcpEnabled } from "../shared/view";

type Theme = PluginScreenProps["theme"];

/** Rows drawn per page in My skills; a machine can hold hundreds. */
const SKILL_PAGE = 60;
/** Installed plugins shown before "Show more plugins", and skills shown inside an open plugin. */
const PLUGIN_PAGE = 10;
const PLUGIN_SKILL_PAGE = 10;
/** How often the server is asked while one of the user's copies is open. */
const OPEN_COPY_POLL_MS = 5_000;
const INSTALLED_STALE_MS = 5 * 60_000;

export function useStyles(theme: Theme, compact: boolean) {
  return useMemo(() => {
    const button = { paddingVertical: 8, paddingHorizontal: 12, borderRadius: 8 } as const;
    return StyleSheet.create({
      screen: { flex: 1, backgroundColor: theme.colors.surface0 },
      content: { padding: compact ? 16 : 24, gap: 16, width: "100%", maxWidth: 960, alignSelf: "center" },
      top: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
      title: { color: theme.colors.foreground, fontSize: 22, fontWeight: "700", flexGrow: 1 },
      tabs: { flexDirection: compact ? "column" : "row", gap: 8, flexWrap: "wrap" },
      tab: { ...button, flexDirection: "row", alignItems: "center", gap: 6, borderWidth: 1, borderColor: theme.colors.border },
      tabOn: { ...button, flexDirection: "row", alignItems: "center", gap: 6, backgroundColor: theme.colors.accent },
      tabText: { color: theme.colors.foreground, fontWeight: "600" },
      tabTextOn: { color: theme.colors.accentForeground, fontWeight: "600" },
      lead: { color: theme.colors.foregroundMuted },
      row: { flexDirection: "row", gap: 8, flexWrap: "wrap", alignItems: "center" },
      kpis: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
      card: {
        flexGrow: 1,
        flexBasis: compact ? "100%" : "22%",
        gap: 4,
        padding: 12,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      panel: {
        gap: 8,
        padding: 12,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      grid: { flexDirection: "row", flexWrap: "wrap", gap: 12 },
      gridCard: {
        flexGrow: 1,
        flexBasis: compact ? "100%" : "48%",
        gap: 8,
        padding: 12,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      label: { color: theme.colors.foregroundMuted, fontSize: 12 },
      value: { color: theme.colors.foreground, fontSize: 22, fontWeight: "700" },
      text: { color: theme.colors.foreground },
      muted: { color: theme.colors.foregroundMuted },
      error: { color: theme.colors.statusDanger },
      link: { color: theme.colors.accent },
      chip: {
        paddingHorizontal: 8,
        paddingVertical: 2,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
      },
      chipText: { color: theme.colors.foreground, fontSize: 12 },
      input: {
        flexGrow: 1,
        minWidth: 160,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        paddingHorizontal: 10,
        paddingVertical: 8,
        color: theme.colors.foreground,
      },
      press: { gap: 4, paddingVertical: 8 },
      selected: { borderColor: theme.colors.accent },
      // Cards of skill copy.
      kicker: { fontSize: 13, fontWeight: "600" },
      kickerGood: { color: theme.colors.statusSuccess },
      kickerWarn: { color: theme.colors.statusWarning },
      kickerBad: { color: theme.colors.statusDanger },
      kickerInfo: { color: theme.colors.foregroundMuted },
      cardName: { color: theme.colors.foreground, fontSize: 16, fontWeight: "600" },
      sectionTitle: { color: theme.colors.foreground, fontSize: 16, fontWeight: "700", marginTop: 8 },
      strong: { color: theme.colors.foreground, fontWeight: "600" },
      choice: { flexDirection: "row", gap: 10, padding: 11, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.border },
      radio: {
        width: 18,
        height: 18,
        marginTop: 2,
        borderRadius: 9,
        borderWidth: 1,
        borderColor: theme.colors.foregroundMuted,
        alignItems: "center",
        justifyContent: "center",
      },
      radioDot: { width: 10, height: 10, borderRadius: 5, backgroundColor: theme.colors.statusSuccess },
      // The warning color at low opacity behind the text of the same color.
      warning: { paddingHorizontal: 12, paddingVertical: 9, borderRadius: 8, backgroundColor: `${theme.colors.statusWarning}26` },
      warnNote: { color: theme.colors.statusWarning },
      // A second button on that background: the outline of `ghost` has almost its color.
      warnGhost: { ...button, borderWidth: 1, borderColor: theme.colors.statusWarning },
      // The result of an action that failed, and the button of an action that removes something.
      alert: { paddingHorizontal: 12, paddingVertical: 9, borderRadius: 8, backgroundColor: `${theme.colors.statusDanger}26` },
      danger: { ...button, backgroundColor: theme.colors.statusDanger },
      dangerText: { color: theme.colors.accentForeground, fontWeight: "600" },
      list: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 12,
        backgroundColor: theme.colors.surface1,
        overflow: "hidden",
      },
      listRow: {
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: 8,
        paddingVertical: 8,
        paddingHorizontal: 12,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
      },
      listMain: { flexGrow: 1, flexShrink: 1, minWidth: 160, gap: 2 },
      listHead: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, padding: 10 },
      listHeadMain: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, flexGrow: 1, flexShrink: 1 },
      tagGood: { color: theme.colors.statusSuccess, fontWeight: "600" },
      primary: { ...button, backgroundColor: theme.colors.accent },
      primaryText: { color: theme.colors.accentForeground, fontWeight: "600" },
      ghost: { ...button, borderWidth: 1, borderColor: theme.colors.border },
    });
  }, [theme, compact]);
}

type Styles = ReturnType<typeof useStyles>;

/** What a card read about its copy: the names and hash come from one read. */
type CardRead =
  | { files: number; skills: number; names: string[]; baseVersion: number | null; treeHash?: string }
  | { error: TeamChangeErrorCode };

/** A replaced local copy, and removed skills that an edited copy still holds, only inform the member. */
const isNote = (issue: TeamCard["issues"][number]) => issue.code === "replaced_local_copy" || issue.code === "removal_held";

/** The issues that need action and that the card only counts. Hooks that are off have their own lines on it. */
function problems(item: Pick<TeamCard, "issues">): TeamCard["issues"] {
  return item.issues.filter((issue) => !isNote(issue) && issue.code !== "plugin_hooks_off");
}

type CauseKey =
  | `hub.issue.${"claude" | "codex"}_plugin_command_failed_${"spawn" | "timeout"}`
  | `hub.issue.codex_plugin_command_failed_${"settings" | "settings_line"}`;

/** The text of a failed claude or codex command that names why it failed. */
function causeText(
  t: (key: CauseKey, vars?: Record<string, string | number>) => string,
  cause: HubCommandFailure,
  targetId: HubSyncTarget | undefined,
): string {
  if (cause.reason === "settings") {
    const { file, line } = cause;
    return line === undefined ? t("hub.issue.codex_plugin_command_failed_settings", { file }) : t("hub.issue.codex_plugin_command_failed_settings_line", { file, line });
  }
  return t(`hub.issue.${targetId === "codex" ? "codex" : "claude"}_plugin_command_failed_${cause.reason}`);
}

function branchLabel(
  t: (key: "hub.unsupported" | `inventoryErrors.${Exclude<HubBranchCode, "unsupported">}`) => string,
  code: HubBranchCode,
): string {
  if (code === "unsupported") return t("hub.unsupported");
  return t(`inventoryErrors.${code}`);
}

function teamStatusText(
  t: (key: "hub.synced" | "hub.outdated" | "hub.notSynced", vars?: Record<string, number>) => string,
  item: Pick<TeamCard, "status" | "version" | "localVersion">,
): string {
  if (item.status === "missing") return t("hub.notSynced");
  if (item.status === "outdated") return t("hub.outdated", { local: item.localVersion ?? 0, version: item.version });
  return t("hub.synced", { version: item.localVersion ?? item.version });
}

export function ScoreCopy({ score }: { score: ScoreView | "average" }) {
  const { t } = useTranslation(messages);
  const explained = explanationFor(score);
  let line = t("hub.noScore");
  if (explained.calcKey === "hub.scoreAvg") line = t("hub.scoreAvg");
  else if (explained.calcKey === "hub.notEnough" && explained.vars && "uses" in explained.vars && !("completed" in explained.vars)) {
    line = t("hub.notEnough", { uses: explained.vars.uses });
  } else if (explained.calcKey === "hub.scoreCalc" && explained.vars && "completed" in explained.vars) {
    line = t("hub.scoreCalc", explained.vars);
  }
  return (
    <View>
      <Text>{t("hub.scoreTitle")}</Text>
      <Text>{t("hub.scoreBody")}</Text>
      <Text>{line}</Text>
    </View>
  );
}

function sessionKeyFor(status: AccountStatus | undefined): string {
  return status?.state === "connected"
    ? `${status.origin}\0${status.account.username}\0${status.account.email ?? ""}\0${status.expiresAt}`
    : "signed_out";
}

export function SkillHubScreen({
  theme,
  layout,
  params,
  openScreen,
  openSettings,
}: PluginScreenProps & {
  openScreen?: (input: PluginOpenScreenInput) => void;
  openSettings?: (id: string) => void;
}) {
  const { t, locale } = useTranslation(messages);
  const styles = useStyles(theme, layout.compact);
  const queryClient = useQueryClient();
  const readHub = useRpc(skillHubRpc);
  const readStatus = useRpc(statusRpc);
  const listInventory = useRpc(inventoryListRpc);
  const rescanInventory = useRpc(inventoryRescanRpc);
  const listInstalled = useRpc(pluginsInstalledRpc);
  const pullTeam = useRpc(teamPullRpc);
  const installTeam = useRpc(teamInstallRpc);
  const uninstallTeam = useRpc(teamUninstallRpc);
  const decideRequest = useRpc(teamRequestRpc);
  const readChanges = useRpc(teamChangesRpc);
  const discardChanges = useRpc(teamDiscardRpc);
  const readTeamSkills = useRpc(teamSkillsRpc);
  const readCopies = useRpc(skillCopiesRpc);
  const requestCopy = useRpc(skillCopyRpc);
  const resolveCopy = useRpc(skillCopyResolveRpc);
  const markCopiesSeen = useRpc(skillCopiesSeenRpc);
  const readSyncedPeople = useRpc(skillsSyncedPeopleRpc);
  const readSyncedList = useRpc(skillsSyncedListRpc);
  const mcpState = useSettings(mcp);
  const [scope, setScope] = useState<ScopeFilter>("mine");
  const [periodDays, setPeriodDays] = useState<PeriodDays>(30);
  const [skillQuery, setSkillQuery] = useState("");
  const [skillLimit, setSkillLimit] = useState(SKILL_PAGE);
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>("all");
  const [teamQuery, setTeamQuery] = useState("");
  const [inboxOpen, setInboxOpen] = useState(false);
  // Null until the user picks a filter: the Inbox then opens on what needs a choice.
  const [inboxFilter, setInboxFilter] = useState<InboxFilter | null>(null);
  const [copyTarget, setCopyTarget] = useState<string | null>(null);
  // The person whose synced skills are shown. Null: the person who is signed in.
  const [syncedPerson, setSyncedPerson] = useState<string | null>(null);
  // The compare or rename steps that are open; `fromInbox` brings the Inbox back when they close.
  const [syncedDialog, setSyncedDialog] = useState<(SyncedDialogTarget & { fromInbox: boolean; session: string }) | null>(null);
  // The merge of two lines that is open over the compare, and the last push of one.
  const [syncedMerge, setSyncedMerge] = useState<(SyncedMergeTarget & { session: string }) | null>(null);
  const [pushedMerge, setPushedMerge] = useState<(PushedMerge & { session: string }) | null>(null);
  // The suggestion that is open, from a row or from a card; `fromInbox` brings the Inbox back.
  const [improving, setImproving] = useState<{ target: ImprovementTarget; owner: string; fromInbox: boolean; session: string } | null>(null);
  // The folder whose pull is asked or shown, from a row or from a card; `fromInbox` brings the Inbox back.
  const [pulling, setPulling] = useState<(PullTarget & { teamId: string; fromInbox: boolean; session: string }) | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [score, setScore] = useState<ScoreView | "average" | null>(null);
  // The key of the card whose detail is open. A plugin skill's key is `<plugin>:<skill>`.
  const [skillKey, setSkillKey] = useState<string | null>(null);
  const [pluginLimit, setPluginLimit] = useState(PLUGIN_PAGE);
  const [openPlugins, setOpenPlugins] = useState<readonly string[]>([]);
  const [skillLimits, setSkillLimits] = useState<Readonly<Record<string, number>>>({});
  const [teamId, setTeamId] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<"usage" | "changes">("usage");
  const [busy, setBusy] = useState(false);
  // Cards whose Install or Uninstall is running, and cards whose last one failed, by item id.
  const [changing, setChanging] = useState<Readonly<Record<string, "install" | "uninstall">>>({});
  const [changeFailed, setChangeFailed] = useState<Readonly<Record<string, { action: "install" | "uninstall"; problems: TeamChangeResult["problems"] }>>>({});
  // Keyed by the session that failed, so the message is gone in the same draw that the session changes.
  const [pullFailedKey, setPullFailedKey] = useState<string | null>(null);
  // Requests whose approve, reject or withdraw is running, and the reason the last one failed, by request id.
  const [acting, setActing] = useState<Readonly<Record<string, true>>>({});
  const [actFailed, setActFailed] = useState<Readonly<Record<string, TeamRequestErrorCode>>>({});
  // The request an admin is rejecting, and the reason typed so far.
  const [rejecting, setRejecting] = useState<string | null>(null);
  const rejectingRef = useRef<string | null>(null);
  rejectingRef.current = rejecting;
  const [rejectReason, setRejectReason] = useState("");
  const [publishOpen, setPublishOpen] = useState(false);
  // The request an admin reads in the review dialog, and the plugin whose history is open.
  const [reviewId, setReviewId] = useState<string | null>(null);
  const [historyTarget, setHistoryTarget] = useState<{ teamId: string; name: string } | null>(null);
  // The send, update and view dialog of the edits of a team plugin copy.
  const [changeTarget, setChangeTarget] = useState<ChangeTarget | null>(null);
  const [compareTarget, setCompareTarget] = useState<CompareTarget | null>(null);
  const [mergeTarget, setMergeTarget] = useState<{ teamId: string; name: string } | null>(null);
  const [discarding, setDiscarding] = useState<Readonly<Record<string, true>>>({});
  const [discardFailed, setDiscardFailed] = useState<Readonly<Record<string, DiscardRefusal>>>({});
  // Set when the dialog opens from an installed skill; null when the admin types a folder.
  const [publishSkill, setPublishSkill] = useState<string | null>(null);
  // Set when the dialog opens from a plugin Claude Code installed: its `<name>@<marketplace>` key.
  const [publishPlugin, setPublishPlugin] = useState<string | null>(null);
  const now = Date.now();

  const statusQuery = useQuery({ queryKey: STATUS_QUERY_KEY, queryFn: () => readStatus({}) });
  const isConnected = statusQuery.data?.state === "connected";
  const sessionKey = sessionKeyFor(statusQuery.data);
  const pullFailed = pullFailedKey === sessionKey;
  const hubKey = useMemo(() => [...SKILL_HUB_QUERY_KEY, sessionKey] as const, [sessionKey]);
  const inventoryKey = useMemo(() => [...INVENTORY_HUB_QUERY_KEY, sessionKey] as const, [sessionKey]);
  const installedKey = useMemo(() => [...INSTALLED_PLUGINS_QUERY_KEY, sessionKey] as const, [sessionKey]);
  const sessionKeyRef = useRef(sessionKey);
  sessionKeyRef.current = sessionKey;
  const publishSessionRef = useRef(sessionKey);
  useEffect(() => {
    setPublishOpen(false);
    setPublishSkill(null);
    setPublishPlugin(null);
    setSyncedPerson(null);
    setChangeTarget(null);
    setCompareTarget(null);
    setMergeTarget(null);
    setReviewId(null);
    setHistoryTarget(null);
    setDiscardFailed({});
    setPullFailedKey((current) => (current === sessionKey ? current : null));
    setImproving((current) => (current?.session === sessionKey ? current : null));
    setSyncedDialog((current) => (current?.session === sessionKey ? current : null));
    setSyncedMerge((current) => (current?.session === sessionKey ? current : null));
    setPushedMerge((current) => (current?.session === sessionKey ? current : null));
    setPulling((current) => (current?.session === sessionKey ? current : null));
    setChangeFailed({});
    setActFailed({});
    setRejecting(null);
    setRejectReason("");
  }, [sessionKey]);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const hubQuery = useQuery({
    queryKey: hubKey,
    queryFn: () => readHub({}),
    enabled: isConnected,
  });
  // A sync changes what the hub shows, so a hub read that started before it may hold the old version. A first read
  // still in flight has no cached data, so an invalidation alone would reuse it. Cancel it, then read again.
  const refreshHub = useCallback(async () => {
    await queryClient.cancelQueries({ queryKey: hubKey });
    await queryClient.invalidateQueries({ queryKey: hubKey });
  }, [hubKey, queryClient]);
  const inventoryQuery = useQuery({
    queryKey: inventoryKey,
    queryFn: async () => {
      // The list syncs the team plugins first, so the hub read in parallel may show the version from before the sync.
      const view = await listInventory({});
      void refreshHub();
      return view;
    },
    enabled: isConnected,
  });

  // Read on every tab: the totals on Home count plugin skills too, and the list tells which copies fold into one plugin.
  const installedQuery = useQuery({
    queryKey: installedKey,
    queryFn: () => listInstalled({}),
    enabled: isConnected,
    // A fetched list is reused for 5 minutes, so switching tabs does not ask the daemon again. Rescan
    // refetches at once; the daemon measures a plugin again only when its folder, version or list changed.
    staleTime: INSTALLED_STALE_MS,
  });

  const hubData = isConnected
    ? hubQuery.data
    : statusQuery.data !== undefined
      ? ({ state: "signed_out" } as const)
      : undefined;
  const inventory = isConnected
    ? inventoryQuery.isError
      ? { state: "connected" as const, scanning: false, items: [], error: "bad_response" as const }
      : inventoryQuery.data
    : undefined;
  const model = buildHubScreen({
    tab: params.tab,
    inventory,
    hub: hubData,
    hubError: (isConnected && hubQuery.isError) || statusQuery.isError,
    installedPlugins: installedQuery.data?.plugins,
    installedError: installedQuery.isError,
    now,
    periodDays,
    scope,
    skillQuery,
    sourceFilter,
    teamQuery,
  });
  // The files and skills a changed copy or a pending request holds. One read for all cards; the key holds what the
  // read depends on, so an unchanged plugin is not diffed again.
  const countTargets = model.team.flatMap((card): { id: string; input: TeamChangesInput; stamp: string }[] => {
    const state = changeCardState(card);
    if (state?.kind === "local" || state?.kind === "conflict" || state?.kind === "stale") {
      return [{ id: card.itemId, input: { source: "local" as const, teamId: card.teamId, name: card.name }, stamp: `local:${card.localHash ?? ""}:${card.localVersion ?? ""}` }];
    }
    if (state?.kind === "pending") {
      return [{ id: card.itemId, input: { source: "request" as const, requestId: state.request.requestId }, stamp: `request:${state.request.requestId}` }];
    }
    return [];
  });
  const countsQuery = useQuery({
    queryKey: [...hubKey, "change-counts", countTargets.map((target) => `${target.id}:${target.stamp}`).join("|")],
    queryFn: async () => {
      const reads: Record<string, CardRead> = {};
      for (const target of countTargets) {
        const result = await readChanges(target.input);
        if (result.state === "error") reads[target.id] = { error: result.code };
        else {
          const { files, totals, baseVersion } = result.changes;
          const names = [...new Set([...files.map((file) => file.path), ...(result.unsendable ?? [])])];
          reads[target.id] = { files: totals.files, skills: totals.skills, names, baseVersion, treeHash: result.treeHash };
        }
      }
      return reads;
    },
    enabled: isConnected && countTargets.length > 0,
  });
  const changeReads = countsQuery.data;
  // Teammates' skills and the copies of them. Both are hidden on a server without skill copy.
  const teamSkillsQuery = useQuery({
    queryKey: [...TEAM_SKILLS_QUERY_KEY, sessionKey],
    queryFn: () => readTeamSkills({}),
    enabled: isConnected && model.tab === "team",
  });
  const teamSkills = isConnected ? teamSkillsQuery.data : undefined;
  const copiesData = useSkillCopies();
  const copyState = isConnected && copiesData?.supported ? copiesData : undefined;
  const applyCopies = useCallback(
    (next: SkillCopiesState) => queryClient.setQueryData(SKILL_COPIES_QUERY_KEY, next),
    [queryClient],
  );
  const hasOpenCopy = copyState?.copies.some(isOpenCopy) ?? false;
  // While a copy is open, the server is asked every few seconds; else what the daemon knows is enough.
  useEffect(() => {
    if (!hasOpenCopy) return;
    const timer = setInterval(() => void readCopies({ refresh: true }).then(applyCopies, () => undefined), OPEN_COPY_POLL_MS);
    return () => clearInterval(timer);
  }, [hasOpenCopy, readCopies, applyCopies]);
  useEffect(() => {
    if (!params.inbox) return;
    setInboxFilter(null);
    setInboxOpen(true);
  }, [params.inbox]);
  // Fixed when the Inbox opens: marking the arrivals seen must not move the user to the other list.
  useEffect(() => {
    if (inboxOpen && inboxFilter === null && copyState) setInboxFilter(startingInboxFilter(copyState));
  }, [inboxOpen, inboxFilter, copyState]);
  const unseenNotice = copyState !== undefined && (copyState.fresh || copyState.copies.some((copy) => copy.unseen));
  useEffect(() => {
    if (inboxOpen && unseenNotice) void markCopiesSeen({}).then(applyCopies, () => undefined);
  }, [inboxOpen, unseenNotice, markCopiesSeen, applyCopies]);
  const onCopySkill = useCallback(
    async (inventoryId: number) => {
      const result = await requestCopy({ inventoryId }).catch(() => null);
      if (!result) return null;
      applyCopies(result.state);
      return result.ok ? result.state : null;
    },
    [requestCopy, applyCopies],
  );
  const onChooseCopy = useCallback(
    async (copyId: string, choice: CopyChoice) => {
      const result = await resolveCopy({ copyId, choice }).catch(() => null);
      if (!result) return false;
      applyCopies(result.state);
      return result.ok;
    },
    [resolveCopy, applyCopies],
  );
  const copyRow = copyTarget === null ? null : (teamSkillRows(teamSkills?.skills ?? [], "").find((row) => row.name === copyTarget) ?? null);

  const selected = model.cards.find((card) => card.key === skillKey) ?? null;
  const history = skillHistory(hubData, selected, now, periodDays);
  const selectedGroup = selected?.plugin ? (model.installed.all.find((group) => group.name === selected.plugin) ?? null) : null;
  const selectedTeam = model.team.find((item) => item.itemId === teamId) ?? null;
  // The synced skills are read for the Skill part and for the cards of the Inbox. The keys are under the hub key, so
  // Rescan and a change of account read them again.
  const syncedWanted = isConnected && (model.tab === "skills" || inboxOpen);
  const peopleQuery = useQuery({ queryKey: [...hubKey, "synced", "people"], queryFn: () => readSyncedPeople({}), enabled: syncedWanted });
  const people = peopleQuery.data?.state === "connected" ? peopleQuery.data : undefined;
  const self = peopleQuery.data && peopleQuery.data.state !== "signed_out" ? peopleQuery.data.self : undefined;
  const selfId = self?.userId;
  const ownSynced = useQuery({
    queryKey: [...hubKey, "synced", "list", selfId],
    queryFn: () => readSyncedList({ ownerUserId: selfId! }),
    enabled: syncedWanted && selfId !== undefined,
  });
  // A person who can no longer be chosen falls back to the person who is signed in.
  const chosenPerson = people?.teams.some((team) => team.members.some((member) => member.userId === syncedPerson)) ? syncedPerson! : selfId;
  const chosenSynced = useQuery({
    queryKey: [...hubKey, "synced", "list", chosenPerson],
    queryFn: () => readSyncedList({ ownerUserId: chosenPerson! }),
    enabled: syncedWanted && chosenPerson !== undefined,
  });
  const chosenName = people?.teams.flatMap((team) => team.members).find((member) => member.userId === chosenPerson)?.username ?? self?.username;
  const peopleFailed = peopleQuery.data?.state === "failed" || (peopleQuery.isError && !peopleQuery.data);
  const mergeOpen = syncedMerge?.session === sessionKey;
  /** The compare of a copy that moved, with the versions that the list gives now; closed when nothing differs any more. */
  const compareAgain = async (teamId: string, skillId: string) => {
    setSyncedMerge(null);
    setSyncedDialog(null);
    await queryClient.invalidateQueries({ queryKey: [...hubKey, "synced"] });
    const list = await readSyncedList({ ownerUserId: selfId! }).catch(() => null);
    if (sessionKeyRef.current !== sessionKey || list?.state !== "connected") return;
    const items = list.teams.find((team) => team.teamId === teamId)?.items ?? [];
    const pair = syncedRows(items, { machineId: list.machineId, isAdmin: false, toSync: [], label: shortMachineName }).find(
      (row) => row.skillId === skillId && row.pair?.kind === "diverged",
    )?.pair;
    if (pair) setSyncedDialog({ view: "compare", teamId, pair, fromInbox: false, session: sessionKey });
  };
  const shownFilter = inboxFilter ?? startingInboxFilter(copyState);
  const inbox = inboxMessages(shownFilter, copyState, hubData?.state === "connected" ? hubData.sync : undefined, syncedInboxCards(ownSynced.data));
  const reviewRequest = isConnected ? (model.requests.review.find((row) => row.requestId === reviewId) ?? null) : null;
  const reviewCatalogVersion =
    reviewRequest && hubData?.state === "connected"
      ? (hubData.catalog.find((item) => item.kind === "plugin" && item.teamId === reviewRequest.teamId && item.name === reviewRequest.name)?.version ?? null)
      : null;

  const selectTab = useCallback(
    (tab: HubTab) => {
      openScreen?.(skillHubLocation(tab));
    },
    [openScreen],
  );
  const openAccount = useCallback(() => {
    setSettingsOpen(false);
    openSettings?.("account");
  }, [openSettings]);
  const toggleMcp = useCallback(
    (value: boolean) => {
      if (mcpState.status === "ready") void mcpState.save({ enabled: value }, mcpState.revision);
    },
    [mcpState],
  );
  const isSameActiveSession = useCallback(
    (capturedSessionKey: string): boolean => {
      if (!mountedRef.current || sessionKeyRef.current !== capturedSessionKey) return false;
      if (typeof queryClient.getQueryData === "function") {
        const cachedStatus = queryClient.getQueryData<AccountStatus>(STATUS_QUERY_KEY);
        if (sessionKeyFor(cachedStatus) !== capturedSessionKey) return false;
      }
      return true;
    },
    [queryClient],
  );
  const onRescan = useCallback(async () => {
    if (!isConnected) return;
    const capturedSessionKey = sessionKeyRef.current;
    if (capturedSessionKey === "signed_out") return;
    setBusy(true);
    setPullFailedKey(null);
    try {
      await queryClient.cancelQueries({ queryKey: inventoryKey });
      if (!isSameActiveSession(capturedSessionKey)) return;
      const next = await rescanInventory({});
      if (!isSameActiveSession(capturedSessionKey)) return;
      queryClient.setQueryData(inventoryKey, next);
      await Promise.all([
        refreshHub(),
        queryClient.invalidateQueries({ queryKey: installedKey }),
      ]);
    } catch {
      if (!isSameActiveSession(capturedSessionKey)) return;
      if (hubData?.state === "connected") {
        queryClient.setQueryData(inventoryKey, {
          state: "connected",
          scanning: false,
          items: [],
          error: "bad_response",
        });
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, [hubData?.state, installedKey, inventoryKey, isConnected, isSameActiveSession, queryClient, refreshHub, rescanInventory]);

  // Install and Uninstall sync only the team catalog: no workspace scan, so the result shows in seconds.
  const onChange = useCallback(
    async (item: Pick<TeamCard, "itemId" | "teamId" | "name">, action: "install" | "uninstall") => {
      if (!isConnected) return;
      const capturedSessionKey = sessionKeyRef.current;
      if (capturedSessionKey === "signed_out") return;
      const without = <T,>(current: Readonly<Record<string, T>>) => {
        const { [item.itemId]: _gone, ...rest } = current;
        return rest;
      };
      setChanging((current) => ({ ...current, [item.itemId]: action }));
      setChangeFailed(without);
      try {
        const result = await (action === "install" ? installTeam : uninstallTeam)({ teamId: item.teamId, name: item.name });
        if (!isSameActiveSession(capturedSessionKey)) return;
        if (!result.ok) setChangeFailed((current) => ({ ...current, [item.itemId]: { action, problems: result.problems ?? [] } }));
        await queryClient.invalidateQueries({ queryKey: hubKey });
      } catch {
        if (isSameActiveSession(capturedSessionKey)) setChangeFailed((current) => ({ ...current, [item.itemId]: { action, problems: [] } }));
      } finally {
        if (mountedRef.current) setChanging(without);
      }
    },
    [hubKey, installTeam, isConnected, isSameActiveSession, queryClient, uninstallTeam],
  );

  // Core decides who may approve, reject or withdraw. The hub reloads either way: a refused request is usually one that changed.
  const onRequest = useCallback(
    async (row: Pick<HubRequest, "requestId">, action: "approve" | "reject" | "withdraw", reason?: string): Promise<boolean> => {
      if (!isConnected) return false;
      const capturedSessionKey = sessionKeyRef.current;
      if (capturedSessionKey === "signed_out") return false;
      const without = <T,>(current: Readonly<Record<string, T>>) => {
        const { [row.requestId]: _gone, ...rest } = current;
        return rest;
      };
      setActing((current) => ({ ...current, [row.requestId]: true }));
      setActFailed(without);
      try {
        const trimmed = reason?.trim().slice(0, TEAM_REQUEST_REASON_MAX);
        const result = await decideRequest({ action, requestId: row.requestId, ...(action === "reject" && trimmed ? { reason: trimmed } : {}) });
        if (!isSameActiveSession(capturedSessionKey)) return false;
        if (result.state === "error") setActFailed((current) => ({ ...current, [row.requestId]: result.code }));
        else if (action === "reject" && rejectingRef.current === row.requestId) {
          // A reason typed in another row stays.
          setRejecting(null);
          setRejectReason("");
        }
        await queryClient.invalidateQueries({ queryKey: hubKey });
        return result.state !== "error";
      } catch {
        if (isSameActiveSession(capturedSessionKey)) setActFailed((current) => ({ ...current, [row.requestId]: "bad_response" }));
        return false;
      } finally {
        if (mountedRef.current) setActing(without);
      }
    },
    [decideRequest, hubKey, isConnected, isSameActiveSession, queryClient],
  );

  // The folder goes back to the server version. The daemon refuses when the copy changed after the member looked.
  const onDiscard = useCallback(
    async (item: Pick<TeamCard, "itemId" | "teamId" | "name">, treeHash: string | null, serverVersion?: number) => {
      if (!isConnected || treeHash === null) return;
      const capturedSessionKey = sessionKeyRef.current;
      if (capturedSessionKey === "signed_out") return;
      const without = <T,>(current: Readonly<Record<string, T>>) => {
        const { [item.itemId]: _gone, ...rest } = current;
        return rest;
      };
      setDiscarding((current) => ({ ...current, [item.itemId]: true }));
      setDiscardFailed(without);
      try {
        const result = await discardChanges({ teamId: item.teamId, name: item.name, treeHash, ...(serverVersion === undefined ? {} : { serverVersion }) });
        if (!isSameActiveSession(capturedSessionKey)) return;
        if (result.state === "error") setDiscardFailed((current) => ({ ...current, [item.itemId]: result }));
        await queryClient.invalidateQueries({ queryKey: hubKey });
      } catch {
        if (isSameActiveSession(capturedSessionKey)) setDiscardFailed((current) => ({ ...current, [item.itemId]: { code: "bad_response" } }));
      } finally {
        if (mountedRef.current) setDiscarding(without);
      }
    },
    [discardChanges, hubKey, isConnected, isSameActiveSession, queryClient],
  );
  const onChangeSent = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: hubKey });
  }, [hubKey, queryClient]);

  // The sync runs even when the screen was left meanwhile.
  const onPublished = useCallback(
    () => {
      const capturedSessionKey = publishSessionRef.current;
      void pullTeam({})
        .catch(() => undefined)
        .then((result) => {
          if (!isSameActiveSession(capturedSessionKey)) return;
          setPullFailedKey(result?.ok ? null : capturedSessionKey);
          void queryClient.invalidateQueries({ queryKey: hubKey });
        });
    },
    [hubKey, isSameActiveSession, pullTeam, queryClient],
  );
  const teamPlugins = useMemo(
    () =>
      hubData?.state === "connected"
        ? hubData.catalog
            .filter((item) => item.kind === "plugin")
            .map((item) => ({ teamId: item.teamId, name: item.name, teamName: item.teamName ?? item.teamId, description: item.description }))
        : [],
    [hubData],
  );

  const harnessLabel = (id: InventoryHarnessId) => t(`hub.harness.${id}`);
  // A changed copy that a newer version is waiting for: the card below names that version, so the status does not.
  const heldBack = (item: TeamCard) => {
    const kind = changeCardState(item)?.kind;
    return kind === "conflict" || kind === "stale";
  };
  const teamStateText = (item: TeamCard) =>
    changing[item.itemId] === "install"
      ? t("hub.installingPlugin")
      : changing[item.itemId] === "uninstall"
        ? t("hub.uninstallingPlugin")
        : teamStatusText(t, heldBack(item) ? { ...item, status: "current" } : item);
  const stateStyle = (item: TeamCard) => (item.status === "outdated" && !heldBack(item) ? styles.error : styles.muted);
  // A plugin the member asked for that has no copy here (the download or install failed) keeps its request, and the
  // request holds the name. It offers Retry and Cancel, never Install alone, so the request can always be cleared.
  const teamAction = (item: TeamCard, testID: string) => {
    const stuck = item.requested && !item.installed;
    const label = item.installed ? t("hub.uninstallPlugin") : stuck ? t("hub.retryPlugin") : t("hub.installPlugin");
    const disabled = !isConnected || changing[item.itemId] !== undefined;
    return (
      <>
        <Pressable
          testID={testID}
          accessibilityRole="button"
          accessibilityLabel={label}
          disabled={disabled}
          onPress={() => void onChange(item, item.installed ? "uninstall" : "install")}
          style={item.installed ? styles.ghost : styles.primary}
        >
          <Text style={item.installed ? styles.text : styles.primaryText}>{label}</Text>
        </Pressable>
        {stuck ? (
          <Pressable
            testID={`${testID}-cancel`}
            accessibilityRole="button"
            accessibilityLabel={t("hub.cancelPlugin")}
            disabled={disabled}
            onPress={() => void onChange(item, "uninstall")}
            style={styles.ghost}
          >
            <Text style={styles.text}>{t("hub.cancelPlugin")}</Text>
          </Pressable>
        ) : null}
      </>
    );
  };
  const teamFailure = (item: TeamCard) => {
    const failed = changeFailed[item.itemId];
    if (!failed) return null;
    const taken = failed.problems.find((problem) => problem.code === "name_taken");
    if (taken) {
      const holder = hubData?.state === "connected" ? hubData.catalog.find((entry) => entry.teamId === taken.teamId) : undefined;
      return <Text style={styles.error}>{t("hub.nameTaken", { team: holder?.teamName ?? taken.teamId ?? "" })}</Text>;
    }
    const tools = [...new Set(failed.problems.flatMap((problem) => (problem.targetId ? [harnessLabel(problem.targetId)] : [])))];
    const text = t(failed.action === "install" ? "hub.installFailed" : "hub.uninstallFailed");
    return <Text style={styles.error}>{tools.length > 0 ? `${text} ${t("hub.failedTools", { tools: tools.join(", ") })}` : text}</Text>;
  };
  // A tool that holds the plugin and does not run its hooks: a line for each, and one button that installs again.
  const hooksBlock = (item: TeamCard) => {
    if (item.hooksOff.length === 0) return null;
    const disabled = !isConnected || changing[item.itemId] !== undefined;
    return (
      <View testID={`hub-hooks-off:${item.itemId}`} style={{ gap: 8 }}>
        {item.hooksOff.map((tool) => (
          <Text key={tool} style={styles.error}>
            {t("hub.issue.plugin_hooks_off", { tool: harnessLabel(tool) })}
          </Text>
        ))}
        <View style={styles.row}>
          <Pressable testID={`hub-hooks-retry:${item.itemId}`} accessibilityRole="button" accessibilityLabel={t("hub.retryHooks")} disabled={disabled} onPress={() => void onChange(item, "install")} style={styles.primary}>
            <Text style={styles.primaryText}>{t("hub.retryHooks")}</Text>
          </Pressable>
        </View>
      </View>
    );
  };
  // Why the app did not merge the server version into the edited copy by itself, or did not yet.
  const mergeLines = ({ outcome, version, paths = [], code, backup }: HubSyncMerge) => {
    const line =
      // The folder changed during the merge, so a later pass merges it. The text of the code speaks of a look of the member.
      outcome === "waiting" || code === "changed_again" ? t("changes.mergeWaiting", { version })
      : outcome === "conflict" ? t(`changes.mergeConflict${paths.length === 1 ? "One" : "Many"}`, { version })
      // With a saved copy, "the folder could not be written. Nothing was lost" says too much.
      : code && !(code === "write_failed" && backup) ? t(changeErrorKey(code))
      : null;
    return (
      <View style={{ gap: 4 }}>
        {line ? <Text style={styles.warnNote}>{line}</Text> : null}
        {paths.length > 0 ? fileNames(t, paths, styles.warnNote) : null}
        {backup ? (
          <>
            <Text style={styles.warnNote}>{t("changes.useUnfinished")}</Text>
            <Text style={[styles.warnNote, { fontFamily: "Menlo", fontSize: 12.5 }]}>{backup}</Text>
          </>
        ) : null}
      </View>
    );
  };
  // What the member's own edits of a plugin copy are doing: the line, and the buttons that go with it.
  const changeBlock = (item: TeamCard) => {
    const state = changeCardState(item);
    const failed = discardFailed[item.itemId];
    // The path of a saved copy stays in view also when nothing else is left to say about the copy.
    if (!state) return failed?.backup ? discardRefusal(t, styles, failed) : null;
    const read: CardRead | undefined = changeReads?.[item.itemId] ?? (countsQuery.isError ? { error: "bad_response" } : undefined);
    const counts = read && "files" in read ? { files: read.files, skills: read.skills } : undefined;
    const working = discarding[item.itemId] === true;
    const button = (testID: string, label: string, onPress: () => void, primary = false, disabled = !isConnected || working, outline: object = styles.ghost) => (
      <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={label} disabled={disabled} onPress={onPress} style={primary ? styles.primary : outline}>
        <Text style={primary ? styles.primaryText : styles.text}>{label}</Text>
      </Pressable>
    );
    const send = (mode: "send" | "update", note?: string) => setChangeTarget({ mode, teamId: item.teamId, name: item.name, version: item.localVersion ?? item.version, ...(note ? { note } : {}) });
    const reviewButtons = (
      <>
        {button(`hub-change-review:${item.itemId}`, t("changes.review"), () => send("send"), true)}
        {button(`hub-change-discard:${item.itemId}`, working ? t("changes.discarding") : t("changes.discard"), () => void onDiscard(item, item.localHash), false, !isConnected || working || item.localHash === null)}
      </>
    );
    const requestButtons = (request: HubRequest) => (
      <>
        {button(`hub-change-view:${item.itemId}`, t("changes.viewChanges"), () => setChangeTarget({ mode: "view", requestId: request.requestId, name: item.name }))}
        {button(`hub-change-withdraw:${item.itemId}`, t("hub.requests.withdraw"), () => void onRequest(request, "withdraw"), false, !isConnected || acting[request.requestId] === true)}
      </>
    );
    // Only while the copy has changes: the tools then run the team version that the app holds for them.
    const toolsLine = item.toolsVersion === null ? null : <Text style={styles.muted}>{t("changes.toolsRun", { version: item.toolsVersion })}</Text>;
    let line: string;
    let next: string | null = null;
    let tone: "muted" | "error" = "muted";
    let buttons: React.ReactNode = null;
    switch (state.kind) {
      case "local":
        line = counts ? t("changes.cardLocal", counts) : t("changes.cardLocalPlain");
        tone = "error";
        buttons = reviewButtons;
        break;
      case "pending": {
        const time = clock(state.request.submittedAtMs);
        line = counts ? t("changes.cardPending", { time, ...counts }) : t("changes.cardPendingPlain", { time });
        buttons = (
          <>
            {button(`hub-change-view:${item.itemId}`, t("changes.viewChanges"), () => setChangeTarget({ mode: "view", requestId: state.request.requestId, name: item.name }))}
            {state.canUpdate ? button(`hub-change-update:${item.itemId}`, t("changes.updateRequest"), () => send("update", state.request.note)) : null}
            {button(`hub-change-withdraw:${item.itemId}`, t("hub.requests.withdraw"), () => void onRequest(state.request, "withdraw"), false, !isConnected || acting[state.request.requestId] === true)}
          </>
        );
        break;
      }
      case "approved":
        line = t("changes.cardApproved", { version: state.version });
        break;
      case "rejected":
        line = state.reason ? t("changes.cardRejected", { by: state.by || t("hub.dash"), reason: state.reason }) : t("changes.cardRejectedNoReason", { by: state.by || t("hub.dash") });
        tone = "error";
        buttons = reviewButtons;
        break;
      case "overtaken":
        line = t("changes.cardOvertaken", { time: clock(state.request.submittedAtMs) });
        buttons = requestButtons(state.request);
        break;
      case "resend":
        line = t("changes.cardOvertaken", { time: clock(state.request.submittedAtMs) });
        next = t("changes.resendMerged", { version: state.version });
        buttons = (
          <>
            {button(`hub-change-review:${item.itemId}`, t("changes.review"), () => send("send"), true)}
            {requestButtons(state.request)}
          </>
        );
        break;
      case "stale":
      case "conflict": {
        const known = read && "names" in read ? read : undefined;
        // Without the version the copy started from, every file would count as changed, so none is named.
        const names = known && known.baseVersion !== null ? known.names : [];
        const count = names.length === 0 ? "NoNames" : names.length === 1 ? "One" : "Many";
        // A conflict with no names has no text of its own: the app lacks the old version and cannot tell who changed what.
        const merge = item.merge?.outcome === "conflict" && !item.merge.paths?.length ? null : item.merge;
        // The tools have the server version already: one line says that and what the folder holds.
        const ahead = state.kind === "conflict" && item.toolsVersion === state.version && known !== undefined && !merge;
        const reason =
          merge && state.kind === "conflict" ? null
          : read && "error" in read ? t(changeErrorKey(read.error))
          : !known ? null
          : state.kind === "stale" ? t(`changes.stale${count}`, { time: clock(state.request.submittedAtMs) })
          : ahead ? t(`changes.toolsAhead${count}`, { version: state.version, base: item.localVersion ?? "" })
          : t(`changes.reason${count}`);
        const treeHash = known?.treeHash;
        return (
          <View testID={`hub-change:${item.itemId}`} style={[styles.warning, { gap: 8 }]}>
            {ahead ? null : toolsLine}
            <Text style={[styles.warnNote, { fontWeight: "700" }]}>{t("changes.newVersion", { version: state.version })}</Text>
            {reason ? <Text style={styles.warnNote}>{reason}</Text> : null}
            {names.length > 0 && !(merge && state.kind === "conflict") ? fileNames(t, names, styles.warnNote) : null}
            {known && state.kind === "stale" ? <Text style={styles.warnNote}>{t("changes.sendAgain")}</Text> : null}
            {merge ? mergeLines(merge) : null}
            {failed ? discardRefusal(t, styles, failed) : null}
            <View style={styles.row}>
              {button(`hub-change-compare:${item.itemId}`, t("changes.seeDifferences"), () => setCompareTarget({ teamId: item.teamId, name: item.name, version: state.version }), true)}
              {button(
                `hub-change-use:${item.itemId}`,
                working ? t("changes.discarding") : t("changes.useVersion", { version: state.version }),
                () => void onDiscard(item, treeHash ?? null, state.version),
                false,
                !isConnected || working || treeHash === undefined,
                styles.warnGhost,
              )}
            </View>
          </View>
        );
      }
    }
    return (
      <View testID={`hub-change:${item.itemId}`} style={{ gap: 8 }}>
        {toolsLine}
        <Text style={tone === "error" ? styles.error : styles.muted}>{line}</Text>
        {next ? <Text style={styles.muted}>{next}</Text> : null}
        {failed ? discardRefusal(t, styles, failed) : null}
        {buttons ? <View style={styles.row}>{buttons}</View> : null}
      </View>
    );
  };
  // Where the copy that the member replaced with the installed version is.
  const backupLine = (item: TeamCard) => {
    const at = savedCopy(item);
    if (at === null) return null;
    return (
      <View style={{ gap: 2 }}>
        {/* Only the merge that the app runs by itself writes a saved copy and the version before. */}
        <Text style={styles.muted}>{t(item.updatedFrom === null ? "changes.used" : "changes.merged", { version: item.version })}</Text>
        <Text style={[styles.muted, { fontFamily: "Menlo", fontSize: 12.5 }]}>{at}</Text>
      </View>
    );
  };
  // The line that tells a member their unchanged copy moved to a newer team version.
  const updateLine = (item: TeamCard) => {
    const notice = updateNotice(item);
    if (!notice) return null;
    const by = notice.by || t("hub.dash");
    const time = new Date(notice.atMs).toLocaleString(locale);
    return (
      <Text testID={`hub-update-notice:${item.itemId}`} style={styles.tagGood}>
        {notice.note ? t("history.notice", { version: notice.version, by, time, note: notice.note }) : t("history.noticeNoNote", { version: notice.version, by, time })}
      </Text>
    );
  };
  const scoreLabel = (value: ScoreView) => {
    if (value.kind === "insufficient") return t("hub.notEnough", { uses: value.uses });
    if (value.kind === "unscored") return t("hub.noScore");
    return value.score;
  };
  const mcpOn =
    mcpState.status === "loading"
      ? hubData?.state === "connected" && hubData.mcpEnabled
      : mcpEnabled(mcpState);

  const chips = (ids: readonly InventoryHarnessId[]) => (
    <View style={styles.row}>
      {ids.map((id) => (
        <View key={id} style={styles.chip}>
          <Text style={styles.chipText}>{harnessLabel(id)}</Text>
        </View>
      ))}
    </View>
  );

  const question = (value: ScoreView | "average") => (
    <Pressable accessibilityRole="button" accessibilityLabel={t("hub.whatIsScore")} onPress={() => setScore(value)}>
      <Text style={styles.link}>?</Text>
    </Pressable>
  );

  const clock = (atMs: number) => new Date(atMs).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  const requestStatusText = (row: HubRequest) => {
    // The whole catalog, not the cards: the search field filters those.
    const item = hubData?.state === "connected" ? hubData.catalog.find((entry) => entry.kind === "plugin" && entry.teamId === row.teamId && entry.name === row.name) : undefined;
    if (row.status === "pending" && item && overtaken(row, item.version)) return t("changes.cardOvertaken", { time: clock(row.submittedAtMs) });
    if (row.status === "approved") {
      return row.resultVersion !== undefined ? t("hub.requests.status.approved", { version: row.resultVersion }) : t("hub.requests.status.approvedPlain");
    }
    if (row.status === "rejected") return row.rejectReason ? t("hub.requests.status.rejectedReason", { reason: row.rejectReason }) : t("hub.requests.status.rejected");
    return t(`hub.requests.status.${row.status}`);
  };
  const requestHead = (row: HubRequest) => (
    <>
      <Text style={styles.text}>{row.teamName ? `${row.name} · ${row.teamName}` : row.name}</Text>
      {row.description ? <Text style={styles.muted}>{row.description}</Text> : null}
    </>
  );
  const requestFailure = (row: HubRequest) =>
    actFailed[row.requestId] ? <Text style={styles.error}>{t(`requestErrors.${actFailed[row.requestId]!}`)}</Text> : null;
  // For a team admin: what waits for a decision, with the files it holds and who sent it.
  const requestQueue =
    model.requests.review.length > 0 ? (
      <View testID="hub-requests-queue" style={{ gap: 8 }}>
        <Text style={styles.text}>{t("hub.requests.queueTitle", { count: model.requests.review.length })}</Text>
        <Text style={styles.lead}>{t("hub.requests.queueLead")}</Text>
        <View style={styles.list}>
          {model.requests.review.map((row) => {
            const busyRow = acting[row.requestId] === true;
            const open = rejecting === row.requestId;
            return (
              <View key={row.requestId} testID={`hub-request-${row.requestId}`} style={[styles.press, { paddingHorizontal: 12 }]}>
                <Pressable testID={`hub-request-open:${row.requestId}`} accessibilityRole="button" accessibilityLabel={row.name} onPress={() => setReviewId(row.requestId)} style={{ gap: 4 }}>
                  {requestHead(row)}
                  <Text style={styles.muted}>{t("hub.requests.by", { name: row.submittedBy || t("hub.dash") })}</Text>
                  <Text style={styles.muted}>{t("hub.requests.files", { count: row.fileCount, size: formatBytes(row.totalBytes) })}</Text>
                  <Text style={styles.muted}>{t("hub.requests.sentAt", { time: new Date(row.submittedAtMs).toLocaleString(locale) })}</Text>
                </Pressable>
                {requestFailure(row)}
                {open ? (
                  <View style={{ gap: 8 }}>
                    <TextInput
                      testID={`hub-request-reason:${row.requestId}`}
                      value={rejectReason}
                      onChangeText={(value) => setRejectReason(value.slice(0, TEAM_REQUEST_REASON_MAX))}
                      placeholder={t("hub.requests.reasonPlaceholder")}
                      style={styles.input}
                    />
                    <Text style={styles.muted}>{t("hub.requests.reasonCount", { count: rejectReason.length, max: TEAM_REQUEST_REASON_MAX })}</Text>
                    <View style={styles.row}>
                      <Pressable
                        testID={`hub-request-reject-confirm:${row.requestId}`}
                        accessibilityRole="button"
                        accessibilityLabel={t("hub.requests.rejectConfirm")}
                        disabled={busyRow}
                        onPress={() => void onRequest(row, "reject", rejectReason)}
                        style={styles.primary}
                      >
                        <Text style={styles.primaryText}>{busyRow ? t("hub.requests.working") : t("hub.requests.rejectConfirm")}</Text>
                      </Pressable>
                      <Pressable
                        testID={`hub-request-reject-cancel:${row.requestId}`}
                        accessibilityRole="button"
                        accessibilityLabel={t("hub.requests.cancel")}
                        disabled={busyRow}
                        onPress={() => { setRejecting(null); setRejectReason(""); }}
                        style={styles.ghost}
                      >
                        <Text style={styles.text}>{t("hub.requests.cancel")}</Text>
                      </Pressable>
                    </View>
                  </View>
                ) : (
                  <View style={styles.row}>
                    <Pressable
                      testID={`hub-request-approve:${row.requestId}`}
                      accessibilityRole="button"
                      accessibilityLabel={t("hub.requests.approve")}
                      disabled={busyRow || !isConnected}
                      onPress={() => void onRequest(row, "approve")}
                      style={styles.primary}
                    >
                      <Text style={styles.primaryText}>{busyRow ? t("hub.requests.working") : t("hub.requests.approve")}</Text>
                    </Pressable>
                    <Pressable
                      testID={`hub-request-reject:${row.requestId}`}
                      accessibilityRole="button"
                      accessibilityLabel={t("hub.requests.reject")}
                      disabled={busyRow || !isConnected}
                      onPress={() => { setRejecting(row.requestId); setRejectReason(""); }}
                      style={styles.ghost}
                    >
                      <Text style={styles.text}>{t("hub.requests.reject")}</Text>
                    </Pressable>
                  </View>
                )}
              </View>
            );
          })}
        </View>
      </View>
    ) : null;
  // For every member: where their own uploads stand, with the admin's reason when one was rejected.
  const requestsMine =
    model.requests.mine.length > 0 ? (
      <View testID="hub-requests-mine" style={{ gap: 8 }}>
        <Text style={styles.text}>{t("hub.requests.mineTitle")}</Text>
        <View style={styles.list}>
          {model.requests.mine.map((row) => (
            <View key={row.requestId} testID={`hub-upload-${row.requestId}`} style={[styles.press, { paddingHorizontal: 12 }]}>
              {requestHead(row)}
              <Text style={row.status === "rejected" || row.status === "stale" ? styles.error : styles.muted}>{requestStatusText(row)}</Text>
              <Text style={styles.muted}>{t("hub.requests.sentAt", { time: new Date(row.submittedAtMs).toLocaleString(locale) })}</Text>
              {requestFailure(row)}
              {row.status === "pending" ? (
                <View style={styles.row}>
                  <Pressable
                    testID={`hub-request-withdraw:${row.requestId}`}
                    accessibilityRole="button"
                    accessibilityLabel={t("hub.requests.withdraw")}
                    disabled={acting[row.requestId] === true || !isConnected}
                    onPress={() => void onRequest(row, "withdraw")}
                    style={styles.ghost}
                  >
                    <Text style={styles.text}>{acting[row.requestId] === true ? t("hub.requests.working") : t("hub.requests.withdraw")}</Text>
                  </Pressable>
                </View>
              ) : null}
            </View>
          ))}
        </View>
      </View>
    ) : null;

  let body = null;
  if (model.tab === "home") {
    body = (
      <View style={{ gap: 12 }}>
        <View style={styles.row}>
          <SettingsSelect
            label={t("hub.scopeLabel")}
            value={scope}
            options={[
              { label: t("hub.scopeMine"), value: "mine" },
              { label: t("hub.scopeTeam"), value: "team" },
            ]}
            onValueChange={(value) => setScope(value === "team" ? "team" : "mine")}
          />
          <SettingsSelect
            label={t("hub.periodLabel")}
            value={String(periodDays)}
            options={[
              { label: t("hub.days30"), value: "30" },
              { label: t("hub.days7"), value: "7" },
            ]}
            onValueChange={(value) => setPeriodDays(value === "7" ? 7 : 30)}
          />
        </View>
        {model.kpis.teamNote ? <Text style={styles.muted}>{t("hub.teamScopeEmpty")}</Text> : null}
        <View style={styles.kpis}>
          <View style={styles.card}>
            <Text style={styles.label}>{model.kpis.teamNote ? t("hub.kpiTeamPlugins") : t("hub.kpiSkills")}</Text>
            <Text style={styles.value}>{model.kpis.totalSkills}</Text>
          </View>
          <View style={styles.card}>
            <View style={styles.row}>
              <Text style={styles.label}>{t("hub.kpiScore")}</Text>
              {question("average")}
            </View>
            <Text style={styles.value}>{model.kpis.averageScore}</Text>
          </View>
          <View style={styles.card}>
            <Text style={styles.label}>{t("hub.kpiSessions")}</Text>
            <Text style={styles.value}>{model.kpis.sessions}</Text>
          </View>
          <View style={styles.card}>
            <Text style={styles.label}>{t("hub.kpiSuccess")}</Text>
            <Text style={styles.value}>{model.kpis.success}</Text>
          </View>
        </View>
        <View style={styles.panel}>
          <Text style={styles.label}>{t("hub.connTitle")}</Text>
          <Text style={styles.text}>{t("hub.connAm")}</Text>
          {model.connection.connected ? (
            <Text style={styles.text}>{model.connection.email ?? model.connection.username ?? t("hub.connected")}</Text>
          ) : (
            <Pressable accessibilityRole="button" accessibilityLabel={t("hub.openAccount")} onPress={openAccount}>
              <Text style={styles.link}>{t("hub.openAccount")}</Text>
            </Pressable>
          )}
          <Text style={styles.muted}>{t("hub.connSync")}</Text>
          <Text style={styles.text}>
            {model.connection.lastSync ? new Date(model.connection.lastSync).toLocaleString(locale) : t("hub.dash")}
          </Text>
          <Text style={styles.muted}>{t("hub.connHarness")}</Text>
          {model.connection.harnesses.length > 0 ? chips(model.connection.harnesses) : <Text style={styles.text}>{t("hub.dash")}</Text>}
          <View style={styles.row}>
            <Text style={styles.muted}>{t("hub.connMcp")}</Text>
            <Text style={styles.text}>{mcpOn ? t("hub.mcpOn") : t("hub.mcpOff")}</Text>
            <Pressable accessibilityRole="button" accessibilityLabel={t("hub.change")} onPress={() => setSettingsOpen(true)}>
              <Text style={styles.link}>{t("hub.change")}</Text>
            </Pressable>
          </View>
          <Text style={styles.muted}>{t("hub.connTracked")}</Text>
          <Text style={styles.text}>{model.connection.tracked}</Text>
          {model.connection.usageError ? (
            <Text style={styles.error}>{t("hub.usageUnavailable")} {branchLabel(t, model.connection.usageError)}</Text>
          ) : null}
          {model.connection.catalogError ? (
            <Text style={styles.error}>{t("hub.catalogUnavailable")} {branchLabel(t, model.connection.catalogError)}</Text>
          ) : null}
          {model.connection.inventoryError ? (
            <Text style={styles.error}>{t(`inventoryErrors.${model.connection.inventoryError}`)}</Text>
          ) : null}
        </View>
        <View style={styles.grid}>
          <View style={styles.gridCard}>
            <View style={styles.row}>
              <Text style={styles.text}>{t("hub.topTitle")}</Text>
              {question("average")}
            </View>
            {model.top.length === 0 ? <Text style={styles.muted}>{t("hub.noScore")}</Text> : null}
            {model.top.map((card) => (
              <Pressable key={card.key} accessibilityRole="button" accessibilityLabel={card.label} onPress={() => { setDetailTab("usage"); setSkillKey(card.key); }} style={styles.press}>
                <Text style={styles.text}>{card.label}</Text>
                {chips(card.harnesses)}
                <View style={styles.row}>
                  <Text style={styles.text}>{scoreLabel(card.score)}</Text>
                  {question(card.score)}
                </View>
              </Pressable>
            ))}
            <Pressable accessibilityRole="link" accessibilityLabel={t("hub.allSkills")} onPress={() => selectTab("skills")}>
              <Text style={styles.link}>{t("hub.allSkills")}</Text>
            </Pressable>
          </View>
          <View style={styles.gridCard}>
            <Text style={styles.text}>{t("hub.recentTitle")}</Text>
            {model.recent.length === 0 ? <Text style={styles.muted}>{t("hub.noUsage")}</Text> : null}
            {model.recent.map((item, index) => (
              <View key={`${item.skillName}:${item.usedAtMs ?? "na"}:${index}`} style={styles.press}>
                <Text style={styles.text}>{item.skillName}</Text>
                <Text style={styles.muted}>{item.harness ? harnessLabel(item.harness) : t("hub.dash")}</Text>
                <Text style={styles.text}>{item.outcome ? t(`hub.outcome.${item.outcome}`) : t("hub.dash")}</Text>
              </View>
            ))}
          </View>
        </View>
      </View>
    );
  } else if (model.tab === "skills") {
    body = (
      <View style={{ gap: 12 }}>
        {people && chosenPerson !== undefined ? <SyncedPersonSelect people={people} value={chosenPerson} styles={styles} onChange={setSyncedPerson} /> : null}
        {/* The cards below are the skills of this machine, so they are not shown as those of another person. */}
        {chosenPerson !== selfId ? null : (
        <>
        <Text style={styles.lead}>{t("hub.myLead")}</Text>
        <View style={styles.row}>
          <TextInput value={skillQuery} onChangeText={(value) => { setSkillQuery(value); setSkillLimit(SKILL_PAGE); setPluginLimit(PLUGIN_PAGE); }} placeholder={t("hub.searchSkills")} style={styles.input} />
          <SettingsSelect
            label={t("hub.sourceLabel")}
            value={sourceFilter}
            options={[
              { label: t("hub.filterAll"), value: "all" },
              { label: t("hub.filterMine"), value: "mine" },
              { label: t("hub.filterExternal"), value: "external" },
            ]}
            onValueChange={(value) => setSourceFilter(value === "mine" || value === "external" ? value : "all")}
          />
        </View>
        <Text style={styles.text}>{t("hub.skillsCount", { count: model.skillTotal })}</Text>
        {model.connection.inventoryError ? (
          <Text style={styles.error}>{t(`inventoryErrors.${model.connection.inventoryError}`)}</Text>
        ) : null}
        {model.skills.length === 0 ? <Text style={styles.muted}>{t("hub.skillsEmpty")}</Text> : null}
        {model.skills.length > 0 ? (
          <View style={styles.list}>
            {model.skills.slice(0, skillLimit).map((card) => (
              <Pressable
                key={card.key}
                testID={`hub-skill-row-${card.key}`}
                accessibilityRole="button"
                accessibilityLabel={card.label}
                onPress={() => { setDetailTab("usage"); setSkillKey(card.key); }}
                style={styles.listRow}
              >
                <View style={styles.listMain}>
                  <Text style={styles.text}>{card.name}</Text>
                  <Text numberOfLines={1} style={styles.muted}>
                    {t("hub.source")}: {card.sources.map((source) => t(`inventorySources.${source}`)).join(" · ")}
                  </Text>
                </View>
                {chips(card.harnesses)}
                <Text style={styles.text}>{scoreLabel(card.score)}</Text>
                {card.uses > 0 ? <Text style={styles.text}>{t("hub.uses", { count: card.uses })}</Text> : null}
                {question(card.score)}
              </Pressable>
            ))}
          </View>

        ) : null}
        {model.skills.length > skillLimit ? (
          <Pressable testID="hub-skills-more" accessibilityRole="button" onPress={() => setSkillLimit((n) => n + SKILL_PAGE)} style={styles.ghost}>
            <Text style={styles.tabText}>{t("hub.showMore", { count: model.skills.length - skillLimit })}</Text>
          </Pressable>
        ) : null}
        {model.omittedSkills > 0 ? <Text style={styles.muted}>{t("hub.installed.omitted", { count: model.omittedSkills })}</Text> : null}
        {model.installed.groups.length > 0 || model.installed.error ? (
          <View style={{ gap: 8 }}>
            <Text style={styles.text}>
              {t("hub.installed.title", { plugins: model.installed.pluginTotal, skills: model.installed.skillTotal })}
            </Text>
            <Text style={styles.lead}>{t("hub.installed.lead")}</Text>
            {model.installed.error ? <Text style={styles.muted}>{t("hub.installed.loadFailed")}</Text> : null}
            <View style={styles.list}>
              {model.installed.groups.slice(0, pluginLimit).map((group) => {
                const open = openPlugins.includes(group.name);
                const shown = skillLimits[group.name] ?? PLUGIN_SKILL_PAGE;
                return (
                  <View key={group.name}>
                    <View style={styles.listHead}>
                      <Pressable
                        testID={`hub-plugin-${group.name}`}
                        accessibilityRole="button"
                        accessibilityLabel={group.name}
                        onPress={() => setOpenPlugins((current) => (current.includes(group.name) ? current.filter((name) => name !== group.name) : [...current, group.name]))}
                        style={styles.listHeadMain}
                      >
                        <Text style={styles.muted}>{open ? "▾" : "▸"}</Text>
                        <Text style={styles.text}>{group.name}</Text>
                        {group.version ? <Text style={styles.muted}>{t("hub.version", { version: group.version })}</Text> : null}
                        <View style={styles.chip}>
                          <Text style={styles.chipText}>{t("hub.installed.claudeCode")}</Text>
                        </View>
                        <Text style={styles.muted}>{t("hub.installed.skillsCount", { count: group.skillCount })}</Text>
                      </Pressable>
                      {group.managed ? (
                        <Text style={styles.tagGood}>{t("hub.installed.managed")}</Text>
                      ) : (
                        <Pressable
                          testID={`hub-publish-plugin-${group.name}`}
                          accessibilityRole="button"
                          accessibilityLabel={t("hub.installed.publish")}
                          disabled={!isConnected || group.block !== null}
                          onPress={() => { publishSessionRef.current = sessionKeyRef.current; setPublishSkill(null); setPublishPlugin(group.key); setPublishOpen(true); }}
                          style={styles.primary}
                        >
                          <Text style={styles.primaryText}>{t("hub.installed.publish")}</Text>
                        </Pressable>
                      )}
                    </View>
                    {group.managed ? <Text style={[styles.muted, { paddingHorizontal: 10, paddingBottom: 8 }]}>{t("hub.installed.alsoClaude")}</Text> : null}
                    {!group.managed && group.otherTeam ? (
                      <Text style={[styles.muted, { paddingHorizontal: 10, paddingBottom: 8 }]}>
                        {t("hub.installed.otherTeam", { team: group.otherTeam, plugin: group.name })}
                      </Text>
                    ) : null}
                    {!group.managed && group.block ? (
                      <Text style={[styles.muted, { paddingHorizontal: 10, paddingBottom: 8 }]}>{t(`hub.installed.blocked.${group.block}`)}</Text>
                    ) : null}
                    {open
                      ? group.skills.slice(0, shown).map((skill) => {
                          const row = (
                            <>
                              <View style={styles.listMain}>
                                <Text style={styles.text}>{skill.name}</Text>
                                {skill.description ? <Text numberOfLines={1} style={styles.muted}>{skill.description}</Text> : null}
                              </View>
                              <Text style={styles.text}>{scoreLabel(skill.score)}</Text>
                              {skill.uses > 0 ? <Text style={styles.text}>{t("hub.uses", { count: skill.uses })}</Text> : null}
                            </>
                          );
                          return skill.hasCard ? (
                            <Pressable
                              key={skill.key}
                              testID={`hub-skill-row-${skill.key}`}
                              accessibilityRole="button"
                              accessibilityLabel={skill.key}
                              onPress={() => { setDetailTab("usage"); setSkillKey(skill.key); }}
                              style={styles.listRow}
                            >
                              {row}
                            </Pressable>
                          ) : (
                            <View key={skill.key} testID={`hub-skill-row-${skill.key}`} style={styles.listRow}>
                              {row}
                            </View>
                          );
                        })
                      : null}
                    {open && group.skills.length > shown ? (
                      <Pressable
                        testID={`hub-plugin-more-skills-${group.name}`}
                        accessibilityRole="button"
                        onPress={() => setSkillLimits((current) => ({ ...current, [group.name]: group.skills.length }))}
                        style={styles.listRow}
                      >
                        <Text style={styles.link}>{t("hub.installed.moreSkills", { count: group.skills.length - shown })}</Text>
                      </Pressable>
                    ) : null}
                  </View>
                );
              })}
            </View>
            {model.installed.groups.length > pluginLimit ? (
              <Pressable testID="hub-plugins-more" accessibilityRole="button" onPress={() => setPluginLimit(model.installed.groups.length)} style={styles.ghost}>
                <Text style={styles.tabText}>{t("hub.installed.morePlugins", { count: model.installed.groups.length - pluginLimit })}</Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}
        {model.plugins.length > 0 ? (
          <View style={{ gap: 8 }}>
            <Text style={styles.text}>{t("hub.pluginsTitle")}</Text>
            <View style={styles.list}>
              {model.plugins.map((plugin) => (
                <View key={plugin.name} style={styles.listRow}>
                  <View style={styles.listMain}>
                    <Text style={styles.text}>{plugin.name}</Text>
                    <Text style={styles.muted}>{t("hub.version", { version: plugin.version })}</Text>
                  </View>
                  <Text style={styles.muted}>{t("hub.synced", { version: plugin.version })}</Text>
                </View>
              ))}
            </View>
          </View>
        ) : model.installed.all.length === 0 ? (
          <View style={{ gap: 8 }}>
            <Text style={styles.text}>{t("hub.pluginsTitle")}</Text>
            <Text style={styles.muted}>{t("hub.pluginsEmpty")}</Text>
          </View>
        ) : null}
        </>
        )}
        {isConnected ? (
          <SyncedSkillsSection
            key={`synced:${sessionKey}:${chosenPerson}`}
            person={chosenName ?? ""}
            own={chosenPerson === selfId}
            list={peopleQuery.data?.state === "signed_out" ? peopleQuery.data : chosenSynced.data}
            failed={peopleFailed || (chosenSynced.isError && !chosenSynced.data)}
            styles={styles}
            onChanged={() => queryClient.invalidateQueries({ queryKey: [...hubKey, "synced"] })}
            onCompare={(teamId, pair) => setSyncedDialog({ view: "compare", teamId, pair, fromInbox: false, session: sessionKey })}
            pushed={pushedMerge?.session === sessionKey && chosenPerson === selfId ? pushedMerge : null}
            onPull={(teamId, target) => setPulling({ ...target, teamId, fromInbox: false, session: sessionKey })}
            onImprove={(target) => setImproving({ target, owner: chosenName ?? "", fromInbox: false, session: sessionKey })}
          />
        ) : null}
      </View>
    );
  } else if (model.tab === "team") {
    body = (
      <View style={{ gap: 12 }}>
        <View style={styles.row}>
          <Text style={[styles.lead, { flexGrow: 1, flexShrink: 1 }]}>{t("hub.teamLead")}</Text>
          <Pressable
            testID="hub-upload"
            accessibilityRole="button"
            accessibilityLabel={t("publish.upload")}
            disabled={!isConnected}
            onPress={() => { publishSessionRef.current = sessionKeyRef.current; setPublishSkill(null); setPublishPlugin(null); setPublishOpen(true); }}
            style={styles.primary}
          >
            <Text style={styles.primaryText}>{t("publish.upload")}</Text>
          </Pressable>
        </View>
        <TextInput value={teamQuery} onChangeText={setTeamQuery} placeholder={t("hub.teamSearch")} style={styles.input} />
        {model.connection.catalogError ? (
          <Text style={styles.error}>{t("hub.catalogUnavailable")} {branchLabel(t, model.connection.catalogError)}</Text>
        ) : null}
        {model.teamPullListFailed ? <Text style={styles.error}>{t("hub.pullListFailed")}</Text> : null}
        {pullFailed ? <Text style={styles.error}>{t("hub.pullFailed")}</Text> : null}
        {/* A rescan that fails before the pull leaves the cards unchanged, so its error belongs here too. */}
        {model.connection.inventoryError ? (
          <Text style={styles.error}>{t(`inventoryErrors.${model.connection.inventoryError}`)}</Text>
        ) : null}
        {model.requests.error ? (
          <Text style={styles.error}>{t("hub.requests.unavailable")} {branchLabel(t, model.requests.error)}</Text>
        ) : null}
        {requestQueue}
        {requestsMine}
        {model.team.length === 0 ? <Text style={styles.muted}>{t("hub.teamEmpty")}</Text> : null}
        <View style={styles.grid}>
        {model.team.map((item) => (
          <View key={item.itemId} style={styles.gridCard}>
            {/* The button is not inside the Pressable that opens the detail, so a press never does both. */}
            <Pressable accessibilityRole="button" accessibilityLabel={item.name} onPress={() => setTeamId(item.itemId)} style={{ gap: 8 }}>
              <Text style={styles.text}>{item.name}</Text>
              <Text style={styles.muted}>{item.description}</Text>
              {heldBack(item) ? null : <Text style={styles.muted}>{t("hub.version", { version: item.version })}</Text>}
              <Text style={styles.muted}>{t("hub.updatedBy", { name: item.updatedBy || t("hub.dash") })}</Text>
              <Text style={stateStyle(item)}>{teamStateText(item)}</Text>
              {updateLine(item)}
              {backupLine(item)}
              {item.tools.length > 0 ? <Text style={styles.muted}>{t("hub.tools", { tools: item.tools.map(harnessLabel).join(", ") })}</Text> : null}
              {problems(item).length > 0 ? <Text style={styles.error}>{t("hub.issueCount", { count: problems(item).length })}</Text> : null}
              {item.issues.some((issue) => issue.code === "replaced_local_copy") ? <Text style={styles.muted}>{t("hub.issue.replaced_local_copy")}</Text> : null}
              {item.issues.map((issue) =>
                issue.removedSkills ? (
                  <Text key={issue.code} style={styles.muted}>
                    {t(`hub.issue.${issue.code}`, { skills: issue.removedSkills.join(", "), plugin: item.name })}
                  </Text>
                ) : issue.cause ? (
                  <Text key={issue.code} style={styles.error}>
                    {causeText(t, issue.cause, issue.targetId)}
                  </Text>
                ) : null,
              )}
            </Pressable>
            {teamFailure(item)}
            {hooksBlock(item)}
            {changeBlock(item)}
            <View style={styles.row}>
              {item.kind === "plugin" ? (
                <Pressable testID={`hub-history:${item.itemId}`} accessibilityRole="button" accessibilityLabel={t("history.button")} disabled={!isConnected} onPress={() => setHistoryTarget({ teamId: item.teamId, name: item.name })} style={styles.ghost}>
                  <Text style={styles.text}>{t("history.button")}</Text>
                </Pressable>
              ) : null}
              {teamAction(item, `hub-team-action:${item.itemId}`)}
            </View>
          </View>
        ))}
        </View>
        <Text style={styles.muted}>{t("hub.pluginOnlyTeam")}</Text>
        {teamSkills?.supported ? (
          <TeamSkillsSection skills={teamSkills.skills} failed={!teamSkills.ok} styles={styles} onOpen={(row) => setCopyTarget(row.name)} />
        ) : null}
      </View>
    );
  } else {
    body = (
      <View style={{ gap: 12 }}>
        <Text style={styles.title}>{t("hub.healthTitle")}</Text>
        <Text style={styles.lead}>{t("hub.healthLead")}</Text>
        <View style={styles.kpis}>
          {[t("hub.kpiSkills"), t("hub.kpiScore"), t("hub.kpiSessions"), t("hub.kpiSuccess")].map((label) => (
            <View key={label} style={styles.card}>
              <Text style={styles.label}>{label}</Text>
              <Text style={styles.value}>{t("hub.dash")}</Text>
            </View>
          ))}
        </View>
        <View style={styles.grid}>
          {[t("hub.helping"), t("hub.look"), t("hub.contributors")].map((label) => (
            <View key={label} style={styles.gridCard}>
              <Text style={styles.text}>{label}</Text>
              <Text style={styles.muted}>{model.healthEmpty ? t("hub.healthEmpty") : t("hub.dash")}</Text>
            </View>
          ))}
        </View>
      </View>
    );
  }

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <View style={styles.top}>
        <Icon name="Brain" />
        <Text style={styles.title}>{t("hub.title")}</Text>
        <Pressable accessibilityRole="button" accessibilityLabel={t("hub.rescan")} disabled={busy || !isConnected} onPress={() => void onRescan()} style={styles.ghost}>
          <Text style={styles.text}>{t("hub.rescan")}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel={t("hub.inbox")} onPress={() => { setInboxFilter(null); setInboxOpen(true); }} style={styles.ghost}>
          <Text style={styles.text}>{t("hub.inbox")}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel={t("hub.settings")} onPress={() => setSettingsOpen(true)} style={styles.ghost}>
          <Text style={styles.text}>{t("hub.settings")}</Text>
        </Pressable>
      </View>
      <View style={styles.tabs}>
        {HUB_TABS.map((tab) => {
          const on = hubBarTab(model.tab) === tab;
          // Admins see how many requests wait for them on the tab that holds them.
          const waiting = tab === "manage" ? model.requests.pending : 0;
          return (
            <Pressable
              key={tab}
              testID={`hub-tab-${tab}`}
              accessibilityRole="button"
              accessibilityLabel={waiting > 0 ? t("hub.nav.teamWaiting", { count: waiting }) : t(`hub.nav.${tab}`)}
              // A press on the open managing tab keeps its part.
              onPress={() => selectTab(tab !== "manage" ? tab : on ? model.tab : "skills")}
              style={on ? styles.tabOn : styles.tab}
            >
              <Text style={on ? styles.tabTextOn : styles.tabText}>{t(`hub.nav.${tab}`)}</Text>
              {waiting > 0 ? (
                <View testID="hub-tab-badge" style={styles.chip}>
                  <Text style={styles.chipText}>{waiting}</Text>
                </View>
              ) : null}
            </Pressable>
          );
        })}
      </View>
      {hubBarTab(model.tab) === "manage" ? (
        <View style={{ gap: 12 }}>
          <Text style={styles.title}>{t("hub.nav.manage")}</Text>
          <View style={styles.row}>
            {HUB_PARTS.map((part) => {
              const on = model.tab === part;
              const waiting = part === "team" ? model.requests.pending : 0;
              return (
                <Pressable
                  key={part}
                  testID={`hub-part-${part}`}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: on }}
                  onPress={() => selectTab(part)}
                  style={on ? styles.tabOn : styles.tab}
                >
                  <Text style={on ? styles.tabTextOn : styles.tabText}>{t(part === "skills" ? "hub.parts.skill" : "hub.parts.plugin")}</Text>
                  {waiting > 0 ? (
                    <View testID="hub-part-badge" style={styles.chip}>
                      <Text style={styles.chipText}>{waiting}</Text>
                    </View>
                  ) : null}
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : null}
      {model.loading ? <ActivityIndicator /> : null}
      {model.loadFailed ? <Text style={styles.error}>{t("hub.loadFailed")}</Text> : null}
      {model.signedOut && !model.loading ? (
        <View style={styles.row}>
          <Text style={styles.muted}>{t("hub.signedOut")}</Text>
          <Pressable accessibilityRole="button" accessibilityLabel={t("hub.openAccount")} onPress={openAccount}>
            <Text style={styles.link}>{t("hub.openAccount")}</Text>
          </Pressable>
        </View>
      ) : null}
      {(isConnected && inventoryQuery.isFetching) || busy ? <Text style={styles.muted}>{t("localSkillsScanning")}</Text> : null}
      {body}
      <Modal open={inboxOpen} title={t("hub.inbox")} onOpenChange={setInboxOpen}>
        <Modal.Content>
          <View style={styles.row}>
            {(["action", "all"] as const).map((filter) => {
              const on = shownFilter === filter;
              const label = t(filter === "action" ? "hub.inboxNeeds" : "hub.inboxAll");
              return (
                <Pressable
                  key={filter}
                  testID={`inbox-filter-${filter}`}
                  accessibilityRole="button"
                  accessibilityLabel={label}
                  accessibilityState={{ selected: on }}
                  onPress={() => setInboxFilter(filter)}
                  style={on ? styles.tabOn : styles.tab}
                >
                  <Text style={on ? styles.tabTextOn : styles.tabText}>{label}</Text>
                </Pressable>
              );
            })}
          </View>
          {inbox.length === 0 ? <Text style={styles.muted}>{t("hub.inboxEmpty")}</Text> : null}
          <SkillInbox
            entries={inbox}
            styles={styles}
            onChoose={onChooseCopy}
            onSameName={(view, card) => {
              setInboxOpen(false);
              setSyncedDialog({ view, teamId: card.teamId, pair: card.pair, fromInbox: true, session: sessionKey });
            }}
            onImprove={(card) => {
              setInboxOpen(false);
              // A card of the Inbox is of the person who is signed in.
              setImproving({ target: card.target, owner: self!.username, fromInbox: true, session: sessionKey });
            }}
            onPull={(card) => {
              setInboxOpen(false);
              setPulling({ ...card.pull, teamId: card.teamId, fromInbox: true, session: sessionKey });
            }}
          />
        </Modal.Content>
      </Modal>
      <SyncedDialog
        // Keyed by the session that opened it, so another account never sees it. A merge is drawn in its place.
        target={syncedDialog?.session === sessionKey && !mergeOpen ? syncedDialog : null}
        onMerge={(target) => setSyncedMerge({ ...target, session: sessionKey })}
        styles={styles}
        onView={(view) => setSyncedDialog((current) => current && { ...current, view })}
        onClose={() => {
          if (syncedDialog?.fromInbox) setInboxOpen(true);
          setSyncedDialog(null);
        }}
      />
      <ImprovementDialog
        target={improving?.session === sessionKey ? improving.target : null}
        owner={improving?.owner ?? ""}
        styles={styles}
        onClose={() => {
          if (improving?.fromInbox) setInboxOpen(true);
          setImproving(null);
        }}
        onChanged={() => queryClient.invalidateQueries({ queryKey: [...hubKey, "synced"] })}
      />
      <SyncedPullDialog
        target={pulling?.session === sessionKey ? pulling : null}
        styles={styles}
        onClose={() => {
          if (pulling?.fromInbox) setInboxOpen(true);
          setPulling(null);
        }}
        onChanged={() => queryClient.invalidateQueries({ queryKey: [...hubKey, "synced"] })}
      />
      <SyncedMergeDialog
        target={mergeOpen ? syncedMerge : null}
        styles={styles}
        onClose={() => setSyncedMerge(null)}
        onPushed={(version) => {
          const { teamId, name, mineVersion, otherVersion } = syncedMerge!;
          setPushedMerge({ teamId, name, version, from: [mineVersion, otherVersion], session: sessionKey });
          setSyncedDialog(null);
          setSyncedMerge(null);
          void queryClient.invalidateQueries({ queryKey: [...hubKey, "synced"] });
        }}
        onCompareAgain={() => void compareAgain(syncedMerge!.teamId, syncedMerge!.skillId)}
      />
      <CopySkillDialog
        skill={copyRow}
        copies={copyState?.copies ?? []}
        styles={styles}
        onCopy={onCopySkill}
        onCancel={(copyId) => onChooseCopy(copyId, "cancel")}
        onClose={() => setCopyTarget(null)}
      />
      <Modal open={settingsOpen} title={t("hub.settings")} onOpenChange={setSettingsOpen}>
        <Modal.Content>
          <Text style={styles.lead}>{t("hub.settingsLead")}</Text>
          {mcpState.status === "loading" ? null : (
            <SettingsSwitch
              label={t("mcpSwitch")}
              value={mcpEnabled(mcpState)}
              onValueChange={toggleMcp}
              disabled={mcpState.status !== "ready" || mcpState.saving}
              error={mcpState.status === "ready" ? mcpState.saveError : mcpState.error}
            />
          )}
          <Text style={styles.muted}>
            {statusQuery.data?.state === "connected"
              ? (statusQuery.data.account.email ?? statusQuery.data.account.username)
              : t("hub.signedOut")}
          </Text>
          <Pressable accessibilityRole="button" accessibilityLabel={t("hub.openAccount")} onPress={openAccount} style={styles.primary}>
            <Text style={styles.primaryText}>{t("hub.openAccount")}</Text>
          </Pressable>
        </Modal.Content>
      </Modal>
      <Modal open={score !== null} title={t("hub.scoreTitle")} onOpenChange={(open) => { if (!open) setScore(null); }}>
        <Modal.Content>{score ? <ScoreCopy score={score} /> : null}</Modal.Content>
      </Modal>
      <Modal open={selected !== null} title={selected?.label ?? t("hub.parts.skill")} onOpenChange={(open) => { if (!open) setSkillKey(null); }}>
        <Modal.Content>
          {selected ? (
            <View style={{ gap: 8 }}>
              <Text style={styles.label}>{t("hub.kpiScore")}</Text>
              <Text style={styles.value}>{scoreLabel(selected.score)}</Text>
              <ScoreCopy score={selected.score} />
              {isConnected && selected.plugin === null && selected.sources.some((source) => source !== "third_party_plugin") ? (
                <Pressable
                  testID="hub-add-to-plugin"
                  accessibilityRole="button"
                  accessibilityLabel={t("publish.addToTeamPlugin")}
                  onPress={() => { const name = selected.name; publishSessionRef.current = sessionKeyRef.current; setSkillKey(null); setPublishPlugin(null); setPublishSkill(name); setPublishOpen(true); }}
                  style={styles.ghost}
                >
                  <Text style={styles.text}>{t("publish.addToTeamPlugin")}</Text>
                </Pressable>
              ) : null}
              {selectedGroup ? (
                selectedGroup.managed ? (
                  <Text style={styles.tagGood}>{t("hub.installed.managed")}</Text>
                ) : selectedGroup.block ? (
                  <Text style={styles.muted}>{t(`hub.installed.blocked.${selectedGroup.block}`)}</Text>
                ) : isConnected ? (
                  <Pressable
                    testID="hub-publish-plugin"
                    accessibilityRole="button"
                    accessibilityLabel={t("hub.installed.publishPlugin", { plugin: selectedGroup.name })}
                    onPress={() => { publishSessionRef.current = sessionKeyRef.current; setSkillKey(null); setPublishSkill(null); setPublishPlugin(selectedGroup.key); setPublishOpen(true); }}
                    style={styles.ghost}
                  >
                    <Text style={styles.text}>{t("hub.installed.publishPlugin", { plugin: selectedGroup.name })}</Text>
                  </Pressable>
                ) : null
              ) : null}
              {chips(selected.harnesses)}
              {selected.sources.map((source) => (
                <Text key={source} style={styles.muted}>{t(`inventorySources.${source}`)}</Text>
              ))}
              <View style={styles.row}>
                <Pressable accessibilityRole="button" accessibilityLabel={t("hub.detailUsage")} onPress={() => setDetailTab("usage")}>
                  <Text style={styles.text}>{t("hub.detailUsage")}</Text>
                </Pressable>
                <Pressable accessibilityRole="button" accessibilityLabel={t("hub.detailChanges")} onPress={() => setDetailTab("changes")}>
                  <Text style={styles.text}>{t("hub.detailChanges")}</Text>
                </Pressable>
              </View>
              {detailTab === "usage" ? (
                history.length === 0 ? <Text style={styles.muted}>{t("hub.noUsage")}</Text> : history.map((item, index) => (
                  <Text key={`${item.usedAtMs ?? "na"}:${index}`} style={styles.text}>
                    {item.outcome ? t(`hub.outcome.${item.outcome}`) : t("hub.dash")}
                  </Text>
                ))
              ) : (
                <Text style={styles.muted}>{t("hub.noChanges")}</Text>
              )}
            </View>
          ) : null}
        </Modal.Content>
      </Modal>
      <Modal open={selectedTeam !== null} title={selectedTeam?.name ?? t("hub.parts.plugin")} onOpenChange={(open) => { if (!open) setTeamId(null); }}>
        <Modal.Content>
          {selectedTeam ? (
            <View style={{ gap: 8 }}>
              <Text style={styles.text}>{selectedTeam.description}</Text>
              <Text style={styles.muted}>{t("hub.version", { version: selectedTeam.version })}</Text>
              <Text style={styles.muted}>{t("hub.updatedBy", { name: selectedTeam.updatedBy || t("hub.dash") })}</Text>
              <Text style={stateStyle(selectedTeam)}>{teamStateText(selectedTeam)}</Text>
              {selectedTeam.tools.length > 0 ? (
                <Text style={styles.muted}>{t("hub.tools", { tools: selectedTeam.tools.map(harnessLabel).join(", ") })}</Text>
              ) : null}
              {selectedTeam.issues.map((issue) => (
                <Text key={`${issue.code}:${issue.targetId ?? ""}`} style={isNote(issue) ? styles.muted : styles.error}>
                  {/* The text of hooks that are off names its tool itself. */}
                  {issue.targetId && issue.code !== "plugin_hooks_off" ? `${harnessLabel(issue.targetId)}: ` : ""}
                  {issue.removedSkills
                    ? t(`hub.issue.${issue.code}`, { skills: issue.removedSkills.join(", "), plugin: selectedTeam.name })
                    : issue.cause
                      ? causeText(t, issue.cause, issue.targetId)
                      : issue.code === "plugin_hooks_off" && issue.targetId
                        ? t(`hub.issue.${issue.code}`, { tool: harnessLabel(issue.targetId) })
                        : t(`hub.issue.${issue.code}`)}
                </Text>
              ))}
              {teamFailure(selectedTeam)}
              {teamAction(selectedTeam, "hub-team-action-item")}
            </View>
          ) : null}
        </Modal.Content>
      </Modal>
      <ReviewRequestDialog
        key={`review:${sessionKey}`}
        request={reviewRequest}
        catalogVersion={reviewCatalogVersion}
        busy={reviewId !== null && acting[reviewId] === true}
        failure={reviewId !== null ? (actFailed[reviewId] ?? null) : null}
        styles={styles}
        onDecide={(action, reason) => (reviewId === null ? Promise.resolve(false) : onRequest({ requestId: reviewId }, action, reason))}
        onClose={() => setReviewId(null)}
      />
      <HistoryDialog key={`history:${sessionKey}`} target={isConnected ? historyTarget : null} styles={styles} onClose={() => setHistoryTarget(null)} />
      <CompareDialog
        key={`compare:${sessionKey}`}
        target={isConnected ? compareTarget : null}
        styles={styles}
        onClose={() => setCompareTarget(null)}
        onMerge={(next) => {
          setCompareTarget(null);
          setMergeTarget({ teamId: next.teamId, name: next.name });
        }}
        onDiscarded={(replaced) => {
          // A failure that the card still shows from an earlier press is over once the copy was replaced here.
          const card = replaced ? model.team.find((item) => item.teamId === compareTarget?.teamId && item.name === compareTarget?.name) : undefined;
          if (card) setDiscardFailed(({ [card.itemId]: _gone, ...rest }) => rest);
          onChangeSent();
        }}
      />
      <MergeDialog key={`merge:${sessionKey}`} target={isConnected ? mergeTarget : null} styles={styles} onClose={() => setMergeTarget(null)} onAccepted={onChangeSent} />
      <SendChangeDialog key={`change:${sessionKey}`} target={isConnected ? changeTarget : null} styles={styles} onClose={() => setChangeTarget(null)} onSent={onChangeSent} />
      <PublishDialog
        key={sessionKey}
        open={publishOpen && isConnected}
        skillName={publishSkill}
        pluginKey={publishPlugin}
        teamPlugins={teamPlugins}
        catalogError={model.connection.catalogError}
        styles={styles}
        onClose={() => setPublishOpen(false)}
        onPublished={onPublished}
      />
    </ScrollView>
  );
}
