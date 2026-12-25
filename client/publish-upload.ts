import {
  PUBLISH_PART_TRIES,
  type PublishErrorCode,
  type PublishInput,
  type PublishResult,
  type PublishUploadFinish,
  type PublishUploadPart,
  type PublishUploadPartInput,
  type PublishUploadProbe,
  type PublishUploadRef,
  type PublishUploadStart,
} from "../shared/publish";

/** The hub calls of a first upload, and `publish`, the send in one call. */
export interface UploadRpcs {
  start(input: PublishInput): Promise<PublishUploadStart>;
  probe(input: PublishUploadRef): Promise<PublishUploadProbe>;
  part(input: PublishUploadPartInput): Promise<PublishUploadPart>;
  finish(input: PublishUploadRef): Promise<PublishUploadFinish>;
  cancel(input: PublishUploadRef): Promise<unknown>;
  publish(input: PublishInput): Promise<PublishResult>;
}

export interface UploadWatch {
  /** Aborted when the person closes the dialog: the upload is then cancelled. */
  signal: AbortSignal;
  /** Part `part` of `total`, counted from 1, has arrived. */
  onPart(part: number, total: number): void;
  onRestart(): void;
}

export interface UploadStop {
  part: number;
  total: number;
}

/** `stopped`: parts did not get through. `code` is what the last call said, when it failed. */
export type UploadOutcome = { result: PublishResult } | { stopped: UploadStop; code?: PublishErrorCode };

const unanswered = () => ({ state: "error" as const, code: "bad_response" as const });

/**
 * Sends a plugin, one hub call at a time: a new plugin goes in parts, and only the parts that the server does not
 * hold are sent. Null when the dialog was closed before a request was stored.
 */
export async function uploadPackage(rpcs: UploadRpcs, input: PublishInput, watch: UploadWatch): Promise<UploadOutcome | null> {
  const { signal } = watch;
  let handle: string | null = null;
  const cancel = () => {
    if (handle !== null) void rpcs.cancel({ handle }).catch(() => {});
    handle = null;
  };
  signal.addEventListener("abort", cancel, { once: true });

  // At most two rounds: the second one is the restart that the server or a lost daemon state asks for.
  for (let restarted = false; ; restarted = true) {
    const started = await rpcs.start(input).catch(unanswered);
    if ("state" in started) return signal.aborted ? null : { result: started };
    if (!("whole" in started)) handle = started.handle;
    if (signal.aborted) {
      cancel();
      return null;
    }
    if ("whole" in started) return { result: await rpcs.publish(input).catch(unanswered) };
    const ref = { handle: started.handle };
    const { total } = started;

    const probed = await rpcs.probe(ref).catch(unanswered);
    if (signal.aborted) return null;
    if ("outdated" in probed) {
      // A server that takes no parts gets the package in one call, as before.
      cancel();
      return { result: await rpcs.publish(input).catch(unanswered) };
    }
    if ("state" in probed) {
      cancel();
      return { result: probed };
    }

    const have = new Set(probed.have);
    let pending = Array.from({ length: total }, (_, index) => index).filter((index) => !have.has(index));
    let resent = false;
    /** Where the send was when it had to start again. */
    let lostAt = total;
    send: for (;;) {
      for (const index of pending) {
        let answer: PublishUploadPart;
        let tries = 0;
        do {
          answer = await rpcs.part({ ...ref, index }).catch(unanswered);
          if (signal.aborted) return null;
          // `not_found`: the daemon no longer has this upload, so another try cannot help.
        } while ("state" in answer && answer.code !== "not_found" && ++tries < PUBLISH_PART_TRIES);
        if ("state" in answer) {
          if (answer.code === "not_found") {
            lostAt = index + 1;
            break send;
          }
          cancel();
          return { stopped: { part: index + 1, total }, code: answer.code };
        }
        watch.onPart(index + 1, total);
      }
      const finished = await rpcs.finish(ref).catch(unanswered);
      // A request that was stored is reported also after the dialog closed: the hub has to show it.
      if ("state" in finished) {
        if (signal.aborted && finished.state === "error") return null;
        handle = null;
        return { result: finished };
      }
      if (signal.aborted) return null;
      if ("restart" in finished) break;
      if (resent) {
        cancel();
        return { stopped: { part: finished.missing[0]! + 1, total } };
      }
      resent = true;
      pending = finished.missing;
    }

    // The daemon has no state for this upload any more, so there is nothing to cancel.
    handle = null;
    if (restarted) return { stopped: { part: lostAt, total } };
    watch.onRestart();
  }
}
