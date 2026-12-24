import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePaths } from "../server/harness-paths";
import { createManagedHome } from "../server/managed-home";
import { detectCodexPlugins, type CodexProblems } from "../server/provider-marketplace";
import { createStore } from "../server/store";
import { DetectedPlugins } from "../shared/plugins";

const reads = vi.hoisted(() => [] as string[]);
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const readFile = ((...args: Parameters<typeof real.readFile>) => {
    reads.push(String(args[0]));
    return real.readFile(...args);
  }) as typeof real.readFile;
  return { ...real, readFile };
});
/** The reads of config.toml and of a marketplace file of the home folder. */
const sourceFileReads = () => reads.filter((path) => path.endsWith("config.toml") || path.endsWith(join(".agents", "plugins", "marketplace.json")));

const TEAM = "agent-memory-team";
const MANIFEST = join(".agents", "plugins", "marketplace.json");

let tmp = "";
let home = "";
let codexHome = "";

beforeEach(async () => {
  tmp = await realpath(await mkdtemp(join(tmpdir(), "codex-problems-")));
  home = join(tmp, "home");
  codexHome = join(home, ".codex");
  await mkdir(codexHome, { recursive: true });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(tmp, { recursive: true, force: true });
});

const table = (name: string, type: string, source?: string) => `[marketplaces.${name}]\nsource_type = "${type}"\n${source === undefined ? "" : `source = "${source}"\n`}`;
const installed = (...ids: string[]) => ids.map((id) => `[plugins."${id}"]\nenabled = true\nnote = "s3cret-value"\n`).join("\n");
const config = (...parts: string[]) => writeFile(join(codexHome, "config.toml"), parts.join("\n"));

const failure = (stderr: string) => Object.assign(new Error("codex failed"), { stderr });
const line = (name: string, path: string, reason: string) => `- \`${name}\` at ${path}: ${reason}`;
const broken = (...lines: string[]) => failure(`Error: failed to load marketplace(s):\n${lines.join("\n")}\n`);
const GONE = "marketplace root does not contain a supported manifest";
const invalid = (file: string, detail: string) => `invalid marketplace file \`${file}\`: ${detail}`;

const rowOf = (marketplace: string) => ({ pluginId: `from-${marketplace}@${marketplace}`, name: `from-${marketplace}`, marketplaceName: marketplace, version: "1.0.0", enabled: true });

interface Listed {
  name: string;
  root: string;
  marketplaceSource?: { sourceType: string; source: string };
}
const listedLocal = (name: string): Listed => ({ name, root: join(home, name), marketplaceSource: { sourceType: "local", source: join(home, name) } });
const listedGit = (name: string): Listed => ({ name, root: join(codexHome, ".tmp", "marketplaces", name), marketplaceSource: { sourceType: "git", source: "https://example.test/x.git" } });

/** `marketplace list` fails with `list` or answers it; `plugin list -m` answers one row, or fails for a name in `refused`. */
function cli(list: Error | (string | Listed)[], refused: Record<string, Error | string> = {}) {
  return async (argv: string[]) => {
    if (argv[1] === "marketplace") {
      if (list instanceof Error) throw list;
      return JSON.stringify({ marketplaces: list.map((entry) => (typeof entry === "string" ? listedLocal(entry) : entry)) });
    }
    const name = argv[argv.indexOf("-m") + 1]!;
    const answer = refused[name];
    if (answer instanceof Error) throw answer;
    return answer ?? JSON.stringify({ installed: [rowOf(name)] });
  };
}

async function problems(run: (argv: string[]) => Promise<string>): Promise<CodexProblems | undefined> {
  let reported: CodexProblems | undefined;
  await detectCodexPlugins(run, home, undefined, codexHome, (found) => void (reported = found)).catch(() => []);
  return reported;
}

const onlySource = async (run: (argv: string[]) => Promise<string>) => {
  const reported = await problems(run);
  expect(reported?.sources).toHaveLength(1);
  return reported!.sources[0]!;
};

