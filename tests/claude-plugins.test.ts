import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPluginDescriber, descriptionFromSkillText, listClaudePlugins, readMarketplaceSources, resetClaudePluginLog } from "../server/claude-plugins";
import { resolvePaths } from "../server/harness-paths";

let tmp = "";
let home = "";
let logs: string[] = [];

beforeEach(async () => {
  resetClaudePluginLog();
  tmp = await realpath(await mkdtemp(join(tmpdir(), "claude-plugins-")));
  home = join(tmp, "home");
  await mkdir(join(home, ".claude", "plugins", "cache"), { recursive: true });
  logs = [];
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(tmp, { recursive: true, force: true });
});

const paths = () => resolvePaths({ PATH: "" }, home);
const installDir = (name: string, version = "1.0.0") => join(home, ".claude", "plugins", "cache", "market", name, version);

async function writePlugin(name: string, skills: Record<string, string> = { main: "---\nname: main\ndescription: Does the main thing\n---\n# body" }) {
  const dir = installDir(name);
  await mkdir(join(dir, ".claude-plugin"), { recursive: true });
  await writeFile(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name }));
  for (const [skill, text] of Object.entries(skills)) {
    await mkdir(join(dir, "skills", skill), { recursive: true });
    await writeFile(join(dir, "skills", skill, "SKILL.md"), text);
  }
  return dir;
}

