import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { buildAcceptInput, canAccept, firstOpenPath, initialResults, isWhole, mergeCounts, mergeGroups, resultKey, takeBoth } from "./merge-model";
import { messages } from "./messages";
import { changeErrorKey } from "./send-change-dialog";
import type { useStyles } from "./skill-hub-screen";
import { teamMergeAcceptRpc, teamMergePrepareRpc } from "../shared/rpc";
import type { MergeSide, TeamChangeErrorCode, TeamMergePrepareResult } from "../shared/team-changes";

const MONO = { fontFamily: "Menlo", fontSize: 12.5 } as const;

type Prepared = Extract<TeamMergePrepareResult, { state: "ok" }>;
type Loaded = { state: "loading" } | { state: "ok"; prepared: Prepared } | { state: "error"; code: TeamChangeErrorCode; paths?: string[] };

export interface MergeDialogProps {
  target: { teamId: string; name: string } | null;
  styles: ReturnType<typeof useStyles>;
  onClose: () => void;
  /** The merge was written, so the hub reads the plugin again. */
  onAccepted: () => void;
}

/** Git-like merge of my copy into the server version: what merges on its own, and the conflicts the member settles. */
export function MergeDialog({ target, styles, onClose, onAccepted }: MergeDialogProps) {
  const { t } = useTranslation(messages);
  const prepare = useRpc(teamMergePrepareRpc);
  const accept = useRpc(teamMergeAcceptRpc);
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [takes, setTakes] = useState<Record<string, MergeSide>>({});
  const [selected, setSelected] = useState<string | null>(null);
  const [accepting, setAccepting] = useState(false);
  const [failure, setFailure] = useState<{ code: TeamChangeErrorCode; paths?: string[] } | null>(null);
  // A late answer for an earlier target must not replace the one on screen.
  const round = useRef(0);
  const key = target === null ? "" : `${target.teamId}:${target.name}`;

  useEffect(() => {
    const mine = ++round.current;
    setLoaded({ state: "loading" });
    setTexts({});
    setTakes({});
    setSelected(null);
    setAccepting(false);
    setFailure(null);
    if (target === null) return;
    void prepare({ teamId: target.teamId, name: target.name })
      .then((result) => {
        if (round.current !== mine) return;
        if (result.state === "ok") {
          setTexts(initialResults(result.files));
          setSelected(firstOpenPath(result.files));
          setLoaded({ state: "ok", prepared: result });
        } else setLoaded({ state: "error", code: result.code, ...(result.paths ? { paths: result.paths } : {}) });
      })
      .catch(() => {
        if (round.current === mine) setLoaded({ state: "error", code: "bad_response" });
      });
    // The key names the target; the target object itself changes on every render of the screen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const prepared = loaded.state === "ok" ? loaded.prepared : null;
  const send = useCallback(async () => {
    if (!target || !prepared) return;
    const mine = round.current;
    setAccepting(true);
    setFailure(null);
    try {
      const result = await accept(buildAcceptInput(prepared, target, texts, takes));
      if (round.current !== mine) return;
      if (result.state === "ok") {
        onAccepted();
        onClose();
      } else setFailure({ code: result.code, ...(result.paths ? { paths: result.paths } : {}) });
    } catch {
      if (round.current === mine) setFailure({ code: "bad_response" });
    } finally {
      if (round.current === mine) setAccepting(false);
    }
  }, [accept, onAccepted, onClose, prepared, takes, target, texts]);

  const version = prepared?.serverVersion ?? 0;
  const counts = prepared ? mergeCounts(prepared.files) : null;
  const current = prepared?.files.find((file) => file.path === selected) ?? null;
  const take = (testID: string, label: string, onPress: () => void, on = false) => (
    <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={label} disabled={accepting} onPress={onPress} style={on ? styles.primary : styles.ghost}>
      <Text style={on ? styles.primaryText : styles.text}>{label}</Text>
    </Pressable>
  );
  const shown = (text: string) => text.replace(/\n$/, "");

  return (
    <Modal open={target !== null} title={target ? t("merge.title", { plugin: target.name, version }) : ""} onOpenChange={(next) => { if (!next && !accepting) onClose(); }}>
      <Modal.Content>
        <View style={{ gap: 12 }}>
          {loaded.state === "loading" ? <Text style={styles.muted}>{t("merge.loading")}</Text> : null}
          {loaded.state === "error" ? (
            <Text style={styles.error}>
              {t(changeErrorKey(loaded.code))}
              {loaded.paths && loaded.paths.length > 0 ? ` ${loaded.paths.join(", ")}` : ""}
            </Text>
          ) : null}
          {prepared && counts ? (
            <>
              <Text style={styles.muted}>{`${counts.auto === 1 ? t("merge.autoOne") : t("merge.autoMany", { count: counts.auto })} · ${counts.conflict === 1 ? t("merge.needOne") : t("merge.needMany", { count: counts.conflict })}`}</Text>
              <View style={{ flexDirection: "row", gap: 12, flexWrap: "wrap" }}>
                <ScrollView style={{ width: 260, maxHeight: 330 }}>
                  {mergeGroups(prepared.files).map((group) => (
                    <View key={group.skill ?? "plugin"}>
                      <Text style={styles.muted}>{group.skill === null ? t("changes.pluginFiles") : `skills/${group.skill}/`}</Text>
                      {group.files.map(({ file, name }) => {
                        const row = (
                          <>
                            <Text style={file.state === "conflict" ? styles.error : styles.muted}>{file.state === "conflict" ? "!" : "✓"}</Text>
                            <Text style={[file.path === selected ? styles.text : styles.muted, MONO, { flexGrow: 1, flexShrink: 1 }]}>{name}</Text>
                            <Text style={styles.muted}>{t(`compare.${file.side}`)}</Text>
                          </>
                        );
                        const style = { flexDirection: "row", gap: 8, paddingVertical: 4, paddingHorizontal: 8 } as const;
                        return file.state === "conflict" ? (
                          <Pressable key={file.path} testID={`merge-file:${file.path}`} accessibilityRole="button" accessibilityLabel={file.path} onPress={() => setSelected(file.path)} style={style}>
                            {row}
                          </Pressable>
                        ) : (
                          <View key={file.path} testID={`merge-file:${file.path}`} style={style}>
                            {row}
                          </View>
                        );
                      })}
                    </View>
                  ))}
                </ScrollView>
                {current && current.state === "conflict" ? (
                  <ScrollView style={{ flexGrow: 1, flexBasis: 320, maxHeight: 330 }}>
                    {isWhole(current) ? (
                      <View style={{ gap: 8 }}>
                        <Text style={styles.muted}>{t("merge.wholeTitle", { path: current.path })}</Text>
                        <View style={styles.row}>
                          {take(`merge-take-mine:${current.path}`, t("merge.takeMine"), () => setTakes((was) => ({ ...was, [current.path]: "mine" })), takes[current.path] === "mine")}
                          {take(`merge-take-server:${current.path}`, t("merge.takeServer", { version }), () => setTakes((was) => ({ ...was, [current.path]: "server" })), takes[current.path] === "server")}
                        </View>
                      </View>
                    ) : (
                      current.conflicts.map((conflict) => {
                        const at = resultKey(current.path, conflict.index);
                        const set = (value: string) => setTexts((was) => ({ ...was, [at]: value }));
                        return (
                          <View key={at} style={{ gap: 8, marginBottom: 12 }}>
                            <Text style={styles.muted}>{t("merge.conflictTitle", { path: current.path, line: conflict.line, index: conflict.index + 1, count: current.conflicts.length })}</Text>
                            <View style={[styles.row, { justifyContent: "space-between" }]}>
                              <Text style={styles.text}>{t("merge.mine")}</Text>
                              {take(`merge-take-mine:${at}`, t("merge.takeMine"), () => set(conflict.mine))}
                            </View>
                            <Text style={[styles.text, MONO]}>{shown(conflict.mine)}</Text>
                            <View style={[styles.row, { justifyContent: "space-between" }]}>
                              <Text style={styles.text}>{t("merge.server", { version })}</Text>
                              {take(`merge-take-server:${at}`, t("merge.takeServer", { version }), () => set(conflict.server))}
                            </View>
                            <Text style={[styles.text, MONO]}>{shown(conflict.server)}</Text>
                            <View style={[styles.row, { justifyContent: "space-between" }]}>
                              <Text style={styles.text}>{t("merge.result")}</Text>
                              {take(`merge-take-both:${at}`, t("merge.takeBoth"), () => set(takeBoth(conflict.mine, conflict.server)))}
                            </View>
                            <TextInput testID={`merge-result:${at}`} multiline value={texts[at] ?? ""} onChangeText={set} style={[styles.input, MONO]} />
                          </View>
                        );
                      })
                    )}
                  </ScrollView>
                ) : null}
              </View>
            </>
          ) : null}
          {failure ? (
            <Text style={styles.error}>
              {t(changeErrorKey(failure.code))}
              {failure.paths && failure.paths.length > 0 ? ` ${failure.paths.join(", ")}` : ""}
            </Text>
          ) : null}
          <View style={[styles.row, { justifyContent: "flex-end" }]}>
            <Pressable testID="merge-cancel" accessibilityRole="button" accessibilityLabel={t("merge.cancel")} disabled={accepting} onPress={onClose} style={styles.ghost}>
              <Text style={styles.text}>{t("merge.cancel")}</Text>
            </Pressable>
            <Pressable
              testID="merge-accept"
              accessibilityRole="button"
              accessibilityLabel={t("merge.accept")}
              disabled={!prepared || accepting || !canAccept(prepared.files, takes)}
              onPress={() => void send()}
              style={styles.primary}
            >
              <Text style={styles.primaryText}>{accepting ? t("merge.accepting") : t("merge.accept")}</Text>
            </Pressable>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
