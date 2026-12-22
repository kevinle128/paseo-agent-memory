import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDeviceAgent, type DeviceAgent } from "../../server/device-agent";
import { ensureDataDir } from "../../server/data-dir";
import { resolvePaths } from "../../server/harness-paths";
import { createInventoryApi } from "../../server/inventory-api";
import { createInventorySync } from "../../server/inventory-sync";
import type { Keychain } from "../../server/login-store";
import { createManagedHome } from "../../server/managed-home";
import { createSkillCopies } from "../../server/skill-copies";
import { scanLocatedSkills, scanLocalSkills } from "../../server/skill-scanner";
import { createStore } from "../../server/store";
import { createWorkQueue } from "../../server/work-queue";

/**
 * Opt-in end-to-end run of a skill copy between two users, on a real Core and a real Panel:
 *   PAM_E2E_CORE_DIR=<checkout of MemoryCore, dependencies installed>  npx vitest run tests/e2e/skill-copy.e2e.test.ts
 * `PAM_E2E_PANEL_DIR` defaults to the MemoryPanel folder beside it. Every machine is the plugin's own code on a
 * temporary home with a fake keychain; a run is only ever started by Core, never by the test.
 */
const CORE_DIR = process.env.PAM_E2E_CORE_DIR ?? "";
const PANEL_DIR = process.env.PAM_E2E_PANEL_DIR ?? join(CORE_DIR, "..", "MemoryPanel");
const CORE_PORT = Number(process.env.PAM_E2E_PORT ?? 18561);
const PANEL_PORT = CORE_PORT + 1;
const CORE = `http://127.0.0.1:${CORE_PORT}`;
const PANEL = `http://127.0.0.1:${PANEL_PORT}`;

class FakeKeychain implements Keychain {
  async read() { return null; }
  async write() { throw new Error("User interaction is not allowed"); }
  async remove() {}
}

async function waitFor<T>(what: string, fn: () => Promise<T | false | undefined | null> | T | false | undefined | null, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function write(path: string, content: string, mode?: number) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, mode ? { mode } : undefined);
}

/** Path and SHA-256 of every file under `dir`. */
async function hashes(dir: string, root = dir): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) Object.assign(out, await hashes(path, root));
    else out[relative(root, path)] = createHash("sha256").update(await readFile(path)).digest("hex");
  }
  return out;
}

