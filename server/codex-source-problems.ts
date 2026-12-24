import { join, sep } from "node:path";
import type { CodexSourceProblem, CodexUnavailable } from "../shared/plugins";
import { MARKETPLACE_NAME } from "./harness-paths";

/** A marketplace that Codex says it cannot load, with the place and the reason as Codex words them. */
export interface BrokenCodexSource {
  name: string;
  path: string;
  reason: string;
}

/** One `[marketplaces.*]` table of config.toml. */
export interface ConfiguredCodexSource {
  type?: string;
  source?: string;
  /** A value that is read is not a string on one line. */
  unreadable: boolean;
}

const stderrOf = (error: unknown): string => {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  return typeof stderr === "string" ? stderr : "";
};

/** The path with `~` for the home folder. `homes` holds that folder as given and with its links resolved. */
function shortened(path: string, homes: readonly string[]): string {
  const home = homes.find((folder) => path === folder || path.startsWith(`${folder}${sep}`));
  return home === undefined ? path : `~${path.slice(home.length)}`;
}

/** The reason texts of codex-cli 0.179.0, in the order in which they are told apart. */
function causeOf(reason: string): CodexSourceProblem["cause"] {
  if (reason.includes("does not contain a supported manifest")) return "folder";
  if (reason.includes("invalid marketplace file")) return /missing field|invalid type|invalid length/.test(reason) ? "wrong_shape" : "invalid_json";
  if (reason.includes("Permission denied")) return "permission";
  return reason.includes("missing or empty") ? "no_address" : "unknown";
}

interface SourceFacts {
  /** The table of this source, when config.toml has one. */
  configured: ConfiguredCodexSource | undefined;
  /** The names of the plugins installed from it. */
  plugins: string[];
  homes: readonly string[];
  codexHome: string;
  /** Codex lists this name as the marketplace file of the home folder. */
  isHomeSource: boolean;
  /** The folder that Codex lists for this source, when it is known: a source from git has its copy there. */
  copy?: string | undefined;
}

/** What the upload form shows for one broken source, and what it offers. Nothing else of the reason text is passed on. */
export function describeCodexSource({ name, path, reason }: BrokenCodexSource, { configured, plugins, homes, codexHome, isHomeSource, copy }: SourceFacts): CodexSourceProblem {
  const cause = causeOf(reason);
  const homeFiles = homes.map((home) => join(home, ".agents", "plugins", "marketplace.json"));
  if (name !== MARKETPLACE_NAME && (isHomeSource || homeFiles.includes(path))) {
    const file = shortened(homeFiles[0]!, homes);
    // Codex has no command for this file: the person repairs it by hand.
    return { name: file, kind: "home", cause, place: file, actions: [] };
  }
  const copies = join(codexHome, ".tmp", "marketplaces");
  const kind = name === MARKETPLACE_NAME ? "team" : configured?.type === "git" || path.startsWith(`${copies}${sep}`) ? "git" : "local";
  const missing = cause === "wrong_shape" ? /missing field `([^`]*)`/.exec(reason)?.[1] : undefined;
  // A removal and a new copy are asked for by the key of config.toml.
  const actions: CodexSourceProblem["actions"] =
    kind === "team" ? ["register"] : !configured ? [] : kind === "git" && cause !== "unknown" ? ["upgrade", "remove"] : ["remove"];
  const folder = kind === "git" ? (copy ?? join(copies, name)) : configured?.source;
  const removal = actions.includes("remove");
  return {
    name,
    kind,
    cause,
    ...(path && path !== "<invalid source>" ? { place: shortened(path, homes) } : {}),
    ...(missing ? { detail: missing } : {}),
    ...(removal && folder ? { folder: shortened(folder, homes) } : {}),
    ...(removal && plugins.length > 0 ? { plugins } : {}),
    actions,
  };
}

/** Why Codex listed no source at all: it cannot load its settings, or the command fails in another way. */
export function codexUnavailableFrom(error: unknown, codexHome: string, homes: readonly string[]): CodexUnavailable {
  const stderr = stderrOf(error);
  if (!stderr.includes("failed to load bootstrap configuration")) return { reason: "command" };
  // Only an absolute path of a TOML file is taken from the text: it is shown to the person.
  const file = /^\s*0: ((?:[/]|[A-Za-z]:\\)[^\n]*?[.]toml):\d+:\d+: /m.exec(stderr)?.[1] ?? join(codexHome, "config.toml");
  const line = /TOML parse error at line (\d+)/.exec(stderr)?.[1];
  return { reason: "settings", place: shortened(file, homes), ...(line ? { line: Number(line) } : {}) };
}

/** `unreachable` when git could not connect to the address of the source. */
export function repairFailure(error: unknown): "unreachable" | "failed" {
  return /Failed to connect|Couldn't connect|Could not resolve host|Connection (?:refused|timed out)|Network is unreachable|Operation timed out/.test(stderrOf(error))
    ? "unreachable"
    : "failed";
}
