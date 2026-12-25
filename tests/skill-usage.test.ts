import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginHookAgent, PluginHookContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInventoryApi } from "../server/inventory-api";
import { resolvePaths } from "../server/harness-paths";
import { createSkillSync } from "../server/skill-sync";
import { createSkillUsageHook } from "../server/skill-usage";
import { createStore, type CredentialFile } from "../server/store";
import { startFakePanel, type FakePanel } from "./fake-panel";

const SECRET_KEY = "fake-usage-key";
const BODY = "usage-skill-body-9f3a";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

let tmp = "";
let panel: FakePanel;
let lifetime: AbortController;
let logs: string[];

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "skill-usage-"));
  panel = await startFakePanel();
  lifetime = new AbortController();
  logs = [];
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  lifetime.abort();
  await panel.close();
  await rm(tmp, { recursive: true, force: true });
});

function agent(extra: Partial<PluginHookAgent> = {}): PluginHookAgent {
  return {
    id: "agent-1",
    workspaceId: null,
    parentAgentId: null,
    provider: "claude",
    cwd: join(tmp, "work"),
    title: null,
    background: false,
    metadata: {},
    ...extra,
  };
}

function context(entries: unknown[]) {
  const refetch = vi.fn(async () => ({ entries }));
  const ctx = {
    signal: lifetime.signal,
    paseo: { agents: { ref: () => ({ timeline: { refetch } }) } },
  } as unknown as PluginHookContext;
  return { ctx, refetch };
}

function tool(extra: Record<string, unknown>) {
  return {
    turnId: "turn-1",
    seqStart: 4,
    item: {
      type: "tool_call",
      status: "completed",
      callId: "call-1",
      name: "Read",
      detail: { type: "shell", command: "pwd" },
      ...extra,
    },
  };
}

async function fixture(provider = "claude") {
  const home = join(tmp, "home");
  const storeDir = join(tmp, "store");
  await mkdir(storeDir, { recursive: true });
  const paths = resolvePaths({ PATH: "", SHELL: "/bin/zsh" }, home);
  const store = createStore(storeDir);
  const installId = await store.loadOrCreateInstallId();
  const credential: CredentialFile = {
    version: 1,
    origin: panel.origin,
    instanceId: "inst-1",
    installId,
    keyId: "key-9",
    key: SECRET_KEY,
    expiresAt: "2099-01-01T00:00:00.000Z",
    account: { userId: "u1", username: "an" },
    teams: [],
    deviceName: "laptop",
    savedAt: "2026-01-01T00:00:00.000Z",
  };
  await store.writeCredential(credential);
  const api = createInventoryApi({ signal: lifetime.signal });
  const scan = vi.fn();
  const hook = createSkillUsageHook({
    store,
    api,
    sync: createSkillSync({ store, api, paths, signal: lifetime.signal, readSettings: async () => ({ origin: panel.origin, deviceName: "laptop", instanceId: "inst-1" }) }),
    paths,
    env: { PATH: "" },
    systemDirs: [],
    now: () => 1_700_000_000_000,
    readSettings: async () => ({ origin: panel.origin, deviceName: "laptop", instanceId: "inst-1" }),
    scan,
  });
  return { home, store, installId, hook, scan, provider };
}