describe("why a Codex source cannot be listed", () => {
  const folder = () => join(home, "work", "studio-tools");
  const file = () => join(folder(), MANIFEST);

  it.each([
    ["a folder without a manifest", () => folder(), () => GONE, "folder", undefined],
    ["a missing plugin list", file, () => invalid(file(), "missing field `plugins` at line 1 column 13"), "wrong_shape", "plugins"],
    ["a missing name", file, () => invalid(file(), "missing field `name` at line 1 column 2"), "wrong_shape", "name"],
    ["a missing source", file, () => invalid(file(), "missing field `source` at line 1 column 37"), "wrong_shape", "source"],
    ["a map in place of a list", file, () => invalid(file(), "invalid type: map, expected a sequence at line 1 column 23"), "wrong_shape", undefined],
    ["an empty list in place of the file", file, () => invalid(file(), "invalid length 0, expected struct RawMarketplaceManifest with 3 elements at line 1 column 2"), "wrong_shape", undefined],
    ["a cut value", file, () => invalid(file(), "EOF while parsing a value at line 1 column 15"), "invalid_json", undefined],
    ["a cut object", file, () => invalid(file(), "EOF while parsing an object at line 2 column 0"), "invalid_json", undefined],
    ["a wrong value", file, () => invalid(file(), "expected value at line 1 column 1"), "invalid_json", undefined],
    ["a wrong word", file, () => invalid(file(), "expected ident at line 1 column 2"), "invalid_json", undefined],
    ["a wrong key", file, () => invalid(file(), "key must be a string at line 1 column 17"), "invalid_json", undefined],
    ["no permission", file, () => "failed to read marketplace file: Permission denied (os error 13)", "permission", undefined],
    ["a text of another Codex version", file, () => "something s3cret-value went wrong", "unknown", undefined],
  ])("is told apart for %s", async (_, path, reason, cause, detail) => {
    await config(table("studio-tools", "local", folder()), table("good", "local", "/srv/good"));

    const source = await onlySource(cli(broken(line("studio-tools", path(), reason()))));

    expect(source).toEqual({
      name: "studio-tools",
      kind: "local",
      cause,
      place: `~${path().slice(home.length)}`,
      ...(detail ? { detail } : {}),
      folder: "~/work/studio-tools",
      actions: ["remove"],
    });
  });

  it("says that the registration has no address, and names no place or folder", async () => {
    await config(table("studio-tools", "local"), table("good", "local", "/srv/good"));

    const source = await onlySource(cli(broken(line("studio-tools", "<invalid source>", "configured local marketplace source is missing or empty"))));

    expect(source).toEqual({ name: "studio-tools", kind: "local", cause: "no_address", actions: ["remove"] });
  });

  it("names the installed plugins of that source only, from the table names of config.toml", async () => {
    await config(table("studio-tools", "local", "/srv/studio"), table("good", "local", "/srv/good"), installed("studio-release@studio-tools", "other@good", "a-first@studio-tools"));

    const reported = await problems(cli(broken(line("studio-tools", "/srv/studio", GONE))));

    expect(reported?.sources[0]?.plugins).toEqual(["a-first", "studio-release"]);
    expect(JSON.stringify(reported)).not.toContain("s3cret");
    expect(vi.mocked(console.error).mock.calls.join("\n")).not.toMatch(/studio|s3cret|release/);
  });

  it.each([
    ["by its source type", () => "/srv/elsewhere/figma-tools"],
    ["by the place of its copy", () => join(codexHome, ".tmp", "marketplaces", "figma-tools")],
  ])("knows a source from git %s, and offers to fetch it again", async (by, path) => {
    await config(by === "by its source type" ? table("figma-tools", "git", "https://example.test/x.git") : table("figma-tools", "local", path()));

    const source = await onlySource(cli(broken(line("figma-tools", path(), GONE))));

    expect(source).toMatchObject({ name: "figma-tools", kind: "git", cause: "folder", folder: "~/.codex/.tmp/marketplaces/figma-tools", actions: ["upgrade", "remove"] });
  });

  it("does not offer to fetch a git source again for a text that it does not know", async () => {
    await config(table("figma-tools", "git", "https://example.test/x.git"));

    const source = await onlySource(cli(broken(line("figma-tools", "/srv/x", "something new"))));

    expect(source).toMatchObject({ kind: "git", cause: "unknown", actions: ["remove"] });
  });

  it("offers only to register the team source again, never to remove it", async () => {
    await config(table(TEAM, "local", join(home, "team")), installed(`one@${TEAM}`));

    const source = await onlySource(cli(broken(line(TEAM, join(home, "team"), GONE))));

    expect(source).toEqual({ name: TEAM, kind: "team", cause: "folder", place: "~/team", actions: ["register"] });
  });

  it("names the marketplace file of the home folder by its path, with no action", async () => {
    await config(table("good", "local", "/srv/good"));
    const path = join(home, MANIFEST);

    const source = await onlySource(cli(broken(line(path, path, invalid(path, "EOF while parsing a value at line 2 column 0")))));

    expect(source).toEqual({ name: "~/.agents/plugins/marketplace.json", kind: "home", cause: "invalid_json", place: "~/.agents/plugins/marketplace.json", actions: [] });
  });

  it.each([
    ["has no table in config.toml", "other-name"],
    ["has a name that starts like an option", "-x"],
    ["has a path separator", "a/b"],
    ["has a shell character", "a;b"],
    ["starts with a dot", ".x"],
    ["has a space", "a b"],
    ["has a letter outside ASCII", "nguồn"],
  ])("offers no action for a name that %s", async (_, name) => {
    await config(...["-x", "a/b", "a;b", ".x", "a b", "nguồn"].map((key) => table(`"${key}"`, "local", "/srv/x")));

    const source = await onlySource(cli(broken(line(name, "/srv/x", GONE))));

    expect(source).toMatchObject({ name, actions: [] });
  });

  it("also names a source whose plugin list fails while the marketplace list works", async () => {
    await config(table("studio-tools", "local", join(home, "studio-tools")), table("odd", "local", join(home, "odd")));
    const own = broken(line("studio-tools", join(home, "studio-tools"), GONE));

    const reported = await problems(cli(["good", "studio-tools", "odd"], { "studio-tools": own, odd: "not json" }));

    expect(reported?.sources.map(({ name, cause, actions }) => ({ name, cause, actions }))).toEqual([
      { name: "studio-tools", cause: "folder", actions: ["remove"] },
      { name: "odd", cause: "unknown", actions: ["remove"] },
    ]);
    expect(reported?.unavailable).toBeUndefined();
  });

  it("reports nothing when every source is listed", async () => {
    expect(await problems(cli(["good"]))).toBeUndefined();
  });

  it("says that no source can be listed when each one is broken, and still names each", async () => {
    await config(table("a", "local", "/srv/a"), table("b", "local", "/srv/b"));

    const reported = await problems(cli(broken(line("a", "/srv/a", GONE), line("b", "/srv/b", GONE))));

    expect(reported?.sources.map((source) => source.name)).toEqual(["a", "b"]);
    expect(reported?.unavailable).toEqual({ reason: "sources" });
  });
});

