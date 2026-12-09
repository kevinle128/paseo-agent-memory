import { z } from "zod";

export const AddAccountTool = z.enum(["claude", "codex", "agy"]);

/**
 * What the Account screen shows while the person adds a subscription account with the tool's own login.
 * `url` and `userCode` come from the tool's login output; no token or login text is ever in this view.
 */
export const AddAccountView = z.discriminatedUnion("state", [
  z.object({ state: z.literal("idle") }),
  z.object({
    state: z.literal("waiting"),
    tool: AddAccountTool,
    url: z.string().optional(),
    userCode: z.string().optional(),
    /** Claude Code and agy take a pasted code; the Codex device login does not. */
    needsCode: z.boolean(),
  }),
  z.object({ state: z.literal("uploading"), tool: AddAccountTool }),
  z.object({ state: z.literal("done"), tool: AddAccountTool, email: z.string() }),
  z.object({ state: z.literal("failed"), tool: AddAccountTool.optional(), reason: z.string() }),
]);
export type AddAccountView = z.infer<typeof AddAccountView>;
