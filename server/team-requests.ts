import { lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { localSkillNameError } from "../shared/inventory";
import { TeamRequestAct, type TeamRequestErrorCode, type TeamRequestResult } from "../shared/skill-hub";
import { credentialMatchesOrigin } from "../shared/view";
import { agentMemoryPluginsDir, type Paths } from "./harness-paths";
import { CatalogRequestRefused, InventoryApiError, type InventoryApi, type TeamCatalogRequestSummary } from "./inventory-api";
import { FILE_MANAGER_JUNK, isStrictlyInside, PYTHON_GENERATED } from "./local-tree";
import type { MachineSettings } from "./login-machine";
import { diffFolders, resolveSourceDir, walkPublishFiles } from "./publish-local";
import { deletePersonalCopy } from "./skill-publish";
import { optedInOf, type ManagedFile, type OptedInPlugin, type PendingUpload, type Store } from "./store";
import type { OptInChange } from "./team-catalog";

export interface TeamRequestsDeps {
  store: Pick<Store, "readCredential" | "readManaged">;
  readSettings(): Promise<MachineSettings>;
  api: Pick<InventoryApi, "actOnTeamCatalogRequest" | "listTeamCatalogRequests">;
  paths: Paths;
  /** Unqueued opt-in, for the sync slot that already holds the queue. */
  optIn(item: OptedInPlugin): Promise<OptInChange>;
  /** Unqueued edit of the pending upload records, for the sync slot. */
  changeUploads(change: (rows: readonly PendingUpload[]) => PendingUpload[]): Promise<void>;
  now?: () => number;
}

/** The requests of this account as the last list answered, between the two halves of one sync pass. */
export interface RequestRound {
  userId: string;
  approved: ReadonlyMap<string, TeamCatalogRequestSummary>;
}

export function errorFor(error: unknown): TeamRequestErrorCode {
  if (error instanceof CatalogRequestRefused) {
    switch (error.reason) {
      case "request_stale":
      case "request_not_pending":
      case "request_forbidden":
      case "member_required":
      case "server_outdated":
        return error.reason;
      default:
        return "rejected";
    }
  }
  if (error instanceof InventoryApiError) return error.kind;
  console.error(`team request failed (${error instanceof Error ? error.name : "unknown"})`);
  return "bad_response";
}

export function createTeamRequests(deps: TeamRequestsDeps) {
  const now = deps.now ?? Date.now;

  async function session(): Promise<{ origin: string; instanceId: string; key: string; userId: string } | null> {
    try {
      const [credential, settings] = await Promise.all([deps.store.readCredential(), deps.readSettings()]);
      if (!credential || !settings.origin) return null;
      if (!credentialMatchesOrigin(settings.origin, credential.origin)) return null;
      if (!(Date.parse(credential.expiresAt) > now())) return null;
      return { origin: settings.origin, instanceId: settings.instanceId, key: credential.key, userId: credential.account.userId };
    } catch {
      return null;
    }
  }

  /** An admin approves or rejects, or the submitter withdraws. Core decides who may. */
  async function act(raw: unknown): Promise<TeamRequestResult> {
    const parsed = TeamRequestAct.safeParse(raw);
    if (!parsed.success) return { state: "error", code: "bad_response" };
    const s = await session();
    if (!s) return { state: "error", code: "signed_out" };
    try {
      await deps.api.actOnTeamCatalogRequest(s.origin, s.instanceId, s.key, parsed.data);
      return { state: "ok" };
    } catch (error) {
      return { state: "error", code: errorFor(error) };
    }
  }

  /**
   * Both folders hold the same files, and the personal one holds nothing that a package would leave out. File-manager
   * junk and the files Python generates do not count.
   */
  async function sameAsInstalled(upload: PendingUpload & { personal: NonNullable<PendingUpload["personal"]> }): Promise<boolean> {
    try {
      // A link is not the folder itself: the member's entry must be a real folder.
      if (!(await lstat(upload.personal.dir)).isDirectory()) return false;
      const personal = await resolveSourceDir(upload.personal.dir);
      const pluginsRoot = await realpath(agentMemoryPluginsDir(deps.paths));
      const plugin = await resolveSourceDir(join(agentMemoryPluginsDir(deps.paths), upload.name));
      if (!isStrictlyInside(pluginsRoot, plugin)) return false;
      const skillsDir = join(plugin, "skills");
      const entry = (await readdir(skillsDir)).find((item) => item.toLowerCase() === upload.personal.skillName.toLowerCase());
      if (!entry) return false;
      const installed = await resolveSourceDir(join(skillsDir, entry));
      if (!isStrictlyInside(plugin, installed)) return false;
      // A secret, a link or a file that is too large was not sent, so deleting the folder would lose it. A file the
      // file manager adds to every folder is not worth keeping it for.
      const files = await walkPublishFiles(personal);
      if (files.some((file) => file.skipped && !FILE_MANAGER_JUNK.test(file.path) && !PYTHON_GENERATED.test(file.path)) || !files.some((file) => file.path === "SKILL.md")) return false;
      const diff = await diffFolders(installed, personal);
      return [...diff.added, ...diff.changed, ...diff.removed].every((path) => PYTHON_GENERATED.test(path));
    } catch {
      return false;
    }
  }

  /**
   * Before the sync. One list of the account's requests decides the records of this machine: a request that is closed
   * without an approval, or is gone, ends its record and keeps the user's folder. An approved request installs the
   * plugin here now (the sync that follows does it) when the record says it was held back. A list that fails changes
   * nothing, and the pass goes on.
   */
  async function settleBefore(): Promise<RequestRound | null> {
    const s = await session();
    if (!s) return null;
    const file = await deps.store.readManaged();
    const mine = (file?.pendingUploads ?? []).filter((upload) => upload.userId === s.userId);
    if (mine.length === 0) return null;
    let listed: TeamCatalogRequestSummary[];
    try {
      listed = (await deps.api.listTeamCatalogRequests(s.origin, s.instanceId, s.key)).mine;
    } catch (error) {
      console.error(`team request list failed (${error instanceof InventoryApiError ? error.kind : error instanceof CatalogRequestRefused ? error.reason : "unknown"})`);
      return null;
    }
    const byId = new Map(listed.map((request) => [request.request_id, request]));
    const approved = new Map<string, TeamCatalogRequestSummary>();
    const ended = new Set<string>();
    for (const upload of mine) {
      const request = byId.get(upload.requestId);
      if (request?.status === "pending") continue;
      if (request?.status !== "approved") {
        ended.add(upload.requestId);
        continue;
      }
      if (upload.optIn) {
        // `name_taken` ends it too: another team's plugin of this name holds the place.
        await deps.optIn({ teamId: upload.teamId, name: upload.name });
      }
      if (upload.personal) approved.set(upload.requestId, request);
      else ended.add(upload.requestId);
    }
    if (ended.size > 0) await deps.changeUploads((rows) => rows.filter((row) => !ended.has(row.requestId)));
    return approved.size > 0 ? { userId: s.userId, approved } : null;
  }

  /**
   * After the sync. The user's own folder of a skill added to a team plugin is deleted only when its request is
   * approved, the approved copy is installed here, and the folder is still what was sent. Anything else keeps it.
   */
  async function settleAfter(round: RequestRound | null): Promise<void> {
    if (!round) return;
    const file: ManagedFile | null = await deps.store.readManaged();
    if (!file) return;
    const asked = new Set(optedInOf(file, round.userId).map((row) => `${row.teamId}\0${row.name}`));
    const ended = new Set<string>();
    for (const upload of file.pendingUploads ?? []) {
      const request = round.approved.get(upload.requestId);
      if (upload.userId !== round.userId || !request || !upload.personal) continue;
      // The user took the plugin off this machine meanwhile: nothing is installed to take the folder's place.
      if (!asked.has(`${upload.teamId}\0${upload.name}`) || localSkillNameError(upload.name) !== null) {
        ended.add(upload.requestId);
        continue;
      }
      const installed = file.catalogItems.find((row) => row.kind === "plugin" && row.teamId === upload.teamId && row.name === upload.name);
      const version = request.result_version;
      // Not installed yet: the next pass tries again.
      if (!installed || typeof version !== "number" || installed.version < version) continue;
      ended.add(upload.requestId);
      if (!(await sameAsInstalled({ ...upload, personal: upload.personal }))) continue;
      await deletePersonalCopy(upload.personal.dir, deps.paths);
    }
    if (ended.size > 0) await deps.changeUploads((rows) => rows.filter((row) => !ended.has(row.requestId)));
  }

  // A request that cannot be settled must never stop the sync it runs beside: the next pass tries again.
  const guarded = async <T>(step: string, run: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      console.error(`team request ${step} failed (${error instanceof Error ? error.name : "unknown"})`);
      return fallback;
    }
  };

  return {
    act,
    beforeSync: () => guarded("before sync", settleBefore, null),
    afterSync: (round: RequestRound | null) => guarded("after sync", () => settleAfter(round), undefined),
  };
}

export type TeamRequests = ReturnType<typeof createTeamRequests>;
