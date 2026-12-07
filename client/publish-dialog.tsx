import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Modal, SettingsSelect, TextInput } from "@getpaseo/plugin/client/ui";
import { messages } from "./messages";
import type { useStyles } from "./skill-hub-screen";
import { skillPublishPreviewRpc, skillPublishRpc } from "../shared/rpc";
import type { PublishErrorCode, PublishPreview, PublishResult, PublishSkillChange, PublishSource } from "../shared/publish";
import type { HubBranchCode } from "../shared/skill-hub";

type Ready = Extract<PublishPreview, { state: "ok" }>;
type Done = Exclude<PublishResult, { state: "error" }>;
type Phase =
  | { step: "source" }
  | { step: "loading" }
  // The review keeps the source that was read. Publish sends it, never what the form shows now.
  | { step: "review"; preview: Ready; source: PublishSource }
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
  /** Set when the dialog opens from an installed skill: the skill is added to a team plugin, no path is typed. */
  skillName?: string | null;
  /** Set when the dialog opens from a plugin Claude Code installed: `<name>@<marketplace>`, never a path. */
  pluginKey?: string | null;
  /** The plugins in the team catalog, for adding a skill to one of them. */
  teamPlugins?: readonly TeamPluginChoice[];
  /** Set when the team catalog could not be loaded, so an empty list is not reported as no plugins yet. */
  catalogError?: HubBranchCode;
  styles: ReturnType<typeof useStyles>;
  /** Called after a package was accepted, so this machine pulls it and the hub reloads the team catalog. */
  onPublished: (personalCopyDeleted?: boolean) => void;
}

const NO_PLUGINS: readonly TeamPluginChoice[] = [];

