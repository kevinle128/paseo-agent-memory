import type { PluginHookContext, PluginHookPayload } from "@getpaseo/plugin/server";
import { z } from "zod";
import { canonicalOrigin } from "../shared/base-url";
import { credentialMatchesOrigin } from "../shared/view";
import type { InventoryApi, TaskSessionResult } from "./inventory-api";
import type { GitIdentity } from "./recall-source";
import { inventoryHarnessForProvider } from "./skill-usage";
import type { CredentialFile, Store, TaskSessionRecord } from "./store";
import { createWorkQueue } from "./work-queue";

export { classifyMetaResult } from "./inventory-api";

/** Waits before the retries after a network error or an outage; after the last one the sweep takes over. */
const RETRY_DELAYS_MS = [1_000, 5_000, 25_000];
const SWEEP_MS = 60_000;
const COMPLETED_KEEP_MS = 7 * 24 * 3_600_000;
const REFUSED_KEEP_MS = 30 * 24 * 3_600_000;
const LIST_PAGE_LIMIT = 200;
const LIST_MAX_PAGES = 50;
const WORKSPACE_NOT_MAPPED = "plane_workspace_not_mapped";

/** `metadata.plane` of a Paseo agent (written by the Plane plugin). Other keys are ignored. */
export const PlaneLink = z.object({
  host: z.string().min(1),
  workspace_slug: z.string().min(1),
  work_item_id: z.string().min(1),
  key: z.string().min(1),
  url: z.string().min(1),
  title: z.string(),
});
export type PlaneLink = z.infer<typeof PlaneLink>;

const HARNESS_LABELS = { claude: "Claude Code", codex: "Codex", cursor: "Cursor", agy: "Antigravity", omp: "omp" } as const;

/** The harness as the Plane card shows it: the display label, or the provider id when the provider is not known. */
export function sessionHarness(provider: string): string {
  const id = inventoryHarnessForProvider(provider);
  return id ? HARNESS_LABELS[id] : provider;
}

/** The repository as `owner/name` from a git remote: no scheme, host, user or `.git`. `null` when there is no remote. */
export function repoPath(remote: string | null | undefined): string | null {
  if (!remote) return null;
  const text = remote.trim();
  let path: string;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(text)) {
    // A URL remote: only the parsed path is kept, so user info, a query and a fragment never leave the machine.
    try {
      path = new URL(text).pathname;
    } catch {
      return null;
    }
  } else {
    // scp-like `user@host:owner/repo`: drop the user and host, and anything after a `?` or `#`.
    path = text.replace(/^[^@/\s]+@[^:/\s]+:/, "").replace(/[?#].*$/, "");
  }
  path = path.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/, "").replace(/\/+$/, "");
  return path.length > 0 ? path : null;
}

/** The web origin of a Plane host, or null when the text is not an http(s) URL (`host:8443` parses with `host` as the scheme). */
function planeOrigin(host: string): string | null {
  try {
    const url = new URL(host);
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : null;
  } catch {
    return null;
  }
}

type PluginAgent = PluginHookPayload<"agent.turn.before">["agent"];

/** Payload of `agent.metadata.after`; the installed plugin types do not list this hook yet. */
export interface MetadataAfterPayload {
  agent: PluginAgent;
  patch: Record<string, unknown>;
}

export interface TaskSessionDeps {
  store: Pick<Store, "readCredential" | "readTaskSessions" | "writeTaskSessions">;
  api: Pick<InventoryApi, "upsertTask" | "bindSession" | "updateSession">;
  readSettingsOrigin(): Promise<string | null>;
  git?: (cwd: string) => Promise<GitIdentity>;
  /** A reply of the server names the team of the task that a pane is bound to. */
  onBound?(sessionId: string, scope: TaskSessionRecord["scope"], teamId: string): Promise<void>;
  now(): number;
  setTimer?: (fn: () => void, ms: number) => () => void;
  log(message: string): void;
}

type Credential = Pick<CredentialFile, "origin" | "instanceId" | "keyId" | "key" | "account">;
type Scope = TaskSessionRecord["scope"];

