import { Fragment, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useTranslation } from "@getpaseo/plugin/client";
import type { CopyChoice } from "../shared/skill-copies";
import { useMachineInSentence } from "./machine-in-sentence";
import { messages } from "./messages";
import type { useStyles } from "./skill-hub-screen";
import { changedLines, copyReasonKey, fromCorrection, type ImprovementCard, type InboxEntry, type MergedCard, type SameNameCard } from "./skill-hub-view";
import { NoticeCard, type NoticeTone } from "./skill-notice-card";

export interface SkillInboxProps {
  entries: readonly InboxEntry[];
  styles: ReturnType<typeof useStyles>;
  /** The user's answer; false when it did not work. */
  onChoose: (copyId: string, choice: CopyChoice) => Promise<boolean>;
  /** Opens the compare or the rename steps of two skills of one name. */
  onSameName?: (view: "compare" | "rename", card: SameNameCard) => void;
  /** Asks before the folder of a card takes the newer version. */
  onPull?: (card: MergedCard) => void;
  /** Opens the suggestion of a card. */
  onImprove?: (card: ImprovementCard) => void;
}

/**
 * The notices of the Inbox: a suggestion for a skill, a removed server copy, a merged new version, two skills of one name,
 * a held removal of team skills, or a skill copy to choose, arrived, waiting, failed or taken from you.
 */
export function SkillInbox({ entries, styles, onChoose, onSameName, onPull, onImprove }: SkillInboxProps) {
  const { t } = useTranslation(messages);
  const inSentence = useMachineInSentence();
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
  const sameName = (card: SameNameCard) => {
    const { name, left, right, suggested, rename } = card.pair;
    const earlier = inSentence(left.machine, { word: true });
    const later = inSentence(right.machine, { word: true });
    const body = [
      // The first words of the card.
      t("synced.card.body", { left: earlier.charAt(0).toUpperCase() + earlier.slice(1), right: later, name }),
      ...(suggested ? [t("synced.card.suggest", { machine: later, suggested })] : []),
      t("synced.card.noAuto"),
    ].join(" ");
    const open = (view: "compare" | "rename", label: string) => (
      <Pressable testID={`inbox-${view}:${card.key}`} accessibilityRole="button" accessibilityLabel={label} onPress={() => onSameName?.(view, card)} style={styles.ghost}>
        <Text style={styles.text}>{label}</Text>
      </Pressable>
    );
    return (
      <Fragment key={card.key}>
        <NoticeCard testID="inbox-same_name" tone="warn" heading={t("synced.card.tag")} name={t("synced.card.title", { name })} styles={styles}>
          <Text style={styles.text}>{body}</Text>
          <Text style={styles.muted}>{t("synced.card.until")}</Text>
          <View style={styles.row}>
            {open("compare", t("synced.compare.button"))}
            {rename ? open("rename", t("synced.rename.button")) : null}
          </View>
        </NoticeCard>
        <View style={styles.panel}>
          <Text style={styles.muted}>{t("synced.card.goes", { name })}</Text>
        </View>
      </Fragment>
    );
  };
  const merged = (card: MergedCard) => (
    <NoticeCard key={card.key} testID="inbox-merged" tone="warn" heading={t("synced.card.tag")} name={t("synced.merged.title", { name: card.name })} styles={styles}>
      <Text style={styles.text}>{t("synced.merged.body", { n: card.version, a: card.mine, b: card.other, machine: inSentence(card.machine) })}</Text>
      <Text style={styles.warnNote}>{t("synced.merged.changed", { a: card.mine })}</Text>
      <View style={styles.row}>
        <Pressable testID={`inbox-pull:${card.key}`} accessibilityRole="button" accessibilityLabel={t("synced.pull.button")} onPress={() => onPull?.(card)} style={styles.primary}>
          <Text style={styles.primaryText}>{t("synced.pull.button")}</Text>
        </Pressable>
      </View>
    </NoticeCard>
  );
  const suggestion = (card: ImprovementCard) => {
    const { improvement } = card.target;
    const { numbers, changes } = improvement;
    const corrected = fromCorrection(improvement);
    // With no session left to count, no line says a count.
    const counted = numbers.sessions > 0;
    const body = [
      improvement.reason,
      ...(!counted ? [] : [corrected ? t(numbers.sessions === 1 ? "improve.card.correctedOne" : "improve.card.corrected", { count: numbers.sessions }) : t("improve.card.repeats", { count: numbers.sessions })]),
      ...(changes ? [t("improve.card.lines", { count: changedLines(changes) })] : []),
    ].join(" ");
    return (
      <NoticeCard key={card.key} testID="inbox-improvement" tone="warn" heading={t("improve.tag")} name={card.name} styles={styles}>
        <Text style={styles.text}>{body}</Text>
        {counted && !corrected ? <Text style={styles.muted}>{t("improve.card.rate", { uses: numbers.uses, judged: numbers.judged })}</Text> : null}
        <View style={styles.row}>
          <Pressable testID={`inbox-open:${card.key}`} accessibilityRole="button" accessibilityLabel={t("improve.open")} onPress={() => onImprove?.(card)} style={styles.primary}>
            <Text style={styles.primaryText}>{t("improve.open")}</Text>
          </Pressable>
        </View>
      </NoticeCard>
    );
  };
  const lines = (entry: Exclude<InboxEntry, { kind: "same_name" | "merged" | "improvement" }>): { tone: NoticeTone; heading: string; name: string; note: string } => {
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
        if (entry.kind === "same_name") return sameName(entry);
        if (entry.kind === "merged") return merged(entry);
        if (entry.kind === "improvement") return suggestion(entry);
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
