import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { AddAccountTool, AddAccountView } from "./add-account";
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

/**
 * Add a subscription account with the tool's own login. `start` runs the login on this machine (also a headless one)
 * and returns the state; the screen then polls `status` for the login URL and the result. `code` sends the code the
 * person copied from the browser; `cancel` ends the login and removes everything it made.
 */
export const addAccountStartRpc = defineRpc({ name: "account.add-start", input: z.object({ tool: AddAccountTool }), output: AddAccountView });
export const addAccountCodeRpc = defineRpc({ name: "account.add-code", input: z.object({ code: z.string().min(1).max(4096) }), output: AddAccountView });
export const addAccountStatusRpc = defineRpc({ name: "account.add-status", input: empty, output: AddAccountView });
export const addAccountCancelRpc = defineRpc({ name: "account.add-cancel", input: empty, output: AddAccountView });

/** Whether the OS watchdog gave up restarting this plugin (3 reloads in 5 minutes); the Account screen shows it. */
export const watchdogRpc = defineRpc({ name: "account.watchdog", input: empty, output: z.object({ gaveUpAt: z.number().optional() }) });

const SwitchTool = z.enum(["claude", "codex", "agy"]);
/** The account each tool uses on this machine. */
export const accountsRpc = defineRpc({
  name: "account.accounts",
  input: empty,
  output: z.object({
    accounts: z.partialRecord(SwitchTool, z.object({ email: z.string() })),
    /** Whether each tool goes through the local recorder, and why not when it does not (a tool that is not installed is not a failure). */
    recorder: z
      .object({ healthy: z.boolean().nullable(), tools: z.partialRecord(SwitchTool, z.object({ proxied: z.boolean(), reason: z.string().optional() })) })
      .optional(),
  }),
});
/** `/sub <email>` from the Account screen (agy has no slash command in Paseo). */
export const switchAccountRpc = defineRpc({
  name: "account.switch",
  input: z.object({ tool: SwitchTool, email: z.string().min(3).max(320) }),
  output: z.object({ ok: z.boolean(), reason: z.string().optional(), email: z.string().optional() }),
});
