import { homedir } from "node:os";
import { basename, dirname } from "node:path";
import { localSkillNameError } from "../shared/inventory";
import {
  PublishInput,
  PublishPreview,
  PublishPreviewInput,
  PublishResult,
  type PublishErrorCode,
  type PublishKind,
  type PublishSource,
} from "../shared/publish";
import { credentialMatchesOrigin } from "../shared/view";
import {
  CatalogWriteForbidden,
  CatalogWriteRejected,
  CatalogWriteTooLarge,
  InventoryApiError,
  type InventoryApi,
} from "./inventory-api";
import {
  PublishLocalError,
  collectPublishFiles,
  isValidManifestText,
  readPublishFiles,
  resolveSourceDir,
} from "./publish-local";
import type { ClaudePlugin } from "./claude-plugins";
import { MANIFEST_FILES } from "./local-tree";
import type { MachineSettings } from "./login-machine";
import type { LocatedSkill } from "./skill-scanner";
import type { Store } from "./store";

export interface SkillPublishDeps {
  store: Pick<Store, "readCredential">;
  readSettings(): Promise<MachineSettings>;
  api: Pick<InventoryApi, "listTeams" | "upsertTeamCatalog">;
  /** Every skill folder this machine can see, to find an installed skill by name. */
  locateSkills(): Promise<readonly LocatedSkill[]>;
  /** The plugins Claude Code installed. A `claudePlugin` source resolves only through this list. */
  claudePlugins?(): Promise<readonly ClaudePlugin[]>;
  now?: () => number;
  /** Shown as `~` in the folder the preview reports. */
  home?: () => string;
}

interface Session {
  origin: string;
  instanceId: string;
  key: string;
  userId: string;
}

class Refused extends Error {
  constructor(readonly code: PublishErrorCode) {
    super(`publish refused ${code}`);
  }
}

function hasSecret(value: string, secret: string): boolean {
  return secret.length > 0 && value.includes(secret);
}

function safeTeamId(value: string, secret: string): boolean {
  if (value.length < 1 || value.length > 128) return false;
  if (hasSecret(value, secret)) return false;
  if (/[\p{C}]/u.test(value) || value.includes("/") || value.includes("\\") || value.includes("..")) return false;
  return true;
}

function cleanTeamName(value: string, secret: string): string {
  if (hasSecret(value, secret)) return "";
  const cleaned = value.replace(/[\p{C}]/gu, "").slice(0, 128);
  return hasSecret(cleaned, secret) ? "" : cleaned;
}

function formatDisplayFolder(dir: string, rawHome: string): string {
  const base = rawHome.replace(/[\\/]+$/, "");
  if (!base) return dir;
  if (dir === base) return "~";
  if (dir.startsWith(`${base}/`) || dir.startsWith(`${base}\\`)) {
    return `~${dir.slice(base.length).replace(/\\/g, "/")}`;
  }
  return dir;
}

function codeFor(error: unknown): PublishErrorCode {
  if (error instanceof Refused || error instanceof PublishLocalError) return error.code;
  if (error instanceof CatalogWriteForbidden) return "forbidden";
  if (error instanceof CatalogWriteRejected) return "rejected";
  if (error instanceof CatalogWriteTooLarge) return "too_large";
  if (error instanceof InventoryApiError) return error.kind;
  console.error(`skill publish failed (${error instanceof Error ? error.name : "unknown"})`);
  return "bad_response";
}

