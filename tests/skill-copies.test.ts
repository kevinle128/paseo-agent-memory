/**
 * Copies of skills between two machines, each with its own home, against an in-memory server that
 * follows the Core contract. The real client, scanner, file reader and managed-home pass run.
 */
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePaths } from "../server/harness-paths";
import { createInventoryApi } from "../server/inventory-api";
import { createManagedHome } from "../server/managed-home";
import { createSkillCopies, type SkillCopiesDeps } from "../server/skill-copies";
import { holdsSecret, SECRET_PATTERNS } from "../server/skill-secrets";
import { scanLocatedSkills } from "../server/skill-scanner";
import { createStore, type CredentialFile, type Store } from "../server/store";
import { createWorkQueue } from "../server/work-queue";

const ORIGIN = "https://panel.test";
const NOW = Date.parse("2026-12-22T00:00:00Z");
const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

interface Copy {
  copy_id: string;
  owner: string;
  requester: string;
  name: string;
  status: string;
  reason: string | null;
  sent_hash: string | null;
  requested_hash: string;
  files: { path: string; content: string; encoding: "utf-8" | "base64"; is_executable: boolean }[];
}

/** The server side of the contract, for two users: `an` owns, `binh` requests. */
class FakeCore {
  copies: Copy[] = [];
  calls: string[] = [];
  /** Routes that answer with this envelope instead. */
  broken = new Map<string, { status: number; body: unknown }>();
  skill = { name: "notes", hash: sha("SKILL") };

  fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const route = String(url).replace(`${ORIGIN}/api/v1/skill/`, "");
    const body = JSON.parse(String(init!.body));
    const user = String((init!.headers as Record<string, string>)["x-tdai-user-key"]).replace("key-", "");
    this.calls.push(`${user} ${route}`);
    const broken = this.broken.get(route);
    if (broken) return Response.json(broken.body, { status: broken.status });
    const reply = (data: unknown) => Response.json({ code: 0, data });
    const refuse = (code: number) => Response.json({ code, message: "no" }, { status: 502 });

    if (route === "team-skills/list") {
      return reply({
        items: [{
          inventory_id: 7, owner_user_id: "an", owner_name: "An", name: this.skill.name, content_hash: this.skill.hash,
          harness: "claude", online: true, reported_at_ms: NOW,
        }],
      });
    }
    if (route === "skill-copy/request") {
      const copy: Copy = {
        copy_id: `skcp-${this.copies.length + 1}`, owner: "an", requester: user, name: this.skill.name,
        status: "waiting", reason: null, sent_hash: null, requested_hash: this.skill.hash, files: [],
      };
      this.copies.push(copy);
      return reply(this.view(copy, user));
    }
    if (route === "skill-copy/list") {
      return reply({
        items: this.copies
          .filter((c) => (c.owner === user && c.status === "waiting") || c.requester === user)
          .map((c) => this.view(c, user)),
      });
    }
    const copy = this.copies.find((c) => c.copy_id === body.copy_id);
    if (!copy) return refuse(40_401);
    if (route === "skill-copy/send") {
      if (copy.status !== "waiting") return refuse(40_902);
      copy.status = body.files ? "ready" : "failed";
      copy.reason = body.reason ?? null;
      copy.files = body.files ?? [];
      const skillMd = copy.files.find((f) => f.path === "SKILL.md");
      copy.sent_hash = skillMd ? sha(this.bytes(skillMd)) : null;
      return reply(this.view(copy, user));
    }
    if (route === "skill-copy/get") {
      if (copy.status !== "ready") return refuse(40_902);
      return reply({
        files: copy.files.map((f) => ({
          path: f.path, content: this.bytes(f).toString("base64"), encoding: "base64",
          size_bytes: this.bytes(f).length, is_executable: f.is_executable,
        })),
      });
    }
    if (copy.status !== body.result) {
      if (!["waiting", "ready"].includes(copy.status)) return refuse(40_902);
      copy.status = body.result;
      copy.reason = body.reason ?? null;
      copy.files = [];
    }
    return reply(this.view(copy, user));
  }) as typeof fetch;

  bytes(file: Copy["files"][number]): Buffer {
    return Buffer.from(file.content, file.encoding === "base64" ? "base64" : "utf8");
  }

  /** A ready copy that needs no owner machine. */
  ready(files: Record<string, string>, over: Partial<Copy> = {}): Copy {
    const copy: Copy = {
      copy_id: `skcp-${this.copies.length + 1}`, owner: "an", requester: "binh", name: "notes", status: "ready",
      reason: null, sent_hash: sha(files["SKILL.md"] ?? ""), requested_hash: this.skill.hash,
      files: Object.entries(files).map(([path, content]) => ({ path, content, encoding: "utf-8" as const, is_executable: false })),
      ...over,
    };
    this.copies.push(copy);
    return copy;
  }

  private view(copy: Copy, user: string) {
    const common = {
      copy_id: copy.copy_id, name: copy.name, harness: "claude", status: copy.status, reason: copy.reason,
      requested_hash: copy.requested_hash, sent_hash: copy.sent_hash, created_at_ms: NOW, updated_at_ms: NOW,
    };
    return copy.requester === user
      ? { ...common, role: "requester", owner_name: "An", owner_online: true }
      : { ...common, role: "owner", requester_name: "Binh", root_kind: "claude_user", relative_path: `${copy.name}/SKILL.md` };
  }
}

