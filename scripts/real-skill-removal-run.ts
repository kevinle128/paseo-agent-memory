/**
 * A manual check, not shipped with the plugin: after a new version of a team plugin, what do the real `claude` and
 * `codex` load? The plugin's own adapters install a version with the skills `a` and `b`, then one that drops `b`,
 * changes `a` and adds `c`. The manifest version stays the same, because a team version number is not the plugin's
 * manifest version. In that case Claude Code does not copy the plugin into its cache folder again, so the run also
 * fails when a session loads the plugin from there.
 *
 * Everything a CLI writes stays in one temporary root: it gets a fresh home and config folders there, only those
 * variables and PATH, and a macOS sandbox profile that refuses every other file write. No command needs a login or a
 * model call. macOS only.
 *
 *   node scripts/real-skill-removal-run.ts
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir, userInfo } from "node:os";
import { delimiter, dirname, extname, join, relative, sep } from "node:path";
import type { ProviderRun, ProviderTool } from "../server/provider-marketplace";
import type { ToolPlugin } from "../server/tool-flow";

// The server sources import each other without an extension, which Node does not resolve on its own.
registerHooks({
  resolve: (specifier, context, next) => next(specifier.startsWith(".") && !extname(specifier) ? `${specifier}.ts` : specifier, context),
});

const { agentMemoryPluginsDir, agentMemorySkillsDir, claudeDir, codexConfigFile, codexDir, providerMarketplaceDir, resolvePaths, MARKETPLACE_NAME } =
  await import("../server/harness-paths.ts");
const { loadLocalCatalog } = await import("../server/local-tree.ts");
const { ownParentInside } = await import("../server/own-parent.ts");
const { createClaudeAdapter, createCodexAdapter } = await import("../server/provider-marketplace.ts");
const { replaceWithCopy } = await import("../server/replace-folder.ts");
const { syncTool } = await import("../server/tool-flow.ts");

const PLUGIN = "removal-check";
const ID = `${PLUGIN}@${MARKETPLACE_NAME}`;
const MANIFEST_VERSION = "1.0.0";
const SANDBOX = "/usr/bin/sandbox-exec";
const TIMEOUT_MS = 120_000;

const realHome = userInfo().homedir;
const temp = await realpath(tmpdir());
let root = "";

/** The record goes into a pull request, so it names no folder of this user. */
const shown = (text: string) => (root ? text.replaceAll(root, "<root>") : text).replaceAll(temp, "<tmp>").replaceAll(realHome, "~");
const say = (line = "") => console.log(shown(line));

function findBinary(name: string): string {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const candidate = join(dir, name);
    if (dir && existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  throw new Error(`${name} is not on PATH`);
}

interface Ran {
  code: number | string;
  stdout: string;
  stderr: string;
}

/**
 * Spawned directly, never through a shell, so a shell function of the same name is not what runs. With `requests`, the
 * process is a headless session: one control request is written at a time, after the answer to the one before. No user
 * message is sent, so no turn starts.
 */
function execute(file: string, args: string[], env: Record<string, string>, cwd: string, requests: object[] = []): Promise<Ran> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { env, cwd, stdio: ["pipe", "pipe", "pipe"], detached: true });
    let stdout = "";
    let stderr = "";
    let sent = 0;
    let timedOut = false;
    const next = () => {
      const request = requests[sent];
      if (!request) return void child.stdin.end();
      child.stdin.write(`${JSON.stringify({ type: "control_request", request_id: String(sent++), request })}\n`);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) process.kill(-child.pid, "SIGKILL");
    }, TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => {
      const answered = stdout.split('"control_response"').length;
      stdout += chunk.toString("utf8");
      if (requests.length > 0 && stdout.endsWith("\n") && stdout.split('"control_response"').length > answered) next();
    });
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: "spawn", stdout, stderr: error.message });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code: timedOut ? "timeout" : (code ?? signal ?? "unknown"), stdout, stderr });
    });
    next();
  });
}

