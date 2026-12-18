import { stat } from "node:fs/promises";
import { join } from "node:path";
import { mcpUrl } from "../shared/mcp-entry";
import {
  INSTALLER_CLIENT,
  type HarnessErrorCode,
  type HarnessFailure,
  type HarnessId,
  type HarnessState,
  type RemovalView,
  type SetupView,
} from "../shared/harness";
import {
  SetupFailure,
  applyAgyMcp,
  checkAgyUrl,
  dropAgyProfileRoute,
  dropAgyUrlFile,
  dropClaudeRoute,
  dropCodexRoute,
  dropOmpRoute,
  keyDigest,
  removeAgyMcp,
  removeClaude,
  removeCodex,
  removeOmp,
  type RouteDrop,
  type Removal,
} from "./harness-files";
import {
  agyMcpFile,
  agyUrlFile,
  claudeSettingsFile,
  codexConfigFile,
  ompAgentDir,
  type Paths,
} from "./harness-paths";
import type { CodexHooksState } from "./codex-hooks";
import type { RunInstaller } from "./hooks-installer";
import { fetchProxyOrigin } from "./proxy-endpoint";
import type { CredentialFile, HarnessFile, Store } from "./store";

// The key and the instance id enter URLs, JSON, TOML and YAML. Anything outside this set is refused.
const KEY_PATTERN = /^[A-Za-z0-9._-]{8,512}$/;
const INSTANCE_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

export const REMOVAL_DEADLINE_MS = 5 * 60_000;

export interface HarnessSetupDeps {
  store: Pick<Store, "readHarness" | "writeHarness" | "deleteHarness" | "readCredential">;
  paths: Paths;
  detect(paths: Paths): Promise<HarnessId[]>;
  runInstaller: RunInstaller;
  now(): number;
  /** One total time limit for a removal, all clients together. Defaults to REMOVAL_DEADLINE_MS. */
  removalDeadlineMs?: number;
  /** Ends in-flight requests and installer processes when the plugin stops. */
  signal: AbortSignal;
  fetch?: typeof fetch;
  /**
   * Runs after the Codex installer wrote its hooks into config.toml: they belong in hooks.json. It answers whether Codex
   * trusts both hooks at the end. Anything but `trusted` or `none` (or a throw) leaves the Codex entry `partial`.
   */
  afterCodexHooks?: () => Promise<CodexHooksState>;
  /** Takes the Agent-Memory hooks the move put into hooks.json, and their trust, out again. A failure fails the removal. */
  removeCodexHooks?: (paths: Paths) => Promise<unknown>;
}

export interface HarnessView {
  /** A removal is running in the background. */
  removing?: boolean;
  setup?: SetupView;
  removal?: RemovalView;
}

async function ompModelsFiles(paths: Paths): Promise<string[]> {
  const found: string[] = [];
  for (const name of ["models.yml", "models.yaml"]) {
    const file = join(ompAgentDir(paths), name);
    if (await stat(file).then((s) => s.isFile(), () => false)) found.push(file);
  }
  return found;
}

function combine(results: Removal[]): Removal {
  if (results.includes("changed")) return "changed";
  return results.includes("removed") ? "removed" : "absent";
}

