/** The merge by hand of two lines of one synced skill, in the dialog of the team merge with its own words and result page. */
import { useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { skillsSyncedMergeAcceptRpc, skillsSyncedMergePrepareRpc, skillsSyncedMergePreviewRpc } from "../shared/rpc";
import type { SyncedMergeInput, SyncedMergePrepare, SyncedMergePreview, SyncedMergeRefusal } from "../shared/skill-synced";
import type { TeamMergeAcceptInput } from "../shared/team-changes";
import { ChangeViewer } from "./change-viewer";
import { useMachineInSentence } from "./machine-in-sentence";
import { ThreeWayMergeDialog, type MergeRefusal } from "./merge-dialog";
import { messages } from "./messages";
import type { useStyles } from "./skill-hub-screen";
import type { SyncedMachine } from "./skill-hub-view";

type Styles = ReturnType<typeof useStyles>;
type Prepared = Extract<SyncedMergePrepare, { state: "ok" }>;
type Previewed = Extract<SyncedMergePreview, { state: "ok" }>;

export interface SyncedMergeTarget extends SyncedMergeInput {
  name: string;
  /** The machine of the other line. */
  otherMachine: SyncedMachine;
}

/** The text of a merge that cannot start, cannot show its result or cannot be pushed. */
export function useMergeRefusalText() {
  const { t } = useTranslation(messages);
  return ({ code, paths }: MergeRefusal, name: string) => {
    const known = code as SyncedMergeRefusal["code"];
    if (known === "unsynced") return t("synced.merge.unsynced", { name });
    if (known === "git_missing") return t("synced.merge.noGit");
    if (known === "secret") return t("synced.merge.secret", { path: (paths ?? []).join(", ") });
    if (known === "head_moved") return t("synced.merge.moved", { name });
    if (known === "unknown") return t("synced.merge.unknown");
    if (known === "unresolved" || known === "merge_failed") return t(`changeErrors.${known}`);
    return t("synced.merge.readFailed");
  };
}

/** The merged tree against one side or the other, and what a push would do. */
function MergeResult({ result, target, styles }: { result: Previewed; target: SyncedMergeTarget; styles: Styles }) {
  const { t } = useTranslation(messages);
  const inSentence = useMachineInSentence();
  const [side, setSide] = useState<"mine" | "other">("mine");
  const { mineVersion, otherVersion } = target;
  const choice = (key: "mine" | "other", label: string) => (
    <Pressable
      testID={`synced-merge-side:${key}`}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: side === key }}
      onPress={() => setSide(key)}
      style={side === key ? styles.primary : styles.ghost}
    >
      <Text style={side === key ? styles.primaryText : styles.text}>{label}</Text>
    </Pressable>
  );
  const size = Math.max(1, Math.round(result.bytes / 1024));
  return (
    <View style={{ gap: 12 }}>
      <View style={styles.row}>
        <Text style={styles.muted}>{t("synced.merge.against")}</Text>
        {choice("mine", t("synced.merge.sideMine", { n: mineVersion }))}
        {choice("other", t("synced.merge.sideOther", { n: otherVersion, machine: inSentence(target.otherMachine) }))}
      </View>
      <ChangeViewer key={side} flat changes={result.changes[side]} styles={styles} />
      <Text style={styles.muted}>{t("synced.compare.legend")}</Text>
      <View style={styles.row}>
        <Text style={styles.tagGood}>{t("synced.merge.noSecret")}</Text>
        <Text style={styles.muted}>{result.files === 1 ? t("synced.merge.sizeOne", { size }) : t("synced.merge.sizeMany", { files: result.files, size })}</Text>
      </View>
      <Text style={styles.text}>
        {t("synced.merge.pushNote", { n: result.resultVersion, a: Math.min(mineVersion, otherVersion), b: Math.max(mineVersion, otherVersion) })}
      </Text>
    </View>
  );
}

type MergeProps = {
  styles: Styles;
  onClose: () => void;
  onPushed: (version: number) => void;
  /** The copy moved, so the person starts over from a new compare. */
  onCompareAgain: () => void;
};

export function SyncedMergeDialog({ target, ...props }: MergeProps & { target: SyncedMergeTarget | null }) {
  // Keyed by the pair, so that nothing of one merge is seen in another.
  return target ? <PairMerge key={`${target.teamId}:${target.skillId}:${target.mineVersion}:${target.otherVersion}`} target={target} {...props} /> : null;
}

