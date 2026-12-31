import { setImmediate } from "node:timers/promises";
import { z } from "zod";
import { HTTP_TIMEOUT_MS } from "../shared/constants";
import { PUBLISH_STEP_TIMEOUT_MS, PUBLISH_UPSERT_TIMEOUT_MS } from "../shared/publish";
import {
  InventoryErrorCode,
  InventoryHarnessId,
  InventorySource,
  type LocalInventoryRow,
} from "../shared/inventory";
import { SkillCopyRow, TeamSkill } from "../shared/skill-copies";
import { ImprovementRow, SyncedItem, type SyncedAction, type SyncedActionRefusal } from "../shared/skill-synced";
import { SYNC_SEND_TIMEOUT_MS, SyncAnswer } from "../shared/skill-sync";
import { buildReplacePayload, type ScannedSkill } from "./skill-scanner";

/** Fixed text only: a key, header, path, or file body never reaches an error or a log. */
export class InventoryApiError extends Error {
  /**
   * `not_found`: Core answered 404 with a code 40401 (a version or a request that does not exist).
   * `timeout`: the timer of the route ended a `network` failure.
   */
  constructor(
    readonly kind: InventoryErrorCode,
    readonly detail?: "not_found" | "timeout",
  ) {
    super(`inventory api ${kind}`);
    this.name = "InventoryApiError";
  }
}

export type SkillCopyFailure =
  | "unsupported"
  | "not_found"
  | "state_invalid"
  | "too_large"
  | "rejected"
  | "auth_failed"
  | "unavailable";

/** A skill copy call that did not succeed. The reason is a fixed word: no request data is in it. */
export class SkillCopyApiError extends Error {
  constructor(readonly reason: SkillCopyFailure) {
    super(`skill copy api ${reason}`);
    this.name = "SkillCopyApiError";
  }
}

/** The body decides first: the Panel hands a Core business code on as HTTP 502 unless it is 400-599. */
function skillCopyFailure(status: number, json: unknown): SkillCopyFailure | null {
  const envelope = Envelope.safeParse(json);
  const code = envelope.success ? envelope.data.code : undefined;
  if (status === 200 && code === 0) return null;
  if (status === 401 || code === 401) return "auth_failed";
  if (code === 40_401) return "not_found";
  if (code === 40_902) return "state_invalid";
  if (status === 413 || code === 41_301) return "too_large";
  // An unknown route (an older Panel or Core), or a store that keeps no copies.
  if (status === 404 || code === 404 || code === 50_301) return "unsupported";
  if (code === 40_001) return "rejected";
  return "unavailable";
}

/** The Panel has no usage-list route yet. The message is fixed and carries no request data. */
export class UsageListUnsupported extends Error {
  constructor() {
    super("usage list unsupported");
    this.name = "UsageListUnsupported";
  }
}

export type CatalogRequestFailure =
  | "request_stale"
  | "request_limit"
  | "request_not_pending"
  | "request_forbidden"
  | "member_required"
  | "server_outdated"
  | "too_large"
  | "rejected";

/** Core refused a team plugin request call. The reason is a fixed word: no request data is in it. */
export class CatalogRequestRefused extends Error {
  constructor(readonly reason: CatalogRequestFailure) {
    super(`catalog request refused ${reason}`);
    this.name = "CatalogRequestRefused";
  }
}

/** The server does not hold every part of an upload. `missing` is null when the upload must start again. */
export class CatalogUploadIncomplete extends Error {
  constructor(readonly missing: readonly number[] | null) {
    super("catalog upload incomplete");
    this.name = "CatalogUploadIncomplete";
  }
}

export interface InventoryApiOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  signal: AbortSignal;
}

/** Most requests Core returns per list: the admin queue badge counts what it holds. */
const REQUEST_LIST_LIMIT = 200;

const Envelope = z.object({
  code: z.number(),
  data: z.unknown().optional(),
});

export const TeamCatalogItemSummary = z.object({
  item_id: z.string(),
  team_id: z.string(),
  kind: z.enum(["skill", "plugin"]),
  name: z.string(),
  description: z.string(),
  version: z.number(),
  content_hash: z.string().regex(/^[0-9a-f]{64}$/i),
  file_count: z.number(),
  total_bytes: z.number(),
  updated_by: z.string(),
  /** The admin who approved the request behind this version; absent on a server without version history. */
  approved_by: z.string().nullable().optional(),
  /** The note of the request behind this version. */
  note: z.string().optional(),
  created_at_ms: z.number(),
  updated_at_ms: z.number(),
});
export type TeamCatalogItemSummary = z.infer<typeof TeamCatalogItemSummary>;

const TeamListPage = z.object({
  items: z.array(z.object({ team_id: z.string().min(1), name: z.string(), status: z.string().optional() }).loose()),
});

/** A member's package in the request queue. Core also sends the staged file list on `get`, which is not read here. */
export const TeamCatalogRequestSummary = z
  .object({
    request_id: z.string(),
    team_id: z.string(),
    name: z.string(),
    description: z.string(),
    file_count: z.number(),
    total_bytes: z.number(),
    submitted_by: z.string(),
    submitted_at_ms: z.number(),
    status: z.enum(["pending", "approved", "rejected", "withdrawn", "stale", "expired"]),
    reject_reason: z.string().nullable().optional(),
    result_version: z.number().nullable().optional(),
    /** Absent on a server without version history. */
    base_version: z.number().optional(),
    content_hash: z.string().optional(),
    note: z.string().optional(),
    decided_by: z.string().nullable().optional(),
  })
  .loose();
export type TeamCatalogRequestSummary = z.infer<typeof TeamCatalogRequestSummary>;

export interface CatalogRequestInput {
  teamId: string;
  name: string;
  /** Left out when absent: Core then keeps the description of the plugin that is live. */
  description?: string;
  files: readonly { path: string; content: string; encoding: "utf-8" | "base64"; is_executable: boolean }[];
  /** The catalog version of the plugin the package was built on; 0 when it is new. */
  baseVersion: number;
  /** Why the package changed. Shown in the version history. */
  note?: string;
}

/** A package that was sent as parts of one zip: the request names them instead of the files. */
export interface CatalogZipRequestInput extends Omit<CatalogRequestInput, "files"> {
  zipUpload: CatalogZipUpload;
}

export interface CatalogZipUpload {
  uploadId: string;
  /** Number of parts. */
  total: number;
  /** Characters of the base64 text of the zip. */
  size: number;
  /** Of the zip bytes. */
  sha256: string;
}

