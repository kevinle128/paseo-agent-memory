import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { HarnessId } from "./harness";
import { LocalInventoryView } from "./inventory";
import { InstalledPlugins } from "./plugins";
import { PublishInput, PublishPreview, PublishPreviewInput, PublishResult } from "./publish";
import { SkillHubSnapshot } from "./skill-hub";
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
/** The team catalog pull and the link into each tool, without the workspace scan that Rescan runs. */
export const teamPullRpc = defineRpc({
  name: "team.pull",
  input: empty,
  output: z.object({ ok: z.boolean() }),
});
export const pluginsInstalledRpc = defineRpc({
  name: "plugins.installed",
  input: empty,
  output: InstalledPlugins,
});
