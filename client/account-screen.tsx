import { useCallback, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  openExternalUrl,
  useRpc,
  useSettings,
  useTranslation,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import {
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
  copyText,
  useToast,
} from "@getpaseo/plugin/client/ui";
import type { HarnessId } from "../shared/harness";
import { AddAccountView } from "../shared/add-account";
import { accountsRpc, switchAccountRpc, watchdogRpc, addAccountCancelRpc, addAccountCodeRpc, addAccountStartRpc, addAccountStatusRpc, installHookRpc, loginRpc, logoutRpc, pollRpc, statusRpc } from "../shared/rpc";
import { connection, mcp } from "../shared/settings";
import type { AccountStatus } from "../shared/status";
import { mcpEnabled, refetchIntervalFor } from "../shared/view";
import { ADD_ACCOUNT_QUERY_KEY, clearHubCaches, STATUS_QUERY_KEY } from "./query-keys";
import { messages } from "./messages";

const STATUS_KEY = STATUS_QUERY_KEY;

type Theme = PluginSurfaceProps["theme"];

function useStyles(theme: Theme, compact: boolean) {
  return useMemo(() => {
    const button = { padding: 12, borderRadius: 8, alignSelf: "flex-start" as const };
    return StyleSheet.create({
      screen: { flex: 1, backgroundColor: theme.colors.surface0 },
      content: {
        padding: compact ? 16 : 24,
        gap: 20,
        width: "100%",
        maxWidth: 760,
        alignSelf: "center",
      },
      card: {
        gap: 12,
        padding: 20,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      title: { color: theme.colors.foreground, fontSize: 20, fontWeight: "600" },
      text: { color: theme.colors.foreground },
      muted: { color: theme.colors.foregroundMuted },
      error: { color: theme.colors.statusDanger },
      link: { color: theme.colors.accent },
      primary: { ...button, backgroundColor: theme.colors.accent },
      primaryDisabled: { ...button, backgroundColor: theme.colors.accent, opacity: 0.5 },
      primaryText: { color: theme.colors.accentForeground, fontWeight: "600" },
      secondary: { ...button, borderWidth: 1, borderColor: theme.colors.border },
      row: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
      banner: {
        gap: 8,
        padding: 12,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.statusWarning,
        backgroundColor: theme.colors.surface2,
      },
      pill: {
        alignSelf: "flex-start",
        paddingHorizontal: 8,
        paddingVertical: 2,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: theme.colors.statusWarning,
      },
      pillText: { color: theme.colors.statusWarning },
      section: { gap: 8 },
      stack: { gap: 6, flexShrink: 1 },
      detail: {
        gap: 8,
        marginTop: 4,
        padding: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
      },
      detailLabel: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
        fontWeight: "600",
        textTransform: "uppercase",
      },
      code: { color: theme.colors.foreground, fontFamily: "monospace", fontSize: 12 },
      selectable: { color: theme.colors.foreground, fontFamily: "monospace" },
    });
  }, [theme, compact]);
}
type Styles = ReturnType<typeof useStyles>;

interface Actions {
  login(): Promise<void>;
  logout(force?: boolean): Promise<void>;
  installHook(id: HarnessId): Promise<void>;
  openBrowser(url: string): Promise<boolean>;
  busy: boolean;
  // The browser could not be opened after login, so the link must be visible at once.
  browserFailed: boolean;
}

function Button({
  label,
  onPress,
  styles,
  kind = "primary",
  disabled = false,
}: {
  label: string;
  onPress(): void;
  styles: Styles;
  kind?: "primary" | "secondary";
  disabled?: boolean;
}) {
  const style =
    kind === "secondary" ? styles.secondary : disabled ? styles.primaryDisabled : styles.primary;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={style}
    >
      <Text style={kind === "secondary" ? styles.text : styles.primaryText}>{label}</Text>
    </Pressable>
  );
}

function TextLink({ label, onPress, styles }: { label: string; onPress(): void; styles: Styles }) {
  return (
    <Pressable accessibilityRole="link" accessibilityLabel={label} onPress={onPress}>
      <Text style={styles.link}>{label}</Text>
    </Pressable>
  );
}