let tmp = "";
let core: FakeCore;
let logs: string[];

beforeEach(async () => {
  tmp = await realpath(await mkdtemp(join(tmpdir(), "skill-copies-")));
  core = new FakeCore();
  logs = [];
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(" ")));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(tmp, { recursive: true, force: true });
});

const credential = (user: string): CredentialFile => ({
  version: 1,
  origin: ORIGIN,
  instanceId: "inst-1",
  installId: `${user}-pc`,
  keyId: `key-id-${user}`,
  key: `key-${user}`,
  expiresAt: "2027-01-01T00:00:00Z",
  account: { userId: user, username: user },
  teams: [],
  deviceName: `${user}-pc`,
  savedAt: "2026-12-22T00:00:00Z",
});

async function machine(user: string, over: Partial<SkillCopiesDeps> = {}) {
  const home = join(tmp, user, "home");
  const dir = join(tmp, user, "data");
  await mkdir(home, { recursive: true });
  await mkdir(dir, { recursive: true });
  const env = { PATH: join(tmp, "no-such-bin") };
  const paths = resolvePaths(env, home);
  const store: Store = createStore(dir);
  await store.writeCredential(credential(user));
  const enqueue = createWorkQueue();
  const managed = createManagedHome({ store, paths, env, systemDirs: [], detect: async () => ["claude"], enqueue });
  const deps: SkillCopiesDeps = {
    store,
    readSettingsOrigin: async () => ORIGIN,
    api: createInventoryApi({ signal: new AbortController().signal, fetch: core.fetch }),
    paths,
    env,
    dir,
    enqueue,
    reconcile: () => managed.reconcileOnce(),
    scan: (args) => scanLocatedSkills({ ...args, env, systemDirs: [] }),
    now: () => NOW,
    log: (message) => logs.push(message),
    ...over,
  };
  return { home, dir, store, deps, managed, paths, copies: createSkillCopies(deps) };
}

async function write(path: string, content: string, mode?: number) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, mode ? { mode } : undefined);
}

const skillFolder = (home: string) => join(home, ".claude", "skills", "notes");
const catalog = (home: string) => join(home, ".agent-memory", "skills", "notes");
const exists = (path: string) => lstat(path).then(() => true, () => false);
const read = (path: string) => readFile(path, "utf8");
const SKILL = "---\nname: notes\n---\nWrite notes. Set your key, for example sk-... or ghp_xxxx.\n";

