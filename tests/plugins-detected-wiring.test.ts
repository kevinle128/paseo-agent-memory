/** The server entry answers the list of the upload form from the tools on this machine. */
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../server/device-agent", () => ({
  createDeviceAgent: () => ({
    start: async () => {},
    stop: async () => {},
    onConnected: async () => {},
    wipeLocal: async () => {},
    sync: {},
    sessionOpenHook: async () => {},
    agentCreateHook: async () => {},
    codexRefreshHook: async () => {},
    stripHook: async () => {},
    agentEnded: () => {},
    moveAfterQuota: async () => {},
  }),
}));
// The watchdog is an operating system service: a test must never install one.
vi.mock("../server/watchdog", () => ({
  installWatchdog: async () => {},
  readWatchdogState: async () => ({}),
  watchdogStateFile: () => "unused",
}));

let tmp = "";
let cleanup: (() => unknown) | undefined;
const handlers = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>();

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, JSON.stringify(value));
}

/** A command in the temporary bin folder, which the search order puts before the real tool folders. */
async function command(name: string, script: string): Promise<void> {
  const file = join(tmp, "bin", name);
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, `#!/bin/sh\n${script}\n`);
  await chmod(file, 0o755);
}

// The fake commands are shell scripts.
describe.skipIf(process.platform === "win32")("server wiring of the detected plugins", () => {
  beforeAll(async () => {
    tmp = await realpath(await mkdtemp(join(tmpdir(), "plugins-detected-wiring-")));
    const market = join(tmp, "market");
    const warp = join(market, "plugins", "warp");
    await writeJson(join(warp, ".codex-plugin", "plugin.json"), { name: "warp", version: "1.0.0" });
    await writeJson(join(tmp, ".cursor", "plugins", "local", "notes", ".claude-plugin", "plugin.json"), { name: "notes", version: "0.1.0" });
    // The home folder of the server holds a manifest too, and a marketplace above it names it.
    await writeJson(join(tmp, ".codex-plugin", "plugin.json"), { name: "whole", version: "1.0.0" });
    await writeJson(join(tmp, "marketplaces.json"), { marketplaces: [{ name: "warp-market", root: market }, { name: "top-market", root: "/" }] });
    const whole = { pluginId: "whole@top-market", name: "whole", marketplaceName: "top-market", version: "1.0.0", enabled: true, source: { source: "local", path: tmp } };
    await writeJson(join(tmp, "installed-top.json"), { installed: [whole] });
    const row = { pluginId: "warp@warp-market", name: "warp", marketplaceName: "warp-market", version: "1.0.0", enabled: true, source: { source: "local", path: warp } };
    await writeJson(join(tmp, "installed.json"), { installed: [row] });
    await command(
      "codex",
      `case "$*" in
  "plugin marketplace list --json") /bin/cat "${join(tmp, "marketplaces.json")}" ;;
  "plugin list --json -m warp-market") /bin/cat "${join(tmp, "installed.json")}" ;;
  "plugin list --json -m top-market") /bin/cat "${join(tmp, "installed-top.json")}" ;;
  *) exit 1 ;;
esac`,
    );
    await command("claude", "exit 1");
    await command("agy", "exit 1");

    vi.stubEnv("HOME", tmp);
    vi.stubEnv("PASEO_HOME", join(tmp, ".paseo"));
    vi.stubEnv("CODEX_HOME", "");
    vi.stubEnv("PATH", join(tmp, "bin"));
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { default: contribute } = await import("../index.server");
    cleanup = contribute({
      registerSettings: () => ({ read: async () => ({ status: "invalid" }) }),
      addHook: () => () => {},
      handle: (rpc: { name: string }, handler: (input: unknown, context: unknown) => Promise<unknown>) => void handlers.set(rpc.name, handler),
    } as never) as () => unknown;
  });

  afterAll(async () => {
    await cleanup?.();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(tmp, { recursive: true, force: true });
  });

  it("answers with the plugins that the Codex command and the tool folders hold", async () => {
    const context = { paseo: { workspaces: { list: async () => [] } } };
    expect(await handlers.get("plugins.detected")!({}, context)).toEqual({
      plugins: [
        { tool: "codex", name: "warp", version: "1.0.0", source: null, choice: { codexMarketplace: "warp-market", codexPlugin: "warp" } },
        { tool: "codex", name: "whole", version: "1.0.0", source: null, blocked: { reason: "outside_marketplace" } },
        { tool: "cursor", name: "notes", version: "0.1.0", source: { kind: "local" }, choice: { tool: "cursor", slot: "notes" } },
      ],
      emptyTools: ["agy"],
    });
  });
});