/** One part of an upload. Without `data` the call only asks which parts the server holds. */
export interface CatalogUploadPart extends CatalogZipUpload {
  teamId: string;
  name: string;
  index: number;
  data?: string;
}

/** A package as the changes against a version the server has. */
export interface CatalogChangesInput extends Pick<CatalogRequestInput, "teamId" | "name" | "description" | "baseVersion" | "note"> {
  /** Catalog hash of the full package the member has: the package the server builds must have the same one. */
  contentHash: string;
  /** Every added or changed file. */
  files: CatalogRequestInput["files"];
  /** Paths of the base version that the package does not have. */
  deleted: readonly string[];
}

export const TeamCatalogFile = z.object({
  path: z.string(),
  content: z.string(),
  encoding: z.literal("base64"),
  size_bytes: z.number(),
  is_executable: z.boolean(),
});
export type TeamCatalogFile = z.infer<typeof TeamCatalogFile>;

export const TeamCatalogPackage = z.object({
  item: TeamCatalogItemSummary,
  files: z.array(TeamCatalogFile),
});
export type TeamCatalogPackage = z.infer<typeof TeamCatalogPackage>;

/** One version of a team plugin as Core kept it. `changes` is null when Core does not know what changed. */
export const TeamCatalogVersion = z.object({
  version: z.number(),
  content_hash: z.string().regex(/^[0-9a-f]{64}$/i),
  file_count: z.number(),
  total_bytes: z.number(),
  description: z.string(),
  note: z.string(),
  updated_by: z.string(),
  approved_by: z.string().nullable(),
  request_id: z.string().nullable(),
  changes: z.array(z.object({ path: z.string(), change: z.enum(["added", "modified", "deleted"]) })).nullable(),
  created_at_ms: z.number(),
});
export type TeamCatalogVersion = z.infer<typeof TeamCatalogVersion>;

export const TeamCatalogVersionPackage = z.object({ version: TeamCatalogVersion, files: z.array(TeamCatalogFile) });
export type TeamCatalogVersionPackage = z.infer<typeof TeamCatalogVersionPackage>;

/** A request with the files it staged. The files are empty once the request is no longer pending. */
export const TeamCatalogRequestPackage = z.object({ request: TeamCatalogRequestSummary, files: z.array(TeamCatalogFile) });
export type TeamCatalogRequestPackage = z.infer<typeof TeamCatalogRequestPackage>;

export const UsageEvent = z.object({
  event_id: z.string().optional(),
  machine_id: z.string(),
  harness: InventoryHarnessId,
  source: InventorySource,
  skill_name: z.string(),
  root_kind: z.string().optional(),
  relative_path: z.string().optional(),
  content_hash: z.string().optional(),
  used_at_ms: z.number().optional(),
  /** The team of the session, and the hash of the files that a sync of the used folder would send. */
  team_id: z.string().optional(),
  folder_hash: z.string().optional(),
});
export type UsageEvent = z.infer<typeof UsageEvent>;

/** The Panel routes of the task-session reporter, under `/api/v1/meta/`. */
export const TASK_SESSION_ROUTES = {
  upsert: "task/upsert",
  bind: "session/bind",
  update: "session/update",
} as const;

export interface TaskUpsertBody {
  task_id: string;
  /** The bare web origin of Plane: scheme and host with the port, no path. */
  plane_host: string;
  workspace_slug: string;
  source_type: "plane";
  source_key: string;
  source_url?: string;
  title: string;
}
export interface SessionBindBody {
  session_id: string;
  task_id: string;
}
export interface SessionUpdateBody {
  session_id: string;
  state?: "active" | "idle" | "completed";
  harness?: string;
  repo?: string | null;
  turns?: number;
  started_at?: string;
  ended_at?: string | null;
}

export type TaskSessionFailure = "auth_failed" | "missing_session" | "missing_task" | "server_outdated" | "refused" | "server_unavailable" | "network";
/** The outcome of one task-session call. `code` is the stable prefix of the Core message, never the message text. */
/** `teamId`: of a bind or an update, the team of the task that the session is bound to. */
export type TaskSessionResult = { ok: true; teamId?: string } | { ok: false; kind: TaskSessionFailure; code?: string };

/** One `sync/send`: where the folder is, then either its files or why it cannot be sent. */
export type SyncSendBody = {
  team_id: string;
  machine_id: string;
  harness: string;
  root_kind: string;
  relative_path: string;
  git_remote?: string;
  repo_path?: string;
  marketplace?: string;
  plugin?: string;
  skill_path?: string;
} & (
  | { folder_hash: string; files: readonly { path: string; content: string; encoding: "utf-8" | "base64"; is_executable: boolean }[] }
  | { reason: string; reason_path?: string }
);

/**
 * `reported`: the server took the reason. `too_large` and `refused`: the server refuses this content. `failed`:
 * nothing is known, so the folder is tried again.
 */
export type SyncSendResult = "have" | "stopped" | "reported" | "too_large" | "refused" | "member_required" | "failed";

/**
 * The JSON of a send with files, packed one file at a time: a large folder must not hold the plugin process.
 * A Blob of Blobs copies nothing, and the request still states its length.
 */
async function packSend({ files, ...fields }: Record<string, unknown> & { files: readonly unknown[] }): Promise<Blob> {
  const parts: (string | Blob)[] = [JSON.stringify(fields).slice(0, -1), ',"files":['];
  for (const [index, file] of files.entries()) {
    await setImmediate();
    parts.push(new Blob([index > 0 ? "," : "", JSON.stringify(file)]));
  }
  parts.push("]}");
  return new Blob(parts);
}

function syncSendResult(status: number, json: unknown, hasFiles: boolean): SyncSendResult {
  const envelope = Envelope.safeParse(json);
  const code = envelope.success ? envelope.data.code : undefined;
  const data = (envelope.success ? envelope.data.data : undefined) as { answer?: unknown; error_code?: unknown } | null | undefined;
  if (status === 200 && code === 0) {
    if (!hasFiles) return "reported";
    return data?.answer === "have" || data?.answer === "stopped" ? data.answer : "failed";
  }
  // Every 40001 of this route depends on what was sent, so the same content gets the same answer.
  if (code === 40_001) return "refused";
  if (data?.error_code === "SKILL_SYNC_MEMBER_REQUIRED") return "member_required";
  if (status === 413 || code === 413 || code === 41_301) return "too_large";
  return "failed";
}

const MetaEnvelope = z.object({ code: z.number().optional(), message: z.string().optional() }).loose();