const CONFIG_FILE: Record<HarnessId, string> = {
  claude: "~/.claude/settings.json",
  codex: "~/.codex/config.toml",
  omp: "models.yml",
  agy: "~/.gemini/config/mcp_config.json",
};

type Setup = NonNullable<AccountStatus["setup"]>;
type SetupItem = Setup["harnesses"][number];

function detailsText(item: SetupItem): string {
  const lines: string[] = [item.id, item.state];
  for (const failure of item.failures ?? []) {
    lines.push(failure.step, failure.error);
    if (failure.reason) lines.push(failure.reason);
    if (failure.exitCode !== undefined && failure.exitCode !== null) lines.push(String(failure.exitCode));
    for (const line of failure.output ?? []) lines.push(line);
  }
  return lines.join("\n");
}

function SetupSummary({
  setup,
  actions,
  styles,
}: {
  setup: Setup;
  actions: Actions;
  styles: Styles;
}) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const installing = setup.installing ?? [];
  const locked = actions.busy || !!setup.running || installing.length > 0;
  const copy = useCallback(
    async (item: SetupItem) => {
      try {
        await copyText(detailsText(item));
        toast.show(t("detailsCopied"), { variant: "success" });
      } catch {
        toast.error(t("detailsCopyFailed"));
      }
    },
    [t, toast],
  );
  return (
    <View style={styles.section}>
      <Text style={styles.text}>{t("setupTitle")}</Text>
      {setup.running ? <Text style={styles.muted}>{t("setupRunning")}</Text> : null}
      {setup.error ? <Text style={styles.error}>{t(`setupErrors.${setup.error}`)}</Text> : null}
      {!setup.running && !setup.error && setup.harnesses.length === 0 ? (
        <Text style={styles.muted}>{t("setupNone")}</Text>
      ) : null}
      {setup.harnesses.map((item) => {
        const active = installing[0] === item.id;
        const queued = installing.includes(item.id);
        const stateLabel =
          item.id === "agy" && item.state === "partial" && item.error
            ? t("harnessStateAgyPartial")
            : t(`harnessState.${item.state}`);
        return (
          <SettingsRow key={item.id} label={t(`harness.${item.id}`)}>
            <View style={styles.stack}>
              {active ? (
                <View style={styles.row}>
                  <ActivityIndicator />
                  <Text style={styles.text}>{t("installing")}</Text>
                </View>
              ) : (
                <Text style={item.state === "failed" ? styles.error : styles.text}>{stateLabel}</Text>
              )}
              {queued && !active ? <Text style={styles.muted}>{t("installWaiting")}</Text> : null}
              {!queued && item.error ? (
                <Text style={styles.muted}>{t(`harnessErrors.${item.error}`)}</Text>
              ) : null}
              {!queued && item.failures && item.failures.length > 0 ? (
                <View style={styles.detail}>
                  {item.failures.map((failure, index) => {
                    const file = CONFIG_FILE[item.id];
                    const reason =
                      failure.step === "hook" && failure.reason
                        ? t(
                            failure.reason === "exit" && failure.exitCode == null
                              ? "hookReasons.killed"
                              : `hookReasons.${failure.reason}`,
                            { code: failure.exitCode ?? "" },
                          )
                        : t(`harnessErrors.${failure.error}`);
                    const fix =
                      failure.step === "hook" && failure.reason
                        ? t(`hookFixes.${failure.reason}`)
                        : t(`harnessFixes.${failure.error}`);
                    return (
                      <View key={`${failure.step}-${index}`} style={styles.stack}>
                        <Text style={styles.detailLabel}>{t("detailStep")}</Text>
                        <Text style={styles.text}>{t(`setupSteps.${failure.step}`, { file })}</Text>
                        <Text style={styles.detailLabel}>{t("detailReason")}</Text>
                        <Text style={styles.text}>{reason}</Text>
                        {failure.output && failure.output.length > 0 ? (
                          <>
                            <Text style={styles.detailLabel}>{t("detailOutput")}</Text>
                            <Text selectable style={styles.code}>
                              {failure.output.join("\n")}
                            </Text>
                          </>
                        ) : failure.output === undefined &&
                          failure.step === "hook" &&
                          (failure.reason === "exit" || failure.reason === "timeout") ? (
                          <Text style={styles.muted}>{t("hookOutputGone")}</Text>
                        ) : null}
                        <Text style={styles.detailLabel}>{t("detailFix")}</Text>
                        <Text style={styles.text}>{fix}</Text>
                      </View>
                    );
                  })}
                </View>
              ) : null}
              {item.state !== "configured" ? (
                <View style={styles.row}>
                  <Button
                    label={item.error === "installer_failed" ? t("installHook") : t("tryAgain")}
                    onPress={() => void actions.installHook(item.id)}
                    styles={styles}
                    disabled={locked}
                  />
                  {!queued && item.failures && item.failures.length > 0 ? (
                    <TextLink label={t("copyDetails")} onPress={() => void copy(item)} styles={styles} />
                  ) : null}
                </View>
              ) : null}
            </View>
          </SettingsRow>
        );
      })}
      {!setup.running && !setup.error ? <Text style={styles.muted}>{t("setupLater")}</Text> : null}
    </View>
  );
}