/** A-shaped strings built at run time, so no token-shaped text sits in this file. */
const fake = {
  openai: `sk-${"proj-"}${"a1B2c3D4".repeat(5)}`,
  github: `ghp_${"a1B2c3D4e5F6".repeat(3)}`,
  githubPat: `github_pat_${"a1B2c3D4e5".repeat(8)}`,
  gitlab: `glpat-${"a1B2c3D4e5".repeat(2)}`,
  slack: `xoxb-${"1234567890"}-${"abcdefABCDEF"}`,
  aws: `AKIA${"ABCDEFGH12345678"}`,
  google: `AIza${"a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R".slice(0, 35)}`,
  jwt: `eyJ${"hbGciOiJIUzI1NiJ9"}.eyJ${"zdWIiOiIxMjM0NSJ9"}.${"c2lnbmF0dXJlLXZhbHVlLTEyMzQ1"}`,
  pem: `-----BEGIN ${"RSA PRIVATE"} KEY-----\n${"MIIEowIBAAKCAQEA".repeat(4)}\n-----END RSA PRIVATE KEY-----`,
};

/** An with a skill that has a script and a secret file, and Binh with a request for it. */
async function requested(extra: Record<string, string> = {}) {
  const an = await machine("an");
  const binh = await machine("binh");
  await write(join(skillFolder(an.home), "SKILL.md"), SKILL);
  await write(join(skillFolder(an.home), "scripts", "run.sh"), "#!/bin/sh\necho hi\n", 0o755);
  await write(join(skillFolder(an.home), ".env"), "TOKEN=invented\n");
  await write(join(skillFolder(an.home), ".git-credentials"), "https://user:invented@example.test\n");
  for (const [path, content] of Object.entries(extra)) await write(join(skillFolder(an.home), path), content);
  await binh.copies.copy(7);
  return { an, binh };
}

