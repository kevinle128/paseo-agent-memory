/** The views of the owner's synced skills: what differs between two versions, with the way to a merge, and how to rename one of two skills of one name. */
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Modal } from "@getpaseo/plugin/client/ui";
import { InventoryHarnessId } from "../shared/inventory";
import { skillsSyncedCompareRpc, skillsSyncedMergePrepareRpc } from "../shared/rpc";
import type { SyncedCompare, SyncedCompareInput, SyncedMergeInput, SyncedMergePrepare } from "../shared/skill-synced";
import { ChangeViewer } from "./change-viewer";
import { useMachineInSentence } from "./machine-in-sentence";
import { messages } from "./messages";
import type { useStyles } from "./skill-hub-screen";
import { shortDate, shortMachineName, type ComparePair, type CompareSide, type RenameSteps } from "./skill-hub-view";
import { useMergeRefusalText, type SyncedMergeTarget } from "./synced-merge-dialog";

type Styles = ReturnType<typeof useStyles>;

export interface SyncedDialogTarget {
  view: "compare" | "rename";
  teamId: string;
  pair: ComparePair;
}

function useHarnessLabel() {
  const { t } = useTranslation(messages);
  return (harness: string) => {
    const known = InventoryHarnessId.safeParse(harness);
    return known.success ? t(`hub.harness.${known.data}`) : harness;
  };
}

