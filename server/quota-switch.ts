import type { PluginHookContext, PluginHookPayload } from "@getpaseo/plugin/server";
import type { Tool } from "./login-store";
import type { QuotaMove } from "./recorder-bridge";
import { toolOfProvider } from "./session-open";

/** The same hour the recorder assumes when a provider does not say when the quota returns. */
const HOUR = 3_600_000;
/** A reset further away than this is not a quota reset the parser understood. */
const MAX_RESET_MS = 40 * 24 * HOUR;
/** One agent gets at most this many automatic re-sends per `RESEND_WINDOW_MS`, whatever the turns say. */
export const MAX_RESENDS = 3;
export const RESEND_WINDOW_MS = HOUR;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** What each tool's failed-turn message says when the account is out of quota. Overload and plain rate-limit messages do not match. */
const QUOTA_MESSAGE: Record<Tool, RegExp> = {
  claude: /hit your .{0,40}?limit|usage limit reached/i,
  codex: /usage_limit_reached|hit your usage limit/i,
  agy: /RESOURCE_EXHAUSTED/,
};

/** "resets 5:50pm (Asia/Saigon)", "resets Dec 14, 9am (Asia/Saigon)", "resets at 17:50 (UTC)". */
const RESET_CLOCK = /resets?\s+(?:at\s+)?(?:(?<mon>[A-Za-z]{3,9})\s+(?<day>\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?(?<h>\d{1,2})(?::(?<mi>\d{2}))?\s*(?<ap>[ap]m)?\s*\((?<zone>[^)]{1,64})\)/i;

function zoneOffsetMs(zone: string, at: number): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }).formatToParts(new Date(at));
  const v = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(v("year"), v("month") - 1, v("day"), v("hour"), v("minute"), v("second")) - Math.floor(at / 1000) * 1000;
}

/** The instant at which the wall clock of `zone` shows this date and time. Month and day may overflow; Date.UTC carries them. */
function zonedToEpoch(zone: string, year: number, month: number, day: number, hour: number, minute: number): number {
  const guess = Date.UTC(year, month, day, hour, minute);
  const first = guess - zoneOffsetMs(zone, guess);
  return guess - zoneOffsetMs(zone, first);
}

function clockReset(message: string, now: number): number | null {
  const g = RESET_CLOCK.exec(message)?.groups;
  if (!g) return null;
  let hour = Number(g.h);
  const minute = g.mi ? Number(g.mi) : 0;
  const ap = g.ap?.toLowerCase();
  if (ap) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (ap === "pm" ? 12 : 0);
  }
  if (hour > 23 || minute > 59) return null;
  const zone = g.zone!.trim();
  try {
    const clock = new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "numeric", day: "numeric" }).formatToParts(new Date(now));
    const num = (type: string) => Number(clock.find((p) => p.type === type)?.value);
    const [year, month, day] = [num("year"), num("month") - 1, num("day")];
    if (g.mon) {
      const mon = MONTHS.indexOf(g.mon.slice(0, 3).toLowerCase());
      if (mon < 0) return null;
      const at = zonedToEpoch(zone, year, mon, Number(g.day), hour, minute);
      return at > now ? at : zonedToEpoch(zone, year + 1, mon, Number(g.day), hour, minute);
    }
    const today = zonedToEpoch(zone, year, month, day, hour, minute);
    return today > now ? today : zonedToEpoch(zone, year, month, day + 1, hour, minute);
  } catch {
    return null;
  }
}

/** Codex says how long to wait: "try again in 2 days 3 hours 4 minutes", or puts `resets_at` / `resets_in_seconds` in the error. */
function codexReset(message: string, now: number): number | null {
  const at = /"?resets_at"?\s*[:=]\s*(\d{9,11})\b/.exec(message);
  if (at) return Number(at[1]) * 1000;
  const inSeconds = /"?resets_in_seconds"?\s*[:=]\s*(\d+)/.exec(message);
  if (inSeconds) return now + Number(inSeconds[1]) * 1000;
  const wait = /try again in\s+(?:(\d+)\s*days?)?[\s,]*(?:(\d+)\s*h(?:ours?)?)?[\s,]*(?:(\d+)\s*m(?:in(?:ute)?s?)?)?/i.exec(message);
  if (wait && (wait[1] || wait[2] || wait[3])) return now + ((Number(wait[1] ?? 0) * 24 + Number(wait[2] ?? 0)) * 60 + Number(wait[3] ?? 0)) * 60_000;
  return null;
}

/** The older Claude form "Claude AI usage limit reached|1760000000". */
function pipeReset(message: string): number | null {
  const m = /usage limit reached\|(\d{9,11})\b/i.exec(message);
  return m ? Number(m[1]) * 1000 : null;
}

export interface QuotaFailure {
  tool: Tool;
  /** When the quota comes back, in ms since the epoch. One hour from now when the message does not say or the time is not believable. */
  resetAt: number;
}

/** A failed turn's message is a quota answer for the provider's tool, or it is not (null). */
export function parseQuotaFailure(provider: string, message: string, now: number): QuotaFailure | null {
  const tool = toolOfProvider(provider);
  if (!tool || !QUOTA_MESSAGE[tool].test(message)) return null;
  const found = clockReset(message, now) ?? pipeReset(message) ?? codexReset(message, now);
  const resetAt = found !== null && Number.isInteger(found) && found > now && found <= now + MAX_RESET_MS ? found : now + HOUR;
  return { tool, resetAt };
}

