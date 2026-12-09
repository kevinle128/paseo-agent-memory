import { describe, expect, it } from "vitest";
import { probeTool } from "../server/tool-probe";

// A hit made while the tool ran: a little after the run began, whatever the clock tick.
const hit = (ua: string, upgrade = false, path = "/x") => ({ t: Date.now() + 5000, path, ua, upgrade });

function setup(hits: ReturnType<typeof hit>[]) {
  const runs: { file: string; args: string[]; vars: Record<string, string> }[] = [];
  const deps = {
    dir: "/data",
    port: 18463,
    home: "/home/u",
    scratch: "/tmp/probe-x",
    run: async (file: string, args: string[], vars: Record<string, string>) => {
      runs.push({ file, args, vars });
    },
    hits: async () => hits,
    writeFile: async () => {},
    log: () => {},
  };
  return { deps, runs };
}

describe("probe of a real tool", () => {
  it("Claude: its own request reaches the recorder's probe host through the proxy, with no login", async () => {
    const { deps, runs } = setup([hit("claude-cli/2.1.337 (external, sdk-cli)", false, "/v1/messages")]);
    expect(await probeTool("claude", "/bin/claude", deps)).toEqual({ ok: true });
    expect(runs[0]!.vars).toMatchObject({ ANTHROPIC_BASE_URL: "https://probe.agent-memory.invalid", HTTPS_PROXY: "http://127.0.0.1:18463", NODE_EXTRA_CA_CERTS: "/data/recorder-data/ca/ca.pem" });
    expect(runs[0]!.vars.ANTHROPIC_API_KEY).toBeTruthy();
    expect(runs[0]!.vars.HOME).toBe("/tmp/probe-x");
  });
  it("Claude: no request at the probe host means the tool did not use the proxy or does not trust the CA", async () => {
    expect(await probeTool("claude", "/bin/claude", setup([]).deps)).toEqual({ ok: false });
    expect(await probeTool("claude", "/bin/claude", setup([hit("curl/8")]).deps)).toEqual({ ok: false });
  });
  it("Codex: needs its WebSocket upgrade to reach the probe host, not only an HTTP request", async () => {
    const plain = [hit("codex_exec/0.174.0 (Mac OS)", false, "/backend-api/wham/accounts/check")];
    expect(await probeTool("codex", "/bin/codex", setup(plain).deps)).toEqual({ ok: false });
    const { deps, runs } = setup([...plain, hit("codex_exec/0.174.0 (Mac OS)", true, "/backend-api/codex/responses")]);
    expect(await probeTool("codex", "/bin/codex", deps)).toEqual({ ok: true });
    expect(runs[0]!.args).toContain("exec");
    expect(runs[0]!.args.join(" ")).toContain('chatgpt_base_url="https://probe.agent-memory.invalid/backend-api"');
    expect(runs[0]!.vars.CODEX_HOME).toBe("/tmp/probe-x/codex");
    expect(runs[0]!.vars.CODEX_CA_CERTIFICATE).toBe("/data/recorder-data/ca/ca.pem");
  });
  it("agy: uses its trust bundle and a gateway URL at the probe host, so no login is needed", async () => {
    const { deps, runs } = setup([hit("antigravity/cli/1.5.27 (aidev_client)")]);
    expect(await probeTool("agy", "/bin/agy", deps)).toEqual({ ok: true });
    expect(runs[0]!.vars).toMatchObject({ AGY_LLM_GATEWAY_URL: "https://probe.agent-memory.invalid", SSL_CERT_FILE: "/data/recorder-data/ca-bundle.pem" });
    expect(runs[0]!.args.some((a) => a.startsWith("--gemini_dir=/tmp/probe-x"))).toBe(true);
  });
  it("counts only hits made after the run began", async () => {
    const old = { ...hit("claude-cli/2.1.337"), t: Date.now() - 60_000 };
    expect(await probeTool("claude", "/bin/claude", setup([old]).deps)).toEqual({ ok: false });
  });
});
