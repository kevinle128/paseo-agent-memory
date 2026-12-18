import type { QueueRow } from "./recorder-queue.mjs";

/**
 * The recorder's queue holds the wire bytes, which include the login of the account (`Authorization`) and cookies. Those
 * header values never leave the machine: they are replaced here, before upload. Core also seals what it stores, but a value
 * that is not sent cannot leak. Bodies, frames and every other header are kept as they are.
 */

const SECRET_HEADERS = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-goog-api-key|api-key|chatgpt-account-id|openai-organization|x-openai-api-key)$/i;

/** The head of a raw HTTP message (up to the blank line) with the secret header values replaced. */
function redactHead(b64: string): string {
  const raw = Buffer.from(b64, "base64");
  const end = raw.indexOf("\r\n\r\n");
  if (end < 0) return b64;
  const lines = raw.subarray(0, end).toString("latin1").split("\r\n");
  const out = lines.map((line, i) => {
    if (i === 0) return line;
    const colon = line.indexOf(":");
    return colon > 0 && SECRET_HEADERS.test(line.slice(0, colon).trim()) ? `${line.slice(0, colon)}: [redacted]` : line;
  });
  return Buffer.concat([Buffer.from(out.join("\r\n"), "latin1"), raw.subarray(end)]).toString("base64");
}

/** A queue row for upload. A frame or a decoded message is not an HTTP message and stays as it is. */
export function redactRow(row: QueueRow): QueueRow {
  if (row.kind === "ws-frame" || row.kind === "ws-msg") return row;
  const out: QueueRow = { ...row };
  if (typeof out.raw === "string") out.raw = redactHead(out.raw);
  if (typeof out.req === "string") out.req = redactHead(out.req);
  if (typeof out.res === "string") out.res = redactHead(out.res);
  return out;
}
