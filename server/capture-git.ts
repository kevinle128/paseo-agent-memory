import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { type BigIntStats, createReadStream } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, readlink, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { taskkillExe } from "./hooks-installer";

/**
 * The git state of a pane at a turn end, in the wire format Core stores: a checkpoint (the commits, and the patches that lead to
 * them) when a commit changed, the uncommitted changes when they changed, and a hash of the whole workspace so that a replay can
 * check itself. Everything is read raw: no size limit, no content filter. Files that `.gitignore` excludes are never read.
 *
 * A value is base64 inline when it is empty or tiny; every other value is kept in a spool folder under the sha256 of its bytes and
 * named in the mark as `{ sha256, size, total }`. Core asks for the chunks it lacks, and `chunk` reads them from the spool.
 */

/** A value that went to the spool: `total` chunks of `CHUNK_BYTES` raw bytes (the last one shorter). */
export interface GitBlobRef {
  sha256: string;
  size: number;
  total: number;
}
export type GitBlob = string | GitBlobRef;

export interface GitUntracked {
  path: string;
  mode: number;
  link?: string;
  data?: GitBlob;
}

/** The git state of one turn: the checkpoint and the uncommitted changes. It goes to Core as a blob (`GitMark.manifest`), never inside the mark. */
export interface GitManifest {
  checkpoint?: {
    taken_at: number;
    top_remote: string;
    repos: { path: string; head: string; anchor?: string; patch: GitBlob }[];
    submodules: Record<string, string>;
    /** Paths of the submodules that are initialised on this machine (their folder holds a `.git`), sorted; empty when none. */
    initialized: string[];
  };
  changes?: {
    /** How `tree_hash` of the mark was computed. Absent in a manifest of an older plugin, which hashed the bytes of every file. */
    tree_hash_version?: typeof TREE_HASH_VERSION;
    repos: { path: string; diff: GitBlob; untracked: GitUntracked[] }[];
  };
}

/** What a turn mark carries: the manifest by reference and the workspace hash, so the mark is small however large the workspace is. */
export interface GitMark {
  pane: string;
  manifest?: GitBlobRef;
  tree_hash?: string;
  error?: string;
}

/** What the plugin remembers of a pane between turns. `n` grows with every stored snapshot, so a state can be told from an older one. */
export interface PaneGit {
  task: string;
  n: number;
  /** HEAD of every tracked repo, by path from the top repo. */
  repos: Record<string, string>;
  /** The commit of every submodule of the top repo. */
  subs: Record<string, string>;
  /** The initialised submodules, sorted. Absent in a state stored by an older plugin: the next snapshot then makes a checkpoint. */
  initialized?: string[];
  /** Digest of the changes stored last; null when none are stored since the last checkpoint. */
  changes: string | null;
  /** Set when the task was linked and no checkpoint is stored yet: the first checkpoint starts from these anchors and has this time. */
  link?: { at: number; anchors: Record<string, string> };
}

export interface TakeInput {
  cwd: string;
  task: string;
  pane: string;
  prev: PaneGit | undefined;
}

export interface TakeResult {
  /** Absent when nothing changed since the pane's last snapshot. */
  git?: GitMark;
  /** The pane state after this snapshot. Absent when nothing changed. */
  next?: PaneGit;
}

/**
 * Raw bytes of one chunk. One capture message is at most 64 KiB after gzip, and base64 of binary data barely compresses, so a chunk
 * of 48 KiB (about 49.5 KiB on the wire) always fits; Core takes chunks up to 192 KiB.
 */
export const CHUNK_BYTES = 48 * 1024;
/**
 * A value up to this size goes inline in the manifest; a bigger one is a spooled blob. The manifest has no size limit, so the
 * inline text has none either: a tiny value never costs a part message of its own.
 */
const INLINE_BYTES = 4096;
const INLINE_BUDGET = Number.POSITIVE_INFINITY;
/** Version 2 is built from the object ids of git; the replay tool of Agent-Memory holds the same definition. */
export const TREE_HASH_VERSION = 2;
const GIT_TIMEOUT_MS = 120_000;
const TASKKILL_WAIT_MS = 5_000;
const FILE_BATCH = 32;
/** Paths given to one git command as arguments; more would not fit a command line on every system. */
const PATHS_PER_COMMAND = 200;
const REFS_SUFFIX = ".refs";

