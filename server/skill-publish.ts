import { createHash, randomUUID } from "node:crypto";
import { lstat, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { localSkillNameError } from "../shared/inventory";
import {
  PublishInput,
  PublishPreview,
  PublishPreviewInput,
  PublishResult,
  PublishUploadPartInput,
  PublishUploadRef,
  PUBLISH_MAX_TOTAL_BYTES,
  PUBLISH_PART_CHARS,
  type PublishErrorCode,
  type PublishUploadFinish,
  type PublishUploadPart,
  type PublishUploadProbe,
  type PublishUploadStart,
  type PublishOtherCopy,
  type PublishSkillChange,
  type PublishSource,
} from "../shared/publish";
import { credentialMatchesOrigin } from "../shared/view";
import { CatalogRequestRefused, CatalogUploadIncomplete, InventoryApiError, type InventoryApi } from "./inventory-api";
import { publishZip } from "./publish-zip";
import {
  PublishLocalError,
  collectPluginWithSkill,
  collectPublishFiles,
  diffFolders,
  isValidManifestText,
  decodePayload,
  readPublishFiles,
  resolveSourceDir,
  walkPublishFiles,
  type CollectedFile,
  type PublishPayloadFile,
} from "./publish-local";
import { hashDiskTree, hashTeamCatalogFiles, skillFolderRel, teamCatalogChanges } from "./team-catalog";
import type { ClaudePlugin } from "./claude-plugins";
import type { CodexDetected } from "./provider-marketplace";
import { findToolPlugin } from "./tool-adapters";
import { agentMemoryPluginsDir, agentMemorySkillsDir, agyPluginsDir, cursorLocalPluginsDir, type Paths } from "./harness-paths";
import { MANIFEST_FILES, PYTHON_GENERATED, isStrictlyInside } from "./local-tree";
import { ownParentInside } from "./own-parent";
import type { MachineSettings } from "./login-machine";
import type { LocatedSkill } from "./skill-scanner";
import type { OptedInPlugin, PendingUpload, Store } from "./store";

export interface SkillPublishDeps {
  store: Pick<Store, "readCredential" | "readManaged">;
  readSettings(): Promise<MachineSettings>;
  api: Pick<InventoryApi, "listTeams" | "listTeamCatalog" | "putTeamCatalogUploadPart" | "submitTeamCatalogRequest" | "submitTeamCatalogChanges">;
  /** The uploads in parts that are under way. One for the daemon: each hub call makes its own publisher. */
  uploads: UploadStates;
  paths: Paths;
  /** Every skill folder this machine can see, to find an installed skill by name. */
  locateSkills(): Promise<readonly LocatedSkill[]>;
  /** The plugins Claude Code installed. A `claudePlugin` source resolves only through this list. */
  claudePlugins?(): Promise<readonly ClaudePlugin[]>;
  /** The plugins Codex installed from one marketplace. A Codex source resolves only through this list. */
  codexPlugins?(marketplace: string): Promise<readonly CodexDetected[]>;
  /**
   * A publish that went through installs the plugin on this machine: the uploader counts as having asked for it.
   * A failure here does not undo the publish; the member can press Install.
   */
  markInstalled?(item: OptedInPlugin): Promise<void>;
  /** A member's request waits for the admins: what to do on this machine once it is decided. */
  trackUpload?(upload: PendingUpload): Promise<void>;
  now?: () => number;
  /** `win32` does not keep the executable bit on disk, so the team copy takes it from its install record. */
  platform?: NodeJS.Platform;
  /** Shown as `~` in the folder the preview reports. */
  home?: () => string;
}

interface TeamCopy {
  dir: string;
  version: number;
  itemId: string;
  contentHash: string;
  description: string;
  /** The files of the team copy as read and checked against the record, by package path. */
  files: ReadonlyMap<string, PublishPayloadFile>;
}

interface Resolved {
  dir: string;
  name: string;
  /**
   * Set when an installed skill is added to the team plugin at `dir`. `skillDir` is read, `moveDir` is the
   * folder entry deleted after the publish.
   */
  add?: { skillDir: string; moveDir: string; skillName: string; teamId: string; project: boolean; team: TeamCopy };
}

/** A plugin package as a request sends it. */
interface Upload {
  teamId: string;
  name: string;
  description: string;
  files: readonly PublishPayloadFile[];
}

/** A sent file as the catalog compares and hashes it. */
function catalogFile(file: PublishPayloadFile) {
  return { path: file.path, bytes: decodePayload(file), executable: file.is_executable };
}

interface Session {
  origin: string;
  instanceId: string;
  key: string;
  userId: string;
}

/** A first upload between its steps: the zip as base64 text, what is asked for, and the sign-in it started with. */
interface UploadState {
  session: Session;
  record: Omit<Upload, "files">;
  data: string;
  sha256: string;
  /** The id of the upload on the server: the same for the same zip of the same user. */
  uploadId: string;
}

const UPLOAD_IDLE_MS = 30 * 60_000;

/** Upload states in daemon memory, by handle. One that gets no call for 30 minutes is removed. */
export function createUploadStates() {
  const entries = new Map<string, { state: UploadState; timer: ReturnType<typeof setTimeout> }>();
  function drop(handle: string): void {
    clearTimeout(entries.get(handle)?.timer);
    entries.delete(handle);
  }
  function keep(handle: string, state: UploadState): void {
    drop(handle);
    const timer = setTimeout(() => entries.delete(handle), UPLOAD_IDLE_MS);
    timer.unref?.();
    entries.set(handle, { state, timer });
  }
  /** The state of a step call: its 30 minutes start again. */
  function use(handle: string): UploadState | undefined {
    const state = entries.get(handle)?.state;
    if (state) keep(handle, state);
    return state;
  }
  return { keep, use, drop };
}
export type UploadStates = ReturnType<typeof createUploadStates>;

const partCount = (data: string) => Math.ceil(data.length / PUBLISH_PART_CHARS);

class Refused extends Error {
  constructor(readonly code: PublishErrorCode) {
    super(`publish refused ${code}`);
  }
}

function hasSecret(value: string, secret: string): boolean {
  return secret.length > 0 && value.includes(secret);
}

function safeTeamId(value: string, secret: string): boolean {
  if (value.length < 1 || value.length > 128) return false;
  if (hasSecret(value, secret)) return false;
  if (/[\p{C}]/u.test(value) || value.includes("/") || value.includes("\\") || value.includes("..")) return false;
  return true;
}

function cleanTeamName(value: string, secret: string): string {
  if (hasSecret(value, secret)) return "";
  const cleaned = value.replace(/[\p{C}]/gu, "").slice(0, 128);
  return hasSecret(cleaned, secret) ? "" : cleaned;
}

function cleanDescription(value: string, secret: string): string {
  if (hasSecret(value, secret)) return "";
  const cleaned = value.replace(/(?![\n\r\t])\p{C}/gu, "").slice(0, 4096);
  return hasSecret(cleaned, secret) ? "" : cleaned;
}

function formatDisplayFolder(dir: string, rawHome: string): string {
  const base = rawHome.replace(/[\\/]+$/, "");
  if (!base) return dir;
  if (dir === base) return "~";
  if (dir.startsWith(`${base}/`) || dir.startsWith(`${base}\\`)) {
    return `~${dir.slice(base.length).replace(/\\/g, "/")}`;
  }
  return dir;
}

function codeFor(error: unknown): PublishErrorCode {
  if (error instanceof Refused || error instanceof PublishLocalError) return error.code;
  if (error instanceof CatalogRequestRefused) {
    switch (error.reason) {
      case "request_stale":
      case "request_limit":
      case "member_required":
      case "server_outdated":
      case "too_large":
        return error.reason;
      default:
        return "rejected";
    }
  }
  if (error instanceof InventoryApiError) return error.kind;
  console.error(`skill publish failed (${error instanceof Error ? error.name : "unknown"})`);
  return "bad_response";
}

/** Deletes the user's own skill folder. Nothing is deleted through a linked folder, and no backup is made. */
export async function deletePersonalCopy(entry: string, paths: Paths): Promise<boolean> {
  if (!(await ownParentInside(entry, undefined, false, paths))) return false;
  try {
    await rm(entry, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

export function createSkillPublish(deps: SkillPublishDeps) {
  const now = deps.now ?? Date.now;
  const home = deps.home ?? homedir;
  const platform = deps.platform ?? process.platform;

  async function session(): Promise<Session> {
    let credential: Awaited<ReturnType<Store["readCredential"]>>;
    let settings: MachineSettings;
    try {
      [credential, settings] = await Promise.all([deps.store.readCredential(), deps.readSettings()]);
    } catch {
      throw new Refused("signed_out");
    }
    if (!credential || !settings.origin) throw new Refused("signed_out");
    if (!credentialMatchesOrigin(settings.origin, credential.origin)) throw new Refused("signed_out");
    if (!(Date.parse(credential.expiresAt) > now())) throw new Refused("signed_out");
    return {
      origin: settings.origin,
      instanceId: settings.instanceId,
      key: credential.key,
      userId: credential.account.userId,
    };
  }

  /**
   * The folder of an installed skill found by name: the folder where its SKILL.md was found, never the
   * folder a linked SKILL.md points to. Entries that reach one folder (a tool linking the same skill)
   * count as one. `moveDir` is the folder entry itself, preferring the real folder over a link to it.
   */
  async function locateSkill(skillName: string): Promise<{ dir: string; moveDir: string; project: boolean }> {
    const folders = new Map<string, { entries: string[]; project: boolean }>();
    for (const item of await deps.locateSkills()) {
      if (item.skill.name !== skillName || item.skill.source === "third_party_plugin") continue;
      const entry = dirname(item.openedFile);
      let real: string;
      try {
        real = await resolveSourceDir(entry);
      } catch {
        continue;
      }
      // A SKILL.md that resolves outside its own folder would send and move another folder.
      if (!isStrictlyInside(real, item.fileReal)) throw new Refused("not_a_skill");
      const found = folders.get(real) ?? { entries: [], project: false };
      found.entries.push(entry);
      found.project ||= item.skill.source === "project";
      folders.set(real, found);
    }
    if (folders.size === 0) throw new Refused("not_found");
    // Two folders with the same name can hold different versions, and the plugin cannot tell which one is meant.
    if (folders.size > 1) throw new Refused("ambiguous_skill");
    const [dir, found] = [...folders][0]!;
    let moveDir = found.entries.find((entry) => entry === dir);
    if (!moveDir) {
      let nonSymlink: string | undefined;
      for (const entry of found.entries) {
        try {
          if ((await lstat(entry)).isSymbolicLink()) continue;
          nonSymlink ??= entry;
          if (await ownParentInside(entry, undefined, false, deps.paths)) {
            moveDir = entry;
            break;
          }
        } catch {
          // Unreadable entry: try the next one.
        }
      }
      moveDir ??= nonSymlink ?? found.entries[0]!;
    }
    try {
      const skillsDir = agentMemorySkillsDir(deps.paths);
      if (dirname(dir) === (await realpath(skillsDir))) {
        moveDir = join(skillsDir, basename(dir));
      }
    } catch {
      // ~/.agent-memory/skills does not exist yet: keep the located folder entry.
    }
    return { dir, moveDir, project: found.project };
  }

  /**
   * The copy of a team plugin that the team catalog installed on this machine. It must be the very item
   * picked (team and name) and at the server's version, so a skill is never added to an old copy. Its
   * files are read once here: the hash of exactly these bytes is checked, and these bytes are sent.
   */
  async function teamPluginCopy(s: Session, name: string, teamId: string): Promise<TeamCopy> {
    if (localSkillNameError(name) !== null) throw new Refused("name_invalid");
    const listed = await deps.api.listTeamCatalog(s.origin, s.instanceId, s.key);
    const item = listed.find((row) => row.kind === "plugin" && row.name === name && row.team_id === teamId);
    if (!item) throw new Refused("not_found");
    const managed = await deps.store.readManaged().catch(() => null);
    const record = managed?.catalogItems.find((row) => row.kind === "plugin" && row.name === name && row.teamId === teamId);
    if (!record) throw new Refused("team_copy_missing");
    if (record.itemId !== item.item_id || record.version !== item.version) throw new Refused("team_copy_outdated");
    let dir: string;
    let rootReal: string;
    try {
      rootReal = await realpath(agentMemoryPluginsDir(deps.paths));
      dir = await resolveSourceDir(join(agentMemoryPluginsDir(deps.paths), name));
    } catch {
      throw new Refused("team_copy_missing");
    }
    if (!isStrictlyInside(rootReal, dir)) throw new Refused("team_copy_missing");
    // win32 keeps no executable bit on disk. The record of the install has the paths; without them (an older
    // record) the next pull writes them, so this asks for that pull instead of sending files without the bit.
    if (platform === "win32" && record.executables === undefined) throw new Refused("team_copy_modified");
    const executables = new Set(record.executables ?? []);
    const walked = await walkPublishFiles(dir);
    const all = (await readPublishFiles(dir, walked)).map((file) =>
      platform === "win32" ? { ...file, is_executable: executables.has(file.path) } : file,
    );
    // The files that count, when they are exactly the installed package.
    const installed = (counts: (path: string) => boolean): PublishPayloadFile[] | null => {
      // A file that cannot be sent (a link, a secret name) was not installed by the pull: the copy was changed.
      if (walked.some((file) => file.skipped && counts(file.path))) return null;
      const counted = all.filter((file) => counts(file.path));
      const prepared = counted.map(catalogFile);
      const intact =
        platform === "win32" ? record.diskHash !== undefined && hashDiskTree(prepared) === record.diskHash : hashTeamCatalogFiles(prepared) === record.contentHash;
      return intact ? counted : null;
    };
    // A package can hold generated Python files itself. Else a script run wrote them: they are not an edit.
    const read = installed(() => true) ?? installed((path) => !PYTHON_GENERATED.test(path));
    if (!read) throw new Refused("team_copy_modified");
    return {
      dir,
      version: record.version,
      itemId: record.itemId,
      contentHash: record.contentHash,
      description: cleanDescription(item.description, s.key),
      files: new Map(read.map((file) => [file.path, file])),
    };
  }

  /**
   * The folder of a plugin found on this machine, or a team plugin with an installed skill added. The folder
   * always comes from the tool's own list, asked now, never from the client. `name` is what the package is
   * called unless the admin types another name.
   */
  async function resolveSource(source: PublishSource, s: Session): Promise<Resolved> {
    if ("codexPlugin" in source) {
      const row = (await (deps.codexPlugins?.(source.codexMarketplace) ?? [])).find(
        (item) => item.name === source.codexPlugin && item.marketplace === source.codexMarketplace,
      );
      // The marketplace copy moved on since the list: it is no longer the version the member runs.
      if (row?.blocked?.reason === "version_differs") throw new Refused("changed");
      if (!row?.dir) throw new Refused("not_found");
      return { dir: await resolveSourceDir(row.dir), name: row.name };
    }
    if ("tool" in source) {
      const row = await findToolPlugin(deps.paths, source.tool, source.slot);
      if (!row) throw new Refused("not_found");
      return { dir: row.dir, name: row.slot };
    }
    if ("claudePlugin" in source) {
      const plugin = (await (deps.claudePlugins?.() ?? [])).find((item) => item.key === source.claudePlugin);
      if (!plugin) throw new Refused("not_found");
      // The install folder is named after the version, so the package takes the plugin's name instead.
      return { dir: await resolveSourceDir(plugin.installReal), name: plugin.name };
    }
    if (localSkillNameError(source.skillName) !== null) throw new Refused("name_invalid");
    const team = await teamPluginCopy(s, source.teamPlugin, source.teamId);
    const skill = await locateSkill(source.skillName);
    return {
      dir: team.dir,
      name: source.teamPlugin,
      add: { skillDir: skill.dir, moveDir: skill.moveDir, skillName: source.skillName, teamId: source.teamId, project: skill.project, team },
    };
  }

  async function collect(resolved: Resolved): Promise<CollectedFile[]> {
    const files = resolved.add
      ? await collectPluginWithSkill([...resolved.add.team.files.values()], resolved.add.skillDir, resolved.add.skillName)
      : await collectPublishFiles(resolved.dir, "plugin");
    // Listed as left out, so the member sees that they are not sent.
    return files.map((file) => (!file.skipped && PYTHON_GENERATED.test(file.path) ? { ...file, skipped: "system" as const } : file));
  }

  /**
   * The skill folder of the same name already in the team plugin, compared with the skill files that are
   * sent (`payload`, paths of the package). The token binds the team copy (item, version, content), the
   * folder that is replaced, and exactly the files sent, with their executable bit.
   */
  function replacedSkill(resolved: Resolved, payload: readonly PublishPayloadFile[]): PublishSkillChange | null {
    const add = resolved.add;
    if (!add) return null;
    // The team folder is found by its folded name, so `skills/Pack` is the folder that `pack` replaces.
    const inside = (files: Iterable<PublishPayloadFile>) =>
      new Map([...files].flatMap((file) => {
        const rel = skillFolderRel(file.path, add.skillName);
        return rel === null ? [] : [[rel, file] as const];
      }));
    const before = inside(add.team.files.values());
    if (before.size === 0) return null;
    const after = inside(payload);
    const digest = (file: PublishPayloadFile) => `${file.is_executable ? "x" : "-"}${createHash("sha256").update(decodePayload(file)).digest("hex")}`;
    const token = createHash("sha256");
    const line = (...parts: (string | number)[]) => token.update(`${parts.join("\u0000")}\n`, "utf8");
    line("team", add.team.itemId, add.team.version, add.team.contentHash);
    for (const path of [...before.keys()].sort()) line("old", path, digest(before.get(path)!));
    for (const path of [...after.keys()].sort()) line("new", path, digest(after.get(path)!));
    return {
      added: [...after.keys()].filter((path) => !before.has(path)).sort(),
      changed: [...after.keys()].filter((path) => before.has(path) && digest(before.get(path)!) !== digest(after.get(path)!)).sort(),
      removed: [...before.keys()].filter((path) => !after.has(path)).sort(),
      token: token.digest("hex"),
    };
  }

  /**
   * The bytes that are sent for a team plugin with a skill added: the team copy as it was read and checked,
   * and the skill files read now. A team file that is no longer in the read copy is refused.
   */
  async function readAdded(resolved: Resolved, kept: readonly CollectedFile[]): Promise<PublishPayloadFile[]> {
    const add = resolved.add!;
    const skill = new Map((await readPublishFiles(resolved.dir, kept.filter((file) => file.from))).map((file) => [file.path, file]));
    const out: PublishPayloadFile[] = [];
    let total = 0;
    for (const file of kept) {
      if (file.skipped) continue;
      const read = file.from ? skill.get(file.path) : add.team.files.get(file.path);
      if (!read) throw new Refused("changed");
      total += decodePayload(read).length;
      if (total > PUBLISH_MAX_TOTAL_BYTES) throw new Refused("too_large");
      out.push(read);
    }
    return out;
  }

  /**
   * Copies of the same plugin that Antigravity or Cursor hold, when their files are not the ones in
   * `dir`. A copy the team catalog installed is compared too, found by its recorded install name as well,
   * and marked, since it may have been edited.
   */
  async function otherCopies(dir: string, name: string): Promise<PublishOtherCopy[]> {
    const managed = await deps.store.readManaged().catch(() => null);
    const agyRoot = agyPluginsDir(deps.paths);
    const cursorRoot = cursorLocalPluginsDir(deps.paths);
    const agySlot = (row: { pluginName: string; installedName?: string }) => row.installedName ?? row.pluginName;
    const validCursor = (row: { pluginName: string }) => localSkillNameError(row.pluginName) === null;
    const oursRaw = [
      ...(managed?.agyPlugins ?? [])
        .filter((row) => localSkillNameError(agySlot(row)) === null)
        .map((row) => join(agyRoot, agySlot(row))),
      ...(managed?.cursorPlugins ?? []).filter(validCursor).map((row) => join(cursorRoot, row.pluginName)),
    ];
    const oursReal = new Set<string>();
    for (const entry of oursRaw) {
      try {
        oursReal.add(await realpath(entry));
      } catch {
        // Missing managed path: ignore.
      }
    }
    const folded = name.toLowerCase();
    const candidates: [PublishOtherCopy["tool"], string][] = [
      ...(managed?.agyPlugins ?? [])
        .filter((row) => row.pluginName.toLowerCase() === folded && localSkillNameError(agySlot(row)) === null)
        .map((row): [PublishOtherCopy["tool"], string] => ["agy", join(agyRoot, agySlot(row))]),
      ["agy", join(agyRoot, name)],
      ...(managed?.cursorPlugins ?? [])
        .filter((row) => row.pluginName.toLowerCase() === folded && validCursor(row))
        .map((row): [PublishOtherCopy["tool"], string] => ["cursor", join(cursorRoot, row.pluginName)]),
      ["cursor", join(cursorRoot, name)],
    ];
    const found: PublishOtherCopy[] = [];
    const seen = new Set<string>();
    for (const [tool, candidate] of candidates) {
      try {
        const real = await resolveSourceDir(candidate);
        if (real === dir || seen.has(real)) continue;
        seen.add(real);
        const diff = await diffFolders(dir, real);
        const differ = diff.changed.length + diff.removed.length;
        if (differ + diff.added.length === 0) continue;
        found.push({ tool, folder: formatDisplayFolder(candidate, home()), differ, onlyThere: diff.added.length, managed: oursReal.has(real) });
      } catch {
        // No copy there, or one that cannot be read: nothing to warn about.
      }
    }
    return found;
  }

  async function listTeams(s: Session) {
    const raw = await deps.api.listTeams(s.origin, s.instanceId, s.key, s.userId);
    const teams = raw.flatMap((team) => {
      if (!safeTeamId(team.teamId, s.key)) return [];
      return [{ teamId: team.teamId, name: cleanTeamName(team.name, s.key) || team.teamId }];
    });
    if (teams.length === 0) throw new Refused("no_team");
    return teams;
  }

  async function preview(raw: unknown): Promise<PublishPreview> {
    const parsed = PublishPreviewInput.safeParse(raw);
    if (!parsed.success) return { state: "error", code: "bad_response" };
    try {
      if (parsed.data.kind !== "plugin") throw new Refused("plugins_only");
      const s = await session();
      const resolved = await resolveSource(parsed.data.source, s);
      const files = await collect(resolved);
      const add = resolved.add;
      // A skill joins the plugin in the plugin's own team, so that is the only team offered.
      const teams = (await listTeams(s)).filter((team) => !add || team.teamId === add.teamId);
      if (teams.length === 0) throw new Refused("team_unknown");
      const sent = files.filter((file) => !file.skipped);
      // The summary describes the files still ticked, when the client names them.
      const ticked = parsed.data.includePaths ? new Set(parsed.data.includePaths) : null;
      const prefix = add ? `skills/${add.skillName}/` : "";
      const skillFiles = add ? sent.filter((file) => file.path.startsWith(prefix) && (!ticked || ticked.has(file.path))) : [];
      const replaced = add ? replacedSkill(resolved, await readPublishFiles(resolved.dir, skillFiles)) : null;
      const copies = "claudePlugin" in parsed.data.source ? await otherCopies(resolved.dir, resolved.name) : [];
      // A Codex, Cursor or Antigravity source carries no folder, in the request or in the answer.
      const folderless = "codexPlugin" in parsed.data.source || "tool" in parsed.data.source;
      return PublishPreview.parse({
        state: "ok",
        folder: folderless ? "" : formatDisplayFolder(add ? add.skillDir : resolved.dir, home()),
        files: files.map((file) => ({ path: file.path, bytes: file.bytes, ...(file.skipped ? { skipped: file.skipped } : {}) })),
        sentBytes: sent.reduce((sum, file) => sum + file.bytes, 0),
        defaultName: localSkillNameError(resolved.name) === null ? resolved.name : "",
        ...(add ? { defaultDescription: add.team.description } : {}),
        teams,
        ...(copies.length > 0 ? { otherCopies: copies } : {}),
        ...(replaced ? { replacedSkill: replaced } : {}),
      });
    } catch (error) {
      return { state: "error", code: codeFor(error) };
    }
  }

  /** The version of the plugin in the team catalog, 0 when the team has no plugin of this name. */
  async function catalogVersion(s: Session, teamId: string, name: string): Promise<number> {
    const listed = await deps.api.listTeamCatalog(s.origin, s.instanceId, s.key);
    return listed.find((row) => row.kind === "plugin" && row.team_id === teamId && row.name === name)?.version ?? 0;
  }

  /**
   * The package as the changes against the team copy, which was checked to be the live version. The server builds the
   * full package from its own copy of that version, and refuses it when the hash is not `contentHash`.
   */
  function submitChanges(s: Session, record: Upload, team: TeamCopy) {
    const full = record.files.map(catalogFile);
    const base = new Map([...team.files.values()].map((file) => [file.path, catalogFile(file)]));
    const { files, deleted } = teamCatalogChanges(base, full);
    const changed = new Set(files.map((file) => file.path));
    // Both sides are trimmed: the dialog starts from the stored text as it is, and sends it trimmed. A text that the
    // member did not change is left out, so the server keeps its own, which the text shown here can differ from.
    const description = record.description.trim();
    return deps.api.submitTeamCatalogChanges(s.origin, s.instanceId, s.key, {
      teamId: record.teamId,
      name: record.name,
      ...(description !== team.description.trim() ? { description } : {}),
      baseVersion: team.version,
      contentHash: hashTeamCatalogFiles(full),
      files: record.files.filter((file) => changed.has(file.path)),
      deleted,
    });
  }

  /**
   * A member's package goes to the admins of the team, built on the catalog version it started from. Nothing is live
   * and nothing is deleted yet: what is left to do on this machine is recorded with the request id and done when the
   * request is approved (`team-requests.ts`).
   */
  async function sendRequest(s: Session, record: Upload, add: Resolved["add"]): Promise<PublishResult> {
    const baseVersion = add ? add.team.version : await catalogVersion(s, record.teamId, record.name);
    const sendWhole = () => deps.api.submitTeamCatalogRequest(s.origin, s.instanceId, s.key, { ...record, baseVersion });
    const sent = !add
      ? await sendWhole()
      : await submitChanges(s, record, add.team).catch((error: unknown) => {
          if (!(error instanceof CatalogRequestRefused && error.reason === "server_outdated")) throw error;
          // A server without the changes action. This route reads `files` as the whole plugin, so it gets every file.
          return sendWhole();
        });
    return afterSend(s, record, add, sent);
  }

  /** What is left to do on this machine once the request is stored, and the answer. */
  async function afterSend(s: Session, record: Omit<Upload, "files">, add: Resolved["add"], sent: { requestId: string; fileCount: number }): Promise<PublishResult> {
    // A skill added to a plugin already asked for it here. Any other plugin is installed here only once an admin
    // approves it: a request that is rejected or never decided must not leave an opt-in behind, and for a plugin the
    // team already has, the install would replace the copy the member sent it from.
    if (add) {
      try {
        await deps.markInstalled?.({ teamId: record.teamId, name: record.name });
      } catch {
        console.error("skill publish could not record the install");
      }
    }
    const personal = add && !add.project ? { skillName: add.skillName, dir: add.moveDir } : undefined;
    if (!add || personal) {
      try {
        await deps.trackUpload?.({
          requestId: sent.requestId,
          userId: s.userId,
          teamId: record.teamId,
          name: record.name,
          ...(add ? {} : { optIn: true }),
          ...(personal ? { personal } : {}),
        });
      } catch {
        console.error("skill publish could not record the request");
      }
    }
    return PublishResult.parse({
      state: "requested",
      fileCount: sent.fileCount,
      ...(add ? { personalCopy: add.project ? "kept_project" : "kept_pending" } : {}),
    });
  }

  /** All the checks of an upload, and the package as it is sent. */
  async function prepare(input: PublishInput): Promise<{ s: Session; record: Upload; add: Resolved["add"] }> {
    if (input.kind !== "plugin") throw new Refused("plugins_only");
    if (localSkillNameError(input.name) !== null) throw new Refused("name_invalid");
    const s = await session();
    // The team must be one of the user's own teams; Core still decides whether the user may write to it.
    const teams = await listTeams(s);
    if (!teams.some((row) => row.teamId === input.teamId)) throw new Refused("team_unknown");
    // Resolving again checks the team copy is still current, so a version published meanwhile is not overwritten.
    const resolved = await resolveSource(input.source, s);
    const { add } = resolved;
    if (add && input.teamId !== add.teamId) throw new Refused("team_unknown");
    if (add && input.name !== resolved.name) throw new Refused("name_invalid");
    const collected = await collect(resolved);
    // The folder may have changed since the admin looked at the list. A file that was not on the
    // list is never sent: the admin checks the files again instead.
    const reviewed = new Set(input.reviewedPaths);
    if (collected.some((file) => !file.skipped && !reviewed.has(file.path))) throw new Refused("changed");
    const included = new Set(input.includePaths);
    const kept = collected.map((file) => (!file.skipped && !included.has(file.path) ? { ...file, skipped: "system" as const } : file));
    // Unticking a file must not turn the folder into something that is no longer a plugin.
    const checked = kept.filter((file) => !file.skipped);
    if (!checked.some((file) => (MANIFEST_FILES as readonly string[]).includes(file.path))) throw new Refused("not_a_plugin");
    if (add && !checked.some((file) => file.path === `skills/${add.skillName}/SKILL.md`)) throw new Refused("not_a_skill");
    const files = add ? await readAdded(resolved, kept) : await readPublishFiles(resolved.dir, kept);
    const manifestOk = files.some((file) => {
      if (!(MANIFEST_FILES as readonly string[]).includes(file.path)) return false;
      const text = file.encoding === "utf-8" ? file.content : Buffer.from(file.content, "base64").toString("utf8");
      return isValidManifestText(text);
    });
    if (!manifestOk) throw new Refused("not_a_plugin");
    // The confirmation must name exactly the skill files that are sent now.
    const replaced = replacedSkill(resolved, files);
    if (replaced && input.confirmReplace !== replaced.token) throw new Refused("replace_not_confirmed");
    const record = {
      teamId: input.teamId,
      name: input.name,
      description: input.description ?? "",
      files,
    };
    return { s, record, add };
  }

  async function publish(raw: unknown): Promise<PublishResult> {
    const parsed = PublishInput.safeParse(raw);
    if (!parsed.success) return { state: "error", code: "bad_response" };
    try {
      const { s, record, add } = await prepare(parsed.data);
      // Every change, an admin's too, is a request: Core takes no direct write.
      return await sendRequest(s, record, add);
    } catch (error) {
      return { state: "error", code: codeFor(error) };
    }
  }

  /** One part call for an upload that is under way; without `data` it only asks for the parts held. */
  function putPart({ session: s, record, data, sha256, uploadId }: UploadState, index: number, slice?: string) {
    return deps.api.putTeamCatalogUploadPart(s.origin, s.instanceId, s.key, {
      teamId: record.teamId,
      name: record.name,
      uploadId,
      index,
      total: partCount(data),
      size: data.length,
      sha256,
      ...(slice !== undefined ? { data: slice } : {}),
    });
  }

  // A first upload as one zip in parts. Each step makes at most the calls that fit the time of one hub call.
  const upload = {
    async start(raw: unknown): Promise<PublishUploadStart> {
      const parsed = PublishInput.safeParse(raw);
      if (!parsed.success) return { state: "error", code: "bad_response" };
      try {
        const { s, record, add } = await prepare(parsed.data);
        // Only a new plugin goes in parts. The catalog version is not asked for a skill that joins a plugin.
        if (add || (await catalogVersion(s, record.teamId, record.name)) > 0) return { whole: true };
        const { files, ...request } = record;
        const zip = publishZip(files);
        const sha256 = createHash("sha256").update(zip).digest("hex");
        // The same package of the same user gets the same id, so a new try continues the upload.
        const uploadId = createHash("sha256").update(`${s.userId}\0${sha256}`).digest("hex");
        const data = Buffer.from(zip).toString("base64");
        // Each start has its own state: two dialogs can send the same files to different teams.
        const handle = randomUUID();
        deps.uploads.keep(handle, { session: s, record: request, data, sha256, uploadId });
        return { handle, total: partCount(data) };
      } catch (error) {
        return { state: "error", code: codeFor(error) };
      }
    },

    async probe(raw: unknown): Promise<PublishUploadProbe> {
      const parsed = PublishUploadRef.safeParse(raw);
      if (!parsed.success) return { state: "error", code: "bad_response" };
      const state = deps.uploads.use(parsed.data.handle);
      if (!state) return { state: "error", code: "not_found" };
      try {
        return { have: (await putPart(state, 0)).have };
      } catch (error) {
        const code = codeFor(error);
        return code === "server_outdated" ? { outdated: true } : { state: "error", code };
      }
    },

    async part(raw: unknown): Promise<PublishUploadPart> {
      const parsed = PublishUploadPartInput.safeParse(raw);
      if (!parsed.success) return { state: "error", code: "bad_response" };
      const { handle, index } = parsed.data;
      const state = deps.uploads.use(handle);
      if (!state) return { state: "error", code: "not_found" };
      if (index >= partCount(state.data)) return { state: "error", code: "bad_response" };
      try {
        await putPart(state, index, state.data.slice(index * PUBLISH_PART_CHARS, (index + 1) * PUBLISH_PART_CHARS));
        return { sent: index };
      } catch (error) {
        return { state: "error", code: codeFor(error) };
      }
    },

    async finish(raw: unknown): Promise<PublishUploadFinish> {
      const parsed = PublishUploadRef.safeParse(raw);
      if (!parsed.success) return { state: "error", code: "bad_response" };
      const { handle } = parsed.data;
      const state = deps.uploads.use(handle);
      if (!state) return { restart: true };
      const { session: s, record, data, sha256, uploadId } = state;
      try {
        const sent = await deps.api.submitTeamCatalogRequest(s.origin, s.instanceId, s.key, {
          ...record,
          baseVersion: 0,
          zipUpload: { uploadId, total: partCount(data), size: data.length, sha256 },
        });
        deps.uploads.drop(handle);
        return await afterSend(s, record, undefined, sent);
      } catch (error) {
        // The hub sends the missing parts and asks again, so the state stays.
        if (error instanceof CatalogUploadIncomplete && error.missing) return { missing: [...error.missing] };
        deps.uploads.drop(handle);
        if (error instanceof CatalogUploadIncomplete) return { restart: true };
        return { state: "error", code: codeFor(error) };
      }
    },

    cancel(raw: unknown): Record<string, never> {
      const parsed = PublishUploadRef.safeParse(raw);
      if (parsed.success) deps.uploads.drop(parsed.data.handle);
      return {};
    },
  };

  return { preview, publish, upload };
}
