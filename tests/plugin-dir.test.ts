import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pluginInstallDir } from "../server/data-dir";
import { installRecorder, recorderPaths } from "../server/recorder-service";

const made: string[] = [];
async function paseoHome(plugins: unknown): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "pam-plugin-dir-"));
  made.push(home);
  if (plugins !== undefined) await writeFile(join(home, "config.json"), JSON.stringify({ version: 1, pluginsEnabled: true, plugins }));
  return home;
}
afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

const ROOT = join(__dirname, "..");
const exec = async () => ({ ok: true, out: "" });

describe("where the plugin finds its own folder", () => {
  it("reads the path that the daemon keeps for this plugin in its config", async () => {
    const home = await paseoHome({ "paseo-agent-memory": { source: "directory", path: "/opt/plugins/agent-memory", enabled: true } });
    expect(await pluginInstallDir({ PASEO_HOME: home })).toBe("/opt/plugins/agent-memory");
  });

  it("gives null for no config, no entry, or an entry of another plugin", async () => {
    expect(await pluginInstallDir({ PASEO_HOME: await paseoHome(undefined) })).toBeNull();
    expect(await pluginInstallDir({ PASEO_HOME: await paseoHome({}) })).toBeNull();
    expect(await pluginInstallDir({ PASEO_HOME: await paseoHome({ other: { source: "directory", path: "/x" } }) })).toBeNull();
  });

  it("gives null for a config that is not JSON", async () => {
    const home = await paseoHome(undefined);
    await writeFile(join(home, "config.json"), "{not json");
    expect(await pluginInstallDir({ PASEO_HOME: home })).toBeNull();
  });
});

describe("installing the recorder from that folder", () => {
  it("copies the recorder and its one queue file from the folder in the daemon config, and nothing needs import.meta", async () => {
    const home = await paseoHome({ "paseo-agent-memory": { source: "directory", path: ROOT, enabled: true } });
    const data = await mkdtemp(join(tmpdir(), "pam-plugin-dir-data-"));
    made.push(data);
    const dir = join(data, "plugin");
    expect(await installRecorder({ dir, platform: "linux", home: data, node: "/usr/bin/node", exec, log: () => {}, env: { PASEO_HOME: home } })).toBe("installed");
    const p = recorderPaths(dir, data);
    // The recorder sits in `recorder/` and reaches the queue module in `server/`, as it does in the repository.
    const recorder = await readFile(join(p.code, "recorder.mjs"), "utf8");
    expect(recorder).toContain('from "../server/recorder-queue.mjs"');
    expect((await stat(join(dir, "server", "recorder-queue.mjs"))).mode & 0o777).toBe(0o600);
    expect(await readFile(join(dir, "server", "recorder-queue.mjs"), "utf8")).toBe(await readFile(join(ROOT, "server", "recorder-queue.mjs"), "utf8"));
  });

  it("does not install, and says why, when the daemon config has no entry for the plugin", async () => {
    const home = await paseoHome({});
    const data = await mkdtemp(join(tmpdir(), "pam-plugin-dir-data-"));
    made.push(data);
    const logs: string[] = [];
    expect(await installRecorder({ dir: join(data, "plugin"), platform: "linux", home: data, exec, log: (m) => logs.push(m), env: { PASEO_HOME: home } })).toBe("unsupported");
    expect(logs.join(" ")).toMatch(/plugin folder/);
    await mkdir(data, { recursive: true });
  });
});