export function PublishDialog({ open, onClose, skillName, pluginKey, teamPlugins = NO_PLUGINS, catalogError, styles, onPublished }: PublishDialogProps) {
  const { t } = useTranslation(messages);
  const previewRpc = useRpc(skillPublishPreviewRpc);
  const publishRpc = useRpc(skillPublishRpc);
  const [path, setPath] = useState("");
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
  const picked = teamPlugins.find((plugin) => choiceKey(plugin) === choice) ?? teamPlugins[0] ?? null;

  const runPreview = useCallback(async (nextSource: PublishSource) => {
    const mine = ++round.current;
    replaceRound.current++;
    setError(null);
    setPhase({ step: "loading" });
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
    setPhase({ step: "review", preview: result, source: nextSource });
  }, []);

  useEffect(() => {
    activePublish.current = null;
    if (!open) {
      round.current++;
      replaceRound.current++;
      return;
    }
    setPath("");
    setName("");
    setDescription("");
    setError(null);
    setBusy(false);
    setChoice("");
    setConfirmReplace(false);
    setReplace(null);
    setReplaceLoading(false);
    setPhase({ step: "source" });
    if (fixed) void runPreview(fixed);
    return () => {
      round.current++;
      replaceRound.current++;
    };
  }, [open, fixed, runPreview]);

  const publish = useCallback(async () => {
    if (phase.step !== "review" || activePublish.current !== null) return;
    const mine = ++round.current;
    activePublish.current = mine;
    setBusy(true);
    setError(null);
    const offered = phase.preview.files.filter((file) => !file.skipped).map((file) => file.path);
    let result: PublishResult;
    try {
      result = await publishRpc({
        kind: "plugin",
        source: phase.source,
        name: name.trim(),
        description: description.trim(),
        teamId,
        reviewedPaths: offered,
        includePaths: offered.filter((path) => !unticked.includes(path)),
        ...(replace && confirmReplace ? { confirmReplace: replace.token } : {}),
      });
    } catch {
      result = { state: "error", code: "bad_response" };
    }
    if (activePublish.current === mine) activePublish.current = null;
    // The package may be live even when the dialog was closed meanwhile, so the hub reloads either way.
    // A request is not live yet, but the hub reloads: the request shows in the team tab, and a new plugin is asked for here.
    if (result.state === "ok") onPublishedRef.current(result.personalCopy === "deleted");
    else if (result.state === "requested") onPublishedRef.current(false);
    if (mine !== round.current) return;
    setBusy(false);
    if (result.state === "error") {
      setError(result.code);
      return;
    }
    setPhase({ step: "done", result, name: name.trim() });
  }, [phase, publishRpc, name, description, teamId, unticked, confirmReplace, replace]);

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
  const sent = review ? review.files.filter((file) => !file.skipped && !unticked.includes(file.path)) : [];
  const sentBytes = sent.reduce((sum, file) => sum + file.bytes, 0);
  // A member's package goes to the admins; an admin, or a role the login did not record, publishes.
  const requesting = review?.teams.find((team) => team.teamId === teamId)?.admin === false;
  const canPublish =
    review !== null &&
    !busy &&
    name.trim().length > 0 &&
    teamId !== "" &&
    sent.length > 0 &&
    (!review.replacedSkill || (confirmReplace && replace !== null));

  return (
    <Modal open={open} title={adding ? t("publish.addTitle") : t("publish.title")} onOpenChange={(next) => { if (!next) onClose(); }}>
      <Modal.Content>
        <View style={{ gap: 12 }}>
          {phase.step === "done" ? (
            <View style={{ gap: 8 }}>
              <Text style={styles.text}>{phase.result.state === "requested" ? t("publish.requestedTitle") : t("publish.doneTitle")}</Text>
              <Text style={styles.muted}>
                {phase.result.state === "requested"
                  ? t("publish.requested", { name: phase.name })
                  : phase.result.unchanged
                    ? t("publish.doneSame", { name: phase.name, version: phase.result.version })
                    : t("publish.done", { name: phase.name, version: phase.result.version })}
              </Text>
              {phase.result.personalCopy ? (
                <Text style={styles.muted}>{t(`publish.personal.${phase.result.personalCopy}`, { name: skillName ?? "" })}</Text>
              ) : null}
              <Pressable accessibilityRole="button" accessibilityLabel={t("publish.close")} onPress={onClose} style={styles.primary}>
                <Text style={styles.primaryText}>{t("publish.close")}</Text>
              </Pressable>
            </View>
          ) : (
            <>
              <Text style={styles.lead}>{adding ? t("publish.addLead", { name: skillName ?? "" }) : t("publish.lead")}</Text>
              {phase.step === "source" || phase.step === "loading" ? (
                <View style={{ gap: 8 }}>
                  {fixed ? (
                    <Text style={styles.text}>{t("publish.fromPlugin", { name: pluginName })}</Text>
                  ) : adding ? (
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
                  ) : (
                    <>
                      <Text style={styles.label}>{t("publish.sourceLabel")}</Text>
                      <TextInput value={path} onChangeText={setPath} editable={phase.step !== "loading"} placeholder={t("publish.sourcePlaceholder")} style={styles.input} />
                      <Text style={styles.muted}>{t("publish.sourceHint")}</Text>
                      <Pressable
                        testID="publish-check"
                        accessibilityRole="button"
                        accessibilityLabel={t("publish.check")}
                        disabled={phase.step === "loading" || path.trim() === ""}
                        onPress={() => void runPreview({ path: path.trim() })}
                        style={styles.primary}
                      >
                        <Text style={styles.primaryText}>{phase.step === "loading" ? t("publish.checking") : t("publish.check")}</Text>
                      </Pressable>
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
                  <Text style={styles.muted}>{t("publish.folder", { folder: review.folder })}</Text>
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
                          void runPreview({ path: copy.folder });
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
                  <Text style={styles.label}>{t("publish.filesTitle", { count: sent.length, size: formatBytes(sentBytes) })}</Text>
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
                  <Text style={styles.muted}>{requesting ? t("publish.memberNote") : t("publish.adminNote")}</Text>
                  {fixed ? (
                    <View style={{ gap: 4 }}>
                      <Text style={styles.label}>{requesting ? t("publish.afterRequestTitle") : t("publish.afterTitle")}</Text>
                      <Text style={styles.muted}>{requesting ? t("publish.afterRequestText") : t("publish.afterText")}</Text>
                    </View>
                  ) : null}
                  <View style={styles.row}>
                    <Pressable
                      testID="publish-submit"
                      accessibilityRole="button"
                      accessibilityLabel={requesting ? t("publish.request") : t("publish.publish")}
                      disabled={!canPublish}
                      onPress={() => void publish()}
                      style={styles.primary}
                    >
                      <Text style={styles.primaryText}>
                        {requesting ? (busy ? t("publish.requesting") : t("publish.request")) : busy ? t("publish.publishing") : t("publish.publish")}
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
                          void runPreview(reviewSource);
                        }}
                        style={styles.ghost}
                      >
                        <Text style={styles.text}>{t("publish.check")}</Text>
                      </Pressable>
                    ) : (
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

              {error ? <Text style={styles.error}>{t(`publishErrors.${error}`)}</Text> : null}
            </>
          )}
        </View>
      </Modal.Content>
    </Modal>
  );
}
