import { useQuery } from "@tanstack/react-query";
import type { ComponentType } from "react";
import { Text } from "react-native";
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
    <Text testID="skill-notice-count" style={{ color: theme.colors.accent, fontWeight: "600" }}>
      {state.count}
    </Text>
  );
}

/** The part of the host's `ComposerPill` this plugin sets; the 0.16 types do not have it. */
export type ComposerPillComponent = ComponentType<{ icon: string; label: string; onPress: () => void }>;

/** The pill above an agent's composer. It shows while a notice is new, and nothing goes into the session. */
export function skillNoticePill(ComposerPill: ComposerPillComponent) {
  return function SkillNoticePill({ openScreen }: { openScreen: (input: PluginOpenScreenInput) => void }) {
    const { t } = useTranslation(messages);
    const state = useSkillCopies();
    if (!state?.fresh || !state.count) return null;
    const label = state.count === 1 ? t("copies.pillOne") : t("copies.pill", { count: state.count });
    return <ComposerPill icon="Inbox" label={label} onPress={() => openScreen(skillInboxLocation())} />;
  };
}