async function writeList(plugins: Record<string, unknown[]>) {
  await writeFile(join(home, ".claude", "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins }));
}

const entry = (scope: string, installPath: string, extra: Record<string, unknown> = {}) => ({ scope, installPath, version: "1.0.0", ...extra });

describe("listClaudePlugins", () => {
  it("returns an empty list without a log line when Claude Code has no plugin list", async () => {
    expect(await listClaudePlugins({ paths: paths() })).toEqual([]);
    expect(logs).toEqual([]);
  });

  it("returns an empty list and one fixed log line for a malformed or misshapen file", async () => {
    await writeFile(join(home, ".claude", "plugins", "installed_plugins.json"), "{not json");
    expect(await listClaudePlugins({ paths: paths() })).toEqual([]);
    await writeFile(join(home, ".claude", "plugins", "installed_plugins.json"), JSON.stringify({ plugins: ["x"] }));
    expect(await listClaudePlugins({ paths: paths() })).toEqual([]);
    expect(logs).toEqual(["claude plugins list unreadable", "claude plugins list unreadable"]);
    // The same failure again, as on the next scan, is not logged again.
    await listClaudePlugins({ paths: paths() });
    await writeFile(join(home, ".claude", "plugins", "installed_plugins.json"), "{still not json");
    await listClaudePlugins({ paths: paths() });
    expect(logs).toHaveLength(2);
    expect(logs.join("\n")).not.toContain(home);
  });

  it("reads a plugin list that is a link to a regular file, and refuses a link to a folder", async () => {
    const dir = await writePlugin("pengi");
    const real = join(tmp, "dotfiles", "installed_plugins.json");
    await mkdir(join(tmp, "dotfiles"), { recursive: true });
    await writeFile(real, JSON.stringify({ version: 2, plugins: { "pengi@market": [entry("user", dir)] } }));
    const link = join(home, ".claude", "plugins", "installed_plugins.json");
    await symlink(real, link);
    expect(await listClaudePlugins({ paths: paths() })).toHaveLength(1);
    await rm(link);
    await symlink(join(tmp, "dotfiles"), link);
    expect(await listClaudePlugins({ paths: paths() })).toEqual([]);
  });

  it("lists a plugin with its name, marketplace, version and real install folder", async () => {
    const dir = await writePlugin("pengi");
    await writeList({ "pengi@market": [entry("user", dir, { version: "5.3.3" })] });
    expect(await listClaudePlugins({ paths: paths() })).toEqual([
      { key: "pengi@market", name: "pengi", marketplace: "market", version: "5.3.3", installReal: dir, scope: "user" },
    ]);
  });

  it("refuses an install path outside ~/.claude/plugins, a relative path and a file", async () => {
    const outside = join(tmp, "elsewhere", "evil");
    await mkdir(outside, { recursive: true });
    const file = join(home, ".claude", "plugins", "cache", "afile");
    await writeFile(file, "x");
    await writeList({
      "evil@market": [entry("user", outside)],
      "rel@market": [entry("user", "cache/market/rel/1.0.0")],
      "file@market": [entry("user", file)],
      "root@market": [entry("user", join(home, ".claude", "plugins"))],
    });
    expect(await listClaudePlugins({ paths: paths() })).toEqual([]);
  });

  it("refuses an install folder that is a link to a folder outside the plugins tree", async () => {
    const outside = join(tmp, "outside-plugin");
    await mkdir(outside, { recursive: true });
    const link = join(home, ".claude", "plugins", "cache", "market", "linked");
    await mkdir(join(link, ".."), { recursive: true });
    await symlink(outside, link);
    await writeList({ "linked@market": [entry("user", link)] });
    expect(await listClaudePlugins({ paths: paths() })).toEqual([]);
  });

  it("lists a plugin once from the first scope in user, local, project order", async () => {
    const dir = await writePlugin("pengi");
    const other = join(home, ".claude", "plugins", "cache", "market", "pengi", "2.0.0");
    await mkdir(other, { recursive: true });
    const work = join(tmp, "work");
    await mkdir(work, { recursive: true });
    await writeList({
      "pengi@market": [entry("project", other, { projectPath: work }), entry("user", dir), entry("local", other, { projectPath: work })],
    });
    const found = await listClaudePlugins({ paths: paths(), workspaces: [work] });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ scope: "user", installReal: dir });
    await writeList({ "pengi@market": [entry("project", other, { projectPath: work }), entry("local", dir)] });
    expect((await listClaudePlugins({ paths: paths(), workspaces: [work] }))[0]).toMatchObject({ scope: "local", installReal: dir });
  });

  it("lists one folder once when two keys share it, under the first key in sorted order", async () => {
    const dir = await writePlugin("shared");
    await writeList({ "zeta@market": [entry("user", dir)], "alpha@market": [entry("user", dir)] });
    expect((await listClaudePlugins({ paths: paths() })).map((plugin) => plugin.key)).toEqual(["alpha@market"]);
  });

  it("keeps a project entry only when its project is one of the workspaces", async () => {
    const dir = await writePlugin("pengi");
    const work = join(tmp, "work");
    await mkdir(work, { recursive: true });
    await writeList({ "pengi@market": [entry("project", dir, { projectPath: work })] });
    expect(await listClaudePlugins({ paths: paths(), workspaces: [join(tmp, "other")] })).toEqual([]);
    expect(await listClaudePlugins({ paths: paths() })).toEqual([]);
    expect(await listClaudePlugins({ paths: paths(), workspaces: [work] })).toHaveLength(1);
    await writeList({ "pengi@market": [entry("project", dir)] });
    expect(await listClaudePlugins({ paths: paths(), workspaces: [work] })).toEqual([]);
  });

  it("skips a key that a publish request would refuse, a name that fails the name rule, or a repeated name", async () => {
    const good = await writePlugin("good");
    const dup = join(home, ".claude", "plugins", "cache", "other", "good", "1.0.0");
    await mkdir(dup, { recursive: true });
    await writeList({
      "bad name!@market": [entry("user", good)],
      "nomarket": [entry("user", good)],
      "trail@": [entry("user", good)],
      "has space@market": [entry("user", good)],
      "good@bad/market": [entry("user", good)],
      "good@a-market": [entry("user", good)],
      "good@z-market": [entry("user", dup)],
    });
    const found = await listClaudePlugins({ paths: paths() });
    expect(found.map((plugin) => plugin.key)).toEqual(["good@a-market"]);
  });
});

describe("descriptionFromSkillText", () => {
  it("reads a one-line, a quoted and a block description, removes control characters and cuts to 200", () => {
    expect(descriptionFromSkillText("---\nname: a\ndescription: Plain text\n---\n")).toBe("Plain text");
    expect(descriptionFromSkillText('---\ndescription: "Quoted: text"\n---\n')).toBe("Quoted: text");
    expect(descriptionFromSkillText("---\ndescription: >\n  first line\n  second line\nother: 1\n---\n")).toBe("first line second line");
    expect(descriptionFromSkillText("---\ndescription: a\u0007b‮c\n---\n")).toBe("a b c");
    expect(descriptionFromSkillText(`---\ndescription: ${"x".repeat(300)}\n---\n`)).toHaveLength(200);
    expect(descriptionFromSkillText("# no front matter\ndescription: nope")).toBe("");
    expect(descriptionFromSkillText("---\nname: a\n---\n")).toBe("");
  });
});

