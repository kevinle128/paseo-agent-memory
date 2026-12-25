import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { unzipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";

/**
 * A Git install of a plugin has no `node_modules`: the daemon gets the tree and compiles `index.server.ts` with the
 * host modules only. This test does that with the compiler of the installed Paseo app, so it runs where the app is.
 */
const APP = "/Applications/Paseo.app/Contents";
const NODE = join(APP, "MacOS", "Paseo");
const PLUGINS = join(APP, "Resources", "app.asar", "node_modules", "@getpaseo", "server", "dist", "server", "server", "plugins");

const ROOT = join(__dirname, "..");

/** Run with the Node of the app, which can read its archive: compile, load as the daemon does, and build one zip. */
const LOAD = `
import { readFileSync, writeFileSync } from "node:fs";
const [plugins, directory, out] = process.argv.slice(2);
const { compileDirectoryPlugin } = await import(plugins + "/compiler-build.js");
const { evaluateBundle } = await import(plugins + "/bundle-evaluator.js");
// The version of the app's own server: the compiler checks it against the range in paseo-plugin.json.
const { version } = JSON.parse(readFileSync(plugins + "/../../../../package.json", "utf8"));
const { serverBundle, manifest } = await compileDirectoryPlugin(directory, version);
evaluateBundle(serverBundle);
const zip = globalThis.buildZip([
  { path: "plugin.json", content: "{}", encoding: "utf-8", is_executable: false },
  { path: "bin/run.sh", content: "#!/bin/sh\\n", encoding: "utf-8", is_executable: true },
]);
writeFileSync(out, zip);
process.stdout.write(manifest.id);
`;

let made: string[] = [];
afterEach(async () => {
  for (const dir of made) await rm(dir, { recursive: true, force: true });
  made = [];
});

async function folder(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

describe.skipIf(!existsSync(NODE))("an installed plugin, which has no node_modules", () => {
  it("compiles with the Paseo plugin compiler and builds a zip", async () => {
    const tree = await folder("plugin-tree-");
    await cp(ROOT, tree, { recursive: true, filter: (from) => !["node_modules", ".git"].includes(basename(from)) });
    expect(existsSync(join(tree, "node_modules"))).toBe(false);
    // Only the copy gets this line, so that the loaded bundle hands out its zip writer.
    await appendFile(join(tree, "index.server.ts"), '\nimport { publishZip } from "./server/publish-zip";\n(globalThis as Record<string, unknown>).buildZip = publishZip;\n');
    const scratch = await folder("plugin-load-");
    const script = join(scratch, "load.mjs");
    const out = join(scratch, "package.zip");
    await writeFile(script, LOAD);

    const { stdout } = await promisify(execFile)(NODE, [script, PLUGINS, tree, out], {
      env: { ELECTRON_RUN_AS_NODE: "1", HOME: scratch, PATH: process.env.PATH },
      timeout: 60_000,
    });

    expect(stdout).toBe("paseo-agent-memory");
    const read = unzipSync(await readFile(out));
    expect(Object.fromEntries(Object.entries(read).map(([path, bytes]) => [path, Buffer.from(bytes).toString()]))).toEqual({
      "bin/run.sh": "#!/bin/sh\n",
      "plugin.json": "{}",
    });
  }, 90_000);
});