/** What the agent is told when the failed message cannot be read back from the timeline. */
export const CONTINUE_PROMPT = "The previous request stopped because the account reached its usage limit. The account is changed now. Continue the previous request.";

const RECALL_BLOCK = /<tdai_recalled_l1_memories>[\s\S]*?<\/tdai_recalled_l1_memories>/g;

/** The user message of one turn from a timeline page, without the recall block that was added to it. Null when it is not there. */
export function failedUserText(entries: unknown, turnId: string | null): string | null {
  if (turnId === null || !Array.isArray(entries)) return null;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as { turnId?: unknown; item?: unknown };
    if (row.turnId !== turnId || !row.item || typeof row.item !== "object") continue;
    const item = row.item as { type?: unknown; text?: unknown };
    if (item.type !== "user_message" || typeof item.text !== "string") continue;
    const text = item.text.replace(RECALL_BLOCK, "").trim();
    if (text) return text;
  }
  return null;
}

export interface QuotaTurnDeps {
  moveAfterQuota(tool: Tool, input: { resetAt: number; observedAt: number }): Promise<QuotaMove>;
  log(message: string): void;
  now?(): number;
}

/**
 * Handler for `agent.turn.after`. A failed turn whose message says the account is out of quota moves the tool to the next
 * account (the same path as the recorder, so a session that does not go through the recorder moves it too) and sends the
 * failed message again, once. It never throws: a turn must not fail for it.
 */
export function createQuotaTurnHook(deps: QuotaTurnDeps) {
  const now = deps.now ?? Date.now;
  const resent = new Set<string>();
  const perAgent = new Map<string, number[]>();
  /** The move (old to new account) each agent was last sent again after. */
  const resentAfter = new Map<string, string>();

  const allowResend = (agent: string, key: string): string | null => {
    if (resent.has(key)) return "this turn was already sent again";
    const recent = (perAgent.get(agent) ?? []).filter((at) => now() - at < RESEND_WINDOW_MS);
    perAgent.set(agent, recent);
    if (recent.length >= MAX_RESENDS) return `${MAX_RESENDS} automatic re-sends in the last hour`;
    return null;
  };

  return async (payload: PluginHookPayload<"agent.turn.after">, context: PluginHookContext): Promise<void> => {
    const { agent, outcome, turnId } = payload;
    try {
      if (outcome.kind === "completed") {
        perAgent.delete(agent.id);
        return;
      }
      if (outcome.kind !== "failed") return;
      const failure = parseQuotaFailure(agent.provider, outcome.error.message, now());
      if (!failure) return;
      const { tool } = failure;
      deps.log(`quota failure on agent ${agent.id} (${tool}), reset ${new Date(failure.resetAt).toISOString()}`);
      const move = await deps.moveAfterQuota(tool, { resetAt: failure.resetAt, observedAt: now() });
      if (!move.ok) return deps.log(`no re-send for agent ${agent.id}: the ${tool} move gave ${move.reason}`);
      if (move.account === move.fromAccount) return deps.log(`no re-send for agent ${agent.id}: the ${tool} account did not change`);
      const moveKey = `${move.fromAccount}>${move.account}`;
      if (move.joined && resentAfter.get(agent.id) === moveKey) return deps.log(`no re-send for agent ${agent.id}: it was already sent again after this ${tool} move and failed again`);
      if (agent.background) return deps.log(`no re-send for agent ${agent.id}: background agent`);
      const key = `${agent.id}:${turnId ?? outcome.error.message}`;
      if (resent.has(key)) return deps.log(`no re-send for agent ${agent.id}: this turn was already sent again`);

      const handle = context.paseo.agents.ref(agent.id);
      // The user may have typed the message again meanwhile: a running turn is not interrupted, and nothing is sent twice.
      // Checked before the attempt is recorded, so a skipped re-send does not use up a slot.
      await handle.refresh();
      if (handle.activeTurn) return deps.log(`no re-send for agent ${agent.id}: a new turn is running`);
      const refused = allowResend(agent.id, key);
      if (refused) return deps.log(`no re-send for agent ${agent.id}: ${refused}`);
      resent.add(key);
      if (resent.size > 500) resent.delete(resent.values().next().value as string);
      perAgent.set(agent.id, [...(perAgent.get(agent.id) ?? []), now()]);
      let prompt = CONTINUE_PROMPT;
      let source = "continue prompt";
      try {
        const page = await handle.timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
        const text = failedUserText(page.entries, turnId);
        if (text) {
          prompt = text;
          source = "failed message";
        }
      } catch {
        // The timeline is a convenience: without it the agent is asked to continue.
      }
      // A running process can keep the login it started with. Reopening the session resumes the same conversation
      // on the new login, so the re-send does not depend on whether the tool re-reads its login.
      await handle.reload();
      // Set before the send, so a re-sent turn that fails at once still finds it; undone when nothing was sent.
      resentAfter.set(agent.id, moveKey);
      try {
        await handle.send(prompt);
      } catch (error) {
        if (resentAfter.get(agent.id) === moveKey) resentAfter.delete(agent.id);
        throw error;
      }
      deps.log(`re-sent to agent ${agent.id} (${source}) after the ${tool} move to ${move.account}`);
    } catch (error) {
      deps.log(`quota switch for agent ${agent.id} failed (${error instanceof Error ? error.name : "unknown"})`);
    }
  };
}