export function createHarnessSetup(deps: HarnessSetupDeps) {
  let record: HarnessFile | null = null;
  let running = false;
  let removal: RemovalView | undefined;
  // The key a removal resumed at start belongs to. The login machine ends that key's log out if its credential is still stored.
  let resumedKeyId: string | undefined;
  // Removals that are queued or running. The record carries `removalPending` while this is above zero.
  let removals = 0;
  // One job at a time: the clients share ~/.agent-memory, and a log out must wait for a setup in progress.
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = chain.then(work, work);
    chain = next.catch(() => undefined);
    return next;
  };

  // Record writes run one after another and read `record` and `removals` when they run, so a setup commit
  // that was started before the marker can never write the record without it.
  let saves: Promise<unknown> = Promise.resolve();
  function save(): Promise<void> {
    const write = async () => {
      if (!record) return;
      const { removalPending: _previous, ...rest } = record;
      await deps.store.writeHarness(removals > 0 ? { ...rest, removalPending: true } : rest);
    };
    const next = saves.then(write, write);
    saves = next.catch(() => undefined);
    return next;
  }

  function drop(): Promise<void> {
    const erase = async () => {
      record = null;
      await deps.store.deleteHarness();
    };
    const next = saves.then(erase, erase);
    saves = next.catch(() => undefined);
    return next;
  }

  // Setups that are queued or running. A log out aborts all of them: each stops at its next step.
  const setups = new Set<AbortController>();
  // Redacted stderr for the account screen. Kept in memory only, never written to the record or the log.
  const outputs = new Map<HarnessId, string[]>();
  // Installs queued or running, in the order they were asked for. The first one is in progress.
  const pending: HarnessId[] = [];

  type SetupCtx = {
    proxyOrigin: string;
    panelOrigin: string;
    instanceId: string;
    key: string;
    agyMcpCreated: boolean;
  };

  /** The hooks are moved and checked with Codex; a move that throws is not proven, so it counts as untrusted. */
  async function codexHooksState(): Promise<CodexHooksState | undefined> {
    return deps.afterCodexHooks?.().catch((): CodexHooksState => {
      console.error("codex hooks move failed");
      return "untrusted";
    });
  }

  async function installHook(
    id: HarnessId,
    route: string,
    ctx: SetupCtx,
    signal: AbortSignal,
    mcp: { mcpWritten?: boolean; mcpCreated?: boolean } | undefined,
    failures: HarnessFailure[],
    stateOnHookFailure: HarnessState,
  ): Promise<HarnessFile["harnesses"][number]> {
    outputs.delete(id);
    const hook = await deps.runInstaller({
      proxyOrigin: ctx.proxyOrigin,
      args: ["--client", INSTALLER_CLIENT[id], "--base-url", route],
      paths: deps.paths,
      redact: [ctx.key],
      signal,
    });
    const base = { id, route, ...mcp };
    if (hook.ok) {
      if (id === "codex" && (await codexHooksState()) === "untrusted") failures.push({ step: "hook", error: "codex_hooks_untrusted" });
      return failures.length > 0
        ? { ...base, state: "partial", error: failures[0].error, failures }
        : { ...base, state: "configured" };
    }
    const reason = hook.reason ?? "exit";
    const exitCode = hook.exitCode ?? null;
    console.error(`harness ${id} hook not installed (${reason} ${exitCode ?? ""})`.trim());
    failures.push({ step: "hook", error: "installer_failed", reason, exitCode });
    // An empty list means the installer ran in this session and wrote nothing; no entry means the lines are lost.
    outputs.set(id, hook.output ?? []);
    return { ...base, state: stateOnHookFailure, error: failures[0].error, failures };
  }

  /** Writes the Antigravity MCP entry. It is recorded (`record`) before it is written. */
  async function writeAgyMcp(
    ctx: SetupCtx,
    record: (mcp: { mcpWritten: boolean; mcpCreated: boolean }) => Promise<void>,
  ): Promise<{ mcp: { mcpWritten: boolean; mcpCreated: boolean }; error?: HarnessErrorCode }> {
    const file = agyMcpFile(deps.paths);
    const existed = await stat(file).then(() => true, (error: NodeJS.ErrnoException) => error.code !== "ENOENT");
    // A setup for a new key finds the file an earlier setup created, which stays the plugin's to delete.
    const mcp = { mcpWritten: true, mcpCreated: !existed || ctx.agyMcpCreated };
    await record(mcp);
    try {
      await applyAgyMcp(file, mcpUrl(ctx.panelOrigin), ctx.instanceId, ctx.key, deps.now());
      return { mcp };
    } catch (error) {
      const mcpError: HarnessErrorCode = error instanceof SetupFailure ? error.code : "write_failed";
      // The write is atomic, so a failed step wrote nothing and the removal has nothing to look for.
      console.error(`harness agy mcp not configured (${mcpError})`);
      return { mcp: { mcpWritten: false, mcpCreated: false }, error: mcpError };
    }
  }

  /** Runs the Antigravity MCP step again for an entry whose installer already finished. */
  async function retryAgyMcp(
    prev: HarnessFile["harnesses"][number],
    ctx: SetupCtx,
    commit: (entry: HarnessFile["harnesses"][number]) => Promise<void>,
  ): Promise<HarnessFile["harnesses"][number]> {
    const { route } = prev;
    const step = await writeAgyMcp(ctx, (mcp) => commit({ id: "agy", state: "partial", error: prev.error, route, ...mcp }));
    if (!step.error) return { id: "agy", state: "configured", route, ...step.mcp };
    return { id: "agy", state: "partial", error: step.error, route, ...step.mcp, failures: [{ step: "mcp", error: step.error }] };
  }

  /**
   * Removes the route an earlier version wrote for one client, when it still points at the proxy. The clients
   * now call their providers directly; the proxy address stays in the record for memory recall and the hooks.
   * It never throws: a file that cannot be edited is logged by client and code, and the setup goes on.
   */
  async function dropRoute(id: HarnessId, route: string): Promise<void> {
    const { home } = deps.paths;
    const now = deps.now();
    try {
      let removed: boolean;
      if (id === "claude") removed = (await dropClaudeRoute(claudeSettingsFile(deps.paths), route, now)) === "removed";
      else if (id === "codex") removed = (await dropCodexRoute(codexConfigFile(deps.paths), route, now)) === "removed";
      else if (id === "agy") {
        const results = [await dropAgyUrlFile(agyUrlFile(deps.paths), route, now)];
        for (const name of [".zshrc", ".bashrc"]) results.push(await dropAgyProfileRoute(join(home, name), route, now));
        removed = results.includes("removed");
      } else if (id === "omp") {
        const results: RouteDrop[] = [];
        for (const file of await ompModelsFiles(deps.paths)) results.push(await dropOmpRoute(file, route, now));
        removed = results.includes("removed");
      } else return;
      if (removed) console.log(`proxy route removed (${id})`);
    } catch (error) {
      const code = error instanceof SetupFailure ? error.code : "write_failed";
      console.error(`proxy route not removed (${id}: ${code})`);
    }
  }

  async function configureOne(
    id: HarnessId,
    ctx: SetupCtx,
    signal: AbortSignal,
    commit: (entry: HarnessFile["harnesses"][number]) => Promise<void>,
  ): Promise<HarnessFile["harnesses"][number]> {
    outputs.delete(id);
    const route = `${ctx.proxyOrigin}/${INSTALLER_CLIENT[id]}/${ctx.instanceId}`;
    const failures: HarnessFailure[] = [];
    try {
      if (id === "claude" || id === "codex" || id === "agy" || id === "omp") await dropRoute(id, route);
    } catch (error) {
      const code: HarnessErrorCode = error instanceof SetupFailure ? error.code : "write_failed";
      console.error(`harness ${id} not configured (${code})`);
      failures.push({ step: "config", error: code });
      return { id, state: "failed", error: code, route, failures };
    }
    // Antigravity has no provider step and no installer run: the installer would write the gateway URL file and
    // a shell profile export, which are the proxy route. Its MCP entry is the whole setup. It is recorded before
    // it is written, so a crash or a log out never leaves it without a record.
    if (id === "agy") {
      const step = await writeAgyMcp(ctx, (pending) => commit({ id, state: "partial", route, ...pending }));
      if (!step.error) return { id, state: "configured", route, ...step.mcp };
      return { id, state: "failed", error: step.error, route, ...step.mcp, failures: [{ step: "mcp", error: step.error }] };
    }
    // The provider is on disk now, so it is recorded before the installer runs.
    await commit({ id, state: "partial", route });
    return installHook(id, route, ctx, signal, undefined, failures, "partial");
  }

  async function doConfigure(credential: CredentialFile, abort: AbortController): Promise<void> {
    // A log out that came while this setup was queued ends it before it writes anything.
    if (abort.signal.aborted) return;
    // The setup also stops when the plugin stops.
    const stopWithPlugin = () => abort.abort();
    if (deps.signal.aborted) stopWithPlugin();
    else deps.signal.addEventListener("abort", stopWithPlugin, { once: true });
    const signal = abort.signal;
    running = true;
    outputs.clear();
    removal = undefined;
    const previous = record ?? (await deps.store.readHarness().catch(() => null));
    const agyMcpCreated =
      previous?.harnesses.some((h) => h.id === "agy" && h.mcpWritten === true && h.mcpCreated === true) ?? false;
    const base: HarnessFile = {
      version: 1,
      keyId: credential.keyId,
      keyDigest: keyDigest(credential.key),
      proxyOrigin: "",
      instanceId: credential.instanceId,
      configuredAt: new Date(deps.now()).toISOString(),
      paths: deps.paths,
      harnesses: [],
    };
    record = base;
    try {
      const proxyOrigin = await fetchProxyOrigin({
        panelOrigin: credential.origin,
        instanceId: credential.instanceId,
        signal,
        fetch: deps.fetch,
      });
      if (!proxyOrigin) {
        record = { ...base, error: "no_proxy" };
        await save();
        return;
      }
      if (!KEY_PATTERN.test(credential.key) || !INSTANCE_PATTERN.test(credential.instanceId)) {
        record = { ...base, proxyOrigin, error: "bad_key" };
        await save();
        return;
      }
      const current: HarnessFile = { ...base, proxyOrigin };
      record = current;
      await save();
      const ctx = {
        proxyOrigin,
        panelOrigin: credential.origin,
        instanceId: credential.instanceId,
        key: credential.key,
        agyMcpCreated,
      };
      const commit = async (entry: HarnessFile["harnesses"][number]) => {
        current.harnesses = [...current.harnesses.filter((item) => item.id !== entry.id), entry];
        await save();
      };
      for (const id of await deps.detect(deps.paths)) {
        // A step that has started is finished and recorded, so the removal finds what it wrote.
        if (signal.aborted) break;
        await commit(await configureOne(id, ctx, signal, commit));
      }
      console.log(
        `harness setup done (${current.harnesses.map((h) => `${h.id}:${h.state}`).join(" ") || "none found"}) platform=${process.platform}`,
      );
    } finally {
      deps.signal.removeEventListener("abort", stopWithPlugin);
      running = false;
    }
  }

  async function removeOne(
    entry: HarnessFile["harnesses"][number],
    rec: HarnessFile,
    signal: AbortSignal,
  ): Promise<"removed" | "kept" | "failed"> {
    const { paths } = rec;
    const client = INSTALLER_CLIENT[entry.id];
    try {
      let outcome: Removal = "absent";
      let mcpFailed = false;
      if (entry.id === "claude") {
        outcome = await removeClaude(claudeSettingsFile(paths), entry.route, rec.keyDigest, deps.now());
      } else if (entry.id === "codex") {
        // The hooks the plugin moved into hooks.json go first: the installer's uninstall knows only config.toml.
        await deps.removeCodexHooks?.(paths);
        outcome = await removeCodex(codexConfigFile(paths), entry.route, rec.keyDigest, deps.now());
      } else if (entry.id === "omp") {
        const results: Removal[] = [];
        for (const file of await ompModelsFiles(paths)) results.push(await removeOmp(file, entry.route, rec.keyDigest, deps.now()));
        outcome = combine(results);
      } else {
        // The MCP removal stands alone: when it fails, the URL file and the hook are still removed.
        if (entry.mcpWritten) {
          try {
            outcome = await removeAgyMcp(agyMcpFile(paths), rec.keyDigest, entry.mcpCreated === true, deps.now());
          } catch {
            console.error("harness agy mcp entry not removed");
            mcpFailed = true;
          }
        }
        if ((await checkAgyUrl(agyUrlFile(paths), entry.route, rec.keyDigest)) === "changed") {
          // The installer's uninstall would delete a URL file the user edited, so it is not run.
          return mcpFailed ? "failed" : "kept";
        }
      }
      const hook = await deps.runInstaller({
        proxyOrigin: rec.proxyOrigin,
        args: ["--uninstall", "--client", client],
        paths,
        signal,
      });
      if (!hook.ok) {
        console.error(`harness ${entry.id} hook not removed (${hook.reason ?? "exit"} ${hook.exitCode ?? ""})`.trim());
        return "failed";
      }
      if (mcpFailed) return "failed";
      return outcome === "changed" ? "kept" : "removed";
    } catch {
      console.error(`harness ${entry.id} configuration not removed`);
      return "failed";
    }
  }

  async function doRemove(): Promise<void> {
    const rec = record ?? (await deps.store.readHarness());
    if (!rec) return;
    const report: RemovalView = [];
    // One deadline for the whole removal, so a stuck installer never keeps it running for long.
    const limit = new AbortController();
    const stop = () => limit.abort();
    const timer = setTimeout(stop, deps.removalDeadlineMs ?? REMOVAL_DEADLINE_MS);
    if (deps.signal.aborted) stop();
    else deps.signal.addEventListener("abort", stop, { once: true });
    try {
      await removeEntries(rec, limit.signal, report);
    } finally {
      clearTimeout(timer);
      deps.signal.removeEventListener("abort", stop);
      outputs.clear();
    }
    // The plugin is stopping: the record and its marker stay, so the next start resumes the removal.
    if (deps.signal.aborted) return;
    // Queued with the saves, so a marker write that is still in flight cannot bring the record back.
    await drop();
    removal = report.length > 0 ? report : undefined;
    console.log(`harness removal done (${rec.harnesses.length} configured, ${report.length} not fully removed)`);
  }

  /**
   * Queues one removal behind the jobs already queued and counts it out when it has ended. The count drops
   * only then. A removal that is not wanted (`skip`) ends at once.
   */
  function runRemoval(skip: () => Promise<boolean> = async () => false): Promise<void> {
    return serial(async () => {
      if (await skip()) return;
      await doRemove();
    })
      .catch(() => {
        console.error("harness removal failed");
      })
      .finally(() => {
        removals -= 1;
      });
  }

  function samePaths(saved: HarnessFile["paths"]): boolean {
    return (
      saved.home === deps.paths.home &&
      saved.shell === deps.paths.shell &&
      saved.codexHome === deps.paths.codexHome &&
      saved.ompDir === deps.paths.ompDir
    );
  }

  async function doInstall(credential: CredentialFile, id: HarnessId, abort: AbortController): Promise<void> {
    if (abort.signal.aborted) return;
    const stopWithPlugin = () => abort.abort();
    if (deps.signal.aborted) stopWithPlugin();
    else deps.signal.addEventListener("abort", stopWithPlugin, { once: true });
    let started = false;
    try {
      const rec = record ?? (await deps.store.readHarness().catch(() => null));
      const skip = (why: string) => {
        console.error(`harness ${id} install skipped (${why})`);
      };
      if (!rec) return skip("no record");
      if (rec.keyDigest !== keyDigest(credential.key)) return skip("key");
      if (rec.removalPending) return skip("removal");
      if (rec.error) return skip("error");
      if (!samePaths(rec.paths)) return skip("paths");
      if (!(await deps.detect(deps.paths)).includes(id)) return skip("not detected");
      if (abort.signal.aborted) return;

      started = true;
      running = true;
      outputs.delete(id);
      record = rec;
      const current = rec;
      const commit = async (entry: HarnessFile["harnesses"][number]) => {
        const index = current.harnesses.findIndex((item) => item.id === entry.id);
        current.harnesses =
          index >= 0
            ? current.harnesses.map((item, at) => (at === index ? entry : item))
            : [...current.harnesses, entry];
        record = current;
        await save();
      };
      const prev = current.harnesses.find((item) => item.id === id);
      const agy = current.harnesses.find((item) => item.id === "agy");
      const ctx: SetupCtx = {
        proxyOrigin: rec.proxyOrigin,
        panelOrigin: credential.origin,
        instanceId: rec.instanceId,
        key: credential.key,
        agyMcpCreated: agy?.mcpWritten === true && agy.mcpCreated === true,
      };
      // A client whose provider is already on disk only runs the hook, so a failed retry cannot turn a
      // removable entry into one that log out skips. A missing entry, or a failed write, runs the whole setup.
      const providerInPlace = !!prev && prev.id !== "agy" && prev.state !== "failed";
      // Antigravity `partial` with an error: the installer finished and only the MCP entry failed. Only the MCP
      // step runs again, so the URL file the gateway env relies on stays recorded as written.
      const agyHookInPlace =
        !!prev && prev.id === "agy" && prev.state === "partial" && prev.error !== undefined && prev.mcpWritten !== true;
      const entry = agyHookInPlace
        ? await retryAgyMcp(prev, ctx, commit)
        : providerInPlace
        ? await installHook(
            id,
            prev.route,
            ctx,
            abort.signal,
            prev.mcpWritten === undefined ? undefined : { mcpWritten: prev.mcpWritten, mcpCreated: prev.mcpCreated === true },
            [],
            prev.state === "failed" ? "failed" : "partial",
          )
        : await configureOne(id, ctx, abort.signal, commit);
      await commit(entry);
      if (!abort.signal.aborted) console.log(`harness ${id} install done (${entry.state})`);
    } finally {
      deps.signal.removeEventListener("abort", stopWithPlugin);
      if (started) running = false;
    }
  }

  async function removeEntries(
    rec: HarnessFile,
    signal: AbortSignal,
    report: RemovalView,
  ): Promise<void> {
    for (const entry of rec.harnesses) {
      // A client the plugin could not write to has nothing to remove, except antigravity, whose installer may
      // have stopped half way.
      if (entry.state === "failed" && entry.id !== "agy") continue;
      const result = signal.aborted ? "failed" : await removeOne(entry, rec, signal);
      if (result !== "removed") report.push({ id: entry.id, result });
    }
  }

  return {
    /** Loads the record. A removal that an earlier run did not finish is resumed in the background. */
    async init(): Promise<void> {
      record = await deps.store.readHarness();
      if (!record) return;
      // A marker means a log out began. A record without a credential means the log out went through but the
      // cleanup did not finish. Both resume the removal.
      const pending = record.removalPending || (await deps.store.readCredential()) === null;
      if (!pending) return;
      resumedKeyId = record.keyId;
      removals += 1;
      void runRemoval();
    },

    /**
     * Checks for the route that earlier versions wrote and removes what is still there. It reads the proxy address
     * from the record, so it works at every start without a login, and it never throws. Without an address it does nothing.
     */
    async removeOldRoutes(): Promise<void> {
      await serial(async () => {
        const rec = record ?? (await deps.store.readHarness().catch(() => null));
        if (!rec?.proxyOrigin) return console.log("proxy route check skipped (no proxy address)");
        for (const id of ["claude", "codex", "omp", "agy"] as const) {
          await dropRoute(id, `${rec.proxyOrigin}/${INSTALLER_CLIENT[id]}/${rec.instanceId}`);
        }
      }).catch(() => console.error("proxy route check failed"));
    },

    /**
     * Runs the installer again for each client whose last result was `installer_failed`: the same run as the Try again
     * button, once per start. It never throws. Returns the clients it queued.
     */
    retryFailedInstalls(credential: CredentialFile): HarnessId[] {
      const failed = (record?.harnesses ?? []).filter((entry) => entry.error === "installer_failed").map((entry) => entry.id);
      return failed.filter((id) => this.install(credential, id));
    },

    /**
     * Moves the Codex hooks into hooks.json at start, and keeps the Codex entry true to what Codex says: `partial` with
     * `codex_hooks_untrusted` while it does not trust both hooks, `configured` again once it does. It runs behind the
     * other jobs, so it never writes beside an install, and it never throws.
     */
    reconcileCodexHooks(): Promise<void> {
      return serial(async () => {
        const state = await codexHooksState();
        const entry = record?.harnesses.find((item) => item.id === "codex");
        if (!record || !entry || removals > 0 || !state) return;
        let next: HarnessFile["harnesses"][number] | undefined;
        if (state === "untrusted" && entry.state === "configured") {
          next = { ...entry, state: "partial", error: "codex_hooks_untrusted", failures: [{ step: "hook", error: "codex_hooks_untrusted" }] };
        } else if (state === "trusted" && entry.error === "codex_hooks_untrusted") {
          const { error: _error, failures: _failures, ...rest } = entry;
          next = { ...rest, state: "configured" };
        }
        if (!next) return;
        record = { ...record, harnesses: record.harnesses.map((item) => (item.id === "codex" ? next! : item)) };
        await save();
      }).catch(() => console.error("codex hooks check failed"));
    },

    /** The key id of the removal resumed by `init`, if any. */
    resumedRemovalKeyId(): string | undefined {
      return resumedKeyId;
    },

    /**
     * Runs the setup again for one client. Returns false at once when a removal is in progress or this client
     * is already queued. The job itself may still skip (another key, a client that is not installed).
     */
    install(credential: CredentialFile, id: HarnessId): boolean {
      if (removals > 0) {
        console.error(`harness ${id} install refused (removal)`);
        return false;
      }
      if (pending.includes(id)) {
        console.error(`harness ${id} install refused (queued)`);
        return false;
      }
      const abort = new AbortController();
      setups.add(abort);
      pending.push(id);
      void serial(() => doInstall(credential, id, abort))
        .catch(() => {
          console.error("harness install failed");
        })
        .finally(() => {
          const at = pending.indexOf(id);
          if (at >= 0) pending.splice(at, 1);
          setups.delete(abort);
        });
      return true;
    },

    /** Starts the one-time setup for a newly issued key. It never throws and does not block the login. */
    configure(credential: CredentialFile): void {
      const abort = new AbortController();
      setups.add(abort);
      void serial(() => doConfigure(credential, abort))
        .catch(() => {
          console.error("harness setup failed");
        })
        .finally(() => {
          setups.delete(abort);
        });
    },

    /**
     * Queues the removal of what the plugin added. The returned promise resolves once the "removal pending"
     * marker is on disk, so the caller can drop the credential at once; `done` resolves when the removal has
     * ended. It never rejects. `marked` is false when the marker could not be saved: with `requireMarker` the
     * removal is then not started, so the caller keeps the credential and the user can retry the log out.
     * A removal queues behind a setup or a removal that is already running.
     */
    async beginRemoval(options: { requireMarker?: boolean } = {}): Promise<{ done: Promise<void>; marked: boolean }> {
      removals += 1;
      // Setups that are queued or running stop at their next step, so the log out never waits for them. The
      // removal below is queued behind them and also removes what a stopped setup already wrote.
      for (const abort of setups) abort.abort();
      // The marker is saved at once, outside the queue. Every record write reads `removals`, so a setup commit
      // keeps the marker, and a setup cannot bring back a record the removal deleted, because the removal runs
      // after the setup has ended.
      const marker = save().then(
        () => true,
        () => {
          console.error("harness removal marker not saved");
          return false;
        },
      );
      const done = runRemoval(async () => !(await marker) && !!options.requireMarker);
      return { done, marked: await marker };
    },

    view(): HarnessView {
      const view: HarnessView = {};
      if (record) {
        view.setup = {
          configuredAt: record.configuredAt,
          ...(running ? { running: true } : {}),
          ...(record.error ? { error: record.error } : {}),
          ...(pending.length > 0 ? { installing: [...pending] } : {}),
          harnesses: record.harnesses.map(({ id, state, error, failures }) => ({
            id,
            state,
            ...(error ? { error } : {}),
            ...(failures && failures.length > 0
              ? {
                  failures: failures.map((failure) => {
                    const output = failure.step === "hook" ? outputs.get(id) : undefined;
                    return output !== undefined ? { ...failure, output } : failure;
                  }),
                }
              : {}),
          })),
        };
      }
      if (removal) view.removal = removal;
      if (removals > 0) view.removing = true;
      return view;
    },
  };
}

export type HarnessSetup = ReturnType<typeof createHarnessSetup>;
