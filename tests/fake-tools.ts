import { cp, lstat, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProviderCliRunner } from "../server/managed-home";

export interface Other {
  id: string;
  scope: string;
  enabled: boolean;
  /** What `claude plugin list` reports. Left out: 1.0.0, the version the test plugins declare. */
  version?: string;
}

/** A stand-in for `claude plugin`: it keeps the marketplaces and plugins in memory and refuses what the real CLI refuses. */
export function fakeClaude(seed: Other[] = []) {
  const marketplaces = new Map<string, string>();
  const plugins: Other[] = [...seed];
  const calls: string[][] = [];
  const fail = { when: null as null | ((argv: string[]) => boolean) };
  const run: ProviderCliRunner = async ({ argv }) => {
    calls.push(argv);
    if (fail.when?.(argv)) throw new Error("claude failed");
    const [, command, sub] = argv;
    const flag = (name: string) => argv[argv.indexOf(name) + 1];
    if (command === "marketplace" && sub === "list") return JSON.stringify([...marketplaces].map(([name, path]) => ({ name, path })));
    if (command === "marketplace" && sub === "add") {
      const manifest = JSON.parse(await readFile(join(argv[4]!, ".claude-plugin", "marketplace.json"), "utf8")) as { name: string };
      marketplaces.set(manifest.name, argv[4]!);
      return "{}";
    }
    if (command === "list") return JSON.stringify(plugins.map((row) => ({ ...row, version: row.version ?? "1.0.0" })));
    const id = argv[argv.length - 1]!;
    const at = plugins.findIndex((row) => row.id === id && row.scope === (flag("-s") ?? "user"));
    if (command === "install") {
      const [name, marketplace] = id.split("@") as [string, string];
      const root = marketplaces.get(marketplace);
      const listed = root ? (JSON.parse(await readFile(join(root, ".claude-plugin", "marketplace.json"), "utf8")) as { plugins: { name: string; source: string }[] }) : null;
      const entry = listed?.plugins.find((row) => row.name === name);
      if (!root || !entry) throw new Error("plugin is not in the marketplace");
      // Claude Code refuses plugin paths that leave the marketplace folder, so the source is a real folder.
      if (!(await lstat(join(root, entry.source))).isDirectory()) throw new Error("plugin source is not a folder");
      if (at === -1) plugins.push({ id, scope: "user", enabled: true });
      return "{}";
    }
    if (command === "update") {
      if (at === -1) throw new Error("not installed");
      if (plugins[at]!.version !== undefined) plugins[at]!.version = "1.0.0";
      return JSON.stringify({ updateOutcome: "updated" });
    }
    if (command === "uninstall") {
      if (at === -1) throw new Error("not installed");
      plugins.splice(at, 1);
      return "{}";
    }
    if (command === "enable" || command === "disable") {
      if (at === -1 || plugins[at]!.enabled === (command === "enable")) throw new Error("already in the goal state");
      plugins[at]!.enabled = command === "enable";
      return "{}";
    }
    throw new Error(`unexpected claude command ${argv.join(" ")}`);
  };
  const verbs = (...names: string[]) => calls.filter((argv) => names.includes(argv[1]!));
  return { run, marketplaces, plugins, calls, fail, verbs };
}

/**
 * A stand-in for `codex plugin`. Whether another plugin is enabled is read from the config file, like Codex does.
 * With `cache`, `add` puts a whole new copy of the plugin there, in a folder named by its manifest version, as the
 * real CLI does.
 */
export function fakeCodex(configFile?: string, seed: { id: string; name: string; marketplace: string; remote?: boolean }[] = [], cache?: string) {
  const others = [...seed];
  const marketplaces = new Map<string, string>();
  const installed = new Set<string>();
  /** What `codex plugin list` reports per plugin id. An id that is not here reports 1.0.0, the version the test plugins declare. */
  const versions = new Map<string, string>();
  const calls: string[][] = [];
  const fail = { when: null as null | ((argv: string[]) => boolean) };
  const run: ProviderCliRunner = async ({ argv }) => {
    calls.push(argv);
    if (fail.when?.(argv)) throw new Error("codex failed");
    const [, command, sub] = argv;
    if (command === "marketplace" && sub === "list") {
      // A seeded plugin's marketplace is configured too, unless it is the remote one, which Codex does not list here.
      const seeded = others.filter((row) => !row.remote && !marketplaces.has(row.marketplace)).map((row) => ({ name: row.marketplace }));
      return JSON.stringify({ marketplaces: [...[...marketplaces].map(([name, root]) => ({ name, root })), ...new Map(seeded.map((row) => [row.name, row])).values()] });
    }
    if (command === "marketplace" && sub === "add") {
      const manifest = JSON.parse(await readFile(join(argv[4]!, ".agents", "plugins", "marketplace.json"), "utf8")) as { name: string };
      if (marketplaces.has(manifest.name)) throw new Error("already added from a different source");
      marketplaces.set(manifest.name, argv[4]!);
      return "{}";
    }
    if (command === "marketplace" && sub === "remove") {
      marketplaces.delete(argv[4]!);
      return "{}";
    }
    if (command === "list") {
      // Without a marketplace, the real command also asks OpenAI for its remote marketplace and can wait without end.
      const only = argv[argv.indexOf("-m") + 1];
      if (!argv.includes("-m") || !only) throw new Error("unfiltered codex plugin list");
      const config = configFile ? await readFile(configFile, "utf8").catch(() => "") : "";
      const enabled = (id: string) => !new RegExp(`\\[plugins\\."${id}"\\]\\nenabled = false`).test(config);
      const ours = [...installed].map((id) => ({ pluginId: id, name: id.split("@")[0], marketplaceName: id.split("@")[1], version: versions.get(id) ?? "1.0.0", enabled: enabled(id) }));
      const theirs = others.map((row) => ({ pluginId: row.id, name: row.name, marketplaceName: row.marketplace, enabled: enabled(row.id) }));
      return JSON.stringify({ installed: [...ours, ...theirs].filter((row) => row.marketplaceName === only), available: [] });
    }
    const id = argv[argv.length - 1]!;
    if (command === "add") {
      const [name, marketplace] = id.split("@") as [string, string];
      const root = marketplaces.get(marketplace);
      if (!root) throw new Error("marketplace is not configured");
      await lstat(join(root, ".agents", "plugins", "marketplace.json"));
      // Codex refuses a plugin without its own manifest.
      const source = join(root, "plugins", name);
      const manifest = JSON.parse(await readFile(join(source, ".codex-plugin", "plugin.json"), "utf8")) as { version?: string };
      if (cache) {
        await rm(join(cache, marketplace, name), { recursive: true, force: true });
        await cp(source, join(cache, marketplace, name, manifest.version ?? "unknown"), { recursive: true });
      }
      installed.add(id);
      versions.delete(id);
      // Adding a plugin again turns it on, as the real command does.
      if (configFile) {
        const config = await readFile(configFile, "utf8").catch(() => "");
        const off = new RegExp(`(\\[plugins\\."${id}"\\]\\nenabled = )false`);
        if (off.test(config)) await writeFile(configFile, config.replace(off, "$1true"));
      }
      return "{}";
    }
    if (command === "remove") {
      installed.delete(id);
      const at = others.findIndex((row) => row.id === id);
      if (at !== -1) others.splice(at, 1);
      return "{}";
    }
    throw new Error(`unexpected codex command ${argv.join(" ")}`);
  };
  return { run, marketplaces, installed, versions, others, calls, fail };
}