describe("describeClaudePlugins", () => {
  it("lists skills with descriptions, the manifest and the size, and never a folder", async () => {
    const dir = await writePlugin("pengi", {
      a: "---\ndescription: First skill\n---\n",
      b: "# no front matter",
    });
    await mkdir(join(dir, "skills", "no-file"), { recursive: true });
    await writeList({ "pengi@market": [entry("user", dir, { version: "5.3.3" })] });
    const plugins = await listClaudePlugins({ paths: paths() });
    const described = await createPluginDescriber()(paths(), plugins);
    expect(described).toEqual([
      {
        key: "pengi@market",
        name: "pengi",
        version: "5.3.3",
        skillCount: 2,
        hasManifest: true,
        sizeBytes: expect.any(Number),
        fileCount: 3,
        tooLarge: false,
        skills: [
          { name: "a", description: "First skill" },
          { name: "b", description: "" },
        ],
      },
    ]);
    expect(JSON.stringify(described)).not.toContain(tmp);
  });

  it("flags a plugin without a manifest and a plugin over the upload limits, and keeps the other plugins", async () => {
    const bare = join(home, ".claude", "plugins", "cache", "market", "bare", "1.0.0");
    await mkdir(join(bare, "skills", "s"), { recursive: true });
    await writeFile(join(bare, "skills", "s", "SKILL.md"), "# s");
    const big = await writePlugin("big");
    for (let i = 0; i < 21; i++) await writeFile(join(big, `blob-${i}.bin`), Buffer.alloc(499_000, 1));
    const fine = await writePlugin("fine");
    await writeList({ "bare@market": [entry("user", bare)], "big@market": [entry("user", big)], "fine@market": [entry("user", fine)] });
    const described = await createPluginDescriber()(paths(), await listClaudePlugins({ paths: paths() }));
    const byName = Object.fromEntries(described.map((plugin) => [plugin.name, plugin]));
    expect(byName.bare).toMatchObject({ hasManifest: false, tooLarge: false, skillCount: 1 });
    expect(byName.big).toMatchObject({ hasManifest: true, tooLarge: true });
    expect(byName.fine).toMatchObject({ hasManifest: true, tooLarge: false });
  });
});

describe("createPluginDescriber", () => {
  const measured = { sizeBytes: 1, fileCount: 1, tooLarge: false, hasManifest: true, complete: true };

  async function listed(...names: string[]) {
    const entries: Record<string, unknown[]> = {};
    for (const name of names) entries[`${name}@market`] = [entry("user", await writePlugin(name))];
    await writeList(entries);
    return listClaudePlugins({ paths: paths() });
  }

  it("does not walk a plugin again while the folder, version and plugin list are unchanged", async () => {
    const measure = vi.fn(async () => measured);
    const describe = createPluginDescriber({ measure });
    const plugins = await listed("a", "b");
    await describe(paths(), plugins);
    await describe(paths(), plugins);
    expect(measure).toHaveBeenCalledTimes(2);
  });

  it("walks again after the plugin list changed, and drops a plugin that is no longer listed", async () => {
    const measure = vi.fn(async () => measured);
    const describe = createPluginDescriber({ measure });
    await describe(paths(), await listed("a", "b"));
    const later = new Date(Date.now() + 60_000);
    await utimes(join(home, ".claude", "plugins", "installed_plugins.json"), later, later);
    await describe(paths(), await listClaudePlugins({ paths: paths() }));
    expect(measure).toHaveBeenCalledTimes(4);
    await describe(paths(), (await listClaudePlugins({ paths: paths() })).slice(0, 1));
    await describe(paths(), await listClaudePlugins({ paths: paths() }));
    expect(measure).toHaveBeenCalledTimes(5);
  });

  it("measures at most four plugins at once and keeps the order of the list", async () => {
    let running = 0;
    let entered = 0;
    let peak = 0;
    let release!: () => void;
    const allFourRunning = new Promise<void>((resolve) => {
      release = resolve;
    });
    const measure = async () => {
      peak = Math.max(peak, ++running);
      if (++entered === 4) setTimeout(release, 10);
      if (entered <= 4) await allFourRunning;
      running--;
      return measured;
    };
    const names = ["a", "b", "c", "d", "e", "f", "g", "h"];
    const described = await createPluginDescriber({ measure })(paths(), await listed(...names));
    expect(peak).toBe(4);
    expect(described.map((plugin) => plugin.name)).toEqual(names);
  });

  it("does not keep a failed walk: the next call walks again and returns the real values", async () => {
    const failed = { sizeBytes: 0, fileCount: 0, tooLarge: false, hasManifest: false, complete: false };
    const measure = vi.fn().mockResolvedValueOnce(failed).mockResolvedValue(measured);
    const describe = createPluginDescriber({ measure });
    const plugins = await listed("a");
    expect((await describe(paths(), plugins))[0]).toMatchObject({ hasManifest: false });
    expect((await describe(paths(), plugins))[0]).toMatchObject({ hasManifest: true, fileCount: 1 });
    await describe(paths(), plugins);
    expect(measure).toHaveBeenCalledTimes(2);
  });

  it("walks again when files inside the install folder changed and the list did not", async () => {
    const measure = vi.fn(async () => measured);
    const describe = createPluginDescriber({ measure });
    const plugins = await listed("a");
    await describe(paths(), plugins);
    const later = new Date(Date.now() + 120_000);
    await utimes(plugins[0]!.installReal, later, later);
    await describe(paths(), plugins);
    expect(measure).toHaveBeenCalledTimes(2);
  });
});


