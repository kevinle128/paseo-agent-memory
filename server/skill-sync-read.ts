/**
 * The read of one used skill folder for its sync: the files that may leave the machine, and where the folder comes
 * from. It is the read of a teammate copy with the limits of the sync.
 */
import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { setImmediate } from "node:timers/promises";
import { relativeSkillPathError } from "../shared/inventory";
import { SYNC_MAX_FILE_BYTES, SYNC_MAX_FILES, SYNC_MAX_TOTAL_BYTES } from "../shared/skill-sync";
import { listClaudePlugins } from "./claude-plugins";
import type { Paths } from "./harness-paths";
import { collectPublishFiles, decodePayload, PublishLocalError, readPublishFiles, walkPublishFiles, type CollectedFile, type PublishPayloadFile } from "./publish-local";
import type { GitIdentity } from "./recall-source";
import { SEND_REASONS, type SendReason } from "./skill-copies";
import { CLAUDE_PLUGIN_ROOT_KIND, type LocatedSkill } from "./skill-scanner";
import { bytesHoldSecret, isLoginFile } from "./skill-secrets";
import { addCatalogFile } from "./team-catalog";

const LIMITS = { maxFileBytes: SYNC_MAX_FILE_BYTES, maxTotalBytes: SYNC_MAX_TOTAL_BYTES, maxFiles: SYNC_MAX_FILES };
/** The longest source text that the server takes. */
const MAX_SOURCE_TEXT = 512;

export type FolderRead = { files: PublishPayloadFile[]; hash: string } | { reason: SendReason; reason_path?: string };

/** What a send leaves out: what the walk skips, and a file with stored logins. */
const isLeftOut = (file: CollectedFile) => file.skipped !== undefined || isLoginFile(file.path);

/** The paths of a skill folder that a send takes, and the files, links and folders that it never takes; a folder ends with "/". */
export async function syncPaths(folder: string): Promise<{ sent: string[]; unsent: string[] }> {
  const found = await walkPublishFiles(folder, LIMITS);
  return { sent: found.filter((file) => !isLeftOut(file)).map((file) => file.path), unsent: found.filter(isLeftOut).map((file) => file.path) };
}

/** The files of the folder with their hash, or why the folder cannot be sent. */
export async function readSyncFolder(located: Pick<LocatedSkill, "openedFile">): Promise<FolderRead> {
  try {
    const folder = await realpath(dirname(located.openedFile));
    // The walk leaves a large file out, so a large SKILL.md would read as a folder that is no skill.
    if ((await stat(join(folder, "SKILL.md"))).size > SYNC_MAX_FILE_BYTES) return { reason: "too_large" };
    const collected = (await collectPublishFiles(folder, "skill", LIMITS)).filter((file) => !isLoginFile(file.path));
    // The walk leaves a large file out; the server copy without it would not be the skill.
    if (collected.some((file) => file.skipped === "too_large")) return { reason: "too_large" };
    const files = await readPublishFiles(folder, collected.filter((file) => !isLeftOut(file)), LIMITS);
    const hash = createHash("sha256");
    // The files are in path order. The scan and the hash of one file run at once, so other calls get a turn between.
    for (const file of files) {
      await setImmediate();
      const bytes = decodePayload(file);
      if (bytesHoldSecret(bytes)) return { reason: "secret_found", ...(relativeSkillPathError(file.path) ? {} : { reason_path: file.path }) };
      addCatalogFile(hash, { path: file.path, bytes, executable: file.is_executable });
    }
    return { files, hash: hash.digest("hex") };
  } catch (error) {
    return { reason: error instanceof PublishLocalError ? SEND_REASONS[error.code] : "unreadable" };
  }
}

/**
 * A git remote as the server writes it: `<host>/<path>` in lower case, without scheme, user info, port or `.git`.
 * The server matches it by exact value, so this rule is the server's rule. Null for a value that is not a remote.
 */
export function normalizeRemote(remote: string): string | null {
  const text = remote.trim();
  let host: string;
  let path: string;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\/(.+)$/i.exec(text);
  if (scheme) {
    let rest = scheme[2]!;
    const at = rest.lastIndexOf("@", rest.indexOf("/") === -1 ? rest.length : rest.indexOf("/"));
    if (at >= 0) rest = rest.slice(at + 1);
    const slash = rest.indexOf("/");
    if (slash <= 0) return null;
    host = rest.slice(0, slash).replace(/:\d+$/, "");
    path = rest.slice(slash + 1);
  } else {
    // A Windows drive is a folder on this machine, and its path can hold the user name.
    if (/^[a-z]:[\\/]/i.test(text)) return null;
    // scp-like `user@host:path`.
    const scp = /^(?:[^@\s/]+@)?([^:\s/]+):(?!\/\/)(.+)$/.exec(text);
    if (!scp) return null;
    host = scp[1]!;
    path = scp[2]!;
  }
  path = path.replace(/\/+$/, "").replace(/\.git$/i, "").replace(/^\/+/, "");
  return host && path ? `${host}/${path}`.toLowerCase() : null;
}

export interface FolderOrigin {
  git_remote?: string;
  repo_path?: string;
  marketplace?: string;
  plugin?: string;
  skill_path?: string;
}

/**
 * The repository of a project skill, or the marketplace of a plugin skill of Claude Code. Empty when this machine
 * cannot tell all the fields of one kind: the server takes them only together.
 */
export async function folderOrigin(
  located: LocatedSkill,
  args: { paths: Paths; workspaces: readonly string[]; git: (cwd: string) => Promise<GitIdentity> },
): Promise<FolderOrigin> {
  const { skill } = located;
  if (skill.source === "project") {
    // The folder can go away between its read and this call: then nothing is known about it.
    const folder = await realpath(dirname(located.openedFile)).catch(() => null);
    if (!folder) return {};
    const { toplevel, remote } = await args.git(folder);
    if (!toplevel || !remote) return {};
    const git_remote = normalizeRemote(remote);
    const repo_path = relative(await realpath(toplevel), folder).split(sep).join("/");
    if (!git_remote || !repo_path || repo_path.startsWith("../") || git_remote.length > MAX_SOURCE_TEXT || repo_path.length > MAX_SOURCE_TEXT) return {};
    return { git_remote, repo_path };
  }
  if (skill.root_kind !== CLAUDE_PLUGIN_ROOT_KIND) return {};
  const name = skill.relative_path.split("/")[0]!;
  const found = (await listClaudePlugins({ paths: args.paths, workspaces: args.workspaces })).find((plugin) => plugin.name === name);
  return found ? { marketplace: found.marketplace, plugin: name, skill_path: `skills/${skill.name}` } : {};
}