const GIT_ENV = { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };
/** A patch that `git apply` reads on any machine, whatever the user's git configuration says. */
const PATCH_FLAGS = ["--binary", "--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/"];

const signatureOf = (st: BigIntStats) => `${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.ino}`;
const sha256Of = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
const posix = (p: string) => p.split(sep).join("/");
const sameMap = (a: Record<string, string>, b: Record<string, string>) => {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
};

/** The reason a snapshot failed, in a few words that fit a mark. */
export class GitSnapshotError extends Error {}

interface Run {
  code: number | null;
  stderr: string;
}

/** Ends git and what it started, then cuts the pipes: a process that left the tree can hold them open for ever. */
async function stopGit(child: ChildProcess): Promise<void> {
  if (child.pid && process.platform !== "win32") {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // The group is already gone.
    }
  } else if (child.pid) {
    // taskkill walks the tree from git, so the pipes stay whole until it ends: git that dies first of a broken pipe hides its children.
    await new Promise<void>((resolve) => {
      const done = (ended: boolean) => {
        clearTimeout(wait);
        if (!ended) child.kill();
        resolve();
      };
      const wait = setTimeout(() => done(false), TASKKILL_WAIT_MS);
      const killer = spawn(taskkillExe(process.env), ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      killer.on("error", () => done(false));
      killer.on("exit", (code) => done(code === 0));
      killer.unref();
    });
  }
  child.stdout?.destroy();
  child.stderr?.destroy();
}

/** Runs git and hands its stdout to `sink`; throws when git fails or runs out of time. */
async function runGit(cwd: string, args: string[], sink: (out: AsyncIterable<Buffer>) => Promise<void>, o: { input?: string; ok?: boolean } = {}): Promise<void> {
  // Outside Windows git leads its own process group, so a stop reaches what it started. On Windows a detached git has no console,
  // and every console program it starts would open a window.
  const child = spawn("git", ["-C", cwd, ...args], { env: { ...process.env, ...GIT_ENV }, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
  let stderr = "";
  child.stderr.on("data", (c: Buffer) => void (stderr = (stderr + c.toString("utf8")).slice(-400)));
  let timedOut = false;
  /** Git has exited and nothing holds its output any more. */
  let closed = false;
  let stopped!: () => void;
  /** After a stop `close` may never come, when the stop could not end git. */
  const gaveUp = new Promise<void>((resolve) => (stopped = resolve));
  const timer = setTimeout(() => {
    timedOut = true;
    void stopGit(child).then(stopped);
  }, GIT_TIMEOUT_MS);
  const done = new Promise<Run>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => {
      // Git has ended and closed its output: what the sink still does with it is no part of the time limit.
      closed = true;
      clearTimeout(timer);
      resolve({ code, stderr });
    });
  });
  done.catch(() => undefined);
  child.stdin.on("error", () => undefined);
  child.stdin.end(o.input ?? "");
  const failed = (why: string, detail: string) => new GitSnapshotError(`git ${args[0]} failed${why}: ${detail}`.slice(0, 300));
  const lastLine = () => stderr.trim().split("\n").at(-1) ?? "";
  try {
    // A sink that throws must not close the pipe by itself: `stopGit` decides when.
    await sink(child.stdout.iterator({ destroyOnReturn: false }));
    const run = await Promise.race([done, gaveUp]);
    // A git ended by taskkill has exit code 1, which `ok` would take for an answer.
    if (timedOut || !run) throw failed(" (timeout)", lastLine());
    // `ok` allows an exit code that says "no": a missing ref or remote. A signal is no answer.
    if (run.code === null || (run.code !== 0 && !o.ok)) throw failed("", lastLine());
  } catch (error) {
    // The timer stops git itself. A call that ended by itself gets no signal, so what git left running on purpose lives on;
    // until then, what git started may still hold its output, even when git itself has gone.
    if (timedOut) throw failed(" (timeout)", lastLine());
    if (!closed) await stopGit(child);
    if (error instanceof GitSnapshotError) throw error;
    throw failed("", (error as Error).message.slice(0, 200));
  } finally {
    clearTimeout(timer);
  }
}

