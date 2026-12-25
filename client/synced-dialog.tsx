/** The two read-only views of the owner's synced skills: what differs between two versions, and how to rename one of two skills of one name. */
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Modal } from "@getpaseo/plugin/client/ui";
import { InventoryHarnessId } from "../shared/inventory";
import { skillsSyncedCompareRpc } from "../shared/rpc";
import type { SyncedCompare, SyncedCompareInput } from "../shared/skill-synced";
import { ChangeViewer } from "./change-viewer";
import { useMachineInSentence } from "./machine-in-sentence";
import { messages } from "./messages";
import type { useStyles } from "./skill-hub-screen";
import { shortDate, type ComparePair, type CompareSide, type RenameSteps } from "./skill-hub-view";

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

function CompareView({ teamId, pair, styles, onRename, onClose }: { teamId: string; pair: ComparePair; styles: Styles; onRename: () => void; onClose: () => void }) {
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
        {pair.kind === "names" ? t("synced.compare.namesIntro", { left: machineLabel(pair.left), right: machineLabel(pair.right) }) : t("synced.compare.intro")}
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
  onClose,
}: {
  target: SyncedDialogTarget | null;
  styles: Styles;
  onView: (view: SyncedDialogTarget["view"]) => void;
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
            onClose={onClose}
          />
        )}
      </Modal.Content>
    </Modal>
  );
}
