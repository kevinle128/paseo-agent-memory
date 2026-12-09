// One local CA per machine and short-lived leaf certificates for the provider hosts the recorder reads.
// The CA key stays in this directory (mode 600) and is never uploaded. Needs the `openssl` command.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const OPENSSL = [process.env.OPENSSL_BIN, "/opt/homebrew/bin/openssl", "/usr/local/bin/openssl", "/usr/bin/openssl", "openssl"].filter(Boolean);
const LEAF_DAYS = 30;
const LEAF_RENEW_MS = 20 * 24 * 3600_000;

function openssl(...args) {
  let last;
  for (const bin of OPENSSL) {
    try {
      return execFileSync(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      last = error;
      if (error.code !== "ENOENT") break;
    }
  }
  throw new Error(`openssl failed: ${String(last?.stderr || last?.message || last).split("\n")[0]}`);
}

export function createPki(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const caKey = join(dir, "ca.key");
  const caFile = join(dir, "ca.pem");
  if (!existsSync(caFile) || !existsSync(caKey)) {
    openssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", caKey, "-out", caFile, "-subj", "/CN=Agent-Memory recorder local CA", "-days", "3650", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign");
  }
  chmodSync(caKey, 0o600);
  const cache = new Map();
  return {
    caFile,
    get caPem() {
      return readFileSync(caFile, "utf8");
    },
    leaf(host) {
      const hit = cache.get(host);
      if (hit && Date.now() - hit.at < LEAF_RENEW_MS) return hit.value;
      const base = join(dir, `leaf-${host.replace(/[^a-z0-9.-]/gi, "_")}`);
      const made = existsSync(`${base}.pem`) && existsSync(`${base}.key`) ? statSync(`${base}.pem`).mtimeMs : 0;
      const fresh = made > 0 && Date.now() - made < LEAF_RENEW_MS;
      if (!fresh) {
        const ext = `${base}.ext`;
        writeFileSync(ext, `subjectAltName=DNS:${host}\nextendedKeyUsage=serverAuth\nkeyUsage=digitalSignature\nbasicConstraints=CA:FALSE\n`, { mode: 0o600 });
        openssl("req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", `${base}.key`, "-out", `${base}.csr`, "-subj", `/CN=${host}`);
        openssl("x509", "-req", "-in", `${base}.csr`, "-CA", caFile, "-CAkey", caKey, "-set_serial", `0x${randomBytes(8).toString("hex")}`, "-out", `${base}.pem`, "-days", String(LEAF_DAYS), "-extfile", ext);
        chmodSync(`${base}.key`, 0o600);
      }
      const value = { key: readFileSync(`${base}.key`), cert: readFileSync(`${base}.pem`) };
      cache.set(host, { at: fresh ? made : Date.now(), value });
      return value;
    },
  };
}
