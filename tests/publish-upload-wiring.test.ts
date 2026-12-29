/** The server entry connects the hub calls of an upload in parts to the daemon steps, with one store of uploads. */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { uploadPackage, type UploadRpcs } from "../client/publish-upload";
import {
  publishUploadCancelRpc,
  publishUploadFinishRpc,
  publishUploadPartRpc,
  publishUploadProbeRpc,
  publishUploadStartRpc,
  skillPublishRpc,
} from "../shared/rpc";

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

const ORIGIN = "https://panel.example";
type Handler = (input: unknown, context: unknown) => Promise<unknown>;

let tmp = "";
let cleanup: (() => unknown) | undefined;
const handlers = new Map<string, Handler>();
const sent: { route: string; body: Record<string, unknown> }[] = [];

/** A Panel with one team and no plugin yet. Any other route is one it does not have. */
async function panel(url: string, init: RequestInit): Promise<Response> {
  const route = url.slice(`${ORIGIN}/api/v1/`.length);
  const ok = (data: unknown) => new Response(JSON.stringify({ code: 0, data }));
  if (route === "meta/team/list") return ok({ items: [{ team_id: "team-a", name: "team" }] });
  if (route === "skill/team-catalog/list") return ok({ items: [] });
  if (route.startsWith("skill/team-catalog/request/")) sent.push({ route: route.slice("skill/team-catalog/request/".length), body: JSON.parse(init.body as string) });
  if (route === "skill/team-catalog/request/upload-part") return ok({ have: [] });
  if (route === "skill/team-catalog/request/submit") return ok({ request: { request_id: "tcreq-AbCdEf123456", file_count: 2 } });
  return new Response(JSON.stringify({ code: 404, message: "UNKNOWN_SKILL_ACTION" }), { status: 404 });
}

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "publish-upload-wiring-"));
  vi.stubEnv("HOME", tmp);
  vi.stubEnv("PASEO_HOME", join(tmp, ".paseo"));
  vi.stubEnv("PATH", join(tmp, "no-such-bin"));
  vi.stubGlobal("fetch", panel);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});

  // A plugin that Claude Code installed, and a member who is signed in.
  const installed = join(tmp, ".claude", "plugins", "cache", "market", "pack", "1.0.0");
  await mkdir(join(installed, ".claude-plugin"), { recursive: true });
  await writeFile(join(installed, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "pack" }));
  await writeFile(join(installed, "README.md"), "# pack\n");
  await writeFile(join(tmp, ".claude", "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "pack@market": [{ scope: "user", installPath: installed, version: "1.0.0" }] } }));
  const { createStore } = await import("../server/store");
  const { ensureDataDir, resolveDataDir } = await import("../server/data-dir");
  await ensureDataDir(resolveDataDir());
  await createStore(resolveDataDir()).writeCredential({
    version: 1,
    origin: ORIGIN,
    instanceId: "inst-1",
    installId: "install-1234",
    keyId: "key-1234",
    key: "invented-test-key",
    expiresAt: "2099-01-01T00:00:00.000Z",
    account: { userId: "u1", username: "ada" },
    teams: [{ name: "team" }],
    deviceName: "laptop",
    savedAt: "2026-01-01T00:00:00.000Z",
  });

  const { default: contribute } = await import("../index.server");
  let registered = 0;
  cleanup = contribute({
    // The first settings are the connection, the second the MCP switch.
    registerSettings: () => {
      const connection = registered++ === 0;
      return { read: async () => (connection ? { status: "ready", values: { baseUrl: ORIGIN, deviceName: "laptop", instanceId: "inst-1" } } : { status: "invalid" }), subscribe: () => () => {} };
    },
    addHook: () => () => {},
    handle: (rpc: { name: string }, handler: Handler) => void handlers.set(rpc.name, handler),
  } as never) as () => unknown;
});

afterAll(async () => {
  await cleanup?.();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await rm(tmp, { recursive: true, force: true });
});

/** One hub call as the host makes it: found by the name of the RPC, with its input and output checked. */
function call<I, O>(rpc: { name: string; input: { parse(value: unknown): unknown }; output: { parse(value: unknown): O } }) {
  return async (value: I): Promise<O> => {
    const handler = handlers.get(rpc.name);
    if (!handler) throw new Error(`no handler for ${rpc.name}`);
    return rpc.output.parse(await handler(rpc.input.parse(value), { paseo: { workspaces: { list: async () => ({ entries: [] }) } } }));
  };
}

const hub: UploadRpcs = {
  start: call(publishUploadStartRpc),
  probe: call(publishUploadProbeRpc),
  part: call(publishUploadPartRpc),
  finish: call(publishUploadFinishRpc),
  cancel: call(publishUploadCancelRpc),
  publish: call(skillPublishRpc),
};

const FILES = [".claude-plugin/plugin.json", "README.md"];
const input = { kind: "plugin" as const, source: { claudePlugin: "pack@market" }, name: "pack", teamId: "team-a", reviewedPaths: FILES, includePaths: FILES };

describe("server wiring of an upload in parts", () => {
  it("takes an upload from start to a stored request, one hub call at a time", async () => {
    sent.length = 0;
    const signal = new AbortController().signal;
    const outcome = await uploadPackage(hub, input, { signal, onPart: () => {}, onRestart: () => {} });
    expect(outcome).toEqual({ result: { state: "requested", fileCount: 2 } });
    // The probe, the one part, and the submit that names it: no file list and no second round.
    expect(sent.map((request) => [request.route, "data" in request.body])).toEqual([
      ["upload-part", false],
      ["upload-part", true],
      ["submit", false],
    ]);
    expect(sent[2]!.body).toHaveProperty("zip_upload");
    expect(sent[2]!.body).not.toHaveProperty("files");
  });

  it("cancels an upload that another call started", async () => {
    const started = await hub.start(input);
    if (!("handle" in started)) throw new Error("no upload");
    const ref = { handle: started.handle };
    expect(await hub.part({ ...ref, index: 0 })).toEqual({ sent: 0 });
    await hub.cancel(ref);
    expect(await hub.part({ ...ref, index: 0 })).toEqual({ state: "error", code: "not_found" });
  });
});