describe("a copy from one machine to the other", () => {
  it("sends every file but the secret files, installs, links it and tells both sides", async () => {
    const { an, binh } = await requested();

    await an.copies.run();
    expect(core.copies[0]!.files.map((f) => f.path).sort()).toEqual(["SKILL.md", "scripts/run.sh"]);
    const state = await binh.copies.copies(true);

    expect(await read(join(catalog(binh.home), "SKILL.md"))).toBe(SKILL);
    expect((await stat(join(catalog(binh.home), "scripts", "run.sh"))).mode & 0o111).not.toBe(0);
    expect(await exists(join(catalog(binh.home), ".env"))).toBe(false);
    expect(await realpath(skillFolder(binh.home))).toBe(catalog(binh.home));
    expect(core.copies[0]!.status).toBe("installed");
    expect(state).toMatchObject({ supported: true, count: 1, fresh: true });
    expect(state.copies).toMatchObject([{ name: "notes", ownerName: "An", status: "installed", unseen: true, needsChoice: false }]);
    expect((await an.copies.copies()).given).toMatchObject([{ name: "notes", requesterName: "Binh" }]);
    expect(await readdir(join(binh.home, ".agent-memory", "skills"))).toEqual(["notes"]);
  });

  it("refuses the whole skill when an ordinary text file holds a key", async () => {
    const { an, binh } = await requested({ "notes.txt": `use ${fake.github} to push\n` });
    await an.copies.run();
    expect(core.copies[0]).toMatchObject({ status: "failed", reason: "secret_found", files: [] });
    expect((await binh.copies.copies(true)).copies).toMatchObject([{ status: "failed", reason: "secret_found" }]);
    expect(await exists(catalog(binh.home))).toBe(false);
    expect(logs.join("\n")).not.toContain(fake.github);
  });

  it.each([
    ["latin1", Buffer.concat([Buffer.from("caf"), Buffer.from([0xe9]), Buffer.from(` ${fake.github}\n`)])],
    ["utf-16", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`use ${fake.github}\n`, "utf16le")])],
    ["a file with a zero byte", Buffer.concat([Buffer.from([0]), Buffer.from(fake.github)])],
  ])("refuses a key in a text file that is not UTF-8: %s", async (_label, bytes) => {
    const { an } = await requested();
    await writeFile(join(skillFolder(an.home), "notes.txt"), bytes);
    await an.copies.run();
    expect(core.copies[0]).toMatchObject({ status: "failed", reason: "secret_found", files: [] });
  });

  it("tries a failed send again on its own, without a nudge", async () => {
    await requested();
    const an = await machine("an", { retryMs: [20] });
    core.broken.set("skill-copy/send", { status: 502, body: {} });
    await an.copies.run();
    expect(core.copies[0]!.status).toBe("waiting");

    core.broken.clear();
    await vi.waitFor(() => expect(core.copies[0]!.status).toBe("ready"));
    an.copies.stop();
  });

  it("leaves no retry behind after a stop", async () => {
    const binh = await machine("binh", { retryMs: [10] });
    core.broken.set("skill-copy/list", { status: 502, body: {} });
    // The plugin stops while a run is on its way.
    const running = binh.copies.run();
    binh.copies.stop();
    await running;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(core.calls).toHaveLength(1);
  });

  it("reports a skill that is gone, and one with a file too large to send", async () => {
    const gone = await requested();
    await rm(skillFolder(gone.an.home), { recursive: true });
    await gone.an.copies.run();
    expect(core.copies[0]!.reason).toBe("not_found");

    await write(join(skillFolder(gone.an.home), "SKILL.md"), SKILL);
    await write(join(skillFolder(gone.an.home), "big.bin"), "x".repeat(500_001));
    await gone.binh.copies.copy(7);
    await gone.an.copies.run();
    expect(core.copies[1]).toMatchObject({ status: "failed", reason: "too_large", files: [] });
  });

  it("does not call an untouched skill changed", async () => {
    core.skill.hash = sha(SKILL);
    const { an, binh } = await requested();
    await an.copies.run();
    expect((await binh.copies.copies(true)).copies).toMatchObject([{ status: "installed", changed: false }]);
  });

  it("sends the skill as it is now when the owner changed it after the request", async () => {
    const { an, binh } = await requested();
    await write(join(skillFolder(an.home), "SKILL.md"), "changed\n");
    await an.copies.run();
    expect(core.copies[0]).toMatchObject({ status: "ready", sent_hash: sha("changed\n") });
    expect((await binh.copies.copies(true)).copies).toMatchObject([{ status: "installed", changed: true }]);
  });

  it("sends nothing after a change of account", async () => {
    await requested();
    const an = await machine("an", {
      scan: async (args) => {
        await an.store.writeCredential(credential("someone-else"));
        return scanLocatedSkills({ ...args, systemDirs: [] });
      },
    });
    await an.copies.run();
    expect(core.calls.filter((c) => c.endsWith("skill-copy/send"))).toEqual([]);
  });

  it("says why when the server refuses the package, and does not send it again", async () => {
    const { an } = await requested();
    let refusals = 0;
    const real = core.fetch;
    const an2 = await machine("an", {
      api: createInventoryApi({
        signal: new AbortController().signal,
        fetch: (async (url: string, init: RequestInit) => {
          if (String(url).endsWith("skill-copy/send") && JSON.parse(String(init.body)).files) {
            refusals += 1;
            return Response.json({ code: 40_001, message: "no" }, { status: 502 });
          }
          return real(url, init);
        }) as typeof fetch,
      }),
    });
    await an2.copies.run();
    await an.copies.run();
    expect(refusals).toBe(1);
    expect(core.copies[0]).toMatchObject({ status: "failed", reason: "unreadable" });
  });
});

