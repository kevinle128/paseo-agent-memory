import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Modal } from "@getpaseo/plugin/client/ui";
import { ChangeViewer, useLoadedChanges } from "./change-viewer";
import { messages } from "./messages";
import { changeErrorKey } from "./send-change-dialog";
import type { useStyles } from "./skill-hub-screen";
import { teamDiscardRpc } from "../shared/rpc";
import type { TeamChangeErrorCode } from "../shared/team-changes";

export interface CompareTarget {
  teamId: string;
  name: string;
  /** The version on the server, as the card knows it. */
  version: number;
}

export interface CompareDialogProps {
  target: CompareTarget | null;
  styles: ReturnType<typeof useStyles>;
  onClose: () => void;
  /** Opens the merge of the same plugin. */
  onMerge: (target: CompareTarget) => void;
  /** The copy went back to the server version, so the hub reads the plugin again. */
  onDiscarded: () => void;
}

/** My copy of a plugin against the version on the server, with a label on each file for who changed it. */
export function CompareDialog({ target, styles, onClose, onMerge, onDiscarded }: CompareDialogProps) {
  const { t } = useTranslation(messages);
  const discardChanges = useRpc(teamDiscardRpc);
  const loaded = useLoadedChanges(target ? { source: "compare", teamId: target.teamId, name: target.name } : null);
  const [working, setWorking] = useState(false);
  const [failure, setFailure] = useState<{ code: TeamChangeErrorCode; paths?: string[] } | null>(null);
  const round = useRef(0);
  const key = target === null ? "" : `${target.teamId}:${target.name}`;

  useEffect(() => {
    round.current++;
    setWorking(false);
    setFailure(null);
  }, [key]);

  const useServer = useCallback(async () => {
    if (!target || loaded.state !== "ok" || !loaded.treeHash) return;
    const mine = round.current;
    setWorking(true);
    setFailure(null);
    try {
      const result = await discardChanges({ teamId: target.teamId, name: target.name, treeHash: loaded.treeHash });
      if (round.current !== mine) return;
      if (result.state === "ok") {
        onDiscarded();
        onClose();
      } else setFailure({ code: result.code, ...(result.paths ? { paths: result.paths } : {}) });
    } catch {
      if (round.current === mine) setFailure({ code: "bad_response" });
    } finally {
      if (round.current === mine) setWorking(false);
    }
  }, [discardChanges, loaded, onClose, onDiscarded, target]);

  const version = loaded.state === "ok" ? (loaded.changes.baseVersion ?? target?.version ?? 0) : (target?.version ?? 0);
  const ready = loaded.state === "ok" && !working;
  return (
    <Modal open={target !== null} title={target ? t("compare.title", { plugin: target.name, version }) : ""} onOpenChange={(next) => { if (!next && !working) onClose(); }}>
      <Modal.Content>
        <View style={{ gap: 12 }}>
          {loaded.state === "loading" ? <Text style={styles.muted}>{t("changes.loading")}</Text> : null}
          {loaded.state === "error" ? <Text style={styles.error}>{t(changeErrorKey(loaded.code))}</Text> : null}
          {loaded.state === "ok" ? <ChangeViewer changes={loaded.changes} sideLabels={{ mine: t("compare.mine"), server: t("compare.server"), both: t("compare.both") }} styles={styles} /> : null}
          {failure ? (
            <Text style={styles.error}>
              {t(changeErrorKey(failure.code))}
              {failure.paths && failure.paths.length > 0 ? ` ${failure.paths.join(", ")}` : ""}
            </Text>
          ) : null}
          <View style={[styles.row, { justifyContent: "flex-end" }]}>
            <Pressable
              testID="compare-use-server"
              accessibilityRole="button"
              accessibilityLabel={t("compare.useServer", { version })}
              disabled={!ready || !(loaded.state === "ok" && loaded.treeHash)}
              onPress={() => void useServer()}
              style={styles.ghost}
            >
              <Text style={styles.text}>{working ? t("compare.working") : t("compare.useServer", { version })}</Text>
            </Pressable>
            <Pressable
              testID="compare-merge"
              accessibilityRole="button"
              accessibilityLabel={t("compare.merge")}
              disabled={!ready}
              onPress={() => target && onMerge(target)}
              style={styles.primary}
            >
              <Text style={styles.primaryText}>{t("compare.merge")}</Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
