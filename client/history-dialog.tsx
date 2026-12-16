import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Modal, ScrollView, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { ChangeViewer, useLoadedChanges } from "./change-viewer";
import { messages } from "./messages";
import { changeErrorKey } from "./send-change-dialog";
import type { useStyles } from "./skill-hub-screen";
import { historyKind, historyRows, historySkills } from "./skill-hub-view";
import { teamHistoryRpc } from "../shared/rpc";
import type { TeamChangeErrorCode, TeamHistoryVersion } from "../shared/team-changes";

type Listed = { state: "loading" } | { state: "ok"; versions: TeamHistoryVersion[] } | { state: "error"; code: TeamChangeErrorCode };

export interface HistoryDialogProps {
  target: { teamId: string; name: string } | null;
  styles: ReturnType<typeof useStyles>;
  onClose: () => void;
}

/** The kept versions of a team plugin, newest first, like `git log`; a selected version shows what it changed. */
export function HistoryDialog({ target, styles, onClose }: HistoryDialogProps) {
  const { t, locale } = useTranslation(messages);
  const readHistory = useRpc(teamHistoryRpc);
  const [listed, setListed] = useState<Listed>({ state: "loading" });
  const [skill, setSkill] = useState<string | null>(null);
  const [picked, setPicked] = useState<number | null>(null);
  const round = useRef(0);
  const key = target === null ? "" : `${target.teamId}:${target.name}`;

  useEffect(() => {
    const mine = ++round.current;
    setListed({ state: "loading" });
    setSkill(null);
    setPicked(null);
    if (target === null) return;
    void readHistory({ teamId: target.teamId, name: target.name })
      .then((result) => {
        if (round.current === mine) setListed(result.state === "ok" ? { state: "ok", versions: result.versions } : { state: "error", code: result.code });
      })
      .catch(() => {
        if (round.current === mine) setListed({ state: "error", code: "bad_response" });
      });
    // The key names the target; the target object itself changes on every render of the screen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const versions = listed.state === "ok" ? listed.versions : [];
  const rows = historyRows(versions, skill);
  // The newest listed version is open until the member picks another; a pick the filter hides gives way to the newest.
  const current = rows.find((row) => row.version === picked) ?? rows[0] ?? null;
  const skills = historySkills(versions);
  const loaded = useLoadedChanges(target && current && !current.baseline ? { source: "version", teamId: target.teamId, name: target.name, version: current.version } : null);
  const when = (atMs: number) => new Date(atMs).toLocaleString(locale);

  return (
    <Modal
      open={target !== null}
      title={target ? t("history.title", { plugin: target.name }) : ""}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Modal.Content>
        <View testID="history-dialog" style={{ gap: 12 }}>
          {listed.state === "loading" ? <Text style={styles.muted}>{t("history.loading")}</Text> : null}
          {listed.state === "error" ? <Text style={styles.error}>{t(changeErrorKey(listed.code))}</Text> : null}
          {listed.state === "ok" && versions.length === 0 ? <Text style={styles.muted}>{t("history.empty")}</Text> : null}
          {listed.state === "ok" && versions.length > 0 ? (
            <>
              <SettingsSelect
                label={t("history.skillLabel")}
                value={skill ?? ""}
                options={[{ label: t("history.allSkills"), value: "" }, ...skills.map((name) => ({ label: name, value: name }))]}
                onValueChange={(value) => setSkill(value || null)}
              />
              <ScrollView style={{ maxHeight: 200 }}>
                {rows.map((row) => {
                  const kind = historyKind(row);
                  return (
                    <Pressable
                      key={row.version}
                      testID={`history-version:${row.version}`}
                      accessibilityRole="button"
                      accessibilityLabel={t("history.version", { version: row.version })}
                      onPress={() => setPicked(row.version)}
                      style={{ paddingVertical: 4, paddingHorizontal: 8, opacity: current?.version === row.version ? 1 : 0.8 }}
                    >
                      <Text style={styles.text}>{t("history.rowHead", { version: row.version, time: when(row.atMs) })}</Text>
                      <Text style={styles.muted}>
                        {kind === "first"
                          ? t("history.rowFirst", { by: row.updatedBy || t("hub.dash") })
                          : kind === "baseline"
                            ? row.updatedBy || t("hub.dash")
                            : t("history.rowFiles", { by: row.updatedBy || t("hub.dash"), count: row.fileCount })}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
              {rows.length === 0 ? <Text style={styles.muted}>{t("history.noneForSkill")}</Text> : null}
            </>
          ) : null}
          {current ? (
            <View testID="history-selected" style={{ gap: 8 }}>
              <Text style={styles.text}>
                {current.approvedBy
                  ? t("history.selected", { version: current.version, by: current.updatedBy || t("hub.dash"), approver: current.approvedBy })
                  : t("history.selectedNoApprover", { version: current.version, by: current.updatedBy || t("hub.dash") })}
              </Text>
              {current.note ? <Text style={styles.text}>{t("review.note", { note: current.note })}</Text> : null}
              {current.baseline ? <Text style={styles.muted}>{t("history.baseline")}</Text> : null}
              {!current.baseline && loaded.state === "loading" ? <Text style={styles.muted}>{t("changes.loading")}</Text> : null}
              {loaded.state === "error" ? <Text style={styles.error}>{t(changeErrorKey(loaded.code))}</Text> : null}
              {!current.baseline && loaded.state === "ok" ? (
                <ChangeViewer key={`${current.version}:${skill ?? ""}`} changes={loaded.changes} filterSkill={skill} styles={styles} />
              ) : null}
            </View>
          ) : null}
          <View style={[styles.row, { justifyContent: "flex-end" }]}>
            <Pressable testID="history-close" accessibilityRole="button" accessibilityLabel={t("changes.close")} onPress={onClose} style={styles.ghost}>
              <Text style={styles.text}>{t("changes.close")}</Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