describe("a skill of that name is already here", () => {
  const places = [
    ["the catalog", (home: string) => catalog(home)],
    ["a tool folder", (home: string) => skillFolder(home)],
    ["a folder the managed pass does not write", (home: string) => join(home, ".agents", "skills", "notes")],
  ] as const;

  it.each(places)("changes nothing until the user chooses: %s", async (_label, where) => {
    const binh = await machine("binh");
    await write(join(where(binh.home), "SKILL.md"), "mine\n");
    core.ready({ "SKILL.md": "theirs\n" });

    const state = await binh.copies.copies(true);

    expect(await read(join(where(binh.home), "SKILL.md"))).toBe("mine\n");
    expect(state.copies).toMatchObject([{ status: "ready", needsChoice: true }]);
    expect(state.count).toBe(1);
    expect(core.copies[0]!.status).toBe("ready");
  });

  it("does not fetch the files again while the choice is open, and installs once the name is free", async () => {
    const binh = await machine("binh");
    await write(join(catalog(binh.home), "SKILL.md"), "mine\n");
    core.ready({ "SKILL.md": "theirs\n" });
    const fetched = () => core.calls.filter((c) => c.endsWith("skill-copy/get")).length;

    await binh.copies.copies(true);
    await binh.copies.copies(true);
    expect(fetched()).toBe(1);

    await rm(catalog(binh.home), { recursive: true });
    await binh.copies.copies(true);
    expect(await read(join(catalog(binh.home), "SKILL.md"))).toBe("theirs\n");
    expect(core.copies[0]!.status).toBe("installed");
  });

  it.each(places)("Replace keeps a backup and installs: %s", async (_label, where) => {
    const binh = await machine("binh");
    await write(join(where(binh.home), "SKILL.md"), "mine\n");
    core.ready({ "SKILL.md": "theirs\n" });
    await binh.copies.copies(true);

    const done = await binh.copies.resolve("skcp-1", "replace");

    expect(done.ok).toBe(true);
    expect(await read(join(catalog(binh.home), "SKILL.md"))).toBe("theirs\n");
    expect(await read(join(where(binh.home), "SKILL.md"))).toBe("theirs\n");
    const [stamp] = await readdir(join(binh.dir, "skill-backups"));
    const [label] = await readdir(join(binh.dir, "skill-backups", stamp!));
    expect(await read(join(binh.dir, "skill-backups", stamp!, label!, "notes", "SKILL.md"))).toBe("mine\n");
    expect(core.copies[0]!.status).toBe("installed");
  });

  it("puts the old folders back when the install fails", async () => {
    const binh = await machine("binh");
    await write(join(catalog(binh.home), "SKILL.md"), "mine\n");
    await write(join(skillFolder(binh.home), "SKILL.md"), "tool copy\n");
    // "x" cannot be both a file and a folder, so writing the package fails.
    core.ready({ "SKILL.md": "theirs\n", x: "file", "x/y": "below" });
    await binh.copies.copies(true);

    const done = await binh.copies.resolve("skcp-1", "replace");

    expect(done.ok).toBe(false);
    expect(await read(join(catalog(binh.home), "SKILL.md"))).toBe("mine\n");
    expect(await read(join(skillFolder(binh.home), "SKILL.md"))).toBe("tool copy\n");
    expect(core.copies[0]!.status).toBe("ready");
    expect(await readdir(join(binh.home, ".agent-memory", "skills"))).toEqual(["notes"]);
  });

  it("refuses to move a skill out of a folder reached through a link", async () => {
    const binh = await machine("binh");
    const repo = join(tmp, "dotfiles");
    await write(join(repo, "notes", "SKILL.md"), "mine\n");
    await mkdir(join(binh.home, ".claude"), { recursive: true });
    await symlink(repo, join(binh.home, ".claude", "skills"));
    core.ready({ "SKILL.md": "theirs\n" });
    await binh.copies.copies(true);

    expect((await binh.copies.resolve("skcp-1", "replace")).ok).toBe(false);
    expect(await read(join(repo, "notes", "SKILL.md"))).toBe("mine\n");
    expect(await exists(catalog(binh.home))).toBe(false);
  });

  it("cancels a ready copy that cannot be downloaded, without trying the download first", async () => {
    const binh = await machine("binh", { retryMs: [60_000] });
    core.ready({ "SKILL.md": "theirs\n" });
    core.broken.set("skill-copy/get", { status: 502, body: { code: 50_001 } });
    await binh.copies.copies(true);
    const tries = () => core.calls.filter((c) => c.endsWith("skill-copy/get")).length;

    expect((await binh.copies.resolve("skcp-1", "cancel")).ok).toBe(true);
    expect(tries()).toBe(1);
    expect(core.copies[0]!.status).toBe("cancelled");
    expect(await exists(catalog(binh.home))).toBe(false);
    binh.copies.stop();
  });

  it("Keep mine and Cancel end the copy and change nothing", async () => {
    const binh = await machine("binh");
    await write(join(catalog(binh.home), "SKILL.md"), "mine\n");
    core.ready({ "SKILL.md": "theirs\n" });
    core.ready({ "SKILL.md": "theirs\n" }, { status: "waiting" });
    await binh.copies.copies(true);

    expect((await binh.copies.resolve("skcp-1", "keep")).ok).toBe(true);
    expect((await binh.copies.resolve("skcp-2", "cancel")).ok).toBe(true);
    expect((await binh.copies.resolve("skcp-unknown", "cancel")).ok).toBe(false);
    expect(core.copies.map((c) => c.status)).toEqual(["kept_existing", "cancelled"]);
    expect(await read(join(catalog(binh.home), "SKILL.md"))).toBe("mine\n");
  });
});

