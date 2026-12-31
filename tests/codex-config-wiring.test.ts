/** The server entry gives the tool pass and the two Agent-Memory hook jobs one turn at the Codex config.toml. */
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { codexHookCommand, type HooksListAnswer } from "../server/codex-hooks";
import { codexDir } from "../server/harness-paths";
import type { HarnessSetupDeps } from "../server/harness-setup";
import type { ManagedHome, ManagedHomeDeps } from "../server/managed-home";
import { fakeCodex } from "./fake-tools";
import { sealTree } from "./seal-tree";

const seen = vi.hoisted(
  () =>
    ({}) as {
      deps: ManagedHomeDeps;
      home: ManagedHome;
      /** How many passes of the managed home have ended. */
      ended: number;
      harness: HarnessSetupDeps;
      codex: ReturnType<typeof fakeCodex>;
      /** Answers `hooks/list`: with a command for the Agent-Memory hooks, without one for the pass. */
      list: (command: string | undefined) => Promise<HooksListAnswer>;
    },
);

// The real pass, with a stand-in for the `codex` command. The queue it gets is the one of the server entry.
vi.mock("../server/managed-home", async (load) => {
  const actual = await load<typeof import("../server/managed-home")>();
  return {
    ...actual,
    createManagedHome: (deps: ManagedHomeDeps) => {
      seen.deps = deps;
      seen.ended = 0;
      const home = actual.createManagedHome({ ...deps, detect: async () => ["codex"], runCodex: (run) => seen.codex.run(run) });
      const counted = <T>(pass: Promise<T>) => pass.finally(() => seen.ended++);
      seen.home = { ...home, reconcile: (options) => counted(home.reconcile(options)), reconcileOnce: (options) => counted(home.reconcileOnce(options)) };
      return seen.home;
    },
  };
});
vi.mock("../server/codex-hooks", async (load) => ({
  ...(await load<typeof import("../server/codex-hooks")>()),
  createHooksList: (options: { command?: string }) => () => seen.list(options.command),
}));
// Keeps the two hook jobs that the entry hands to the harness setup, so the test can start them.
vi.mock("../server/harness-setup", async (load) => ({
  ...(await load<typeof import("../server/harness-setup")>()),
  createHarnessSetup: (deps: HarnessSetupDeps) => {
    seen.harness = deps;
    return {
      init: async () => {},
      removeOldRoutes: async () => {},
      retryFailedInstalls: () => [],
      reconcileCodexHooks: async () => {},
      resumedRemovalKeyId: () => undefined,
      view: () => ({}),
    };
  },
}));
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