describe("agent.turn.after skill usage", () => {
  it("records a real SKILL.md read and a Skill tool call, and skips an ordinary turn", async () => {
    const { home, installId, hook, scan } = await fixture();
    const skillDir = join(home, ".claude", "skills", "alpha");
    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, "SKILL.md"), BODY);
    const cursorDir = join(home, ".cursor", "skills", "beta");
    await mkdir(cursorDir, { recursive: true });
    await writeFile(join(cursorDir, "SKILL.md"), `${BODY}-cursor`);
    panel.queue("usage-record", { body: { code: 0 } }, { body: { code: 0 } });

    const readPath = join(skillDir, "SKILL.md");
    const readCtx = context([
      tool({
        name: "Read",
        detail: { type: "read", filePath: readPath },
      }),
    ]);
    scan.mockImplementationOnce(async (args: { systemDirs?: readonly string[] }) => {
      expect(args.systemDirs).toEqual([]);
      const { scanLocatedSkills } = await import("../server/skill-scanner");
      return scanLocatedSkills({ ...args, paths: resolvePaths({ PATH: "" }, home), env: { PATH: "" }, systemDirs: [] });
    });
    await hook(
      { agent: agent(), turnId: "turn-1", outcome: { kind: "completed" } },
      readCtx.ctx,
    );
    const recorded = panel.requests.filter((request) => request.route === "usage-record");
    expect(recorded).toHaveLength(1);
    const eventId = createHash("sha256").update(`agent-1\0turn-1\0${4}\0call-1`).digest("hex");
    expect(recorded[0]?.body).toEqual({
      user_key: SECRET_KEY,
      events: [
        {
          event_id: eventId,
          machine_id: installId,
          harness: "claude",
          source: "user",
          skill_name: "alpha",
          root_kind: "claude_user",
          relative_path: "alpha/SKILL.md",
          content_hash: sha(BODY),
          used_at_ms: 1_700_000_000_000,
        },
      ],
    });
    expect(JSON.stringify(recorded[0]?.body)).not.toContain(home);

    scan.mockImplementationOnce(async () => {
      const { scanLocatedSkills } = await import("../server/skill-scanner");
      return scanLocatedSkills({
        paths: resolvePaths({ PATH: "" }, home),
        env: { PATH: "" },
        systemDirs: [],
        workspaces: [join(tmp, "work")],
      });
    });
    const skillCtx = context([
      tool({
        seqStart: 8,
        callId: "call-skill",
        name: "Skill",
        detail: { type: "unknown", input: { skill: "beta" } },
      }),
    ]);
    await hook(
      { agent: agent({ provider: "slp-cursor-peer" }), turnId: "turn-1", outcome: { kind: "completed" } },
      skillCtx.ctx,
    );
    const second = panel.requests.filter((request) => request.route === "usage-record").at(-1);
    expect(second?.body.events).toEqual([
      expect.objectContaining({
        harness: "cursor",
        source: "user",
        skill_name: "beta",
        root_kind: "cursor_user",
        relative_path: "beta/SKILL.md",
        content_hash: sha(`${BODY}-cursor`),
      }),
    ]);

    const ordinary = context([tool({})]);
    await hook({ agent: agent(), turnId: "turn-1", outcome: { kind: "completed" } }, ordinary.ctx);
    expect(scan).toHaveBeenCalledTimes(2);
    expect(panel.count("usage-record")).toBe(2);
    expect(JSON.stringify(logs)).not.toContain(SECRET_KEY);
  });

  it("skips a file outside the scanned roots and does not throw when usage recording fails", async () => {
    const { home, hook, scan } = await fixture();
    const outside = join(tmp, "outside");
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "SKILL.md"), "outside-body");
    await mkdir(join(home, ".claude", "skills", "alpha"), { recursive: true });
    await writeFile(join(home, ".claude", "skills", "alpha", "SKILL.md"), BODY);
    scan.mockImplementation(async () => {
      const { scanLocatedSkills } = await import("../server/skill-scanner");
      return scanLocatedSkills({
        paths: resolvePaths({ PATH: "" }, home),
        env: { PATH: "" },
        systemDirs: [],
      });
    });
    panel.queue("usage-record", { status: 500, body: { code: 50000 } });
    await expect(
      hook(
        { agent: agent(), turnId: "turn-1", outcome: { kind: "completed" } },
        context([
          tool({
            detail: { type: "read", filePath: join(outside, "SKILL.md") },
          }),
        ]).ctx,
      ),
    ).resolves.toBeUndefined();
    expect(panel.count("usage-record")).toBe(0);

    await expect(
      hook(
        { agent: agent(), turnId: "turn-1", outcome: { kind: "completed" } },
        context([
          tool({
            detail: { type: "read", filePath: join(home, ".claude", "skills", "alpha", "SKILL.md") },
          }),
        ]).ctx,
      ),
    ).resolves.toBeUndefined();
    expect(panel.count("usage-record")).toBe(1);
    expect(JSON.stringify(logs)).not.toContain(SECRET_KEY);
    expect(JSON.stringify(logs)).not.toContain(home);

    const skipped = context([]);
    await hook({ agent: agent(), turnId: null, outcome: { kind: "completed" } }, skipped.ctx);
    expect(skipped.refetch).not.toHaveBeenCalled();
  });

  it("resolves a relative read from the agent cwd and prefers that agent's harness", async () => {
    const { home, hook, scan } = await fixture();
    const cwd = join(tmp, "proj");
    await mkdir(join(cwd, ".cursor", "skills", "proj-skill"), { recursive: true });
    await writeFile(join(cwd, ".cursor", "skills", "proj-skill", "SKILL.md"), "proj-body");
    const memory = join(home, ".agent-memory", "skills", "alpha");
    await mkdir(memory, { recursive: true });
    await writeFile(join(memory, "SKILL.md"), BODY);
    for (const dir of [".claude/skills", ".cursor/skills", ".codex/skills"]) {
      await mkdir(join(home, dir), { recursive: true });
      await symlink(memory, join(home, dir, "alpha"));
    }
    const pack = join(home, ".agent-memory", "plugins", "pack");
    await mkdir(join(pack, ".cursor-plugin"), { recursive: true });
    await writeFile(join(pack, ".cursor-plugin", "plugin.json"), JSON.stringify({ name: "pack" }));
    await mkdir(join(pack, "skills", "pack-skill"), { recursive: true });
    await writeFile(join(pack, "skills", "pack-skill", "SKILL.md"), "pack-body");
    await cp(pack, join(home, ".cursor", "plugins", "local", "pack"), { recursive: true });
    const { scanLocatedSkills } = await import("../server/skill-scanner");
    scan.mockImplementation(async (args: Parameters<typeof scanLocatedSkills>[0]) => scanLocatedSkills(args));
    panel.queue("usage-record", { body: { code: 0 } }, { body: { code: 0 } }, { body: { code: 0 } }, { body: { code: 0 } });

    await hook(
      { agent: agent({ provider: "cursor", cwd }), turnId: "turn-1", outcome: { kind: "completed" } },
      context([
        tool({
          detail: { type: "read", filePath: ".cursor/skills/proj-skill/SKILL.md" },
        }),
      ]).ctx,
    );
    const relative = panel.requests.filter((request) => request.route === "usage-record").at(-1);
    expect(relative?.body.events).toEqual([
      expect.objectContaining({
        harness: "cursor",
        source: "project",
        skill_name: "proj-skill",
        root_kind: "cursor_project",
      }),
    ]);
    expect(JSON.stringify(relative?.body)).not.toContain(cwd);

    const reads = panel.count("usage-record");
    await hook(
      { agent: agent({ provider: "cursor", cwd: "" }), turnId: "turn-1", outcome: { kind: "completed" } },
      context([
        tool({
          callId: "call-empty",
          detail: { type: "read", filePath: ".cursor/skills/proj-skill/SKILL.md" },
        }),
      ]).ctx,
    );
    expect(panel.count("usage-record")).toBe(reads);

    await hook(
      { agent: agent({ provider: "cursor" }), turnId: "turn-1", outcome: { kind: "completed" } },
      context([
        tool({
          callId: "call-memory",
          detail: { type: "read", filePath: join(memory, "SKILL.md") },
        }),
      ]).ctx,
    );
    expect(panel.requests.filter((request) => request.route === "usage-record").at(-1)?.body.events).toEqual([
      expect.objectContaining({ harness: "cursor", source: "user", skill_name: "alpha", root_kind: "cursor_user" }),
    ]);

    await hook(
      { agent: agent({ provider: "codex" }), turnId: "turn-1", outcome: { kind: "completed" } },
      context([
        tool({
          callId: "call-codex",
          detail: { type: "read", filePath: join(memory, "SKILL.md") },
        }),
      ]).ctx,
    );
    expect(panel.requests.filter((request) => request.route === "usage-record").at(-1)?.body.events).toEqual([
      expect.objectContaining({ harness: "codex", source: "user", skill_name: "alpha", root_kind: "codex_user" }),
    ]);

    await hook(
      { agent: agent({ provider: "cursor" }), turnId: "turn-1", outcome: { kind: "completed" } },
      context([
        tool({
          callId: "call-plugin",
          detail: { type: "read", filePath: join(home, ".cursor", "plugins", "local", "pack", "skills", "pack-skill", "SKILL.md") },
        }),
      ]).ctx,
    );
    expect(panel.requests.filter((request) => request.route === "usage-record").at(-1)?.body.events).toEqual([
      expect.objectContaining({
        harness: "cursor",
        source: "third_party_plugin",
        skill_name: "pack-skill",
        root_kind: "cursor_third_party",
        relative_path: "pack/skills/pack-skill/SKILL.md",
      }),
    ]);
    expect(JSON.stringify(panel.requests.filter((request) => request.route === "usage-record").at(-1)?.body)).not.toContain(home);
  });

  it("uses the deepest tool marker when a parent directory repeats an earlier one", async () => {
    const { home, hook, scan } = await fixture();
    const skill = join(home, ".agent-memory", "skills", "demo");
    await mkdir(skill, { recursive: true });
    await writeFile(join(skill, "SKILL.md"), BODY);
    await mkdir(join(home, ".claude", "skills"), { recursive: true });
    await mkdir(join(home, ".cursor", "skills"), { recursive: true });
    await symlink(skill, join(home, ".claude", "skills", "demo"));
    await symlink(skill, join(home, ".cursor", "skills", "demo"));
    const nested = join(tmp, ".claude", "work", ".cursor", "skills", "demo");
    await mkdir(join(tmp, ".claude", "work", ".cursor", "skills"), { recursive: true });
    await symlink(skill, nested);
    const { scanLocatedSkills } = await import("../server/skill-scanner");
    scan.mockImplementation(async (args: Parameters<typeof scanLocatedSkills>[0]) => scanLocatedSkills(args));
    panel.queue("usage-record", { body: { code: 0 } });
    await hook(
      { agent: agent({ provider: "omp" }), turnId: "turn-1", outcome: { kind: "completed" } },
      context([
        tool({
          callId: "call-nested",
          detail: { type: "read", filePath: join(nested, "SKILL.md") },
        }),
      ]).ctx,
    );
    expect(panel.requests.filter((request) => request.route === "usage-record").at(-1)?.body.events).toEqual([
      expect.objectContaining({ harness: "cursor", source: "user", skill_name: "demo", root_kind: "cursor_user" }),
    ]);
  });
});

