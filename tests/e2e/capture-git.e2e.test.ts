import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createGitCapture } from "../../server/capture-git";
import { createCaptureUploader } from "../../server/capture-uploader";
import { openQueue } from "../../server/recorder-queue.mjs";
import { sleep } from "../support/recorder-harness";
import { openCaptureChannel } from "./support/capture-channel";

/**
 * Opt-in end-to-end run of the git state of a pane against Core's capture side (master, with the manifest): the real device channel,
 * the real uploader and git capture, a real repo in a temp folder. 20,000 untracked files and a 50 MB file go up as a manifest and
 * chunks, come back through the blob route, and a replay from the remote and Core's answers hashes to the recorded `tree_hash`.
 *   PAM_E2E=1 PAM_E2E_CORE_DIR=<Agent-Memory checkout> npx vitest run tests/e2e/capture-git.e2e.test.ts
 */
const E2E = process.env.PAM_E2E === "1" && !!process.env.PAM_E2E_CORE_DIR;
const BIG = Number(process.env.PAM_E2E_BIG ?? 50 * 1024 * 1024);
const FILES = Number(process.env.PAM_E2E_FILES ?? 20_000);

describe.skipIf(!E2E)("capture: git state of a pane, from the repo to Core", () => {
  let root = "";
  let core: ChildProcess;
  let info: { port: number; bearer: string; deviceKey: string; ownerKey: string };
  let channel: Awaited<ReturnType<typeof openCaptureChannel>>;
  const env = () => ({ ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "empty-gitconfig"), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" });
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { env: env(), encoding: "utf8" }).trim();
  const coreCall = async (path: string, body: unknown) => {
    const res = await fetch(`http://127.0.0.1:${info.port}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-tdai-service-id": "default", "x-tdai-user-key": info.ownerKey, authorization: info.bearer }, body: JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as { data?: Record<string, any> } };
  };

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "am-capture-git-e2e-"));
    const coreWork = join(root, "core");
    const coreDir = existsSync(join(process.env.PAM_E2E_CORE_DIR!, "MemoryCore")) ? join(process.env.PAM_E2E_CORE_DIR!, "MemoryCore") : process.env.PAM_E2E_CORE_DIR!;
    core = spawn("npx", ["tsx", "src/device-capture/e2e-server.ts", coreWork], { cwd: coreDir, stdio: "ignore" });
    for (let i = 0; i < 300 && !info; i++) {
      try {
        info = JSON.parse(await readFile(join(coreWork, "core.json"), "utf8"));
      } catch {
        await sleep(100);
      }
    }
    if (!info) throw new Error("Core harness did not start");
    channel = await openCaptureChannel({ port: info.port, key: info.deviceKey });
    await channel.waitSynced();
  }, 180_000);

  afterAll(async () => {
    channel?.close();
    core?.kill("SIGTERM");
    await sleep(300);
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("a linked pane sends its checkpoint and changes with the turn; a 50 MB untracked file comes back byte for byte; a quiet turn sends no git", async () => {
    const data = join(root, "recorder-data");
    await mkdir(data, { recursive: true });
    const queue = openQueue(data);
    const bare = join(root, "origin.git");
    git(root, "init", "-q", "--bare", "-b", "main", bare);
    const ws = join(root, "ws");
    git(root, "clone", "-q", bare, ws);
    await writeFile(join(ws, "readme"), "hello\n");
    git(ws, "add", "-A");
    git(ws, "commit", "-qm", "init");
    git(ws, "push", "-q", "origin", "HEAD:main");
    // As in a clone of a remote that has a default branch: the anchor of the first checkpoint is the merge base with it.
    git(ws, "fetch", "-q", "origin");
    git(ws, "remote", "set-head", "origin", "main");

    Object.assign(process.env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "empty-gitconfig") });
    const uploader = createCaptureUploader({
      dir: root,
      queueDir: data,
      post: channel.transport.post,
      postPart: channel.transport.postPart,
      injections: { list: async () => [] },
      gitCapture: { ...createGitCapture({ dir: join(root, "git-spool"), now: Date.now }), enabled: () => true },
      now: Date.now,
      settleMs: 0,
      log: () => {},
    });
    await uploader.start();
    const turn = async (n: number) => {
      const agent = "pane-1";
      queue.append({ kind: "open", ex: `${agent}-${n}`, tool: "claude", agent, pid: null });
      queue.append({ kind: "req", ex: `${agent}-${n}`, tool: "claude", host: "api.anthropic.com", agent, pid: null, raw: Buffer.from("POST /v1/messages HTTP/1.1\r\n\r\n{}").toString("base64") });
      queue.append({ kind: "res", ex: `${agent}-${n}`, tool: "claude", agent, pid: null, status: 200, raw: Buffer.from("HTTP/1.1 200 OK\r\n\r\n{}").toString("base64") });
      await uploader.noteTurnEnd({ tool: "claude", session: agent, agent, cwd: ws, task: "task-1" });
      for (let i = 0; i < 600 && uploader.status().pendingMarks > 0; i++) {
        await uploader.tick();
        await sleep(100);
      }
    };
    const turns = async () => ((await coreCall("/v1/devices/history", { limit: 10 })).json.data!.turns as { turn_id: string; git?: any }[]).sort((a, b) => a.turn_id.localeCompare(b.turn_id));
    /** A blob of a turn as a replay reads it: through the blob route, in slices. */
    const blob = async (turn_id: string, ref: { sha256: string; size: number }) => {
      const parts: Buffer[] = [];
      for (let offset = 0; offset < ref.size; ) {
        const slice = (await coreCall("/v1/devices/history-git-blob", { turn_id, sha256: ref.sha256, offset, length: 4 * 1024 * 1024 })).json.data!;
        const bytes = Buffer.from(slice.data as string, "base64");
        expect(bytes.length).toBeGreaterThan(0);
        parts.push(bytes);
        offset += bytes.length;
      }
      const all = Buffer.concat(parts);
      expect(createHash("sha256").update(all).digest("hex")).toBe(ref.sha256);
      return all;
    };
    const bytesOf = async (turn_id: string, v: string | { sha256: string; size: number } | undefined) => (v === undefined ? Buffer.alloc(0) : typeof v === "string" ? Buffer.from(v, "base64") : blob(turn_id, v));

    // 20,000 untracked files: far above what one capture message of 64 KiB could hold as a list.
    for (let d = 0; d < 100; d++) mkdirSync(join(ws, `d${d}`), { recursive: true });
    for (let i = 0; i < FILES; i++) writeFileSync(join(ws, `d${i % 100}/f-${i}.txt`), i % 100 === 0 ? randomBytes(9000) : `note ${i}\n`);
    const big = randomBytes(BIG);
    await writeFile(join(ws, "big.bin"), big);
    await turn(1);
    await turn(2);
    await writeFile(join(ws, "readme"), "edited\n");
    git(ws, "commit", "-qam", "c1");
    await turn(3);

    const held = await turns();
    expect(held).toHaveLength(3);
    const first = held.find((t) => t.git?.manifest)!;
    // The mark is small: the manifest by reference, the pane and the hash, nothing else.
    expect(first.git).toMatchObject({ pane: "pane-1", tree_hash: expect.stringMatching(/^[0-9a-f]{64}$/), manifest: { sha256: expect.any(String), size: expect.any(Number) } });
    expect(first.git.checkpoint).toBeUndefined();
    const manifest = JSON.parse((await blob(first.turn_id, first.git.manifest)).toString("utf8"));
    expect(manifest.checkpoint.repos[0]).toMatchObject({ path: ".", anchor: expect.any(String) });
    expect(manifest.changes.repos[0].untracked).toHaveLength(FILES + 1);
    const file = manifest.changes.repos[0].untracked.find((u: { path: string }) => u.path === "big.bin");
    expect(file.data).toMatchObject({ sha256: createHash("sha256").update(big).digest("hex"), size: BIG });
    // The quiet turn stores no git state; the commit stores a checkpoint with no anchor.
    expect(held.filter((t) => !t.git)).toHaveLength(1);
    expect(held.filter((t) => t.git?.manifest)).toHaveLength(2);
    const second = held.find((t) => t.git?.manifest && t !== first)!;
    expect(JSON.parse((await blob(second.turn_id, second.git.manifest)).toString("utf8")).checkpoint.repos[0].anchor).toBeUndefined();

    // A replay from the remote and Core's answers alone: the anchor, the patch, the changes. Its hash is the recorded one.
    const dest = join(root, "replay");
    git(root, "clone", "-q", bare, dest);
    git(dest, "checkout", "-q", manifest.checkpoint.repos[0].anchor);
    const patch = await bytesOf(first.turn_id, manifest.checkpoint.repos[0].patch);
    if (patch.length > 0) execFileSync("git", ["-C", dest, "apply", "--binary", "-"], { input: patch, env: env() });
    for (const u of manifest.changes.repos[0].untracked) {
      const full = join(dest, u.path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, await bytesOf(first.turn_id, u.data));
      chmodSync(full, u.mode);
    }
    const replayed = await createGitCapture({ dir: join(root, "replay-spool"), now: Date.now }).take({ cwd: dest, task: "r", pane: "r", prev: undefined });
    expect(replayed.git!.tree_hash).toBe(first.git.tree_hash);
  }, 900_000);

  it("a master repo with a submodule that is not initialised: the checkpoint lists only the initialised one, and Core's replay-turn command rebuilds the workspace to the recorded hash", async () => {
    const gitEnv = env();
    const make = async (name: string, files: Record<string, string>) => {
      const bare = join(root, `${name}.git`);
      git(root, "init", "-q", "--bare", "-b", "main", bare);
      const seed = join(root, `${name}-seed`);
      git(root, "clone", "-q", bare, seed);
      for (const [f, t] of Object.entries(files)) await writeFile(join(seed, f), t);
      git(seed, "add", "-A");
      git(seed, "commit", "-qm", "init");
      git(seed, "push", "-q", "origin", "HEAD:main");
      return bare;
    };
    const task = await make("sub-task", { readme: "task\n" });
    const other = await make("sub-other", { readme: "other\n" });
    const masterBare = await make("master", { readme: "master\n" });
    const seed = join(root, "master-seed");
    const allow = ["-c", "protocol.file.allow=always"];
    execFileSync("git", ["-C", seed, ...allow, "submodule", "-q", "add", "-b", "main", task, "task"], { env: gitEnv });
    execFileSync("git", ["-C", seed, ...allow, "submodule", "-q", "add", "-b", "main", other, "libs/other"], { env: gitEnv });
    git(seed, "commit", "-qm", "subs");
    git(seed, "push", "-q", "origin", "HEAD:main");
    const ws = join(root, "master-ws");
    git(root, "clone", "-q", masterBare, ws);
    // Only the task submodule is initialised on this machine; libs/other stays an empty folder.
    execFileSync("git", ["-C", ws, ...allow, "submodule", "-q", "update", "--init", "--", "task"], { env: gitEnv });
    await writeFile(join(ws, "task/work.txt"), "work in progress\n");
    await writeFile(join(ws, "notes.md"), "master note\n");

    const data = join(root, "recorder-data-two");
    await mkdir(data, { recursive: true });
    await mkdir(join(root, "uploader-two"), { recursive: true });
    const queue = openQueue(data);
    Object.assign(process.env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "empty-gitconfig") });
    const uploader = createCaptureUploader({
      dir: join(root, "uploader-two"),
      queueDir: data,
      post: channel.transport.post,
      postPart: channel.transport.postPart,
      injections: { list: async () => [] },
      gitCapture: { ...createGitCapture({ dir: join(root, "git-spool-two"), now: Date.now }), enabled: () => true },
      now: Date.now,
      settleMs: 0,
      log: () => {},
    });
    await uploader.start();
    const agent = "pane-2";
    queue.append({ kind: "open", ex: `${agent}-1`, tool: "claude", agent, pid: null });
    queue.append({ kind: "req", ex: `${agent}-1`, tool: "claude", host: "api.anthropic.com", agent, pid: null, raw: Buffer.from("POST /v1/messages HTTP/1.1\r\n\r\n{}").toString("base64") });
    queue.append({ kind: "res", ex: `${agent}-1`, tool: "claude", agent, pid: null, status: 200, raw: Buffer.from("HTTP/1.1 200 OK\r\n\r\n{}").toString("base64") });
    await uploader.noteTurnEnd({ tool: "claude", session: agent, agent, cwd: join(ws, "task"), task: "task-2" });
    for (let i = 0; i < 600 && uploader.status().pendingMarks > 0; i++) {
      await uploader.tick();
      await sleep(100);
    }

    const held = ((await coreCall("/v1/devices/history", { limit: 10, session_id: agent })).json.data!.turns as { turn_id: string; git?: any }[]).filter((t) => t.git?.manifest);
    expect(held).toHaveLength(1);
    const slice = (await coreCall("/v1/devices/history-git-blob", { turn_id: held[0]!.turn_id, sha256: held[0]!.git.manifest.sha256, offset: 0, length: Math.max(held[0]!.git.manifest.size, 1) })).json.data!;
    const manifest = JSON.parse(Buffer.from(slice.data as string, "base64").toString("utf8"));
    expect(manifest.checkpoint.initialized).toEqual(["task"]);
    expect(Object.keys(manifest.checkpoint.submodules).sort()).toEqual(["libs/other", "task"]);

    // The command of Core's checkout reads the turn back through the history routes and compares its rebuilt hash with the recorded one.
    const coreDir = existsSync(join(process.env.PAM_E2E_CORE_DIR!, "MemoryCore")) ? join(process.env.PAM_E2E_CORE_DIR!, "MemoryCore") : process.env.PAM_E2E_CORE_DIR!;
    const into = join(root, "replayed");
    const out = spawnSync("npm", ["run", "--silent", "replay-turn", "--", "--turn", held[0]!.turn_id, "--into", into], {
      cwd: coreDir,
      encoding: "utf8",
      env: { ...gitEnv, AM_URL: `http://127.0.0.1:${info.port}`, AM_USER_KEY: info.ownerKey, AM_GATEWAY_TOKEN: info.bearer.replace(/^Bearer /i, ""), AM_SERVICE_ID: "default" },
    });
    expect(out.status, `${out.stdout}\n${out.stderr}`).toBe(0);
    expect(out.stdout).toContain(held[0]!.git.tree_hash);
    expect(await readFile(join(into, "task/work.txt"), "utf8")).toBe("work in progress\n");
    expect(existsSync(join(into, "libs/other/readme"))).toBe(false);
  }, 300_000);
});
