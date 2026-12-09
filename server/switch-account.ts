import type { AssignOutcome } from "./account-sync";
import type { Tool } from "./login-store";

const EMAIL = /^[^\s@]{1,128}@[^\s@]{1,190}$/;

/** The Account screen's switch: the same move as `/sub <email>`, for tools that have no slash command in Paseo (agy). */
export async function switchAccount(sync: { move(tool: Tool, email: string): Promise<AssignOutcome> }, input: { tool: Tool; email: string }) {
  const email = input.email.trim().toLowerCase();
  if (!EMAIL.test(email)) return { ok: false as const, reason: "bad_email" };
  const outcome = await sync.move(input.tool, email);
  if (outcome.kind === "use") return { ok: true as const, tool: input.tool, email: outcome.email };
  return { ok: false as const, reason: outcome.kind === "rejected" ? outcome.reason : outcome.kind === "none" ? "no_account_with_quota" : outcome.kind };
}
