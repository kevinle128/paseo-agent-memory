import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Modal, SettingsSelect, TextInput } from "@getpaseo/plugin/client/ui";
import { messages } from "./messages";
import type { useStyles } from "./skill-hub-screen";
import { CodexRepairConfirm, CodexSourceLines, type AskedRepair, type FailedRepair } from "./codex-sources";
import { uploadPackage, type UploadOutcome, type UploadStop } from "./publish-upload";
import {
  codexSourceRepairRpc,
  pluginsDetectedRpc,
  publishUploadCancelRpc,
  publishUploadFinishRpc,
  publishUploadPartRpc,
  publishUploadProbeRpc,
  publishUploadStartRpc,
  skillPublishPreviewRpc,
  skillPublishRpc,
} from "../shared/rpc";
import type { CodexSourceProblem, DetectedPlugin, DetectedPlugins, PluginSource } from "../shared/plugins";
import type { PublishErrorCode, PublishInput, PublishPreview, PublishResult, PublishSkillChange, PublishSource } from "../shared/publish";
import type { HubBranchCode } from "../shared/skill-hub";

type Ready = Extract<PublishPreview, { state: "ok" }>;
type Done = Exclude<PublishResult, { state: "error" }>;
type Phase =
  | { step: "source" }
  | { step: "loading"; source: PublishSource }
  // The review keeps the source that was read. Publish sends it, never what the form shows now.
  // `folder` is shown when the answer carries none: the folder of the other copy that was picked.
  | { step: "review"; preview: Ready; source: PublishSource; folder?: string }
  | { step: "done"; result: Done; name: string };

/** A plugin in the team catalog that a skill can be added to. */
export interface TeamPluginChoice {
  teamId: string;
  name: string;
  teamName: string;
  description: string;
}

const choiceKey = (plugin: Pick<TeamPluginChoice, "teamId" | "name">) => `${plugin.teamId}\0${plugin.name}`;

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface PublishDialogProps {
  open: boolean;
  onClose: () => void;
  /** Set when the dialog opens from an installed skill: the skill is added to a team plugin. */
  skillName?: string | null;
  /** Set when the dialog opens from a plugin Claude Code installed: `<name>@<marketplace>`. With neither, the form lists the plugins of this machine. */
  pluginKey?: string | null;
  /** The plugins in the team catalog, for adding a skill to one of them. */
  teamPlugins?: readonly TeamPluginChoice[];
  /** Set when the team catalog could not be loaded, so an empty list is not reported as no plugins yet. */
  catalogError?: HubBranchCode;
  styles: ReturnType<typeof useStyles>;
  /** Called after a package was accepted, so this machine pulls it and the hub reloads the team catalog. */
  onPublished: () => void;
}

const NO_PLUGINS: readonly TeamPluginChoice[] = [];