/**
 * Classifies an answer of a Panel meta route. The body decides first: the Panel hands a Core business code on as HTTP
 * 502 unless the code is 400-599. Core writes `message` as `<error code>: <text>`; only the prefix is read.
 */
export function classifyMetaResult(status: number, json: unknown): TaskSessionResult {
  const envelope = MetaEnvelope.safeParse(json);
  const code = envelope.success ? envelope.data.code : undefined;
  const message = envelope.success ? envelope.data.message : undefined;
  const prefix = message === undefined ? undefined : /^([a-z_]+):/.exec(message)?.[1];
  if (status === 200 && code === 0) return { ok: true };
  if (status === 401 || code === 401) return { ok: false, kind: "auth_failed" };
  if (prefix === "session_not_found") return { ok: false, kind: "missing_session", code: prefix };
  if (prefix === "task_not_found") return { ok: false, kind: "missing_task", code: prefix };
  if (status === 404 || code === 404 || message === "UNKNOWN_META_ACTION") return { ok: false, kind: "server_outdated" };
  const refusal = (): TaskSessionResult => ({ ok: false, kind: "refused", ...(prefix ? { code: prefix } : {}) });
  if (code !== undefined) {
    if (code >= 50_000 || (code >= 500 && code <= 599)) return { ok: false, kind: "server_unavailable" };
    if ((code >= 400 && code <= 499) || (code >= 40_000 && code < 50_000)) return refusal();
  }
  if (status >= 500) return { ok: false, kind: "server_unavailable" };
  if (status >= 400) return refusal();
  return { ok: false, kind: "server_unavailable" };
}

function isCode(json: unknown, code: number): boolean {
  const parsed = Envelope.safeParse(json);
  return parsed.success && parsed.data.code === code;
}

function kindFor(status: number, json: unknown): InventoryErrorCode | "ok" {
  const parsed = Envelope.safeParse(json);
  const code = parsed.success ? parsed.data.code : undefined;
  if (status === 401 || code === 401) return "auth_failed";
  if (status >= 500 || (code !== undefined && code >= 50_000)) return "server_unavailable";
  if (status === 200 && code === 0) return "ok";
  return "bad_response";
}

/** Core's stable `data.error_code` of a request call, as the reason the caller reports. */
const REQUEST_ERROR_CODES: Record<string, CatalogRequestFailure> = {
  TEAM_CATALOG_REQUEST_STALE: "request_stale",
  TEAM_CATALOG_REQUEST_LIMIT: "request_limit",
  TEAM_CATALOG_REQUEST_NOT_PENDING: "request_not_pending",
  // A request that was purged is as closed as one that was decided.
  TEAM_CATALOG_REQUEST_NOT_FOUND: "request_not_pending",
  TEAM_CATALOG_REQUEST_FORBIDDEN: "request_forbidden",
  TEAM_CATALOG_ADMIN_REQUIRED: "request_forbidden",
  TEAM_CATALOG_MEMBER_REQUIRED: "member_required",
};

/**
 * Why Core refused a request call, or null when the answer is not a refusal (a success, a sign-in problem, an
 * outage). The Panel hands Core errors on as HTTP 502, so the body decides, never the status alone. The same
 * numeric code carries several meanings (40301, 40901, 40401), so `data.error_code` is read first.
 */
function requestRefusal(status: number, json: unknown): CatalogRequestFailure | null {
  const envelope = Envelope.safeParse(json);
  const code = envelope.success ? envelope.data.code : undefined;
  if (status === 401 || code === 401) return null;
  const data = envelope.success ? envelope.data.data : undefined;
  const errorCode = data && typeof data === "object" ? (data as { error_code?: unknown }).error_code : undefined;
  if (typeof errorCode === "string" && REQUEST_ERROR_CODES[errorCode]) return REQUEST_ERROR_CODES[errorCode]!;
  // An unknown route: an older Panel or Core has no request API.
  if (status === 404 || code === 404) return "server_outdated";
  if (status === 413 || code === 41_301) return "too_large";
  if ((status >= 400 && status < 500) || (code !== undefined && code >= 40_000 && code < 50_000)) return "rejected";
  return null;
}

const UploadRefusal = z.object({
  data: z.object({
    error_code: z.literal("TEAM_CATALOG_UPLOAD_PARTS_MISSING"),
    missing: z.array(z.number().int().nonnegative()).min(1).optional(),
  }),
});

/** A refusal that names no missing part asks for a new start. */
function uploadIncomplete(json: unknown): CatalogUploadIncomplete | null {
  const parsed = UploadRefusal.safeParse(json);
  return parsed.success ? new CatalogUploadIncomplete(parsed.data.data.missing ?? null) : null;
}

function rowOf(data: unknown): SkillCopyRow {
  const parsed = SkillCopyRow.safeParse(data);
  if (!parsed.success) throw new SkillCopyApiError("unavailable");
  return parsed.data;
}

const TeamMemberPage = z.object({
  items: z.array(z.object({ user_id: z.string().min(1), username: z.string(), role: z.string() }).loose()),
});
/** The largest page Core gives. A shorter page is the last one. */
const MEMBER_PAGE = 100;

/** Core's stable `data.error_code` of an admin action on a synced copy. */
const SYNC_ACTION_ERRORS: Record<string, SyncedActionRefusal> = {
  SKILL_SYNC_ADMIN_REQUIRED: "not_admin",
  SKILL_SYNC_SHARED_COPY: "shared_copy",
  SKILL_SYNC_NOT_FOUND: "not_found",
  SKILL_SYNC_NOT_A_COPY: "not_a_copy",
};

/** What a success of an admin action on a synced copy holds. */
const SYNC_ACTION_DATA = { "sync/stop": z.object({}), "sync/allow": z.object({ folders: z.number() }) };

/** A row this build cannot read is left out, so one newer field value does not stop the others. */
function rowsOf<T>(data: unknown, schema: z.ZodType<T>): T[] {
  const page = z.object({ items: z.array(z.unknown()) }).safeParse(data);
  if (!page.success) throw new SkillCopyApiError("unavailable");
  return page.data.items.flatMap((item) => {
    const row = schema.safeParse(item);
    return row.success ? [row.data] : [];
  });
}

/** What the compare reads of a version: SKILL.md, and the paths of the other files. */
const SyncedVersion = z.object({ content: z.string(), manifest: z.array(z.object({ path: z.string(), is_executable: z.boolean() })) });
const SyncedFileContent = z.object({ content: z.string(), encoding: z.literal("base64") });
/**
 * `folder_hash` is null for a version that no sync and no merge made; an older server sends none of the last three. A
 * value of another shape counts as none, so that it does not stop the read of the versions.
 */
