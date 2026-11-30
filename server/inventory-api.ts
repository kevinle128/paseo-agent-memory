import { z } from "zod";
import { HTTP_TIMEOUT_MS } from "../shared/constants";
import {
  InventoryErrorCode,
  InventoryHarnessId,
  InventorySource,
  type LocalInventoryRow,
} from "../shared/inventory";
import { buildReplacePayload, type ScannedSkill } from "./skill-scanner";

/** Fixed text only: a key, header, path, or file body never reaches an error or a log. */
export class InventoryApiError extends Error {
  constructor(readonly kind: InventoryErrorCode) {
    super(`inventory api ${kind}`);
    this.name = "InventoryApiError";
  }
}

/** The Panel has no usage-list route yet. The message is fixed and carries no request data. */
export class UsageListUnsupported extends Error {
  constructor() {
    super("usage list unsupported");
    this.name = "UsageListUnsupported";
  }
}

export interface InventoryApiOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  signal: AbortSignal;
}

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
  created_at_ms: z.number(),
  updated_at_ms: z.number(),
});
export type TeamCatalogItemSummary = z.infer<typeof TeamCatalogItemSummary>;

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
});
export type UsageEvent = z.infer<typeof UsageEvent>;

function kindFor(status: number, json: unknown): InventoryErrorCode | "ok" {
  const parsed = Envelope.safeParse(json);
  const code = parsed.success ? parsed.data.code : undefined;
  if (status === 401 || code === 401) return "auth_failed";
  if (status >= 500 || (code !== undefined && code >= 50_000)) return "server_unavailable";
  if (status === 200 && code === 0) return "ok";
  return "bad_response";
}

export function createInventoryApi(opts: InventoryApiOptions) {
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? HTTP_TIMEOUT_MS;

  async function send(
    route: string,
    url: string,
    instanceId: string,
    key: string,
    body: unknown,
  ): Promise<{ status: number; json: unknown }> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    const timer = setTimeout(abort, timeoutMs);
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
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      let json: unknown;
      try {
        json = await response.json();
      } catch {
        json = undefined;
      }
      if (controller.signal.aborted) throw new InventoryApiError("network");
      return { status: response.status, json };
    } catch (error) {
      if (error instanceof InventoryApiError) throw error;
      console.error(`${route} failed (network)`);
      throw new InventoryApiError("network");
    } finally {
      clearTimeout(timer);
      opts.signal.removeEventListener("abort", abort);
    }
  }

  function interpret(route: string, status: number, json: unknown): z.infer<typeof Envelope> | never {
    const kind = kindFor(status, json);
    if (kind !== "ok") {
      console.error(`${route} failed (${kind})`);
      throw new InventoryApiError(kind);
    }
    const parsed = Envelope.safeParse(json);
    if (!parsed.success) {
      console.error(`${route} failed (bad_response)`);
      throw new InventoryApiError("bad_response");
    }
    return parsed.data;
  }

  return {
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
      );
      const envelope = interpret("team-catalog/get", status, json);
      const parsed = TeamCatalogPackage.safeParse(envelope.data);
      if (!parsed.success) {
        console.error("team-catalog/get failed (bad_response)");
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

    async recordUsage(origin: string, instanceId: string, key: string, events: readonly UsageEvent[]): Promise<void> {
      const body = { user_key: key, events: events.map((event) => UsageEvent.parse(event)) };
      const { status, json } = await send(
        "usage/record",
        `${origin}/api/v1/skill/usage/record`,
        instanceId,
        key,
        body,
      );
      interpret("usage/record", status, json);
    },
  };
}

export type InventoryApi = ReturnType<typeof createInventoryApi>;

/** Rows the screen may keep. Callers still apply the relative-path allowlist. */
export type InventoryListRow = LocalInventoryRow;
