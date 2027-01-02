/**
 * One suggestion for a personal skill: the change, the reason, the sessions behind it and the good uses. The owner
 * approves it, which writes the skill on this machine, or rejects it with a reason. Another reader only reads.
 */
import { useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { InventoryHarnessId } from "../shared/inventory";
import { skillsImprovementApplyRpc, skillsImprovementRejectRpc, skillsSyncedRestoreRpc } from "../shared/rpc";
import { IMPROVEMENT_REASON_MAX, type ImprovementApply, type ImprovementUse, type SyncedRestore } from "../shared/skill-synced";
import { ChangeViewer } from "./change-viewer";
import { DISABLED } from "./merge-dialog";
import { messages } from "./messages";
import type { useStyles } from "./skill-hub-screen";
import { changedLines, fromCorrection, shortDate, shortMachineName, type ImprovementTarget } from "./skill-hub-view";

type Written = Extract<ImprovementApply, { state: "ok" }>;
type Folder = Written["folders"][number];
type RestoreRefusal = Extract<SyncedRestore, { state: "error" }>["code"];
type Refusal = Extract<ImprovementApply, { state: "error" }>["code"] | "noAnswer" | "rejectFailed";

/** One folder of the machine; two projects can hold a skill of one tool. */
const folderId = ({ harness, rootKind, relativePath }: Folder["folder"]) => `${harness}\0${rootKind}\0${relativePath}`;

type DialogProps = {
  /** The name of the person who owns the skill. */
  owner: string;
  styles: ReturnType<typeof useStyles>;
  onClose: () => void;
  /** A folder of this machine was written, or the suggestion was rejected, so the list is read again. */
  onChanged: () => Promise<unknown>;
};

const KINDS = ["outdated_command", "missing_step", "wrong_order", "unclear_text"] as const;
const GOAL_TONE = { yes: "tagGood", no: "error" } as const;
const FOLLOW_TONE = { full: "tagGood", broken: "error", not_used: "warnNote" } as const;

export function ImprovementDialog({ target, ...props }: DialogProps & { target: ImprovementTarget | null }) {
  // Keyed by the suggestion, so that nothing of one is seen in another.
  return target ? <Suggestion key={`${target.teamId}:${target.improvement.proposal_id}`} target={target} {...props} /> : null;
}

function Suggestion({ target, owner, styles, onClose, onChanged }: DialogProps & { target: ImprovementTarget }) {
  const { t } = useTranslation(messages);
  const apply = useRpc(skillsImprovementApplyRpc);
  const reject = useRpc(skillsImprovementRejectRpc);
  const restore = useRpc(skillsSyncedRestoreRpc);
  const [applied, setApplied] = useState<Written | null>(null);
  const [rejected, setRejected] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [failure, setFailure] = useState<Refusal | null>(null);
  /** The written folders that are back as they were, and why the others are not. */
  const [restored, setRestored] = useState<readonly string[]>([]);
  const [backFailures, setBackFailures] = useState<readonly { id: string; tool: string; code: RestoreRefusal | "noAnswer" }[]>([]);
  const [busy, setBusy] = useState(false);
  // Holds a second press that comes before the next draw.
  const running = useRef(false);

  const { teamId, improvement, canDecide, tools, elsewhere } = target;
  const { proposal_id: proposalId, skill_id: skillId, name, base_version: base, numbers, changes } = improvement;
  const ids = { teamId, skillId, proposalId };
  const corrected = fromCorrection(improvement);
  const toolName = (harness: string) => {
    const known = InventoryHarnessId.safeParse(harness);
    return known.success ? t(`hub.harness.${known.data}`) : harness;
  };

  const written = applied?.folders.filter((row) => row.pulledHash !== undefined) ?? [];
  const left = written.filter((row) => !restored.includes(folderId(row.folder)));
  const changedHere = applied?.folders.some((row) => row.result === "written" || row.result === "already") === true;
  const back = written.length > 0 && left.length === 0;
  // Written with no way back: a file of the folder was edited while it was written.
  const stays = applied?.folders.filter((row) => row.result === "written" && row.pulledHash === undefined) ?? [];
  const next = applied?.version ?? base + 1;
  const open = applied === null && rejected === null;

  const run = async (job: () => Promise<void>, noAnswer: () => Promise<unknown> | void) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setFailure(null);
    try {
      await job();
    } catch {
      await noAnswer();
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  const approve = () =>
    run(
      async () => {
        const result = await apply(ids);
        if (result.state !== "ok") return setFailure(result.code);
        setApplied(result);
        await onChanged();
      },
      // A call with no answer does not say whether a folder was written.
      () => {
        setFailure("noAnswer");
        return onChanged();
      },
    );
  const turnDown = () =>
    run(
      async () => {
        const text = reason.trim();
        const result = await reject({ ...ids, reason: text });
        if (!result.ok) return setFailure("rejectFailed");
        setRejected(text);
        await onChanged();
      },
      () => setFailure("rejectFailed"),
    );
  const goBack = () =>
    run(
      async () => {
        const failed: { id: string; tool: string; code: RestoreRefusal | "noAnswer" }[] = [];
        const done = [...restored];
        for (const { folder, pulledHash } of left) {
          const result = await restore({ teamId, skillId, folder, pulledHash: pulledHash! }).catch(() => null);
          if (result?.state === "ok") done.push(folderId(folder));
          else failed.push({ id: folderId(folder), tool: toolName(folder.harness), code: result?.code ?? "noAnswer" });
        }
        setRestored(done);
        setBackFailures(failed);
        await onChanged();
      },
      () => undefined,
    );

  const button = (testID: string, label: string, onPress: () => void, primary = false, off = false) => {
    const disabled = busy || off;
    return (
      <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }} disabled={disabled} onPress={onPress} style={[primary ? styles.primary : styles.ghost, disabled ? DISABLED : null]}>
        <Text style={primary ? styles.primaryText : styles.text}>{label}</Text>
      </Pressable>
    );
  };
  const section = (title: string) => <Text style={styles.sectionTitle}>{title}</Text>;

  const failureText = (code: Refusal) => {
    if (code === "noAnswer") return t("improve.none.unknown");
    if (code === "rejectFailed") return t("improve.rejectFailed");
    return t(`improve.error.${code}`);
  };
  const backText = (code: RestoreRefusal | "noAnswer") => {
    if (code === "changed") return t("synced.pull.changed", { n: next });
    if (code === "write_failed") return t("changeErrors.write_failed");
    return code === "read_failed" || code === "not_owner" ? t("synced.merge.readFailed") : t("synced.pull.unknown");
  };

  const folderLine = ({ folder, result }: Folder) => {
    const tool = toolName(folder.harness);
    const done = result === "written" || result === "already";
    return (
      <Text key={folderId(folder)} style={done ? styles.tagGood : styles.error}>
        {done ? t("improve.folderDone", { tool }) : t(`improve.folder.${result}`, { tool })}
      </Text>
    );
  };

  const outcome = () => {
    if (rejected !== null) {
      return (
        <View style={styles.panel}>
          <Text style={styles.strong}>{t("improve.rejected")}</Text>
          <Text style={styles.text}>{t("improve.yourReason", { reason: rejected })}</Text>
          <Text style={styles.muted}>{t("improve.rejectedNext")}</Text>
        </View>
      );
    }
    if (!applied) return null;
    if (back) {
      return (
        <View style={styles.panel}>
          <Text style={styles.tagGood}>
            {[t("improve.wentBack", { n: base }), ...(applied.version === null ? [] : [t("improve.stillOnServer", { n: applied.version })])].join(" ")}
          </Text>
          {stays.map(folderLine)}
        </View>
      );
    }
    const first = applied.folders[0]!.result;
    // Nothing was written, for one cause: one block says it.
    if (!changedHere && applied.folders.every((row) => row.result === first) && first !== "written" && first !== "already") {
      return (
        <View style={styles.panel}>
          <Text style={styles.error}>{t(`improve.none.${first}`)}</Text>
          {first === "changed" ? <Text style={styles.text}>{t("improve.none.changedNext")}</Text> : null}
        </View>
      );
    }
    return (
      <View style={styles.panel}>
        {changedHere ? <Text style={styles.sectionTitle}>{t("improve.done", { name })}</Text> : null}
        {applied.folders.map(folderLine)}
        {changedHere ? (
          <Text style={styles.text}>
            {[applied.version === null ? t("improve.notSent") : t("improve.sent", { n: applied.version }), t("improve.nextOpen")].join(" ")}
          </Text>
        ) : null}
        {applied.folders.some((row) => row.result === "written") ? <Text style={styles.muted}>{t("improve.kept")}</Text> : null}
        {backFailures.map((row) => (
          <Text key={row.id} style={styles.error}>{`${row.tool}: ${backText(row.code)}`}</Text>
        ))}
        {left.length > 0 ? <View style={styles.row}>{button("improvement-back", t("improve.back"), () => void goBack())}</View> : null}
      </View>
    );
  };

  const answer = (question: string, value: string, tones: Readonly<Record<string, "tagGood" | "error" | "warnNote">>, text: () => string) => {
    // A value that is not known shows no tag.
    const tone = tones[value];
    return tone ? (
      <View style={styles.row}>
        <Text style={styles.muted}>{question}</Text>
        <Text style={styles[tone]}>{text()}</Text>
      </View>
    ) : null;
  };
  const session = (use: ImprovementUse, at: number) => (
    <View key={at} style={{ gap: 2 }}>
      <Text style={styles.strong}>{`${shortDate(use.at_ms)} · ${toolName(use.tool)} · ${use.task}`}</Text>
      {answer(t("improve.goal"), use.goal, GOAL_TONE, () => t(`improve.goalValue.${use.goal as keyof typeof GOAL_TONE}`))}
      {answer(t("improve.follow"), use.follow, FOLLOW_TONE, () => t(`improve.followValue.${use.follow as keyof typeof FOLLOW_TONE}`))}
      {use.step ? <Text style={styles.muted}>{use.step}</Text> : null}
      {use.problem ? <Text style={styles.text}>{use.problem}</Text> : null}
      {use.note ? <Text style={styles.text}>{use.note}</Text> : null}
    </View>
  );

  const kind = KINDS.find((known) => known === improvement.kind);
  const otherFields = improvement.protected_fields.filter((field) => field !== "allowed-tools");
  const offText = elsewhere ? t("improve.elsewhere", { machine: shortMachineName(elsewhere) }) : t("improve.notHere", { n: base });
  const toolList = tools.map(toolName).join(` ${t("improve.and")} `);

  return (
    <Modal open title={t("improve.title", { name })} onOpenChange={(shown) => { if (!shown && !running.current) onClose(); }}>
      <Modal.Content>
        <View style={{ gap: 12 }}>
          <View style={styles.row}>
            <Text style={styles.strong}>{t("improve.versionTag", { n: applied && changedHere && !back ? next : base })}</Text>
            {open ? <Text style={styles.warnNote}>{canDecide ? t("improve.waitsYou") : t("improve.waitsOwner", { name: owner })}</Text> : null}
          </View>
          <Text style={styles.muted}>{t("improve.whose", { name: owner })}</Text>
          {outcome()}
          {section(t("improve.what"))}
          {changes ? (
            <View style={{ gap: 4 }}>
              <Text style={styles.muted}>{t("improve.change", { from: base, to: base + 1, count: changedLines(changes) })}</Text>
              <ChangeViewer changes={changes} flat styles={styles} />
            </View>
          ) : (
            <Text style={styles.error}>{t(`changeErrors.${improvement.diff_error ?? "diff_failed"}`)}</Text>
          )}
          {/* Only `allowed-tools` lets the skill run a command, so the other fields are only named. */}
          {improvement.protected_fields.includes("allowed-tools") ? <Text style={styles.warnNote}>{t("improve.permission")}</Text> : null}
          {otherFields.length > 0 ? <Text style={styles.warnNote}>{t("improve.fields", { fields: otherFields.join(", ") })}</Text> : null}
          {section(t("improve.why"))}
          {kind ? <Text style={styles.strong}>{t(`improve.kind.${kind}`)}</Text> : null}
          <Text style={styles.text}>{improvement.reason}</Text>
          {numbers.sessions > 0 && !corrected ? <Text style={styles.text}>{t("improve.rate", { uses: numbers.uses, judged: numbers.judged, n: base })}</Text> : null}
          {section(t(corrected ? "improve.correctedTitle" : "improve.usesTitle"))}
          {improvement.uses.length === 0 ? <Text style={styles.muted}>{t("improve.usesGone")}</Text> : improvement.uses.map(session)}
          {!corrected && improvement.good_uses.length > 0 ? (
            <View style={{ gap: 4 }}>
              {section(t("improve.goodTitle"))}
              {improvement.good_uses.map((use, at) => (
                <Text key={at} style={styles.text}>{`${shortDate(use.at_ms)} · ${toolName(use.tool)} · ${use.task}`}</Text>
              ))}
            </View>
          ) : null}
          {open && !canDecide ? <Text style={styles.muted}>{t("improve.readOnly", { name: owner })}</Text> : null}
          {open && canDecide ? (
            <View style={{ gap: 8 }}>
              <Text style={styles.warnNote}>{t("improve.untested")}</Text>
              <Text style={styles.muted}>{t("improve.kit")}</Text>
              {tools.length > 0 ? <Text style={styles.muted}>{t("improve.plan", { tools: toolList })}</Text> : null}
              {failure ? <Text style={styles.error}>{failureText(failure)}</Text> : null}
              {tools.length === 0 ? (
                <View style={styles.warning}>
                  <Text style={styles.warnNote}>{offText}</Text>
                </View>
              ) : null}
              {rejecting ? (
                <View style={{ gap: 8 }}>
                  <Text style={styles.label}>{t("improve.rejectWhy")}</Text>
                  <TextInput
                    testID="improvement-reason"
                    value={reason}
                    onChangeText={(value) => setReason(value.slice(0, IMPROVEMENT_REASON_MAX))}
                    placeholder={t("improve.rejectExample")}
                    style={styles.input}
                  />
                  <View style={styles.row}>
                    {button("improvement-reject-send", t("improve.rejectSend"), () => void turnDown(), true, reason.trim() === "")}
                    {button("improvement-reject-cancel", t("improve.cancel"), () => { setRejecting(false); setReason(""); setFailure(null); })}
                    <Text style={styles.muted}>{t("improve.reasonNeeded")}</Text>
                  </View>
                </View>
              ) : (
                <View style={styles.row}>
                  {button("improvement-approve", t("improve.approve"), () => void approve(), true, tools.length === 0 || !changes)}
                  {button("improvement-reject", t("improve.reject"), () => setRejecting(true))}
                </View>
              )}
            </View>
          ) : null}
        </View>
      </Modal.Content>
    </Modal>
  );
}