const SyncedVersions = z.object({
  items: z.array(
    z.object({
      version: z.number(),
      created_at_ms: z.number(),
      folder_hash: z.string().nullish().catch(null),
      change_source: z.string().nullish().catch(null),
      change_summary: z.array(z.string()).nullish().catch(null),
    }),
  ),
});
export type SyncedVersionRow = z.infer<typeof SyncedVersions>["items"][number];
/** The largest page that Core gives. */
const VERSION_PAGE = 1000;
const SyncedMerged = z.object({ version: z.number() });

/**
 * True when the answer says that the request was turned down, so nothing was written: a client error code of Core, or
 * a client error status with no code of Core (a body that the HTTP layer did not take).
 */
function isRefusal(status: number, code: number | undefined): boolean {
  if (code !== undefined) return (code >= 400 && code < 500) || (code >= 40_000 && code < 50_000);
  return status >= 400 && status < 500;
}

export function createInventoryApi(opts: InventoryApiOptions) {
  const doFetch = opts.fetch ?? fetch;

  async function send(
    route: string,
    url: string,
    instanceId: string,
    key: string,
    body: unknown,
    routeTimeoutMs?: number,
  ): Promise<{ status: number; json: unknown }> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    let timedOut = false;
    const failure = () => new InventoryApiError("network", timedOut ? "timeout" : undefined);
    // An injected timeout still wins, so a test can shorten every route.
    const timer = setTimeout(() => {
      timedOut = true;
      abort();
    }, opts.timeoutMs ?? routeTimeoutMs ?? HTTP_TIMEOUT_MS);
    if (opts.signal.aborted) abort();
    else opts.signal.addEventListener("abort", abort, { once: true });
    try {
      const response = await doFetch(url, {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "x-tdai-service-id": instanceId,
          "x-tdai-user-key": key,
        },
        body: body instanceof Blob ? body : JSON.stringify(body),
        signal: controller.signal,
      });
      let json: unknown;
      try {
        json = await response.json();
      } catch {
        json = undefined;
      }
      if (controller.signal.aborted) throw failure();
      return { status: response.status, json };
    } catch (error) {
      if (error instanceof InventoryApiError) throw error;
      console.error(`${route} failed (network)`);
      throw failure();
    } finally {
      clearTimeout(timer);
      opts.signal.removeEventListener("abort", abort);
    }
  }

  function interpret(route: string, status: number, json: unknown): z.infer<typeof Envelope> | never {
    const kind = kindFor(status, json);
    if (kind !== "ok") {
      console.error(`${route} failed (${kind})`);
      throw new InventoryApiError(kind, status === 404 && isCode(json, 40_401) ? "not_found" : undefined);
    }
    const parsed = Envelope.safeParse(json);
    if (!parsed.success) {
      console.error(`${route} failed (bad_response)`);
      throw new InventoryApiError("bad_response");
    }
    return parsed.data;
  }

  /** One request call: a refusal of Core becomes `CatalogRequestRefused`, anything else follows `interpret`. */
  async function requestCall(
    route: string,
    origin: string,
    instanceId: string,
    key: string,
    body: Record<string, unknown>,
    routeTimeoutMs?: number,
  ): Promise<z.infer<typeof Envelope>> {
    const { status, json } = await send(
      route,
      `${origin}/api/v1/skill/${route}`,
      instanceId,
      key,
      { user_key: key, ...body },
      routeTimeoutMs,
    );
    const incomplete = uploadIncomplete(json);
    if (incomplete) {
      console.error(`${route} failed (upload_incomplete)`);
      throw incomplete;
    }
    const refused = requestRefusal(status, json);
    if (refused) {
      console.error(`${route} failed (${refused})`);
      throw new CatalogRequestRefused(refused);
    }
    return interpret(route, status, json);
  }

  /** The answer of a route that stages a request. */
  function stagedRequest(route: string, data: unknown): { requestId: string; fileCount: number } {
    const parsed = z.object({ request: z.object({ request_id: z.string(), file_count: z.number() }).loose() }).safeParse(data);
    if (!parsed.success) {
      console.error(`${route} failed (bad_response)`);
      throw new InventoryApiError("bad_response");
    }
    return { requestId: parsed.data.request.request_id, fileCount: parsed.data.request.file_count };
  }

  /** One meta call. A network failure or a timeout is an outcome, not a throw. `data` is that of the answer. */
  async function metaRequest(route: string, origin: string, instanceId: string, key: string, body: unknown): Promise<{ result: TaskSessionResult; data?: unknown }> {
    try {
      const { status, json } = await send(route, `${origin}/api/v1/meta/${route}`, instanceId, key, body);
      const envelope = Envelope.safeParse(json);
      return { result: classifyMetaResult(status, json), data: envelope.success ? envelope.data.data : undefined };
    } catch {
      return { result: { ok: false, kind: "network" } };
    }
  }

  const metaCall = async (route: string, origin: string, instanceId: string, key: string, body: unknown): Promise<TaskSessionResult> =>
    (await metaRequest(route, origin, instanceId, key, body)).result;

  const TeamOf = z.object({ team_id: z.string().min(1).max(128) });

  /** A bind or update call: the reply is the session record, which names the team of the session. */
  async function sessionCall(route: string, origin: string, instanceId: string, key: string, body: unknown): Promise<TaskSessionResult> {
    const { result, data } = await metaRequest(route, origin, instanceId, key, body);
    const team = TeamOf.safeParse(data);
    return result.ok && team.success ? { ok: true, teamId: team.data.team_id } : result;
  }

  /** One skill copy call; returns the `data` of a success. */
  async function copyCall(
    route: string,
    origin: string,
    instanceId: string,
    key: string,
    body: Record<string, unknown>,
    routeTimeoutMs?: number,
  ): Promise<unknown> {
    let answer;
    try {
      answer = await send(route, `${origin}/api/v1/skill/${route}`, instanceId, key, { user_key: key, ...body }, routeTimeoutMs);
    } catch {
      throw new SkillCopyApiError("unavailable");
    }
    const failure = skillCopyFailure(answer.status, answer.json);
    if (failure) {
      console.error(`${route} failed (${failure})`);
      throw new SkillCopyApiError(failure);
    }
    return Envelope.parse(answer.json).data;
  }

  /** The `data` of a sync route, or the `error_code` of its refusal. The body decides, never the status. It never throws. */
  async function syncCall(
    route: string,
    origin: string,
    instanceId: string,
    key: string,
    body: Record<string, unknown>,
    routeTimeoutMs?: number,
  ): Promise<{ data: unknown } | { errorCode: unknown; refused: boolean }> {
    let answer;
    try {
      const request = { user_key: key, ...body };
      // A body with files is built from parts, so a large one is never one string.
      const packed = Array.isArray(body.files) ? await packSend(request as typeof request & { files: unknown[] }) : request;
      answer = await send(route, `${origin}/api/v1/skill/${route}`, instanceId, key, packed, routeTimeoutMs);
    } catch {
      return { errorCode: undefined, refused: false };
    }
    const envelope = Envelope.safeParse(answer.json);
    if (answer.status === 200 && envelope.success && envelope.data.code === 0) return { data: envelope.data.data };
    const data = (envelope.success ? envelope.data.data : undefined) as { error_code?: unknown } | null | undefined;
    console.error(`${route} failed (${typeof data?.error_code === "string" ? "refused" : kindFor(answer.status, answer.json)})`);
    return { errorCode: data?.error_code, refused: isRefusal(answer.status, envelope.success ? envelope.data.code : undefined) };
  }

  async function syncAction(route: "sync/stop" | "sync/allow", origin: string, instanceId: string, key: string, teamId: string, skillId: string): Promise<SyncedAction> {
    const result = await syncCall(route, origin, instanceId, key, { team_id: teamId, skill_id: skillId });
    if (!("data" in result)) return { ok: false, reason: SYNC_ACTION_ERRORS[String(result.errorCode)] ?? "failed" };
    if (SYNC_ACTION_DATA[route].safeParse(result.data).success) return { ok: true };
    console.error(`${route} failed (bad_response)`);
    return { ok: false, reason: "failed" };
  }

  /** The versions of a synced copy from the newest down to `downTo`, or null when they cannot be read. */
  async function readSyncedVersions(origin: string, instanceId: string, key: string, teamId: string, skillId: string, downTo = 1): Promise<SyncedVersionRow[] | null> {
    const rows: SyncedVersionRow[] = [];
    for (;;) {
      const pagination = { limit: VERSION_PAGE, offset: rows.length };
      const result = await syncCall("versions", origin, instanceId, key, { team_id: teamId, skill_id: skillId, pagination });
      if (!("data" in result)) return null;
      const page = SyncedVersions.safeParse(result.data);
      if (!page.success) {
        console.error("versions failed (bad_response)");
        return null;
      }
      rows.push(...page.data.items);
      // The total tells the end also when a page is shorter than asked.
      const total = z.object({ total: z.number() }).safeParse(result.data);
      const more = total.success ? rows.length < total.data.total : page.data.items.length === VERSION_PAGE;
      if (page.data.items.length === 0 || !more || page.data.items.at(-1)!.version <= downTo) return rows;
    }
  }

  return {
    readSyncedVersions,

    /**
     * Writes the merged files as one new version of a copy. `headMoved`: the copy has a newer version; `refused`: the
     * server turned it down; `unanswered`: no answer tells whether it was written.
     */
    async mergeSyncedSkill(
      origin: string,
      instanceId: string,
      key: string,
      body: {
        team_id: string;
        skill_id: string;
        expected_head_version: number;
        merged_from: [number, number];
        base_version: number;
        folder_hash: string;
        files: { path: string; content: string; encoding: "base64"; is_executable: boolean }[];
      },
    ): Promise<{ version: number } | { failed: "headMoved" | "refused" | "unanswered" }> {
      const result = await syncCall("sync/merge", origin, instanceId, key, body, SYNC_SEND_TIMEOUT_MS);
      if (!("data" in result)) return { failed: result.errorCode === "SKILL_SYNC_HEAD_MOVED" ? "headMoved" : result.refused ? "refused" : "unanswered" };
      const merged = SyncedMerged.safeParse(result.data);
      if (merged.success) return merged.data;
      console.error("sync/merge failed (bad_response)");
      return { failed: "unanswered" };
    },

    stopSkillSync: (origin: string, instanceId: string, key: string, teamId: string, skillId: string) => syncAction("sync/stop", origin, instanceId, key, teamId, skillId),
    allowSkillSync: (origin: string, instanceId: string, key: string, teamId: string, skillId: string) => syncAction("sync/allow", origin, instanceId, key, teamId, skillId),

    /** The synced copies of one person in one team. An item that this build cannot read is left out. */
    async listSyncedSkills(
      origin: string,
      instanceId: string,
      key: string,
      teamId: string,
      ownerUserId: string,
    ): Promise<{ items: SyncedItem[] } | { error: "refused" | "unavailable" }> {
      const result = await syncCall("sync/list", origin, instanceId, key, { team_id: teamId, owner_user_id: ownerUserId });
      if (!("data" in result)) return { error: result.errorCode === "SKILL_SYNC_READ_REFUSED" ? "refused" : "unavailable" };
      try {
        return { items: rowsOf(result.data, SyncedItem) };
      } catch {
        console.error("sync/list failed (bad_response)");
        return { error: "unavailable" };
      }
    },

    /**
     * The waiting suggestions for the copies of one person in one team, or null when they cannot be read. A server or
     * a Panel without the route has none. A row that this build cannot read is left out.
     */
    async listSkillImprovements(origin: string, instanceId: string, key: string, teamId: string, ownerUserId: string): Promise<ImprovementRow[] | null> {
      let answer;
      try {
        const body = { user_key: key, team_id: teamId, owner_user_id: ownerUserId };
        answer = await send("improvements/list", `${origin}/api/v1/skill/improvements/list`, instanceId, key, body);
      } catch {
        return null;
      }
      const envelope = Envelope.safeParse(answer.json);
      const code = envelope.success ? envelope.data.code : undefined;
      if (answer.status === 404 || code === 404) return [];
      try {
        if (answer.status === 200 && code === 0) return rowsOf(envelope.data!.data, ImprovementRow);
      } catch {
        // A success with no list of items.
      }
      console.error(`improvements/list failed (${code === 0 ? "bad_response" : kindFor(answer.status, answer.json)})`);
      return null;
    },

    /** Turns a waiting suggestion down, with the reason of the person; false when the server did not take it. */
    async rejectSkillImprovement(
      origin: string,
      instanceId: string,
      key: string,
      body: { team_id: string; proposal_id: string; user_id: string; reason: string },
    ): Promise<boolean> {
      return "data" in (await syncCall("proposals/reject", origin, instanceId, key, body));
    },

    /**
     * Every file of one version of a synced copy, or null when one cannot be read. Core keeps SKILL.md as the `content`
     * of the version and lists only the other files in its manifest.
     */
    async readSyncedFiles(
      origin: string,
      instanceId: string,
      key: string,
      teamId: string,
      skillId: string,
      version: number,
    ): Promise<{ path: string; bytes: Buffer; executable: boolean }[] | null> {
      const copy = { team_id: teamId, skill_id: skillId, version };
      const got = await syncCall("get", origin, instanceId, key, { ...copy, include_content: true, include_manifest: true });
      if (!("data" in got)) return null;
      const head = SyncedVersion.safeParse(got.data);
      if (!head.success) {
        console.error("get failed (bad_response)");
        return null;
      }
      const files = [{ path: "SKILL.md", bytes: Buffer.from(head.data.content, "utf8"), executable: false }];
      for (const { path, is_executable } of head.data.manifest) {
        const read = await syncCall("files/read", origin, instanceId, key, { ...copy, path, encoding: "base64" });
        if (!("data" in read)) return null;
        const file = SyncedFileContent.safeParse(read.data);
        if (!file.success) {
          console.error("files/read failed (bad_response)");
          return null;
        }
        files.push({ path, bytes: Buffer.from(file.data.content, "base64"), executable: is_executable });
      }
      return files;
    },

    /** When version 1 of a synced copy was made, or null when the versions cannot be read. */
    async readSyncedFirstAt(origin: string, instanceId: string, key: string, teamId: string, skillId: string): Promise<number | null> {
      const versions = await readSyncedVersions(origin, instanceId, key, teamId, skillId);
      return versions?.find((row) => row.version === 1)?.created_at_ms ?? null;
    },

    /** Every active member of a team, or null when they cannot be read. */
    async listTeamMembers(origin: string, instanceId: string, key: string, teamId: string): Promise<{ userId: string; username: string; role: string }[] | null> {
      const members: { userId: string; username: string; role: string }[] = [];
      for (;;) {
        const { result, data } = await metaRequest("team-member/list", origin, instanceId, key, { team_id: teamId, limit: MEMBER_PAGE, offset: members.length });
        const page = result.ok ? TeamMemberPage.safeParse(data) : undefined;
        if (!page?.success) {
          console.error(`team-member/list failed (${result.ok ? "bad_response" : result.kind})`);
          return null;
        }
        members.push(...page.data.items.map((row) => ({ userId: row.user_id, username: row.username, role: row.role })));
        if (page.data.items.length < MEMBER_PAGE) return members;
      }
    },

    async listTeamSkills(origin: string, instanceId: string, key: string): Promise<TeamSkill[]> {
      const data = await copyCall("team-skills/list", origin, instanceId, key, {});
      return rowsOf(data, TeamSkill);
    },

    async requestSkillCopy(origin: string, instanceId: string, key: string, inventoryId: number, machineId: string): Promise<SkillCopyRow> {
      return rowOf(await copyCall("skill-copy/request", origin, instanceId, key, { inventory_id: inventoryId, machine_id: machineId }));
    },

    async listSkillCopies(origin: string, instanceId: string, key: string, machineId: string): Promise<SkillCopyRow[]> {
      const data = await copyCall("skill-copy/list", origin, instanceId, key, { machine_id: machineId });
      return rowsOf(data, SkillCopyRow);
    },

    async sendSkillCopy(
      origin: string,
      instanceId: string,
      key: string,
      copyId: string,
      machineId: string,
      payload: { files: readonly unknown[] } | { reason: string },
    ): Promise<SkillCopyRow> {
      return rowOf(
        await copyCall("skill-copy/send", origin, instanceId, key, { copy_id: copyId, machine_id: machineId, ...payload }, PUBLISH_UPSERT_TIMEOUT_MS),
      );
    },

    async getSkillCopy(origin: string, instanceId: string, key: string, copyId: string, machineId: string): Promise<TeamCatalogFile[]> {
      const data = await copyCall("skill-copy/get", origin, instanceId, key, { copy_id: copyId, machine_id: machineId }, PUBLISH_UPSERT_TIMEOUT_MS);
      const parsed = z.object({ files: z.array(TeamCatalogFile) }).safeParse(data);
      if (!parsed.success) throw new SkillCopyApiError("unavailable");
      return parsed.data.files;
    },

    async closeSkillCopy(
      origin: string,
      instanceId: string,
      key: string,
      copyId: string,
      machineId: string,
      result: "installed" | "kept_existing" | "cancelled" | "failed",
      reason?: string,
    ): Promise<SkillCopyRow> {
      return rowOf(
        await copyCall("skill-copy/close", origin, instanceId, key, { copy_id: copyId, machine_id: machineId, result, ...(reason ? { reason } : {}) }),
      );
    },

    async replace(
      origin: string,
      instanceId: string,
      key: string,
      machineId: string,
      items: readonly ScannedSkill[],
    ): Promise<void> {
      const body = buildReplacePayload({ userKey: key, machineId, items });
      const { status, json } = await send(
        "inventory/replace",
        `${origin}/api/v1/skill/local-inventory/replace`,
        instanceId,
        key,
        body,
      );
      interpret("inventory/replace", status, json);
    },

    async list(
      origin: string,
      instanceId: string,
      key: string,
      machineId: string,
    ): Promise<unknown[]> {
      const { status, json } = await send(
        "inventory/list",
        `${origin}/api/v1/skill/local-inventory/list`,
        instanceId,
        key,
        { user_key: key, machine_id: machineId },
      );
      const envelope = interpret("inventory/list", status, json);
      const page = z.object({ items: z.array(z.unknown()) }).safeParse(envelope.data);
      if (!page.success) {
        console.error("inventory/list failed (bad_response)");
        throw new InventoryApiError("bad_response");
      }
      return page.data.items;
    },

    async listTeamCatalog(origin: string, instanceId: string, key: string): Promise<TeamCatalogItemSummary[]> {
      const { status, json } = await send(
        "team-catalog/list",
        `${origin}/api/v1/skill/team-catalog/list`,
        instanceId,
        key,
        { user_key: key },
      );
      const envelope = interpret("team-catalog/list", status, json);
      const page = z.object({ items: z.array(TeamCatalogItemSummary) }).safeParse(envelope.data);
      if (!page.success) {
        console.error("team-catalog/list failed (bad_response)");
        throw new InventoryApiError("bad_response");
      }
      return page.data.items;
    },

    /** The active teams of the user, with their ids. Used to pick the team an upload goes to. */
    async listTeams(
      origin: string,
      instanceId: string,
      key: string,
      userId: string,
    ): Promise<{ teamId: string; name: string }[]> {
      const { status, json } = await send(
        "team/list",
        `${origin}/api/v1/meta/team/list`,
        instanceId,
        key,
        { user_id: userId, limit: 100 },
      );
      const envelope = interpret("team/list", status, json);
      const page = TeamListPage.safeParse(envelope.data);
      if (!page.success) {
        console.error("team/list failed (bad_response)");
        throw new InventoryApiError("bad_response");
      }
      return page.data.items
        .filter((item) => item.status === undefined || item.status === "active")
        .map((item) => ({ teamId: item.team_id, name: item.name }));
    },

    /**
     * A member sends a plugin package to the admins of the team. Core builds the request from the same package rules
     * as an upsert and refuses it as stale when `baseVersion` is not the catalog version of the plugin.
     */
    async submitTeamCatalogRequest(
      origin: string,
      instanceId: string,
      key: string,
      input: CatalogRequestInput | CatalogZipRequestInput,
    ): Promise<{ requestId: string; fileCount: number }> {
      const zip = "zipUpload" in input ? input.zipUpload : null;
      const envelope = await requestCall(
        "team-catalog/request/submit",
        origin,
        instanceId,
        key,
        {
          team_id: input.teamId,
          kind: "plugin",
          name: input.name,
          ...(input.description !== undefined ? { description: input.description } : {}),
          base_version: input.baseVersion,
          ...(input.note ? { note: input.note } : {}),
          ...(zip
            ? { zip_upload: { upload_id: zip.uploadId, total: zip.total, size: zip.size, sha256: zip.sha256 } }
            : { files: (input as CatalogRequestInput).files }),
        },
        // With parts, the body is small and this call is one step of a hub flow.
        zip ? PUBLISH_STEP_TIMEOUT_MS : PUBLISH_UPSERT_TIMEOUT_MS,
      );
      return stagedRequest("team-catalog/request/submit", envelope.data);
    },

    /** Stores one part of an upload, or only asks for the parts held. A server without this action answers 404. */
    async putTeamCatalogUploadPart(origin: string, instanceId: string, key: string, part: CatalogUploadPart): Promise<{ have: number[] }> {
      const route = "team-catalog/request/upload-part";
      const envelope = await requestCall(
        route,
        origin,
        instanceId,
        key,
        {
          team_id: part.teamId,
          name: part.name,
          upload_id: part.uploadId,
          index: part.index,
          total: part.total,
          size: part.size,
          sha256: part.sha256,
          ...(part.data !== undefined ? { data: part.data } : {}),
        },
        // A probe is a small call: it keeps the default timer.
        part.data !== undefined ? PUBLISH_STEP_TIMEOUT_MS : undefined,
      );
      const parsed = z.object({ have: z.array(z.number().int().nonnegative()) }).safeParse(envelope.data);
      if (!parsed.success) {
        console.error(`${route} failed (bad_response)`);
        throw new InventoryApiError("bad_response");
      }
      return { have: parsed.data.have };
    },

    /**
     * The same request, sent as the changes against `baseVersion`: the server builds the full package from its own
     * copy of that version. A server without this action answers 404, which is `server_outdated`.
     */
    async submitTeamCatalogChanges(
      origin: string,
      instanceId: string,
      key: string,
      input: CatalogChangesInput,
    ): Promise<{ requestId: string; fileCount: number }> {
      const envelope = await requestCall(
        "team-catalog/request/submit-changes",
        origin,
        instanceId,
        key,
        {
          team_id: input.teamId,
          kind: "plugin",
          name: input.name,
          ...(input.description !== undefined ? { description: input.description } : {}),
          base_version: input.baseVersion,
          ...(input.note ? { note: input.note } : {}),
          content_hash: input.contentHash,
          files: input.files,
          deleted: input.deleted,
        },
        PUBLISH_UPSERT_TIMEOUT_MS,
      );
      return stagedRequest("team-catalog/request/submit-changes", envelope.data);
    },

    /** `review`: pending requests of the teams where the user is an admin. `mine`: the user's own, in any status. */
    async listTeamCatalogRequests(
      origin: string,
      instanceId: string,
      key: string,
    ): Promise<{ review: TeamCatalogRequestSummary[]; mine: TeamCatalogRequestSummary[] }> {
      const envelope = await requestCall("team-catalog/request/list", origin, instanceId, key, { limit: REQUEST_LIST_LIMIT });
      const page = z.object({ review: z.array(z.unknown()), mine: z.array(z.unknown()) }).safeParse(envelope.data);
      if (!page.success) {
        console.error("team-catalog/request/list failed (bad_response)");
        throw new InventoryApiError("bad_response");
      }
      // One malformed row must not hide the others.
      const rows = (items: unknown[]) => items.flatMap((item) => {
        const row = TeamCatalogRequestSummary.safeParse(item);
        return row.success ? [row.data] : [];
      });
      return { review: rows(page.data.review), mine: rows(page.data.mine) };
    },

    /** Approve or reject (a team admin), or withdraw (the submitter). A reason is sent with a rejection only. */
    async actOnTeamCatalogRequest(
      origin: string,
      instanceId: string,
      key: string,
      input: { action: "approve" | "reject" | "withdraw"; requestId: string; reason?: string },
    ): Promise<void> {
      const reason = input.action === "reject" && input.reason ? { reason: input.reason } : {};
      await requestCall(
        `team-catalog/request/${input.action}`,
        origin,
        instanceId,
        key,
        { request_id: input.requestId, ...reason },
        input.action === "approve" ? PUBLISH_UPSERT_TIMEOUT_MS : undefined,
      );
    },

    async getTeamCatalogItem(
      origin: string,
      instanceId: string,
      key: string,
      input: { teamId: string; kind: "skill" | "plugin"; name: string },
    ): Promise<TeamCatalogPackage> {
      const { status, json } = await send(
        "team-catalog/get",
        `${origin}/api/v1/skill/team-catalog/get`,
        instanceId,
        key,
        { user_key: key, team_id: input.teamId, kind: input.kind, name: input.name },
        PUBLISH_UPSERT_TIMEOUT_MS,
      );
      const envelope = interpret("team-catalog/get", status, json);
      const parsed = TeamCatalogPackage.safeParse(envelope.data);
      if (!parsed.success) {
        console.error("team-catalog/get failed (bad_response)");
        throw new InventoryApiError("bad_response");
      }
      return parsed.data;
    },

    /** The versions of one team plugin, newest first. Any active member of the team may read them. */
    async listTeamCatalogVersions(
      origin: string,
      instanceId: string,
      key: string,
      input: { teamId: string; name: string },
    ): Promise<TeamCatalogVersion[]> {
      const { status, json } = await send(
        "team-catalog/history/list",
        `${origin}/api/v1/skill/team-catalog/history/list`,
        instanceId,
        key,
        { user_key: key, team_id: input.teamId, kind: "plugin", name: input.name },
      );
      const envelope = interpret("team-catalog/history/list", status, json);
      const parsed = z.object({ versions: z.array(TeamCatalogVersion) }).safeParse(envelope.data);
      if (!parsed.success) {
        console.error("team-catalog/history/list failed (bad_response)");
        throw new InventoryApiError("bad_response");
      }
      return parsed.data.versions;
    },

    /** One version of a team plugin with its files. A version never changes once written. */
    async getTeamCatalogVersion(
      origin: string,
      instanceId: string,
      key: string,
      input: { teamId: string; name: string; version: number },
    ): Promise<TeamCatalogVersionPackage> {
      const { status, json } = await send(
        "team-catalog/history/get",
        `${origin}/api/v1/skill/team-catalog/history/get`,
        instanceId,
        key,
        { user_key: key, team_id: input.teamId, kind: "plugin", name: input.name, version: input.version },
        PUBLISH_UPSERT_TIMEOUT_MS,
      );
      const envelope = interpret("team-catalog/history/get", status, json);
      const parsed = TeamCatalogVersionPackage.safeParse(envelope.data);
      if (!parsed.success) {
        console.error("team-catalog/history/get failed (bad_response)");
        throw new InventoryApiError("bad_response");
      }
      return parsed.data;
    },

    /** One request with its staged files. The submitter and the admins of the team may read it. */
    async getTeamCatalogRequest(
      origin: string,
      instanceId: string,
      key: string,
      requestId: string,
    ): Promise<TeamCatalogRequestPackage> {
      const envelope = await requestCall(
        "team-catalog/request/get",
        origin,
        instanceId,
        key,
        { request_id: requestId },
        PUBLISH_UPSERT_TIMEOUT_MS,
      );
      const parsed = TeamCatalogRequestPackage.safeParse(envelope.data);
      if (!parsed.success) {
        console.error("team-catalog/request/get failed (bad_response)");
        throw new InventoryApiError("bad_response");
      }
      return parsed.data;
    },

    async listUsage(origin: string, instanceId: string, key: string): Promise<unknown[]> {
      const { status, json } = await send(
        "usage/list",
        `${origin}/api/v1/skill/usage/list`,
        instanceId,
        key,
        { user_key: key },
      );
      const envelope = Envelope.safeParse(json);
      if (status === 404 || (envelope.success && envelope.data.code === 404)) {
        console.error("usage/list failed (unsupported)");
        throw new UsageListUnsupported();
      }
      const parsed = interpret("usage/list", status, json);
      if (Array.isArray(parsed.data)) return parsed.data;
      const page = z.object({ items: z.array(z.unknown()) }).safeParse(parsed.data);
      if (!page.success) {
        console.error("usage/list failed (bad_response)");
        throw new InventoryApiError("bad_response");
      }
      return page.data.items;
    },

    /** Creates or updates the Plane task of a pane in Agent-Memory. It never throws: the outcome says what to do next. */
    upsertTask: (origin: string, instanceId: string, key: string, body: TaskUpsertBody) => metaCall(TASK_SESSION_ROUTES.upsert, origin, instanceId, key, body),
    /** Binds a Paseo agent, as a session, to its task. */
    bindSession: (origin: string, instanceId: string, key: string, body: SessionBindBody) => sessionCall(TASK_SESSION_ROUTES.bind, origin, instanceId, key, body),
    /** Sends the full snapshot of the session. */
    updateSession: (origin: string, instanceId: string, key: string, body: SessionUpdateBody) => sessionCall(TASK_SESSION_ROUTES.update, origin, instanceId, key, body),

    /** The team of the person's session default, or null when there is none or it cannot be read. */
    async sessionDefaultTeam(origin: string, instanceId: string, key: string, userId: string): Promise<string | null> {
      const { result, data } = await metaRequest("user-session-default/get", origin, instanceId, key, { user_id: userId });
      if (!result.ok) {
        console.error(`user-session-default/get failed (${result.kind})`);
        return null;
      }
      const team = TeamOf.safeParse(data);
      return team.success ? team.data.team_id : null;
    },

    /** Sends one used folder, or why it cannot be sent. It never throws. */
    async sendSyncedSkill(origin: string, instanceId: string, key: string, body: SyncSendBody): Promise<SyncSendResult> {
      let answer;
      try {
        const request = { user_key: key, ...body };
        const packed = "files" in request ? await packSend(request) : request;
        answer = await send("sync/send", `${origin}/api/v1/skill/sync/send`, instanceId, key, packed, SYNC_SEND_TIMEOUT_MS);
      } catch {
        return "failed";
      }
      const result = syncSendResult(answer.status, answer.json, "files" in body);
      if (result !== "have" && result !== "stopped" && result !== "reported") console.error(`sync/send failed (${result})`);
      return result;
    },

    /**
     * Returns one answer for each event that names a team, in event order, or null when the server gave none that
     * can be read (an older server).
     */
    async recordUsage(origin: string, instanceId: string, key: string, events: readonly UsageEvent[]): Promise<SyncAnswer[] | null> {
      const body = { user_key: key, events: events.map((event) => UsageEvent.parse(event)) };
      const { status, json } = await send(
        "usage/record",
        `${origin}/api/v1/skill/usage/record`,
        instanceId,
        key,
        body,
      );
      const { data } = interpret("usage/record", status, json);
      const answers = (data as { answers?: unknown } | null | undefined)?.answers;
      if (!Array.isArray(answers) || answers.length !== events.filter((event) => event.team_id !== undefined).length) return null;
      return answers.map((answer) => SyncAnswer.safeParse(answer).data ?? null);
    },
  };
}

export type InventoryApi = ReturnType<typeof createInventoryApi>;

/** Rows the screen may keep. Callers still apply the relative-path allowlist. */
export type InventoryListRow = LocalInventoryRow;
