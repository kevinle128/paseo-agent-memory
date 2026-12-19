// An observer for HTTP/1.1 messages on one direction of a connection. It never changes bytes: it only finds where
// each message starts and ends, so the recorder can forward chunks as they come and still know the exchange.
// Events: {t:"head", raw, status?, method?, path?, headers, interim?}, {t:"body", data}, {t:"end"}, {t:"raw", data}
// (bytes after a WebSocket upgrade, or after a message that cannot be framed: the caller forwards them untouched).
const EMPTY = Buffer.alloc(0);
const MAX_HEAD = 256 * 1024;

// A body coding sent in several header lines applies as one list (RFC 9110), so these are joined; any other repeated header keeps its last value.
const LIST_HEADERS = new Set(["transfer-encoding", "content-encoding"]);

export function parseHeaders(lines) {
  const headers = {};
  for (const line of lines) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const name = line.slice(0, i).trim().toLowerCase();
    const value = line.slice(i + 1).trim();
    headers[name] = LIST_HEADERS.has(name) && name in headers ? `${headers[name]}, ${value}` : value;
  }
  return headers;
}

export class HttpParser {
  /** @param {"request" | "response"} kind */
  constructor(kind) {
    this.kind = kind;
    this.state = "head";
    this.buf = EMPTY;
    this.left = 0;
    this.chunk = null;
    this.afterUpgrade = false;
  }

  feed(input) {
    const out = [];
    let data = input;
    while (data.length) {
      if (this.state === "raw") {
        out.push({ t: "raw", data });
        break;
      }
      if (this.state === "head") {
        this.buf = this.buf.length ? Buffer.concat([this.buf, data]) : data;
        data = EMPTY;
        const i = this.buf.indexOf("\r\n\r\n");
        if (i < 0) {
          if (this.buf.length > MAX_HEAD) return this.broke(out, this.buf);
          break;
        }
        const raw = this.buf.subarray(0, i + 4);
        data = this.buf.subarray(i + 4);
        this.buf = EMPTY;
        const lines = raw.subarray(0, i).toString("latin1").split("\r\n");
        const first = lines.shift() ?? "";
        const headers = parseHeaders(lines);
        const ev = { t: "head", raw, headers };
        let body = "none";
        if (this.kind === "request") {
          const m = /^([A-Z]+) (\S+) HTTP\/1\.[01]$/.exec(first);
          if (!m) return this.broke(out, Buffer.concat([raw, data]));
          ev.method = m[1];
          ev.path = m[2];
        } else {
          const m = /^HTTP\/1\.[01] (\d{3})/.exec(first);
          if (!m) return this.broke(out, Buffer.concat([raw, data]));
          ev.status = Number(m[1]);
          ev.interim = ev.status >= 100 && ev.status < 200;
          if (ev.status === 204 || ev.status === 304 || ev.interim) body = "none";
          else if (!("content-length" in headers) && !/chunked/i.test(headers["transfer-encoding"] ?? "")) body = "close";
        }
        if (body !== "close") {
          if (/chunked/i.test(headers["transfer-encoding"] ?? "")) body = "chunked";
          else if (Number(headers["content-length"]) > 0) body = "length";
          if (ev.status === 204 || ev.status === 304 || ev.interim) body = "none";
        }
        out.push(ev);
        const upgrade = /websocket/i.test(headers.upgrade ?? "") && (this.kind === "request" || ev.status === 101);
        if (body === "none") {
          out.push({ t: "end" });
          if (upgrade) this.state = "raw";
          continue;
        }
        this.state = body;
        if (body === "length") this.left = Number(headers["content-length"]);
        if (body === "chunked") this.chunk = { phase: "size", line: [], n: 0 };
        continue;
      }
      if (this.state === "length") {
        const take = Math.min(this.left, data.length);
        out.push({ t: "body", data: data.subarray(0, take) });
        this.left -= take;
        data = data.subarray(take);
        if (this.left === 0) {
          out.push({ t: "end" });
          this.state = "head";
        }
        continue;
      }
      if (this.state === "close") {
        out.push({ t: "body", data });
        break;
      }
      // chunked
      const used = this.scanChunked(data);
      if (used.bad) return this.broke(out, data);
      out.push({ t: "body", data: data.subarray(0, used.used) });
      data = data.subarray(used.used);
      if (used.done) {
        out.push({ t: "end" });
        this.state = "head";
      }
    }
    return out;
  }

  /** The stream cannot be framed: from here every byte is handed back raw and nothing is observed. */
  broke(out, rest) {
    this.state = "raw";
    this.broken = true;
    out.push({ t: "raw", data: rest });
    return out;
  }

  /** The connection closed: a reply that ran to the end of the connection is complete. */
  finish() {
    if (this.state === "close") {
      this.state = "head";
      return [{ t: "end" }];
    }
    return [];
  }

  scanChunked(data) {
    const c = this.chunk;
    let i = 0;
    while (i < data.length) {
      if (c.phase === "data") {
        const take = Math.min(c.n, data.length - i);
        i += take;
        c.n -= take;
        if (c.n === 0) c.phase = "size";
        continue;
      }
      const nl = data.indexOf(10, i);
      if (nl < 0) {
        c.line.push(data.subarray(i));
        i = data.length;
        break;
      }
      c.line.push(data.subarray(i, nl));
      i = nl + 1;
      const line = Buffer.concat(c.line).toString("latin1").replace(/\r$/, "");
      c.line = [];
      if (c.phase === "trailer") {
        if (line === "") return { used: i, done: true };
        continue;
      }
      const token = line.split(";")[0].trim();
      if (!/^[0-9a-fA-F]+$/.test(token)) return { used: i, done: false, bad: true };
      const size = parseInt(token, 16);
      if (!Number.isSafeInteger(size + 2)) return { used: i, done: false, bad: true };
      if (size === 0) c.phase = "trailer";
      else {
        c.phase = "data";
        c.n = size + 2;
      }
    }
    return { used: i, done: false };
  }
}

/** The body of a whole message without chunk framing. `raw` is the bytes after the head. */
export function dechunk(raw) {
  const parts = [];
  let i = 0;
  while (i < raw.length) {
    const nl = raw.indexOf("\r\n", i);
    if (nl < 0) break;
    const token = raw.subarray(i, nl).toString("latin1").split(";")[0].trim();
    if (!/^[0-9a-fA-F]+$/.test(token)) break;
    const size = parseInt(token, 16);
    if (!Number.isSafeInteger(size + 2) || size === 0) break;
    parts.push(raw.subarray(nl + 2, nl + 2 + size));
    i = nl + 2 + size + 2;
  }
  return Buffer.concat(parts);
}
