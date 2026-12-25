import type { ReactNode } from "react";
import { Pressable, Text, View, type TextStyle } from "react-native";
import { useTranslation } from "@getpaseo/plugin/client";
import { messages } from "./messages";
import type { useStyles } from "./skill-hub-screen";
import type { CodexRepair, CodexSourceProblem, CodexUnavailable } from "../shared/plugins";

type Styles = ReturnType<typeof useStyles>;

/** A repair of one source that the person asked for. */
export interface AskedRepair {
  source: CodexSourceProblem;
  action: CodexRepair;
  /** Set for the team source when it is not registered: there is nothing to remove first. */
  addOnly?: boolean;
}

export type FailedRepair = AskedRepair & { code: "failed" | "unreachable" };

const MONO = { fontFamily: "Menlo", fontSize: 12.5 } as const;

function Button({ label, kind, styles, onPress }: { label: string; kind: "primary" | "ghost" | "danger"; styles: Styles; onPress: () => void }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} style={styles[kind]}>
      <Text style={kind === "ghost" ? styles.text : kind === "danger" ? styles.dangerText : styles.primaryText}>{label}</Text>
    </Pressable>
  );
}

/** The buttons of one source. “Thử lại” only loads the list again; each other one asks for a confirmation first. */
function Buttons({ source, actions, retry, addOnly, styles, onRetry, onAsk }: { source: CodexSourceProblem; actions: readonly CodexRepair[]; retry: boolean; addOnly?: boolean; styles: Styles; onRetry: () => void; onAsk: (asked: AskedRepair) => void }) {
  const { t } = useTranslation(messages);
  return (
    <View style={styles.row}>
      {retry ? <Button label={t("codexSources.retry")} kind="ghost" styles={styles} onPress={onRetry} /> : null}
      {actions.map((action) => (
        <Button key={action} label={t(`codexSources.${action}`)} kind={action === "upgrade" ? "primary" : "ghost"} styles={styles} onPress={() => onAsk({ source, action, ...(addOnly ? { addOnly } : {}) })} />
      ))}
    </View>
  );
}

/** `others`: another source is listed, so the line can say that the other sources show. */
function SourceLine({ source, others, styles, onRetry, onAsk }: { source: CodexSourceProblem; others: boolean; styles: Styles; onRetry: () => void; onAsk: (asked: AskedRepair) => void }) {
  const { t } = useTranslation(messages);
  const { kind, cause, place, detail, actions } = source;
  // A copy from git that is lost or broken has one line, whatever is wrong with its files.
  const copy = kind === "git" && cause !== "unknown";
  const gone = cause === "folder" && !copy;
  const badFile = cause === "invalid_json" || cause === "wrong_shape";
  const title = kind === "home" ? t("codexSources.titleHome") : t(copy ? "codexSources.titleGit" : "codexSources.title", { name: source.name });
  return (
    <View style={[styles.warning, { gap: 6 }]}>
      <Text style={styles.text}>
        <Text style={[styles.strong, styles.warnNote]}>{title}</Text> {t(copy ? "codexSources.cause.git" : `codexSources.cause.${cause}`)}
      </Text>
      {!copy && place ? <Text style={[styles.text, MONO]}>{place}</Text> : null}
      {detail ? <Text style={styles.text}>{t("codexSources.missing", { field: detail })}</Text> : null}
      {others && (gone || cause === "unknown") ? <Text style={styles.muted}>{t("codexSources.others")}</Text> : null}
      {/* The team source has no removal, so its line does not name one. */}
      {badFile ? <Text style={styles.muted}>{t(kind === "home" ? "codexSources.fixHome" : kind === "team" ? "codexSources.fixTeam" : "codexSources.fixFile")}</Text> : null}
      {/* A git copy is fetched again and a registration without address has nothing to try again, but a line always has a button. */}
      <Buttons source={source} actions={actions} retry={actions.length === 0 || (!copy && cause !== "no_address")} styles={styles} onRetry={onRetry} onAsk={onAsk} />
      {gone ? <Text style={styles.muted}>{t("codexSources.moved")}</Text> : null}
    </View>
  );
}

/** What a repair that failed changed, in place of the line of its source. */
function ResultLine({ source, action, code, styles, onRetry, onAsk }: { source: CodexSourceProblem; action: CodexRepair; code: FailedRepair["code"] | "unregistered"; styles: Styles; onRetry: () => void; onAsk: (asked: AskedRepair) => void }) {
  const { t } = useTranslation(messages);
  return (
    <View style={[styles.alert, { gap: 6 }]}>
      <Text style={styles.text}>
        <Text style={styles.strong}>{t(`codexSources.result.${action}`, { name: source.name })}</Text>
        {code === "unreachable" ? ` ${t("codexSources.result.unreachable")}` : ""} {t(code === "unregistered" ? "codexSources.result.unregistered" : "codexSources.result.stillBroken")}
      </Text>
      {/* The new copy is asked for from the line of the source, which “Thử lại” brings back. */}
      <Buttons source={source} actions={source.actions.filter((other) => other !== "upgrade")} retry addOnly={code === "unregistered"} styles={styles} onRetry={onRetry} onAsk={onAsk} />
    </View>
  );
}