function RemovalNotice({
  removal,
  removing,
  styles,
}: {
  removal?: AccountStatus["removal"];
  removing?: boolean;
  styles: Styles;
}) {
  const { t } = useTranslation(messages);
  if (removing || !removal) {
    return (
      <View style={styles.banner}>
        <Text style={styles.muted}>{t("removalRunning")}</Text>
      </View>
    );
  }
  return (
    <View style={styles.banner}>
      <Text style={styles.text}>{t("removalTitle")}</Text>
      <Text style={styles.muted}>{t("removalLead")}</Text>
      {removal.map((item) => (
        <SettingsRow key={item.id} label={t(`harness.${item.id}`)}>
          <Text style={styles.muted}>{t(`removalResults.${item.result}`)}</Text>
        </SettingsRow>
      ))}
    </View>
  );
}

function LoginCard({
  status,
  actions,
  styles,
}: {
  status: Extract<AccountStatus, { state: "signed_out" | "expired" }>;
  actions: Actions;
  styles: Styles;
}) {
  const { t } = useTranslation(messages);
  const reason = status.state === "signed_out" ? status.reason : undefined;
  const blocked = reason === "not_configured" || reason === "invalid_base_url";
  return (
    <View style={styles.card}>
      <Text style={styles.title}>
        {status.state === "expired" ? t("expiredTitle") : t("loginTitle")}
      </Text>
      <Text style={styles.muted}>{t("loginLead")}</Text>
      {reason ? <Text style={styles.muted}>{t(`reasons.${reason}`)}</Text> : null}
      {status.lastError ? <Text style={styles.error}>{t(`errors.${status.lastError}`)}</Text> : null}
      {status.removing || status.removal ? (
        <RemovalNotice removal={status.removal} removing={status.removing} styles={styles} />
      ) : null}
      <Button
        label={t("loginBtn")}
        onPress={actions.login}
        styles={styles}
        disabled={actions.busy || blocked}
      />
      <Text style={styles.muted}>{t("loginNote")}</Text>
    </View>
  );
}

