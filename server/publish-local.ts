import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import {
  PUBLISH_MAX_FILES,
  PUBLISH_MAX_FILE_BYTES,
  PUBLISH_MAX_TOTAL_BYTES,
  type PublishKind,
  type PublishSkipReason,
} from "../shared/publish";
import { MANIFEST_FILES, isStrictlyInside } from "./local-tree";
import { catalogPathError, hasCaseCollision, skillFolderRel } from "./team-catalog";

const MAX_DEPTH = 8;
// Skipped entries (dependencies, links) count too, so this sits well above PUBLISH_MAX_FILES.
const MAX_VISITED = 10_000;

/** The limits that a walk and a read apply. */
export interface SendLimits {
  maxFileBytes: number;
  maxTotalBytes: number;
  maxFiles: number;
}
const PUBLISH_LIMITS: SendLimits = { maxFileBytes: PUBLISH_MAX_FILE_BYTES, maxTotalBytes: PUBLISH_MAX_TOTAL_BYTES, maxFiles: PUBLISH_MAX_FILES };

export type PublishLocalCode = "not_found" | "not_a_folder" | "not_a_skill" | "not_a_plugin" | "too_many_files" | "too_large" | "unreadable" | "case_collision";

/** Fixed text only: a path or a file body never reaches the message. */
export class PublishLocalError extends Error {
  constructor(readonly code: PublishLocalCode) {
    super(`publish local ${code}`);
    this.name = "PublishLocalError";
  }
}

export interface CollectedFile {
  path: string;
  bytes: number;
  executable: boolean;
  skipped?: PublishSkipReason;
  /** Read from this folder and path instead of the package root, for a file merged in from another folder. */
  from?: { root: string; path: string };
}

// A Map, so a folder named like an Object property ("constructor") is not taken for an entry.
// The same names are skipped as files: a worktree or a submodule has a `.git` file that points to a local path.
const SKIP_NAMES: ReadonlyMap<string, PublishSkipReason> = new Map([
  [".git", "git"],
  ["node_modules", "dependencies"],
  [".env", "secret"],
]);
const SECRET_NAMES = new Set([".npmrc", ".netrc", ".pypirc", ".htpasswd", "credentials", "credentials.json", "secrets.json"]);
const SECRET_EXTENSION = /\.(key|pem|p12|pfx|jks|keystore|ppk)$/;
const PRIVATE_KEY_NAME = /^id_/;
const UNSAFE_NAME = /[\p{C}\\%\uFF0E]/u;