describe("agent.turn.after plugin skill calls", () => {
  async function pluginFixture() {
    const base = await fixture();
    const install = join(base.home, ".claude", "plugins", "cache", "market", "pengi", "5.3.3");
    await mkdir(join(install, "skills", "pengi"), { recursive: true });
    await writeFile(join(install, "skills", "pengi", "SKILL.md"), `${BODY}-plugin`);
    await writeFile(
      join(base.home, ".claude", "plugins", "installed_plugins.json"),
      JSON.stringify({ version: 2, plugins: { "pengi@market": [{ scope: "user", installPath: install, version: "5.3.3" }] } }),
    );
    base.scan.mockImplementation(async () => {
      const { scanLocatedSkills } = await import("../server/skill-scanner");
      return scanLocatedSkills({ paths: resolvePaths({ PATH: "" }, base.home), env: { PATH: "" }, systemDirs: [] });
    });
    panel.queue("usage-record", { body: { code: 0 } }, { body: { code: 0 } }, { body: { code: 0 } });
    return base;
  }

  const skillCall = (skill: string, callId: string) =>
    tool({ seqStart: 9, callId, name: "Skill", detail: { type: "plain_text", label: skill, icon: "sparkles", text: "Launching skill" } });
  const run = (hook: Awaited<ReturnType<typeof fixture>>["hook"], skill: string, callId: string) =>
    hook({ agent: agent(), turnId: "turn-1", outcome: { kind: "completed" } }, context([skillCall(skill, callId)]).ctx);
  const lastEvents = () => panel.requests.filter((request) => request.route === "usage-record").at(-1)?.body.events;

  it("counts <plugin>:<skill> for the plugin skill even when a user skill shares the skill name", async () => {
    const { home, hook } = await pluginFixture();
    const pluginSkill = join(home, ".claude", "plugins", "cache", "market", "pengi", "5.3.3", "skills", "architect");
    await mkdir(pluginSkill, { recursive: true });
    await writeFile(join(pluginSkill, "SKILL.md"), `${BODY}-architect`);
    await mkdir(join(home, ".claude", "skills", "architect"), { recursive: true });
    await writeFile(join(home, ".claude", "skills", "architect", "SKILL.md"), BODY);
    await run(hook, "pengi:architect", "call-a");
    expect(lastEvents()).toEqual([
      expect.objectContaining({
        harness: "claude",
        source: "third_party_plugin",
        skill_name: "architect",
        root_kind: "claude_plugin",
        relative_path: "pengi/skills/architect/SKILL.md",
        content_hash: sha(`${BODY}-architect`),
      }),
    ]);
  });

  it("records nothing for a plugin or skill that is not installed", async () => {
    const { hook } = await pluginFixture();
    await run(hook, "pengi:missing", "call-b");
    await run(hook, "other:pengi", "call-c");
    expect(panel.count("usage-record")).toBe(0);
  });

  it("matches a plain name to a user skill first and to the plugin skill only when no user skill has it", async () => {
    const { home, hook } = await pluginFixture();
    await run(hook, "pengi", "call-d");
    expect(lastEvents()).toEqual([expect.objectContaining({ source: "third_party_plugin", root_kind: "claude_plugin" })]);
    await mkdir(join(home, ".claude", "skills", "pengi"), { recursive: true });
    await writeFile(join(home, ".claude", "skills", "pengi", "SKILL.md"), BODY);
    await run(hook, "pengi", "call-e");
    expect(lastEvents()).toEqual([expect.objectContaining({ source: "user", root_kind: "claude_user", relative_path: "pengi/SKILL.md" })]);
  });
});