function WaitingCard({
  status,
  actions,
  styles,
}: {
  status: Extract<AccountStatus, { state: "waiting_browser" }>;
  actions: Actions;
  styles: Styles;
}) {
  const { t, locale } = useTranslation(messages);
  const toast = useToast();
  const [showLink, setShowLink] = useState(actions.browserFailed);
  useEffect(() => {
    if (actions.browserFailed) setShowLink(true);
  }, [actions.browserFailed]);
  const toggleLink = useCallback(() => setShowLink((value) => !value), []);
  const openAgain = useCallback(async () => {
    if (!(await actions.openBrowser(status.verificationUri))) setShowLink(true);
  }, [actions, status.verificationUri]);
  const copy = useCallback(async () => {
    try {
      await copyText(status.verificationUri);
      toast.show(t("copied"), { variant: "success" });
    } catch {
      toast.error(t("copyFailed"));
    }
  }, [status.verificationUri, t, toast]);
  const cancel = useCallback(() => void actions.logout(), [actions]);
  const time = new Date(status.expiresAt).toLocaleTimeString(locale);
  return (
    <View style={styles.card}>
      <Text style={styles.title}>{t("codeTitle")}</Text>
      <Text style={styles.muted}>{t("codeLead")}</Text>
      <Button label={t("openBrowser")} onPress={openAgain} styles={styles} />
      <TextLink label={t("noBrowser")} onPress={toggleLink} styles={styles} />
      {showLink ? (
        <View style={styles.card}>
          <Text style={styles.muted}>{t("noBrowserLead")}</Text>
          <Text selectable style={styles.selectable}>
            {status.verificationUri}
          </Text>
          <Button label={t("copyLink")} onPress={copy} styles={styles} kind="secondary" />
        </View>
      ) : null}
      <View style={styles.row}>
        <ActivityIndicator />
        <Text style={styles.muted}>{t("waiting")}</Text>
      </View>
      <Text style={styles.muted}>{t("codeExpire", { time })}</Text>
      {status.lastError ? <Text style={styles.error}>{t(`errors.${status.lastError}`)}</Text> : null}
      <TextLink label={t("cancel")} onPress={cancel} styles={styles} />
    </View>
  );
}

function PendingCard({
  status,
  actions,
  styles,
}: {
  status: Extract<AccountStatus, { state: "account_pending" }>;
  actions: Actions;
  styles: Styles;
}) {
  const { t, locale } = useTranslation(messages);
  const logout = useCallback(() => void actions.logout(), [actions]);
  return (
    <View style={styles.card}>
      <Text style={styles.title}>{t("penTitle")}</Text>
      <Text style={styles.muted}>{t("penLead")}</Text>
      {status.email ? (
        <SettingsRow label={t("penEmail")}>
          <Text style={styles.text}>{status.email}</Text>
        </SettingsRow>
      ) : null}
      <SettingsRow label={t("penStatus")}>
        <View style={styles.pill}>
          <Text style={styles.pillText}>{t("pending")}</Text>
        </View>
      </SettingsRow>
      <SettingsRow label={t("penSince")}>
        <Text style={styles.text}>{new Date(status.requestedAt).toLocaleString(locale)}</Text>
      </SettingsRow>
      {status.lastError ? <Text style={styles.error}>{t(`errors.${status.lastError}`)}</Text> : null}
      <View style={styles.row}>
        <ActivityIndicator />
        <Text style={styles.muted}>{t("penAuto")}</Text>
      </View>
      <TextLink label={t("logout")} onPress={logout} styles={styles} />
    </View>
  );
}

const ADD_TOOLS = ["claude", "codex", "agy"] as const;
const ADD_ERRORS = [
  "not_synced",
  "tool_not_found",
  "agy_store_unsupported",
  "terminal_helper_missing",
  "platform_unsupported",
  "already_running",
  "cleanup_pending",
  "login_not_completed",
  "timeout",
  "email_unknown",
  "start_failed",
  "stale_login",
  "codex_api_key_rejected",
  "claude_api_key_rejected",
  "agy_api_key_rejected",
] as const;

/** The reply of the add-account calls. Anything that is not a known view counts as idle. */
function readAddView(value: unknown): AddAccountView {
  const parsed = AddAccountView.safeParse(value);
  return parsed.success ? parsed.data : { state: "idle" };
}

function WatchdogNotice({ styles }: { styles: Styles }) {
  const { t } = useTranslation(messages);
  const read = useRpc(watchdogRpc);
  const query = useQuery({ queryKey: ["watchdog"], queryFn: () => read({}), refetchInterval: 30_000 });
  const gaveUp = typeof (query.data as { gaveUpAt?: unknown } | undefined)?.gaveUpAt === "number";
  return gaveUp ? (
    <View style={styles.banner}>
      <Text style={styles.error}>{t("watchdogGaveUp")}</Text>
    </View>
  ) : null;
}