export function isValidManifestText(text: string): boolean {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

/** True for a file name that is never sent because it can hold a secret. */
export const isSecretFileName = (path: string): boolean => skipReasonForFile(path.split("/").at(-1)!) === "secret";

/** Files that are never sent, whatever the admin ticks. */
function skipReasonForFile(name: string): PublishSkipReason | null {
  const lower = name.toLowerCase();
  if (lower === ".ds_store" || lower === "thumbs.db" || UNSAFE_NAME.test(name)) return "system";
  const byName = SKIP_NAMES.get(lower);
  if (byName) return byName;
  if (lower.startsWith(".env") || lower.endsWith(".env")) return "secret";
  if (SECRET_NAMES.has(lower) || SECRET_EXTENSION.test(lower) || PRIVATE_KEY_NAME.test(lower)) return "secret";
  return null;
}

/**
 * Checks a tree the way a request walk would read it. `unsendable` lists the paths the walk skips (name rules, a
 * `.git` or `node_modules` folder, a secret name); `tooLarge` is set when a file, the total or the file count is over a limit.
 */
export function checkSendableTree(
  files: readonly { path: string; bytes: Buffer }[],
  limits: SendLimits = PUBLISH_LIMITS,
): { unsendable: string[]; oversize: string[]; tooLarge: boolean } {
  const unsendable: string[] = [];
  const oversize: string[] = [];
  for (const file of files) {
    const parts = file.path.split("/");
    const skipped =
      catalogPathError(file.path) !== null ||
      parts.slice(0, -1).some((part) => SKIP_NAMES.has(part.toLowerCase())) ||
      skipReasonForFile(parts[parts.length - 1]!) !== null;
    if (skipped) unsendable.push(file.path);
    else if (file.bytes.length > limits.maxFileBytes) oversize.push(file.path);
  }
  const total = files.reduce((sum, file) => sum + file.bytes.length, 0);
  return { unsendable, oversize, tooLarge: oversize.length > 0 || files.length > limits.maxFiles || total > limits.maxTotalBytes };
}

/** The real folder behind an absolute path. A relative path has no base and is refused. */
export async function resolveSourceDir(input: string): Promise<string> {
  if (!isAbsolute(input)) throw new PublishLocalError("not_found");
  let real: string;
  try {
    real = await realpath(resolve(input));
  } catch {
    throw new PublishLocalError("not_found");
  }
  let info;
  try {
    info = await lstat(real);
  } catch {
    throw new PublishLocalError("unreadable");
  }
  if (!info.isDirectory()) throw new PublishLocalError("not_a_folder");
  return real;
}

/**
 * Walk one folder and decide, for every entry, whether it can be sent. A symbolic link is never
 * followed. The result is sorted by path; the limits and the kind are checked by the callers.
 */
export async function walkPublishFiles(rootReal: string, limits = PUBLISH_LIMITS): Promise<CollectedFile[]> {
  const out: CollectedFile[] = [];
  let visited = 0;

  async function walk(dirReal: string, prefix: string, depth: number): Promise<void> {
    if (depth > MAX_DEPTH) throw new PublishLocalError("too_many_files");
    let entries;
    try {
      entries = await readdir(dirReal, { withFileTypes: true });
    } catch {
      throw new PublishLocalError("unreadable");
    }
    for (const entry of entries) {
      if (++visited > MAX_VISITED) throw new PublishLocalError("too_many_files");
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (catalogPathError(rel) !== null) {
        out.push({ path: entry.isDirectory() ? `${rel}/` : rel, bytes: 0, executable: false, skipped: "system" });
        continue;
      }
      if (entry.isSymbolicLink()) {
        out.push({ path: rel, bytes: 0, executable: false, skipped: "symlink" });
        continue;
      }
      if (entry.isDirectory()) {
        const reason = SKIP_NAMES.get(entry.name.toLowerCase());
        if (reason) out.push({ path: `${rel}/`, bytes: 0, executable: false, skipped: reason });
        else await walk(join(dirReal, entry.name), rel, depth + 1);
        continue;
      }
      if (!entry.isFile()) {
        out.push({ path: rel, bytes: 0, executable: false, skipped: "system" });
        continue;
      }
      let info;
      try {
        info = await lstat(join(dirReal, entry.name));
      } catch {
        throw new PublishLocalError("unreadable");
      }
      const executable = process.platform !== "win32" && (info.mode & 0o111) !== 0;
      const reason = skipReasonForFile(entry.name) ?? (info.size > limits.maxFileBytes ? "too_large" : null);
      out.push({ path: rel, bytes: info.size, executable, ...(reason ? { skipped: reason } : {}) });
    }
  }

  await walk(rootReal, "", 0);
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out;
}

/** True when one of the plugin manifest files among `sentPaths` is a regular file inside the folder with valid JSON. */
async function hasValidManifest(rootReal: string, sentPaths: ReadonlySet<string>): Promise<boolean> {
  for (const manifest of MANIFEST_FILES) {
    if (!sentPaths.has(manifest)) continue;
    const abs = join(rootReal, ...manifest.split("/"));
    try {
      const info = await lstat(abs);
      const real = await realpath(abs);
      if (!info.isFile() || info.size > PUBLISH_MAX_FILE_BYTES || !isStrictlyInside(rootReal, real)) continue;
      const bytes = await readFile(real);
      if (bytes.length <= PUBLISH_MAX_FILE_BYTES && isValidManifestText(bytes.toString("utf8"))) return true;
    } catch {
      continue;
    }
  }
  return false;
}

/**
 * Walk one folder and check it against the limits and against the kind. Throws a PublishLocalError
 * with the first failing rule: file count, total size, then the skill file or plugin manifest.
 */
export async function collectPublishFiles(rootReal: string, kind: PublishKind, limits = PUBLISH_LIMITS): Promise<CollectedFile[]> {
  return checkCollected(await walkPublishFiles(rootReal, limits), kind, (paths) => hasValidManifest(rootReal, paths), limits);
}

async function checkCollected(
  out: CollectedFile[],
  kind: PublishKind,
  hasManifest: (sentPaths: ReadonlySet<string>) => Promise<boolean> | boolean,
  limits = PUBLISH_LIMITS,
): Promise<CollectedFile[]> {
  const sent = out.filter((file) => !file.skipped);
  if (sent.length > limits.maxFiles) throw new PublishLocalError("too_many_files");
  // Refused before anything is sent or moved: a disk that ignores case would merge such paths on install.
  if (hasCaseCollision(sent.map((file) => file.path))) throw new PublishLocalError("case_collision");
  if (sent.reduce((sum, file) => sum + file.bytes, 0) > limits.maxTotalBytes) throw new PublishLocalError("too_large");
  if (kind === "skill") {
    const skillFile = sent.find((file) => file.path === "SKILL.md");
    if (!skillFile || skillFile.bytes === 0) throw new PublishLocalError("not_a_skill");
  }
  if (kind === "plugin" && !(await hasManifest(new Set(sent.map((file) => file.path))))) {
    throw new PublishLocalError("not_a_plugin");
  }
  return out;
}

const byPath = (a: CollectedFile, b: CollectedFile) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/**
 * A team plugin with one skill added: every file of the team copy except `skills/<skillName>/`, plus the
 * skill folder under that path. The team copy is the snapshot that was read and verified (`team`); its folder
 * is not walked again, so a file of the snapshot cannot drop out of the package. The merged list is checked
 * like one plugin folder.
 */
export async function collectPluginWithSkill(team: readonly PublishPayloadFile[], skillReal: string, skillName: string): Promise<CollectedFile[]> {
  const prefix = `skills/${skillName}/`;
  const skill = await walkPublishFiles(skillReal);
  const skillFile = skill.find((file) => file.path === "SKILL.md" && !file.skipped);
  if (!skillFile || skillFile.bytes === 0) throw new PublishLocalError("not_a_skill");
  const plugin: CollectedFile[] = team
    // A team folder of the same name in another case is the same skill, so it goes too.
    .filter((file) => skillFolderRel(file.path, skillName) === null)
    .map((file) => ({ path: file.path, bytes: decodePayload(file).length, executable: file.is_executable }));
  const added = skill.map((file) => ({ ...file, path: `${prefix}${file.path}`, from: { root: skillReal, path: file.path } }));
  // Each merged path must still be a valid catalog path, so a long skill path is skipped, not sent.
  const merged = [...plugin, ...added.map((file) => (catalogPathError(file.path.replace(/\/$/, "")) === null ? file : { ...file, skipped: "system" as const }))];
  const manifestOk = (sent: ReadonlySet<string>) =>
    team.some((file) => sent.has(file.path) && (MANIFEST_FILES as readonly string[]).includes(file.path) && isValidManifestText(decodePayload(file).toString("utf8")));
  return checkCollected(merged.sort(byPath), "plugin", manifestOk);
}

/**
 * Files that `other` adds, changes or removes compared with `base`, by sendable path. A file changes when its
 * bytes or its executable bit differ. Throws a PublishLocalError when a folder cannot be walked.
 */
export async function diffFolders(baseReal: string, otherReal: string): Promise<{ added: string[]; changed: string[]; removed: string[] }> {
  const sendable = async (root: string) => new Map((await walkPublishFiles(root)).filter((file) => !file.skipped).map((file) => [file.path, file] as const));
  const [base, other] = await Promise.all([sendable(baseReal), sendable(otherReal)]);
  const read = async (root: string, path: string) => {
    try {
      return await readFile(join(root, ...path.split("/")));
    } catch {
      return null;
    }
  };
  const changed: string[] = [];
  for (const [path, file] of other) {
    const mine = base.get(path);
    if (!mine) continue;
    if (mine.bytes !== file.bytes || mine.executable !== file.executable) {
      changed.push(path);
      continue;
    }
    const [a, b] = await Promise.all([read(baseReal, path), read(otherReal, path)]);
    if (!a || !b || !a.equals(b)) changed.push(path);
  }
  return {
    added: [...other.keys()].filter((path) => !base.has(path)),
    changed,
    removed: [...base.keys()].filter((path) => !other.has(path)),
  };
}

export interface PublishMeasure {
  sizeBytes: number;
  fileCount: number;
  /** Over the file or byte limit, or too deep to walk. */
  tooLarge: boolean;
  hasManifest: boolean;
  /** False when the folder could not be read, so the other fields are not a real measurement. */
  complete: boolean;
}

/**
 * Size, file count and manifest of one folder with the same walk and skip rules as a publish, but
 * without throwing for a limit: a screen lists the folder and explains why it cannot be published.
 */
export async function measurePublishFolder(rootReal: string): Promise<PublishMeasure> {
  let out: CollectedFile[];
  try {
    out = await walkPublishFiles(rootReal);
  } catch (error) {
    const tooLarge = error instanceof PublishLocalError && error.code === "too_many_files";
    // Too deep or too many entries is a real answer; an unreadable folder is not.
    const hasManifest = tooLarge ? await hasValidManifest(rootReal, new Set(MANIFEST_FILES)) : false;
    return { sizeBytes: 0, fileCount: 0, tooLarge, hasManifest, complete: tooLarge };
  }
  const sent = out.filter((file) => !file.skipped);
  const sizeBytes = sent.reduce((sum, file) => sum + file.bytes, 0);
  return {
    sizeBytes,
    fileCount: sent.length,
    tooLarge: sent.length > PUBLISH_MAX_FILES || sizeBytes > PUBLISH_MAX_TOTAL_BYTES,
    hasManifest: await hasValidManifest(rootReal, new Set(sent.map((file) => file.path))),
    complete: true,
  };
}

export interface PublishPayloadFile {
  path: string;
  content: string;
  encoding: "utf-8" | "base64";
  is_executable: boolean;
}

/** The bytes of a file as `readPublishFiles` read them. */
export function decodePayload(file: Pick<PublishPayloadFile, "content" | "encoding">): Buffer {
  return Buffer.from(file.content, file.encoding === "base64" ? "base64" : "utf8");
}

/** utf-8 only when the bytes survive a round trip and hold no NUL; anything else goes as base64. */
function encode(bytes: Buffer): { content: string; encoding: "utf-8" | "base64" } {
  if (!bytes.includes(0)) {
    const text = bytes.toString("utf8");
    if (Buffer.from(text, "utf8").equals(bytes)) return { content: text, encoding: "utf-8" };
  }
  return { content: bytes.toString("base64"), encoding: "base64" };
}

/**
 * Read the files that are sent. Every file is checked again right before it is read: it must still
 * be a regular file inside the folder and within the size limit, so a swap after the walk is refused.
 */
export async function readPublishFiles(rootReal: string, files: readonly CollectedFile[], limits = PUBLISH_LIMITS): Promise<PublishPayloadFile[]> {
  const out: PublishPayloadFile[] = [];
  let totalBytes = 0;
  for (const file of files) {
    if (file.skipped) continue;
    // A merged file is checked against its own folder, never against the package root.
    const root = file.from?.root ?? rootReal;
    const abs = join(root, ...(file.from?.path ?? file.path).split("/"));
    let info;
    let real: string;
    try {
      info = await lstat(abs);
      real = await realpath(abs);
    } catch {
      throw new PublishLocalError("unreadable");
    }
    if (!info.isFile() || info.size > limits.maxFileBytes || !isStrictlyInside(root, real)) {
      throw new PublishLocalError("unreadable");
    }
    let bytes: Buffer;
    try {
      bytes = await readFile(real);
    } catch {
      throw new PublishLocalError("unreadable");
    }
    if (bytes.length > limits.maxFileBytes) throw new PublishLocalError("too_large");
    totalBytes += bytes.length;
    if (totalBytes > limits.maxTotalBytes) throw new PublishLocalError("too_large");
    const executable = process.platform !== "win32" && (info.mode & 0o111) !== 0;
    out.push({ path: file.path, ...encode(bytes), is_executable: executable });
  }
  return out;
}
