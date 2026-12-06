import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { HarnessId } from "./harness";
import { LocalInventoryView } from "./inventory";
import { InstalledPlugins } from "./plugins";
import { PublishInput, PublishPreview, PublishPreviewInput, PublishResult } from "./publish";
import { SkillHubSnapshot, TeamRequestAct, TeamRequestResult } from "./skill-hub";
import { AccountStatus } from "./status";

const empty = z.object({});

export const statusRpc = defineRpc({ name: "account.status", input: empty, output: AccountStatus });
export const pollRpc = defineRpc({ name: "account.poll", input: empty, output: AccountStatus });
export const loginRpc = defineRpc({ name: "account.login", input: empty, output: AccountStatus });
export const logoutRpc = defineRpc({
  name: "account.logout",
  input: z.object({ force: z.boolean().optional() }),
  output: AccountStatus,
});
export const installHookRpc = defineRpc({
  name: "account.install-hook",
  input: z.object({ id: HarnessId }),
  output: z.object({ accepted: z.boolean(), status: AccountStatus }),
});
export const inventoryListRpc = defineRpc({
  name: "inventory.list",
  input: empty,
  output: LocalInventoryView,
});
export const inventoryRescanRpc = defineRpc({
  name: "inventory.rescan",
  input: empty,
  output: LocalInventoryView,
});
export const skillPublishPreviewRpc = defineRpc({
  name: "skill.publish-preview",
  input: PublishPreviewInput,
  output: PublishPreview,
});
export const skillPublishRpc = defineRpc({
  name: "skill.publish",
  input: PublishInput,
  output: PublishResult,
});
export const skillHubRpc = defineRpc({
  name: "skill.hub",
  input: empty,
  output: SkillHubSnapshot,
});
/**
 * The team catalog sync and the install into each tool, without the workspace scan that Rescan runs. It runs even
 * when nothing changed, so a copy that was changed by hand is repaired. After a publish it installs the new version.
 */
export const teamPullRpc = defineRpc({
  name: "team.pull",
  input: empty,
  output: z.object({ ok: z.boolean() }),
});
/** One team plugin on one team: the member presses Install or Uninstall on its card. */
const TeamPlugin = z.object({ teamId: z.string().min(1).max(128), name: z.string().min(1).max(128) }).strict();
/**
 * The result of Install or Uninstall. `ok` only when every tool that can take the plugin reached the asked state;
 * otherwise `problems` says what did not (`targetId`: the tool, `teamId`: the team that holds the name).
 */
const TeamChange = z.object({
  ok: z.boolean(),
  problems: z.array(
    z.object({
      code: z.enum(["not_signed_in", "name_taken", "not_in_catalog", "still_in_catalog", "tool_not_done", "link_retained", "failed"]),
      targetId: z.enum(["claude", "codex", "agy", "cursor"]).optional(),
      teamId: z.string().optional(),
    }),
  ),
});
export type TeamChangeResult = z.infer<typeof TeamChange>;
/** The member asks for this plugin on this machine: it is installed in every tool, then kept up to date. */
export const teamInstallRpc = defineRpc({
  name: "team.install",
  input: TeamPlugin,
  output: TeamChange,
});
/** The plugin is removed from every tool and from ~/.agent-memory, and is not installed again until Install. */
export const teamUninstallRpc = defineRpc({
  name: "team.uninstall",
  input: TeamPlugin,
  output: TeamChange,
});
/** An admin approves or rejects a member's request, or the member withdraws it. */
export const teamRequestRpc = defineRpc({
  name: "team.request",
  input: TeamRequestAct,
  output: TeamRequestResult,
});
export const pluginsInstalledRpc = defineRpc({
  name: "plugins.installed",
  input: empty,
  output: InstalledPlugins,
});