function SwitchAccountCard({ styles }: { styles: Styles }) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const queryClient = useQueryClient();
  const read = useRpc(accountsRpc);
  const doSwitch = useRpc(switchAccountRpc);
  const query = useQuery({ queryKey: ["accounts-in-use"], queryFn: () => read({}) });
  const [emails, setEmails] = useState<Record<string, string>>({});
  const data = query.data as { accounts?: Record<string, { email: string }>; recorder?: { tools: Record<string, { proxied: boolean; reason?: string }> } } | undefined;
  const accounts = data?.accounts ?? {};
  // A tool that is not installed, or not checked yet, is not a failure; the other reasons are shown.
  const recorderProblem = (tool: string) => {
    const entry = data?.recorder?.tools[tool];
    return entry && !entry.proxied && entry.reason && !["tool_not_found", "not_checked", "not_installed"].includes(entry.reason) ? entry.reason : null;
  };
  const press = async (tool: (typeof ADD_TOOLS)[number]) => {
    try {
      const reply = (await doSwitch({ tool, email: emails[tool] ?? "" })) as { ok?: boolean; reason?: string; email?: string };
      if (reply.ok) toast.show(t("swDone", { tool: t(`addTool.${tool}`), email: reply.email ?? "" }), { variant: "success" });
      else toast.error(t("swFail", { reason: reply.reason ?? "error" }));
      void queryClient.invalidateQueries({ queryKey: ["accounts-in-use"] });
    } catch {
      toast.error(t("errors.bad_response"));
    }
  };
  return (
    <View style={styles.card}>
      <Text style={styles.title}>{t("swTitle")}</Text>
      {ADD_TOOLS.map((tool) => (
        <View key={tool} style={styles.card}>
          <SettingsRow label={t(`addTool.${tool}`)}>
            <Text style={styles.text}>{accounts[tool]?.email ?? t("swNone")}</Text>
          </SettingsRow>
          {recorderProblem(tool) ? <Text style={styles.text}>{t("recNotProxied", { reason: recorderProblem(tool) })}</Text> : null}
          <SettingsInput label={t("swEmail")} initialValue="" onChangeText={(value) => setEmails((all) => ({ ...all, [tool]: value }))} />
          <Button label={`${t("swBtn")} ${t(`addTool.${tool}`)}`} onPress={() => void press(tool)} styles={styles} kind="secondary" />
        </View>
      ))}
    </View>
  );
}