describe("a source that fails only in plugin list", () => {
  const homeFile = () => join(home, MANIFEST);
  /** The files say other things than the list: a kind, an address and installed plugins that an answer would show if they were read. */
  async function otherFiles(name: string) {
    await config(table(name, "git", "https://s3cret-value.test/x.git"), installed(`s3cret-plugin@${name}`));
    await mkdir(join(home, ".agents", "plugins"), { recursive: true });
    await writeFile(homeFile(), JSON.stringify({ name }));
    reads.length = 0;
  }

  it.each([
    ["local", () => listedLocal("studio-tools"), "~/studio-tools", ["remove"]],
    ["git", () => listedGit("studio-tools"), "~/.codex/.tmp/marketplaces/studio-tools", ["upgrade", "remove"]],
  ] as const)("shows the file that the failure names, and takes the rest from the list, for a %s source", async (kind, entry, folder, actions) => {
    await otherFiles("studio-tools");
    const file = join(entry().root, MANIFEST);
    const own = broken(line("studio-tools", file, invalid(file, "EOF while parsing a value at line 1 column 15")));

    const reported = await problems(cli([entry(), "good"], { "studio-tools": own }));

    expect(reported?.sources).toEqual([{ name: "studio-tools", kind, cause: "invalid_json", place: `${folder}/.agents/plugins/marketplace.json`, folder, actions }]);
    expect(sourceFileReads()).toEqual([]);
  });

  it.each([
    ["local", () => listedLocal("studio-tools"), "~/studio-tools"],
    ["git", () => listedGit("studio-tools"), "~/.codex/.tmp/marketplaces/studio-tools"],
  ] as const)("shows the listed root when the failure names no file, for a %s source", async (kind, entry, root) => {
    await otherFiles("studio-tools");

    const reported = await problems(cli([entry(), "good"], { "studio-tools": new Error("codex failed") }));

    expect(reported?.sources).toEqual([{ name: "studio-tools", kind, cause: "unknown", place: root, folder: root, actions: ["remove"] }]);
    expect(sourceFileReads()).toEqual([]);
  });

  it("is named with an unknown reason and no repair when the list does not say what it is", async () => {
    await otherFiles("studio-tools");
    const bare = { name: "studio-tools", root: join(home, "studio-tools") };

    const reported = await problems(cli([bare, "good"], { "studio-tools": broken(line("studio-tools", bare.root, GONE)) }));

    expect(reported?.sources).toEqual([{ name: "studio-tools", kind: "local", cause: "unknown", place: "~/studio-tools", actions: [] }]);
    expect(sourceFileReads()).toEqual([]);
  });

  it.each([
    ["by the file in its line", () => broken(line(homeFile(), homeFile(), invalid(homeFile(), "EOF while parsing a value at line 2 column 0"))), "invalid_json"],
    ["without a line for it", () => new Error("codex failed"), "unknown"],
  ] as const)("is the marketplace file of the home folder when its root is the home folder, %s", async (_, failed, cause) => {
    await otherFiles("MH");

    const reported = await problems(cli([{ name: "MH", root: home }, "good"], { MH: failed() }));

    expect(reported?.sources).toEqual([{ name: "~/.agents/plugins/marketplace.json", kind: "home", cause, place: "~/.agents/plugins/marketplace.json", actions: [] }]);
    expect(sourceFileReads()).toEqual([]);
  });

  it("is the team source by its name", async () => {
    await otherFiles(TEAM);

    const reported = await problems(cli([listedLocal(TEAM), "good"], { [TEAM]: "not json" }));

    expect(reported?.sources).toEqual([{ name: TEAM, kind: "team", cause: "unknown", place: `~/${TEAM}`, actions: ["register"] }]);
    expect(sourceFileReads()).toEqual([]);
  });
});