beforeAll(async () => {
  tmp = await realpath(await mkdtemp(join(tmpdir(), "codex-config-wiring-")));
  vi.stubEnv("HOME", tmp);
  vi.stubEnv("CODEX_HOME", "");
  vi.stubEnv("PASEO_HOME", join(tmp, ".paseo"));
  vi.stubEnv("PATH", join(tmp, "no-such-bin"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { default: contribute } = await import("../index.server");
  cleanup = contribute({
    registerSettings: () => ({ read: async () => ({ status: "invalid" }), subscribe: () => () => {} }),
    addHook: () => () => {},
    handle: () => {},
  } as never) as () => unknown;
  // The pass of the start reads and writes the same record as the tests do, so they begin after it.
  await vi.waitFor(() => expect(seen.ended).toBeGreaterThan(0), WAIT);
}, 30_000);

afterAll(async () => {
  await cleanup?.();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(tmp, { recursive: true, force: true, maxRetries: 5 });
});

/** Gives a job that did not wait for its turn the time to end. One that waits is still waiting after it. */
const timeToEnd = (job: Promise<unknown>) => Promise.race([job, new Promise((resolve) => setTimeout(resolve, 1_500))]);
/** A first sync of a busy machine takes seconds. */
const WAIT = { timeout: 15_000 };
const count = (text: string, part: string) => text.split(part).length - 1;
function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

/** A home where the pass has one team plugin with two hooks to install and trust in Codex. */
async function world() {
  const codexHome = codexDir(seen.deps.paths);
  await rm(codexHome, { recursive: true, force: true });
  await mkdir(codexHome, { recursive: true });
  const configFile = join(codexHome, "config.toml");
  seen.codex = fakeCodex(configFile, [], join(codexHome, "plugins", "cache"));
  const plugin = join(tmp, ".agent-memory", "plugins", "pengi");
  await mkdir(join(plugin, ".codex-plugin"), { recursive: true });
  await mkdir(join(plugin, "hooks"), { recursive: true });
  await writeFile(join(plugin, ".codex-plugin", "plugin.json"), JSON.stringify({ name: "pengi", version: "1.0.0" }));
  const hooks = { SessionStart: [{ hooks: [{ type: "command", command: "node a" }] }], UserPromptSubmit: [{ hooks: [{ type: "command", command: "node b" }] }] };
  await writeFile(join(plugin, "hooks", "hooks.json"), JSON.stringify({ hooks }));
  await seen.deps.store.writeManaged({
    version: 1,
    symlinks: [],
    agyPlugins: [],
    cursorPlugins: [],
    claudePlugins: [],
    codexPlugins: [],
    catalogItems: [{ kind: "plugin", name: "pengi", teamId: "team-a", itemId: "item", version: 1, ...(await sealTree(plugin)) }],
  });
  return {
    codexHome,
    configFile,
    hooksFile: join(codexHome, "hooks.json"),
    command: codexHookCommand(seen.deps.paths.home),
    config: () => readFile(configFile, "utf8"),
  };
}

describe("server wiring of the writers of the Codex config.toml", { timeout: 40_000 }, () => {
  it("lets no pass write its trust while the move of the Agent-Memory hooks waits for Codex", async () => {
    const w = await world();
    const group = `[[hooks.SessionStart]]\n[[hooks.SessionStart.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(w.command)}\n`;
    await writeFile(w.configFile, group + group.replaceAll("SessionStart", "UserPromptSubmit"));
    const move = gate();
    let moveAsked = false;
    let passLists = 0;
    seen.list = async (command) => {
      if (command === undefined) {
        passLists++;
        return seen.codex.listHooks();
      }
      moveAsked = true;
      await move.opened;
      const status = (await w.config()).includes("hooks.json:session_start") ? "trusted" : "untrusted";
      return { errors: 0, hooks: ["session_start", "user_prompt_submit"].map((event) => ({ key: `${w.hooksFile}:${event}:0:0`, hash: "sha256:am", command, status })) };
    };

    onTestFinished(() => move.open());
    const moved = seen.harness.afterCodexHooks!();
    await vi.waitFor(() => expect(moveAsked).toBe(true), WAIT);
    const passed = seen.home.reconcile();
    // The second question of the pass comes right before its write.
    await vi.waitFor(() => expect(passLists).toBeGreaterThanOrEqual(2), WAIT);
    await timeToEnd(passed);
    expect(await w.config()).not.toContain("trusted_content_hash");
    move.open();
    await Promise.all([moved, passed]);

    const config = await w.config();
    expect(config).toContain(`${w.hooksFile}:session_start`);
    expect(count(config, "trusted_content_hash = ")).toBe(2);
  });

  it("lets the removal of the Agent-Memory hooks wait while a pass writes its trust and asks Codex", async () => {
    const w = await world();
    await writeFile(w.hooksFile, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: w.command }] }] } }));
    await writeFile(w.configFile, `[hooks.state.${JSON.stringify(`${w.hooksFile}:session_start:0:0`)}]\ntrusted_hash = "sha256:am"\n`);
    const check = gate();
    let passLists = 0;
    seen.list = async () => {
      // The third question is the check after the write: the pass holds its turn until Codex answers.
      if (++passLists === 3) await check.opened;
      return seen.codex.listHooks();
    };

    onTestFinished(() => check.open());
    const passed = seen.home.reconcile();
    await vi.waitFor(() => expect(passLists).toBe(3), WAIT);
    const removed = seen.harness.removeCodexHooks!(seen.deps.paths);
    await timeToEnd(removed);
    expect(await readFile(w.hooksFile, "utf8")).toContain(JSON.stringify(w.command));
    check.open();
    await Promise.all([passed, removed]);

    await expect(readFile(w.hooksFile, "utf8")).rejects.toThrow();
    const config = await w.config();
    expect(config).not.toContain(`${w.hooksFile}:`);
    expect(count(config, "trusted_content_hash = ")).toBe(2);
  });
});
