// Replaces the fields that tie a request to an account, and nothing else.
//   Claude: Authorization.  Codex: Authorization and chatgpt-account-id.  agy: Authorization and the project id
//   (in the path and in the body, which may be compressed).
// Every other byte is kept, so a request that is not for an old account comes out identical.
import zlib from "node:zlib";
import { dechunk } from "./http-parser.mjs";

const decode = (buf, enc) => {
  const e = String(enc ?? "").toLowerCase();
  if (e === "gzip") return zlib.gunzipSync(buf);
  if (e === "br") return zlib.brotliDecompressSync(buf);
  if (e === "deflate") return zlib.inflateSync(buf);
  return buf;
};
const encode = (buf, enc) => {
  const e = String(enc ?? "").toLowerCase();
  if (e === "gzip") return zlib.gzipSync(buf);
  if (e === "br") return zlib.brotliCompressSync(buf);
  if (e === "deflate") return zlib.deflateSync(buf);
  return buf;
};

/** An empty set of old logins for a tool. */
export const newOlds = () => ({ auth: new Set(), accountIds: new Set(), projects: new Set() });

/** Does this request carry a login of an account the tool has been moved off? */
export function carriesOldLogin(headers, olds) {
  return olds.auth.has(headers.authorization ?? "\0");
}

/**
 * @param {Buffer} raw a whole request: head and body, as the tool sent it
 * @param {{auth: Set<string>, accountIds: Set<string>, projects: Set<string>}} olds values the tool no longer should use
 * @param {{authorization: string, accountId?: string, project?: string}} to the assigned account
 * @returns {Buffer} the request to send; `raw` itself when nothing matched
 */
export function rewriteRequest(raw, olds, to) {
  const end = raw.indexOf("\r\n\r\n");
  const lines = raw.subarray(0, end).toString("latin1").split("\r\n");
  let body = raw.subarray(end + 4);
  let changed = false;
  const swapValue = (index, value) => {
    lines[index] = /^[^:]*:[ \t]*/.exec(lines[index])[0] + value;
    changed = true;
  };
  let encoding = "";
  let chunked = false;
  let lengthAt = -1;
  let chunkedAt = -1;
  for (let i = 1; i < lines.length; i++) {
    const k = lines[i].slice(0, lines[i].indexOf(":")).trim().toLowerCase();
    const v = lines[i].slice(lines[i].indexOf(":") + 1).trim();
    if (k === "authorization" && olds.auth.has(v)) swapValue(i, to.authorization);
    else if (k === "chatgpt-account-id" && to.accountId && olds.accountIds.has(v)) swapValue(i, to.accountId);
    else if (k === "content-encoding") encoding = v;
    else if (k === "content-length") lengthAt = i;
    else if (k === "transfer-encoding" && /chunked/i.test(v)) {
      chunked = true;
      chunkedAt = i;
    }
  }
  if (to.project && olds.projects.size) {
    for (const old of olds.projects) {
      if (old && old !== to.project && lines[0].includes(old)) {
        lines[0] = lines[0].split(old).join(to.project);
        changed = true;
      }
    }
    try {
      const plain = decode(chunked ? dechunk(body) : body, encoding);
      let text = plain.toString("utf8");
      let hit = false;
      for (const old of olds.projects) {
        if (old && old !== to.project && text.includes(old)) {
          text = text.split(old).join(to.project);
          hit = true;
        }
      }
      if (hit) {
        body = encode(Buffer.from(text, "utf8"), encoding);
        if (chunkedAt >= 0) lines.splice(chunkedAt, 1, `Content-Length: ${body.length}`);
        else if (lengthAt >= 0) lines[lengthAt] = `${lines[lengthAt].slice(0, lines[lengthAt].indexOf(":") + 1)} ${body.length}`;
        else lines.push(`Content-Length: ${body.length}`);
        changed = true;
      }
    } catch {
      // A body that cannot be read is sent as it is: the provider answers for it.
    }
  }
  return changed ? Buffer.concat([Buffer.from(lines.join("\r\n"), "latin1"), Buffer.from("\r\n\r\n"), body]) : raw;
}

/** The text of a reply body for classification: unchunked and uncompressed when that works, else as it is. */
export function replyText(headers, bodyRaw) {
  try {
    const plain = /chunked/i.test(headers["transfer-encoding"] ?? "") ? dechunk(bodyRaw) : bodyRaw;
    return decode(plain, headers["content-encoding"]).toString("utf8");
  } catch {
    return bodyRaw.toString("utf8");
  }
}

/** The text of a reply body, decoded strictly: an unsupported content or transfer encoding, a body that does not decode and bytes that are not UTF-8 give null. */
function strictReplyText(headers, bodyRaw) {
  const encoding = String(headers["content-encoding"] ?? "").trim().toLowerCase();
  if (encoding && encoding !== "identity" && !["gzip", "br", "deflate"].includes(encoding)) return null;
  const transfer = String(headers["transfer-encoding"] ?? "").trim().toLowerCase();
  if (transfer && transfer !== "identity" && transfer !== "chunked") return null;
  try {
    const plain = transfer === "chunked" ? dechunk(bodyRaw) : bodyRaw;
    return new TextDecoder("utf-8", { fatal: true }).decode(decode(plain, encoding));
  } catch {
    return null;
  }
}

/** Is this reply body the provider's `oauth_org_not_allowed` error? A body that is cut off, wrongly encoded, not JSON or another error is not. */
export function isOrgRefusal(headers, bodyRaw) {
  const text = strictReplyText(headers, bodyRaw);
  if (text === null) return false;
  try {
    return JSON.parse(text)?.error?.type === "oauth_org_not_allowed";
  } catch {
    return false;
  }
}