export function createSkillPublish(deps: SkillPublishDeps) {
  const now = deps.now ?? Date.now;
  const home = deps.home ?? homedir;

  async function session(): Promise<Session> {
    let credential: Awaited<ReturnType<Store["readCredential"]>>;
    let settings: MachineSettings;
    try {
      [credential, settings] = await Promise.all([deps.store.readCredential(), deps.readSettings()]);
    } catch {
      throw new Refused("signed_out");
    }
    if (!credential || !settings.origin) throw new Refused("signed_out");
    if (!credentialMatchesOrigin(settings.origin, credential.origin)) throw new Refused("signed_out");
    if (!(Date.parse(credential.expiresAt) > now())) throw new Refused("signed_out");
    return { origin: settings.origin, instanceId: settings.instanceId, key: credential.key, userId: credential.account.userId };
  }

  /**
   * A typed path, the folder of an installed skill found by name, or the install folder of a Claude
   * plugin found by key. `name` is what the package is called unless the admin types another name.
   */
  async function resolveSource(source: PublishSource, kind: PublishKind): Promise<{ dir: string; name: string }> {
    if ("path" in source) {
      const dir = await resolveSourceDir(source.path);
      return { dir, name: basename(dir) };
    }
    if ("claudePlugin" in source) {
      // The key is only a lookup: the folder always comes from the installed list, never from the client.
      if (kind !== "plugin") throw new Refused("not_a_plugin");
      const plugin = (await (deps.claudePlugins?.() ?? [])).find((item) => item.key === source.claudePlugin);
      if (!plugin) throw new Refused("not_found");
      // The install folder is named after the version, so the package takes the plugin's name instead.
      return { dir: await resolveSourceDir(plugin.installReal), name: plugin.name };
    }
    const folders = new Set(
      (await deps.locateSkills())
        .filter((item) => item.skill.name === source.skillName && item.skill.source !== "third_party_plugin")
        .map((item) => dirname(item.fileReal)),
    );
    if (folders.size === 0) throw new Refused("not_found");
    // Two folders with the same name can hold different versions. The admin types the path of the right one.
    if (folders.size > 1) throw new Refused("ambiguous_skill");
    const dir = await resolveSourceDir([...folders][0]!);
    return { dir, name: basename(dir) };
  }

  async function listTeams(s: Session) {
    const raw = await deps.api.listTeams(s.origin, s.instanceId, s.key, s.userId);
    const teams = raw.flatMap((team) => {
      if (!safeTeamId(team.teamId, s.key)) return [];
      return [{ teamId: team.teamId, name: cleanTeamName(team.name, s.key) || team.teamId }];
    });
    if (teams.length === 0) throw new Refused("no_team");
    return teams;
  }

  async function preview(raw: unknown): Promise<PublishPreview> {
    const parsed = PublishPreviewInput.safeParse(raw);
    if (!parsed.success) return { state: "error", code: "bad_response" };
    try {
      const s = await session();
      const { dir, name: folder } = await resolveSource(parsed.data.source, parsed.data.kind);
      const files = await collectPublishFiles(dir, parsed.data.kind);
      const teams = await listTeams(s);
      const sent = files.filter((file) => !file.skipped);
      return PublishPreview.parse({
        state: "ok",
        folder: formatDisplayFolder(dir, home()),
        files: files.map((file) => ({ path: file.path, bytes: file.bytes, ...(file.skipped ? { skipped: file.skipped } : {}) })),
        sentBytes: sent.reduce((sum, file) => sum + file.bytes, 0),
        defaultName: localSkillNameError(folder) === null ? folder : "",
        teams,
      });
    } catch (error) {
      return { state: "error", code: codeFor(error) };
    }
  }

  async function publish(raw: unknown): Promise<PublishResult> {
    const parsed = PublishInput.safeParse(raw);
    if (!parsed.success) return { state: "error", code: "bad_response" };
    const input = parsed.data;
    try {
      if (localSkillNameError(input.name) !== null) throw new Refused("name_invalid");
      const s = await session();
      // The team must be one of the user's own teams; Core still decides whether the user may write to it.
      const teams = await listTeams(s);
      if (!teams.some((team) => team.teamId === input.teamId)) throw new Refused("team_unknown");
      const { dir } = await resolveSource(input.source, input.kind);
      const collected = await collectPublishFiles(dir, input.kind);
      // The folder may have changed since the admin looked at the list. A file that was not on the
      // list is never sent: the admin checks the files again instead.
      const reviewed = new Set(input.reviewedPaths);
      if (collected.some((file) => !file.skipped && !reviewed.has(file.path))) throw new Refused("changed");
      const included = new Set(input.includePaths);
      const kept = collected.map((file) => (!file.skipped && !included.has(file.path) ? { ...file, skipped: "system" as const } : file));
      // Unticking a file must not turn the folder into something that is no longer a skill or plugin.
      const checked = kept.filter((file) => !file.skipped);
      if (input.kind === "skill" && !checked.some((file) => file.path === "SKILL.md")) throw new Refused("not_a_skill");
      if (input.kind === "plugin" && !checked.some((file) => (MANIFEST_FILES as readonly string[]).includes(file.path))) throw new Refused("not_a_plugin");
      const files = await readPublishFiles(dir, kept);
      if (files.length === 0) throw new Refused(input.kind === "skill" ? "not_a_skill" : "not_a_plugin");
      if (input.kind === "skill") {
        const skillFile = files.find((file) => file.path === "SKILL.md");
        if (!skillFile || skillFile.content.length === 0) throw new Refused("not_a_skill");
      }
      if (input.kind === "plugin") {
        const manifestOk = files.some((file) => {
          if (!(MANIFEST_FILES as readonly string[]).includes(file.path)) return false;
          const text = file.encoding === "utf-8" ? file.content : Buffer.from(file.content, "base64").toString("utf8");
          return isValidManifestText(text);
        });
        if (!manifestOk) throw new Refused("not_a_plugin");
      }
      const result = await deps.api.upsertTeamCatalog(s.origin, s.instanceId, s.key, {
        teamId: input.teamId,
        kind: input.kind,
        name: input.name,
        description: input.description ?? "",
        files,
      });
      return PublishResult.parse({ state: "ok", ...result });
    } catch (error) {
      return { state: "error", code: codeFor(error) };
    }
  }

  return { preview, publish };
}
