import { useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { InventoryHarnessId } from "../shared/inventory";
import { skillsSyncedAllowRpc, skillsSyncedStopRpc } from "../shared/rpc";
import type { SyncedList, SyncedPeople } from "../shared/skill-synced";
import { useMachineInSentence } from "./machine-in-sentence";
import { messages } from "./messages";
import type { useStyles } from "./skill-hub-screen";
import { improvementTarget, personOptions, shortDate, shortMachineName, syncedRows, type ComparePair, type ImprovementTarget, type PullTarget, type SyncedMachine, type SyncedRow } from "./skill-hub-view";

type Styles = ReturnType<typeof useStyles>;

/** Widths of the columns, so that a narrow screen scrolls the table sideways and the columns stay under their heads. */
// Every column has a width: in a sideways scroll, a text without one takes a single long line.
const COLUMN = { skill: { width: 140 }, machine: { width: 160 }, server: { width: 110 }, local: { width: 220, flexGrow: 1 }, action: { width: 180 } } as const;

/** The person whose synced skills are shown. Only an admin of a team can choose another one. */
export function SyncedPersonSelect({
  people,
  value,
  styles,
  onChange,
}: {
  people: Extract<SyncedPeople, { state: "connected" }>;
  value: string;
  styles: Styles;
  onChange: (userId: string) => void;
}) {
  const { t } = useTranslation(messages);
  const { isAdmin, options } = personOptions(people);
  return (
    <View style={{ gap: 4 }}>
      <SettingsSelect label={t("synced.person")} value={value} options={options} disabled={!isAdmin} onValueChange={onChange} />
      <View style={styles.row}>
        {isAdmin ? null : <Icon name="Lock" />}
        <Text style={styles.muted}>{t(isAdmin ? "synced.adminHint" : "synced.memberHint")}</Text>
      </View>
      {isAdmin ? null : <Text style={styles.muted}>{t("synced.adminOnly")}</Text>}
      {people.teams.some((team) => team.failed) ? <Text style={styles.error}>{t("synced.readFailed")}</Text> : null}
    </View>
  );
}

type Failure = "synced.stopFailed" | "synced.allowFailed" | "synced.notAdmin";

/** The version that a push made, and the two that it merged. */
export interface PushedMerge {
  teamId: string;
  name: string;
  version: number;
  from: [number, number];
}

/** One table for each team: one row for each skill and machine, with the admin buttons and the owner's compare and pull. */
export function SyncedSkillsSection({
  person,
  own,
  list,
  failed,
  styles,
  onChanged,
  onCompare,
  onPull,
  onImprove,
  pushed,
}: {
  person: string;
  /** The person is the one who is signed in. */
  own: boolean;
  /** Undefined while it loads. */
  list: SyncedList | undefined;
  failed: boolean;
  styles: Styles;
  /** A copy was changed on the server, so the list is read again. */
  onChanged: () => Promise<unknown>;
  onCompare: (teamId: string, pair: ComparePair) => void;
  onPull: (teamId: string, target: PullTarget) => void;
  onImprove: (target: ImprovementTarget) => void;
  pushed: PushedMerge | null;
}) {
  const { t } = useTranslation(messages);
  const inSentence = useMachineInSentence();
  const stop = useRpc(skillsSyncedStopRpc);
  const allow = useRpc(skillsSyncedAllowRpc);
  // Copies whose action runs. The ref holds a second press that comes before the next draw.
  const running = useRef(new Set<string>());
  const [busy, setBusy] = useState<Readonly<Record<string, true>>>({});
  const [failures, setFailures] = useState<Readonly<Record<string, Failure>>>({});
  // The copy whose delete an admin is asked to confirm.
  const [confirming, setConfirming] = useState<{ teamId: string; skillId: string; name: string } | null>(null);

  const act = async (teamId: string, skillId: string, action: "stop" | "allow") => {
    const id = `${teamId}:${skillId}`;
    if (running.current.has(id)) return;
    running.current.add(id);
    setBusy((current) => ({ ...current, [id]: true }));
    setFailures(({ [teamId]: _old, ...rest }) => rest);
    const fallback: Failure = action === "stop" ? "synced.stopFailed" : "synced.allowFailed";
    try {
      const result = await (action === "stop" ? stop : allow)({ teamId, skillId });
      if (result.ok) await onChanged();
      else setFailures((current) => ({ ...current, [teamId]: result.reason === "not_admin" ? "synced.notAdmin" : fallback }));
    } catch {
      setFailures((current) => ({ ...current, [teamId]: fallback }));
    } finally {
      running.current.delete(id);
      setBusy(({ [id]: _done, ...rest }) => rest);
    }
  };

  const unread = <Text style={styles.error}>{t("synced.readFailed")}</Text>;
  if (!list) return failed ? unread : <Text style={styles.muted}>{t("synced.loading")}</Text>;
  if (list.state === "signed_out") return null;
  const notAdmin = <Text style={styles.error}>{t("synced.notAdmin")}</Text>;
  // A refused read of another person means that the admin right is gone. A person's own list has no such right.
  const refused = own ? unread : notAdmin;
  if (list.state === "refused") return refused;
  if (list.failed) return unread;

  const machineLabel = (machine: SyncedMachine) =>
    machine.own ? t("synced.thisMachine") : (machine.name ?? t("synced.machineName", { name: machine.id.slice(0, 6) }));
  const harnessLabel = (harness: string) => {
    const known = InventoryHarnessId.safeParse(harness);
    return known.success ? t(`hub.harness.${known.data}`) : harness;
  };
  const serverText = (server: SyncedRow["server"]) => {
    if (server.kind === "removed") return t("synced.removed");
    if (server.kind === "none") return t("synced.noVersion");
    return server.at === null ? t("synced.version", { n: server.n }) : t("synced.versionDate", { n: server.n, date: shortDate(server.at) });
  };
  const stateText = ({ state, machine }: SyncedRow) => {
    if (state.kind === "reason") {
      if (state.code === "secret_found" && state.path !== null) return t("synced.reason.secret_found_path", { path: state.path });
      return t(`synced.reason.${state.code}`);
    }
    if (state.kind === "sameName") {
      // The row names this machine as its column does.
      const other = state.machine.own ? t("synced.thisMachineInline") : inSentence(state.machine);
      return t("synced.state.sameName", { name: state.name, machine: other });
    }
    if (state.kind === "old") {
      // Only a row of a folder gets this state, so it has a machine.
      // The sentence names a machine as "Máy <name>"; the other two labels already say "Máy".
      const subject = !machine!.own && machine!.name !== null ? t("synced.machineName", { name: machine!.name }) : machineLabel(machine!);
      return t("synced.state.old", { machine: subject, n: state.n });
    }
    return t(`synced.state.${state.kind}`);
  };
  const tone = ({ state }: SyncedRow) => {
    if (state.kind === "same") return styles.tagGood;
    return state.kind === "stopped" || state.kind === "reason" ? styles.error : styles.warnNote;
  };

  return (
    <View style={{ gap: 12 }}>
      {list.teams.map((team) => {
        const rows = syncedRows(team.items ?? [], {
          machineId: list.machineId,
          isAdmin: team.isAdmin,
          toSync: list.toSync.filter((mark) => mark.teamId === team.teamId),
          label: machineLabel,
        });
        const failure = failures[team.teamId];
        const title = t("synced.title", { person });
        // Only the owner compares and pulls, so an admin who reads another person gets no button for them.
        const waiting = team.improvements ?? [];
        const actions = team.isAdmin || waiting.length > 0 || (own && rows.some((row) => row.pair !== null || row.state.kind === "old"));
        // One mark for each skill, on its first row.
        const marked = new Set<string>();
        const suggestionsOf = ({ skillId }: SyncedRow) => {
          if (skillId === null || marked.has(skillId)) return [];
          marked.add(skillId);
          return waiting.filter((improvement) => improvement.skill_id === skillId);
        };
        return (
          <View key={team.teamId} style={{ gap: 12 }}>
          {pushed?.teamId === team.teamId ? (
            <View style={styles.panel}>
              <Text style={styles.tagGood}>{t("synced.merge.pushed", { name: pushed.name, n: pushed.version })}</Text>
              <Text style={styles.muted}>{t("synced.merge.pushedNote", { a: Math.min(...pushed.from), b: Math.max(...pushed.from) })}</Text>
            </View>
          ) : null}
          <View style={styles.panel}>
            <Text style={styles.sectionTitle}>{list.teams.length > 1 ? `${title} · ${team.name}` : title}</Text>
            <Text style={styles.muted}>{team.isAdmin ? `${t("synced.intro")} ${t("synced.introAdmin")}` : t("synced.intro")}</Text>
            {failure ? <Text style={styles.error}>{t(failure)}</Text> : null}
            {!team.items ? (
              team.error === "refused" ? refused : unread
            ) : (
              <ScrollView horizontal contentContainerStyle={{ flexGrow: 1 }}>
                <View style={{ flexGrow: 1 }}>
                  <View style={[styles.listRow, { flexWrap: "nowrap" }]}>
                    <Text style={[styles.label, COLUMN.skill]}>{t("synced.skill")}</Text>
                    <Text style={[styles.label, COLUMN.machine]}>{t("synced.machine")}</Text>
                    <Text style={[styles.label, COLUMN.server]}>{t("synced.server")}</Text>
                    <Text style={[styles.label, COLUMN.local]}>{t("synced.local")}</Text>
                    {actions ? <View style={COLUMN.action} /> : null}
                  </View>
                  {rows.length === 0 ? <Text style={[styles.muted, { padding: 12 }]}>{t("synced.empty")}</Text> : null}
                  {rows.map((row) => {
                    const suggestions = suggestionsOf(row);
                    return (
                    <View key={row.key} style={[styles.listRow, { flexWrap: "nowrap" }]}>
                      <Text style={[styles.strong, COLUMN.skill]}>{row.name ?? t("synced.deletedName")}</Text>
                      <Text style={[styles.text, COLUMN.machine]}>
                        {row.machine ? `${machineLabel(row.machine)} · ${harnessLabel(row.harness!)}` : t("hub.dash")}
                      </Text>
                      <Text style={[styles.text, COLUMN.server]}>{serverText(row.server)}</Text>
                      <Text style={[tone(row), COLUMN.local]}>{stateText(row)}</Text>
                      {actions ? (
                        <View style={[COLUMN.action, { gap: 6 }]}>
                          {suggestions.length > 0 ? (
                            <Pressable
                              testID={`synced-improvement:${team.teamId}:${row.skillId}`}
                              accessibilityRole="button"
                              accessibilityLabel={t("improve.mark", { count: suggestions.length })}
                              onPress={() => onImprove(improvementTarget(team.teamId, suggestions[0]!, team.items ?? [], list.machineId, own))}
                              style={styles.ghost}
                            >
                              <Text style={styles.text}>{t("improve.mark", { count: suggestions.length })}</Text>
                            </Pressable>
                          ) : null}
                          {own && row.pull ? (
                            <Pressable
                              testID={`synced-pull:${team.teamId}:${row.key}`}
                              accessibilityRole="button"
                              accessibilityLabel={t("synced.pull.button")}
                              onPress={() => onPull(team.teamId, row.pull!)}
                              style={styles.primary}
                            >
                              <Text style={styles.primaryText}>{t("synced.pull.button")}</Text>
                            </Pressable>
                          ) : null}
                          {own && row.state.kind === "old" && row.machine && !row.machine.own ? (
                            <Text style={styles.muted}>{t("synced.pull.elsewhere", { machine: shortMachineName(row.machine) })}</Text>
                          ) : null}
                          {own && row.pair ? (
                            <Pressable
                              testID={`synced-compare:${team.teamId}:${row.key}`}
                              accessibilityRole="button"
                              accessibilityLabel={t("synced.compare.button")}
                              onPress={() => onCompare(team.teamId, row.pair!)}
                              style={styles.ghost}
                            >
                              <Text style={styles.text}>{t("synced.compare.button")}</Text>
                            </Pressable>
                          ) : null}
                          {row.action && row.skillId !== null ? (
                            <Pressable
                              testID={`synced-${row.action}:${team.teamId}:${row.skillId}`}
                              accessibilityRole="button"
                              accessibilityLabel={t(row.action === "stop" ? "synced.stop" : "synced.allow")}
                              disabled={busy[`${team.teamId}:${row.skillId}`] === true}
                              onPress={() => {
                                if (row.action === "allow") void act(team.teamId, row.skillId!, "allow");
                                else setConfirming({ teamId: team.teamId, skillId: row.skillId!, name: row.name ?? t("synced.deletedName") });
                              }}
                              style={styles.ghost}
                            >
                              <Text style={styles.text}>{t(row.action === "stop" ? "synced.stop" : "synced.allow")}</Text>
                            </Pressable>
                          ) : null}
                        </View>
                      ) : null}
                    </View>
                    );
                  })}
                </View>
              </ScrollView>
            )}
            {!own && waiting.length > 0 ? <Text style={styles.muted}>{t("improve.adminNote", { name: person })}</Text> : null}
          </View>
          </View>
        );
      })}
      <Modal open={confirming !== null} title={t("synced.stop")} onOpenChange={(open) => { if (!open) setConfirming(null); }}>
        <Modal.Content>
          {confirming ? (
            <View style={{ gap: 12 }}>
              <Text style={styles.text}>{t("synced.confirm", { name: confirming.name })}</Text>
              <View style={styles.row}>
                <Pressable
                  testID="synced-confirm-stop"
                  accessibilityRole="button"
                  accessibilityLabel={t("synced.confirmStop")}
                  onPress={() => {
                    setConfirming(null);
                    void act(confirming.teamId, confirming.skillId, "stop");
                  }}
                  style={styles.danger}
                >
                  <Text style={styles.dangerText}>{t("synced.confirmStop")}</Text>
                </Pressable>
                <Pressable testID="synced-confirm-cancel" accessibilityRole="button" accessibilityLabel={t("synced.cancel")} onPress={() => setConfirming(null)} style={styles.ghost}>
                  <Text style={styles.text}>{t("synced.cancel")}</Text>
                </Pressable>
              </View>
            </View>
          ) : null}
        </Modal.Content>
      </Modal>
    </View>
  );
}