/** The stdout of a git command as text; with `ok` a failing command gives "". */
async function gitText(cwd: string, args: string[], o: { input?: string; ok?: boolean } = {}): Promise<string> {
  const parts: Buffer[] = [];
  await runGit(cwd, args, async (out) => void (await collect(out, parts)), o);
  return Buffer.concat(parts).toString("utf8");
}
async function collect(out: AsyncIterable<Buffer>, parts: Buffer[]) {
  for await (const c of out) parts.push(c);
}

/**
 * The spool: values kept by the sha256 of their bytes until Core has them. Every file is written whole under a temporary name and
 * renamed, so a file that has its hash as name is complete.
 */
export function createGitSpool(dir: string) {
  const file = (sha: string) => join(dir, sha);

  async function ensure() {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }

  /** Hashes `source` while keeping it: inline when it is tiny and the budget allows, else as a spool file. */
  async function put(source: AsyncIterable<Buffer>, budget: { left: number }): Promise<GitBlob> {
    const hash = createHash("sha256");
    const head: Buffer[] = [];
    let size = 0;
    let temp: { path: string; handle: Awaited<ReturnType<typeof open>> } | null = null;
    try {
      for await (const chunk of source) {
        hash.update(chunk);
        size += chunk.length;
        if (!temp && size <= INLINE_BYTES) {
          head.push(chunk);
          continue;
        }
        if (!temp) {
          await ensure();
          const path = join(dir, `.tmp-${randomBytes(6).toString("hex")}`);
          temp = { path, handle: await open(path, "w", 0o600) };
          for (const h of head) await temp.handle.write(h);
        }
        await temp.handle.write(chunk);
      }
      if (size === 0) return "";
      const sha = hash.digest("hex");
      const whole = Buffer.concat(head);
      if (!temp && size <= INLINE_BYTES && Math.ceil(size / 3) * 4 <= budget.left) {
        budget.left -= Math.ceil(size / 3) * 4;
        return whole.toString("base64");
      }
      if (!temp) {
        await ensure();
        const path = join(dir, `.tmp-${randomBytes(6).toString("hex")}`);
        temp = { path, handle: await open(path, "w", 0o600) };
        await temp.handle.write(whole);
      }
      await temp.handle.sync();
      await temp.handle.close();
      const path = temp.path;
      temp = null;
      if (await stat(file(sha)).then((s) => s.size === size, () => false)) await rm(path, { force: true });
      else await rename(path, file(sha));
      return { sha256: sha, size, total: Math.ceil(size / CHUNK_BYTES) };
    } finally {
      if (temp) {
        await temp.handle.close().catch(() => undefined);
        await rm(temp.path, { force: true });
      }
    }
  }

  /** Keeps `bytes` whole as a spool file, however small: the value of a manifest is always a reference. */
  async function putBytes(bytes: Buffer): Promise<GitBlobRef> {
    const sha = sha256Of(bytes);
    await ensure();
    if (!(await stat(file(sha)).then((s) => s.size === bytes.length, () => false))) {
      const path = join(dir, `.tmp-${randomBytes(6).toString("hex")}`);
      await writeFile(path, bytes, { mode: 0o600 });
      await rename(path, file(sha));
    }
    return { sha256: sha, size: bytes.length, total: Math.max(1, Math.ceil(bytes.length / CHUNK_BYTES)) };
  }

  return {
    put,
    putBytes,
    /** The spooled values that a manifest names, kept next to it so that no turn has to parse the manifest again. */
    async nameRefs(manifest: string, refs: GitBlobRef[]): Promise<void> {
      const path = join(dir, `.tmp-${randomBytes(6).toString("hex")}`);
      await writeFile(path, JSON.stringify(refs), { mode: 0o600 });
      await rename(path, `${file(manifest)}${REFS_SUFFIX}`);
    },
    refsOf: (manifest: string) => readFile(`${file(manifest)}${REFS_SUFFIX}`, "utf8").then((t) => JSON.parse(t) as GitBlobRef[]),
    has: (ref: { sha256: string; size: number }) => stat(file(ref.sha256)).then((s) => s.size === ref.size, () => false),
    /** The base64 of one chunk of a spooled value. Throws when the file is gone or too short. */
    async chunk(ref: GitBlobRef, index: number): Promise<string> {
      const handle = await open(file(ref.sha256), "r");
      try {
        const want = Math.min(CHUNK_BYTES, ref.size - index * CHUNK_BYTES);
        if (index < 0 || want <= 0) throw new Error("no such chunk");
        const buf = Buffer.alloc(want);
        const { bytesRead } = await handle.read(buf, 0, want, index * CHUNK_BYTES);
        if (bytesRead !== want) throw new Error("spool file is short");
        return buf.toString("base64");
      } finally {
        await handle.close();
      }
    },
    /** Deletes every spool file whose name is not in `keep`, and every temporary file. */
    async keep(keep: ReadonlySet<string>): Promise<void> {
      for (const name of await readdir(dir).catch(() => [] as string[])) {
        const owner = name.endsWith(REFS_SUFFIX) ? name.slice(0, -REFS_SUFFIX.length) : name;
        if (!keep.has(owner)) await rm(join(dir, name), { force: true });
      }
    },
    clear: () => rm(dir, { recursive: true, force: true }),
  };
}