describe("repeats and failures", () => {
  it("closes on the next run after a failed close, with no second copy and no question", async () => {
    const binh = await machine("binh");
    core.ready({ "SKILL.md": "theirs\n" });
    core.broken.set("skill-copy/close", { status: 503, body: {} });
    await binh.copies.copies(true);
    expect(core.copies[0]!.status).toBe("ready");

    core.broken.clear();
    const state = await binh.copies.copies(true);
    expect(core.copies[0]!.status).toBe("installed");
    expect(state.copies).toMatchObject([{ status: "installed", needsChoice: false }]);
    expect(core.calls.filter((c) => c.endsWith("skill-copy/get"))).toHaveLength(1);
  });

  it("finishes an install that stopped between the move and the record", async () => {
    const binh = await machine("binh");
    core.ready({ "SKILL.md": "theirs\n" });
    await write(join(catalog(binh.home), "SKILL.md"), "theirs\n");
    await binh.store.writeSkillCopies({
      version: 1,
      installs: [{ copyId: "skcp-1", userId: "binh", name: "notes", ownerName: "An", hash: "h", at: NOW, state: "installing" }],
      given: [],
      seen: [],
    });

    await binh.copies.copies(true);
    expect(core.copies[0]!.status).toBe("installed");
    expect(await realpath(skillFolder(binh.home))).toBe(catalog(binh.home));
  });

  it("installs once when a second plugin process handles the same row", async () => {
    const binh = await machine("binh");
    const second = createSkillCopies({ ...binh.deps, enqueue: createWorkQueue() });
    core.ready({ "SKILL.md": "theirs\n" });

    await Promise.all([binh.copies.run(), second.run()]);
    await binh.copies.run();

    expect(await readdir(join(binh.home, ".agent-memory", "skills"))).toEqual(["notes"]);
    expect(core.copies[0]!.status).toBe("installed");
  });

  it("stays linked when a managed-home pass runs during the install", async () => {
    const binh = await machine("binh");
    core.ready({ "SKILL.md": "theirs\n" });
    await Promise.all([binh.copies.run(), binh.managed.reconcile(), binh.managed.reconcile()]);
    expect(await realpath(skillFolder(binh.home))).toBe(catalog(binh.home));
  });

  it.each([
    ["a path out of the folder", { "SKILL.md": "x", "../../escape": "x" }],
    ["no SKILL.md", { "run.sh": "x" }],
    ["two paths that differ by case", { "SKILL.md": "x", "A.txt": "x", "a.txt": "x" }],
  ] as const)("fails a package with %s and writes nothing", async (_label, files) => {
    const binh = await machine("binh");
    core.ready(files);
    await binh.copies.copies(true);
    expect(core.copies[0]).toMatchObject({ status: "failed", reason: "bad_package" });
    expect(await exists(catalog(binh.home))).toBe(false);
    expect(await exists(join(binh.home, "escape"))).toBe(false);
  });

  it("fails the copy when the folder cannot be written", async () => {
    const binh = await machine("binh");
    core.ready({ "SKILL.md": "x", x: "file", "x/y": "below" });
    await binh.copies.copies(true);
    expect(core.copies[0]).toMatchObject({ status: "failed", reason: "install_failed" });
    expect(await readdir(join(binh.home, ".agent-memory", "skills"))).toEqual([]);
  });

  it("gives a run that is asked for during a run exactly one more run", async () => {
    const binh = await machine("binh");
    const first = binh.copies.run();
    binh.copies.nudged();
    binh.copies.nudged();
    await first;
    expect(core.calls.filter((c) => c.endsWith("skill-copy/list"))).toHaveLength(2);
  });

  it.each([
    ["an older Core", { status: 404, body: { code: 404, message: "Not found" } }],
    ["an older Panel", { status: 404, body: { code: 404, message: "UNKNOWN_SKILL_ACTION" } }],
    ["a store without copies", { status: 502, body: { code: 50_301 } }],
  ])("hides the feature on %s and asks again only after the channel opens", async (_label, answer) => {
    const binh = await machine("binh");
    core.broken.set("skill-copy/list", answer);

    expect(await binh.copies.copies(true)).toMatchObject({ supported: false, count: 0 });
    binh.copies.nudged();
    await binh.copies.copies(true);
    expect(core.calls).toHaveLength(1);
    expect(await binh.copies.teamSkills()).toMatchObject({ supported: false, skills: [] });

    core.broken.clear();
    binh.copies.opened();
    expect(await binh.copies.copies(true)).toMatchObject({ supported: true });
  });

  it("keeps the feature and tries again after an outage", async () => {
    const binh = await machine("binh");
    core.broken.set("skill-copy/list", { status: 502, body: { code: 50_001 } });
    expect(await binh.copies.copies(true)).toMatchObject({ supported: true });
    core.broken.clear();
    core.ready({ "SKILL.md": "x" });
    expect((await binh.copies.copies(true)).copies).toHaveLength(1);
  });
});