describe.skipIf(!CORE_DIR)("skill copy between two users on a real Core and Panel", () => {
  let work: string;
  let core: ChildProcess | undefined;
  let panel: ChildProcess | undefined;
  let adminKey: string;
  let starts = 0;
  const machines: { key: string; offline(): Promise<void> }[] = [];
  const logs: string[] = [];
  let an: Machine;
  let binh: Machine;
  let out: Machine;

  function start(cwd: string, entry: string, env: Record<string, string>, ready: (output: string) => boolean | Promise<boolean>) {
    const child = spawn("node", ["--import", "tsx", entry], { cwd, env: { PATH: process.env.PATH!, HOME: work, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout!.on("data", (c: Buffer) => (output += c.toString()));
    child.stderr!.on("data", (c: Buffer) => (output += c.toString()));
    return waitFor(`${entry} ready`, () => ready(output), 120_000).then(
      () => child,
      (error: Error) => {
        child.kill("SIGKILL");
        throw new Error(`${error.message}\n${output.slice(-1500)}`);
      },
    );
  }

  async function kill(child: ChildProcess | undefined) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const gone = new Promise((r) => child.once("exit", r));
    child.kill("SIGTERM");
    const force = setTimeout(() => child.kill("SIGKILL"), 5_000);
    await gone;
    clearTimeout(force);
  }

  async function startCore() {
    starts += 1;
    core = await start(CORE_DIR, join(__dirname, "support", "core-launcher.ts"), {
      PORT: String(CORE_PORT), WORK_DIR: join(work, "data"), KEYS_FILE: join(work, `keys-${starts}.json`),
    }, (output) => output.includes("READY"));
  }

  const restartCore = async () => {
    await kill(core);
    await startCore();
  };

  async function corePost(path: string, body: unknown, key = adminKey) {
    const response = await fetch(`${CORE}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-tdai-service-id": "default", ...(key ? { "x-tdai-user-key": key } : {}) },
      body: JSON.stringify(body),
    });
    const answer = (await response.json()) as { code: number; message: string; data: any };
    expect([path, answer.code]).toEqual([path, 0]);
    return answer.data;
  }

  async function machine(name: string, teamId: string) {
    const user = await corePost("/v3/meta/user/create", { username: name });
    await corePost("/v3/meta/team-member/add", { team_id: teamId, user_id: user.user_id, role: "member" });
    const issued = await corePost("/v3/meta/user-key/create", {
      user_id: user.user_id, name: `paseo:${name}`, kind: "device", expires_at: new Date(Date.now() + 30 * 86400_000).toISOString(),
    });
    const home = await realpath(await mkdtemp(join(work, `${name}-home-`)));
    const dir = join(home, "plugin-data");
    await ensureDataDir(dir);
    const env = { PATH: join(work, "no-such-bin"), HOME: home, USER: name, AGENT_MEMORY_CORE_URL: CORE };
    const paths = resolvePaths(env, home);
    const store = createStore(dir);
    // The id a login stores is the one the inventory report and the device channel carry.
    const installId = await store.loadOrCreateInstallId();
    await store.writeCredential({
      version: 1, origin: PANEL, instanceId: "default", installId, keyId: issued.key_id, key: issued.key_value,
      expiresAt: new Date(Date.now() + 30 * 86400_000).toISOString(), account: { userId: user.user_id, username: name },
      teams: [], deviceName: name, savedAt: new Date().toISOString(),
    });
    const lifetime = new AbortController();
    const api = createInventoryApi({ signal: lifetime.signal });
    const enqueue = createWorkQueue();
    const managed = createManagedHome({ store, paths, env, systemDirs: [], detect: async () => ["claude"], enqueue });
    const copies = createSkillCopies({
      store, readSettingsOrigin: async () => PANEL, api, paths, env, dir, enqueue,
      reconcile: () => managed.reconcileOnce(),
      scan: (args) => scanLocatedSkills({ ...args, env, systemDirs: [] }),
      now: Date.now, log: (m) => logs.push(`${name}: ${m}`),
    });
    const inventory = createInventorySync({
      store, api, paths, env,
      readSettings: async () => ({ origin: PANEL, originError: undefined, deviceName: name, instanceId: "default" }) as never,
      scan: (args) => scanLocalSkills({ ...args, env, systemDirs: [] }),
    });
    let agent: DeviceAgent | undefined;
    const self = {
      name, home, dir, copies, key: issued.key_value as string, installId,
      report: () => inventory.rescan([]),
      /** The plugin starts: it opens the device channel, and Core can nudge it. */
      async online() {
        agent = createDeviceAgent({
          store, dir, paths, env, platform: "linux", keychain: new FakeKeychain(), watchMs: 500,
          readSettingsOrigin: async () => PANEL, now: Date.now, log: (m) => logs.push(`${name}: ${m}`),
          onSkillCopies: (cause) => (cause === "open" ? copies.opened() : copies.nudged()),
        });
        await agent.start();
      },
      async offline() {
        await agent?.stop();
        agent = undefined;
      },
    };
    machines.push(self);
    return self;
  }
  type Machine = Awaited<ReturnType<typeof machine>>;

  const skillDir = (m: Machine, name: string) => join(m.home, ".claude", "skills", name);
  const installed = (m: Machine, name: string) => join(m.home, ".agent-memory", "skills", name);

  /** An has a skill with a script and a secret file, and has reported it. */
  async function share(name: string, body = `---\nname: ${name}\n---\nSteps of ${name}.\n`) {
    await write(join(skillDir(an, name), "SKILL.md"), body);
    await write(join(skillDir(an, name), "scripts", "run.sh"), "#!/bin/sh\necho ok\n", 0o755);
    await write(join(skillDir(an, name), ".env"), "TOKEN=invented\n");
    await an.report();
  }

  const teamSkill = async (m: Machine, name: string) => (await m.copies.teamSkills()).skills.find((s) => s.name === name);

  async function ask(name: string) {
    const skill = await waitFor(`${name} listed`, () => teamSkill(binh, name));
    const result = await binh.copies.copy(skill.inventory_id);
    expect(result.ok).toBe(true);
    return waitFor("request in the list", () => result.state.copies.find((c) => c.name === name));
  }

  /** What Binh's plugin already knows; asking with `refresh` would start a run, which only Core may do. */
  const copyOf = async (name: string) => (await binh.copies.copies()).copies.find((c) => c.name === name);
  const arrived = (name: string) => waitFor(`${name} installed`, async () => (await copyOf(name))?.status === "installed");

  async function sameSkill(name: string) {
    const sent = await hashes(skillDir(an, name));
    delete sent[".env"];
    expect(await hashes(installed(binh, name))).toEqual(sent);
    expect(await realpath(skillDir(binh, name))).toBe(installed(binh, name));
  }

  beforeAll(async () => {
    work = await realpath(await mkdtemp(join(tmpdir(), "pam-e2e-copy-")));
    await startCore();
    adminKey = JSON.parse(await readFile(join(work, "keys-1.json"), "utf8")).adminKey;
    const instances = join(work, "instances.json");
    await writeFile(instances, JSON.stringify({ instances: [{ id: "default", name: "e2e", gateway_endpoint: CORE, api_key: "e2e-bearer" }] }));
    panel = await start(PANEL_DIR, "src/index.ts", {
      HOST: "127.0.0.1", PORT: String(PANEL_PORT), METADATA_INSTANCES_CONFIG: instances,
      PANEL_AUTH_IDENTITY_STORE_PATH: join(work, "panel", "identities.json"), TDAI_AGENT_TEMPLATE_DIR: join(work, "panel", "templates"),
    }, async () => fetch(PANEL).then(() => true, () => false));
    const admin = await corePost("/v3/meta/auth/verify", { user_key: adminKey });
    const owner = admin.user_id ?? admin.user?.user_id;
    const team = await corePost("/v3/meta/team/create", { name: "shared", owner_user_id: owner });
    const other = await corePost("/v3/meta/team/create", { name: "other", owner_user_id: owner });
    an = await machine("an", team.team_id);
    binh = await machine("binh", team.team_id);
    out = await machine("out", other.team_id);
  }, 240_000);

  afterAll(async () => {
    for (const m of machines) await m.offline().catch(() => undefined);
    await kill(panel);
    await kill(core);
    if (work) await rm(work, { recursive: true, force: true });
  }, 60_000);

  it("lists An's skill to a teammate and to nobody else", async () => {
    await share("release-notes");
    expect(await teamSkill(binh, "release-notes")).toMatchObject({ owner_name: "an", online: false });
    expect(await out.copies.teamSkills()).toMatchObject({ ok: true, skills: [] });
  }, 60_000);

  it("copies at once while An is online: every file but the secret one", async () => {
    await an.online();
    await binh.online();
    await waitFor("An online", async () => (await teamSkill(binh, "release-notes"))?.online);
    await ask("release-notes");

    await arrived("release-notes");
    await sameSkill("release-notes");
    // The hash of the report and the hash of what was sent are of the same bytes.
    expect(await copyOf("release-notes")).toMatchObject({ changed: false });
    await waitFor("An told", async () => (await an.copies.copies()).given.some((g) => g.requesterName === "binh"));
    expect((await binh.copies.copies()).count).toBe(1);
  }, 90_000);

  it("waits while An is offline, and delivers when An's plugin connects, with no press", async () => {
    await share("deploy-check");
    await an.offline();
    await waitFor("An offline", async () => (await teamSkill(binh, "deploy-check"))?.online === false);
    expect(await ask("deploy-check")).toMatchObject({ status: "waiting", ownerOnline: false });
    await new Promise((r) => setTimeout(r, 1_500));
    expect(await copyOf("deploy-check")).toMatchObject({ status: "waiting" });

    await an.online();
    await arrived("deploy-check");
    await sameSkill("deploy-check");
  }, 90_000);

  it("says the skill changed when the owner edited it after the choice", async () => {
    await share("edited-later");
    await an.offline();
    await ask("edited-later");
    await write(join(skillDir(an, "edited-later"), "SKILL.md"), "---\nname: edited-later\n---\nNewer steps.\n");

    await an.online();
    await arrived("edited-later");
    await sameSkill("edited-later");
    expect(await copyOf("edited-later")).toMatchObject({ changed: true });
  }, 90_000);

  it("changes nothing when the name is taken until Replace, and keeps a backup", async () => {
    await write(join(installed(binh, "lint"), "SKILL.md"), "Binh's own lint.\n");
    await share("lint");
    await ask("lint");

    await waitFor("choice needed", async () => (await copyOf("lint"))?.needsChoice);
    expect(await readFile(join(installed(binh, "lint"), "SKILL.md"), "utf8")).toBe("Binh's own lint.\n");

    const copy = (await copyOf("lint"))!;
    expect((await binh.copies.resolve(copy.copyId, "replace")).ok).toBe(true);
    await sameSkill("lint");
    const [backup] = await readdir(join(binh.dir, "skill-backups"));
    expect(await readFile(join(binh.dir, "skill-backups", backup!, "agent-memory", "lint", "SKILL.md"), "utf8")).toBe("Binh's own lint.\n");
  }, 90_000);

  it("delivers one copy after a Core restart between the request and the send", async () => {
    await share("after-restart-a");
    await an.offline();
    await ask("after-restart-a");
    await restartCore();

    await an.online();
    await arrived("after-restart-a");
    await sameSkill("after-restart-a");
  }, 180_000);

  it("delivers one copy after a Core restart between the send and the install", async () => {
    await share("after-restart-b");
    await binh.offline();
    await an.offline();
    await an.online();
    await ask("after-restart-b");
    await waitFor("sent", async () => (await an.copies.copies()).given.some((g) => g.name === "after-restart-b"));
    await restartCore();

    await binh.online();
    await waitFor("installed", async () => (await copyOf("after-restart-b"))?.status === "installed", 60_000);
    await sameSkill("after-restart-b");
    const skills = await readdir(join(binh.home, ".agent-memory", "skills"));
    expect(skills.filter((n) => n.includes("after-restart-b"))).toEqual(["after-restart-b"]);
  }, 180_000);

  it("gives the outsider nothing from any route", async () => {
    await share("private-one");
    await an.offline();
    const source = (await teamSkill(binh, "private-one"))!;
    const open = await ask("private-one");
    const call = async (route: string, body: Record<string, unknown>) => {
      const response = await fetch(`${PANEL}/api/v1/skill/${route}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-tdai-service-id": "default", "x-tdai-user-key": out.key },
        body: JSON.stringify(body),
      });
      return (await response.json()) as { code: number; data?: { items?: unknown[] } };
    };
    const mine = { copy_id: open.copyId, machine_id: out.installId };

    expect((await call("team-skills/list", {})).data).toEqual({ items: [] });
    expect((await call("skill-copy/list", { machine_id: out.installId })).data).toEqual({ items: [] });
    expect((await call("skill-copy/request", { inventory_id: source.inventory_id, machine_id: out.installId })).code).toBe(40_401);
    expect((await call("skill-copy/send", { ...mine, reason: "not_found" })).code).toBe(40_401);
    expect((await call("skill-copy/get", mine)).code).toBe(40_401);
    expect((await call("skill-copy/close", { ...mine, result: "cancelled" })).code).toBe(40_401);
    expect(await copyOf("private-one")).toMatchObject({ status: "waiting" });
  }, 90_000);
});
