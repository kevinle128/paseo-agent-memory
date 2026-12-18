import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, resolve, sep } from "node:path";
import { PRODUCTION_RECORDER, removeRecorder, type RecorderIdentity } from "../../../server/recorder-service";

/**
 * The identity a suite may install and remove. A missing identity or the production one is refused outright: a teardown that
 * ran after a failed setup would otherwise fall back to the live recorder's names.
 */
export function isolatedIdentity(identity: RecorderIdentity | undefined): RecorderIdentity {
  if (!identity) throw new Error("no isolated recorder identity: nothing is removed");
  if (identity.label === PRODUCTION_RECORDER.label || identity.unit === PRODUCTION_RECORDER.unit || identity.task === PRODUCTION_RECORDER.task || identity.port === PRODUCTION_RECORDER.port) {
    throw new Error("the production recorder identity is never removed by a test");
  }
  return identity;
}

/**
 * A folder a suite may delete: a non-empty absolute path inside the temp folder whose name starts with the prefix the suite gave
 * to mkdtemp. An empty or relative path (a setup that failed before it made its folder) or any other folder is refused, so a
 * teardown can never delete relative to the working directory or outside the run's own folder.
 */
export function runTempDir(path: string | undefined, prefix: string): string {
  const base = resolve(tmpdir());
  if (!path || !isAbsolute(path)) throw new Error("not a folder this run created: the path is empty or relative");
  const full = resolve(path);
  if (!full.startsWith(base + sep) || !basename(full).startsWith(prefix)) throw new Error("not a folder this run created under the temp folder");
  return full;
}

/** Deletes a folder this run made with mkdtemp(tmpdir()/prefix...). Refuses anything else. */
export async function removeRunDir(path: string | undefined, prefix: string): Promise<void> {
  await rm(runTempDir(path, prefix), { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}

/**
 * The data folder of an isolated recorder is the run's own folder, or a folder inside it. The check is on the folder that
 * removeRecorder deletes under (`recorder/`, `server/`, the log and the data folder): it must be inside the temp folder.
 */
export function runDataDir(path: string | undefined): string {
  const base = resolve(tmpdir());
  if (!path || !isAbsolute(path) || !resolve(path).startsWith(base + sep)) throw new Error("the recorder folder is not inside the temp folder: nothing is removed");
  return resolve(path);
}

/** removeRecorder for tests: it refuses the production identity and any folder outside the temp folder. */
export async function removeIsolatedRecorder(deps: Parameters<typeof removeRecorder>[0]): Promise<void> {
  isolatedIdentity(deps.identity);
  runDataDir(deps.dir);
  await removeRecorder(deps);
}