const sameScope = (a: Scope, b: Scope) => a.origin === b.origin && a.userId === b.userId;

function defaultSetTimer(fn: () => void, ms: number): () => void {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
}

/**
 * Reports a Paseo pane that is linked to a Plane work item to Agent-Memory as a task session: the task and the bind
 * once, then the state (`active` at a turn start, `idle` at a turn end, `completed` when the pane is archived) with
 * the harness, repository, turns and times. A pane without `metadata.plane` is never reported.
 *
 * Hook handlers only queue their event and return; the work (file load, reconcile, git, the network) runs in a
 * per-agent queue, so a slow server never delays a turn and the events of one agent are handled in arrival order.
 */
export function createTaskSessionReporter(deps: TaskSessionDeps) {
  const setTimer = deps.setTimer ?? defaultSetTimer;
  const records = new Map<string, TaskSessionRecord>();
  const writes = createWorkQueue();
  const chains = new Map<string, Promise<void>>();
  const senders = new Map<string, { running: boolean; again: boolean }>();
  const inFlight = new Set<Promise<unknown>>();
  const retryAttempts = new Map<string, number>();
  const retryTimers = new Map<string, () => void>();
  /** Agents that had a turn start in this plugin process. */
  const seen = new Set<string>();
  /** When the running turn of an agent started, for a session that is created only at the end of that turn. */
  const turnStarts = new Map<string, number>();
  /** Agents whose session started from an update stream while a turn ran: the turn id is not known, so its end is not matched. */
  const startedMidTurn = new Set<string>();
  let streamContext: PluginHookContext | null = null;
  let stopStream: (() => void) | null = null;
  /** The host emits `agent.metadata.after`, so the update stream is not needed to see a link made during a turn. */
  let metadataHook = false;
  let pausedKeyId: string | null = null;
  let outdatedLogged = false;
  let stopped = false;
  let cancelSweep: (() => void) | null = null;
  let loading: Promise<void> | null = null;
  let reconciled = false;
  let reconciling: Promise<void> | null = null;
  /** Records read from the file that no event has touched yet: their state may be stale until Paseo has been asked. */
  const fromFile = new Set<string>();

  function track<T>(promise: Promise<T>): Promise<T> {
    inFlight.add(promise);
    const done = () => void inFlight.delete(promise);
    promise.then(done, done);
    return promise;
  }

  // ---- state ----

  /** Every change goes through here: the generation moves, and the whole map is written through one queue. */
  function changed(record: TaskSessionRecord): Promise<void> {
    record.generation += 1;
    record.updatedAt = deps.now();
    return persist();
  }

  function persist(): Promise<void> {
    return writes(async () => {
      // A stopped reporter never writes: its replacement owns the file from the moment it loads it.
      if (stopped) return;
      await deps.store.writeTaskSessions({ version: 1, sessions: Object.fromEntries(records) });
    }).catch(() => deps.log("task sessions write failed"));
  }

  function load(): Promise<void> {
    loading ??= (async () => {
      try {
        const file = await deps.store.readTaskSessions();
        for (const [id, record] of Object.entries(file?.sessions ?? {})) {
          records.set(id, record);
          fromFile.add(id);
        }
      } catch {
        deps.log("task sessions load failed");
        return;
      }
    })();
    return loading;
  }

  /** The signed-in account, or null when there is none or it belongs to another server than the settings point at. */
  async function currentCredential(): Promise<Credential | null> {
    const credential = await deps.store.readCredential();
    if (!credential) return null;
    if (!credentialMatchesOrigin(await deps.readSettingsOrigin(), credential.origin)) return null;
    return credential;
  }
  const scopeOf = (credential: Credential): Scope => ({ origin: canonicalOrigin(credential.origin), userId: credential.account.userId });

  // ---- reconcile with Paseo ----

  /** A finished (clean, bound) completed record, or a refused one, that has not changed for a while. */
  function isOld(record: TaskSessionRecord): boolean {
    const age = deps.now() - record.updatedAt;
    if (record.refused) return age > REFUSED_KEEP_MS;
    return record.state === "completed" && !record.dirty && record.boundTaskId === record.taskId && record.endedAt !== null && deps.now() - record.endedAt > COMPLETED_KEEP_MS;
  }

  async function listAgents(context: PluginHookContext): Promise<Map<string, { status: string; archivedAt: string | null }>> {
    const found = new Map<string, { status: string; archivedAt: string | null }>();
    let cursor: string | undefined;
    for (let page = 0; page < LIST_MAX_PAGES; page += 1) {
      const result = await context.paseo.agents.list({
        filter: { includeArchived: true, includeBackground: false },
        page: { limit: LIST_PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
      });
      for (const { agent } of result.entries) found.set(agent.id, { status: agent.status, archivedAt: agent.archivedAt ?? null });
      if (!result.pageInfo.hasMore || !result.pageInfo.nextCursor) return found;
      cursor = result.pageInfo.nextCursor;
    }
    return found;
  }

  /**
   * Once per plugin process, before the first event: brings the saved records in line with Paseo. A turn that ended, a
   * pane that was archived or a pane that was deleted while the reporter was not running would otherwise stay as saved.
   */
  function ensureReconciled(context: PluginHookContext): Promise<void> {
    if (reconciled) return Promise.resolve();
    reconciling ??= (async () => {
      try {
        if (records.size > 0) {
          const agents = await listAgents(context);
          const touched: string[] = [];
          let removed = false;
          for (const [id, record] of [...records]) {
            const agent = agents.get(id);
            if (record.state === "completed" || record.refused) {
              // Old records go only when Paseo no longer has the pane: an archived pane can still be restored, and its
              // start time and turns must survive until then.
              if (!agent && isOld(record)) {
                records.delete(id);
                removed = true;
              }
              if (record.state === "completed") continue;
            }
            let next: Pick<TaskSessionRecord, "state" | "endedAt"> | null = null;
            if (agent?.archivedAt) {
              const at = Date.parse(agent.archivedAt);
              next = { state: "completed", endedAt: Number.isNaN(at) ? deps.now() : at };
            } else if (record.state === "active" && agent?.status !== "running") {
              next = { state: "idle", endedAt: null };
            }
            if (!next) continue;
            record.state = next.state;
            record.endedAt = next.endedAt;
            record.dirty = true;
            record.generation += 1;
            record.updatedAt = deps.now();
            touched.push(id);
          }
          if (touched.length > 0 || removed) await persist();
          reconciled = true;
          for (const id of touched) kick(id);
        }
        reconciled = true;
      } catch {
        deps.log("task sessions reconcile failed");
      } finally {
        reconciling = null;
      }
    })();
    return reconciling;
  }

  // ---- event queue ----

  /**
   * Opens the agent update stream of the host once, from the first hook: the stream only delivers while a subscribed
   * agent list is open. A host without it keeps the turn-end fallback. Not opened when the metadata hook is in use.
   */
  function watchLinks(context: PluginHookContext): void {
    if (streamContext || stopped || metadataHook) return;
    const agents = context.paseo?.agents;
    if (typeof agents?.subscribe !== "function") return;
    streamContext = context;
    stopStream = agents.subscribe((update) => {
      if (update.kind !== "upsert" || update.agent.status !== "running") return;
      const agent = update.agent as unknown as PluginAgent;
      if (agent.background || !PlaneLink.safeParse(agent.metadata?.plane).success) return;
      const existing = records.get(agent.id);
      if (existing?.state === "active") return;
      enqueue(agent.id, context, () => handleLinkedWhileRunning(agent));
    });
    agents.list({ subscribe: {}, filter: { includeBackground: false } }).catch(() => deps.log("task sessions update stream failed"));
  }

  function enqueue(agentId: string, context: PluginHookContext, job: () => Promise<void>): void {
    watchLinks(context);
    const previous = chains.get(agentId) ?? Promise.resolve();
    const next: Promise<void> = previous.then(async () => {
      try {
        await load();
        await ensureReconciled(context);
        await job();
      } catch {
        deps.log("task sessions event failed");
      }
    });
    chains.set(agentId, next);
    track(next);
    void next.then(() => {
      if (chains.get(agentId) === next) chains.delete(agentId);
    });
  }

  function newRecord(agent: PluginAgent, link: PlaneLink, scope: Scope, previous: TaskSessionRecord | undefined, repo: string | null): TaskSessionRecord {
    const now = deps.now();
    return {
      scope,
      taskId: link.work_item_id,
      planeHost: link.host,
      workspaceSlug: link.workspace_slug,
      key: link.key,
      title: link.title,
      url: link.url,
      harness: sessionHarness(agent.provider),
      repo,
      startedAt: now,
      endedAt: null,
      state: "idle",
      turns: 0,
      currentTurnId: null,
      boundTaskId: null,
      dirty: true,
      generation: (previous?.generation ?? 0) + 1,
      refused: false,
      refusedCode: null,
      rebinds: 0,
      updatedAt: now,
    };
  }

  async function repoOf(cwd: string): Promise<string | null> {
    if (!deps.git) return null;
    try {
      return repoPath((await deps.git(cwd)).remote);
    } catch {
      return null;
    }
  }

  /** The Plane link and the account scope of a pane that is to be reported, or null when it is not. */
  async function reportable(agent: PluginAgent): Promise<{ link: PlaneLink; scope: Scope } | null> {
    if (agent.background) return null;
    const parsed = PlaneLink.safeParse(agent.metadata.plane);
    if (!parsed.success) return null;
    if (!planeOrigin(parsed.data.host)) {
      deps.log(`task sessions: ${agent.id} has an unreadable Plane host`);
      return null;
    }
    const credential = await currentCredential();
    return credential ? { link: parsed.data, scope: scopeOf(credential) } : null;
  }

  async function handleTurnBefore(payload: PluginHookPayload<"agent.turn.before">): Promise<void> {
    const { agent } = payload;
    const target = await reportable(agent);
    if (!target) return;
    const { link, scope } = target;

    const existing = records.get(agent.id);
    const sessionStart = !seen.has(agent.id) || existing?.state === "idle" || existing?.state === "completed";
    seen.add(agent.id);

    let record = existing;
    if (!record || record.taskId !== link.work_item_id || !sameScope(record.scope, scope)) {
      const repo = await repoOf(agent.cwd);
      record = newRecord(agent, link, scope, existing, repo);
      records.set(agent.id, record);
    } else if (record.refused && record.refusedCode === WORKSPACE_NOT_MAPPED && sessionStart) {
      // An admin may have mapped the workspace since: try the upsert again at the start of a session.
      record.refused = false;
      record.refusedCode = null;
      record.boundTaskId = null;
      record.rebinds = 0;
    }
    record.turns += 1;
    record.state = "active";
    record.endedAt = null;
    record.currentTurnId = payload.turnId;
    // The turn start is known now: its end is matched by the turn id, not by an earlier link during a turn.
    startedMidTurn.delete(agent.id);
    record.dirty = true;
    fromFile.delete(agent.id);
    await changed(record);
    kick(agent.id);
  }

  /**
   * A running pane got its Plane link after its turn had started (the link tool writes the metadata during the turn, so
   * the turn start saw none). The session starts now and counts that running turn.
   */
  async function handleLinkedWhileRunning(agent: PluginAgent): Promise<void> {
    const target = await reportable(agent);
    if (!target) return;
    const { link, scope } = target;
    const existing = records.get(agent.id);
    if (existing && existing.taskId === link.work_item_id && sameScope(existing.scope, scope)) {
      // An active record for this task and account is already followed by the turn hooks.
      if (existing.state === "active") return;
      // The pane was relinked to the task of its idle or completed record: a new session counts the running turn.
      if (existing.refused && existing.refusedCode === WORKSPACE_NOT_MAPPED) {
        existing.refused = false;
        existing.refusedCode = null;
        existing.boundTaskId = null;
        existing.rebinds = 0;
      }
      seen.add(agent.id);
      existing.turns += 1;
      existing.state = "active";
      existing.endedAt = null;
      existing.currentTurnId = null;
      existing.dirty = true;
      startedMidTurn.add(agent.id);
      fromFile.delete(agent.id);
      await changed(existing);
      kick(agent.id);
      return;
    }
    seen.add(agent.id);
    const record = newRecord(agent, link, scope, existing, await repoOf(agent.cwd));
    const startedAt = turnStarts.get(agent.id);
    if (startedAt !== undefined) record.startedAt = startedAt;
    record.turns = 1;
    record.state = "active";
    record.dirty = true;
    records.set(agent.id, record);
    startedMidTurn.add(agent.id);
    fromFile.delete(agent.id);
    await changed(record);
    kick(agent.id);
  }

  /** The turn ended for a pane that has no record: it was linked during that turn and no update stream told us. */
  async function handleUnrecordedTurnAfter(agent: PluginAgent): Promise<void> {
    const target = await reportable(agent);
    if (!target) return;
    seen.add(agent.id);
    const record = newRecord(agent, target.link, target.scope, undefined, await repoOf(agent.cwd));
    const startedAt = turnStarts.get(agent.id);
    if (startedAt !== undefined) record.startedAt = startedAt;
    record.turns = 1;
    fromFile.delete(agent.id);
    records.set(agent.id, record);
    await changed(record);
    kick(agent.id);
  }

  async function handleTurnAfter(payload: PluginHookPayload<"agent.turn.after">): Promise<void> {
    const { agent } = payload;
    const startedAt = turnStarts.get(agent.id);
    turnStarts.delete(agent.id);
    // A link during a turn is matched only by the end of that turn.
    const midTurn = startedMidTurn.delete(agent.id);
    const record = records.get(agent.id);
    if (!record) {
      if (startedAt !== undefined) turnStarts.set(agent.id, startedAt);
      await handleUnrecordedTurnAfter(agent);
      turnStarts.delete(agent.id);
      return;
    }
    if (record.state !== "active") return;
    // The end of an older turn, or an end that cannot be matched to the running turn, changes nothing.
    if (!midTurn && payload.turnId !== record.currentTurnId) return;
    record.state = "idle";
    record.dirty = true;
    fromFile.delete(agent.id);
    await changed(record);
    kick(agent.id);
  }

  async function handleClosed(payload: PluginHookPayload<"agent.close.after">): Promise<void> {
    // A close is a runtime release (daemon stop, idle collection), not the end of the pane: it never completes.
    startedMidTurn.delete(payload.agent.id);
    turnStarts.delete(payload.agent.id);
    const record = records.get(payload.agent.id);
    if (!record || record.state !== "active") return;
    record.state = "idle";
    record.dirty = true;
    fromFile.delete(payload.agent.id);
    await changed(record);
    kick(payload.agent.id);
  }

  async function handleArchived(payload: PluginHookPayload<"agent.archive.after">): Promise<void> {
    startedMidTurn.delete(payload.agent.id);
    turnStarts.delete(payload.agent.id);
    const record = records.get(payload.agent.id);
    if (!record) return;
    const at = Date.parse(payload.archivedAt);
    record.state = "completed";
    record.endedAt = Number.isNaN(at) ? deps.now() : at;
    record.dirty = true;
    fromFile.delete(payload.agent.id);
    await changed(record);
    kick(payload.agent.id);
  }

  // ---- sending ----

  function kick(agentId: string): void {
    if (stopped) return;
    let sender = senders.get(agentId);
    if (!sender) {
      sender = { running: false, again: false };
      senders.set(agentId, sender);
    }
    if (sender.running) {
      sender.again = true;
      return;
    }
    const state = sender;
    state.running = true;
    track(
      (async () => {
        try {
          do {
            state.again = false;
            await sendRecord(agentId);
          } while (state.again && !stopped);
        } catch {
          deps.log("task sessions send failed");
        } finally {
          state.running = false;
        }
      })(),
    );
  }

  function scheduleRetry(agentId: string): void {
    const attempt = retryAttempts.get(agentId) ?? 0;
    if (attempt >= RETRY_DELAYS_MS.length) return;
    retryAttempts.set(agentId, attempt + 1);
    retryTimers.get(agentId)?.();
    retryTimers.set(
      agentId,
      setTimer(() => {
        retryTimers.delete(agentId);
        kick(agentId);
      }, RETRY_DELAYS_MS[attempt]!),
    );
  }

  function clearRetry(agentId: string): void {
    retryAttempts.delete(agentId);
    retryTimers.get(agentId)?.();
    retryTimers.delete(agentId);
  }

  const needsSend = (record: TaskSessionRecord) => !record.refused && (record.dirty || record.boundTaskId !== record.taskId);

  /** Sends what is pending for one agent, one request at a time, until nothing is left or a step cannot go on. */
  async function sendRecord(agentId: string): Promise<void> {
    for (let step = 0; step < 12 && !stopped; step += 1) {
      const record = records.get(agentId);
      if (!record || !needsSend(record)) return;
      // A saved record that Paseo has not confirmed yet could show an archived pane as active.
      if (!reconciled && fromFile.has(agentId) && record.state !== "completed") return;
      const scope = record.scope;
      /** Read before each request: a logout or an account switch between two requests stops the send. */
      const authorize = async (): Promise<Credential | null> => {
        const found = await currentCredential();
        return found && found.keyId !== pausedKeyId && sameScope(scope, scopeOf(found)) ? found : null;
      };
      let credential = await authorize();
      if (!credential) return;

      const taskId = record.taskId;
      /** The very record object this send started with is still the live one (a relink replaces the object). */
      const current = (): TaskSessionRecord | null => (records.get(agentId) === record ? record : null);
      const fail = async (result: Extract<TaskSessionResult, { ok: false }>, stepName: "upsert" | "bind" | "update", sent: number): Promise<"again" | "stop"> => {
        const live = current();
        let final = false;
        switch (result.kind) {
          case "network":
          case "server_unavailable":
            scheduleRetry(agentId);
            return "stop";
          case "server_outdated":
            if (!outdatedLogged) {
              outdatedLogged = true;
              deps.log("task sessions: the Agent-Memory server has no task session routes yet; sending is tried again later");
            }
            return "stop";
          case "auth_failed":
            pausedKeyId = credential?.keyId ?? pausedKeyId;
            deps.log("task sessions: the sign-in was refused; sending waits for a new login");
            return "stop";
          case "missing_session":
          case "missing_task":
            if (live && ((stepName === "update" && result.kind === "missing_session") || (stepName === "bind" && result.kind === "missing_task"))) {
              live.boundTaskId = null;
              live.rebinds += 1;
              if (live.rebinds <= 1) {
                await persist();
                return "again";
              }
              // The session or task is still missing after a rebind: the pane is refused, whatever the step.
              final = true;
            }
            break;
          default:
            break;
        }
        // A refusal, or a missing session or task that came back after one rebind.
        if (live) {
          const code = result.code ?? null;
          if (stepName === "update" && !final) {
            if (live.generation === sent) live.dirty = false;
            deps.log(`task sessions: update refused for ${agentId}${code ? ` (${code})` : ""}`);
          } else {
            live.refused = true;
            live.refusedCode = code;
            deps.log(`task sessions: ${agentId} not reported, workspace ${live.workspaceSlug}${code ? ` (${code})` : ""}`);
          }
          await changed(live);
        }
        return "stop";
      };

      if (record.boundTaskId !== taskId) {
        const upsert = await deps.api.upsertTask(credential.origin, credential.instanceId, credential.key, {
          task_id: taskId,
          plane_host: planeOrigin(record.planeHost) ?? record.planeHost,
          workspace_slug: record.workspaceSlug,
          source_type: "plane",
          source_key: record.key,
          source_url: record.url,
          title: record.title,
        });
        if (!upsert.ok) {
          if ((await fail(upsert, "upsert", record.generation)) === "stop") return;
          continue;
        }
        if (!current()) continue;
        credential = await authorize();
        if (!credential) return;
        const bind = await deps.api.bindSession(credential.origin, credential.instanceId, credential.key, { session_id: agentId, task_id: taskId });
        if (!bind.ok) {
          if ((await fail(bind, "bind", record.generation)) === "stop") return;
          continue;
        }
        if (bind.teamId) await deps.onBound?.(agentId, scope, bind.teamId);
        const live = current();
        if (!live) continue;
        live.boundTaskId = taskId;
        await changed(live);
      }

      if (current()?.dirty) {
        credential = await authorize();
        if (!credential) return;
        // Read after the credential check, so the snapshot and its generation belong together.
        const snapshot = current();
        if (!snapshot?.dirty) continue;
        const sent = snapshot.generation;
        const result = await deps.api.updateSession(credential.origin, credential.instanceId, credential.key, {
          session_id: agentId,
          state: snapshot.state,
          harness: snapshot.harness,
          repo: snapshot.repo,
          turns: snapshot.turns,
          started_at: new Date(snapshot.startedAt).toISOString(),
          ended_at: snapshot.state === "completed" && snapshot.endedAt !== null ? new Date(snapshot.endedAt).toISOString() : null,
        });
        if (!result.ok) {
          if ((await fail(result, "update", sent)) === "stop") return;
          continue;
        }
        if (result.teamId) await deps.onBound?.(agentId, scope, result.teamId);
        const live = current();
        if (!live) continue;
        live.rebinds = 0;
        // A newer snapshot was taken while this one was on the wire: it stays dirty and goes out next.
        if (live.generation === sent) live.dirty = false;
        await changed(live);
        // The write above moved the generation, so tell "nothing else changed" from "a newer snapshot" by the flag.
        if (!live.dirty) clearRetry(agentId);
      } else {
        clearRetry(agentId);
      }
    }
  }

  function sweep(): void {
    for (const [agentId, record] of records) if (needsSend(record)) kick(agentId);
    if (!stopped) cancelSweep = setTimer(sweep, SWEEP_MS);
  }

  return {
    turnBefore: async (payload: PluginHookPayload<"agent.turn.before">, context: PluginHookContext): Promise<void> => {
      turnStarts.set(payload.agent.id, deps.now());
      enqueue(payload.agent.id, context, () => handleTurnBefore(payload));
    },
    turnAfter: async (payload: PluginHookPayload<"agent.turn.after">, context: PluginHookContext): Promise<void> => {
      enqueue(payload.agent.id, context, () => handleTurnAfter(payload));
    },
    closed: async (payload: PluginHookPayload<"agent.close.after">, context: PluginHookContext): Promise<void> => {
      enqueue(payload.agent.id, context, () => handleClosed(payload));
    },
    archived: async (payload: PluginHookPayload<"agent.archive.after">, context: PluginHookContext): Promise<void> => {
      enqueue(payload.agent.id, context, () => handleArchived(payload));
    },
    /** The host emits `agent.metadata.after`: link changes come from it, and the agent update stream stays closed. */
    useMetadataHook(): void {
      metadataHook = true;
    },
    metadataAfter: async (payload: MetadataAfterPayload, context: PluginHookContext): Promise<void> => {
      const agent = payload.agent;
      const running = () => turnStarts.has(agent.id);
      // A link made while idle starts at the next turn start; only a running turn needs the session now.
      if (agent.background || !running() || !PlaneLink.safeParse(agent.metadata?.plane).success) return;
      if (records.get(agent.id)?.state === "active") return;
      // Checked again in the queue: a turn end queued before this link clears the turn start only when it runs.
      enqueue(agent.id, context, async () => {
        if (running()) await handleLinkedWhileRunning(agent);
      });
    },
    /** Loads the saved records and starts the sweep that sends what a failed request left behind. */
    async start(): Promise<void> {
      await load();
      if (stopped || cancelSweep) return;
      cancelSweep = setTimer(sweep, SWEEP_MS);
    },
    /** Stops the timers and revokes the write access; resolves when a write that was already running has finished. */
    async stop(): Promise<void> {
      stopped = true;
      stopStream?.();
      stopStream = null;
      cancelSweep?.();
      cancelSweep = null;
      for (const cancel of retryTimers.values()) cancel();
      retryTimers.clear();
      await writes(async () => undefined);
    },
    /** Resolves when every queued event and send has finished. For tests. */
    async idle(): Promise<void> {
      while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
    },
  };
}

export type TaskSessionReporter = ReturnType<typeof createTaskSessionReporter>;