describe("notices", () => {
  it("counts unseen arrivals and open choices, and shows a notice again only for a new state", async () => {
    const binh = await machine("binh");
    core.ready({ "SKILL.md": "x" });
    expect(await binh.copies.copies(true)).toMatchObject({ count: 1, fresh: true });
    expect(await binh.copies.markSeen()).toMatchObject({ count: 0, fresh: false });

    core.ready({ "SKILL.md": "other" });
    expect(await binh.copies.copies(true)).toMatchObject({ count: 1, fresh: true });
    // A choice stays counted after the Inbox was opened, and is no longer new.
    expect(await binh.copies.markSeen()).toMatchObject({ count: 1, fresh: false });

    core.ready({ "SKILL.md": "y" }, { name: "deploy" });
    expect(await binh.copies.copies(true)).toMatchObject({ count: 2, fresh: true });
  });
});

describe("secret patterns", () => {
  it("has one sample per pattern that it matches", () => {
    const samples: Record<string, string> = {
      "private-key-block": fake.pem,
      sk: fake.openai,
      ghp: fake.github,
      "github-pat": fake.githubPat,
      glpat: fake.gitlab,
      slack: fake.slack,
      "aws-access-key": fake.aws,
      "google-api-key": fake.google,
      jwt: fake.jwt,
    };
    expect(Object.keys(samples).sort()).toEqual(SECRET_PATTERNS.map((p) => p.name).sort());
    for (const { name, pattern } of SECRET_PATTERNS) expect([name, pattern.test(`value: "${samples[name]}"`)]).toEqual([name, true]);
  });

  it.each([
    "sk-...",
    "ghp_xxxx",
    "export OPENAI_API_KEY=sk-your-key-here",
    "sk-xxxxxxxxxxxxxxxxxxxxxxxxxxxx",
    "the task-runner-for-the-2026-release-plan skill",
    "-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----",
    "AKIA followed by 16 characters",
    "eyJ... is how a JWT starts",
  ])("does not take %j for a key", (text) => {
    expect(holdsSecret(text)).toBe(false);
  });
});
