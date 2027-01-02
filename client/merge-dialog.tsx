import { useEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { ChangeViewer, DiffLine, HunkHead } from "./change-viewer";
import {
  allDecided,
  buildAcceptInput,
  firstOpenPath,
  isWhole,
  mergeCounts,
  mergeGroups,
  openParts,
  paneItems,
  resultKey,
  startChoices,
  takeBoth,
  takeFile,
  writeResult,
  type Choices,
  type ResultPick,
} from "./merge-model";
import { messages } from "./messages";
import { changeErrorKey } from "./send-change-dialog";
import type { useStyles } from "./skill-hub-screen";
import { teamMergeAcceptRpc, teamMergePrepareRpc, teamMergePreviewRpc } from "../shared/rpc";
import type {
  ChangeFile,
  ChangeSet,
  MergeFile,
  MergeSide,
  TeamChangeErrorCode,
  TeamMergeAcceptInput,
  TeamMergePrepareInput,
  TeamMergePrepareResult,
  TeamMergePreviewResult,
} from "../shared/team-changes";

const MONO = { fontFamily: "Menlo", fontSize: 12.5 } as const;
/** A button that cannot be pressed yet must look so. */
export const DISABLED = { opacity: 0.5 } as const;

type Prepared = Pick<Extract<TeamMergePrepareResult, { state: "ok" }>, "state" | "treeHash" | "serverVersion" | "files" | "changes">;
export type MergeRefusal = { code: string; paths?: string[] };
type Loaded = { state: "loading" } | { state: "ok"; prepared: Prepared } | ({ state: "error" } & MergeRefusal);
/** The result page: the answers it was asked for, and what accepting exactly those would change. */
type Page<R> = { input: TeamMergeAcceptInput } & ({ state: "loading" } | { state: "ok"; result: R } | ({ state: "error" } & MergeRefusal));

const refusalOf = (result: MergeRefusal): MergeRefusal => ({ code: result.code, ...(result.paths ? { paths: result.paths } : {}) });

export interface MergeDialogProps {
  target: { teamId: string; name: string } | null;
  styles: ReturnType<typeof useStyles>;
  onClose: () => void;
  /** The merge was written, so the hub reads the plugin again. */
  onAccepted: () => void;
}

/** The words and the result page of a merge whose screens differ from the merge of a team plugin. */
export interface MergeView<R> {
  /** The button that takes the other side. */
  takeOther: string;
  base: string;
  cancel: string;
  /** Replaces the two lines of totals above the files. */
  status: (open: number) => string;
  pickFirst: string;
  /** Said once under the buttons, in place of the help under each result. */
  help: string;
  conflictTitle: (path: string, line: number) => string;
  wholeTitle: (file: MergeFile) => string;
  wholeHelp: string;
  /** What the file list says of a file. */
  fileNote: (file: MergeFile, open: number) => string;
  /** The pane of a file that only one side changed. */
  autoLine: (path: string) => string;
  error: (refusal: MergeRefusal) => ReactNode;
  resultTitle: (result: R) => string;
  result: (result: R) => ReactNode;
  accept: string;
  /** Under the buttons of the result page, while nothing is sent; null when that cannot be said. */
  resultNote: string | null;
}

/** What differs from one merge to another: the calls, the title and the names of the two sides. */
export interface MergeSource<R extends { state: "ok" } = Extract<TeamMergePreviewResult, { state: "ok" }>> {
  prepare: (input: TeamMergePrepareInput) => Promise<Prepared | ({ state: "error" } & MergeRefusal)>;
  preview: (input: TeamMergeAcceptInput) => Promise<R | ({ state: "error" } & MergeRefusal)>;
  accept: (input: TeamMergeAcceptInput) => Promise<{ state: "ok" } | ({ state: "error" } & MergeRefusal)>;
  title: (plugin: string, version: number) => string;
  sideNames: (version: number) => Record<MergeSide, string>;
  view?: MergeView<R>;
}

/** The merge of a held copy: my copy into the team's newer version. */
export function MergeDialog(props: MergeDialogProps) {
  const { t } = useTranslation(messages);
  const prepare = useRpc(teamMergePrepareRpc);
  const preview = useRpc(teamMergePreviewRpc);
  const accept = useRpc(teamMergeAcceptRpc);
  return (
    <ThreeWayMergeDialog
      {...props}
      prepare={prepare}
      preview={preview}
      accept={accept}
      title={(plugin, version) => t("merge.title", { plugin, version })}
      sideNames={(version) => ({ mine: t("merge.mine"), server: t("merge.server", { version }) })}
    />
  );
}

/**
 * Git-like merge of two sides of a plugin: every file with the lines the merge changes, the conflicts the member
 * settles, and a result page. Nothing is written before the member accepts that page.
 */
export function ThreeWayMergeDialog<R extends { state: "ok" } = Extract<TeamMergePreviewResult, { state: "ok" }>>({
  target,
  styles,
  onClose,
  onAccepted,
  prepare,
  preview,
  accept,
  title,
  sideNames,
  view,
}: MergeDialogProps & MergeSource<R>) {
  const { t } = useTranslation(messages);
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const [choices, setChoices] = useState<Choices>(() => startChoices([]));
  const [selected, setSelected] = useState<string | null>(null);
  const [page, setPage] = useState<Page<R> | null>(null);
  const [accepting, setAccepting] = useState(false);
  const [failure, setFailure] = useState<MergeRefusal | null>(null);
  // A late answer for an earlier target must not replace the one on screen.
  const round = useRef(0);
  // The same for a preview: its answer is only good for the choices on screen when it was asked.
  const asked = useRef(0);
  const key = target === null ? "" : `${target.teamId}:${target.name}`;

  useEffect(() => {
    const mine = ++round.current;
    asked.current++;
    setLoaded({ state: "loading" });
    setChoices(startChoices([]));
    setSelected(null);
    setPage(null);
    setAccepting(false);
    setFailure(null);
    if (target === null) return;
    void prepare({ teamId: target.teamId, name: target.name })
      .then((result) => {
        if (round.current !== mine) return;
        if (result.state === "ok") {
          setChoices(startChoices(result.files));
          setSelected(firstOpenPath(result.files));
          setLoaded({ state: "ok", prepared: result });
        } else setLoaded({ state: "error", ...refusalOf(result) });
      })
      .catch(() => {
        if (round.current === mine) setLoaded({ state: "error", code: "bad_response" });
      });
    // The key names the target; the target object itself changes on every render of the screen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const prepared = loaded.state === "ok" ? loaded.prepared : null;
  const ready = prepared !== null && allDecided(prepared.files, choices);

  const showResult = async () => {
    if (!target || !prepared) return;
    const mine = ++asked.current;
    const input = buildAcceptInput(prepared, target, choices.texts, choices.takes);
    setPage({ input, state: "loading" });
    try {
      const result = await preview(input);
      if (asked.current !== mine) return;
      setPage(result.state === "ok" ? { input, state: "ok", result } : { input, state: "error", ...refusalOf(result) });
    } catch {
      if (asked.current === mine) setPage({ input, state: "error", code: "bad_response" });
    }
  };

  const goBack = () => {
    asked.current++;
    setPage(null);
    setFailure(null);
  };

  const send = async () => {
    if (page?.state !== "ok") return;
    const mine = round.current;
    setAccepting(true);
    setFailure(null);
    try {
      // The input of the preview on screen, so what is written is what was shown.
      const result = await accept(page.input);
      if (round.current !== mine) return;
      if (result.state === "ok") {
        onAccepted();
        onClose();
      } else setFailure(refusalOf(result));
    } catch {
      if (round.current === mine) setFailure({ code: "bad_response" });
    } finally {
      if (round.current === mine) setAccepting(false);
    }
  };

  const version = prepared?.serverVersion ?? 0;
  const sides = sideNames(version);
  const counts = prepared ? mergeCounts(prepared.files) : null;
  const rows = new Map(prepared?.changes.files.map((row) => [row.path, row]));
  const current = prepared?.files.find((file) => file.path === selected) ?? null;
  const open = current ? openParts(current, choices) : 0;
  const statusStyle = { A: styles.kickerGood, M: styles.kickerWarn, D: styles.kickerBad };

  const button = (testID: string, label: string, onPress: () => void, on = false, disabled = false) => (
    <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected: on }} disabled={disabled} onPress={onPress} style={on ? styles.primary : styles.ghost}>
      <Text style={on ? styles.primaryText : styles.text}>{label}</Text>
    </Pressable>
  );
  const errorLine = (refusal: MergeRefusal) =>
    view ? (
      view.error(refusal)
    ) : (
      <Text style={styles.error}>
        {t(changeErrorKey(refusal.code as TeamChangeErrorCode))}
        {refusal.paths && refusal.paths.length > 0 ? ` ${refusal.paths.join(", ")}` : ""}
      </Text>
    );
  const takeOtherLabel = view?.takeOther ?? t("merge.takeServer", { version });
  const openTotal = prepared ? prepared.files.reduce((sum, file) => sum + openParts(file, choices), 0) : 0;
  const tag = (label: string) => (
    <View style={styles.chip}>
      <Text style={styles.chipText}>{label}</Text>
    </View>
  );
  const shown = (text: string) => text.replace(/\n$/, "");
  /** One of the three texts of a conflict. The boxes sit side by side and stack when the pane is narrow. */
  const textBox = (label: string, body: ReactNode, changed = false) => (
    <View style={[styles.panel, { flexGrow: 1, flexBasis: 150, padding: 8, gap: 4, borderRadius: 8 }, changed ? { backgroundColor: styles.warning.backgroundColor } : null]}>
      <Text style={styles.text}>{label}</Text>
      {body}
    </View>
  );

  /** One row of the file list: what the merge does to the file, or whose version it keeps. */
  const fileRow = (file: MergeFile, name: string) => {
    const row = rows.get(file.path);
    const on = file.path === selected;
    const taken = choices.takes[file.path];
    const mark = row ? row.status : isWhole(file) ? (taken ? sides[taken] : null) : sides.mine;
    return (
      <Pressable
        key={file.path}
        testID={`merge-file:${file.path}`}
        accessibilityRole="button"
        accessibilityLabel={file.path}
        accessibilityState={{ selected: on }}
        onPress={() => setSelected(file.path)}
        style={{ flexDirection: "row", gap: 8, paddingVertical: 4, paddingHorizontal: 8, opacity: on ? 1 : 0.8 }}
      >
        {view || mark === null ? null : <Text style={row ? statusStyle[row.status] : on ? styles.text : styles.muted}>{mark}</Text>}
        <Text style={[on ? styles.text : styles.muted, MONO, { flexGrow: 1, flexShrink: 1 }]}>{name}</Text>
        {view ? <Text style={openParts(file, choices) > 0 ? styles.error : styles.muted}>{view.fileNote(file, openParts(file, choices))}</Text> : null}
        {!view && openParts(file, choices) > 0 ? <Text style={styles.error}>⚠</Text> : null}
        {!view && row?.binary ? <Text style={styles.muted}>{t("changes.binary")}</Text> : null}
        {!view && row && !row.binary ? (
          <Text>
            <Text style={styles.kickerGood}>{`+${row.added}`}</Text>
            {" "}
            <Text style={styles.kickerBad}>{`−${row.removed}`}</Text>
          </Text>
        ) : null}
      </Pressable>
    );
  };

  const wholePane = (file: MergeFile) => {
    const take = (side: MergeSide, label: string) =>
      button(`merge-take-${side}:${file.path}`, label, () => setChoices((was) => takeFile(was, file.path, side)), choices.takes[file.path] === side);
    return (
      <View style={{ gap: 8 }}>
        {view ? (
          <>
            <Text style={styles.text}>
              {choices.takes[file.path] === undefined ? <Text style={styles.error}>⚠ </Text> : null}
              {view.wholeTitle(file)}
            </Text>
            <Text style={styles.muted}>{view.wholeHelp}</Text>
          </>
        ) : (
          <>
            <Text style={styles.muted}>{t("merge.wholeTitle", { path: file.path })}</Text>
            {file.binary ? <Text style={styles.muted}>{t("changes.binaryFile")}</Text> : null}
          </>
        )}
        <View style={styles.row}>
          {take("mine", t("merge.takeMine"))}
          {take("server", takeOtherLabel)}
        </View>
      </View>
    );
  };

  /** The diff rows of the file, with a panel for each conflict part in its place. */
  const textPane = (file: MergeFile, row: ChangeFile | undefined) => (
    <View>
      {row && row.hunks.length === 0 ? <Text style={styles.muted}>{row.binary ? t("changes.binaryFile") : t("changes.noLines")}</Text> : null}
      {!row && file.conflicts.length === 0 ? <Text style={styles.muted}>{t("merge.kept", { side: sides.mine })}</Text> : null}
      {paneItems(file.conflicts, row?.hunks ?? []).map((item, index) => {
        if (item.kind === "hunk") return <HunkHead key={index} hunk={item.hunk} styles={styles} />;
        if (item.kind === "line") return <DiffLine key={index} line={item.line} styles={styles} />;
        const { conflict } = item;
        const at = resultKey(file.path, conflict.index);
        const write = (text: string, pick: ResultPick) => setChoices((was) => writeResult(was, at, text, pick));
        const take = (pick: "mine" | "server" | "both", label: string, text: string) =>
          button(`merge-take-${pick}:${at}`, label, () => write(text, pick), choices.picks[at] === pick);
        return (
          <View key={at} style={[styles.panel, { marginVertical: 8 }]}>
            <Text style={styles.muted}>
              {choices.picks[at] === undefined ? <Text style={styles.error}>⚠ </Text> : null}
              {view ? view.conflictTitle(file.path, item.first) : t("merge.conflictTitle", { path: file.path, line: item.first, index: conflict.index + 1, count: file.conflicts.length })}
            </Text>
            <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
              {textBox(view?.base ?? t("merge.base"), conflict.base === "" ? <Text style={styles.muted}>{t("merge.baseEmpty")}</Text> : <Text style={[styles.muted, MONO]}>{shown(conflict.base)}</Text>)}
              {textBox(sides.mine, <Text style={[styles.text, MONO]}>{shown(conflict.mine)}</Text>, conflict.mine !== conflict.base)}
              {textBox(sides.server, <Text style={[styles.text, MONO]}>{shown(conflict.server)}</Text>, conflict.server !== conflict.base)}
            </View>
            <View style={styles.row}>
              {take("mine", t("merge.takeMine"), conflict.mine)}
              {take("server", takeOtherLabel, conflict.server)}
              {take("both", t("merge.takeBoth"), takeBoth(conflict.mine, conflict.server))}
            </View>
            <Text style={styles.text}>{t("merge.result")}</Text>
            <TextInput testID={`merge-result:${at}`} multiline value={choices.texts[at] ?? ""} onChangeText={(text) => write(text, "edit")} style={[styles.input, MONO]} />
            {view ? null : <Text style={styles.label}>{t("merge.resultHelp")}</Text>}
          </View>
        );
      })}
    </View>
  );

  const mergeView = (
    <>
      {loaded.state === "loading" ? <Text style={styles.muted}>{t("merge.loading")}</Text> : null}
      {loaded.state === "error" ? errorLine(loaded) : null}
      {prepared && counts ? (
        <>
          {view ? (
            <Text style={styles.muted}>{view.status(openTotal)}</Text>
          ) : (
            <>
              <Text style={styles.muted}>{t("changes.summary", prepared.changes.totals)}</Text>
              <Text style={styles.muted}>{`${counts.auto === 1 ? t("merge.autoOne") : t("merge.autoMany", { count: counts.auto })} · ${counts.conflict === 1 ? t("merge.needOne") : t("merge.needMany", { count: counts.conflict })}`}</Text>
            </>
          )}
          <View style={{ flexDirection: "row", gap: 12, flexWrap: "wrap" }}>
            <ScrollView style={{ width: 260, maxHeight: 330 }}>
              {mergeGroups(prepared.files).map((group) => (
                <View key={group.skill ?? "plugin"}>
                  {view ? null : <Text style={styles.muted}>{group.skill === null ? t("changes.pluginFiles") : `skills/${group.skill}/`}</Text>}
                  {group.files.map(({ file, name }) => fileRow(file, name))}
                </View>
              ))}
            </ScrollView>
            {current ? (
              <ScrollView style={{ flexGrow: 1, flexBasis: 320, maxHeight: 330 }}>
                {view ? null : (
                  <View style={styles.row}>
                    <Text style={[styles.text, MONO]}>{current.path}</Text>
                    {/* A settled conflict has no tag: "merged on its own" would not be true for it. */}
                    {current.state === "auto" ? tag(t("merge.autoTag")) : open > 0 ? tag(t("merge.toChoose", { count: open })) : null}
                  </View>
                )}
                {view && current.state === "auto" && current.side !== "both" ? (
                  <Text style={styles.muted}>{view.autoLine(current.path)}</Text>
                ) : isWhole(current) ? (
                  wholePane(current)
                ) : (
                  textPane(current, rows.get(current.path))
                )}
              </ScrollView>
            ) : null}
          </View>
        </>
      ) : null}
      {prepared && !ready ? <Text style={styles.muted}>{view?.pickFirst ?? t("merge.pickFirst")}</Text> : null}
      <View style={[styles.row, { justifyContent: "flex-end" }]}>
        <Pressable testID="merge-cancel" accessibilityRole="button" accessibilityLabel={view?.cancel ?? t("merge.cancel")} onPress={onClose} style={styles.ghost}>
          <Text style={styles.text}>{view?.cancel ?? t("merge.cancel")}</Text>
        </Pressable>
        <Pressable testID="merge-view-result" accessibilityRole="button" accessibilityLabel={t("merge.viewResult")} disabled={!ready} onPress={() => void showResult()} style={[styles.primary, ready ? null : DISABLED]}>
          <Text style={styles.primaryText}>{t("merge.viewResult")}</Text>
        </Pressable>
      </View>
      {view && prepared ? <Text style={styles.label}>{view.help}</Text> : null}
    </>
  );

  const acceptLabel = view?.accept ?? t("merge.accept");
  const resultPage = (shownPage: Page<R>) => (
    <>
      {view ? null : <Text style={styles.muted}>{t("merge.notWritten", { side: sides.mine })}</Text>}
      {shownPage.state === "loading" ? <Text style={styles.muted}>{t("merge.previewing")}</Text> : null}
      {shownPage.state === "error" ? errorLine(shownPage) : null}
      {shownPage.state !== "ok" ? null : view ? view.result(shownPage.result) : <ChangeViewer changes={(shownPage.result as unknown as { changes: ChangeSet }).changes} styles={styles} />}
      {failure ? errorLine(failure) : null}
      <View style={[styles.row, { justifyContent: "flex-end" }]}>
        {button("merge-back", t("merge.back"), goBack, false, accepting)}
        <Pressable
          testID="merge-accept"
          accessibilityRole="button"
          accessibilityLabel={acceptLabel}
          disabled={shownPage.state !== "ok" || accepting}
          onPress={() => void send()}
          style={[styles.primary, shownPage.state !== "ok" || accepting ? DISABLED : null]}
        >
          <Text style={styles.primaryText}>{accepting ? t("merge.accepting") : acceptLabel}</Text>
        </Pressable>
      </View>
      {view?.resultNote && !accepting ? <Text style={styles.label}>{view.resultNote}</Text> : null}
    </>
  );

  return (
    <Modal
      open={target !== null}
      title={!target ? "" : view && page?.state === "ok" ? view.resultTitle(page.result) : title(target.name, version)}
      onOpenChange={(next) => { if (!next && !accepting) onClose(); }}
    >
      <Modal.Content>
        <View style={{ gap: 12 }}>{page ? resultPage(page) : mergeView}</View>
      </Modal.Content>
    </Modal>
  );
}
