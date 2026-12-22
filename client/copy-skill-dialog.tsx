import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useTranslation } from "@getpaseo/plugin/client";
import { Modal } from "@getpaseo/plugin/client/ui";
import type { CopyView, SkillCopiesState } from "../shared/skill-copies";
import { messages } from "./messages";
import type { useStyles } from "./skill-hub-screen";
import { copyReasonKey, isOpenCopy, versionTitles, type TeamSkillRow } from "./skill-hub-view";
import { NoticeCard, type NoticeTone } from "./skill-notice-card";

export interface CopySkillDialogProps {
  skill: TeamSkillRow | null;
  copies: readonly CopyView[];
  styles: ReturnType<typeof useStyles>;
  /** Asks for the skill; the new state, or null when the request did not go through. */
  onCopy: (inventoryId: number) => Promise<SkillCopiesState | null>;
  onCancel: (copyId: string) => Promise<boolean>;
  onClose: () => void;
}

/** One press asks a teammate's machine for the skill; the dialog then shows where the copy is. */
export function CopySkillDialog({ skill, copies, styles, onCopy, onCancel, onClose }: CopySkillDialogProps) {
  const { t } = useTranslation(messages);
  const [hash, setHash] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<"request" | "action" | null>(null);
  // The copy asked for here, so its result shows after it is no longer open.
  const [asked, setAsked] = useState<string | null>(null);
  const name = skill?.name ?? "";
  // The skill on screen now: an answer for one that was closed meanwhile is dropped.
  const onScreen = useRef(name);
  onScreen.current = name;
  useEffect(() => {
    setBusy(false);
    setHash(null);
    setFailed(null);
    setAsked(null);
  }, [name]);

  const version = skill?.versions.find((item) => item.hash === hash) ?? skill?.versions[0];
  // The owner that is asked: the first one, who is online when anybody is.
  const owner = version?.owners[0];
  const openCopy = copies.find((copy) => copy.name === name && isOpenCopy(copy));
  const shown = copies.find((copy) => copy.copyId === asked) ?? openCopy;

  const request = async () => {
    if (!owner) return;
    setBusy(true);
    setFailed(null);
    const state = await onCopy(owner.inventoryId);
    if (onScreen.current !== name) return;
    if (state) setAsked(state.copies.find((copy) => copy.name === name && isOpenCopy(copy))?.copyId ?? null);
    else setFailed("request");
    setBusy(false);
  };
  const cancel = async (copyId: string) => {
    setBusy(true);
    setFailed(null);
    const done = await onCancel(copyId);
    if (onScreen.current !== name) return;
    if (done) setAsked(null);
    else setFailed("action");
    setBusy(false);
  };

  const progress = (copy: CopyView): { tone: NoticeTone; heading: string; note: string } => {
    const vars = { name: copy.ownerName };
    if (copy.needsChoice) return { tone: "warn", heading: t("copies.conflictTitle"), note: t("copies.chooseInInbox") };
    if (copy.status === "installed") return { tone: "good", heading: t("copies.arrivedTitle"), note: t("copies.arrivedNote", vars) };
    if (copy.status === "failed") {
      return { tone: "bad", heading: t("copies.failedTitle"), note: t("copies.failedNote", { ...vars, reason: t(copyReasonKey(copy.reason)) }) };
    }
    if (copy.status === "waiting" && !copy.ownerOnline) {
      return { tone: "warn", heading: t("copies.waitingTitle", vars), note: t("copies.waitingNote", vars) };
    }
    return { tone: "warn", heading: t("copies.copyingTitle", vars), note: t("copies.copyingNote") };
  };

  const card = () => {
    if (!shown) return null;
    const { tone, heading, note } = progress(shown);
    return (
      <NoticeCard testID="copy-progress" tone={tone} heading={heading} name={shown.name} styles={styles}>
        <Text style={styles.muted}>{note}</Text>
        {shown.status === "installed" && shown.changed ? <Text style={styles.warnNote}>{t("copies.changed", { name: shown.ownerName })}</Text> : null}
        {failed === "action" ? <Text style={styles.error}>{t("copies.actionFailed")}</Text> : null}
        {isOpenCopy(shown) && !shown.needsChoice ? (
          <View style={styles.row}>
            <Pressable testID="copy-cancel" accessibilityRole="button" accessibilityLabel={t("copies.cancel")} disabled={busy} onPress={() => void cancel(shown.copyId)} style={styles.ghost}>
              <Text style={styles.text}>{t("copies.cancel")}</Text>
            </Pressable>
          </View>
        ) : null}
      </NoticeCard>
    );
  };

  const titles = skill ? versionTitles(skill.versions).map((item) => `${t("copies.versionOf", { name: item.name })}${item.again}`) : [];

  return (
    <Modal
      open={skill !== null}
      title={t("copies.dialogTitle", { name })}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Modal.Content>
        {skill && shown && (isOpenCopy(shown) || shown.copyId === asked) ? (
          card()
        ) : skill && owner ? (
          <View testID="copy-choose" style={{ gap: 12 }}>
            {skill.versions.length > 1 ? <Text style={styles.muted}>{t("copies.choose", { count: skill.versions.length })}</Text> : null}
            {skill.versions.map((item, index) => (
              <Pressable
                key={item.hash}
                testID={`copy-version:${index}`}
                accessibilityRole="radio"
                accessibilityState={{ checked: item === version }}
                accessibilityLabel={titles[index]}
                onPress={() => setHash(item.hash)}
                style={[styles.choice, item === version ? styles.selected : null]}
              >
                <View style={[styles.radio, item === version ? styles.selected : null]}>
                  {item === version ? <View style={styles.radioDot} /> : null}
                </View>
                <View style={{ flexShrink: 1 }}>
                  <Text style={styles.strong}>{titles[index]}</Text>
                  <Text style={styles.muted}>
                    {t(item.owners[0]?.online ? "copies.versionOnline" : "copies.versionOffline", { count: item.owners.length })}
                  </Text>
                </View>
              </Pressable>
            ))}
            <View style={styles.warning}>
              <Text style={styles.warnNote}>{t("copies.warning")}</Text>
            </View>
            {owner.online ? null : <Text style={styles.muted}>{t("copies.offlineNote", { name: owner.name })}</Text>}
            {failed === "request" ? <Text style={styles.error}>{t("copies.requestFailed")}</Text> : null}
            <View style={[styles.row, { justifyContent: "flex-end" }]}>
              <Pressable testID="copy-close" accessibilityRole="button" accessibilityLabel={t("copies.close")} onPress={onClose} style={styles.ghost}>
                <Text style={styles.text}>{t("copies.close")}</Text>
              </Pressable>
              <Pressable
                testID="copy-confirm"
                accessibilityRole="button"
                accessibilityLabel={owner.online ? t("copies.copyNow") : t("copies.copyWhenOn", { name: owner.name })}
                disabled={busy}
                onPress={() => void request()}
                style={styles.primary}
              >
                <Text style={styles.primaryText}>{owner.online ? t("copies.copyNow") : t("copies.copyWhenOn", { name: owner.name })}</Text>
              </Pressable>
            </View>
          </View>
        ) : null}
      </Modal.Content>
    </Modal>
  );
}
