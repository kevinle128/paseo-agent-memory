import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SetupFailure,
  agyProfileDropRoute,
  claudeDropRoute,
  codexDropRoute,
  dropAgyProfileRoute,
  dropAgyUrlFile,
  dropClaudeRoute,
  dropCodexRoute,
  dropOmpRoute,
  ompDropRoute,
  keyDigest,
} from "../server/harness-files";
import { createHarnessSetup } from "../server/harness-setup";
import type { Paths } from "../server/harness-paths";
import { createStore } from "../server/store";
import { applyClaude, applyCodex, applyOmp, claudeApply, codexApply, ompApply, type OmpProvider } from "./support/legacy-route";

const PROXY = "https://proxy.example.net:8097";
const CLAUDE_ROUTE = `${PROXY}/claude-code/default`;
const CODEX_ROUTE = `${PROXY}/codex/default`;
const OMP_ROUTE = `${PROXY}/omp/default`;
const AGY_ROUTE = `${PROXY}/antigravity/default`;
const KEY = "fake-device-key-0001";
const OLD_KEY = "fake-device-key-0000";
const NOW = Date.UTC(2026, 11, 10, 5, 0, 0);

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pam-drop-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const backups = async (name: string) => (await readdir(dir)).filter((entry) => entry.startsWith(`${name}.agent-memory-backup-`));

describe("claude settings", () => {
  const original = `${JSON.stringify({ model: "opus", env: { FOO: "1" }, permissions: { allow: ["Bash(ls)"] } }, null, 2)}\n`;

  it("removes the route of the current key, backs the file up, and keeps every other setting", async () => {
    const file = join(dir, "settings.json");
    await writeFile(file, original);
    await applyClaude(file, CLAUDE_ROUTE, KEY, NOW - 1000);
    const backupsBefore = (await backups("settings.json")).length;

    expect(await dropClaudeRoute(file, CLAUDE_ROUTE, NOW)).toBe("removed");

    expect(await readFile(file, "utf8")).toBe(original);
    const names = await backups("settings.json");
    expect(names.length).toBe(backupsBefore + 1);
    const withRoute = claudeApply(original, CLAUDE_ROUTE, KEY);
    const copies = await Promise.all(names.map((name) => readFile(join(dir, name), "utf8")));
    expect(copies).toContain(withRoute);
  });

  it("removes a route that holds an older key, and one on the plain-HTTP port of the same proxy", () => {
    const older = claudeApply(original, CLAUDE_ROUTE, OLD_KEY);
    expect(claudeDropRoute(older, CLAUDE_ROUTE)).toEqual({ text: original, result: "removed" });
    const plain = claudeApply(original, "http://proxy.example.net:8096/claude-code/default", OLD_KEY);
    expect(claudeDropRoute(plain, CLAUDE_ROUTE)).toEqual({ text: original, result: "removed" });
  });

  it("removes a route on a retired proxy host after the proxy moved to another host, but not one for another client", () => {
    const now = "https://am.vtczone.vn/claude-code/default";
    const retired = claudeApply(original, "https://vtc.taildae6a9.ts.net:8097/claude-code/default", OLD_KEY);
    expect(claudeDropRoute(retired, now)).toEqual({ text: original, result: "removed" });
    const otherClient = `${JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://vtc.taildae6a9.ts.net:3000/v1" } }, null, 2)}\n`;
    expect(claudeDropRoute(otherClient, now)).toEqual({ text: otherClient, result: "absent" });
  });

  it("drops the env object when nothing else is in it", () => {
    expect(claudeDropRoute(claudeApply("{}\n", CLAUDE_ROUTE, KEY), CLAUDE_ROUTE)).toEqual({ text: "{}\n", result: "removed" });
  });

  it("never touches a base URL of the user on another host, nor the token next to it", () => {
    const own = `${JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://llm.example.org/v1", ANTHROPIC_AUTH_TOKEN: KEY } }, null, 2)}\n`;
    expect(claudeDropRoute(own, CLAUDE_ROUTE)).toEqual({ text: own, result: "absent" });
  });

  it("does nothing, and makes no backup, when no route is there", async () => {
    const file = join(dir, "settings.json");
    await writeFile(file, original);
    expect(await dropClaudeRoute(file, CLAUDE_ROUTE, NOW)).toBe("absent");
    expect(await dropClaudeRoute(join(dir, "missing.json"), CLAUDE_ROUTE, NOW)).toBe("absent");
    expect(await readFile(file, "utf8")).toBe(original);
    expect(await backups("settings.json")).toHaveLength(0);
    await expect(stat(join(dir, "missing.json"))).rejects.toThrow();
  });

  it("leaves a file that is not valid JSON as it is and reports a code", async () => {
    const file = join(dir, "settings.json");
    await writeFile(file, "{broken");
    await expect(dropClaudeRoute(file, CLAUDE_ROUTE, NOW)).rejects.toBeInstanceOf(SetupFailure);
    expect(await readFile(file, "utf8")).toBe("{broken");
    expect(await backups("settings.json")).toHaveLength(0);
  });
});

