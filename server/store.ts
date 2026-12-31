import { randomBytes, randomUUID } from "node:crypto";
import { chmod, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { emptyState, type AgentState } from "./account-sync";
import { withoutRefreshToken } from "./login-check";
import { HarnessErrorCode, HarnessFailure, HarnessId, HarnessState, SetupError } from "../shared/harness";

const InstallFile = z.object({
  version: z.literal(1),
  installId: z.string().regex(/^[A-Za-z0-9-]{8,128}$/),
  createdAt: z.string(),
});

const CredentialFile = z.object({
  version: z.literal(1),
  origin: z.string(),
  instanceId: z.string(),
  installId: z.string(),
  keyId: z.string(),
  key: z.string().min(1),
  expiresAt: z.string(),
  account: z.object({
    userId: z.string(),
    username: z.string(),
    email: z.string().optional(),
  }),
  teams: z.array(z.object({ name: z.string(), role: z.string().optional() })),
  deviceName: z.string(),
  savedAt: z.string(),
});
export type CredentialFile = z.infer<typeof CredentialFile>;

const PendingFile = z.object({
  version: z.literal(1),
  origin: z.string(),
  installId: z.string(),
  claimToken: z.string().min(1),
  deviceName: z.string(),
  requestedAt: z.string(),
  email: z.string().optional(),
});
export type PendingFile = z.infer<typeof PendingFile>;

// What the plugin set up for one key. It holds no secret and none of the installer's output: removal
// recognises the plugin's own entries by a digest of the key. `removalPending` stays until a removal has
// finished, so a restart resumes it. `failures` stores only the step and the short error code.
const HarnessFile = z.object({
  version: z.literal(1),
  keyId: z.string(),
  keyDigest: z.string().regex(/^[0-9a-f]{64}$/),
  removalPending: z.boolean().optional(),
  proxyOrigin: z.string(),
  instanceId: z.string(),
  configuredAt: z.string(),
  paths: z.object({
    home: z.string(),
    codexHome: z.string().optional(),
    ompDir: z.string().optional(),
    shell: z.string(),
  }),
  error: SetupError.optional(),
  harnesses: z.array(
    z.object({
      id: HarnessId,
      state: HarnessState,
      error: HarnessErrorCode.optional(),
      route: z.string(),
      // Antigravity only. `mcpWritten`: the plugin put its entry in mcp_config.json. `mcpCreated`: the file
      // did not exist before, so the removal may delete it when nothing else is left in it.
      mcpWritten: z.boolean().optional(),
      mcpCreated: z.boolean().optional(),
      failures: z.array(HarnessFailure).optional(),
    }),
  ),
});
export type HarnessFile = z.infer<typeof HarnessFile>;

const ManagedLink = z.object({
  target: z.string().min(1),
  source: z.string().min(1),
});

/**
 * A team plugin that Agent-Memory installed in one tool. `installedName` is where the tool holds it: the name the
 * tool gives it (Antigravity reads it from the manifest), or the id with the marketplace in Claude Code and Codex.
 * Without it the plugin name is used. `targetDir` is written by older builds for Cursor and is not read: the folder
 * is always derived from the name.
 */
const ManagedToolPlugin = z.object({
  pluginName: z.string().min(1),
  installedName: z.string().min(1).optional(),
  targetDir: z.string().min(1).optional(),
  contentHash: z.string().regex(/^[0-9a-f]{64}$/),
  /** `contentHash` plus the executable bit. A record without it was written before the bit counted. */
  treeHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});
export type ManagedToolPlugin = z.infer<typeof ManagedToolPlugin>;

/**
 * This account asked for this team plugin on this machine (Install), or uploaded it. `userId` is absent in a record
 * written before opt-ins were kept per account: the account that is signed in at the first load takes it (`adoptOptIns`).
 */
const OptedInPlugin = z.object({ teamId: z.string().min(1), name: z.string().min(1), userId: z.string().min(1).optional() });
export type OptedInPlugin = z.infer<typeof OptedInPlugin>;

/**
 * What a member's request still has to do on this machine once the admins decide (see `team-requests.ts`). `optIn`:
 * the plugin is in the catalog already and this machine did not ask for it, so it is installed only when the request
 * is approved. `personal`: the skill folder added to a team plugin, deleted only after the approved copy is installed.
 * `dir` is a path on this machine and never leaves the daemon.
 */
const PendingUpload = z.object({
  requestId: z.string().regex(/^tcreq-[0-9A-Za-z]{12}$/),
  userId: z.string().min(1),
  teamId: z.string().min(1),
  name: z.string().min(1),
  optIn: z.boolean().optional(),
  personal: z.object({ skillName: z.string().min(1), dir: z.string().min(1) }).optional(),
});
export type PendingUpload = z.infer<typeof PendingUpload>;

/** One team-catalog directory this plugin installed under `~/.agent-memory`. No secrets. */
const ManagedCatalogItem = z.object({
  kind: z.enum(["skill", "plugin"]),
  name: z.string().min(1),
  teamId: z.string().min(1),
  itemId: z.string().min(1),
  version: z.number(),
  contentHash: z.string().regex(/^[0-9a-f]{64}$/),
  /**
   * Hash of path and bytes only. The executable bit is omitted because win32 does not keep `0o111`,
   * so a mode-only difference must not force another download.
   */
  diskHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  /**
   * Paths of the files installed with the executable bit. win32 does not keep the bit on disk, so a package
   * built from the team copy there takes it from this list. A record without it was written by an older build.
   */
  executables: z.array(z.string()).optional(),
  /** The version this copy replaced, set when sync updated an unchanged copy to a newer version. */
  updatedFrom: z.number().optional(),
  /** The folder that holds the copy the member replaced with this version. */
  backup: z.string().optional(),
  /**
   * The newest team version, which the app keeps in its own folder for the tools while the folder of the member is
   * edited. It can be newer than `version`, which the edit is based on.
   */
  held: z
    .object({
      version: z.number(),
      contentHash: z.string().regex(/^[0-9a-f]{64}$/),
      diskHash: z.string().regex(/^[0-9a-f]{64}$/),
      executables: z.array(z.string()),
    })
    .optional(),
});
export type ManagedCatalogItem = z.infer<typeof ManagedCatalogItem>;

/** Symlinks, tool copies, team-catalog ownership and the plugins this member asked for. No secrets. */
const ManagedFile = z.object({
  version: z.literal(1),
  symlinks: z.array(ManagedLink),
  agyPlugins: z.array(ManagedToolPlugin),
  cursorPlugins: z.array(ManagedToolPlugin),
  /** Absent in a file written before the provider marketplaces existed. */
  claudePlugins: z.array(ManagedToolPlugin).default([]),
  codexPlugins: z.array(ManagedToolPlugin).default([]),
  /** Per tool: what the last complete sync left behind, so an unchanged pass can skip the CLI. */
  providerFingerprints: z.object({ claude: z.string().optional(), codex: z.string().optional() }).optional(),
  catalogItems: z.array(ManagedCatalogItem).default([]),
  /**
   * Team plugins this machine installs, keyed by account, team and name. Absent in a file written before plugins
   * were installed on request: every plugin installed then counts as opted in (see `adoptOptIns`).
   */
  optedIn: z.array(OptedInPlugin).optional(),
  /** Requests this machine's members sent and that still wait for a decision. Absent in a file of an older build. */
  pendingUploads: z.array(PendingUpload).optional(),
});
export type ManagedFile = z.infer<typeof ManagedFile>;

/**
 * Every opt-in of the file, each with its account. A file that has no list yet (an older build wrote it) opts in what
 * it installed, and a record without an account goes to `userId`, the account that is signed in now. Opt-ins of other
 * accounts are returned unchanged.
 */
export function adoptOptIns(file: Pick<ManagedFile, "catalogItems" | "optedIn">, userId: string): (OptedInPlugin & { userId: string })[] {
  const rows: OptedInPlugin[] = file.optedIn ?? file.catalogItems.filter((item) => item.kind === "plugin").map((item) => ({ teamId: item.teamId, name: item.name }));
  return rows.map((row) => ({ ...row, userId: row.userId ?? userId }));
}

/** The plugins this account asked for. */
export const optedInOf = (file: Pick<ManagedFile, "catalogItems" | "optedIn">, userId: string): OptedInPlugin[] =>
  adoptOptIns(file, userId).filter((row) => row.userId === userId);

const ToolId = z.enum(["claude", "codex", "agy"]);
const LoginBlobSchema = z.record(z.string(), z.unknown());
const AppliedSchema = z.object({
  account: z.string(),
  email: z.string(),
  version: z.number().int(),
  deliveryId: z.string().optional(),
  runningSessionsKeepOldAccount: z.boolean().optional(),
});

/** What this machine holds of the accounts: login copies without a refresh token, and the account in use. It holds secrets (mode 600). */
const AgentStateFile = z.object({
  version: z.literal(1),
  accounts: z.record(z.string(), z.object({ tool: ToolId, email: z.string(), version: z.number().int(), blob: LoginBlobSchema })),
  applied: z.partialRecord(ToolId, AppliedSchema),
  appliedDeliveries: z.partialRecord(ToolId, z.string()),
  needsLogin: z.array(z.string()),
  foreign: z.partialRecord(ToolId, z.object({ account: z.string(), reason: z.enum(["mismatch", "unidentified", "invalid"]) })).default({}),
  needsApply: z.partialRecord(ToolId, z.object({ account: z.string() })).default({}),
});

export type Store = ReturnType<typeof createStore>;

const INSTALL_NAME = "install.json";
const CREDENTIAL_NAME = "credential.json";
const PENDING_NAME = "pending.json";
const HARNESS_NAME = "harness.json";
const MANAGED_NAME = "managed.json";
const AGENT_STATE_NAME = "device-agent.json";
const TASK_SESSIONS_NAME = "task-sessions.json";
const SKILL_COPIES_NAME = "skill-copies.json";
const SKILL_SYNC_NAME = "skill-sync.json";

/** The server and account that something was reported to. */
const AccountScope = z.object({ origin: z.string(), userId: z.string() });

/**
 * One Plane-linked pane as the task-session reporter tracks it. It holds no secret: the Paseo agent id is the key of the
 * file, and `scope` says which server and account the pane was reported to. Times are epoch milliseconds.
 */
const TaskSessionRecord = z.object({
  scope: AccountScope,
  taskId: z.string().min(1),
  planeHost: z.string().min(1),
  workspaceSlug: z.string().min(1),
  key: z.string().min(1),
  title: z.string(),
  url: z.string().min(1),
  harness: z.string(),
  repo: z.string().nullable(),
  startedAt: z.number(),
  endedAt: z.number().nullable(),
  state: z.enum(["active", "idle", "completed"]),
  turns: z.number().int().nonnegative(),
  currentTurnId: z.string().nullable(),
  boundTaskId: z.string().nullable(),
  dirty: z.boolean(),
  generation: z.number().int().nonnegative(),
  refused: z.boolean(),
  refusedCode: z.string().nullable(),
  rebinds: z.number().int().nonnegative(),
  updatedAt: z.number(),
});
export type TaskSessionRecord = z.infer<typeof TaskSessionRecord>;

const TaskSessionsFile = z.object({
  version: z.literal(1),
  sessions: z.record(z.string(), TaskSessionRecord),
});
export type TaskSessionsFile = z.infer<typeof TaskSessionsFile>;

/**
 * What the sync of used skills keeps, per account: the teams that each pane was bound to with the time, and per folder
 * and team whether the folder still has to be sent, which content the server refused, which reason was reported
 * for a folder that cannot be sent, and whether the server stopped it. No file content.
 */
const SkillSyncFile = z.object({
  version: z.literal(1),
  sessions: z.record(z.string(), z.array(z.object({ scope: AccountScope, teamId: z.string(), at: z.number() }))),
  folders: z.array(
    z.object({
      scope: AccountScope,
      machineId: z.string(),
      harness: z.string(),
      rootKind: z.string(),
      relativePath: z.string(),
      teamId: z.string(),
      toSync: z.boolean(),
      refusedHash: z.string().nullable(),
      reported: z.object({ reason: z.string(), path: z.string().nullable() }).nullable(),
      /** The server answered `stopped`: an admin removed the copy. Absent in a file of an earlier version. */
      stopped: z.boolean().optional(),
    }),
  ),
});
export type SkillSyncFile = z.infer<typeof SkillSyncFile>;

/**
 * What this machine keeps about skill copies: what it installed (so a crash or a second plugin process never
 * installs twice), who copied from it, and which notices the user saw. No file content.
 */
export const SkillCopiesFile = z.object({
  version: z.literal(1),
  installs: z.array(
    z.object({
      copyId: z.string(),
      userId: z.string(),
      name: z.string(),
      ownerName: z.string(),
      hash: z.string(),
      at: z.number(),
      /** `conflict`: a skill of this name was here, so nothing was changed. */
      state: z.enum(["installing", "installed", "conflict"]),
    }),
  ),
  given: z.array(z.object({ copyId: z.string(), userId: z.string(), name: z.string(), requesterName: z.string(), at: z.number() })),
  seen: z.array(z.string()),
});
export type SkillCopiesFile = z.infer<typeof SkillCopiesFile>;

export function createStore(dir: string) {
  // Temp file with mode 0600, fsync, then rename over the target: a reader never sees a partial file.
  async function writePrivate(name: string, value: unknown): Promise<void> {
    const target = join(dir, name);
    const temp = join(dir, `${name}.${randomBytes(6).toString("hex")}.tmp`);
    const handle = await open(temp, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(value, null, 2));
      await handle.sync();
    } catch (error) {
      await handle.close();
      await rm(temp, { force: true });
      throw error;
    }
    await handle.close();
    try {
      await rename(temp, target);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
    await chmod(target, 0o600);
  }

  async function readValidated<T>(name: string, schema: z.ZodType<T>): Promise<T | null> {
    const target = join(dir, name);
    let raw: string;
    try {
      raw = await readFile(target, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
    const result = schema.safeParse(parsed);
    if (result.success) return result.data;
    await rename(target, `${target}.corrupt-${Date.now()}`);
    // The harness record has no secret, so the moved file is safe to keep. The tool files it described are not
    // touched: without the key digest the plugin cannot tell its own entries from the user's.
    console.error(
      name === HARNESS_NAME
        ? `${name} unreadable, moved aside; tool settings that point at the Agent-Memory proxy are left in place`
        : `${name} unreadable, moved aside`,
    );
    return null;
  }

  return {
    async loadOrCreateInstallId(): Promise<string> {
      const existing = await readValidated(INSTALL_NAME, InstallFile);
      if (existing) return existing.installId;
      const installId = randomUUID();
      await writePrivate(INSTALL_NAME, {
        version: 1,
        installId,
        createdAt: new Date().toISOString(),
      });
      return installId;
    },
    readCredential: () => readValidated(CREDENTIAL_NAME, CredentialFile),
    writeCredential: (credential: CredentialFile) => writePrivate(CREDENTIAL_NAME, credential),
    deleteCredential: () => rm(join(dir, CREDENTIAL_NAME), { force: true }),
    readPending: () => readValidated(PENDING_NAME, PendingFile),
    writePending: (pending: PendingFile) => writePrivate(PENDING_NAME, pending),
    deletePending: () => rm(join(dir, PENDING_NAME), { force: true }),
    readSkillCopies: () => readValidated(SKILL_COPIES_NAME, SkillCopiesFile),
    writeSkillCopies: (file: SkillCopiesFile) => writePrivate(SKILL_COPIES_NAME, file),
    readSkillSync: () => readValidated(SKILL_SYNC_NAME, SkillSyncFile),
    writeSkillSync: (file: SkillSyncFile) => writePrivate(SKILL_SYNC_NAME, file),
    readTaskSessions: () => readValidated(TASK_SESSIONS_NAME, TaskSessionsFile),
    writeTaskSessions: (file: TaskSessionsFile) => writePrivate(TASK_SESSIONS_NAME, file),
    readHarness: () => readValidated(HARNESS_NAME, HarnessFile),
    writeHarness: (record: HarnessFile) => writePrivate(HARNESS_NAME, record),
    deleteHarness: () => rm(join(dir, HARNESS_NAME), { force: true }),
    readManaged: () => readValidated(MANAGED_NAME, ManagedFile),
    writeManaged: (record: ManagedFile) => writePrivate(MANAGED_NAME, record),
    deleteManaged: () => rm(join(dir, MANAGED_NAME), { force: true }),
    async readAgentState(): Promise<AgentState> {
      const file = await readValidated(AGENT_STATE_NAME, AgentStateFile);
      if (!file) return emptyState();
      // A file written before refresh tokens were dropped may hold one: it is cleared when the state is read.
      const accounts = Object.fromEntries(Object.entries(file.accounts).map(([id, held]) => [id, { ...held, blob: withoutRefreshToken(held.tool, held.blob) }]));
      return { accounts, applied: file.applied, appliedDeliveries: file.appliedDeliveries, needsLogin: file.needsLogin, foreign: file.foreign, needsApply: file.needsApply };
    },
    writeAgentState: (state: AgentState) => writePrivate(AGENT_STATE_NAME, { version: 1, ...state }),
    async deleteAgentState() {
      await rm(join(dir, AGENT_STATE_NAME), { force: true });
      // A corrupt copy holds the same OAuth tokens, so it goes too.
      const names = await readdir(dir).catch(() => [] as string[]);
      for (const name of names) if (name.startsWith(`${AGENT_STATE_NAME}.corrupt-`)) await rm(join(dir, name), { force: true });
    },
  };
}
