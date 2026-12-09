import { describe, expect, it } from "vitest";
import { switchAccount } from "../server/switch-account";

describe("switchAccount", () => {
  const move = async (tool: string, email: string) => (email === "ok@x.com" ? ({ kind: "use", account: `${tool}:${email}`, email } as const) : ({ kind: "rejected", reason: "unknown_email" } as const));
  it("moves the tool to the e-mail and says which account it uses", async () => {
    expect(await switchAccount({ move: move as never }, { tool: "agy", email: " OK@x.com " })).toEqual({ ok: true, tool: "agy", email: "ok@x.com" });
  });
  it("gives the reason Core refused with", async () => {
    expect(await switchAccount({ move: move as never }, { tool: "agy", email: "no@x.com" })).toEqual({ ok: false, reason: "unknown_email" });
  });
  it("refuses an e-mail that is not one", async () => {
    expect(await switchAccount({ move: move as never }, { tool: "claude", email: "nope" })).toEqual({ ok: false, reason: "bad_email" });
  });
});