describe("codex config", () => {
  const original = [
    'model = "gpt-5"',
    "",
    '[projects."/work"]',
    'trust_level = "trusted"',
    "",
    "[tui]",
    "notifications = true",
    "",
  ].join("\n");

  it("removes the selector and the provider table, backs the file up, and returns the original bytes", async () => {
    const file = join(dir, "config.toml");
    await writeFile(file, original);
    await applyCodex(file, CODEX_ROUTE, KEY, NOW - 1000);

    expect(await dropCodexRoute(file, CODEX_ROUTE, NOW)).toBe("removed");

    expect(await readFile(file, "utf8")).toBe(original);
    const copies = await Promise.all((await backups("config.toml")).map((name) => readFile(join(dir, name), "utf8")));
    expect(copies).toContain(codexApply(original, CODEX_ROUTE, KEY));
  });

  it("removes a table of an older key, with its sub-tables, and leaves the other tables whole", () => {
    const earlier = [
      'model_provider = "team-proxy"',
      'model = "gpt-5"',
      "",
      "[tui]",
      "notifications = true",
      "",
      "[model_providers.team-proxy]",
      'base_url = "http://proxy.example.net:8096/codex/old"',
      `experimental_bearer_token = "${OLD_KEY}"`,
      "",
      "[model_providers.team-proxy.http_headers]",
      'x-extra = "1"',
      "",
      "[model_providers.mine]",
      'base_url = "https://llm.example.org/v1"',
      "",
    ].join("\n");
    const out = codexDropRoute(earlier, CODEX_ROUTE);
    expect(out.result).toBe("removed");
    expect(out.text).toBe(
      ['model = "gpt-5"', "", "[tui]", "notifications = true", "", "[model_providers.mine]", 'base_url = "https://llm.example.org/v1"', ""].join("\n"),
    );
  });

  it("removes only the selector line from a profile, and keeps the lines of other tables", () => {
    const text = [
      'model = "gpt-5"',
      "",
      "[profiles.work]",
      'model_provider = "team-proxy"',
      'model = "gpt-5-mini"',
      "",
      "[profiles.home]",
      'model_provider = "openai"',
      "",
      "[model_providers.team-proxy]",
      `base_url = "${CODEX_ROUTE}"`,
      `experimental_bearer_token = "${KEY}"`,
      "",
    ].join("\n");
    const out = codexDropRoute(text, CODEX_ROUTE);
    expect(out.text).toBe(
      ['model = "gpt-5"', "", "[profiles.work]", 'model = "gpt-5-mini"', "", "[profiles.home]", 'model_provider = "openai"', ""].join("\n"),
    );
  });

  it("keeps the file valid TOML for a top-level profile key and CRLF line ends", () => {
    const crlf = ['profile = "work"', 'model = "gpt-5"', "", "[tui]", "notifications = true", ""].join("\r\n");
    const applied = codexApply(crlf, CODEX_ROUTE, KEY);
    const out = codexDropRoute(applied, CODEX_ROUTE);
    expect(out.text).toBe(crlf);
  });

  it("keeps a team-proxy provider of the user that points elsewhere, together with the line that selects it", () => {
    const own = ['model_provider = "team-proxy"', "", "[model_providers.team-proxy]", 'base_url = "https://llm.example.org/v1"', ""].join("\n");
    expect(codexDropRoute(own, CODEX_ROUTE)).toEqual({ text: own, result: "absent" });
    const otherService = '[model_providers.team-proxy]\nbase_url = "http://proxy.example.net:5678/webhook"\n';
    expect(codexDropRoute(otherService, CODEX_ROUTE)).toEqual({ text: otherService, result: "absent" });
  });

  it("keeps a model_provider that is not team-proxy, and a provider written in a form it cannot read", () => {
    for (const text of [
      'model_provider = "openai"\n',
      'model_provider = "team-proxy"\nmodel_providers = { team-proxy = { base_url = "https://llm.example.org" } }\n',
      '[model_providers]\nteam-proxy = { base_url = "https://llm.example.org" }\n',
    ]) {
      expect(codexDropRoute(text, CODEX_ROUTE), text).toEqual({ text, result: "absent" });
    }
  });

  it("does nothing, and makes no backup, when no route is there", async () => {
    const file = join(dir, "config.toml");
    await writeFile(file, original);
    expect(await dropCodexRoute(file, CODEX_ROUTE, NOW)).toBe("absent");
    expect(await dropCodexRoute(join(dir, "missing.toml"), CODEX_ROUTE, NOW)).toBe("absent");
    expect(await readFile(file, "utf8")).toBe(original);
    expect(await backups("config.toml")).toHaveLength(0);
  });
});