/** Relative path to content hash of every file and link below `top`; `top` may be one file. */
async function treeOf(top: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const walk = async (path: string): Promise<void> => {
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!info) return;
    if (info.isDirectory()) {
      for (const name of await readdir(path)) await walk(join(path, name));
      return;
    }
    const bytes = info.isSymbolicLink() ? await readlink(path) : info.isFile() ? await readFile(path) : "special";
    found.set(relative(top, path).split(sep).join("/"), sha256(bytes));
  };
  await walk(top);
  return found;
}

const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const digestOf = (tree: Map<string, string>) => sha256(JSON.stringify([...tree].sort(([left], [right]) => (left < right ? -1 : 1))));

/** The trees of the real home that a plugin install would change. */
const REAL_TREES = [join(".claude", "plugins"), join(".codex", "plugins"), join(".codex", "config.toml")];
const hashRealTrees = () => Promise.all(REAL_TREES.map((path) => treeOf(join(realHome, path))));

/** A path below a real tree without the names of the plugins that are installed there. A session marker keeps its pid. */
const unnamed = (path: string) => (path.includes("/") ? `${path.split("/")[0]}/<names>${/\/\.in_use\/\d+$/.exec(path)?.[0] ?? "/<file>"}` : path);

async function run(): Promise<boolean> {
  root = await realpath(await mkdtemp(join(temp, "skill-removal-run-")));
  const home = join(root, "home");
  const work = join(root, "work");
  const env: Record<string, string> = {
    PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
    HOME: home,
    XDG_CONFIG_HOME: join(root, "xdg", "config"),
    XDG_DATA_HOME: join(root, "xdg", "data"),
    XDG_CACHE_HOME: join(root, "xdg", "cache"),
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    CLAUDE_CODE_PLUGIN_CACHE_DIR: join(home, ".claude", "plugins"),
    CODEX_HOME: join(home, ".codex"),
  };
  for (const dir of [work, env.XDG_CONFIG_HOME!, env.XDG_DATA_HOME!, env.XDG_CACHE_HOME!, env.CLAUDE_CONFIG_DIR!, env.CODEX_HOME!]) await mkdir(dir, { recursive: true });

  const writable = [root, temp, "/private/tmp"].map((path) => `(subpath ${JSON.stringify(path)})`);
  const profile = `(version 1)(allow default)(deny file-write*)(allow file-write* ${writable.join(" ")} (literal "/dev/null") (literal "/dev/tty") (subpath "/dev/fd"))`;
  const fenced: Fenced = (binary, args, requests) => execute(SANDBOX, ["-p", profile, binary, ...args], env, work, requests);

  say("## Variables passed to each CLI (nothing else)");
  for (const [name, value] of Object.entries(env)) say(`- ${name}=${value}`);
  say();
  say("## Write fence");
  say(`- sandbox profile: ${profile}`);
  const noFence = () => {
    for (const tool of ["claude", "codex"]) say(`BLOCKED ${tool}: no write fence`);
    return false;
  };
  if (!existsSync(SANDBOX)) return noFence();
  const inside = await fenced("/usr/bin/touch", [join(work, "fence-inside")]);
  const probe = join(realHome, `.skill-removal-fence-probe-${randomBytes(6).toString("hex")}`);
  const outside = await fenced("/usr/bin/touch", [probe]);
  const escaped = existsSync(probe);
  if (escaped) await rm(probe, { force: true });
  say(`- write inside the temporary root: exit ${inside.code}`);
  say(`- write in the real home: exit ${outside.code}, ${escaped ? "the file was created" : "no file was created"} (${outside.stderr.trim()})`);
  if (inside.code !== 0 || outside.code === 0 || escaped) return noFence();

  const before = await hashRealTrees();
  let ok = true;
  for (const tool of ["claude", "codex"] as const) ok = (await runTool(tool, { env, fenced })) && ok;
  const after = await hashRealTrees();

  say();
  say("## Real trees, sha256 before and after");
  REAL_TREES.forEach((path, index) => {
    const [left, right] = [before[index]!, after[index]!];
    const same = digestOf(left) === digestOf(right);
    say(`- ~/${path}: ${left.size} files, before ${digestOf(left)}, after ${digestOf(right)}: ${same ? "equal" : "DIFFERENT"}`);
    if (same) return;
    ok = false;
    for (const name of new Set([...left.keys(), ...right.keys()])) {
      if (left.get(name) === right.get(name)) continue;
      say(`  - differs: ${unnamed(name)}`);
      console.error(`differs: ${path}/${name}`);
    }
  });
  return ok;
}

