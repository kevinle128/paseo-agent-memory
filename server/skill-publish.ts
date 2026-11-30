import { homedir } from "node:os";
import { basename, dirname } from "node:path";
import { localSkillNameError } from "../shared/inventory";
import {
  PublishInput,
  PublishPreview,
  PublishPreviewInput,
  PublishResult,
  type PublishErrorCode,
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
  readPublishFiles,
  resolveSourceDir,
} from "./publish-local";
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

  /** A typed path, or the folder of an installed skill found by name. */
  async function sourceDir(source: PublishSource): Promise<string> {
    if ("path" in source) return resolveSourceDir(source.path);
    const folders = new Set(
      (await deps.locateSkills())
        .filter((item) => item.skill.name === source.skillName && item.skill.source !== "third_party_plugin")
        .map((item) => dirname(item.fileReal)),
    );
    if (folders.size === 0) throw new Refused("not_found");
    // Two folders with the same name can hold different versions. The admin types the path of the right one.
    if (folders.size > 1) throw new Refused("ambiguous_skill");
    return resolveSourceDir([...folders][0]!);
  }

  async function listTeams(s: Session) {
    const teams = await deps.api.listTeams(s.origin, s.instanceId, s.key, s.userId);
    if (teams.length === 0) throw new Refused("no_team");
    return teams;
  }

  async function preview(raw: unknown): Promise<PublishPreview> {
    const parsed = PublishPreviewInput.safeParse(raw);
    if (!parsed.success) return { state: "error", code: "bad_response" };
    try {
      const s = await session();
      const dir = await sourceDir(parsed.data.source);
      const files = await collectPublishFiles(dir, parsed.data.kind);
      const teams = await listTeams(s);
      const folder = basename(dir);
      const sent = files.filter((file) => !file.skipped);
      const base = home();
      return PublishPreview.parse({
        state: "ok",
        folder: dir === base || dir.startsWith(`${base}/`) ? `~${dir.slice(base.length)}` : dir,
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
      const dir = await sourceDir(input.source);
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
