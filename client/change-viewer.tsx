import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { buildViewerModel } from "./change-viewer-model";
import { messages } from "./messages";
import type { useStyles } from "./skill-hub-screen";
import { teamChangesRpc } from "../shared/rpc";
import type { ChangeHunk, ChangeLine, ChangeSet, TeamChangeErrorCode, TeamChangesInput } from "../shared/team-changes";

const ADD_BACKGROUND = "rgba(46, 160, 67, 0.18)";
const DEL_BACKGROUND = "rgba(248, 81, 73, 0.18)";
const HUNK_BACKGROUND = "rgba(110, 118, 129, 0.18)";
const MONO = { fontFamily: "Menlo", fontSize: 12.5 } as const;

export type LoadedChanges = { state: "loading" } | { state: "ok"; changes: ChangeSet; treeHash?: string } | { state: "error"; code: TeamChangeErrorCode };

/** Reads the change set of `input` again whenever it changes; null reads nothing. A late answer for an earlier input is dropped. */
export function useLoadedChanges(input: TeamChangesInput | null): LoadedChanges {
  const readChanges = useRpc(teamChangesRpc);
  const [loaded, setLoaded] = useState<LoadedChanges>({ state: "loading" });
  const round = useRef(0);
  const key = input === null ? "" : JSON.stringify(input);
  useEffect(() => {
    const mine = ++round.current;
    setLoaded({ state: "loading" });
    if (input === null) return;
    void readChanges(input)
      .then((result) => {
        if (round.current === mine) setLoaded(result.state === "ok" ? { state: "ok", changes: result.changes, ...(result.treeHash ? { treeHash: result.treeHash } : {}) } : { state: "error", code: result.code });
      })
      .catch(() => {
        if (round.current === mine) setLoaded({ state: "error", code: "bad_response" });
      });
    // The key names the input; the input object itself changes on every render of the caller.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return loaded;
}

/** The line that opens a hunk: where it is in the old and the new file. */
export function HunkHead({ hunk, styles }: { hunk: ChangeHunk; styles: ReturnType<typeof useStyles> }) {
  return <Text style={[styles.muted, MONO, { backgroundColor: HUNK_BACKGROUND }]}>{`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`}</Text>;
}

/** One line of a diff with its old and new line numbers. */
export function DiffLine({ line, styles }: { line: ChangeLine; styles: ReturnType<typeof useStyles> }) {
  return (
    <View
      style={{
        flexDirection: "row",
        gap: 8,
        backgroundColor: line.kind === "add" ? ADD_BACKGROUND : line.kind === "del" ? DEL_BACKGROUND : undefined,
      }}
    >
      <Text style={[styles.muted, MONO, { width: 36, textAlign: "right" }]}>{line.oldNo ?? ""}</Text>
      <Text style={[styles.muted, MONO, { width: 36, textAlign: "right" }]}>{line.newNo ?? ""}</Text>
      <Text style={[styles.text, MONO, { flexShrink: 1 }]}>{`${line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}${line.text}`}</Text>
    </View>
  );
}

export interface ChangeViewerProps {
  changes: ChangeSet;
  /** Shows the files of one skill only. */
  filterSkill?: string | null;
  /** The files are those of one skill folder, so there is no summary line and no group heading. */
  flat?: boolean;
  /** The text of the label each file carries when it has a `side`: who changed it. */
  sideLabels?: Readonly<Record<"mine" | "server" | "both", string>>;
  styles: ReturnType<typeof useStyles>;
}

/** The change viewer: the files grouped by skill folder on the left, the lines of the selected file on the right. */
export function ChangeViewer({ changes, filterSkill, flat, sideLabels, styles }: ChangeViewerProps) {
  const { t } = useTranslation(messages);
  const [selected, setSelected] = useState(0);
  const model = buildViewerModel(changes, filterSkill);
  const current = model.ordered[Math.min(selected, model.ordered.length - 1)];
  const { header } = model;
  let index = 0;

  return (
    <View testID="change-viewer" style={{ gap: 8 }}>
      {flat ? null : (
        <Text style={styles.muted}>
          {t("changes.summary", { files: header.files, skills: header.skills, added: header.added, removed: header.removed })}
          {header.baseVersion !== null ? ` · ${t("changes.comparedWith", { version: header.baseVersion })}` : ""}
        </Text>
      )}
      {model.ordered.length === 0 ? (
        <Text style={styles.muted}>{t("changes.empty")}</Text>
      ) : (
        <View style={{ flexDirection: "row", gap: 12, flexWrap: "wrap" }}>
          <ScrollView style={{ width: 260, maxHeight: 330 }}>
            {model.groups.map((group) => (
              <View key={group.skill ?? "plugin"}>
                {flat ? null : <Text style={styles.muted}>{group.skill === null ? t("changes.pluginFiles") : `skills/${group.skill}/`}</Text>}
                {group.files.map((row) => {
                  const rowIndex = index++;
                  const on = current === row;
                  return (
                    <Pressable
                      key={row.file.path}
                      testID={`change-file:${row.file.path}`}
                      accessibilityRole="button"
                      accessibilityLabel={row.file.path}
                      onPress={() => setSelected(rowIndex)}
                      style={{ flexDirection: "row", gap: 8, paddingVertical: 4, paddingHorizontal: 8, opacity: on ? 1 : 0.8 }}
                    >
                      <Text style={on ? styles.text : styles.muted}>{row.file.status}</Text>
                      <Text style={[on ? styles.text : styles.muted, MONO, { flexGrow: 1, flexShrink: 1 }]}>{row.name}</Text>
                      {row.file.side && sideLabels ? <Text style={styles.muted}>{sideLabels[row.file.side]}</Text> : null}
                      <Text style={styles.muted}>
                        {row.stat.kind === "binary" ? t("changes.binary") : `+${row.stat.added} −${row.stat.removed}`}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            ))}
          </ScrollView>
          {current ? (
            <ScrollView style={{ flexGrow: 1, flexBasis: 320, maxHeight: 330 }}>
              <Text style={[styles.text, MONO]}>{`${current.file.status} ${current.file.path}`}</Text>
              {current.file.hunks.length === 0 ? (
                <Text style={styles.muted}>{current.file.binary ? t("changes.binaryFile") : t("changes.noLines")}</Text>
              ) : (
                current.file.hunks.map((hunk) => (
                  <View key={`${hunk.oldStart}:${hunk.newStart}`}>
                    <HunkHead hunk={hunk} styles={styles} />
                    {hunk.lines.map((line, at) => (
                      <DiffLine key={at} line={line} styles={styles} />
                    ))}
                  </View>
                ))
              )}
            </ScrollView>
          ) : null}
        </View>
      )}
    </View>
  );
}
