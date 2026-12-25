import { z } from "zod";

/** The limits of a synced folder. A folder over one of them is reported with the reason only. */
export const SYNC_MAX_FILE_BYTES = 5_000_000;
export const SYNC_MAX_FILES = 1000;
export const SYNC_MAX_TOTAL_BYTES = 50_000_000;
/** A background send carries a large body on a slow line. The HTTP servers on the way stop a request at 300 s. */
export const SYNC_SEND_TIMEOUT_MS = 240_000;

/** What the server answers for one use that names a team. Null: no answer. */
export const SyncAnswer = z.enum(["need", "have", "stopped"]).nullable();
export type SyncAnswer = z.infer<typeof SyncAnswer>;
