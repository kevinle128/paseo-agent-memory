import type { PluginCleanup } from "@getpaseo/plugin";
import type { PluginClientContext, PluginOpenScreenInput, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { AccountScreen } from "./client/account-screen";
import { messages } from "./client/messages";
import { SkillHubScreen } from "./client/skill-hub-screen";
import { SKILL_HUB_SCREEN_ID, skillHubLocation } from "./client/skill-hub-view";

const skillHubTitle = messages.message("hub.title");

export function AgentMemorySidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Brain"
      active={currentScreen?.screenId === SKILL_HUB_SCREEN_ID}
      onPress={() => openScreen(skillHubLocation())}
    />
  );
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
