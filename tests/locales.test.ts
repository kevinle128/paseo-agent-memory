import { describe, expect, it } from "vitest";
import en from "../client/locales/en.json";
import vi from "../client/locales/vi.json";

type Resource = { [key: string]: string | Resource };

function flatten(resource: Resource, prefix = ""): Map<string, string> {
  const result = new Map<string, string>();
  for (const [key, value] of Object.entries(resource)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") result.set(path, value);
    else for (const [nested, text] of flatten(value, path)) result.set(nested, text);
  }
  return result;
}

const placeholders = (text: string) =>
  [...text.matchAll(/{{\s*([^},\s]+)\s*}}/g)].map((match) => match[1]).sort();

describe("locale files", () => {
  const english = flatten(en);
  const vietnamese = flatten(vi);

  it("have the same keys", () => {
    expect([...vietnamese.keys()].sort()).toEqual([...english.keys()].sort());
  });

  it("have the same placeholders for every key", () => {
    for (const [key, text] of english) {
      expect(placeholders(vietnamese.get(key) ?? ""), key).toEqual(placeholders(text));
    }
  });

  it("have no empty strings", () => {
    for (const [key, text] of [...english, ...vietnamese]) {
      expect(text.trim(), key).not.toBe("");
    }
  });

  it("cover every reason and error code the daemon can report", async () => {
    const { SignedOutReason, ErrorCode } = await import("../shared/status");
    for (const reason of SignedOutReason.options) expect(english.has(`reasons.${reason}`)).toBe(true);
    for (const code of ErrorCode.options) expect(english.has(`errors.${code}`)).toBe(true);
  });

  it("cover every harness, state, error and removal result the account screen can show", async () => {
    const { HarnessId, HarnessState, HarnessErrorCode, SetupError, RemovalResult, SetupStep, HookFailureReason } =
      await import("../shared/harness");
    for (const id of HarnessId.options) expect(english.has(`harness.${id}`), id).toBe(true);
    for (const state of HarnessState.options) expect(english.has(`harnessState.${state}`), state).toBe(true);
    for (const code of HarnessErrorCode.options) expect(english.has(`harnessErrors.${code}`), code).toBe(true);
    for (const code of HarnessErrorCode.options) expect(english.has(`harnessFixes.${code}`), code).toBe(true);
    for (const step of SetupStep.options) expect(english.has(`setupSteps.${step}`), step).toBe(true);
    for (const reason of HookFailureReason.options) {
      expect(english.has(`hookReasons.${reason}`), reason).toBe(true);
      expect(english.has(`hookFixes.${reason}`), reason).toBe(true);
    }
    for (const code of SetupError.options) expect(english.has(`setupErrors.${code}`), code).toBe(true);
    for (const result of RemovalResult.options) expect(english.has(`removalResults.${result}`), result).toBe(true);
  });

  it("cover every inventory source and error the local skills screen can show", async () => {
    const { InventorySource, InventoryErrorCode } = await import("../shared/inventory");
    for (const source of InventorySource.options) expect(english.has(`inventorySources.${source}`), source).toBe(true);
    for (const code of InventoryErrorCode.options) expect(english.has(`inventoryErrors.${code}`), code).toBe(true);
  });

  it("covers every hub harness and usage outcome", async () => {
    const { InventoryHarnessId } = await import("../shared/inventory");
    const { HubUsageOutcome } = await import("../shared/skill-hub");
    for (const id of InventoryHarnessId.options) expect(english.has(`hub.harness.${id}`), id).toBe(true);
    for (const outcome of HubUsageOutcome.options) expect(english.has(`hub.outcome.${outcome}`), outcome).toBe(true);
  });

  it("cover every sync issue and publish error, and the texts of the plugin-only team catalog", async () => {
    const { HubSyncIssueCode } = await import("../shared/skill-hub");
    const { PublishErrorCode } = await import("../shared/publish");
    for (const code of HubSyncIssueCode.options) expect(english.has(`hub.issue.${code}`), code).toBe(true);
    for (const code of PublishErrorCode.options) expect(english.has(`publishErrors.${code}`), code).toBe(true);
    for (const key of [
      "hub.issue.replaced_local_copy",
      "hub.removalHeldNext",
      "hub.kpiTeamPlugins",
      "hub.pullFailed",
      "publishErrors.plugins_only",
      "publishErrors.team_copy_missing",
      "publishErrors.team_copy_outdated",
      "publishErrors.replace_not_confirmed",
      "publish.addToTeamPlugin",
      "publish.pluginLabel",
      "publish.noTeamPlugins",
      "publish.replaceSummary",
      "publish.replaceConfirm",
      "publish.otherCopy",
      "publish.useCopy",
      "publish.otherCopyManaged",
      "publish.personal.kept_pending",
      "publish.personal.kept_project",
    ]) {
      expect(english.has(key), key).toBe(true);
    }
    for (const key of ["hub.installPlugin", "hub.installingPlugin", "hub.uninstallPlugin", "hub.uninstallingPlugin", "hub.installFailed", "hub.uninstallFailed"]) {
      expect(english.has(key), key).toBe(true);
    }
    // The global Pull button and the backups it talked about are gone.
    for (const gone of ["hub.pull", "hub.pulling", "publish.personal.moved", "publish.personal.move_failed", "publish.personal.deleted", "publish.personal.delete_failed", "publish.adminNote", "publish.publish", "publish.doneTitle", "publish.afterTitle", "publishErrors.forbidden", "publishErrors.plugin_changed"]) expect(english.has(gone), gone).toBe(false);
    for (const [key, text] of english) expect(text, key).not.toMatch(/backups|Pull from server/);
    for (const [key, text] of vietnamese) expect(text, key).not.toMatch(/backups|Kéo từ server/);
    for (const gone of ["publish.kindLabel", "publish.kindSkill", "publish.publishToTeam"]) expect(english.has(gone), gone).toBe(false);
    expect(english.get("hub.teamLead")).not.toMatch(/skill/i);
    // Members can send requests now, so no text promises them "a later update", and the approvals tab is gone.
    for (const [key, text] of english) expect(text, key).not.toMatch(/later update|Requests from members/);
    for (const gone of ["hub.nav.review", "hub.reviewLead", "hub.reviewEmpty"]) expect(english.has(gone), gone).toBe(false);
  });

  it("name the one tab and its parts, and no tab the screen no longer has", () => {
    expect(vietnamese.get("hub.nav.manage")).toBe("Quản lý Skill");
    expect(vietnamese.get("hub.parts.skill")).toBe("Skill");
    expect(vietnamese.get("hub.parts.plugin")).toBe("Plugin");
    expect(vietnamese.get("hub.allSkills")).toBe("Quản lý Skill →");
    expect(vietnamese.get("hub.pluginOnlyTeam")).toBe("Phần này chỉ có plugin của team. Plugin bên ngoài không có ở đây.");
    for (const gone of ["hub.nav.skills", "hub.nav.team"]) expect(english.has(gone), gone).toBe(false);
    for (const [key, text] of english) expect(text, key).not.toMatch(/Team tab/);
    for (const [key, text] of vietnamese) expect(text, key).not.toMatch(/tab Team/);
  });

  it("cover every request status, request error and the texts a member and an admin read", async () => {
    const { HubRequestStatus, TeamRequestErrorCode } = await import("../shared/skill-hub");
    for (const status of HubRequestStatus.options) {
      expect(english.has(`hub.requests.status.${status === "approved" ? "approved" : status}`), status).toBe(true);
    }
    for (const code of TeamRequestErrorCode.options) expect(english.has(`requestErrors.${code}`), code).toBe(true);
    for (const key of [
      "hub.nav.teamWaiting",
      "hub.requests.queueTitle",
      "hub.requests.mineTitle",
      "hub.requests.approve",
      "hub.requests.reject",
      "hub.requests.rejectConfirm",
      "hub.requests.withdraw",
      "hub.requests.status.approvedPlain",
      "hub.requests.status.rejectedReason",
      "publish.memberNote",
      "publish.request",
      "publish.requestedTitle",
      "publish.requested",
      "publish.personal.kept_pending",
      "publishErrors.request_stale",
      "publishErrors.request_limit",
      "publishErrors.member_required",
      "publishErrors.server_outdated",
    ]) {
      expect(english.has(key), key).toBe(true);
    }
    expect(english.get("publish.requestedTitle")).toBe("Sent to the team admins for approval");
    expect(english.get("publishErrors.request_limit")).toContain("10");
  });

  it("say in both languages that a send which took too long changed nothing", () => {
    expect(english.get("changeErrors.timed_out")).toBe(
      "Sending took too long and stopped. Nothing changed for the team. Send again: if the first request arrived after all, the new one replaces it.",
    );
    expect(vietnamese.get("changeErrors.timed_out")).toBe(
      "Gửi mất quá lâu nên đã dừng. Team chưa có gì thay đổi. Hãy gửi lại: nếu rốt cuộc yêu cầu đầu tiên vẫn đến nơi, yêu cầu mới sẽ thay thế nó.",
    );
  });

  it("are accepted by the plugin translation runtime", async () => {
    // The client entry may need react-native; skip only this assertion when it cannot load in Node.
    let define: typeof import("@getpaseo/plugin/client").defineTranslations;
    try {
      ({ defineTranslations: define } = await import("@getpaseo/plugin/client"));
    } catch {
      return;
    }
    expect(() => define({ resources: { en, vi } })).not.toThrow();
  });
});
