/** The question before a folder of this machine takes the newest version, and the way back from it. */
import { useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Modal } from "@getpaseo/plugin/client/ui";
import { skillsSyncedPullRpc, skillsSyncedRestoreRpc } from "../shared/rpc";
import type { SyncedPull } from "../shared/skill-synced";
import { messages } from "./messages";
import type { useStyles } from "./skill-hub-screen";
import type { PullTarget } from "./skill-hub-view";

type Pulled = Extract<SyncedPull, { state: "ok" }>;
type Refusal = Extract<SyncedPull, { state: "error" }>["code"];

type PullProps = {
  styles: ReturnType<typeof useStyles>;
  onClose: () => void;
  /** A folder of this machine was replaced, so the list is read again. */
  onChanged: () => Promise<unknown>;
};

export function SyncedPullDialog({ target, ...props }: PullProps & { target: (PullTarget & { teamId: string }) | null }) {
  // Keyed by the folder, so that nothing of one pull is seen in another.
  return target ? <FolderPull key={`${target.teamId}:${target.skillId}:${target.folder.harness}:${target.folder.rootKind}:${target.folder.relativePath}`} target={target} {...props} /> : null;
}

function FolderPull({ target, styles, onClose, onChanged }: PullProps & { target: PullTarget & { teamId: string } }) {
  const { t } = useTranslation(messages);
  const pull = useRpc(skillsSyncedPullRpc);
  const restore = useRpc(skillsSyncedRestoreRpc);
  const [pulled, setPulled] = useState<Pulled | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Holds a second press that comes before the next draw.
  const running = useRef(false);
  const { teamId, skillId, name, version, current, folder, path } = target;

  /** `n`: the version that the folder had when it was last known to be unchanged. */
  const text = (code: Refusal, n: number) => {
    if (code === "changed") return t("synced.pull.changed", { n });
    if (code === "unknown") return t("synced.pull.unknown");
    return code === "write_failed" ? t("changeErrors.write_failed") : t("synced.merge.readFailed");
  };
  const run = async (job: () => Promise<void>) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setFailure(null);
    try {
      await job();
    } catch {
      // A call with no answer does not say whether the folder was replaced.
      setFailure(t("synced.pull.unknown"));
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  const take = () =>
    run(async () => {
      const result = await pull({ teamId, skillId, folder });
      if (result.state !== "ok") return setFailure(text(result.code, result.n ?? current));
      setPulled(result);
      await onChanged();
    });
  const goBack = ({ pulledHash }: Pulled) =>
    run(async () => {
      const result = await restore({ teamId, skillId, folder, pulledHash });
      if (result.state !== "ok") return setFailure(text(result.code, pulled!.version));
      setPulled(null);
      await onChanged();
    });

  const button = (testID: string, label: string, onPress: () => void, primary = false) => (
    <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={label} disabled={busy} onPress={onPress} style={primary ? styles.primary : styles.ghost}>
      <Text style={primary ? styles.primaryText : styles.text}>{label}</Text>
    </Pressable>
  );
  const title = pulled ? t("synced.pull.done", { name, n: pulled.version }) : t("synced.pull.title", { name, n: version });

  return (
    <Modal open title={title} onOpenChange={(open) => { if (!open && !running.current) onClose(); }}>
      <Modal.Content>
        <View style={{ gap: 12 }}>
          {pulled ? (
            pulled.backup ? <Text style={styles.text}>{t("synced.pull.kept", { n: current, path: pulled.backup })}</Text> : null
          ) : (
            <View style={{ gap: 4 }}>
              <Text style={styles.text}>{`• ${t("synced.pull.replaces", { path, n: version })}`}</Text>
              <Text style={styles.text}>{`• ${t("synced.pull.keeps", { n: current })}`}</Text>
              <Text style={styles.text}>{`• ${t("synced.pull.guard", { n: current })}`}</Text>
            </View>
          )}
          {failure ? <Text style={styles.error}>{failure}</Text> : null}
          <View style={styles.row}>
            {pulled ? (
              // Nothing was written when there is no backup, so there is nothing to go back to.
              pulled.backup ? button("synced-pull-undo", t("synced.pull.back"), () => void goBack(pulled)) : null
            ) : (
              <>
                {button("synced-pull-do", t("synced.pull.button"), () => void take(), true)}
                {button("synced-pull-cancel", t("synced.cancel"), onClose)}
              </>
            )}
          </View>
          {pulled?.backup ? <Text style={styles.muted}>{t("synced.pull.backNote", { n: pulled.version })}</Text> : null}
        </View>
      </Modal.Content>
    </Modal>
  );
}