type Fenced = (binary: string, args: string[], requests?: object[]) => Promise<Ran>;
type Skills = Record<string, string>;

const skillText = (name: string, body: string) => `---\nname: ${name}\ndescription: Removal check skill ${name}.\n---\n${body}\n`;

async function writePlugin(dir: string, skills: Skills): Promise<void> {
  await rm(dir, { recursive: true, force: true });
  const manifest = JSON.stringify({ name: PLUGIN, version: MANIFEST_VERSION, description: "removal check" });
  const files = [
    [".claude-plugin/plugin.json", manifest],
    [".codex-plugin/plugin.json", manifest],
    ...Object.entries(skills).map(([skill, body]) => [`skills/${skill}/SKILL.md`, skillText(skill, body)]),
  ];
  for (const [path, text] of files) {
    await mkdir(join(dir, dirname(path!)), { recursive: true });
    await writeFile(join(dir, path!), text!);
  }
}

async function runTool(tool: ProviderTool, world: { env: Record<string, string>; fenced: Fenced }): Promise<boolean> {
  const { env, fenced } = world;
  const home = env.HOME!;
  const binary = findBinary(tool);
  say();
  say(`## ${tool}`);
  say(`- binary: ${binary} -> ${await realpath(binary)}`);
  say(`- version: ${(await fenced(binary, ["--version"])).stdout.trim()}`);
  let blocked: string | null = null;

  /** Runs one command, and records its exit code and the folders under the temporary root it wrote. */
  const command = async (argv: string[], requests?: object[]): Promise<Ran> => {
    const start = await treeOf(root);
    const ran = await fenced(binary, argv, requests);
    const end = await treeOf(root);
    const folders = new Set<string>();
    // Only the folders two levels below a config folder: a CLI writes many files of its own.
    for (const name of new Set([...start.keys(), ...end.keys()])) if (start.get(name) !== end.get(name)) folders.add(dirname(name).split("/").slice(0, 4).join("/"));
    say(`- \`${tool} ${argv.join(" ")}\`: exit ${ran.code}`);
    if (folders.size > 0) say(`  - wrote in: ${[...folders].sort().join(", ")}`);
    if (ran.code !== 0) {
      const message = `${ran.stderr}\n${ran.stdout}`;
      const denied = /(?:operation not permitted|EPERM)[^\n]*?((?:\/[^\s'":]+)+)?/i.exec(message);
      blocked ??= denied
        ? `write outside the temporary root (${denied[1] ?? "path not named"})`
        : /log ?in|logged in|authenticat|api key/i.test(message)
          ? `\`${argv.join(" ")}\` asks for a login`
          : `\`${argv.join(" ")}\` exit ${ran.code}: ${message.trim().split("\n")[0]}`;
    }
    return ran;
  };
  const adapterRun: ProviderRun = async (argv) => {
    const ran = await command(argv);
    if (ran.code !== 0) throw new Error(`${tool} exit ${ran.code}`);
    return ran.stdout;
  };

  // The plugin's side, wired as `server/managed-home.ts` does it, in a home of its own inside the temporary one.
  const paths = resolvePaths({ SHELL: "/bin/zsh", CODEX_HOME: env.CODEX_HOME }, home);
  const marketplaceRoot = providerMarketplaceDir(paths, tool);
  const stateDir = join(tool === "claude" ? claudeDir(paths) : codexDir(paths), "plugins");
  const deps = {
    run: adapterRun,
    root: marketplaceRoot,
    guard: (target: string) => ownParentInside(target, marketplaceRoot, true, paths),
    platform: process.platform,
    stateGuard: () => ownParentInside(join(stateDir, "probe"), undefined, true, paths),
  };
  const adapter =
    tool === "claude"
      ? createClaudeAdapter({
          ...deps,
          stateFiles: ["settings.json", join("plugins", "installed_plugins.json"), join("plugins", "known_marketplaces.json")].map((name) => join(claudeDir(paths), name)),
        })
      : createCodexAdapter({ ...deps, stateFiles: [codexConfigFile(paths)] });

  const managed = join(agentMemoryPluginsDir(paths), PLUGIN);
  let records: Parameters<typeof syncTool>[0]["records"] = [];
  let fingerprint: string | undefined;
  /** Puts a new version in `~/.agent-memory/plugins` and runs the plugin's pass for this tool. */
  const sync = async (skills: Skills): Promise<boolean> => {
    const staged = join(root, "staged");
    await writePlugin(staged, skills);
    await replaceWithCopy(staged, managed);
    await rm(staged, { recursive: true, force: true });
    const catalog = await loadLocalCatalog(agentMemorySkillsDir(paths), agentMemoryPluginsDir(paths), process.platform);
    const plugins: ToolPlugin[] = catalog.plugins.map((plugin) => ({ ...plugin, team: true }));
    const pass = await syncTool({ adapter, active: true, plugins, records, unreadable: catalog.unreadablePlugins, ...(fingerprint ? { fingerprint } : {}), force: false });
    records = pass.records;
    fingerprint = pass.fingerprint;
    return pass.installed.has(PLUGIN) && pass.failed.size === 0 && pass.conflicts.size === 0;
  };

  const check = (label: string, ok: boolean) => {
    say(`  - check, ${label}: ${ok ? "pass" : "FAIL"}`);
    return ok;
  };
  const skillFiles = (tree: Map<string, string>) => [...tree].filter(([path]) => path.startsWith("skills/")).sort();
  const listFiles = (tree: Map<string, string>) =>
    [...tree].sort().map(([path, hash]) => (path.startsWith("skills/") ? `${path} sha256 ${hash}` : path)).join(", ") || "no file";

  /** Claude Code: a headless session says which folder it takes the plugin from and which of its skills it offers. */
  const claudeLoads = async (label: string): Promise<{ folder: string; offered: string[] } | null> => {
    const log = join(root, `session-${label}.log`);
    const ran = await command(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--debug-file", log], [
      { subtype: "initialize" },
      { subtype: "reload_plugins" },
    ]);
    type Answer = { response?: { request_id?: string; response?: { plugins?: { name: string; path: string }[]; commands?: { name: string }[] } } };
    const reloaded = ran.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Answer)
      .find((message) => message.response?.request_id === "1")?.response?.response;
    const folder = reloaded?.plugins?.find((plugin) => plugin.name === PLUGIN)?.path;
    if (!folder) {
      blocked ??= /log ?in|authenticat|api key/i.test(ran.stderr) ? "the session asks for a login" : "the session named no plugin path";
      return null;
    }
    const lines = (await readFile(log, "utf8").catch(() => "")).split("\n").filter((line) => line.includes("load skills from plugin") && line.includes(PLUGIN));
    for (const line of new Set(lines.map((line) => line.replace(/^\S+ /, "")))) say(`  - debug log: ${line}`);
    const offered = (reloaded?.commands ?? []).flatMap((entry) => (entry.name.startsWith(`${PLUGIN}:`) ? [entry.name.slice(PLUGIN.length + 1)] : []));
    return { folder, offered };
  };

  /** Codex loads its own copy. The skills it offers are in the input it would give the model; no model is called. */
  const codexLoads = async (): Promise<{ folder: string; offered: string[] }> => {
    const ran = await command(["debug", "prompt-input"]);
    const text = ran.stdout.replaceAll("\\n", "\n");
    for (const line of text.split("\n").filter((line) => /`r\d+` = /.test(line))) say(`  - skill root: ${line.trim()}`);
    const offered = [...new Set([...text.matchAll(new RegExp(`${PLUGIN}:([a-z])\\b`, "g"))].map((match) => match[1]!))];
    return { folder: join(env.CODEX_HOME!, "plugins", "cache", MARKETPLACE_NAME, PLUGIN, MANIFEST_VERSION), offered };
  };

  const step = async (label: string, name: string, skills: Skills): Promise<boolean> => {
    say(`### version ${name} (${Object.entries(skills).map(([skill, body]) => `${skill} with text ${body}`).join(", ")})`);
    const synced = await sync(skills);
    if (blocked) return false;
    say(`### ${label}`);
    const listed = await command(tool === "claude" ? ["plugin", "list", "--json"] : ["plugin", "list", "--json", "-m", MARKETPLACE_NAME]);
    const all = JSON.parse(listed.stdout || "null") as unknown;
    const rows = (Array.isArray(all) ? all : ((all as { installed?: unknown[] } | null)?.installed ?? [])) as Record<string, unknown>[];
    const row = rows.find((entry) => entry.id === ID || entry.pluginId === ID);
    say(`  - plugin list: ${JSON.stringify(row)}`);
    const loads = tool === "claude" ? await claudeLoads(name) : await codexLoads();
    if (!loads || blocked) return false;
    const copy = await treeOf(loads.folder);
    say(`  - loaded copy: ${loads.folder}`);
    say(`  - its files: ${listFiles(copy)}`);
    say(`  - skills offered: ${loads.offered.sort().join(", ")}`);
    const expected = Object.entries(skills).map(([skill, body]) => [`skills/${skill}/SKILL.md`, sha256(skillText(skill, body))]).sort();
    let ok = check("the plugin's pass installed it", synced);
    ok = check("the loaded copy holds exactly the skill files of this version", JSON.stringify(skillFiles(copy)) === JSON.stringify(expected)) && ok;
    ok = check("the tool offers exactly the skills of this version", JSON.stringify(loads.offered) === JSON.stringify(Object.keys(skills).sort())) && ok;
    if (tool === "claude") {
      const cache = join(env.CLAUDE_CONFIG_DIR!, "plugins", "cache");
      ok = check("the loaded copy is not in the cache folder", !loads.folder.startsWith(`${cache}${sep}`)) && ok;
      const installPath = String(row?.installPath ?? "");
      say(`  - known residue, does not fail the run, cache folder ${installPath}: ${listFiles(await treeOf(installPath))}`);
    }
    return ok;
  };

  const first = await step("after version N", "N", { a: "X", b: "B" });
  const second = !blocked && (await step("after version N+1", "N+1", { a: "Y", c: "C" }));
  say();
  if (blocked) {
    say(`BLOCKED ${tool}: ${blocked}`);
    return false;
  }
  say(`RESULT ${tool}: ${first && second ? "pass" : "FAILED"}`);
  return first && second;
}

let passed = false;
try {
  passed = await run();
} finally {
  if (root) {
    await rm(root, { recursive: true, force: true });
    say();
    // Printed past `shown`, which would hide which folder was removed.
    console.log(existsSync(root) ? `cleanup: FAILED to remove ${root.replace(temp, "<tmp>")}` : `cleanup: removed ${root.replace(temp, "<tmp>")}`);
  }
}
process.exitCode = passed ? 0 : 1;
