import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Modal, SettingsSelect, TextInput } from "@getpaseo/plugin/client/ui";
import { messages } from "./messages";
import type { useStyles } from "./skill-hub-screen";
import { skillPublishPreviewRpc, skillPublishRpc } from "../shared/rpc";
import type { PublishErrorCode, PublishKind, PublishPreview, PublishResult, PublishSource } from "../shared/publish";

type Ready = Extract<PublishPreview, { state: "ok" }>;
type Done = Extract<PublishResult, { state: "ok" }>;
type Phase =
  | { step: "source" }
  | { step: "loading" }
  // The review keeps the kind and the source that were read. Publish sends these, never what the form shows now.
  | { step: "review"; preview: Ready; kind: PublishKind; source: PublishSource }
  | { step: "done"; result: Done; name: string };

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface PublishDialogProps {
  open: boolean;
  onClose: () => void;
  /** Set when the dialog opens from an installed skill: the folder is found by name, no path is typed. */
  skillName?: string | null;
  /** Set when the dialog opens from a plugin Claude Code installed: `<name>@<marketplace>`, never a path. */
  pluginKey?: string | null;
  styles: ReturnType<typeof useStyles>;
  /** Called after a package was accepted, so the hub reloads the team catalog. */
  onPublished: () => void;
}