export interface CodexSourceLinesProps {
  sources: readonly CodexSourceProblem[];
  unavailable: CodexUnavailable | undefined;
  failed: FailedRepair | null;
  /** The team source, when a repair removed it and could not add it again. */
  teamGone: CodexSourceProblem | null;
  styles: Styles;
  onRetry: () => void;
  onAsk: (asked: AskedRepair) => void;
}

/** One line for each Codex source that cannot be listed, and one when Codex can list none. */
export function CodexSourceLines({ sources, unavailable, failed, teamGone, styles, onRetry, onAsk }: CodexSourceLinesProps) {
  const { t } = useTranslation(messages);
  return (
    <>
      {/* A result takes the place of the line of its source, so it goes away with that line. */}
      {sources.map((source) =>
        failed?.source.name === source.name ? (
          <ResultLine key={source.name} {...failed} styles={styles} onRetry={onRetry} onAsk={onAsk} />
        ) : (
          <SourceLine key={source.name} source={source} others={unavailable?.reason !== "sources"} styles={styles} onRetry={onRetry} onAsk={onAsk} />
        ),
      )}
      {/* A source that is not registered has no line of its own. When the list has it again, that line says more. */}
      {teamGone && !sources.some((source) => source.name === teamGone.name) ? (
        <ResultLine source={teamGone} action="register" code="unregistered" styles={styles} onRetry={onRetry} onAsk={onAsk} />
      ) : null}
      {unavailable?.reason === "sources" ? <Text style={styles.muted}>{t("codexSources.allBroken")}</Text> : null}
      {unavailable?.reason === "settings" || unavailable?.reason === "command" ? (
        <View style={[styles.warning, { gap: 6 }]}>
          <Text style={[styles.strong, styles.warnNote]}>{t(`codexSources.${unavailable.reason}`)}</Text>
          {unavailable.reason === "settings" ? (
            <>
              <Text style={[styles.text, MONO]}>{unavailable.place}</Text>
              <Text style={styles.muted}>
                {unavailable.line === undefined ? t("codexSources.settingsFix") : t("codexSources.settingsFixLine", { line: unavailable.line })}
              </Text>
            </>
          ) : null}
          <View style={styles.row}>
            <Button label={t("codexSources.retry")} kind="ghost" styles={styles} onPress={onRetry} />
          </View>
        </View>
      ) : null}
    </>
  );
}

/** `text` with the names and paths in it drawn in their own style. */
function marked(text: string, marks: readonly (readonly [value: string, style: TextStyle])[]): ReactNode[] {
  const parts: ReactNode[] = [];
  let rest = text;
  for (const [value, style] of marks) {
    const at = rest.indexOf(value);
    if (at < 0) continue;
    parts.push(rest.slice(0, at), <Text key={value} style={style}>{value}</Text>);
    rest = rest.slice(at + value.length);
  }
  return [...parts, rest];
}

/** The confirmation of a repair: what goes away, what stays, and the two buttons. */
export function CodexRepairConfirm({ asked, styles, onCancel, onConfirm }: { asked: AskedRepair; styles: Styles; onCancel: () => void; onConfirm: () => void }) {
  const { t } = useTranslation(messages);
  const { source, action, addOnly } = asked;
  const git = source.kind === "git";
  const plugins = source.plugins?.join(", ");
  // A source without an address has no folder to name, so that sentence is not shown.
  const keep = git ? t("codexSources.confirm.keepGit") : source.folder ? t("codexSources.confirm.keepFolder", { path: source.folder }) : "";
  const kept = plugins ? t("codexSources.confirm.keepPlugins", { plugins }) : t("codexSources.confirm.keepPluginsUnnamed");
  return (
    <View style={[styles.panel, { gap: 10 }]}>
      <Text style={styles.strong}>{t(`codexSources.confirm.${action}Title`, { name: source.name })}</Text>
      {action === "remove" ? (
        <>
          <Text style={styles.text}>{t("codexSources.confirm.removeLead")}</Text>
          <View style={{ gap: 2, paddingLeft: 12 }}>
            <Text style={styles.text}>• {t(git ? "codexSources.confirm.removeEntryMore" : "codexSources.confirm.removeEntry", { name: source.name })}</Text>
            {git && source.folder ? <Text style={styles.text}>{marked(`• ${t("codexSources.confirm.removeCopy", { path: source.folder })}`, [[source.folder, MONO]])}</Text> : null}
          </View>
          <Text style={styles.text}>
            {marked([keep, kept].filter(Boolean).join(" "), [...(!git && source.folder ? [[source.folder, MONO] as const] : []), ...(plugins ? [[plugins, styles.strong] as const] : [])])}
          </Text>
        </>
      ) : (
        <Text style={styles.text}>{t(addOnly ? "codexSources.confirm.registerAddText" : `codexSources.confirm.${action}Text`)}</Text>
      )}
      <View style={[styles.row, { justifyContent: "flex-end" }]}>
        <Button label={t("codexSources.confirm.cancel")} kind="ghost" styles={styles} onPress={onCancel} />
        <Button label={t(`codexSources.confirm.${action}Action`)} kind={action === "remove" ? "danger" : "primary"} styles={styles} onPress={onConfirm} />
      </View>
    </View>
  );
}