function AddAccountCard({ styles }: { styles: Styles }) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const queryClient = useQueryClient();
  const start = useRpc(addAccountStartRpc);
  const sendCode = useRpc(addAccountCodeRpc);
  const status = useRpc(addAccountStatusRpc);
  const cancel = useRpc(addAccountCancelRpc);
  const [code, setCode] = useState("");
  // The input keeps its own text; a new key empties it after the code is sent.
  const [inputKey, setInputKey] = useState(0);
  const query = useQuery({
    queryKey: ADD_ACCOUNT_QUERY_KEY,
    queryFn: () => status({}),
    refetchInterval: (q) => {
      const state = readAddView(q.state.data).state;
      return state === "waiting" || state === "uploading" ? 1500 : false;
    },
  });
  const view = readAddView(query.data);
  const store = useCallback((next: unknown) => queryClient.setQueryData(ADD_ACCOUNT_QUERY_KEY, next), [queryClient]);
  const run = useCallback(
    async (call: () => Promise<unknown>) => {
      try {
        store(await call());
      } catch {
        toast.error(t("errors.bad_response"));
      }
    },
    [store, t, toast],
  );
  const open = useCallback(async (url: string) => {
    try {
      await openExternalUrl(url);
    } catch {
      // The link stays on screen, so it can be copied.
    }
  }, []);
  const copy = useCallback(
    async (text: string) => {
      try {
        await copyText(text);
        toast.show(t("copied"), { variant: "success" });
      } catch {
        toast.error(t("copyFailed"));
      }
    },
    [t, toast],
  );
  const send = useCallback(async () => {
    const value = code.trim();
    if (!value) return;
    setCode("");
    setInputKey((key) => key + 1);
    await run(() => sendCode({ code: value }));
  }, [code, run, sendCode]);
  const errorText = (reason: string) => {
    const known = ADD_ERRORS.find((key) => key === reason);
    return known ? t(`addErrors.${known}`) : t("addErrors.other", { reason });
  };

  return (
    <View style={styles.card}>
      <Text style={styles.title}>{t("addTitle")}</Text>
      {view.state === "idle" || view.state === "done" || view.state === "failed" ? (
        <>
          <Text style={styles.muted}>{t("addLead")}</Text>
          {view.state === "done" ? <Text style={styles.text}>{t("addDone", { email: view.email })}</Text> : null}
          {view.state === "failed" ? <Text style={styles.error}>{errorText(view.reason)}</Text> : null}
          <View style={styles.row}>
            {ADD_TOOLS.map((tool) => (
              <Button key={tool} label={t(`addTool.${tool}`)} onPress={() => void run(() => start({ tool }))} styles={styles} kind="secondary" />
            ))}
          </View>
        </>
      ) : null}
      {view.state === "waiting" ? (
        <>
          <Text style={styles.text}>{t(`addTool.${view.tool}`)}</Text>
          {view.url ? (
            <>
              <Button label={t("addOpen")} onPress={() => void open(view.url!)} styles={styles} />
              <Text selectable style={styles.selectable}>
                {view.url}
              </Text>
              <Button label={t("addCopy")} onPress={() => void copy(view.url!)} styles={styles} kind="secondary" />
            </>
          ) : (
            <View style={styles.row}>
              <ActivityIndicator />
              <Text style={styles.muted}>{t("addWaitingUrl")}</Text>
            </View>
          )}
          {view.userCode ? <Text style={styles.text}>{t("addDeviceCode", { code: view.userCode })}</Text> : null}
          {view.needsCode ? (
            <>
              <Text style={styles.muted}>{t("addPasteLead")}</Text>
              <SettingsInput key={inputKey} label={t("addCodePlaceholder")} initialValue="" onChangeText={setCode} />
              <Button label={t("addSendCode")} onPress={() => void send()} styles={styles} disabled={code.trim().length === 0} />
            </>
          ) : null}
          <TextLink label={t("addCancel")} onPress={() => void run(() => cancel({}))} styles={styles} />
        </>
      ) : null}
      {view.state === "uploading" ? (
        <View style={styles.row}>
          <ActivityIndicator />
          <Text style={styles.muted}>{t("addUploading")}</Text>
        </View>
      ) : null}
    </View>
  );
}

function ConnectedCard({
  status,
  actions,
  styles,
}: {
  status: Extract<AccountStatus, { state: "connected" }>;
  actions: Actions;
  styles: Styles;
}) {
  const { t, locale } = useTranslation(messages);
  const date = new Date(status.expiresAt).toLocaleDateString(locale);
  const logout = useCallback(() => void actions.logout(), [actions]);
  const removeAnyway = useCallback(() => void actions.logout(true), [actions]);
  const teams = status.teams.map((team) => (team.role ? `${team.name} · ${team.role}` : team.name));
  return (
    <View style={styles.card}>
      <Text style={styles.title}>{t("okTitle")}</Text>
      {status.renewDue ? (
        <View style={styles.banner}>
          <Text style={styles.text}>{t("renewBanner", { date })}</Text>
          <Button label={t("renewBtn")} onPress={actions.login} styles={styles} disabled={actions.busy} />
        </View>
      ) : null}
      <SettingsRow label={t("penEmail")}>
        <Text style={styles.text}>{status.account.email ?? status.account.username}</Text>
      </SettingsRow>
      {teams.length > 0 ? (
        <SettingsRow label={t("okTeam")}>
          <Text style={styles.text}>{teams.join(", ")}</Text>
        </SettingsRow>
      ) : null}
      <SettingsRow label={t("okDevice")}>
        <Text style={styles.text}>{status.deviceName}</Text>
      </SettingsRow>
      <SettingsRow label={t("okExp")}>
        <Text style={styles.text}>{t("okExpVal", { date })}</Text>
      </SettingsRow>
      {status.lastError === "logout_unreachable" ? (
        <View style={styles.banner}>
          <Text style={styles.text}>{t("logoutUnreachable", { date })}</Text>
          <Button label={t("removeAnyway")} onPress={removeAnyway} styles={styles} kind="secondary" />
        </View>
      ) : status.lastError ? (
        <Text style={styles.error}>{t(`errors.${status.lastError}`)}</Text>
      ) : null}
      <McpSwitch styles={styles} />
      <WatchdogNotice styles={styles} />
      <SwitchAccountCard styles={styles} />
      <AddAccountCard styles={styles} />
      {status.setup ? <SetupSummary setup={status.setup} actions={actions} styles={styles} /> : null}
      <TextLink label={t("logout")} onPress={logout} styles={styles} />
    </View>
  );
}