export function PublishDialog({ open, onClose, skillName, pluginKey, styles, onPublished }: PublishDialogProps) {
  const { t } = useTranslation(messages);
  const previewRpc = useRpc(skillPublishPreviewRpc);
  const publishRpc = useRpc(skillPublishRpc);
  const [kind, setKind] = useState<PublishKind>("skill");
  const [path, setPath] = useState("");
  const [phase, setPhase] = useState<Phase>({ step: "source" });
  const [error, setError] = useState<PublishErrorCode | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [teamId, setTeamId] = useState("");
  const [unticked, setUnticked] = useState<readonly string[]>([]);
  const [busy, setBusy] = useState(false);
  // A reply that arrives after the dialog closed or reopened must not change the new state.
  const round = useRef(0);
  // The host may hand out a new RPC function on every render. The open effect must not restart for that.
  const previewRef = useRef(previewRpc);
  previewRef.current = previewRpc;
  const onPublishedRef = useRef(onPublished);
  onPublishedRef.current = onPublished;
  // State updates lag a render, so a fast double press needs a token that changes at once.
  const activePublish = useRef<number | null>(null);

  // An installed skill or plugin fixes both the kind and the source: nothing is typed.
  const fixed = useMemo<{ kind: PublishKind; source: PublishSource } | null>(
    () =>
      pluginKey
        ? { kind: "plugin", source: { claudePlugin: pluginKey } }
        : skillName
          ? { kind: "skill", source: { skillName } }
          : null,
    [pluginKey, skillName],
  );
  const pluginName = pluginKey ? pluginKey.slice(0, pluginKey.indexOf("@")) : "";

  const source = useCallback((): PublishSource => fixed?.source ?? { path: path.trim() }, [fixed, path]);

  const runPreview = useCallback(
    async (nextKind: PublishKind, nextSource: PublishSource) => {
      const mine = ++round.current;
      setError(null);
      setPhase({ step: "loading" });
      let result: PublishPreview;
      try {
        result = await previewRef.current({ kind: nextKind, source: nextSource });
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
      setPhase({ step: "review", preview: result, kind: nextKind, source: nextSource });
    },
    [],
  );

  useEffect(() => {
    activePublish.current = null;
    if (!open) {
      round.current++;
      return;
    }
    setKind("skill");
    setPath("");
    setName("");
    setDescription("");
    setError(null);
    setBusy(false);
    setPhase({ step: "source" });
    if (fixed) void runPreview(fixed.kind, fixed.source);
    return () => {
      round.current++;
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
        kind: phase.kind,
        source: phase.source,
        name: name.trim(),
        description: description.trim(),
        teamId,
        reviewedPaths: offered,
        includePaths: offered.filter((path) => !unticked.includes(path)),
      });
    } catch {
      result = { state: "error", code: "bad_response" };
    }
    if (activePublish.current === mine) activePublish.current = null;
    // The package may be live even when the dialog was closed meanwhile, so the hub reloads either way.
    if (result.state === "ok") onPublishedRef.current();
    if (mine !== round.current) return;
    setBusy(false);
    if (result.state === "error") {
      setError(result.code);
      return;
    }
    setPhase({ step: "done", result, name: name.trim() });
  }, [phase, publishRpc, name, description, teamId, unticked]);

  const toggle = (filePath: string) =>
    setUnticked((current) => (current.includes(filePath) ? current.filter((item) => item !== filePath) : [...current, filePath]));

  const review = phase.step === "review" ? phase.preview : null;
  const sent = review ? review.files.filter((file) => !file.skipped && !unticked.includes(file.path)) : [];
  const sentBytes = sent.reduce((sum, file) => sum + file.bytes, 0);
  const canPublish = review !== null && !busy && name.trim().length > 0 && teamId !== "" && sent.length > 0;

  return (
    <Modal open={open} title={t("publish.title")} onOpenChange={(next) => { if (!next) onClose(); }}>
      <Modal.Content>
        <View style={{ gap: 12 }}>
          {phase.step === "done" ? (
            <View style={{ gap: 8 }}>
              <Text style={styles.text}>{t("publish.doneTitle")}</Text>
              <Text style={styles.muted}>
                {phase.result.unchanged
                  ? t("publish.doneSame", { name: phase.name, version: phase.result.version })
                  : t("publish.done", { name: phase.name, version: phase.result.version })}
              </Text>
              <Pressable accessibilityRole="button" accessibilityLabel={t("publish.close")} onPress={onClose} style={styles.primary}>
                <Text style={styles.primaryText}>{t("publish.close")}</Text>
              </Pressable>
            </View>
          ) : (
            <>
              <Text style={styles.lead}>{t("publish.lead")}</Text>
              {phase.step === "source" || phase.step === "loading" ? (
                <View style={{ gap: 8 }}>
                  {fixed ? (
                    <Text style={styles.text}>
                      {fixed.kind === "plugin" ? t("publish.fromPlugin", { name: pluginName }) : t("publish.fromSkill", { name: skillName ?? "" })}
                    </Text>
                  ) : (
                    <>
                      <Text style={styles.label}>{t("publish.kindLabel")}</Text>
                      <View style={styles.row}>
                        {(["skill", "plugin"] as const).map((option) => (
                          <Pressable
                            key={option}
                            testID={`publish-kind-${option}`}
                            accessibilityRole="radio"
                            accessibilityLabel={t(option === "skill" ? "publish.kindSkill" : "publish.kindPlugin")}
                            disabled={phase.step === "loading"}
                            onPress={() => setKind(option)}
                            style={kind === option ? styles.tabOn : styles.tab}
                          >
                            <Text style={kind === option ? styles.tabTextOn : styles.tabText}>{t(option === "skill" ? "publish.kindSkill" : "publish.kindPlugin")}</Text>
                          </Pressable>
                        ))}
                      </View>
                      <Text style={styles.label}>{t("publish.sourceLabel")}</Text>
                      <TextInput value={path} onChangeText={setPath} editable={phase.step !== "loading"} placeholder={t("publish.sourcePlaceholder")} style={styles.input} />
                      <Text style={styles.muted}>{t("publish.sourceHint")}</Text>
                      <Pressable
                        testID="publish-check"
                        accessibilityRole="button"
                        accessibilityLabel={t("publish.check")}
                        disabled={phase.step === "loading" || path.trim() === ""}
                        onPress={() => void runPreview(kind, source())}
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
                      onPress={() => void runPreview(fixed.kind, fixed.source)}
                      style={styles.primary}
                    >
                      <Text style={styles.primaryText}>{t("publish.check")}</Text>
                    </Pressable>
                  ) : null}
                </View>
              ) : null}

              {review ? (
                <View style={{ gap: 8 }}>
                  <Text style={styles.muted}>{t("publish.folder", { folder: review.folder })}</Text>
                  <Text style={styles.label}>{t("publish.nameLabel")}</Text>
                  <TextInput value={name} onChangeText={setName} style={styles.input} />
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
                  <Text style={styles.muted}>{t("publish.adminNote")}</Text>
                  {fixed?.kind === "plugin" ? (
                    <View style={{ gap: 4 }}>
                      <Text style={styles.label}>{t("publish.afterTitle")}</Text>
                      <Text style={styles.muted}>{t("publish.afterText")}</Text>
                    </View>
                  ) : null}
                  <View style={styles.row}>
                    <Pressable
                      testID="publish-submit"
                      accessibilityRole="button"
                      accessibilityLabel={t("publish.publish")}
                      disabled={!canPublish}
                      onPress={() => void publish()}
                      style={styles.primary}
                    >
                      <Text style={styles.primaryText}>{busy ? t("publish.publishing") : t("publish.publish")}</Text>
                    </Pressable>
                    {fixed ? (
                      <Pressable
                        testID="publish-recheck"
                        accessibilityRole="button"
                        accessibilityLabel={t("publish.check")}
                        disabled={busy}
                        onPress={() => {
                          if (activePublish.current !== null) return;
                          void runPreview(fixed.kind, fixed.source);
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