/** Every value of a manifest that went to the spool. */
function innerRefs(manifest: GitManifest): GitBlobRef[] {
  const found = new Map<string, GitBlobRef>();
  const add = (b: GitBlob | undefined) => void (b !== undefined && typeof b !== "string" && found.set(b.sha256, b));
  for (const r of manifest.checkpoint?.repos ?? []) add(r.patch);
  for (const r of manifest.changes?.repos ?? []) {
    add(r.diff);
    for (const u of r.untracked) add(u.data);
  }
  return [...found.values()];
}

/** Paths from the root of the repo. */
interface RepoScan {
  unstaged: string[];
  changed: string[];
  untracked: string[];
}

interface Repo {
  /** Path from the top repo; "." for the top repo. */
  path: string;
  dir: string;
}

/** The repos from the top repo down to the repo of `cwd`, by real path. */
async function trackedRepos(cwd: string): Promise<Repo[]> {
  const dirs = [await realpath((await gitText(cwd, ["rev-parse", "--show-toplevel"])).trim())];
  for (;;) {
    const up = (await gitText(dirs.at(-1)!, ["rev-parse", "--show-superproject-working-tree"])).trim();
    if (!up) break;
    dirs.push(await realpath(up));
    if (dirs.length > 32) throw new GitSnapshotError("submodules are nested too deep");
  }
  dirs.reverse();
  return dirs.map((dir) => {
    const rel = relative(dirs[0]!, dir);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new GitSnapshotError("a tracked repo lies outside the top repo");
    return { path: rel === "" ? "." : posix(rel), dir };
  });
}

/** The commit of every submodule (initialised or not) below `top`, by path from `top`. */
async function submodulesOf(top: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const line of (await gitText(top, ["submodule", "status", "--recursive"])).split("\n")) {
    const m = /^.([0-9a-f]{40,64}) (.+?)(?: \([^()]*\))?$/.exec(line);
    if (m) out[m[2]!] = m[1]!;
  }
  return out;
}

/** The remote URL of a repo (origin, else the first remote) with any password removed (the user of an ssh remote stays, the user info of other URLs goes); "" when it has none. A git failure throws. */
async function remoteOf(dir: string): Promise<string> {
  let url = (await gitText(dir, ["remote", "get-url", "origin"], { ok: true })).trim();
  if (!url) {
    const first = (await gitText(dir, ["remote"])).split("\n")[0]?.trim();
    if (first) url = (await gitText(dir, ["remote", "get-url", first])).trim();
  }
  // The login of an SSH remote (`git@host:path`, `ssh://git@host/path`) is no secret and a clone needs it: it stays, without any password.
  // The user info of any other URL with a scheme (`https://user:token@host/...`) may be a credential: it goes.
  if (!url.includes("://")) return url;
  return url.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/]*)@/, (_all, scheme: string, info: string) => (scheme.toLowerCase() === "ssh://" ? `${scheme}${info.split(":")[0]}@` : scheme));
}

const hasModules = (dir: string) => stat(join(dir, ".gitmodules")).then(() => true, () => false);