describe("a repair while the marketplace list works", () => {
  /** `plugin list` of `name` fails while `broken.now`; a command in `fails` is refused. */
  async function world(name: string, fails: string[] = [], broken = { now: true }) {
    await config(table("s3cret", "local", "/srv/s3cret"));
    let registered = true;
    const calls: string[] = [];
    const runCodex = async ({ argv }: { argv: string[] }) => {
      const [, command, sub] = argv;
      if (command === "marketplace" && sub === "list") return JSON.stringify({ marketplaces: registered ? [listedLocal(name)] : [] });
      if (command === "list") {
        if (broken.now) throw new Error("codex failed");
        return JSON.stringify({ installed: [] });
      }
      calls.push(argv.join(" "));
      if (fails.includes(sub!)) throw new Error("codex failed");
      registered = sub === "add";
      return "{}";
    };
    reads.length = 0;
    const managed = createManagedHome({ store: createStore(join(tmp, "store")), paths: resolvePaths({ SHELL: "/bin/zsh" }, home), env: {}, runCodex });
    return { managed, calls };
  }

  it("removes a source that the list shows as configured, and reads no file", async () => {
    const { managed, calls } = await world("odd");

    expect(await managed.repairCodexSource("remove", "odd")).toEqual({ ok: true });
    expect(calls).toEqual(["plugin marketplace remove --json odd"]);
    expect(sourceFileReads()).toEqual([]);
  });

  it.each([["remove"], ["register"]] as const)("does not %s a source whose plugin list works again when the button is pressed", async (action) => {
    // The list of the form showed it as broken; the answer at the time of the action counts.
    const broken = { now: true };
    const name = action === "register" ? TEAM : "odd";
    const { managed, calls } = await world(name, [], broken);
    broken.now = false;

    expect(await managed.repairCodexSource(action, name)).toEqual({ ok: false, code: "refused" });
    expect(calls).toEqual([]);
  });

  it.each([
    ["nothing fails", [], { ok: true }],
    ["the removal fails", ["remove"], { ok: false, code: "failed" }],
    ["only the add fails", ["add"], { ok: false, code: "unregistered" }],
  ] as const)("registers the team source again and reads no file when %s", async (_, fails, result) => {
    const { managed } = await world(TEAM, [...fails]);

    expect(await managed.repairCodexSource("register", TEAM)).toEqual(result);
    expect(sourceFileReads()).toEqual([]);
  });
});