describe("omp models", () => {
  const providersFor = (origin: string): OmpProvider[] => [
    { name: "memory-anthropic", api: "anthropic-messages", baseUrl: `${origin}/omp/default`, models: ["claude-x"] },
    { name: "memory-responses", api: "openai-responses", baseUrl: `${origin}/omp/default/v1`, models: ["gpt-x"] },
    { name: "memory-chat", api: "openai-completions", baseUrl: `${origin}/omp/default/v1`, models: ["deepseek-y"] },
  ];
  const original = ["theme: dark", "providers:", "  mine:", '    baseUrl: "https://api.example.com/v1"', "    apiKey: MINE", "", "editor: vim", ""].join("\n");

  it("removes the region of the current key, backs the file up, and returns the original bytes", async () => {
    const file = join(dir, "models.yml");
    await writeFile(file, original);
    await applyOmp(file, providersFor(PROXY), KEY, NOW - 1000);
    const withRegion = await readFile(file, "utf8");
    const backupsBefore = (await backups("models.yml")).length;

    expect(await dropOmpRoute(file, OMP_ROUTE, NOW)).toBe("removed");

    expect(await readFile(file, "utf8")).toBe(original);
    const names = await backups("models.yml");
    expect(names.length).toBe(backupsBefore + 1);
    const copies = await Promise.all(names.map((name) => readFile(join(dir, name), "utf8")));
    expect(copies).toContain(withRegion);
  });

  it("removes a region that holds an older key, and one on the plain-HTTP port of the same proxy", () => {
    expect(ompDropRoute(ompApply(original, providersFor(PROXY), OLD_KEY), OMP_ROUTE)).toEqual({ text: original, result: "removed" });
    const plain = ompApply(original, providersFor("http://proxy.example.net:8096"), OLD_KEY);
    expect(ompDropRoute(plain, OMP_ROUTE)).toEqual({ text: original, result: "removed" });
  });

  it("never touches a region that points at another host, nor a user provider that has a plugin name", () => {
    const elsewhere = ompApply(original, providersFor("https://llm.example.org"), KEY);
    expect(ompDropRoute(elsewhere, OMP_ROUTE)).toEqual({ text: elsewhere, result: "absent" });
    const user = 'providers:\n  memory-chat:\n    baseUrl: "https://proxy.example.net:8097/omp/default/v1"\n    apiKey: MINE\n';
    expect(ompDropRoute(user, OMP_ROUTE)).toEqual({ text: user, result: "absent" });
  });

  it("keeps a user provider that sits next to the region, byte for byte", () => {
    const text = ompApply(original, providersFor(PROXY), KEY);
    const out = ompDropRoute(text, OMP_ROUTE);
    expect(out.result).toBe("removed");
    expect(out.text).toContain('  mine:\n    baseUrl: "https://api.example.com/v1"\n    apiKey: MINE\n');
    expect(out.text).not.toContain("memory-");
  });

  it("asks the caller to delete a file that held only the region, and the file goes", async () => {
    expect(ompDropRoute(ompApply(null, providersFor(PROXY), KEY), OMP_ROUTE)).toEqual({ text: null, result: "removed" });
    const file = join(dir, "models.yml");
    await applyOmp(file, providersFor(PROXY), KEY, NOW);
    expect(await dropOmpRoute(file, OMP_ROUTE, NOW)).toBe("removed");
    await expect(stat(file)).rejects.toThrow();
  });

  it("drops a providers key that only held the region, and keeps the other keys valid", () => {
    const only = "theme: dark\n";
    expect(ompDropRoute(ompApply(only, providersFor(PROXY), KEY), OMP_ROUTE)).toEqual({ text: only, result: "removed" });
  });

  it("does nothing, and makes no backup, when no region is there", async () => {
    const file = join(dir, "models.yml");
    await writeFile(file, original);
    expect(await dropOmpRoute(file, OMP_ROUTE, NOW)).toBe("absent");
    expect(await dropOmpRoute(join(dir, "missing.yml"), OMP_ROUTE, NOW)).toBe("absent");
    expect(await readFile(file, "utf8")).toBe(original);
    expect(await backups("models.yml")).toHaveLength(0);
  });

  it("leaves a file with a damaged region as it is and reports a code", async () => {
    const file = join(dir, "models.yml");
    const damaged = "providers:\n  # >>> paseo-agent-memory providers (managed)\n";
    await writeFile(file, damaged);
    await expect(dropOmpRoute(file, OMP_ROUTE, NOW)).rejects.toBeInstanceOf(SetupFailure);
    expect(await readFile(file, "utf8")).toBe(damaged);
    expect(await backups("models.yml")).toHaveLength(0);
  });
});