function ConnectionForm({
  settings,
  onSaved,
}: {
  settings: Extract<ReturnType<typeof useSettings<typeof connection.schema>>, { status: "ready" }>;
  onSaved(): void;
}) {
  const { t } = useTranslation(messages);
  // Keep the revision the draft started from, so another client's save produces a conflict.
  const [draft, setDraft] = useState(() => ({
    values: settings.values,
    revision: settings.revision,
  }));
  const setField = useCallback(
    (field: "baseUrl" | "deviceName" | "instanceId") => (text: string) =>
      setDraft((current) => ({ ...current, values: { ...current.values, [field]: text } })),
    [],
  );
  const onBaseUrl = useMemo(() => setField("baseUrl"), [setField]);
  const onDeviceName = useMemo(() => setField("deviceName"), [setField]);
  const onInstanceId = useMemo(() => setField("instanceId"), [setField]);
  const save = useCallback(async () => {
    if (await settings.save(draft.values, draft.revision)) onSaved();
  }, [settings, draft, onSaved]);
  return (
    <SettingsSection title={t("connTitle")}>
      <SettingsCard>
        <SettingsInput
          label={t("baseUrl")}
          hint={t("baseUrlHint")}
          initialValue={draft.values.baseUrl}
          onChangeText={onBaseUrl}
          disabled={settings.saving}
          error={settings.saveError}
        />
        <SettingsInput
          label={t("deviceName")}
          hint={t("deviceNameHint")}
          initialValue={draft.values.deviceName}
          onChangeText={onDeviceName}
          disabled={settings.saving}
        />
        <SettingsInput
          label={t("instanceId")}
          initialValue={draft.values.instanceId}
          onChangeText={onInstanceId}
          disabled={settings.saving}
        />
        <SettingsAction
          label={t("save")}
          actionLabel={t("save")}
          disabled={settings.saving}
          onPress={save}
        />
      </SettingsCard>
    </SettingsSection>
  );
}

function McpSwitch({ styles }: { styles: Styles }) {
  const { t } = useTranslation(messages);
  const settings = useSettings(mcp);
  const ready = settings.status === "ready";
  // A document that is not ready counts as off: the server attaches nothing for it.
  const enabled = mcpEnabled(settings);
  const toggle = useCallback(
    (value: boolean) => {
      if (settings.status === "ready") void settings.save({ enabled: value }, settings.revision);
    },
    [settings],
  );
  if (settings.status === "loading") return null;
  return (
    <View style={styles.section}>
      <SettingsSwitch
        label={t("mcpSwitch")}
        value={enabled}
        onValueChange={toggle}
        disabled={!ready || settings.saving}
        error={ready ? settings.saveError : settings.error}
      />
      <Text style={styles.muted}>{t(ready ? (enabled ? "mcpOn" : "mcpOff") : "mcpInvalid")}</Text>
      {settings.status === "invalid" ? (
        <SettingsAction label={t("restoreDefaults")} actionLabel={t("reset")} onPress={settings.reset} />
      ) : null}
    </View>
  );
}

