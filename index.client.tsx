import type { PluginCleanup } from "@getpaseo/plugin";
import type { PluginClientContext, PluginOpenScreenInput, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import * as pluginUi from "@getpaseo/plugin/client/ui";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { AccountScreen } from "./client/account-screen";
import { messages } from "./client/messages";
import { SkillHubScreen } from "./client/skill-hub-screen";
import { SKILL_HUB_SCREEN_ID, skillHubLocation } from "./client/skill-hub-view";
import { NoticeCount, skillNoticePill, type ComposerPillComponent } from "./client/skill-notices";

const skillHubTitle = messages.message("hub.title");

export function AgentMemorySidebarItem({ currentScreen, openScreen, theme }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Brain"
      active={currentScreen?.screenId === SKILL_HUB_SCREEN_ID}
      onPress={() => openScreen(skillHubLocation())}
      trailing={<NoticeCount theme={theme} />}
    />
  );
}

/**
 * The notice pill above the composer. Only a newer Paseo has composer pill items and `ComposerPill`; an
 * older one runs without the pill and keeps the sidebar count. The minimum version stays.
 */
function addSkillNoticePill(client: PluginClientContext): PluginCleanup | null {
  const host = client as unknown as {
    addComposerPillItem?: (item: { id: string; title: unknown; Component: ReturnType<typeof skillNoticePill> }) => PluginCleanup;
  };
  const ComposerPill =
    "ComposerPill" in pluginUi ? (pluginUi as unknown as { ComposerPill?: ComposerPillComponent }).ComposerPill : undefined;
  if (typeof host.addComposerPillItem !== "function" || !ComposerPill) return null;
  try {
    return host.addComposerPillItem({ id: "skill-notices", title: messages.message("copies.pillTitle"), Component: skillNoticePill(ComposerPill) });
  } catch {
    console.error("this Paseo refused the composer pill; skill notices show in the sidebar only");
    return null;
  }
}

function settleRemover(remove: PluginCleanup): void {
  try {
    const result = remove();
    if (result && typeof result.then === "function") {
      void result.then(undefined, (error: unknown) => {
        console.error(`client cleanup failed (${error instanceof Error ? error.name : "unknown"})`);
      });
    }
  } catch (error) {
    console.error(`client cleanup failed (${error instanceof Error ? error.name : "unknown"})`);
  }
}

export default function contribute(client: PluginClientContext): PluginCleanup {
  const removers: PluginCleanup[] = [];
  const rollback = () => {
    for (let index = removers.length - 1; index >= 0; index -= 1) {
      const remove = removers[index];
      if (remove) settleRemover(remove);
    }
    removers.length = 0;
  };
  const openScreen = (input: PluginOpenScreenInput) => {
    client.openScreen(input);
  };
  const openSettings = (id: string) => {
    client.openSettings(id);
  };
  try {
    removers.push(
      client.addSettingsScreen({
        id: "account",
        title: messages.message("screenTitle"),
        icon: "Brain",
        Component: AccountScreen,
      }),
    );
    removers.push(
      client.addScreen({
        id: SKILL_HUB_SCREEN_ID,
        title: skillHubTitle,
        Component: function SkillHubRoute(props) {
          return <SkillHubScreen {...props} openScreen={openScreen} openSettings={openSettings} />;
        },
      }),
    );
    removers.push(
      client.addSidebarHeaderItem({
        id: "agent-memory",
        title: "agent-memory",
        Component: AgentMemorySidebarItem,
      }),
    );
    const removePill = addSkillNoticePill(client);
    if (removePill) removers.push(removePill);
  } catch (error) {
    rollback();
    throw error;
  }
  let cleaned = false;
  return () => {
    if (cleaned) return;
    cleaned = true;
    rollback();
  };
}
