// WebSocket frame reader (RFC 6455) with permessage-deflate (RFC 7692). It only observes: the raw bytes of every frame
// are returned unchanged, so a caller can forward them as they came.
import zlib from "node:zlib";

const TAIL = Buffer.from([0, 0, 0xff, 0xff]);
const EMPTY = Buffer.alloc(0);

export class WsDecoder {
  /** @param {boolean} noTakeover server_no_context_takeover was negotiated. @param {{inflate?: boolean}} [opts] */
  constructor(noTakeover, opts = {}) {
    this.buf = EMPTY;
    this.noTakeover = noTakeover;
    this.canInflate = opts.inflate !== false;
    this.inf = null;
    this.frags = [];
    this.comp = false;
    this.op = 0;
  }

  async inflate(payload) {
    if (!this.inf || this.noTakeover) {
      this.inf = zlib.createInflateRaw();
      this.inf.on("error", () => {
        this.inf = null;
      });
    }
    const inf = this.inf;
    const out = [];
    const on = (d) => out.push(d);
    inf.on("data", on);
    try {
      await new Promise((ok, bad) => {
        inf.write(Buffer.concat([payload, TAIL]), (e) => e && bad(e));
        inf.flush(zlib.constants.Z_SYNC_FLUSH, ok);
      });
    } finally {
      inf.off("data", on);
    }
    return Buffer.concat(out);
  }

  /** @returns {Promise<{raw: Buffer, text: string | null, fragment?: boolean, late?: boolean}[]>} */
  async feed(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const res = [];
    for (;;) {
      const b = this.buf;
      if (b.length < 2) break;
      const fin = !!(b[0] & 0x80);
      const rsv1 = !!(b[0] & 0x40);
      const op = b[0] & 0xf;
      const masked = !!(b[1] & 0x80);
      let len = b[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (b.length < 4) break;
        len = b.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (b.length < 10) break;
        len = Number(b.readBigUInt64BE(2));
        off = 10;
      }
      if (masked) off += 4;
      if (b.length < off + len) break;
      const raw = b.subarray(0, off + len);
      const payload = b.subarray(off, off + len);
      this.buf = b.subarray(off + len);
      if (op >= 8) {
        res.push({ raw, text: null });
        continue;
      }
      if (op !== 0) {
        this.frags = [];
        this.comp = rsv1;
        this.op = op;
      }
      this.frags.push(payload);
      if (!fin) {
        res.push({ raw, text: null, fragment: true });
        continue;
      }
      const single = this.frags.length === 1;
      const full = Buffer.concat(this.frags);
      this.frags = [];
      let text = null;
      if (this.op === 1 && !masked && (!this.comp || this.canInflate)) {
        try {
          text = (this.comp ? await this.inflate(full) : full).toString();
        } catch {
          text = null;
        }
      }
      // A message that came in several frames is reported on its last frame only: the earlier frames are already forwarded.
      res.push({ raw, text, late: !single });
    }
    return res;
  }
}
