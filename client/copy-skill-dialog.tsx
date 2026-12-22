import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useTranslation } from "@getpaseo/plugin/client";
import { Modal } from "@getpaseo/plugin/client/ui";
import type { CopyView, SkillCopiesState } from "../shared/skill-copies";
import { messages } from "./messages";
import type { useStyles } from "./skill-hub-screen";
import { copyReasonKey, isOpenCopy, type TeamSkillRow } from "./skill-hub-view";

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
  const openCopy = copies.find((copy) => copy.name === name && isOpenCopy(copy));
  const shown = copies.find((copy) => copy.copyId === asked) ?? openCopy;

  const request = async () => {
    const owner = version?.owners[0];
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

  const progress = (copy: CopyView) => {
    if (copy.needsChoice) return t("copies.chooseInInbox", { name: copy.name });
    if (copy.status === "installed") return t("copies.arrivedNote", { name: copy.ownerName });
    if (copy.status === "failed") return t(copyReasonKey(copy.reason));
    if (copy.status === "waiting" && !copy.ownerOnline) return t("copies.waiting", { name: copy.ownerName });
    return t("copies.copying", { name: copy.ownerName });
  };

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
          <View testID="copy-progress" style={{ gap: 12 }}>
            <Text style={styles.text}>{progress(shown)}</Text>
            {failed === "action" ? <Text style={styles.error}>{t("copies.actionFailed")}</Text> : null}
            {isOpenCopy(shown) && !shown.needsChoice ? (
              <Pressable testID="copy-cancel" accessibilityRole="button" accessibilityLabel={t("copies.cancel")} disabled={busy} onPress={() => void cancel(shown.copyId)} style={styles.ghost}>
                <Text style={styles.text}>{t("copies.cancel")}</Text>
              </Pressable>
            ) : null}
          </View>
        ) : skill ? (
          <View testID="copy-choose" style={{ gap: 12 }}>
            <Text style={styles.muted}>{t("copies.choose")}</Text>
            {skill.versions.map((item, index) => (
              <Pressable
                key={item.hash}
                testID={`copy-version:${index}`}
                accessibilityRole="radio"
                accessibilityState={{ checked: item === version }}
                accessibilityLabel={t("copies.version", { number: index + 1 })}
                onPress={() => setHash(item.hash)}
                style={[styles.panel, item === version ? styles.selected : null]}
              >
                <Text style={styles.text}>{t("copies.version", { number: index + 1 })}</Text>
                {item.owners.map((owner) => (
                  <Text key={owner.inventoryId} style={styles.muted}>
                    {t(owner.online ? "copies.online" : "copies.offline", { name: owner.name })}
                  </Text>
                ))}
              </Pressable>
            ))}
            <Text style={styles.error}>{t("copies.warning")}</Text>
            {failed === "request" ? <Text style={styles.error}>{t("copies.requestFailed")}</Text> : null}
            <Pressable testID="copy-confirm" accessibilityRole="button" accessibilityLabel={t("copies.copy")} disabled={busy} onPress={() => void request()} style={styles.primary}>
              <Text style={styles.primaryText}>{t("copies.copy")}</Text>
            </Pressable>
          </View>
        ) : null}
      </Modal.Content>
    </Modal>
  );
}