function PairMerge({
  target,
  styles,
  onClose,
  onPushed,
  onCompareAgain,
}: MergeProps & { target: SyncedMergeTarget }) {
  const { t } = useTranslation(messages);
  const inSentence = useMachineInSentence();
  const refusalText = useMergeRefusalText();
  const prepare = useRpc(skillsSyncedMergePrepareRpc);
  const preview = useRpc(skillsSyncedMergePreviewRpc);
  const accept = useRpc(skillsSyncedMergeAcceptRpc);
  // What the prepare saw goes with every later call.
  const [seen, setSeen] = useState<Prepared | null>(null);
  const seenRef = useRef<Prepared | null>(null);
  const pushed = useRef<number | null>(null);
  // Set for good by a push with no answer: from then on no screen of this merge says that nothing was sent.
  const [mayBeSent, setMayBeSent] = useState(false);
  const { teamId, skillId, name, mineVersion, otherVersion } = target;
  const identity = { teamId, skillId, mineVersion, otherVersion };
  const machine = inSentence(target.otherMachine);
  const answers = ({ results, takes }: TeamMergeAcceptInput) => {
    const { baseVersion, expectedHeadVersion, treeHashes } = seenRef.current!;
    return { ...identity, baseVersion, expectedHeadVersion, treeHashes, results, takes };
  };

  return (
    <ThreeWayMergeDialog<Previewed>
      target={{ teamId, name }}
      styles={styles}
      onClose={onClose}
      onAccepted={() => onPushed(pushed.current!)}
      prepare={async () => {
        const result = await prepare(identity);
        if (result.state !== "ok") return result;
        seenRef.current = result;
        setSeen(result);
        return { state: "ok", treeHash: result.treeHashes.mine, serverVersion: otherVersion, files: result.files, changes: result.changes };
      }}
      preview={(input) => preview(answers(input))}
      accept={async (input) => {
        // A call of the screen with no answer says no more than a push with none.
        const result = await accept(answers(input)).catch(() => ({ state: "error" as const, code: "unknown" as const }));
        if (result.state === "ok") pushed.current = result.version;
        else if (result.code === "unknown") setMayBeSent(true);
        return result;
      }}
      title={() => t("synced.merge.dialogTitle", { name, mine: mineVersion, other: otherVersion, machine })}
      sideNames={() => ({ mine: t("synced.merge.mine", { n: mineVersion }), server: t("synced.merge.other", { n: otherVersion, machine }) })}
      view={{
        takeOther: t("synced.merge.takeOther"),
        base: t("synced.merge.base", { n: seen?.baseVersion ?? 0 }),
        cancel: t("synced.cancel"),
        status: (open) => {
          const left = open === 0 ? t("synced.merge.allChosen") : open === 1 ? t("synced.merge.leftOne") : t("synced.merge.leftMany", { n: open });
          return mayBeSent ? left : `${left} ${t("synced.merge.nothingSent")}`;
        },
        pickFirst: t("synced.merge.pickFirst"),
        help: t("synced.merge.help"),
        conflictTitle: (path, line) => t("synced.merge.conflict", { path, line }),
        wholeTitle: (file) => (file.binary ? t("synced.merge.wholeBinary", { path: file.path }) : t("merge.wholeTitle", { path: file.path })),
        wholeHelp: t("synced.merge.wholeHelp"),
        fileNote: (file, open) => (open > 0 ? `⚠ ${open}` : file.state === "conflict" ? t("synced.merge.chosen") : t("synced.merge.auto")),
        autoLine: (path) => t("synced.merge.autoFile", { path }),
        error: (refusal) => (
          <View style={{ gap: 8 }}>
            <Text style={styles.error}>{refusalText(refusal, name)}</Text>
            {refusal.code === "head_moved" || refusal.code === "unknown" ? (
              <View style={styles.row}>
                <Pressable testID="synced-compare-again" accessibilityRole="button" accessibilityLabel={t("synced.merge.compareAgain")} onPress={onCompareAgain} style={styles.ghost}>
                  <Text style={styles.text}>{t("synced.merge.compareAgain")}</Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        ),
        resultTitle: (result) => t("synced.merge.resultTitle", { name, mine: mineVersion, other: otherVersion, result: result.resultVersion }),
        result: (result) => <MergeResult result={result} target={target} styles={styles} />,
        accept: t("synced.merge.push"),
        resultNote: mayBeSent ? null : t("synced.merge.notSent"),
      }}
    />
  );
}