describe("a Codex that cannot list any source", () => {
  const settings = (file: string) =>
    failure(`Error: failed to load bootstrap configuration\n\nCaused by:\n    0: ${file}:14:8: string values must be quoted, expected literal string\n    1: TOML parse error at line 14, column 8\n          |\n       14 | oops = s3cret-value\n`);

  it("names the settings file and the line that Codex gives", async () => {
    expect(await problems(cli(settings(join(codexHome, "config.toml"))))).toEqual({ sources: [], unavailable: { reason: "settings", place: "~/.codex/config.toml", line: 14 } });
  });

  it("names the settings file of CODEX_HOME when Codex gives no place", async () => {
    const run = cli(failure("Error: failed to load bootstrap configuration\n\nCaused by:\n    unknown variant `bogus`\n"));

    expect(await problems(run)).toEqual({ sources: [], unavailable: { reason: "settings", place: "~/.codex/config.toml" } });
  });

  it("takes no other text of Codex for the place of the settings file", async () => {
    const run = cli(failure("Error: failed to load bootstrap configuration\n\nCaused by:\n    0: token s3cret-value:1:2: bad\n"));

    expect(await problems(run)).toEqual({ sources: [], unavailable: { reason: "settings", place: "~/.codex/config.toml" } });
  });

  it.each([
    ["fails without a message", cli(new Error("codex failed"))],
    ["fails with another message", cli(failure("Error: s3cret-value\n"))],
    ["answers something that is not a list", async () => "s3cret-value"],
  ])("says that the command does not run when it %s", async (_, run) => {
    expect(await problems(run)).toEqual({ sources: [], unavailable: { reason: "command" } });
  });

  it("answers in the form of the wire, without any line of stderr", async () => {
    await config(table("a", "local", join(home, "a")), table("good", "local", "/srv/good"));
    const reported = await problems(cli(broken(line("a", join(home, "a"), "boom s3cret-value"))));
    const answer = { plugins: [], emptyTools: [], codexSources: reported!.sources };

    expect(() => DetectedPlugins.parse(answer)).not.toThrow();
    expect(JSON.stringify(answer)).not.toMatch(/s3cret|boom|failed to load/);
    expect(JSON.stringify(answer)).not.toContain(home);
  });
});

