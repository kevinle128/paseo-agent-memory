import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import { vi } from "vitest";
import { resolvePaths } from "../../server/harness-paths";
import type { GitIdentity } from "../../server/recall-source";
import { createInventoryApi } from "../../server/inventory-api";
import { createSkillSync } from "../../server/skill-sync";
import { createSkillUsageHook } from "../../server/skill-usage";
import { createStore, type CredentialFile } from "../../server/store";
import { startFakePanel, type FakePanel } from "../fake-panel";

export const KEY = "fake-sync-key";
export const T0 = 1_700_000_000_000;
export const SCOPE_USER = "u1";

/** A success envelope as the Panel hands Core's answer on. */
export const ok = (data: unknown = {}) => ({ code: 0, message: "ok", request_id: "r", data });
/** A refusal as the Panel sends it: a Core code from 40000 is the HTTP status of its first three digits. */
export const refusal = (code: number, errorCode?: string, message = "server-detail-text") => ({
  status: code >= 40_000 && code < 50_000 ? Math.floor(code / 100) : code >= 400 && code < 600 ? code : 502,
  body: { code, message, request_id: "r", data: errorCode ? { error_code: errorCode } : {} },
});

export const teams = (...ids: string[]) => ({ body: ok({ items: ids.map((id) => ({ team_id: id, name: id, status: "active" })) }) });
export const sessionDefault = (teamId: string | null) => ({
  body: ok(teamId ? { user_id: SCOPE_USER, team_id: teamId, agent_id: "agt-1", task_id: "default" } : {}),
});

type UseEvent = { team_id?: string; skill_name: string };
export type Answer = "need" | "have" | "stopped" | null;

export interface HarnessOptions {
  fetch?: typeof fetch;
  git?: (cwd: string) => Promise<GitIdentity>;
}

