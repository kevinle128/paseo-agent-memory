/**
 * Real check, for the Mac mini and run from its login session (a tmux server started by a LaunchAgent, never over SSH):
 * the plugin's own code writes a test account's Antigravity login into the keychain, and the real `agy`, started with
 * `--gemini_dir` and an empty AGY_LLM_GATEWAY_URL (as the env strip returns it), has to use that login (`agy models`
 * lists models). The item is removed at the end.
 *
 *   node --experimental-strip-types agy-keychain-check.ts <login.json> <gemini-dir> [agy-binary]
 *
 * <login.json> holds the login in the shape Core stores (`token`, `auth_method`, `id_token_email`). It is read, never
 * printed. The script refuses to run when a `gemini` / `antigravity` keychain item exists already, so it cannot
 * overwrite a real login. Only counts and statuses are printed.
 */
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
// @ts-expect-error Node runs this file as it is and needs the .ts extension; tsc does not allow it here.
import { securityKeychain } from "../../../server/keychain-cli.ts";
// @ts-expect-error same as above
import { AGY_KEYCHAIN_ACCOUNT, AGY_KEYCHAIN_SERVICE, createLoginStores } from "../../../server/login-store.ts";

const [loginFile, geminiDir, agyBinary = join(homedir(), ".local", "bin", "agy")] = process.argv.slice(2);
if (!loginFile || !geminiDir) {
  console.error("usage: agy-keychain-check.ts <login.json> <gemini-dir> [agy-binary]");
  process.exit(2);
}

const keychain = securityKeychain();
if ((await keychain.read(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT)) !== null) {
  console.error("a gemini/antigravity keychain item exists already; not touching it");
  process.exit(3);
}

const backupDir = await mkdtemp(join(tmpdir(), "pam-agy-check-"));
const stores = createLoginStores({ home: homedir(), platform: "darwin", keychain, backupDir, user: userInfo().username, env: process.env });
const result: Record<string, unknown> = {};
try {
  await stores.agy.write(JSON.parse(await readFile(loginFile, "utf8")));
  const back = await stores.agy.read();
  result.written = back !== null;
  result.writerIdLength = typeof back?.writer_id === "string" ? back.writer_id.length : 0;

  // Once with the variable empty (what the env strip returns) and once with it removed, to tell them apart.
  const run = (gateway: "empty" | "unset") =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const childEnv: NodeJS.ProcessEnv = { ...process.env };
      if (gateway === "empty") childEnv.AGY_LLM_GATEWAY_URL = "";
      else delete childEnv.AGY_LLM_GATEWAY_URL;
      // --gemini_dir keeps agy off every other login; it must be an absolute path.
      const child = spawn(agyBinary, [`--gemini_dir=${geminiDir}`, "models"], { env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      const timer = setTimeout(() => child.kill("SIGKILL"), 90_000);
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });
  for (const gateway of ["empty", "unset"] as const) {
    const out = await run(gateway);
    result[gateway] = {
      agyExitCode: out.code,
      modelLines: out.stdout.split("\n").filter((line) => line.trim()).length,
      looksLikeModels: /gemini/i.test(out.stdout),
      // The first words of the error only, with anything long that could be a token masked.
      stderrHead: out.stderr.replace(/[A-Za-z0-9_\-\.]{24,}/g, "[masked]").slice(0, 200),
    };
  }
} finally {
  await keychain.remove(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT);
  await rm(backupDir, { recursive: true, force: true });
  result.itemRemoved = (await keychain.read(AGY_KEYCHAIN_SERVICE, AGY_KEYCHAIN_ACCOUNT)) === null;
}
console.log(JSON.stringify(result));