describe("a preview or a publish that asks one source again", () => {
  it("fails when that source is broken and no other can be listed", async () => {
    await config(table("dead", "local", "/srv/dead"));
    const run = cli(broken(line("dead", "/srv/dead", GONE)), { dead: broken(line("dead", "/srv/dead", GONE)) });

    await expect(detectCodexPlugins(run, home, "dead", codexHome)).rejects.toThrow("codex failed");
  });

  it("takes no folder of the source when config.toml does not give it", async () => {
    await config('[marketplaces.good]\nsource_type = "local"\nsource = ["/srv/good"]\n');
    const answer = JSON.stringify({ installed: [{ ...rowOf("good"), source: { source: "local", path: home } }] });
    const run = cli(broken(line("dead", "/srv/dead", GONE)), { good: answer });

    const found = await detectCodexPlugins(run, home, "good", codexHome);

    expect(found.map(({ name, dir, blocked }) => ({ name, dir, reason: blocked?.reason }))).toEqual([{ name: "from-good", dir: undefined, reason: "outside_marketplace" }]);
  });
});

describe("repairing a broken Codex source", () => {
  const root = () => join(home, ".agent-memory", "marketplaces", "codex");

  /**
   * A Codex that keeps its registrations in config.toml. The sources in `down` make `marketplace list` fail, and a
   * command in `fails` is refused with that stderr.
   */
  async function world(sources: Record<string, string>, down: string[], fails: Partial<Record<"remove" | "upgrade" | "add", string>> = {}) {
    const write = () => config(...Object.entries(sources).map(([name, type]) => table(name, type, type === "git" ? "https://example.test/x.git" : join(home, name))));
    await write();
    const calls: string[] = [];
    const runCodex = async ({ argv }: { argv: string[] }) => {
      const [, command, sub] = argv;
      if (command === "marketplace" && sub === "list") {
        const lines = down.filter((name) => name in sources).map((name) => line(name, join(home, name), GONE));
        if (lines.length) throw broken(...lines);
        return JSON.stringify({ marketplaces: Object.keys(sources).map((name) => ({ name, root: join(home, name) })) });
      }
      if (command === "list") return JSON.stringify({ installed: [] });
      calls.push(argv.join(" "));
      const stderr = fails[sub as "remove" | "upgrade" | "add"];
      if (stderr !== undefined) throw failure(stderr);
      if (sub === "remove") delete sources[argv[4]!];
      if (sub === "add") sources[TEAM] = "local";
      if (sub === "upgrade") down.splice(down.indexOf(argv[4]!), 1);
      await write();
      return "{}";
    };
    const managed = createManagedHome({ store: createStore(join(tmp, "store")), paths: resolvePaths({ SHELL: "/bin/zsh" }, home), env: {}, runCodex });
    return { managed, calls, sources };
  }

  it("removes a broken source that config.toml names", async () => {
    const { managed, calls } = await world({ dead: "local", good: "local" }, ["dead"]);

    expect(await managed.repairCodexSource("remove", "dead")).toEqual({ ok: true });
    expect(calls).toEqual(["plugin marketplace remove --json dead"]);
  });

  it("fetches a broken git source again", async () => {
    const { managed, calls } = await world({ tools: "git" }, ["tools"]);

    expect(await managed.repairCodexSource("upgrade", "tools")).toEqual({ ok: true });
    expect(calls).toEqual(["plugin marketplace upgrade --json tools"]);
  });

  it("registers the team source again with its two commands", async () => {
    const { managed, calls } = await world({ [TEAM]: "local", good: "local" }, [TEAM]);

    expect(await managed.repairCodexSource("register", TEAM)).toEqual({ ok: true });
    expect(calls).toEqual([`plugin marketplace remove --json ${TEAM}`, `plugin marketplace add --json ${root()}`]);
  });

  it.each([
    ["remove", "good", "a source that is not broken"],
    ["remove", "nobody", "a name that config.toml does not hold"],
    ["remove", TEAM, "the team source"],
    ["remove", "a/b", "a name with a path separator"],
    ["remove", "a;b", "a name with a shell character"],
    ["upgrade", "dead", "a source that is not from git"],
    ["register", "dead", "a source that is not the team source"],
  ] as const)("refuses to %s %s: %s", async (action, name, _why) => {
    const { managed, calls } = await world({ dead: "local", good: "local", [TEAM]: "local" }, ["dead", TEAM]);

    expect(await managed.repairCodexSource(action, name)).toEqual({ ok: false, code: "refused" });
    expect(calls).toEqual([]);
  });

  it("refuses to register a team source that is registered and works", async () => {
    const { managed, calls } = await world({ [TEAM]: "local", dead: "local" }, ["dead"]);

    expect(await managed.repairCodexSource("register", TEAM)).toEqual({ ok: false, code: "refused" });
    expect(calls).toEqual([]);
  });

  it("says that a removal failed", async () => {
    const { managed } = await world({ dead: "local" }, ["dead"], { remove: "Error: s3cret-value\n" });

    expect(await managed.repairCodexSource("remove", "dead")).toEqual({ ok: false, code: "failed" });
    expect(vi.mocked(console.error).mock.calls.join("\n")).not.toMatch(/dead|s3cret/);
  });

  it.each([
    ["unreachable", "Failed to upgrade marketplace `tools`: git ls-remote marketplace source failed with status exit status: 128: fatal: unable to access 'https://example.test/x.git/': Failed to connect to example.test port 443 after 0 ms: Couldn't connect to server\n"],
    ["unreachable", "fatal: unable to access 'https://example.test/x.git/': Could not resolve host: example.test\n"],
    ["failed", "Failed to upgrade marketplace `tools`: failed to validate upgraded marketplace root: invalid marketplace file\n"],
  ])("says that a reload is %s", async (code, stderr) => {
    const { managed } = await world({ tools: "git" }, ["tools"], { upgrade: stderr });

    expect(await managed.repairCodexSource("upgrade", "tools")).toEqual({ ok: false, code });
  });

  it("says that the team source is still registered when its removal fails", async () => {
    const { managed, calls } = await world({ [TEAM]: "local" }, [TEAM], { remove: "Error: no\n" });

    expect(await managed.repairCodexSource("register", TEAM)).toEqual({ ok: false, code: "failed" });
    expect(calls).toEqual([`plugin marketplace remove --json ${TEAM}`]);
  });

  it("says that the team source is gone when only the add fails, and then runs only the add", async () => {
    const fails: Partial<Record<"add", string>> = { add: "Error: no\n" };
    const { managed, calls } = await world({ [TEAM]: "local" }, [TEAM], fails);

    expect(await managed.repairCodexSource("register", TEAM)).toEqual({ ok: false, code: "unregistered" });
    delete fails.add;
    calls.length = 0;

    expect(await managed.repairCodexSource("register", TEAM)).toEqual({ ok: true });
    expect(calls).toEqual([`plugin marketplace add --json ${root()}`]);
  });

  it.skipIf(process.platform === "win32")("runs no command when the folder that Codex writes its plugins in is a link", async () => {
    const { managed, calls } = await world({ dead: "local" }, ["dead"]);
    await mkdir(join(tmp, "elsewhere"));
    await symlink(join(tmp, "elsewhere"), join(codexHome, "plugins"));

    expect(await managed.repairCodexSource("remove", "dead")).toEqual({ ok: false, code: "failed" });
    expect(calls).toEqual([]);
  });

  it("does not change config.toml when it refuses", async () => {
    const { managed } = await world({ good: "local" }, []);
    const before = await readFile(join(codexHome, "config.toml"), "utf8");

    await managed.repairCodexSource("remove", "good");

    expect(await readFile(join(codexHome, "config.toml"), "utf8")).toBe(before);
  });
});