export function createGitCapture(deps: { dir: string; now(): number }) {
  const spool = createGitSpool(deps.dir);
  /** What a file hashed to, while its size, times and inode stay the same: a turn then reads only the files that changed. */
  const seen = new Map<string, { sig: string; sha: string }>();
  /** The object id git gives a changed or untracked file, kept in the same way. */
  const oids = new Map<string, { sig: string; oid: string }>();

  async function fileSha(path: string): Promise<{ sha: string; size: number; mode: number }> {
    const st = await lstat(path, { bigint: true });
    const sig = signatureOf(st);
    const known = seen.get(path);
    if (known?.sig === sig) return { sha: known.sha, size: Number(st.size), mode: Number(st.mode) };
    const hash = createHash("sha256");
    for await (const c of createReadStream(path)) hash.update(c as Buffer);
    const sha = hash.digest("hex");
    seen.set(path, { sig, sha });
    return { sha, size: Number(st.size), mode: Number(st.mode) };
  }

  /**
   * The files of a repo that differ from its index, those that differ from HEAD in any way, and the untracked ones. One `git status`
   * finds them all: it is the only command that can use git's file monitor and untracked cache for the whole walk, and each further
   * scan of a repo with hundreds of thousands of files reads their metadata from disk again.
   */
  async function scanRepo(dir: string): Promise<RepoScan> {
    const out: RepoScan = { unstaged: [], changed: [], untracked: [] };
    const folders: string[] = [];
    const lines = (await gitText(dir, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=normal", "--ignore-submodules=all"])).split("\0");
    for (const line of lines) {
      if (!line) continue;
      const name = line.slice(3);
      if (line.startsWith("??")) (name.endsWith("/") ? folders : out.untracked).push(name);
      else {
        out.changed.push(name);
        // The second column is the file against the index; in a merge conflict the index has no entry that counts.
        if (line[1] !== " " || line[0] === "U") out.unstaged.push(name);
        // Git does not list what is in a folder that took the place of a tracked file.
        if (line[1] === "D" && (await lstat(join(dir, name)).catch(() => null))?.isDirectory()) folders.push(`${name}/`);
      }
    }
    for (let i = 0; i < folders.length; i += PATHS_PER_COMMAND) {
      const paths = folders.slice(i, i + PATHS_PER_COMMAND);
      out.untracked.push(...(await gitText(dir, ["--literal-pathspecs", "ls-files", "--others", "--exclude-standard", "-z", "--", ...paths])).split("\0").filter(Boolean));
    }
    return out;
  }

  /**
   * What git holds for each file of a repo: the index as it is, except for the files that differ from it and the untracked ones, which
   * are hashed from disk. So only changed files are read, and the index goes through as a stream: a repo can hold hundreds of
   * thousands of files. The listing is `path\0kind:oid\n` in path order, with kind `f` (file), `x` (exec bit) or `l` (symlink), and
   * the object id that `git add` would give the file. A folder (a nested repo, a submodule) is no file.
   */
  async function listingHash(dir: string, scan: RepoScan): Promise<string> {
    const names = [...new Set([...scan.unstaged, ...scan.untracked])];
    const algorithm = (await gitText(dir, ["rev-parse", "--show-object-format"])).trim();
    // Without a usable exec bit on disk (Windows) git takes the one of the index.
    const execOnDisk = (await gitText(dir, ["config", "--bool", "core.fileMode"], { ok: true })).trim() !== "false";
    /** The line of each file that is not taken from the index; null for one that is gone. */
    const own = new Map<string, { kind?: string; oid: string } | null>();
    const files: { name: string; full: string; sig: string }[] = [];
    for (let i = 0; i < names.length; i += FILE_BATCH) {
      await Promise.all(
        names.slice(i, i + FILE_BATCH).map(async (name) => {
          const full = join(dir, name);
          const st = await lstat(full, { bigint: true }).catch(() => null);
          if (st?.isSymbolicLink()) {
            const target = Buffer.from(await readlink(full));
            own.set(name, { kind: "l", oid: createHash(algorithm).update(`blob ${target.length}\0`).update(target).digest("hex") });
          } else if (st?.isFile()) {
            const sig = signatureOf(st);
            const known = oids.get(full);
            const oid = known?.sig === sig ? known.oid : "";
            own.set(name, { kind: execOnDisk ? (st.mode & 0o100n ? "x" : "f") : undefined, oid });
            if (!oid) files.push({ name, full, sig });
          } else own.set(name, null);
        }),
      );
    }
    if (files.length > 0) {
      // One path per line; git reads a path in quotes with escapes, which is the only way to give it a line break.
      const quoted = files.map(({ name: f }) => (/["\\\n]/.test(f) ? `"${f.replace(/["\\]/g, "\\$&").replaceAll("\n", "\\n")}"` : f));
      const hashed = (await gitText(dir, ["hash-object", "--stdin-paths"], { input: `${quoted.join("\n")}\n` })).trim().split("\n");
      if (hashed.length !== files.length) throw new GitSnapshotError("git hash-object did not answer for every file");
      files.forEach(({ name, full, sig }, i) => {
        own.get(name)!.oid = hashed[i]!;
        oids.set(full, { sig, oid: hashed[i]! });
      });
    }
    const sorted = [...own].map(([name, what]) => ({ path: Buffer.from(name), what })).sort((x, y) => Buffer.compare(x.path, y.path));

    const hash = createHash("sha256");
    const add = (path: Buffer, kind: string, oid: string) => void hash.update(path).update(`\0${kind}:${oid}\n`);
    let next = 0;
    const addOwn = () => {
      const { path, what } = sorted[next++]!;
      if (what) add(path, what.kind ?? "f", what.oid);
    };
    // `<mode> <oid> <stage>\t<path>\0`, sorted by the bytes of the path. An unmerged path has several entries, all of them changed.
    const entry = (line: Buffer) => {
      const tab = line.indexOf(9);
      const path = line.subarray(tab + 1);
      const [mode, oid] = line.toString("latin1", 0, tab).split(" ") as [string, string];
      const kind = mode === "120000" ? "l" : mode === "100755" ? "x" : "f";
      while (next < sorted.length && Buffer.compare(sorted[next]!.path, path) < 0) addOwn();
      const same = next < sorted.length && sorted[next]!.path.equals(path);
      if (same && sorted[next]!.what) sorted[next]!.what!.kind ??= kind;
      if (!same && mode !== "160000") add(path, kind, oid);
    };
    await runGit(dir, ["ls-files", "-s", "-z"], async (out) => {
      let rest: Buffer = Buffer.alloc(0);
      for await (const c of out) {
        const data = rest.length > 0 ? Buffer.concat([rest, c]) : c;
        let from = 0;
        for (let end = data.indexOf(0); end !== -1; end = data.indexOf(0, from)) {
          entry(data.subarray(from, end));
          from = end + 1;
        }
        rest = data.subarray(from);
      }
    });
    while (next < sorted.length) addOwn();
    return hash.digest("hex");
  }

  /**
   * Hash of the workspace (`TREE_HASH_VERSION`): sha256 over `repo\0<hash of its listing>\n` for the top repo (`.`) and every
   * initialised submodule, sorted by the UTF-8 bytes of the repo path. A replay computes the same hash from its folder.
   */
  async function treeHash(top: Repo, initialized: string[], scans: Map<string, RepoScan>): Promise<string> {
    const hash = createHash("sha256");
    const paths = [".", ...initialized].map((p) => Buffer.from(p)).sort(Buffer.compare);
    for (const path of paths) {
      const name = path.toString();
      hash.update(path).update(`\0${await listingHash(join(top.dir, name), scans.get(name) ?? (await scanRepo(join(top.dir, name))))}\n`);
    }
    return hash.digest("hex");
  }

  /** The commit a first patch starts from: where HEAD leaves the remote's default branch, or the empty tree when there is none. */
  async function anchorOf(dir: string, head: string): Promise<string> {
    const ref = (await gitText(dir, ["rev-parse", "--verify", "-q", "refs/remotes/origin/HEAD"], { ok: true })).trim();
    const base = ref ? (await gitText(dir, ["merge-base", head, ref], { ok: true })).trim() : "";
    return base || (await gitText(dir, ["hash-object", "-t", "tree", "--stdin"], { input: "" })).trim();
  }

  async function patchBlob(repo: Repo, args: string[], budget: { left: number }): Promise<GitBlob> {
    const extra = (await hasModules(repo.dir)) ? ["--ignore-submodules=all"] : [];
    let blob: GitBlob = "";
    await runGit(repo.dir, ["--literal-pathspecs", "diff", ...PATCH_FLAGS, ...extra, ...args], async (out) => void (blob = await spool.put(out, budget)));
    return blob;
  }

  async function checkpointOf(repos: Repo[], heads: Record<string, string>, subs: Record<string, string>, initialized: string[], prev: PaneGit | undefined, link: PaneGit["link"], budget: { left: number }) {
    const out: NonNullable<GitManifest["checkpoint"]>["repos"] = [];
    for (const repo of repos) {
      const head = heads[repo.path]!;
      const base = prev?.repos[repo.path];
      if (base === undefined) {
        const anchor = link?.anchors[repo.path] ?? (await anchorOf(repo.dir, head));
        out.push({ path: repo.path, head, anchor, patch: await patchBlob(repo, [anchor, head], budget) });
      } else out.push({ path: repo.path, head, patch: base === head ? "" : await patchBlob(repo, [base, head], budget) });
    }
    return { taken_at: link?.at ?? deps.now(), top_remote: await remoteOf(repos[0]!.dir), repos: out, submodules: subs, initialized };
  }

  /**
   * The uncommitted changes of every tracked repo. A large untracked file is only hashed here (a file seen before is not read
   * again); `store` copies it to the spool, and is called only when the changes are to be sent.
   */
  async function changesOf(repos: Repo[], others: Repo[], heads: Record<string, string>, budget: { left: number }) {
    const value: NonNullable<GitManifest["changes"]> = { tree_hash_version: TREE_HASH_VERSION, repos: [] };
    /** The scan of every repo, by path; the workspace hash uses them too, so each repo is scanned once. */
    const scans = new Map<string, RepoScan>();
    const later: (() => Promise<void>)[] = [];
    const keys: unknown[] = [];
    for (const repo of [...repos, ...others]) {
      const scan = await scanRepo(repo.dir);
      scans.set(repo.path, scan);
      // A diff compares every file again unless it gets the names.
      const paths = scan.changed.length <= PATHS_PER_COMMAND ? ["--", ...scan.changed] : [];
      const diff = scan.changed.length === 0 ? "" : await patchBlob(repo, [heads[repo.path]!, ...paths], budget);
      const untracked: GitUntracked[] = [];
      for (const name of scan.untracked) {
        const full = join(repo.dir, name);
        const st = await lstat(full).catch(() => null);
        if (!st) continue;
        const mode = st.mode & 0o777;
        if (st.isSymbolicLink()) untracked.push({ path: name, mode, link: await readlink(full) });
        else if (st.isFile()) {
          const entry: GitUntracked = { path: name, mode };
          untracked.push(entry);
          if (st.size <= INLINE_BYTES) entry.data = await spool.put(createReadStream(full), budget);
          else {
            const known = await fileSha(full);
            entry.data = { sha256: known.sha, size: known.size, total: Math.ceil(known.size / CHUNK_BYTES) };
            later.push(async () => {
              if (await spool.has(entry.data as GitBlobRef)) return;
              const copied = await spool.put(createReadStream(full), { left: 0 });
              if (typeof copied !== "string") entry.data = copied;
            });
          }
        }
      }
      // The other submodules are listed only when they hold uncommitted files; one that is not listed is clean.
      if (others.includes(repo) && diff === "" && untracked.length === 0) continue;
      value.repos.push({ path: repo.path, diff, untracked });
      // The digest follows the content, never whether a value happened to be inline.
      const what = (b: GitBlob | undefined) => (b === undefined ? null : typeof b === "string" ? sha256Of(b) : b.sha256);
      keys.push([repo.path, what(diff), untracked.map((u) => [u.path, u.mode, u.link, what(u.data)])]);
    }
    const store = async () => {
      for (let i = 0; i < later.length; i += FILE_BATCH) await Promise.all(later.slice(i, i + FILE_BATCH).map((f) => f()));
    };
    return { value, digest: sha256Of(JSON.stringify(keys)), scans, store };
  }

  return {
    /**
     * The task was linked to the pane: where the chain starts is fixed now, so that work done before the first turn end (a commit,
     * a push) cannot move the anchor. Throws when git fails; the first checkpoint then takes its anchor at the turn end.
     */
    async link(input: { cwd: string; task: string; prev: PaneGit | undefined }): Promise<PaneGit> {
      const anchors: Record<string, string> = {};
      for (const repo of await trackedRepos(input.cwd)) anchors[repo.path] = await anchorOf(repo.dir, (await gitText(repo.dir, ["rev-parse", "HEAD"])).trim());
      return { task: input.task, n: input.prev?.n ?? 0, repos: {}, subs: {}, changes: null, link: { at: deps.now(), anchors } };
    },
    /**
     * The snapshot of a pane now. It reads HEAD and the files at this moment, so it runs when the turn ends, not when the mark is
     * sent. Throws `GitSnapshotError` when git fails; the caller then keeps the pane state as it was.
     */
    async take(input: TakeInput): Promise<TakeResult> {
      const budget = { left: INLINE_BUDGET };
      const repos = await trackedRepos(input.cwd);
      const heads: Record<string, string> = {};
      for (const repo of repos) heads[repo.path] = (await gitText(repo.dir, ["rev-parse", "HEAD"])).trim();
      const subs = await submodulesOf(repos[0]!.dir);
      // A new task starts a new chain: the first checkpoint carries an anchor again. A state with only a link has no checkpoint yet.
      const same = input.prev?.task === input.task ? input.prev : undefined;
      const prev = same && Object.keys(same.repos).length > 0 ? same : undefined;
      // The same test as the workspace hash: a submodule is initialised when its folder holds a `.git`. Initialising or removing one moves no commit.
      const initialized: string[] = [];
      for (const path of Object.keys(subs).sort()) if (await stat(join(repos[0]!.dir, path, ".git")).then(() => true, () => false)) initialized.push(path);
      const moved = !prev || !sameMap(prev.repos, heads) || !sameMap(prev.subs, subs) || prev.initialized?.join("\0") !== initialized.join("\0");
      const checkpoint = moved ? await checkpointOf(repos, heads, subs, initialized, prev, same?.link, budget) : undefined;
      // The changes have a budget of their own: whether a value is inline never depends on the checkpoint, so the same changes always give the same digest.
      // Every other initialised submodule of the top repo is part of the workspace: its uncommitted files are captured with the chain's.
      const others: Repo[] = [];
      const againstHead = { ...heads };
      for (const [path, sha] of Object.entries(subs)) {
        const dir = join(repos[0]!.dir, path);
        if (heads[path] === undefined && (await stat(join(dir, ".git")).then(() => true, () => false))) {
          againstHead[path] = sha;
          others.push({ path, dir });
        }
      }
      const changes = await changesOf(repos, others, againstHead, { left: INLINE_BUDGET });
      // Changes always follow a new checkpoint: the ones stored before would be applied on top of a different commit.
      if (!moved && changes.digest === prev!.changes) return {};
      await changes.store();
      const top = repos[0]!;
      const tree_hash = await treeHash(top, initialized, changes.scans);
      const manifest: GitManifest = { ...(checkpoint ? { checkpoint } : {}), changes: changes.value };
      const ref = await spool.putBytes(Buffer.from(JSON.stringify(manifest)));
      await spool.nameRefs(ref.sha256, innerRefs(manifest));
      return {
        git: { pane: input.pane, manifest: ref, tree_hash },
        next: { task: input.task, n: (input.prev?.n ?? 0) + 1, repos: heads, subs, initialized, changes: changes.digest },
      };
    },
    /** Every spooled value of a mark: its manifest and the values the manifest names. */
    async blobs(git: GitMark | undefined | null): Promise<GitBlobRef[]> {
      if (!git?.manifest) return [];
      return [git.manifest, ...(await spool.refsOf(git.manifest.sha256).catch(() => [] as GitBlobRef[]))];
    },
    chunk: spool.chunk,
    keep: spool.keep,
    clear: spool.clear,
  };
}

export type GitCapture = ReturnType<typeof createGitCapture>;
