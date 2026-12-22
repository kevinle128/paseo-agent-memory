import { useQuery } from "@tanstack/react-query";
import { useMemo, type ComponentType } from "react";
import { Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, useTranslation, type PluginOpenScreenInput } from "@getpaseo/plugin/client";
import { skillCopiesRpc } from "../shared/rpc";
import { messages } from "./messages";
import { SKILL_COPIES_QUERY_KEY } from "./query-keys";
import { skillInboxLocation } from "./skill-hub-view";

/** How often a place that only shows notices reads what the daemon already knows. */
export const NOTICE_POLL_MS = 10_000;

export function useSkillCopies() {
  const read = useRpc(skillCopiesRpc);
  return useQuery({ queryKey: SKILL_COPIES_QUERY_KEY, queryFn: () => read({}), refetchInterval: NOTICE_POLL_MS }).data;
}

/** The number at the end of the sidebar row. */
export function NoticeCount({ theme }: { theme: PluginTheme }) {
  const state = useSkillCopies();
  if (!state?.count) return null;
  return (
    <View
      testID="skill-notice-count"
      style={{ minWidth: 20, paddingHorizontal: 6, borderRadius: 10, alignItems: "center", backgroundColor: theme.colors.accent }}
    >
      <Text style={{ color: theme.colors.accentForeground, fontSize: 12, fontWeight: "600" }}>{state.count}</Text>
    </View>
  );
}

/** The part of the host's `ComposerPill` this plugin sets; the 0.16 types do not have it. */
export type ComposerPillComponent = ComponentType<{ icon: ComponentType; label: string; title: string; onPress: () => void }>;

/** The pill above an agent's composer. It shows while a notice is new, and nothing goes into the session. */
export function skillNoticePill(ComposerPill: ComposerPillComponent) {
  return function SkillNoticePill({ openScreen, theme }: { openScreen: (input: PluginOpenScreenInput) => void; theme: PluginTheme }) {
    const { t } = useTranslation(messages);
    const state = useSkillCopies();
    const color = theme.colors.statusSuccess;
    // A dot in place of an icon. One component per color, so the host does not remount it on each draw.
    const Dot = useMemo(
      () =>
        function NoticeDot() {
          return <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color }} />;
        },
      [color],
    );
    if (!state?.fresh || !state.count) return null;
    // The host cuts a label at 160 px: the pill holds the short form, and its tooltip and accessible label the sentence.
    const one = state.count === 1;
    const label = one ? t("copies.pillOne") : t("copies.pill", { count: state.count });
    const sentence = one ? t("copies.pillFullOne") : t("copies.pillFull", { count: state.count });
    return <ComposerPill icon={Dot} label={label} title={sentence} onPress={() => openScreen(skillInboxLocation())} />;
  };
}