describe("antigravity gateway", () => {
  it("deletes a URL file on a retired proxy host after the proxy moved to another host", async () => {
    const file = join(dir, "antigravity.url");
    await writeFile(file, `https://vtc.taildae6a9.ts.net:8097/antigravity/default/${OLD_KEY}\n`);
    expect(await dropAgyUrlFile(file, "https://am.vtczone.vn/antigravity/default", NOW)).toBe("removed");
    await expect(stat(file)).rejects.toThrow();
  });

  it("deletes the URL file for the proxy, whatever key it holds, with a backup", async () => {
    const file = join(dir, "antigravity.url");
    await writeFile(file, `${AGY_ROUTE}/${OLD_KEY}\n`);
    expect(await dropAgyUrlFile(file, AGY_ROUTE, NOW)).toBe("removed");
    await expect(stat(file)).rejects.toThrow();
    expect(await backups("antigravity.url")).toHaveLength(1);
  });

  it("keeps a URL file that points elsewhere", async () => {
    const file = join(dir, "antigravity.url");
    await writeFile(file, "https://elsewhere.example.net/gw\n");
    expect(await dropAgyUrlFile(file, AGY_ROUTE, NOW)).toBe("absent");
    expect(await readFile(file, "utf8")).toBe("https://elsewhere.example.net/gw\n");
    expect(await dropAgyUrlFile(join(dir, "missing.url"), AGY_ROUTE, NOW)).toBe("absent");
  });

  const block = (url: string) =>
    ["# >>> agent-memory: antigravity gateway >>>", `export AGY_LLM_GATEWAY_URL='${url}'`, "# <<< agent-memory: antigravity gateway <<<"].join("\n");

  it("removes the export block of the installer from a shell profile and keeps the rest", async () => {
    const file = join(dir, ".zshrc");
    const user = 'export PATH="$HOME/bin:$PATH"\nalias ll="ls -l"\n';
    await writeFile(file, `${user}${block(`${AGY_ROUTE}/${KEY}`)}\n`);
    expect(await dropAgyProfileRoute(file, AGY_ROUTE, NOW)).toBe("removed");
    expect(await readFile(file, "utf8")).toBe(user);
    expect(await backups(".zshrc")).toHaveLength(1);
  });

  it("keeps a block that exports another address, and a block with a damaged marker", () => {
    const other = `${block("https://elsewhere.example.net/gw")}\n`;
    expect(agyProfileDropRoute(other, AGY_ROUTE)).toEqual({ text: other, result: "absent" });
    const damaged = `# >>> agent-memory: antigravity gateway >>>\nexport AGY_LLM_GATEWAY_URL='${AGY_ROUTE}/${KEY}'\n`;
    expect(agyProfileDropRoute(damaged, AGY_ROUTE)).toEqual({ text: damaged, result: "absent" });
  });
});

