import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useTranslation } from "@getpaseo/plugin/client";
import type { CopyChoice } from "../shared/skill-copies";
import { messages } from "./messages";
import type { useStyles } from "./skill-hub-screen";
import { copyReasonKey, type InboxEntry } from "./skill-hub-view";
import { NoticeCard, type NoticeTone } from "./skill-notice-card";

export interface SkillInboxProps {
  entries: readonly InboxEntry[];
  styles: ReturnType<typeof useStyles>;
  /** The user's answer; false when it did not work. */
  onChoose: (copyId: string, choice: CopyChoice) => Promise<boolean>;
}

/** The notices of the Inbox: a removed server copy, a held removal of team skills, or a skill copy to choose, arrived, waiting, failed or taken from you. */
export function SkillInbox({ entries, styles, onChoose }: SkillInboxProps) {
  const { t } = useTranslation(messages);
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  const choose = async (copyId: string, choice: CopyChoice) => {
    setBusy(copyId);
    setFailed(null);
    if (!(await onChoose(copyId, choice))) setFailed(copyId);
    setBusy(null);
  };
  const button = (copyId: string, choice: CopyChoice, label: string, primary = false) => (
    <Pressable
      testID={`inbox-${choice}:${copyId}`}
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={busy === copyId}
      onPress={() => void choose(copyId, choice)}
      style={primary ? styles.primary : styles.ghost}
    >
      <Text style={primary ? styles.primaryText : styles.text}>{label}</Text>
    </Pressable>
  );
  const lines = (entry: InboxEntry): { tone: NoticeTone; heading: string; name: string; note: string } => {
    if (entry.kind === "sync_stopped") {
      return { tone: "bad", heading: t("synced.inboxTag"), name: entry.name ?? t("synced.deletedName"), note: t("synced.inboxBody") };
    }
    if (entry.kind === "given") {
      return { tone: "info", heading: t("copies.given", { name: entry.given.requesterName }), name: entry.given.name, note: t("copies.givenNote") };
    }
    if (entry.kind === "removal_held") {
      const heading = t("hub.issue.removal_held", { skills: entry.skills.join(", "), plugin: entry.plugin });
      return { tone: "warn", heading, name: entry.plugin, note: t("hub.removalHeldNext") };
    }
    const { copy } = entry;
    const vars = { name: copy.ownerName };
    if (entry.kind === "choice") return { tone: "warn", heading: t("copies.conflictTitle"), name: copy.name, note: t("copies.conflictNote") };
    if (entry.kind === "arrived") return { tone: "good", heading: t("copies.arrivedTitle"), name: copy.name, note: t("copies.arrivedNote", vars) };
    if (entry.kind === "failed") {
      const note = t("copies.failedNote", { ...vars, reason: t(copyReasonKey(copy.reason)) });
      return { tone: "bad", heading: t("copies.failedTitle"), name: copy.name, note };
    }
    if (copy.status === "waiting" && !copy.ownerOnline) {
      return { tone: "warn", heading: t("copies.waitingTitle", vars), name: copy.name, note: t("copies.waitingNote", vars) };
    }
    return { tone: "warn", heading: t("copies.copyingTitle", vars), name: copy.name, note: t("copies.copyingNote") };
  };

  return (
    <View style={{ gap: 12 }}>
      {entries.map((entry) => {
        const { tone, heading, name, note } = lines(entry);
        return (
          <NoticeCard key={entry.key} testID={`inbox-${entry.kind}`} tone={tone} heading={heading} name={name} styles={styles}>
            <Text style={styles.muted}>{note}</Text>
            {entry.kind === "arrived" && entry.copy.changed ? <Text style={styles.warnNote}>{t("copies.changed", { name: entry.copy.ownerName })}</Text> : null}
            {"copy" in entry && failed === entry.copy.copyId ? <Text style={styles.error}>{t("copies.actionFailed")}</Text> : null}
            {entry.kind === "choice" ? (
              <View style={styles.row}>
                {button(entry.copy.copyId, "replace", t("copies.replace"), true)}
                {button(entry.copy.copyId, "keep", t("copies.keep"))}
              </View>
            ) : null}
            {entry.kind === "waiting" ? (
              <View style={styles.row}>{button(entry.copy.copyId, "cancel", t("copies.cancel"))}</View>
            ) : null}
          </NoticeCard>
        );
      })}
    </View>
  );
}
