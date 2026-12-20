import { createAccountSync, emptyState, type AccountSync, type AgentState, type StateStore } from "../../../server/account-sync";
import { createCaptureTransport } from "../../../server/capture-transport";
import type { LoginStore } from "../../../server/login-store";
import { openWebSocket } from "../../../server/ws-adapter";
import { sleep } from "../../support/recorder-harness";

/** A state that lives in memory: the e2e runs of capture have no accounts. */
class MemoryState implements StateStore {
  value: AgentState = emptyState();
  async read() {
    return structuredClone(this.value);
  }
  async write(state: AgentState) {
    this.value = structuredClone(state);
  }
  async clear() {
    this.value = emptyState();
  }
}

const emptyStore = (): LoginStore => ({ read: async () => null, write: async () => undefined, remove: async () => undefined, readAll: async () => [] });

/**
 * The real device channel of the plugin (the account sync over the platform WebSocket) to a Core on `port`, with the capture
 * transport on top of it. `sizes` holds the size of every capture message that went out.
 */
export async function openCaptureChannel(o: { port: number; key: string; timeoutMs?: number; log?: (line: string) => void }) {
  const sizes: number[] = [];
  const logs: string[] = [];
  const sync: AccountSync = createAccountSync({
    state: new MemoryState(),
    stores: { claude: emptyStore(), codex: emptyStore(), agy: emptyStore() },
    connect: async () => ({ url: `ws://127.0.0.1:${o.port}/v1/devices/connect`, headers: { "x-tdai-user-key": o.key, "x-tdai-service-id": "default", "x-tdai-install-id": "install-1234" } }),
    openSocket: (url, headers) => {
      const real = openWebSocket(url, headers);
      let reported = false;
      // Which case the runtime of this run is: a byte count, or none (which the plugin then reads as busy while an answer is missing).
      return {
        ...real,
        bufferedAmount: () => {
          const amount = real.bufferedAmount?.() ?? null;
          if (!reported) {
            reported = true;
            logs.push(`e2e: the runtime reports bufferedAmount as ${amount === null ? "unknown" : "a number"}`);
          }
          return amount;
        },
      };
    },
    identify: async () => null,
    refresh: async (_tool, blob) => blob,
    tools: async () => ["claude"],
    os: "darwin",
    now: Date.now,
    log: (line) => (logs.push(line), o.log?.(line)),
    onRevoked: () => undefined,
  });
  // One object for the transport, so it wires the channel once and the sizes are counted at the one place every message passes.
  const channel = {
    sendCapture: (frame: Uint8Array) => {
      const out = sync.sendCapture(frame);
      if (out === "sent") sizes.push(frame.length);
      return out;
    },
    onCaptureResult: (cb: Parameters<AccountSync["onCaptureResult"]>[0]) => sync.onCaptureResult(cb),
    onCaptureClosed: (cb: () => void) => sync.onCaptureClosed(cb),
    dropChannel: () => sync.dropChannel(),
  };
  const transport = createCaptureTransport({ channel: () => channel, log: (line) => (logs.push(line), o.log?.(line)), timeoutMs: o.timeoutMs ?? 30_000 });
  sync.start();
  const waitSynced = async (ms = 30_000) => {
    for (let i = 0; i < ms / 100 && sync.state() !== "synced"; i++) await sleep(100);
    if (sync.state() !== "synced") throw new Error(`the device channel did not sync (${sync.state()})`);
  };
  return { sync, transport, sizes, logs, waitSynced, close: () => sync.stop() };
}