function ConnectionSection({ onSaved, styles }: { onSaved(): void; styles: Styles }) {
  const { t } = useTranslation(messages);
  const settings = useSettings(connection);
  if (settings.status === "loading") return null;
  if (settings.status !== "ready") {
    return (
      <SettingsSection title="Agent-Memory">
        <Text style={styles.error}>{settings.error}</Text>
        <SettingsAction label={t("tryAgain")} actionLabel={t("reload")} onPress={settings.reload} />
        {settings.status === "invalid" ? (
          <SettingsAction label={t("restoreDefaults")} actionLabel={t("reset")} onPress={settings.reset} />
        ) : null}
      </SettingsSection>
    );
  }
  return <ConnectionForm key={settings.revision} settings={settings} onSaved={onSaved} />;
}

export function AccountScreen({ theme, layout }: PluginSurfaceProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const queryClient = useQueryClient();
  const styles = useStyles(theme, layout.compact);
  const getStatus = useRpc(statusRpc);
  const poll = useRpc(pollRpc);
  const login = useRpc(loginRpc);
  const logout = useRpc(logoutRpc);
  const requestInstall = useRpc(installHookRpc);
  const [busy, setBusy] = useState(false);
  const [browserFailed, setBrowserFailed] = useState(false);

  const query = useQuery({
    queryKey: STATUS_KEY,
    queryFn: () => {
      const current = queryClient.getQueryData<AccountStatus>(STATUS_KEY);
      const settling = current?.state === "waiting_browser" || current?.state === "account_pending";
      return settling ? poll({}) : getStatus({});
    },
    refetchInterval: (q) => refetchIntervalFor(q.state.data),
  });

  const store = useCallback(
    async (status: AccountStatus) => {
      // An older in-flight status reply must not overwrite this newer result.
      await queryClient.cancelQueries({ queryKey: STATUS_KEY });
      queryClient.setQueryData(STATUS_KEY, status);
    },
    [queryClient],
  );

  const openBrowser = useCallback(async (url: string) => {
    try {
      await openExternalUrl(url);
      return true;
    } catch {
      return false;
    }
  }, []);

  const actions = useMemo<Actions>(
    () => ({
      busy,
      browserFailed,
      openBrowser,
      async login() {
        setBusy(true);
        try {
          setBrowserFailed(false);
          const next = await login({});
          await store(next);
          // Open the browser inside the press handler: hosts only allow it from a user action.
          if (next.state === "waiting_browser") {
            setBrowserFailed(!(await openBrowser(next.verificationUri)));
          }
        } catch {
          toast.error(t("errors.bad_response"));
        } finally {
          setBusy(false);
        }
      },
      async installHook(id) {
        setBusy(true);
        try {
          const reply = await requestInstall({ id });
          await store(reply.status);
          if (!reply.accepted) toast.error(t("installRefused"));
        } catch {
          toast.error(t("errors.bad_response"));
        } finally {
          setBusy(false);
        }
      },
      async logout(force = false) {
        setBusy(true);
        try {
          const next = await logout({ force });
          setBrowserFailed(false);
          clearHubCaches(queryClient, "logout");
          await store(next);
        } catch {
          toast.error(t("errors.bad_response"));
        } finally {
          setBusy(false);
        }
      },
    }),
    [busy, browserFailed, openBrowser, login, logout, queryClient, requestInstall, store, toast, t],
  );

  const refresh = useCallback(() => {
    clearHubCaches(queryClient, "refresh");
    void queryClient.invalidateQueries({ queryKey: STATUS_KEY });
  }, [queryClient]);

  const status = query.data;
  let card = null;
  if (status) {
    switch (status.state) {
      case "waiting_browser":
        card = <WaitingCard status={status} actions={actions} styles={styles} />;
        break;
      case "account_pending":
        card = <PendingCard status={status} actions={actions} styles={styles} />;
        break;
      case "connected":
        card = <ConnectedCard status={status} actions={actions} styles={styles} />;
        break;
      default:
        card = <LoginCard status={status} actions={actions} styles={styles} />;
    }
  } else if (query.isError) {
    card = (
      <View style={styles.card}>
        <Text style={styles.error}>{t("errors.bad_response")}</Text>
      </View>
    );
  } else {
    card = <ActivityIndicator />;
  }

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      {card}
      <ConnectionSection onSaved={refresh} styles={styles} />
    </ScrollView>
  );
}
