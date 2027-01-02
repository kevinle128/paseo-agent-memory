/**
 * A manual check, not shipped with the plugin: do the start hooks of a team plugin run in the real `codex`, `agy`,
 * `claude` and Cursor after the app installs and updates it, and is all of it gone after an uninstall? The sync of the
 * app (`createManagedHome`) does each step, with a catalog record that makes the plugin a team plugin. For an edit of
 * the member that stays open, the catalog sync of the app reads the team versions from a server on this machine, and
 * the merge of the app puts a newer version into the edited folder by a clock that the script sets 11 minutes ahead.
 *
 * The input is a folder of the pengi plugin, or of one laid out like it: its start hook puts
 * "pengi MODE ACTIVE — level: <level>" (in Codex "pengi CONTROL ... mode=<level>") into the request to the model, and
 * reads the level from `~/.config/pengi/config.json`. The run works on a copy, with two more Python files and, when no
 * file of the plugin has one, an executable bit.
 *
 * Each tool has its own temporary home, its own model server on this machine and its own process group, and runs inside
 * a macOS sandbox profile that refuses each file write outside one temporary root, and each network connection that
 * leaves the machine. The run stops when a probe write outside that root is not refused. Codex, Antigravity and Claude
 * Code run a session. A Cursor
 * session needs a login, so for Cursor the plugin loader of the installed app says which command it would run, and that
 * command is run. macOS only.
 *
 *   node scripts/real-plugin-hooks-run.ts <plugin folder> [codex|agy|claude|cursor]
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { tmpdir, userInfo } from "node:os";
import { delimiter, dirname, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { ManagedTargetId, Paths } from "../server/harness-paths";

// The server sources import each other without an extension, which Node does not resolve on its own.
registerHooks({
  resolve: (specifier, context, next) => next(specifier.startsWith(".") && !extname(specifier) ? `${specifier}.ts` : specifier, context),
});

type Tool = ManagedTargetId;
const TOOLS: readonly Tool[] = ["codex", "agy", "claude", "cursor"];
const NAMES: Record<Tool, string> = { codex: "Codex", agy: "Antigravity", claude: "Claude Code", cursor: "Cursor" };
const ROWS = [
  "Install by the app, level not set: `full`",
  "Level `off` and `lite` after install, level file unchanged",
  "Update with a changed hook file: new text runs, no manual step",
  "Level `off` and `lite` after update, level file unchanged",
  "Edited copy: nothing new is turned on; a forced pass repairs it",
  "Copy with `.pyc` and `.DS_Store`, hooks not on: a pass that is not forced turns them on",
  "Uninstall: member content unchanged, nothing of the plugin left",
  "An executable file of the plugin keeps its bit in the copy",
  "Edit open: the team text runs and not the edited text, folder unchanged",
  "Edit open and a newer team version: its text runs, folder unchanged",
  "Folder quiet for 10 minutes: the edit is merged onto the newer version, the old folder is saved, its text runs",
] as const;
type Row = (typeof ROWS)[number];
type Cells = Partial<Record<Row, string>>;

const SANDBOX = "/usr/bin/sandbox-exec";
const CURSOR_APP = "/Applications/Cursor.app/Contents/Resources/app";
const TIMEOUT_MS = 90_000;
const INSIDE = "--inside";

const realHome = userInfo().homedir;
const temp = realpathSync(tmpdir());

/** The output goes into a report, so it names no folder of this user. */
const shownIn = (root: string) => (text: string) => text.replaceAll(root, "<root>").replaceAll(temp, "<tmp>").replaceAll(realHome, "~");

interface Ran {
  code: number | string;
  stdout: string;
  stderr: string;
}

/** Spawned directly, never through a shell, so a shell function of the same name is not what runs. */
function execute(file: string, args: string[], env: Record<string, string>, cwd: string, stdin = ""): Promise<Ran> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.stdin.on("error", () => undefined);
    child.stdin.end(stdin);
    child.on("error", (error) => resolve({ code: "spawn", stdout, stderr: error.message }));
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code: timedOut ? "timeout" : (code ?? signal ?? "unknown"), stdout, stderr });
    });
  });
}

const exists = (path: string) => lstat(path).then(() => true, () => false);
const readText = (path: string) => readFile(path, "utf8").catch(() => null);

async function write(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

/** Every file below `dir`, as paths from it. */
async function filesOf(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => !entry.isDirectory()).map((entry) => relative(dir, join(entry.parentPath, entry.name))).sort();
}

// ---------------------------------------------------------------------------------------------------
// The outer process: proves the write fence, then runs one sandboxed process for each tool.

