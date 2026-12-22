/**
 * Starts a throwaway Core with the device login feature on, in its own directory and port. It runs inside a
 * checkout of the Agent-Memory Core (`node --import tsx <this file>` from the MemoryCore folder).
 *
 * Environment: PORT, WORK_DIR (data, removed by the caller), KEYS_FILE (mode 600, receives the issued keys).
 * Prints READY when the port answers. It issues one admin key and two device keys of that admin user.
 * On a work folder that already has an admin (a restart), it issues nothing and writes no keys.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const PORT = Number(process.env.PORT);
const WORK_DIR = process.env.WORK_DIR!;
const KEYS_FILE = process.env.KEYS_FILE!;

process.env.TDAI_METADATA_SQLITE_BASE_DIR = path.join(WORK_DIR, "metadata");
process.env.DEVICE_LOGINS_ENABLED = "true";
process.env.DEVICE_LOGIN_KEYS = `e2e:${crypto.randomBytes(32).toString("base64")}`;
// A login that expires within this window is due for a refresh at once.
process.env.DEVICE_LOGIN_REFRESH_LEAD_MS = String(15 * 60_000);

const { TdaiGateway } = await import(path.join(process.cwd(), "src/gateway/server.ts"));

function post(pathname: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const json = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: PORT, path: pathname, method: "POST", headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(json)), "x-tdai-service-id": "default", ...headers } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          try { resolve({ status: res.statusCode ?? 0, body: JSON.parse(raw) }); } catch { resolve({ status: res.statusCode ?? 0, body: raw }); }
        });
      },
    );
    req.on("error", reject);
    req.end(json);
  });
}

const gateway = new TdaiGateway({
  server: { port: PORT, host: "127.0.0.1" },
  data: { baseDir: WORK_DIR },
  llm: { baseUrl: "http://localhost:1", apiKey: "unused", model: "unused" },
});

async function shutdown() {
  try { await gateway.stop(); } catch { /* ignore */ }
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await gateway.start();

const admin = await post("/v3/internal/meta/user/init-admin", { username: `e2e-admin-${Date.now().toString(36)}` });
const adminKey = admin.body?.data?.user_key ?? admin.body?.data?.default_user_key;
if (adminKey) {
  const issue = async (name: string) => {
    const r = await post("/v3/meta/user-key/create", { name, kind: "device" }, { "x-tdai-user-key": adminKey });
    return { key: r.body?.data?.key_value as string, keyId: r.body?.data?.key_id as string, status: r.status };
  };
  const plugin = await issue("paseo:e2e-plugin");
  const seeder = await issue("paseo:e2e-seeder");
  fs.writeFileSync(KEYS_FILE, JSON.stringify({ adminKey, plugin, seeder }), { mode: 0o600 });
}
console.log("READY");
