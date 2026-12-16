import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { ChangeViewer } from "./change-viewer";
import { messages } from "./messages";
import type { useStyles } from "./skill-hub-screen";
import { teamChangesRpc, teamSendRpc } from "../shared/rpc";
import { TeamRequestErrorCode } from "../shared/skill-hub";
import { TEAM_CHANGE_NOTE_MAX, type ChangeSet, type TeamChangeErrorCode } from "../shared/team-changes";

/** `send` and `update` read the copy on this machine; `view` reads the files of a pending request. */
export type ChangeTarget =
  | { mode: "send" | "update"; teamId: string; name: string; version: number; note?: string }
  | { mode: "view"; requestId: string; name: string };

/** The text for any code the change calls report: a request code has its own text, the rest are listed apart. */
export function changeErrorKey(code: TeamChangeErrorCode): `requestErrors.${TeamRequestErrorCode}` | `changeErrors.${Exclude<TeamChangeErrorCode, TeamRequestErrorCode>}` {
  return TeamRequestErrorCode.safeParse(code).success
    ? (`requestErrors.${code}` as `requestErrors.${TeamRequestErrorCode}`)
    : (`changeErrors.${code}` as `changeErrors.${Exclude<TeamChangeErrorCode, TeamRequestErrorCode>}`);
}

type Loaded = { state: "loading" } | { state: "ok"; changes: ChangeSet } | { state: "error"; code: TeamChangeErrorCode };

export interface SendChangeDialogProps {
  target: ChangeTarget | null;
  styles: ReturnType<typeof useStyles>;
  onClose: () => void;
  /** Called after the request was accepted, so the hub reads the new request. */
  onSent: () => void;
}

export function SendChangeDialog({ target, styles, onClose, onSent }: SendChangeDialogProps) {
  const { t } = useTranslation(messages);
  const readChanges = useRpc(teamChangesRpc);
  const sendChange = useRpc(teamSendRpc);
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<{ code: TeamChangeErrorCode; paths?: string[] } | null>(null);
  // A late answer for an earlier target must not replace the one on screen.
  const round = useRef(0);
  const targetKey = target === null ? "" : target.mode === "view" ? `view:${target.requestId}` : `${target.mode}:${target.teamId}:${target.name}`;

  useEffect(() => {
    if (target === null) return;
    const mine = ++round.current;
    setLoaded({ state: "loading" });
    setFailure(null);
    setSending(false);
    setNote(target.mode === "update" ? (target.note ?? "") : "");
    const input = target.mode === "view" ? { source: "request" as const, requestId: target.requestId } : { source: "local" as const, teamId: target.teamId, name: target.name };
    void readChanges(input)
      .then((result) => {
        if (round.current === mine) setLoaded(result.state === "ok" ? { state: "ok", changes: result.changes } : { state: "error", code: result.code });
      })
      .catch(() => {
        if (round.current === mine) setLoaded({ state: "error", code: "bad_response" });
      });
    // The key names the target; the target object itself changes on every render of the screen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetKey]);

  const send = useCallback(async () => {
    if (target === null || target.mode === "view") return;
    const mine = round.current;
    setSending(true);
    setFailure(null);
    try {
      const result = await sendChange({ teamId: target.teamId, name: target.name, note: note.trim().slice(0, TEAM_CHANGE_NOTE_MAX) });
      if (round.current !== mine) return;
      if (result.state === "ok") {
        onSent();
        onClose();
      } else setFailure({ code: result.code, ...(result.paths ? { paths: result.paths } : {}) });
    } catch {
      if (round.current === mine) setFailure({ code: "bad_response" });
    } finally {
      if (round.current === mine) setSending(false);
    }
  }, [note, onClose, onSent, sendChange, target]);

  const viewing = target?.mode === "view";
  // Only the diff view needs git: without it the request can still be sent.
  const sendable = !sending && (loaded.state === "ok" ? loaded.changes.files.length > 0 : loaded.state === "error" && (loaded.code === "git_missing" || loaded.code === "diff_failed"));
  return (
    <Modal open={target !== null} title={target ? (viewing ? t("changes.viewTitle", { plugin: target.name }) : t("changes.sendTitle", { plugin: target.name })) : ""} onOpenChange={(next) => { if (!next) onClose(); }}>
      <Modal.Content>
        <View style={{ gap: 12 }}>
          {target && target.mode !== "view" ? <Text style={styles.lead}>{t("changes.basedOn", { version: target.version })}</Text> : null}
          {target && target.mode !== "view" ? (
            <View style={{ gap: 4 }}>
              <Text style={styles.text}>{t("changes.noteLabel")}</Text>
              <TextInput testID="change-note" value={note} onChangeText={(value) => setNote(value.slice(0, TEAM_CHANGE_NOTE_MAX))} style={styles.input} />
              <Text style={styles.muted}>{t("hub.requests.reasonCount", { count: note.length, max: TEAM_CHANGE_NOTE_MAX })}</Text>
            </View>
          ) : null}
          {loaded.state === "loading" ? <Text style={styles.muted}>{t("changes.loading")}</Text> : null}
          {loaded.state === "error" ? <Text style={styles.error}>{t(changeErrorKey(loaded.code))}</Text> : null}
          {loaded.state === "ok" ? <ChangeViewer changes={loaded.changes} styles={styles} /> : null}
          {failure ? (
            <Text style={styles.error}>
              {t(changeErrorKey(failure.code))}
              {failure.paths && failure.paths.length > 0 ? ` ${failure.paths.join(", ")}` : ""}
            </Text>
          ) : null}
          <View style={[styles.row, { justifyContent: "flex-end" }]}>
            <Pressable testID="change-cancel" accessibilityRole="button" accessibilityLabel={viewing ? t("changes.close") : t("changes.cancel")} onPress={onClose} style={styles.ghost}>
              <Text style={styles.text}>{viewing ? t("changes.close") : t("changes.cancel")}</Text>
            </Pressable>
            {target && target.mode !== "view" ? (
              <Pressable
                testID="change-send"
                accessibilityRole="button"
                accessibilityLabel={target.mode === "update" ? t("changes.updateRequest") : t("changes.sendRequest")}
                disabled={!sendable}
                onPress={() => void send()}
                style={styles.primary}
              >
                <Text style={styles.primaryText}>
                  {sending ? t("changes.sending") : target.mode === "update" ? t("changes.updateRequest") : t("changes.sendRequest")}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