function findBinary(name: string): string | null {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const candidate = join(dir, name);
    if (dir && existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

async function outer(input: string, only: Tool | undefined): Promise<boolean> {
  const root = await realpath(await mkdtemp(join(temp, "plugin-hooks-run-")));
  const say = (line = "") => console.log(shownIn(root)(line));
  const results: Partial<Record<Tool, Cells>> = {};
  try {
    const profile = `(version 1)(allow default)(deny network*)(allow network* (local ip "localhost:*") (remote ip "localhost:*"))(deny file-write*)(allow file-write* (subpath ${JSON.stringify(root)}) (literal "/dev/null") (literal "/dev/tty") (subpath "/dev/fd"))`;
    const fenced = (args: string[], env: Record<string, string>) => execute(SANDBOX, ["-p", profile, ...args], env, root);
    say("## Write fence");
    say(`- sandbox profile: ${profile}`);
    const noFence = () => (say("BLOCKED: no write fence, so no tool was started"), false);
    if (!existsSync(SANDBOX)) return noFence();
    const inside = await fenced(["/usr/bin/touch", join(root, "fence-inside")], {});
    const probe = join(realHome, `.plugin-hooks-fence-probe-${randomBytes(6).toString("hex")}`);
    const outside = await fenced(["/usr/bin/touch", probe], {});
    const escaped = existsSync(probe);
    if (escaped) await rm(probe, { force: true });
    say(`- write inside the temporary root: exit ${inside.code}`);
    say(`- write in the real home: exit ${outside.code}, ${escaped ? "the file was created" : "no file was created"}`);
    if (inside.code !== 0 || outside.code === 0 || escaped) return noFence();

    await cp(await realpath(input), join(root, "plugin"), { recursive: true, preserveTimestamps: true });
    for (const tool of TOOLS) {
      if (only && tool !== only) continue;
      const binary = tool === "cursor" ? (existsSync(CURSOR_APP) ? CURSOR_APP : null) : findBinary(tool);
      say();
      say(`## ${NAMES[tool]}`);
      if (!binary) {
        results[tool] = Object.fromEntries(ROWS.map((row) => [row, `not possible (${tool} is not installed)`]));
        say(`- not possible: ${tool} is not installed`);
        continue;
      }
      for (const dir of ["tmp", "store"]) await mkdir(join(root, tool, dir), { recursive: true });
      const env = { PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter), HOME: join(root, tool, "home"), TMPDIR: join(root, tool, "tmp") };
      const script = fileURLToPath(import.meta.url);
      // Type transforms: a server file uses a TypeScript form that Node does not strip by default.
      const child = spawn(SANDBOX, ["-p", profile, process.execPath, "--experimental-transform-types", "--disable-warning=ExperimentalWarning", script, INSIDE, root, tool, binary], {
        env,
        cwd: root,
        stdio: ["ignore", "inherit", "inherit"],
        detached: true,
      });
      const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
      const listed = await execute("/bin/ps", ["-A", "-o", "pgid=,command="], {}, root);
      const prefix = `${child.pid} `;
      const left = listed.stdout.split("\n").flatMap((line) => (line.trimStart().startsWith(prefix) ? [line.trimStart().slice(prefix.length).trim().slice(0, 120)] : []));
      if (left.length > 0) process.kill(-child.pid!, "SIGKILL");
      say(`- process group ${child.pid}: exit ${code}, ${left.length === 0 ? "no process left" : `ended ${left.length} left over: ${left.join(" | ")}`}`);
      results[tool] = JSON.parse((await readText(join(root, tool, "result.json"))) ?? "{}") as Cells;
    }
  } finally {
    await rm(root, { recursive: true, force: true });
    say();
    // Printed past `say`, which would hide which folder was removed.
    console.log(existsSync(root) ? `cleanup: FAILED to remove ${root.replace(temp, "<tmp>")}` : `cleanup: removed ${root.replace(temp, "<tmp>")}`);
  }

  console.log();
  console.log("## Matrix");
  console.log(`| Step | ${TOOLS.map((tool) => NAMES[tool]).join(" | ")} |`);
  console.log(`|---|${TOOLS.map(() => "---|").join("")}`);
  for (const row of ROWS) console.log(`| ${row} | ${TOOLS.map((tool) => results[tool]?.[row] ?? "not run").join(" | ")} |`);
  return !Object.values(results).some((cells) => Object.values(cells).some((cell) => cell.startsWith("FAIL")));
}

// ---------------------------------------------------------------------------------------------------
// The inner process: one tool, inside the fence.

/** Answers the three model protocols with a short text, and keeps each request body. */
async function modelServer(): Promise<{ port: number; requests: string[]; close: () => void }> {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    request.on("end", () => {
      requests.push(body);
      const url = request.url ?? "";
      const json = (value: unknown) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
      const events = (list: [string, object][]) => {
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const [type, data] of list) response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        response.end();
      };
      // OpenAI responses (Codex).
      if (url.includes("/responses")) {
        const item = { type: "message", role: "assistant", id: "m1", content: [{ type: "output_text", text: "ok" }] };
        const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: null, output_tokens_details: null };
        return events([
          ["response.created", { response: { id: "r1" } }],
          ["response.output_item.done", { output_index: 0, item }],
          ["response.completed", { response: { id: "r1", output: [item], usage } }],
        ]);
      }
      // Anthropic messages (Claude Code).
      if (url.includes("/v1/messages")) {
        if (url.includes("count_tokens")) return json({ input_tokens: 1 });
        const message = { id: "msg_1", type: "message", role: "assistant", model: "local", stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
        if (!body.includes('"stream":true')) return json({ ...message, content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" });
        return events([
          ["message_start", { message: { ...message, content: [] } }],
          ["content_block_start", { index: 0, content_block: { type: "text", text: "" } }],
          ["content_block_delta", { index: 0, delta: { type: "text_delta", text: "ok" } }],
          ["content_block_stop", { index: 0 }],
          ["message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }],
          ["message_stop", {}],
        ]);
      }
      // Gemini (Antigravity).
      const answer = { candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP", index: 0 }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } };
      if (url.includes("stream")) return void response.writeHead(200, { "content-type": "text/event-stream" }).end(`data: ${JSON.stringify(answer)}\n\n`);
      return json(request.method === "GET" ? { models: [], data: [] } : answer);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as { port: number }).port, requests, close: () => (server.closeAllConnections(), server.close()) };
}

type Served = { item: { version: number; content_hash: string; file_count: number; total_bytes: number }; files: object[] };

/** Answers the catalog reads of the app: the list and the package that `serve` was last given, and each version it was given. */
async function catalogServer(): Promise<{ origin: string; serve: (held: Served) => void; close: () => void }> {
  let held: Served | undefined;
  const versions = new Map<number, Served>();
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8").on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      let data: object | undefined = request.url?.endsWith("/list") ? { items: held ? [held.item] : [] } : held;
      if (request.url?.endsWith("/history/get")) {
        const kept = versions.get((JSON.parse(body) as { version: number }).version);
        data = kept && {
          version: { ...kept.item, description: "", note: "", updated_by: "admin", approved_by: null, request_id: null, changes: null, created_at_ms: 1 },
          files: kept.files,
        };
      }
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ code: 0, data }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    serve: (next) => versions.set((held = next).item.version, next),
    close: () => (server.closeAllConnections(), server.close()),
  };
}

/** Runs the plugin loader that the installed Cursor ships, and prints the hooks of each user plugin. */
const CURSOR_LOADER = `const fs = require("fs"), Module = require("module");
const D = ${JSON.stringify(`${CURSOR_APP}/extensions/cursor-agent-host/dist`)};
let src = fs.readFileSync(D + "/main.js", "utf8");
const at = src.lastIndexOf('let n={};(()=>{"use strict";r.r(n)');
if (at < 0) throw new Error("the loader of this Cursor version is not where this script looks for it");
const load = Module._load;
Module._load = function (request, ...rest) { return request === "vscode" ? {} : load.call(this, request, ...rest); };
new Function("require", "module", "exports", "__dirname", "__filename", src.slice(0, at) + "globalThis.__r=r})()")(Module.createRequire(D + "/main.js"), { exports: {} }, {}, D, D + "/main.js");
const r = globalThis.__r;
(async () => {
  for (const file of fs.readdirSync(D)) if (/^\\d+\\.js$/.test(file)) for (const [id, module] of Object.entries(Module.createRequire(D + "/main.js")("./" + file).modules)) r.m[id] ??= module;
  const found = await r(48577).wp([], { userHomeDir: process.argv[2], loadClaude: true, loadUserLocal: true, loadCursorFirstParty: false, log: { log() {}, info() {}, warn() {}, error() {} } });
  console.log(JSON.stringify(found.plugins.map((plugin) => ({ name: plugin.identifier.sourceInfo.name, hooks: plugin.hooks?.config?.hooks ?? {} }))));
})().catch((error) => { console.error(String(error.message).slice(0, 300)); process.exit(1); });
`;

/** The level that a request or a hook answer shows, or "none". Codex gets another text than the other tools. */
const LEVEL = /pengi (?:MODE ACTIVE (?:—|\\u2014) level: |CONTROL generation=\d+ revision=\d+ mode=)([a-z]+)/g;
const levelIn = (texts: readonly string[]) => [...new Set(texts.flatMap((text) => [...text.matchAll(LEVEL)].map((match) => match[1]!)))].join("+") || "none";

/** The tables of a TOML text: the header line and the lines below it, without the blank lines at the end. */
function tables(text: string): Map<string, string> {
  const found = new Map<string, string>();
  let header = "";
  let lines: string[] = [];
  const keep = () => found.set(header, lines.join("\n").replace(/\n+$/, ""));
  for (const line of text.split("\n")) {
    if (/^\s*\[/.test(line)) {
      keep();
      header = line.trim();
      lines = [];
    } else lines.push(line);
  }
  keep();
  return found;
}

async function inner(root: string, tool: Tool, binary: string): Promise<void> {
  const say = (line: string) => console.log(shownIn(root)(line));
  const cells: Cells = {};
  const resultFile = join(root, tool, "result.json");
  const cell = async (row: Row, value: string) => {
    cells[row] = value;
    await writeFile(resultFile, JSON.stringify(cells));
    say(`- ${value.startsWith("FAIL") ? "CHECK" : "check"}, ${row}: ${value}`);
  };

  const { agentMemoryHeldPluginsDir, agentMemoryPluginsDir, codexDir, resolvePaths, MARKETPLACE_NAME } = await import("../server/harness-paths.ts");
  const { createManagedHome } = await import("../server/managed-home.ts");
  const { checkSendableTree } = await import("../server/publish-local.ts");
  const { createStore } = await import("../server/store.ts");
  const { collectInstalledTree, createTeamCatalogSync, hashDiskTree, hashTeamCatalogFiles } = await import("../server/team-catalog.ts");
  const { createInventoryApi } = await import("../server/inventory-api.ts");
  const { createTeamChanges } = await import("../server/team-changes.ts");
  const { createWorkQueue } = await import("../server/work-queue.ts");

  const home = join(root, tool, "home");
  const work = join(root, tool, "work");
  const paths: Paths = resolvePaths({ SHELL: "/bin/zsh" }, home);
  const env = { PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter), HOME: home, TMPDIR: process.env.TMPDIR! };
  await mkdir(work, { recursive: true });
  const codexHome = codexDir(paths);
  const server = await modelServer();
  const version = tool === "cursor" ? (JSON.parse((await readFile(join(CURSOR_APP, "package.json"), "utf8"))) as { version: string }).version : (await execute(binary, ["--version"], env, work)).stdout.trim();
  say(`- version: ${version}`);
  say(`- model server: 127.0.0.1:${server.port}`);

  // The team copy: the plugin, two Python files for the cache files, and at least one executable file.
  const source = join(root, "plugin");
  const name = await (async () => {
    for (const rel of [".claude-plugin/plugin.json", "plugin.json"]) {
      const text = await readText(join(source, rel));
      if (text) return (JSON.parse(text) as { name: string }).name;
    }
    throw new Error("the input folder has no plugin manifest with a name");
  })();
  const team = join(agentMemoryPluginsDir(paths), name);
  await cp(source, team, { recursive: true, preserveTimestamps: true });
  await write(join(team, "tools", "helper.py"), "VALUE = 1\n");
  await write(join(team, "tools", "run.py"), "import helper\nprint(helper.VALUE)\n");
  const executableOf = async (dir: string) => {
    const found: string[] = [];
    for (const rel of await filesOf(dir)) if (statSync(join(dir, rel)).mode & 0o111) found.push(rel);
    return found;
  };
  if ((await executableOf(team)).length === 0) await chmod(join(team, "tools", "run.py"), 0o755);
  // A team version is what a publish of the input holds: the files that a request cannot carry are not in it.
  const copied = await collectInstalledTree(team, process.platform);
  if (!copied) throw new Error("the team copy cannot be read as a catalog package");
  const { unsendable, oversize } = checkSendableTree(copied);
  for (const rel of [...unsendable, ...oversize]) await rm(join(team, rel));
  say(`- left out of the team copy, as by a publish: ${[...unsendable, ...oversize].join(", ") || "nothing"}`);

  const store = createStore(join(root, tool, "store"));
  let teamVersion = 0;
  /** The record that a pull of the team catalog leaves for the folder as it is now. */
  const publish = async () => {
    const files = await collectInstalledTree(team, process.platform);
    if (!files) throw new Error("the team copy cannot be read as a catalog package");
    const saved = await store.readManaged();
    await store.writeManaged({
      version: 1,
      symlinks: saved?.symlinks ?? [],
      agyPlugins: saved?.agyPlugins ?? [],
      cursorPlugins: saved?.cursorPlugins ?? [],
      claudePlugins: saved?.claudePlugins ?? [],
      codexPlugins: saved?.codexPlugins ?? [],
      ...(saved?.providerFingerprints ? { providerFingerprints: saved.providerFingerprints } : {}),
      catalogItems: [{ kind: "plugin", name, teamId: "team", itemId: "item", version: ++teamVersion, contentHash: hashTeamCatalogFiles(files), diskHash: hashDiskTree(files) }],
    });
  };

  // What the member had before: own hooks, trust of another plugin, settings and the level file.
  const levelFile = join(home, ".config", "pengi", "config.json");
  const levelText = (level?: string) => `${JSON.stringify({ member: "settings", ...(level ? { defaultMode: level } : {}) }, null, 2)}\n`;
  const ownHooks = { claude: "true", other: "true" };
  const configToml = join(codexHome, "config.toml");
  const member: Record<Tool, Record<string, string>> = {
    codex: {
      [configToml]: `# member settings\nmodel = "gpt-5"\n\n[plugins."other@elsewhere"]\nenabled = false\n\n[hooks.state."other@elsewhere:hooks/hooks.json:session_start:0:0"]\ntrusted_hash = "sha256:1111"\ntrusted_content_hash = "sha256:2222"\n\n[hooks.state."${join(codexHome, "hooks.json")}:session_start:0:0"]\ntrusted_hash = "sha256:3333"\n`,
      [join(codexHome, "hooks.json")]: `{ "hooks": { "SessionStart": [{ "hooks": [{ "type": "command", "command": "${ownHooks.other}" }] }] } }\n`,
    },
    agy: {
      [join(home, ".gemini", "config", "hooks.json")]: `{ "mine": { "SessionStart": [{ "type": "command", "command": "${ownHooks.other}", "timeout": 5 }] } }\n`,
      [join(home, ".gemini", "antigravity-cli", "settings.json")]: '{"modelProvider":"gemini"}\n',
    },
    claude: {
      [join(home, ".claude", "settings.json")]: `{\n  "cleanupPeriodDays": 30,\n  "hooks": { "SessionStart": [{ "hooks": [{ "type": "command", "command": "${ownHooks.claude}" }] }] }\n}\n`,
    },
    cursor: { [join(home, ".cursor", "hooks.json")]: `{ "version": 1, "hooks": { "sessionStart": [{ "command": "${ownHooks.other}" }] } }\n` },
  };
  for (const [file, text] of Object.entries(member[tool])) await write(file, text);
  await write(levelFile, levelText());

  const app = createManagedHome({
    store,
    paths,
    env: { PATH: env.PATH, TMPDIR: env.TMPDIR },
    systemDirs: [],
    detect: async () => [tool],
    findCodex: async () => binary,
    findClaude: async () => binary,
    findAgy: async () => binary,
    agyTimeoutMs: TIMEOUT_MS,
  });
  /** One sync of the app. `force` is what Install, Try again and Rescan run. */
  const sync = async (force = false) => {
    const report = await app.reconcile({ force });
    const own = report.tools.find((row) => row.name === name && row.targetId === tool);
    if (teamVersion > 0 && (await exists(team)) && own?.state !== "done") throw new Error(`the sync did not install the plugin: ${JSON.stringify({ state: own?.state, limitations: report.limitations, conflicts: report.conflicts.length })}`);
  };

  const marketplaceCopy = join(codexHome, "plugins", "cache", MARKETPLACE_NAME, name);
  const copyDir = async (): Promise<string> => {
    if (tool === "codex") return join(marketplaceCopy, (await readdir(marketplaceCopy))[0]!);
    if (tool === "claude") return join(home, ".agent-memory", "marketplaces", "claude", "plugins", name);
    return join(home, tool === "agy" ? ".gemini/config/plugins" : ".cursor/plugins/local", name);
  };
  const generated = async () => (tool === "agy" ? join(await copyDir(), "hooks.json") : tool === "cursor" ? join(await copyDir(), ".cursor-plugin", "plugin.json") : null);

  /** A new session, or for Cursor the command its loader gives. Returns the texts that a level or a marker is read from. */
  const session = async (): Promise<string[]> => {
    const url = `http://127.0.0.1:${server.port}`;
    server.requests.length = 0;
    if (tool === "cursor") {
      const loader = join(root, tool, "loader.cjs");
      await writeFile(loader, CURSOR_LOADER);
      const loaded = await execute(process.execPath, [loader, home], env, work);
      if (loaded.code !== 0) throw new Error(`the Cursor loader failed: ${loaded.stderr.trim()}`);
      const hooks = (JSON.parse(loaded.stdout.trim().split("\n").at(-1)!) as { name: string; hooks: Record<string, { command: string }[]> }[]).find((plugin) => plugin.name === name)?.hooks ?? {};
      const out: string[] = [];
      for (const hook of hooks.sessionStart ?? []) {
        const ran = await execute("/bin/sh", ["-c", hook.command], { ...env, CURSOR_VERSION: version, CURSOR_PLUGIN_ROOT: await copyDir(), CURSOR_PROJECT_DIR: work }, work, "{}");
        out.push(ran.stdout);
      }
      return out;
    }
    const ran =
      tool === "codex"
        ? await execute(binary, ["exec", "--skip-git-repo-check", "-c", "model_provider=local", "-c", `model_providers.local={name="local",base_url="${url}/v1",wire_api="responses",requires_openai_auth=false}`, "-m", "gpt-5", "hello"], { ...env, CODEX_HOME: codexHome }, work)
        : tool === "agy"
          ? await execute(binary, ["--no-server", "-p", "hello", "--print-timeout", "40s"], { ...env, TERM: "xterm", GEMINI_API_KEY: "local-key-000000000000000000000000000000", GOOGLE_GEMINI_BASE_URL: url, AGY_CLI_DISABLE_AUTO_UPDATE: "1" }, work)
          : await execute(binary, ["-p", "hello"], { ...env, ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: "local-key", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" }, work);
    if (server.requests.length === 0) throw new Error(`the session sent no request (exit ${ran.code}): ${`${ran.stderr}\n${ran.stdout}`.trim().split("\n").slice(-3).join(" / ")}`);
    return [...server.requests];
  };

  /** Runs one row: each problem it returns fails the cell. */
  const row = async (label: Row, check: () => Promise<string[]>) => {
    try {
      const problems = await check();
      const passed = tool === "cursor" ? "pass (loader and command)" : "pass";
      await cell(label, problems.length === 0 ? passed : `FAIL (${shownIn(root)(problems.join("; "))})`);
    } catch (error) {
      await cell(label, `FAIL (${shownIn(root)((error as Error).message).replaceAll("|", "/").replaceAll("\n", " ").slice(0, 400)})`);
    }
  };
  const expectLevel = async (wanted: string, when: string): Promise<string[]> => {
    const seen = levelIn(await session());
    say(`  - session, ${when}: level ${seen}`);
    return seen === wanted ? [] : [`${when}: level ${seen}, expected ${wanted}`];
  };
  const levels = async (): Promise<string[]> => {
    const problems: string[] = [];
    for (const [level, wanted] of [["off", "none"], ["lite", "lite"]] as const) {
      await write(levelFile, levelText(level));
      problems.push(...(await expectLevel(wanted, `level file says ${level}`)));
      if ((await readText(levelFile)) !== levelText(level)) problems.push(`the level file changed at ${level}`);
    }
    await write(levelFile, levelText());
    return problems;
  };

  await row(ROWS[0], async () => {
    await publish();
    await sync(true);
    return expectLevel("full", "after install, level not set");
  });
  await row(ROWS[7], async () => {
    const wanted = await executableOf(team);
    const held = await executableOf(await copyDir());
    say(`  - executable files of the team copy: ${wanted.join(", ")}`);
    const lost = wanted.filter((rel) => !held.includes(rel));
    return wanted.length === 0 ? ["the team copy has no executable file"] : lost.map((rel) => `no executable bit in the copy: ${rel}`);
  });
  await row(ROWS[1], levels);

  const MARKER = "UPDATED-HOOK-TEXT";
  /** Adds a marker to the text that the start hook of the plugin folder `dir` gives. */
  const mark = async (dir: string, marker: string) => {
    const hook = join(dir, "hooks", "pengi-instructions.js");
    const text = await readFile(hook, "utf8");
    // Codex takes its text from a second function.
    await writeFile(hook, `${text}\nfor (const key of ["getpengiInstructions", "getCodexActivation"]) {\n  const previous = module.exports[key];\n  module.exports[key] = (...args) => previous(...args) + "\\n${marker}";\n}\n`);
  };
  await row(ROWS[2], async () => {
    await mark(team, MARKER);
    await publish();
    await sync();
    const texts = await session();
    const seen = levelIn(texts);
    const marked = texts.some((value) => value.includes(MARKER));
    say(`  - session, after update: level ${seen}, new text ${marked ? "present" : "absent"}`);
    return [...(seen === "full" ? [] : [`level ${seen}, expected full`]), ...(marked ? [] : ["the new text of the hook is not there"])];
  });
  await row(ROWS[3], levels);

  const trustLines = async () => ((await readText(configToml)) ?? "").split("\n").filter((line) => line.startsWith("trusted_")).join("\n");
  const sameAsTeam = async () => {
    const copy = await copyDir();
    const own = (await generated()) ? relative(copy, (await generated())!) : null;
    const held = (await filesOf(copy)).filter((rel) => rel !== own);
    const wanted = await filesOf(team);
    if (JSON.stringify(held) !== JSON.stringify(wanted)) return false;
    for (const rel of wanted) if (!(await readFile(join(copy, rel))).equals(await readFile(join(team, rel)))) return false;
    return true;
  };

  /** A copy with its hook file counts as on. Without the file it stands for a copy that has no hooks yet. */
  const asBefore = async (file: string) => {
    say("  - the hook file of the copy is removed first: the copy then has no hooks on, as one from before this change");
    await rm(file);
  };

  if (tool === "claude") {
    await cell(ROWS[4], "not in scope (Claude Code has no trust step)");
    await cell(ROWS[5], "not in scope (Claude Code has no trust step)");
  } else {
    await row(ROWS[4], async () => {
      const problems: string[] = [];
      const edited = join(await copyDir(), "hooks", "pengi-activate.js");
      await writeFile(edited, `${await readFile(edited, "utf8")}\n// edited on this machine\n`);
      const file = await generated();
      if (file) await asBefore(file);
      const before = await trustLines();
      await sync();
      if (tool === "codex") {
        if ((await trustLines()) !== before) problems.push("the trust values changed for an edited copy");
        problems.push(...(await expectLevel("none", "edited copy, pass not forced")));
      } else if (await exists(file!)) problems.push("a hook file was written into an edited copy");
      await sync(true);
      if (!(await sameAsTeam())) problems.push("the forced pass did not put the team copy back");
      problems.push(...(await expectLevel("full", "after the forced pass")));
      return problems;
    });
    await row(ROWS[5], async () => {
      const problems: string[] = [];
      const copy = await copyDir();
      const python = existsSync("/opt/homebrew/bin/python3") ? "/opt/homebrew/bin/python3" : "/usr/bin/python3";
      const ran = await execute(python, ["tools/run.py"], env, copy);
      const compiled = (await filesOf(copy)).filter((rel) => rel.startsWith("tools/") && rel.endsWith(".pyc"));
      say(`  - Python run in the copy: exit ${ran.code}, ${compiled.length} compiled file(s) written`);
      if (ran.code !== 0 || compiled.length === 0) return [`Python wrote no compiled file (exit ${ran.code})`];
      await writeFile(join(copy, ".DS_Store"), "written by the file manager");
      const file = await generated();
      if (file) await asBefore(file);
      await sync();
      const after = await copyDir();
      if ((await exists(join(after, ".DS_Store"))) || (await exists(join(after, compiled[0]!)))) problems.push("the files that programs wrote are still in the copy");
      problems.push(...(await expectLevel("full", "after a pass that is not forced")));
      return problems;
    });
  }

  // The member asks for the plugin and keeps an edit of it open, while the team catalog is a server on this machine.
  const catalogApi = await catalogServer();
  const account = "member";
  await store.writeCredential({
    version: 1,
    origin: catalogApi.origin,
    instanceId: "instance",
    installId: await store.loadOrCreateInstallId(),
    keyId: "key",
    key: "local-key",
    expiresAt: "2099-01-01T00:00:00.000Z",
    account: { userId: account, username: account },
    teams: [],
    deviceName: "run",
    savedAt: new Date().toISOString(),
  });
  const api = createInventoryApi({ signal: new AbortController().signal });
  const readSettings = async () => ({ origin: catalogApi.origin, deviceName: "run", instanceId: "instance" });
  const catalog = createTeamCatalogSync({ store, paths, api, readSettings });
  const dataDir = join(root, tool, "store");
  /** How far the clock of the merge is ahead. The file times stay those of the disk. */
  let ahead = 0;
  const changes = createTeamChanges({
    store,
    readSettings,
    api,
    paths,
    dataDir,
    findGit: async () => (existsSync("/opt/homebrew/bin/git") ? "/opt/homebrew/bin/git" : "/usr/bin/git"),
    enqueue: createWorkQueue(),
    reconcile: async () => {},
    now: () => Date.now() + ahead,
  });
  /** The server now holds the plugin folder `dir` as the team version `number`. */
  const serve = async (dir: string, number: number) => {
    const files = await collectInstalledTree(dir, process.platform);
    if (!files) throw new Error("the served folder cannot be read as a catalog package");
    catalogApi.serve({
      item: { item_id: "item", team_id: "team", kind: "plugin", name, description: "", version: number, content_hash: hashTeamCatalogFiles(files), file_count: files.length, total_bytes: files.reduce((sum, file) => sum + file.bytes.length, 0), updated_by: "admin", created_at_ms: 1, updated_at_ms: number },
      files: files.map((file) => ({ path: file.path, content: file.bytes.toString("base64"), encoding: "base64", size_bytes: file.bytes.length, is_executable: file.executable })),
    });
  };
  const folderHash = async () => hashTeamCatalogFiles((await collectInstalledTree(team, process.platform))!);
  /** One sync as the daemon runs it: the team catalog first, then the merge, then the tools. */
  const pull = async () => {
    const result = await catalog.syncOnce();
    if (result.listFailed || result.issues.length > 0) throw new Error(`the catalog sync reported ${JSON.stringify(result.issues)}`);
    const merges = await changes.mergeOvertaken(result.overtaken ?? []);
    await sync();
    return merges;
  };
  const published = join(root, tool, "published");
  const MINE = "EDITED-BY-MEMBER";
  /** What a new session shows while the edit is open: the text of the team, not that of the member, the folder as it was. */
  const teamRuns = async (marker: string, mine: string): Promise<string[]> => {
    const texts = await session();
    const seen = levelIn(texts);
    const has = (wanted: string) => texts.some((value) => value.includes(wanted));
    say(`  - session, edit open: level ${seen}, ${marker} ${has(marker) ? "present" : "absent"}, ${MINE} ${has(MINE) ? "present" : "absent"}`);
    return [
      ...(seen === "full" ? [] : [`level ${seen}, expected full`]),
      ...(has(marker) ? [] : ["the text of the team version is not there"]),
      ...(has(MINE) ? ["the edited text of the member ran"] : []),
      ...((await folderHash()) === mine ? [] : ["the folder of the member changed"]),
    ];
  };
  /** The start hook as the version that the edit starts from has it. */
  const hookFile = join(team, "hooks", "pengi-instructions.js");
  const startedFrom = await readFile(hookFile, "utf8");
  await row(ROWS[8], async () => {
    await cp(team, published, { recursive: true, preserveTimestamps: true });
    await serve(published, teamVersion);
    await store.writeManaged({ ...(await store.readManaged())!, optedIn: [{ teamId: "team", name, userId: account }] });
    await mark(team, MINE);
    const mine = await folderHash();
    await pull();
    return teamRuns(MARKER, mine);
  });
  const NEWER = "NEWER-TEAM-TEXT";
  await row(ROWS[9], async () => {
    const mine = await folderHash();
    await mark(published, NEWER);
    await serve(published, teamVersion + 1);
    await pull();
    return teamRuns(NEWER, mine);
  });
  await row(ROWS[10], async () => {
    // The member's edit moves to the first line, away from the end of the file, which the newer version changed.
    const comment = `// ${MINE}\n`;
    await writeFile(hookFile, `${comment}${startedFrom}`);
    const before = await folderHash();
    const problems: string[] = [];
    const early = await pull();
    say(`  - merge, folder just changed: ${early.map((merge) => merge.outcome).join(", ") || "none"}`);
    if (early[0]?.outcome !== "waiting" || (await folderHash()) !== before) problems.push("the app did not wait for a quiet folder");
    ahead = 11 * 60_000;
    const merged = await pull();
    say(`  - merge, 11 minutes later: ${merged.map((merge) => (merge.outcome === "not_possible" ? `${merge.outcome} ${merge.code}` : merge.outcome)).join(", ") || "none"}`);
    if (merged[0]?.outcome !== "merged") problems.push("the app did not merge");
    const wanted = `${comment}${await readFile(join(published, "hooks", "pengi-instructions.js"), "utf8")}`;
    if ((await readFile(hookFile, "utf8")) !== wanted) problems.push("the folder is not the newer version with the edit on it");
    const saved = (await readdir(join(dataDir, "skill-backups")).catch(() => [])).map((entry) => join(dataDir, "skill-backups", entry, "team-plugin", name));
    const old = saved.length === 1 ? await collectInstalledTree(saved[0]!, process.platform) : null;
    say(`  - saved copies of the old folder: ${saved.length}`);
    if (!old || hashTeamCatalogFiles(old) !== before) problems.push("the old folder is not saved as it was");
    problems.push(...(await teamRuns(NEWER, await folderHash())));
    return problems;
  });

  await row(ROWS[6], async () => {
    const problems: string[] = [];
    const off = `[hooks.state."${name}@${MARKETPLACE_NAME}:`;
    if (tool === "codex") {
      // The member switches one hook of the plugin off: that choice is to stay.
      const text = await readFile(configToml, "utf8");
      const at = text.indexOf("\n", text.indexOf(off)) + 1;
      await writeFile(configToml, `${text.slice(0, at)}enabled = false\n${text.slice(at)}`);
    }
    // Uninstall while the edit is open: the member no longer asks for the plugin, and the catalog sync retires it.
    await store.writeManaged({ ...(await store.readManaged())!, optedIn: [] });
    await catalog.syncOnce();
    await sync(true);
    if (await exists(team)) problems.push("the plugin folder is still there");
    if ((await readdir(agentMemoryHeldPluginsDir(paths)).catch(() => [])).length > 0) problems.push("a held team version is still there");

    for (const [file, before] of Object.entries(member[tool])) {
      const after = (await readText(file)) ?? "";
      if (file === configToml) {
        const now = tables(after);
        for (const [header, body] of tables(before)) if (now.get(header) !== body) problems.push(`config.toml: the table ${header || "at the top"} changed`);
      } else if (tool === "claude") {
        // Claude Code writes its plugin switches into this file itself, so the other keys are compared.
        const others = (text: string) => {
          const { enabledPlugins: _enabled, extraKnownMarketplaces: _known, ...rest } = JSON.parse(text) as Record<string, unknown>;
          return JSON.stringify(rest);
        };
        if (others(after) !== others(before)) problems.push("settings.json: a key of the member changed");
      } else if (after !== before) problems.push(`${relative(home, file)} changed`);
    }
    if ((await readText(levelFile)) !== levelText()) problems.push("the level file changed");
    if (tool === "codex") {
      const ours = [...tables(await readFile(configToml, "utf8"))].filter(([header]) => header.includes(`${name}@${MARKETPLACE_NAME}`));
      say(`  - tables of the plugin left in config.toml: ${JSON.stringify(ours)}`);
      if (ours.length !== 1 || ours[0]![1].trim() !== "enabled = false") problems.push("config.toml keeps more of the plugin than the switch that is off");
      if (await exists(marketplaceCopy)) problems.push("the installed copy is still there");
    } else if (tool !== "claude") {
      if (await exists(await copyDir())) problems.push("the installed copy is still there");
    } else {
      const listed = await execute(binary, ["plugin", "list", "--json"], env, work);
      if (listed.stdout.includes(`${name}@`)) problems.push("Claude Code still lists the plugin");
      if (await exists(await copyDir())) problems.push("the marketplace copy is still there");
    }
    problems.push(...(await expectLevel("none", "after uninstall")));
    // What the tool and the hooks of the plugin wrote in their own folders. The app wrote none of these.
    const left = (await filesOf(home)).filter((rel) => rel.includes(name) && !rel.startsWith(".agent-memory/") && rel !== relative(home, levelFile));
    const folders = [...new Set(left.map((rel) => rel.split("/").slice(0, 4).join("/")))];
    say(`  - other paths in the home that name the plugin (${left.length} files): ${folders.join(", ") || "none"}`);
    return problems;
  });
  server.close();
  catalogApi.close();
}

const args = process.argv.slice(2);
if (args[0] === INSIDE) {
  await inner(args[1]!, args[2] as Tool, args[3]!);
} else {
  const [input, only] = args;
  if (!input || (only && !TOOLS.includes(only as Tool))) {
    console.error("usage: node scripts/real-plugin-hooks-run.ts <plugin folder> [codex|agy|claude|cursor]");
    process.exitCode = 2;
  } else process.exitCode = (await outer(input, only as Tool | undefined)) ? 0 : 1;
}
