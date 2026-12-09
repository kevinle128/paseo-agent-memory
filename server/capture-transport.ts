import type { CaptureBatchBody, CaptureReply } from "./capture-uploader";

export interface CaptureTransportDeps {
  readCredential(): Promise<{ origin: string; key: string; instanceId: string } | null>;
  env: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/**
 * The post of one batch to Core: `POST /v1/devices/capture` with the device key alone (as the other device routes). The
 * answer is the standard envelope; a gap carries the number Core holds. A network failure or a timeout throws, which the
 * uploader treats as "not delivered, send the same batch again".
 */
export function createCapturePost(deps: CaptureTransportDeps) {
  const doFetch = deps.fetch ?? fetch;
  return async (batch: CaptureBatchBody): Promise<CaptureReply> => {
    const credential = await deps.readCredential();
    if (!credential) throw new Error("no login");
    const base = (deps.env.AGENT_MEMORY_CORE_URL || credential.origin).replace(/\/+$/, "");
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), deps.timeoutMs ?? 30_000);
    try {
      const res = await doFetch(`${base}/v1/devices/capture`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-tdai-user-key": credential.key, "x-tdai-service-id": credential.instanceId },
        body: JSON.stringify(batch),
        signal: abort.signal,
        redirect: "error",
      });
      // On a 200 a body that cannot be read or parsed is not a delivery: throwing makes the uploader send the batch again.
      const json = (res.status === 200 ? await res.json() : await res.json().catch(() => ({}))) as { message?: string; data?: { duplicate?: boolean; through?: number } | null };
      if (res.status === 200) return { status: 200, duplicate: json.data?.duplicate === true, through: json.data?.through };
      const code = /^([a-z_]+):/.exec(json.message ?? "")?.[1];
      return { status: res.status, ...(code ? { code } : {}), ...(typeof json.data?.through === "number" ? { through: json.data.through } : {}) };
    } finally {
      clearTimeout(timer);
    }
  };
}