describe("readMarketplaceSources", () => {
  const writeMarketplaces = (entries: Record<string, unknown>) =>
    writeFile(join(home, ".claude", "plugins", "known_marketplaces.json"), JSON.stringify(entries));
  const from = (source: Record<string, unknown>) => ({ source, installLocation: join(home, "somewhere"), lastUpdated: "2026-01-01T00:00:00.000Z" });
  const sources = async () => Object.fromEntries(await readMarketplaceSources(paths()));

  it("shows a GitHub repository by owner and name, also when the address is a git URL", async () => {
    await writeMarketplaces({
      short: from({ source: "github", repo: "acme/tools" }),
      https: from({ source: "git", url: "https://github.com/acme/https-tools.git" }),
      scp: from({ source: "git", url: "git@github.com:acme/scp-tools.git" }),
      ssh: from({ source: "git", url: "ssh://git@github.com/acme/ssh-tools" }),
    });
    expect(await sources()).toEqual({
      short: { kind: "github", repo: "acme/tools" },
      https: { kind: "github", repo: "acme/https-tools" },
      scp: { kind: "github", repo: "acme/scp-tools" },
      ssh: { kind: "github", repo: "acme/ssh-tools" },
    });
  });

  it("never keeps a login part of an address", async () => {
    await writeMarketplaces({
      hub: from({ source: "git", url: "https://someone:t0ken-value@github.com/acme/private.git" }),
      other: from({ source: "git", url: "https://someone:t0ken-value@git.example.com/acme/private.git" }),
      file: from({ source: "url", url: "https://someone:t0ken-value@plugins.example.com/marketplace.json" }),
      odd: from({ source: "git", url: "https://someone:t0ken/value@github.com/acme/private.git" }),
    });
    const found = await sources();
    expect(found).toEqual({
      hub: { kind: "github", repo: "acme/private" },
      other: { kind: "marketplace", name: "other" },
      file: { kind: "marketplace", name: "file" },
      odd: { kind: "marketplace", name: "odd" },
    });
    expect(JSON.stringify(found)).not.toMatch(/t0ken|someone|@/);
    expect(logs.join("\n")).not.toMatch(/t0ken|someone/);
  });

  it("marks a marketplace that is a local folder or file, without its path", async () => {
    await writeMarketplaces({
      folder: from({ source: "directory", path: join(tmp, "market") }),
      single: from({ source: "file", path: join(tmp, "market", "marketplace.json") }),
    });
    const found = await sources();
    expect(found).toEqual({ folder: { kind: "local" }, single: { kind: "local" } });
    expect(JSON.stringify(found)).not.toContain(tmp);
  });

  it("leaves out an entry it cannot read, and every entry when the file is missing or broken", async () => {
    expect(await sources()).toEqual({});
    await writeFile(join(home, ".claude", "plugins", "known_marketplaces.json"), "{not json");
    expect(await sources()).toEqual({});
    await writeMarketplaces({
      good: from({ source: "github", repo: "acme/tools" }),
      "no-source": { installLocation: "x" },
      "bad-repo": from({ source: "github", repo: "https://someone:t0ken-value@github.com/acme/x" }),
      "no-url": from({ source: "git" }),
      unknown: from({ source: "something-new" }),
    });
    expect(await sources()).toEqual({ good: { kind: "github", repo: "acme/tools" } });
  });
});