describe("check for the old route in the plugin", () => {
  const PANEL = "https://panel.example.net";
  let home: string;
  let dataDir: string;
  let paths: Paths;
  let logs: string[];
  let errors: string[];

  const record = (extra: Record<string, unknown> = {}) => ({
    version: 1 as const,
    keyId: "keyid-0001",
    keyDigest: keyDigest(KEY),
    proxyOrigin: PROXY,
    instanceId: "default",
    configuredAt: new Date(NOW).toISOString(),
    paths: { home, shell: "/bin/zsh" },
    harnesses: [{ id: "claude" as const, state: "configured" as const, route: CLAUDE_ROUTE }],
    ...extra,
  });

  const build = () => {
    const store = createStore(dataDir);
    const setup = createHarnessSetup({
      store,
      paths,
      detect: async () => [],
      runInstaller: async () => ({ ok: true }),
      now: () => NOW,
      signal: new AbortController().signal,
      fetch: (async () => new Response("{}", { status: 404 })) as unknown as typeof fetch,
    });
    return { store, setup };
  };

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "pam-drop-home-"));
    dataDir = await mkdtemp(join(tmpdir(), "pam-drop-data-"));
    paths = { home, shell: "/bin/zsh" };
    logs = [];
    errors = [];
    vi.spyOn(console, "log").mockImplementation((message: string) => void logs.push(String(message)));
    vi.spyOn(console, "error").mockImplementation((message: string) => void errors.push(String(message)));
    await mkdir(join(home, ".claude"), { recursive: true });
    await mkdir(join(home, ".codex"), { recursive: true });
    await mkdir(join(home, ".agent-memory"), { recursive: true });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  it("removes the old route of every tool at start from the stored record, with no login, and keeps the proxy address", async () => {
    const claudeFile = join(home, ".claude", "settings.json");
    const codexFile = join(home, ".codex", "config.toml");
    const urlFile = join(home, ".agent-memory", "antigravity.url");
    const userClaude = `${JSON.stringify({ model: "opus" }, null, 2)}\n`;
    const userCodex = 'model = "gpt-5"\n\n[tui]\nnotifications = true\n';
    await writeFile(claudeFile, claudeApply(userClaude, CLAUDE_ROUTE, OLD_KEY));
    await writeFile(codexFile, codexApply(userCodex, CODEX_ROUTE, OLD_KEY));
    await writeFile(urlFile, `${AGY_ROUTE}/${OLD_KEY}\n`);
    const ompFile = join(home, ".omp", "agent", "models.yml");
    const userOmp = 'providers:\n  mine:\n    apiKey: MINE\n';
    await mkdir(join(home, ".omp", "agent"), { recursive: true });
    await writeFile(ompFile, ompApply(userOmp, [{ name: "memory-chat", api: "openai-completions", baseUrl: `${OMP_ROUTE}/v1`, models: ["m"] }], OLD_KEY));
    await writeFile(join(home, ".zshrc"), "export A=1\n# >>> agent-memory: antigravity gateway >>>\n" + `export AGY_LLM_GATEWAY_URL='${AGY_ROUTE}/${OLD_KEY}'\n` + "# <<< agent-memory: antigravity gateway <<<\n");
    const { store, setup } = build();
    await store.writeHarness(record());

    await setup.removeOldRoutes();

    expect(await readFile(claudeFile, "utf8")).toBe(userClaude);
    expect(await readFile(codexFile, "utf8")).toBe(userCodex);
    expect(await readFile(ompFile, "utf8")).toBe(userOmp);
    await expect(stat(urlFile)).rejects.toThrow();
    expect(await readFile(join(home, ".zshrc"), "utf8")).toBe("export A=1\n");
    // One line per tool, without a key or a URL.
    expect(logs.filter((line) => line.startsWith("proxy route removed"))).toEqual([
      "proxy route removed (claude)",
      "proxy route removed (codex)",
      "proxy route removed (omp)",
      "proxy route removed (agy)",
    ]);
    expect(logs.join("\n")).not.toContain(OLD_KEY);
    // Memory recall reads the proxy address from the record, so the removal must leave it.
    expect(await store.readHarness()).toMatchObject({ proxyOrigin: PROXY, instanceId: "default" });
  });

  it("writes nothing the second time it runs", async () => {
    const claudeFile = join(home, ".claude", "settings.json");
    await applyClaude(claudeFile, CLAUDE_ROUTE, KEY, NOW - 5000);
    const { store, setup } = build();
    await store.writeHarness(record());
    await setup.removeOldRoutes();
    const afterFirst = await readdir(join(home, ".claude"));
    logs.length = 0;
    await setup.removeOldRoutes();
    expect(await readdir(join(home, ".claude"))).toEqual(afterFirst);
    expect(logs.filter((line) => line.startsWith("proxy route removed"))).toEqual([]);
  });

  it("does nothing without a stored proxy address, and never throws on a file it cannot read", async () => {
    const claudeFile = join(home, ".claude", "settings.json");
    await writeFile(claudeFile, claudeApply("{}\n", CLAUDE_ROUTE, KEY));
    const { store, setup } = build();
    await setup.removeOldRoutes();
    expect(await readFile(claudeFile, "utf8")).toContain(KEY);
    expect(logs).toContain("proxy route check skipped (no proxy address)");

    await store.writeHarness(record());
    await writeFile(claudeFile, "{broken");
    await setup.removeOldRoutes();
    expect(await readFile(claudeFile, "utf8")).toBe("{broken");
    expect(errors).toContain("proxy route not removed (claude: settings_invalid)");
  });

  it("removes the omp region when a login sets omp up again, and writes no region", async () => {
    const ompFile = join(home, ".omp", "agent", "models.yml");
    await mkdir(join(home, ".omp", "agent"), { recursive: true });
    await writeFile(ompFile, ompApply(null, [{ name: "memory-chat", api: "openai-completions", baseUrl: `${OMP_ROUTE}/v1`, models: ["m"] }], OLD_KEY));
    const store = createStore(dataDir);
    const setup = createHarnessSetup({
      store,
      paths,
      detect: async () => ["omp"],
      runInstaller: async () => ({ ok: true }),
      now: () => NOW,
      signal: new AbortController().signal,
      fetch: (async () =>
        new Response(JSON.stringify({ instances: [{ instance_id: "default", proxy_endpoint: PROXY }] }), { status: 200 })) as unknown as typeof fetch,
    });
    setup.configure({
      version: 1,
      origin: PANEL,
      instanceId: "default",
      installId: "install-0001",
      keyId: "keyid-0001",
      key: KEY,
      expiresAt: new Date(NOW + 86_400_000).toISOString(),
      account: { userId: "u1", username: "an" },
      teams: [],
      deviceName: "d",
      savedAt: new Date(NOW).toISOString(),
    });
    await vi.waitFor(async () => expect((await store.readHarness())?.harnesses[0]?.state).toBe("configured"), { timeout: 5000 });

    await expect(stat(ompFile)).rejects.toThrow();
    expect(logs).toContain("proxy route removed (omp)");
    expect(logs.join("\n")).not.toContain(KEY);
  });

  it("removes the old route when a login sets the tools up again, and writes no route", async () => {
    const claudeFile = join(home, ".claude", "settings.json");
    await writeFile(claudeFile, claudeApply("{}\n", CLAUDE_ROUTE, OLD_KEY));
    const store = createStore(dataDir);
    const setup = createHarnessSetup({
      store,
      paths,
      detect: async () => ["claude"],
      runInstaller: async () => ({ ok: true }),
      now: () => NOW,
      signal: new AbortController().signal,
      fetch: (async () =>
        new Response(JSON.stringify({ instances: [{ instance_id: "default", proxy_endpoint: PROXY }] }), { status: 200 })) as unknown as typeof fetch,
    });
    setup.configure({
      version: 1,
      origin: PANEL,
      instanceId: "default",
      installId: "install-0001",
      keyId: "keyid-0001",
      key: KEY,
      expiresAt: new Date(NOW + 86_400_000).toISOString(),
      account: { userId: "u1", username: "an" },
      teams: [],
      deviceName: "d",
      savedAt: new Date(NOW).toISOString(),
    });
    await vi.waitFor(async () => expect((await store.readHarness())?.harnesses[0]?.state).toBe("configured"), { timeout: 5000 });

    expect(await readFile(claudeFile, "utf8")).toBe("{}\n");
    expect(await store.readHarness()).toMatchObject({ proxyOrigin: PROXY });
  });
});