export function PublishDialog({ open, onClose, skillName, pluginKey, teamPlugins = NO_PLUGINS, catalogError, styles, onPublished }: PublishDialogProps) {
  const { t } = useTranslation(messages);
  const previewRpc = useRpc(skillPublishPreviewRpc);
  const publishRpc = useRpc(skillPublishRpc);
  const startRpc = useRpc(publishUploadStartRpc);
  const probeRpc = useRpc(publishUploadProbeRpc);
  const partRpc = useRpc(publishUploadPartRpc);
  const finishRpc = useRpc(publishUploadFinishRpc);
  const cancelRpc = useRpc(publishUploadCancelRpc);
  // How far an upload in parts is, or where it stopped.
  const [upload, setUpload] = useState<({ kind: "part" | "stopped" } & UploadStop) | { kind: "restart" } | null>(null);
  // Closing the dialog aborts it, which cancels the upload that is under way.
  const uploading = useRef<AbortController | null>(null);
  const detectRpc = useRpc(pluginsDetectedRpc);
  const [detected, setDetected] = useState<DetectedPlugins | null>(null);
  // The repair of a Codex source that waits for its confirmation, and the one that failed last.
  const [asked, setAsked] = useState<AskedRepair | null>(null);
  const [failedRepair, setFailedRepair] = useState<FailedRepair | null>(null);
  // Kept until a registration succeeds or the dialog closes: nothing in a new list shows that the team source is gone.
  const [teamGone, setTeamGone] = useState<CodexSourceProblem | null>(null);
  const repairRpc = useRpc(codexSourceRepairRpc);
  // A list that arrives after the dialog closed, or after a newer one was asked for, must not fill the form.
  const listRound = useRef(0);
  const repairing = useRef(false);
  const [phase, setPhase] = useState<Phase>({ step: "source" });
  const [error, setError] = useState<PublishErrorCode | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [teamId, setTeamId] = useState("");
  const [unticked, setUnticked] = useState<readonly string[]>([]);
  const [busy, setBusy] = useState(false);
  const [choice, setChoice] = useState("");
  const [confirmReplace, setConfirmReplace] = useState(false);
  // The replacement summary for the files ticked now. Null while it is read again after a change of the ticks.
  const [replace, setReplace] = useState<PublishSkillChange | null>(null);
  const [replaceLoading, setReplaceLoading] = useState(false);
  const replaceRound = useRef(0);
  // A reply that arrives after the dialog closed or reopened must not change the new state.
  const round = useRef(0);
  // The host may hand out a new RPC function on every render. The open effect must not restart for that.
  const previewRef = useRef(previewRpc);
  previewRef.current = previewRpc;
  const detectRef = useRef(detectRpc);
  detectRef.current = detectRpc;
  const onPublishedRef = useRef(onPublished);
  onPublishedRef.current = onPublished;
  const teamPluginsRef = useRef(teamPlugins);
  teamPluginsRef.current = teamPlugins;
  // State updates lag a render, so a fast double press needs a token that changes at once.
  const activePublish = useRef<number | null>(null);

  // A plugin Claude Code installed fixes the source: nothing is typed or picked.
  const fixed = useMemo<PublishSource | null>(() => (pluginKey ? { claudePlugin: pluginKey } : null), [pluginKey]);
  const pluginName = pluginKey ? pluginKey.slice(0, pluginKey.indexOf("@")) : "";
  const adding = !fixed && !!skillName;
  const listing = !fixed && !adding;
  const picked = teamPlugins.find((plugin) => choiceKey(plugin) === choice) ?? teamPlugins[0] ?? null;

  const runPreview = useCallback(async (nextSource: PublishSource, folder?: string) => {
    const mine = ++round.current;
    replaceRound.current++;
    setError(null);
    setUpload(null);
    setPhase({ step: "loading", source: nextSource });
    let result: PublishPreview;
    try {
      result = await previewRef.current({ kind: "plugin", source: nextSource });
    } catch {
      result = { state: "error", code: "bad_response" };
    }
    if (mine !== round.current) return;
    if (result.state === "error") {
      setError(result.code);
      setPhase({ step: "source" });
      return;
    }
    setName(result.defaultName);
    setTeamId(result.teams[0]?.teamId ?? "");
    setUnticked([]);
    setConfirmReplace(false);
    setReplace(result.replacedSkill ?? null);
    setReplaceLoading(false);
    if ("teamPlugin" in nextSource) {
      // A new version of a team plugin keeps the description the team already sees.
      const target = teamPluginsRef.current.find((plugin) => plugin.teamId === nextSource.teamId && plugin.name === nextSource.teamPlugin);
      setDescription(result.defaultDescription ?? target?.description ?? "");
    }
    setPhase({ step: "review", preview: result, source: nextSource, ...(folder ? { folder } : {}) });
  }, []);

  const loadList = useCallback(() => {
    const mine = ++listRound.current;
    setDetected(null);
    void detectRef.current({}).then(
      (result) => { if (mine === listRound.current) setDetected(result); },
      () => { if (mine === listRound.current) setError("bad_response"); },
    );
  }, []);

  useEffect(() => {
    activePublish.current = null;
    if (!open) {
      round.current++;
      replaceRound.current++;
      return;
    }
    setDetected(null);
    setAsked(null);
    setFailedRepair(null);
    setTeamGone(null);
    repairing.current = false;
    setName("");
    setDescription("");
    setError(null);
    setBusy(false);
    setChoice("");
    setConfirmReplace(false);
    setReplace(null);
    setReplaceLoading(false);
    setUpload(null);
    setPhase({ step: "source" });
    if (fixed) void runPreview(fixed);
    if (listing) loadList();
    return () => {
      uploading.current?.abort();
      uploading.current = null;
      listRound.current++;
      round.current++;
      replaceRound.current++;
    };
  }, [open, fixed, listing, runPreview, loadList]);

  const retryList = () => {
    if (activePublish.current !== null) return;
    setFailedRepair(null);
    setError(null);
    loadList();
  };
  const askRepair = (next: AskedRepair) => {
    if (activePublish.current === null) setAsked(next);
  };
  const repair = async () => {
    // A second press before the next draw must not run the command again.
    if (!asked || repairing.current) return;
    repairing.current = true;
    const { source, action } = asked;
    setAsked(null);
    setFailedRepair(null);
    setError(null);
    // The list from before the repair is not shown while the command runs.
    const mine = ++listRound.current;
    setDetected(null);
    const result = await repairRpc({ action, name: source.name }).catch(() => ({ ok: false as const, code: "failed" as const }));
    if (mine !== listRound.current) return;
    repairing.current = false;
    // A refused action changed nothing: the list shows why. For the team source it also means that it is registered.
    if (action === "register" && (result.ok || result.code === "refused")) setTeamGone(null);
    if (!result.ok && result.code !== "refused") {
      if (result.code === "unregistered") setTeamGone(source);
      else setFailedRepair({ source, action, code: result.code });
    }
    loadList();
  };

  const publish = useCallback(async () => {
    if (phase.step !== "review" || activePublish.current !== null) return;
    const mine = ++round.current;
    activePublish.current = mine;
    setBusy(true);
    setError(null);
    setUpload(null);
    const offered = phase.preview.files.filter((file) => !file.skipped).map((file) => file.path);
    const input: PublishInput = {
      kind: "plugin",
      source: phase.source,
      name: name.trim(),
      description: description.trim(),
      teamId,
      reviewedPaths: offered,
      includePaths: offered.filter((path) => !unticked.includes(path)),
      ...(replace && confirmReplace ? { confirmReplace: replace.token } : {}),
    };
    let outcome: UploadOutcome | null;
    try {
      if ("teamPlugin" in phase.source) {
        // A skill that joins a team plugin is never a first upload: it goes in one call.
        outcome = { result: await publishRpc(input) };
      } else {
        const abort = new AbortController();
        uploading.current = abort;
        outcome = await uploadPackage(
          { start: startRpc, probe: probeRpc, part: partRpc, finish: finishRpc, cancel: cancelRpc, publish: publishRpc },
          input,
          { signal: abort.signal, onPart: (part, total) => setUpload({ kind: "part", part, total }), onRestart: () => setUpload({ kind: "restart" }) },
        );
      }
    } catch {
      outcome = { result: { state: "error", code: "bad_response" } };
    }
    if (activePublish.current === mine) activePublish.current = null;
    // Closed before a request was stored: there is nothing to show or reload.
    if (!outcome) return;
    // The request exists even when the dialog was closed meanwhile, so the hub reloads either way: it shows in the team tab, and a new plugin is asked for here.
    if ("result" in outcome && outcome.result.state === "requested") onPublishedRef.current();
    if (mine !== round.current) return;
    setBusy(false);
    if ("stopped" in outcome) {
      setUpload({ kind: "stopped", ...outcome.stopped });
      setError(outcome.code ?? null);
      return;
    }
    const { result } = outcome;
    setUpload(null);
    if (result.state === "error") {
      setError(result.code);
      return;
    }
    setPhase({ step: "done", result, name: name.trim() });
  }, [phase, publishRpc, startRpc, probeRpc, partRpc, finishRpc, cancelRpc, name, description, teamId, unticked, confirmReplace, replace]);

  const toggle = (filePath: string) => {
    if (activePublish.current !== null) return;
    const next = unticked.includes(filePath) ? unticked.filter((item) => item !== filePath) : [...unticked, filePath];
    setUnticked(next);
    if (phase.step !== "review" || !phase.preview.replacedSkill) return;
    // The confirmation was for the old selection: read the summary of the new one and ask again.
    setConfirmReplace(false);
    setReplace(null);
    setError(null);
    setReplaceLoading(true);
    const mine = ++replaceRound.current;
    const offered = phase.preview.files.filter((file) => !file.skipped).map((file) => file.path);
    void previewRef
      .current({ kind: "plugin", source: phase.source, includePaths: offered.filter((path) => !next.includes(path)) })
      .catch((): PublishPreview => ({ state: "error", code: "bad_response" }))
      .then((result) => {
        if (mine !== replaceRound.current) return;
        setReplaceLoading(false);
        if (result.state === "error") setError(result.code);
        else setReplace(result.replacedSkill ?? null);
      });
  };

  const review = phase.step === "review" ? phase.preview : null;
  const reviewSource = phase.step === "review" ? phase.source : null;
  const folder = phase.step === "review" ? phase.preview.folder || phase.folder : "";
  const current = phase.step === "review" || phase.step === "loading" ? JSON.stringify(phase.source) : "";
  const isChosen = (row: DetectedPlugin) => row.choice !== undefined && JSON.stringify(row.choice) === current;
  const secrets = review ? review.files.filter((file) => file.skipped === "secret").map((file) => file.path) : [];
  const sent = review ? review.files.filter((file) => !file.skipped && !unticked.includes(file.path)) : [];
  const sentBytes = sent.reduce((sum, file) => sum + file.bytes, 0);
  const canPublish =
    review !== null &&
    !busy &&
    name.trim().length > 0 &&
    teamId !== "" &&
    sent.length > 0 &&
    (!review.replacedSkill || (confirmReplace && replace !== null));

  const sourceText = (source: PluginSource | null) => {
    if (!source) return "—";
    if (source.kind === "github") return `github.com/${source.repo}`;
    if (source.kind === "marketplace") return t("publish.source.marketplace", { name: source.name });
    return t(`publish.source.${source.kind}`);
  };
  const inTeamText = (row: DetectedPlugin) => {
    if (row.source?.kind === "team") return t("publish.inTeam.installed");
    if (teamPlugins.some((plugin) => plugin.name === row.name)) return t("publish.inTeam.same");
    // A catalog that did not load says nothing about what the team has.
    return catalogError ? "—" : t("publish.inTeam.no");
  };
  const blockedText = (blocked: NonNullable<DetectedPlugin["blocked"]>) =>
    blocked.reason === "version_differs"
      ? t("publish.blocked.version_differs", { marketplace: blocked.marketplaceVersion || "—", installed: blocked.installedVersion || "—" })
      : t(`publish.blocked.${blocked.reason}`);

  const list = (
    <View style={{ gap: 8 }}>
      {detected ? (
        <>
          {detected.plugins.map((row, at) => {
            const on = isChosen(row);
            const testID = `publish-pick-${row.tool}-${row.name}`;
            const cells = (
              <View style={{ flexShrink: 1, gap: 2 }}>
                <Text style={styles.strong}>{row.name}</Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 12, rowGap: 2 }}>
                  <Text style={styles.muted}>{t(`hub.harness.${row.tool}`)}</Text>
                  <Text style={styles.muted}>{row.version ? t("publish.version", { version: row.version }) : "—"}</Text>
                  <Text style={styles.muted}>{sourceText(row.source)}</Text>
                </View>
                <Text style={styles.muted}>{inTeamText(row)}</Text>
                {row.blocked ? <Text style={styles.muted}>{blockedText(row.blocked)}</Text> : null}
              </View>
            );
            const choice = row.choice;
            // A row that cannot be uploaded has no control: its text says why.
            return choice ? (
              <Pressable
                key={at}
                testID={testID}
                accessibilityRole="radio"
                accessibilityState={{ checked: on, selected: on }}
                accessibilityLabel={`${row.name} · ${t(`hub.harness.${row.tool}`)}`}
                onPress={() => {
                  if (activePublish.current !== null) return;
                  // A description typed for another plugin must not go with this one.
                  if (!on) setDescription("");
                  void runPreview(choice);
                }}
                style={[styles.choice, on ? styles.selected : null]}
              >
                <View style={[styles.radio, on ? styles.selected : null]}>{on ? <View style={styles.radioDot} /> : null}</View>
                {cells}
              </Pressable>
            ) : (
              <View key={at} testID={testID} style={styles.choice}>
                <View style={{ width: 18 }} />
                {cells}
              </View>
            );
          })}
          <CodexSourceLines
            sources={detected.codexSources ?? []}
            unavailable={detected.codexUnavailable}
            failed={failedRepair}
            // A listed plugin of the team shows that its source is registered again.
            teamGone={detected.plugins.some((row) => row.tool === "codex" && row.source?.kind === "team") ? null : teamGone}
            styles={styles}
            onRetry={retryList}
            onAsk={askRepair}
          />
          {detected.emptyTools.length > 0 ? (
            <Text style={styles.muted}>{t("publish.noPlugins", { tools: detected.emptyTools.map((tool) => t(`hub.harness.${tool}`)).join(", ") })}</Text>
          ) : null}
        </>
      ) : error ? null : (
        <Text style={styles.muted}>{t("publish.detecting")}</Text>
      )}
      {phase.step === "loading" ? <Text style={styles.muted}>{t("publish.checking")}</Text> : null}
    </View>
  );

  return (
    <Modal open={open} title={adding ? t("publish.addTitle") : t("publish.title")} onOpenChange={(next) => { if (!next) onClose(); }}>
      <Modal.Content>
        <View style={{ gap: 12 }}>
          {asked ? (
            // The confirmation takes the place of the form, so nothing else can be pressed while it is read.
            <CodexRepairConfirm asked={asked} styles={styles} onCancel={() => setAsked(null)} onConfirm={() => void repair()} />
          ) : phase.step === "done" ? (
            <View style={{ gap: 8 }}>
              <Text style={styles.text}>{t("publish.requestedTitle")}</Text>
              <Text style={styles.muted}>{t("publish.requested", { name: phase.name })}</Text>
              {phase.result.personalCopy ? (
                <Text style={styles.muted}>{t(`publish.personal.${phase.result.personalCopy}`, { name: skillName ?? "" })}</Text>
              ) : null}
              <Pressable accessibilityRole="button" accessibilityLabel={t("publish.close")} onPress={onClose} style={styles.primary}>
                <Text style={styles.primaryText}>{t("publish.close")}</Text>
              </Pressable>
            </View>
          ) : (
            <>
              <Text style={styles.lead}>{adding ? t("publish.addLead", { name: skillName ?? "" }) : listing ? t("publish.pickLead") : t("publish.lead")}</Text>
              {listing ? list : null}
              {!listing && (phase.step === "source" || phase.step === "loading") ? (
                <View style={{ gap: 8 }}>
                  {fixed ? (
                    <Text style={styles.text}>{t("publish.fromPlugin", { name: pluginName })}</Text>
                  ) : (
                    <>
                      <Text style={styles.text}>{t("publish.fromSkill", { name: skillName ?? "" })}</Text>
                      {picked ? (
                        <>
                          <SettingsSelect
                            label={t("publish.pluginLabel")}
                            value={choiceKey(picked)}
                            options={teamPlugins.map((plugin) => ({ label: `${plugin.name} · ${plugin.teamName}`, value: choiceKey(plugin) }))}
                            onValueChange={setChoice}
                          />
                          <Pressable
                            testID="publish-check"
                            accessibilityRole="button"
                            accessibilityLabel={t("publish.check")}
                            disabled={phase.step === "loading"}
                            onPress={() => void runPreview({ skillName: skillName ?? "", teamPlugin: picked.name, teamId: picked.teamId })}
                            style={styles.primary}
                          >
                            <Text style={styles.primaryText}>{phase.step === "loading" ? t("publish.checking") : t("publish.check")}</Text>
                          </Pressable>
                        </>
                      ) : catalogError ? (
                        <Text style={styles.error}>
                          {t("hub.catalogUnavailable")} {catalogError === "unsupported" ? t("hub.unsupported") : t(`inventoryErrors.${catalogError}`)}
                        </Text>
                      ) : (
                        <Text style={styles.muted}>{t("publish.noTeamPlugins")}</Text>
                      )}
                    </>
                  )}
                  {fixed && phase.step === "loading" ? <Text style={styles.muted}>{t("publish.checking")}</Text> : null}
                  {fixed && phase.step === "source" && error !== null ? (
                    <Pressable
                      testID="publish-retry"
                      accessibilityRole="button"
                      accessibilityLabel={t("publish.check")}
                      onPress={() => void runPreview(fixed)}
                      style={styles.primary}
                    >
                      <Text style={styles.primaryText}>{t("publish.check")}</Text>
                    </Pressable>
                  ) : null}
                </View>
              ) : null}

              {review && reviewSource ? (
                <View style={{ gap: 8 }}>
                  {listing ? (
                    <View style={{ gap: 4 }}>
                      <Text style={styles.sectionTitle}>{t("publish.checkTitle", { name: detected?.plugins.find(isChosen)?.name ?? review.defaultName })}</Text>
                      <Text style={styles.text}>{t("publish.checkSize", { count: sent.length, size: formatBytes(sentBytes) })}</Text>
                      {secrets.length > 0 ? <Text style={styles.text}>{t("publish.checkSecrets", { files: secrets.join(", ") })}</Text> : null}
                    </View>
                  ) : folder ? (
                    <Text style={styles.muted}>{t("publish.folder", { folder })}</Text>
                  ) : null}
                  {(review.otherCopies ?? []).map((copy) => (
                    <View key={copy.folder} style={{ gap: 4 }}>
                      <Text style={styles.error}>
                        {t(copy.managed ? "publish.otherCopyManaged" : "publish.otherCopy", { tool: t(`hub.harness.${copy.tool}`), differ: copy.differ, only: copy.onlyThere })}
                      </Text>
                      <Pressable
                        testID={`publish-use-copy-${copy.folder}`}
                        accessibilityRole="button"
                        accessibilityLabel={t("publish.useCopy", { tool: t(`hub.harness.${copy.tool}`) })}
                        disabled={busy}
                        onPress={() => {
                          if (activePublish.current !== null) return;
                          // The last part of that folder is the slot of the tool.
                          void runPreview({ tool: copy.tool, slot: copy.folder.split(/[\\/]/).pop() ?? "" }, copy.folder);
                        }}
                        style={styles.ghost}
                      >
                        <Text style={styles.text}>{t("publish.useCopy", { tool: t(`hub.harness.${copy.tool}`) })}</Text>
                      </Pressable>
                    </View>
                  ))}
                  {"teamPlugin" in reviewSource ? (
                    <Text style={styles.text}>
                      {t("publish.pluginLabel")}: {reviewSource.teamPlugin}
                    </Text>
                  ) : (
                    <>
                      <Text style={styles.label}>{t("publish.nameLabel")}</Text>
                      <TextInput value={name} onChangeText={setName} style={styles.input} />
                    </>
                  )}
                  <Text style={styles.label}>{t("publish.descLabel")}</Text>
                  <TextInput value={description} onChangeText={setDescription} style={styles.input} />
                  {review.teams.length > 1 ? (
                    <SettingsSelect
                      label={t("publish.teamLabel")}
                      value={teamId}
                      options={review.teams.map((team) => ({ label: team.name, value: team.teamId }))}
                      onValueChange={setTeamId}
                    />
                  ) : (
                    <Text style={styles.text}>{t("publish.teamOne", { name: review.teams[0]?.name ?? "" })}</Text>
                  )}
                  {review.replacedSkill ? (
                    <View style={{ gap: 4 }}>
                      <Text style={styles.error}>{t("publish.replaceTitle", { name: skillName ?? "" })}</Text>
                      {replace ? (
                        <>
                          <Text style={styles.muted}>
                            {t("publish.replaceSummary", {
                              added: replace.added.length,
                              changed: replace.changed.length,
                              removed: replace.removed.length,
                            })}
                          </Text>
                          {[
                            ...replace.added.map((file) => `+ ${file}`),
                            ...replace.changed.map((file) => `~ ${file}`),
                            ...replace.removed.map((file) => `- ${file}`),
                          ].map((line) => (
                            <Text key={line} style={styles.muted}>{line}</Text>
                          ))}
                        </>
                      ) : replaceLoading ? (
                        <Text style={styles.muted}>{t("publish.checking")}</Text>
                      ) : null}
                      <Pressable
                        testID="publish-confirm-replace"
                        accessibilityRole="checkbox"
                        accessibilityState={{ checked: confirmReplace }}
                        accessibilityLabel={t("publish.replaceConfirm", { name: skillName ?? "" })}
                        disabled={replace === null || busy}
                        onPress={() => {
                          if (activePublish.current !== null) return;
                          setConfirmReplace((current) => !current);
                        }}
                        style={styles.press}
                      >
                        <Text style={styles.text}>
                          {confirmReplace ? "☑" : "☐"} {t("publish.replaceConfirm", { name: skillName ?? "" })}
                        </Text>
                      </Pressable>
                    </View>
                  ) : null}
                  {listing ? null : <Text style={styles.label}>{t("publish.filesTitle", { count: sent.length, size: formatBytes(sentBytes) })}</Text>}
                  <View>
                    {review.files.map((file) =>
                      file.skipped ? (
                        <Text key={file.path} style={styles.muted}>
                          {file.path} · {t("publish.skipped")}: {t(`publish.reasons.${file.skipped}`)}
                        </Text>
                      ) : (
                        <Pressable
                          key={file.path}
                          testID={`publish-file-${file.path}`}
                          accessibilityRole="checkbox"
                          accessibilityLabel={file.path}
                          onPress={() => toggle(file.path)}
                          style={styles.press}
                        >
                          <Text style={styles.text}>
                            {unticked.includes(file.path) ? "☐" : "☑"} {file.path} · {formatBytes(file.bytes)}
                          </Text>
                        </Pressable>
                      ),
                    )}
                  </View>
                  <Text style={styles.muted}>{t("publish.skipNote")}</Text>
                  <Text style={styles.muted}>{t("publish.memberNote")}</Text>
                  {fixed ? (
                    <View style={{ gap: 4 }}>
                      <Text style={styles.label}>{t("publish.afterRequestTitle")}</Text>
                      <Text style={styles.muted}>{t("publish.afterRequestText")}</Text>
                    </View>
                  ) : null}
                  <View style={styles.row}>
                    <Pressable
                      testID="publish-submit"
                      accessibilityRole="button"
                      accessibilityLabel={listing ? t("publish.requestForAdmin") : t("publish.request")}
                      disabled={!canPublish}
                      onPress={() => void publish()}
                      style={styles.primary}
                    >
                      <Text style={styles.primaryText}>
                        {busy ? t("publish.requesting") : listing ? t("publish.requestForAdmin") : t("publish.request")}
                      </Text>
                    </Pressable>
                    {fixed ? (
                      <Pressable
                        testID="publish-recheck"
                        accessibilityRole="button"
                        accessibilityLabel={t("publish.check")}
                        disabled={busy}
                        onPress={() => {
                          if (activePublish.current !== null) return;
                          void runPreview(reviewSource, phase.step === "review" ? phase.folder : undefined);
                        }}
                        style={styles.ghost}
                      >
                        <Text style={styles.text}>{t("publish.check")}</Text>
                      </Pressable>
                    ) : listing ? null : (
                      <Pressable
                        testID="publish-back"
                        accessibilityRole="button"
                        accessibilityLabel={t("publish.back")}
                        disabled={busy}
                        onPress={() => {
                          if (activePublish.current !== null) return;
                          round.current++;
                          replaceRound.current++;
                          setReplaceLoading(false);
                          setError(null);
                          setUpload(null);
                          setPhase({ step: "source" });
                        }}
                        style={styles.ghost}
                      >
                        <Text style={styles.text}>{t("publish.back")}</Text>
                      </Pressable>
                    )}
                  </View>
                </View>
              ) : null}

              {upload?.kind === "restart" ? <Text style={styles.muted}>{t("publish.inParts.restart")}</Text> : null}
              {upload && upload.kind !== "restart" ? (
                <Text style={upload.kind === "stopped" ? styles.error : styles.muted}>
                  {t(`publish.inParts.${upload.kind}`, { part: upload.part, total: upload.total })}
                </Text>
              ) : null}
              {error ? <Text style={styles.error}>{t(`publishErrors.${error}`)}</Text> : null}
            </>
          )}
        </View>
      </Modal.Content>
    </Modal>
  );
}
