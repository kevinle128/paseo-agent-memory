import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import type { RecallSource } from "./injection";
import type { CredentialFile } from "./store";

const run = promisify(execFile);
const GIT_TIMEOUT_MS = 800;
const Answer = z.object({ text: z.string().min(1) });

export interface GitIdentity {
  toplevel: string | null;
  remote: string | null;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  try {
    const { stdout } = await run("git", ["-C", cwd, ...args], { timeout: GIT_TIMEOUT_MS, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
    return stdout.trim();
  } catch {
    return "";
  }
}

/** The repository of a folder, as the proxy hook reports it: top folder and remote, with no user info in the remote. */
export async function gitIdentity(cwd: string): Promise<GitIdentity> {
  const toplevel = await git(cwd, "rev-parse", "--show-toplevel");
  if (!toplevel) return { toplevel: null, remote: null };
  let remote = await git(cwd, "remote", "get-url", "origin");
  if (!remote) {
    const first = (await git(cwd, "remote")).split("\n")[0];
    if (first) remote = await git(cwd, "remote", "get-url", first);
  }
  // A scp-like git@host:owner/repo URL has no scheme and holds no secret.
  return { toplevel, remote: remote ? remote.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/]*@/, "$1") : null };
}

export interface ProxyRecallDeps {
  readCredential(): Promise<Pick<CredentialFile, "instanceId" | "installId" | "key" | "expiresAt"> | null>;
  /** The proxy address that the harness setup found, or null. */
  readProxyOrigin(): Promise<string | null>;
  fetch: typeof fetch;
  git?: (cwd: string) => Promise<GitIdentity>;
  now(): number;
}

/**
 * Recall from the proxy's device route. The device key proves the owner; the route picks the user's default
 * agent. Anything but a 200 with text gives null, so a failed or empty recall never changes a turn.
 */
export function createProxyRecallSource(deps: ProxyRecallDeps): RecallSource {
  const lookup = deps.git ?? gitIdentity;
  const identities = new Map<string, Promise<GitIdentity>>();
  return async ({ tool, session, cwd, prompt, signal }) => {
    const credential = await deps.readCredential();
    if (!credential || !(Date.parse(credential.expiresAt) > deps.now())) return null;
    const origin = await deps.readProxyOrigin();
    if (!origin) return null;
    let identity = identities.get(cwd);
    if (!identity) {
      identity = lookup(cwd);
      identities.set(cwd, identity);
    }
    const { toplevel, remote } = await identity;
    const response = await deps.fetch(`${origin}/v1/devices/recall`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-tdai-user-key": credential.key, "x-tdai-service-id": credential.instanceId, "x-tdai-install-id": credential.installId },
      body: JSON.stringify({
        tool,
        session_id: session,
        prompt,
        cwd,
        ...(toplevel ? { git_toplevel: toplevel } : {}),
        ...(remote ? { git_remote: remote } : {}),
        device_id: credential.installId,
      }),
      redirect: "error",
      signal,
    }).catch(() => null);
    if (response?.status !== 200) return null;
    const parsed = Answer.safeParse(await response.json().catch(() => null));
    return parsed.success ? parsed.data.text : null;
  };
}