export async function syncHarness(options: HarnessOptions = {}) {
  const tmp = await mkdtemp(join(tmpdir(), "skill-sync-"));
  const home = join(tmp, "home");
  const workspace = join(tmp, "work");
  const storeDir = join(tmp, "store");
  await mkdir(storeDir, { recursive: true });
  await mkdir(workspace, { recursive: true });
  const panel: FakePanel = await startFakePanel();
  const lifetime = new AbortController();
  const logs: string[] = [];
  for (const method of ["log", "error", "warn"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(" ")));
  }

  const paths = resolvePaths({ PATH: "", SHELL: "/bin/zsh" }, home);
  const store = createStore(storeDir);
  const installId = await store.loadOrCreateInstallId();
  const credential: CredentialFile = {
    version: 1,
    origin: panel.origin,
    instanceId: "inst-1",
    installId,
    keyId: "key-9",
    key: KEY,
    expiresAt: "2099-01-01T00:00:00.000Z",
    account: { userId: SCOPE_USER, username: "an" },
    teams: [],
    deviceName: "laptop",
    savedAt: "2026-01-01T00:00:00.000Z",
  };
  await store.writeCredential(credential);

  const clock = { now: T0 };
  const answers = { of: (_event: UseEvent): Answer => "need" };
  panel.always("team-list", teams("T1"));
  panel.always("session-default", sessionDefault(null));
  panel.always("usage-record", {
    answer: (request) => {
      const named = (request.events as UseEvent[]).filter((event) => event.team_id !== undefined);
      return ok({ recorded: 1, duplicates: 0, ...(named.length > 0 ? { answers: named.map(answers.of) } : {}) });
    },
  });
  panel.always("sync-send", { body: ok({ answer: "have", skill_id: "skl-1" }) });

  const readSettings = async () => ({ origin: panel.origin, deviceName: "laptop", instanceId: "inst-1" });
  const start = () => {
    const api = createInventoryApi({ signal: lifetime.signal, ...(options.fetch ? { fetch: options.fetch } : {}) });
    const sync = createSkillSync({
      store,
      readSettings,
      api,
      paths,
      env: { PATH: "" },
      systemDirs: [],
      now: () => clock.now,
      signal: lifetime.signal,
      ...(options.git ? { git: options.git } : {}),
    });
    const hook = createSkillUsageHook({ store, api, sync, paths, env: { PATH: "" }, systemDirs: [], now: () => clock.now, readSettings });
    return { api, sync, hook };
  };
  let running = start();
  let turns = 0;

  /** Writes a skill folder and returns it. `files` are added beside `SKILL.md`. */
  async function folder(dir: string, files: Record<string, string | Buffer> = {}): Promise<string> {
    for (const [path, content] of Object.entries({ "SKILL.md": `# ${dir.split("/").at(-1)}\n`, ...files })) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), content);
    }
    return dir;
  }

  /** One finished turn that read the `SKILL.md` of each folder. It resolves when the hook returns, not when a send ends. */
  async function turn(dirs: readonly string[], agent: { id?: string; cwd?: string; signal?: AbortSignal; onTimeline?: () => void } = {}): Promise<void> {
    turns += 1;
    const turnId = `turn-${turns}`;
    const entries = dirs.map((dir, index) => ({
      turnId,
      seqStart: index + 1,
      item: { type: "tool_call", status: "completed", callId: `call-${turns}-${index}`, name: "Read", detail: { type: "read", filePath: join(dir, "SKILL.md") } },
    }));
    const refetch = async () => {
      agent.onTimeline?.();
      return { entries };
    };
    const context = { signal: agent.signal ?? lifetime.signal, paseo: { agents: { ref: () => ({ timeline: { refetch } }) } } } as unknown as PluginHookContext;
    await running.hook(
      {
        agent: { id: agent.id ?? "agent-1", workspaceId: null, parentAgentId: null, provider: "claude", cwd: agent.cwd ?? workspace, title: null, background: false, metadata: {} },
        turnId,
        outcome: { kind: "completed" },
      },
      context,
    );
  }

  const bodies = (route: "usage-record" | "sync-send") => panel.requests.filter((request) => request.route === route).map((request) => request.body);

  return {
    tmp,
    home,
    workspace,
    storeDir,
    panel,
    store,
    credential,
    clock,
    answers,
    logs,
    lifetime,
    paths,
    readSettings,
    folder,
    turn,
    get api() {
      return running.api;
    },
    get sync() {
      return running.sync;
    },
    /** A new plugin process over the same store and server. */
    restart() {
      running = start();
    },
    /** A user skill of Claude Code. */
    skill: (name: string, files?: Record<string, string | Buffer>) => folder(join(home, ".claude", "skills", name), files),
    /** The turn, then every send that it started. */
    async use(dirs: string | readonly string[], agent?: { id?: string; cwd?: string }): Promise<void> {
      await turn(typeof dirs === "string" ? [dirs] : dirs, agent);
      await running.sync.idle();
    },
    /** The inventory report that the plugin sends already, then every send that it started. */
    async report(workspaces: readonly string[] = []): Promise<void> {
      running.sync.afterReport(workspaces);
      await running.sync.idle();
    },
    sends: () => bodies("sync-send"),
    lastEvents: () => (bodies("usage-record").at(-1)?.events ?? []) as Record<string, unknown>[],
    /** Every file of a folder with its bytes, to show that nothing on this machine changed. */
    async snapshot(dir: string): Promise<Record<string, string>> {
      const out: Record<string, string> = {};
      for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const path = join(entry.parentPath, entry.name);
        out[path.slice(dir.length + 1)] = (await readFile(path)).toString("base64");
      }
      return out;
    },
    git(cwd: string, ...args: string[]) {
      execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore" });
    },
    async close() {
      vi.restoreAllMocks();
      lifetime.abort();
      await panel.close();
      await rm(tmp, { recursive: true, force: true });
    },
  };
}

export type SyncHarness = Awaited<ReturnType<typeof syncHarness>>;