/** The compare of one input, read once: the caller keys the view by its pair. */
function useCompare(input: SyncedCompareInput): { state: "loading" } | SyncedCompare {
  const compare = useRpc(skillsSyncedCompareRpc);
  const [loaded, setLoaded] = useState<{ state: "loading" } | SyncedCompare>({ state: "loading" });
  useEffect(() => {
    void compare(input).then(setLoaded, () => setLoaded({ state: "error", code: "read_failed" }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return loaded;
}

function DialogButton({ label, onPress, styles, primary = false }: { label: string; onPress: () => void; styles: Styles; primary?: boolean }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} style={primary ? styles.primary : styles.ghost}>
      <Text style={primary ? styles.primaryText : styles.text}>{label}</Text>
    </Pressable>
  );
}

/** The line of this machine and the other one, of a skill changed on two machines; null when this machine has none. */
function mergeSides(teamId: string, pair: ComparePair): { input: SyncedMergeInput; other: CompareSide } | null {
  if (pair.kind !== "diverged") return null;
  // The newer line first, for the case that both are on this machine.
  const mine = [pair.right, pair.left].find((side) => side.machine.own);
  if (!mine) return null;
  const other = mine === pair.left ? pair.right : pair.left;
  return { input: { teamId, skillId: mine.skillId, mineVersion: mine.version, otherVersion: other.version }, other };
}

/** What the merge would take and ask, read once: the caller keys the view by its pair. Null reads nothing. */
function useMergePlan(input: SyncedMergeInput | null): { state: "loading" } | SyncedMergePrepare {
  const prepare = useRpc(skillsSyncedMergePrepareRpc);
  const [loaded, setLoaded] = useState<{ state: "loading" } | SyncedMergePrepare>({ state: "loading" });
  useEffect(() => {
    if (input) void prepare(input).then(setLoaded, () => setLoaded({ state: "error", code: "read_failed" }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return loaded;
}

/** The merge of a skill changed on two machines: here when this machine holds one of the lines, else where to open it. */
function MergeEntry({
  pair,
  sides,
  plan,
  styles,
  onMerge,
  onClose,
}: {
  pair: ComparePair;
  sides: ReturnType<typeof mergeSides>;
  plan: ReturnType<typeof useMergePlan>;
  styles: Styles;
  onMerge: (target: SyncedMergeTarget) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation(messages);
  const inSentence = useMachineInSentence();
  const refusalText = useMergeRefusalText();
  const { left, right, name } = pair;
  // The text says "máy" once, so the first name stands alone and the second is named as in any sentence.
  if (!sides) return <Text style={styles.text}>{t("synced.merge.elsewhere", { a: shortMachineName(left.machine), b: inSentence(right.machine) })}</Text>;
  if (plan.state === "loading") return <Text style={styles.muted}>{t("merge.loading")}</Text>;
  if (plan.state !== "ok") return <Text style={styles.error}>{refusalText(plan, name)}</Text>;

  const { input, other } = sides;
  const oneSide = plan.files.filter((file) => file.state === "auto" && file.side !== "both").length;
  const both = plan.files.filter((file) => file.state === "auto" && file.side === "both").length;
  const lines = [
    ...(oneSide === 0 ? [] : [oneSide === 1 ? t("synced.merge.oneSideOne") : t("synced.merge.oneSideMany", { count: oneSide })]),
    // Changed on both machines in different places, so it needs no answer.
    ...(both === 0 ? [] : [both === 1 ? t("merge.autoOne") : t("merge.autoMany", { count: both })]),
    ...plan.files
      .filter((file) => file.state === "conflict")
      .map(({ path, binary, conflicts }) => {
        if (conflicts.length === 0) return binary ? t("synced.merge.binary", { path }) : t("merge.wholeTitle", { path });
        return conflicts.length === 1 ? t("synced.merge.placesOne", { path }) : t("synced.merge.placesMany", { path, count: conflicts.length });
      }),
    t("synced.merge.nothingUntil"),
  ];
  return (
    <View style={{ gap: 8 }}>
      <Text style={styles.strong}>{t("synced.merge.title")}</Text>
      <Text style={styles.text}>{t("synced.merge.intro", { mine: input.mineVersion, other: input.otherVersion, machine: inSentence(other.machine), base: plan.baseVersion })}</Text>
      {lines.map((line, index) => (
        <Text key={index} style={styles.muted}>{`• ${line}`}</Text>
      ))}
      <View style={styles.row}>
        <Pressable
          testID="synced-merge"
          accessibilityRole="button"
          accessibilityLabel={t("synced.merge.button")}
          onPress={() => onMerge({ ...input, name, otherMachine: other.machine })}
          style={styles.primary}
        >
          <Text style={styles.primaryText}>{t("synced.merge.button")}</Text>
        </Pressable>
        <Pressable testID="synced-merge-close" accessibilityRole="button" accessibilityLabel={t("changes.close")} onPress={onClose} style={styles.ghost}>
          <Text style={styles.text}>{t("changes.close")}</Text>
        </Pressable>
      </View>
    </View>
  );
}

function CompareView({
  teamId,
  pair,
  styles,
  onRename,
  onMerge,
  onClose,
}: {
  teamId: string;
  pair: ComparePair;
  styles: Styles;
  onRename: () => void;
  onMerge: (target: SyncedMergeTarget) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation(messages);
  const harnessLabel = useHarnessLabel();
  const inSentence = useMachineInSentence();
  const loaded = useCompare({
    teamId,
    left: { skillId: pair.left.skillId, version: pair.left.version },
    right: { skillId: pair.right.skillId, version: pair.right.version },
  });
  const machineLabel = ({ machine }: CompareSide) => {
    // Two versions of one skill: this machine is also said to be this one. Two skills of one name: each has its name.
    if (pair.kind === "diverged" && machine.own && machine.name !== null) return t("synced.compare.thisNamed", { name: machine.name });
    return inSentence(machine);
  };
  const sides = mergeSides(teamId, pair);
  const plan = useMergePlan(sides?.input ?? null);
  const base = pair.kind === "diverged" && loaded.state === "ok" ? (loaded.base ?? null) : null;
  const box = (side: CompareSide) => {
    const title = { name: pair.name, machine: machineLabel(side) };
    return (
      <View style={[styles.panel, { flexGrow: 1, flexBasis: 220 }]}>
        <View style={styles.row}>
          <Text style={styles.strong}>
            {pair.kind === "names" ? t("synced.compare.boxTool", { ...title, tool: harnessLabel(side.harness) }) : t("synced.compare.box", title)}
          </Text>
          <Text style={styles.muted}>
            {side.at === null ? t("synced.version", { n: side.version }) : t("synced.versionDate", { n: side.version, date: shortDate(side.at) })}
          </Text>
        </View>
        {base === null ? null : (
          <Text style={styles.muted}>{t("synced.compare.after", { machine: side.machine.own ? t("synced.thisMachineInline") : inSentence(side.machine), k: base })}</Text>
        )}
        {side.firstAt === null ? null : (
          <Text style={styles.muted}>
            {t(pair.kind === "names" && pair.laterKnown && side === pair.right ? "synced.compare.firstSentLater" : "synced.compare.firstSent", { date: shortDate(side.firstAt) })}
          </Text>
        )}
      </View>
    );
  };
  const failure = (code: Extract<SyncedCompare, { state: "error" }>["code"]) =>
    code === "git_missing" || code === "diff_failed" ? t(`changeErrors.${code}`) : t("synced.compare.readFailed");

  return (
    <View style={{ gap: 12 }}>
      <Text style={styles.muted}>
        {pair.kind === "names"
          ? t("synced.compare.namesIntro", { left: machineLabel(pair.left), right: machineLabel(pair.right) })
          : base === null
            ? t("synced.compare.intro")
            : `${t("synced.compare.intro")} ${t("synced.compare.shared", { k: base })}`}
      </Text>
      <View style={styles.row}>
        {box(pair.left)}
        {box(pair.right)}
      </View>
      {loaded.state === "loading" ? <Text style={styles.muted}>{t("changes.loading")}</Text> : null}
      {loaded.state === "error" ? <Text style={styles.error}>{failure(loaded.code)}</Text> : null}
      {loaded.state === "ok" ? (
        <>
          <ChangeViewer flat changes={loaded.changes} styles={styles} />
          <Text style={styles.muted}>{t("synced.compare.legend")}</Text>
        </>
      ) : null}
      <Text style={styles.muted}>{t("synced.compare.readOnly")}</Text>
      {pair.kind === "diverged" ? <MergeEntry pair={pair} sides={sides} plan={plan} styles={styles} onMerge={onMerge} onClose={onClose} /> : null}
      {pair.kind === "names" ? (
        <View style={styles.row}>
          {pair.rename ? <DialogButton primary label={t("synced.rename.button")} onPress={onRename} styles={styles} /> : null}
          <DialogButton label={t("synced.compare.back")} onPress={onClose} styles={styles} />
        </View>
      ) : null}
    </View>
  );
}

function RenameView({ steps, styles, onCompare, onClose }: { steps: RenameSteps; styles: Styles; onCompare: () => void; onClose: () => void }) {
  const { t } = useTranslation(messages);
  const harnessLabel = useHarnessLabel();
  const inSentence = useMachineInSentence();
  const tool = harnessLabel(steps.harness);
  const lines = [
    t("synced.rename.stop", { machine: inSentence(steps.machine, { word: true }), tool }),
    t("synced.rename.folder", { from: steps.from, to: steps.to }),
    t("synced.rename.nameLine", { name: steps.name, newName: steps.newName }),
    t("synced.rename.use"),
  ];
  return (
    <View style={{ gap: 12 }}>
      <Text style={styles.muted}>{t("synced.rename.intro")}</Text>
      <View style={{ gap: 6 }}>
        {lines.map((line, index) => (
          <View key={index}>
            <Text style={styles.text}>{`${index + 1}. ${line}`}</Text>
            {/* Under the folder step: a folder that the plugin did not read on this machine is said to be so. */}
            {index !== 1 || steps.place === "this" ? null : (
              <Text style={styles.muted}>
                {steps.place === "default" ? t("synced.rename.defaultPath", { tool }) : t("synced.rename.projectPath", { path: steps.from })}
              </Text>
            )}
          </View>
        ))}
      </View>
      <View style={styles.panel}>
        <Text style={styles.strong}>{t("synced.rename.afterTitle")}</Text>
        <Text style={styles.muted}>{t("synced.rename.afterBody", { name: steps.name, machine: inSentence(steps.machine), newName: steps.newName })}</Text>
      </View>
      <View style={styles.row}>
        <DialogButton label={t("synced.compare.button")} onPress={onCompare} styles={styles} />
        <DialogButton label={t("synced.compare.back")} onPress={onClose} styles={styles} />
      </View>
    </View>
  );
}

/** One dialog for both views, so that the user goes from one to the other and back. */
export function SyncedDialog({
  target,
  styles,
  onView,
  onMerge,
  onClose,
}: {
  target: SyncedDialogTarget | null;
  styles: Styles;
  onView: (view: SyncedDialogTarget["view"]) => void;
  onMerge: (target: SyncedMergeTarget) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation(messages);
  const inSentence = useMachineInSentence();
  const steps = target?.view === "rename" && target.pair.kind === "names" ? target.pair.rename : null;
  const title = !target
    ? ""
    : steps
      ? t("synced.rename.title", { name: steps.name, machine: inSentence(steps.machine, { word: true }) })
      : t(target.pair.kind === "names" ? "synced.compare.namesTitle" : "synced.compare.title", { name: target.pair.name });
  return (
    <Modal open={target !== null} title={title} onOpenChange={(open) => { if (!open) onClose(); }}>
      <Modal.Content>
        {!target ? null : steps ? (
          <RenameView steps={steps} styles={styles} onCompare={() => onView("compare")} onClose={onClose} />
        ) : (
          <CompareView
            key={`${target.teamId}:${target.pair.left.skillId}:${target.pair.left.version}:${target.pair.right.skillId}:${target.pair.right.version}`}
            teamId={target.teamId}
            pair={target.pair}
            styles={styles}
            onRename={() => onView("rename")}
            onMerge={onMerge}
            onClose={onClose}
          />
        )}
      </Modal.Content>
    </Modal>
  );
}
