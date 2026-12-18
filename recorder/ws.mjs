// WebSocket frame reader (RFC 6455) with permessage-deflate (RFC 7692). It only observes: the raw bytes of every frame
// are returned unchanged, so a caller can forward them as they came. Next to each frame it returns the rows to record:
// a whole decoded message, or the raw frames of a message that could not be decoded.
import zlib from "node:zlib";

const TAIL = Buffer.from([0, 0, 0xff, 0xff]);
const EMPTY = Buffer.alloc(0);
const WINDOW = 32 * 1024;

export class WsDecoder {
  /**
   * @param {{deflate?: boolean, noTakeover?: boolean}} [opts] deflate: permessage-deflate was negotiated.
   * noTakeover: this direction resets its deflate context for every message (the matching *_no_context_takeover parameter).
   */
  constructor(opts = {}) {
    this.buf = EMPTY;
    this.deflate = !!opts.deflate;
    this.noTakeover = !!opts.noTakeover;
    this.inf = null;
    // The last 32 KiB this direction decoded: the window a new deflate stream starts from under context takeover.
    this.window = EMPTY;
    // With context takeover one message that cannot be inflated breaks the context for every later compressed message.
    this.broken = false;
    this.frames = [];
    this.comp = false;
    this.op = 0;
  }

  async inflate(payload) {
    if (!this.inf || this.noTakeover) {
      // A deflate stream that a final block ended goes on in a new stream over the same window (RFC 7692 7.2.3.3).
      this.inf = this.window.length ? zlib.createInflateRaw({ dictionary: this.window }) : zlib.createInflateRaw();
    }
    const inf = this.inf;
    const input = Buffer.concat([payload, TAIL]);
    const before = inf.bytesWritten;
    const out = [];
    const on = (d) => out.push(d);
    let fail;
    await new Promise((ok, bad) => {
      fail = bad;
      inf.on("data", on);
      inf.on("error", fail);
      try {
        inf.write(input, (e) => e && bad(e));
        inf.flush(zlib.constants.Z_SYNC_FLUSH, ok);
      } catch (e) {
        bad(e);
      }
    }).finally(() => {
      inf.off("data", on);
      inf.off("error", fail);
      if (this.noTakeover) inf.close();
    });
    const data = Buffer.concat(out);
    const left = input.length - (inf.bytesWritten - before);
    if (left > 0) {
      // The stream ended inside this message: anything past the end other than the flush tail cannot be read.
      if (!this.noTakeover) inf.close();
      this.inf = null;
      // Past the end may also stand an empty stored block with BFINAL unset: its header byte, then the tail as its
      // LEN and NLEN (RFC 7692 7.2.3.3).
      const rest = input.subarray(input.length - left);
      if (left > TAIL.length && !(left === TAIL.length + 1 && rest[0] === 0)) throw new Error("data after the end of the deflate stream");
    }
    if (!this.noTakeover) {
      const all = this.window.length ? Buffer.concat([this.window, data]) : data;
      this.window = all.length > WINDOW ? Buffer.from(all.subarray(all.length - WINDOW)) : all;
    }
    return data;
  }

  /**
   * @returns {Promise<{raw: Buffer, rows: ({op: number, data: Buffer} | {raw: Buffer, undecoded: true})[], late?: boolean, failed?: boolean}[]>}
   * `rows` is empty for a frame inside an unfinished message and for ping and pong; `late` marks the last frame of a message
   * that came in several frames; `failed` marks a compressed message that could not be inflated (later messages
   * skipped because of it are written raw without it).
   */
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
      let payload = b.subarray(off, off + len);
      if (masked) {
        const key = b.subarray(off - 4, off);
        const plain = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) plain[i] = payload[i] ^ key[i & 3];
        payload = plain;
      }
      this.buf = b.subarray(off + len);
      if (op >= 8) {
        res.push({ raw, rows: op === 8 ? [{ op, data: payload }] : [] });
        continue;
      }
      if (op !== 0) {
        this.frames = [];
        this.comp = rsv1;
        this.op = op;
      }
      this.frames.push({ raw, payload });
      if (!fin) {
        res.push({ raw, rows: [] });
        continue;
      }
      const frames = this.frames;
      this.frames = [];
      const full = frames.length === 1 ? frames[0].payload : Buffer.concat(frames.map((f) => f.payload));
      const late = frames.length > 1;
      if (!this.comp) {
        res.push({ raw, rows: [{ op: this.op, data: full }], late });
        continue;
      }
      let data = null;
      let failed = false;
      if (this.deflate && !this.broken) {
        try {
          data = await this.inflate(full);
        } catch {
          failed = true;
          this.inf = null;
          if (!this.noTakeover) this.broken = true;
        }
      }
      if (data) res.push({ raw, rows: [{ op: this.op, data }], late });
      else res.push({ raw, rows: frames.map((f) => ({ raw: f.raw, undecoded: true })), late, failed });
    }
    return res;
  }
}
