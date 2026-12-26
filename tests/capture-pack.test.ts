import { randomBytes } from "node:crypto";
import { brotliDecompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { keepBases, packRow, type Base } from "../server/capture-pack";
import { redactRow } from "../server/capture-redact";
import type { PackedRow } from "../server/capture-uploader";
import { readQueue } from "../server/queue-reader";
import { setup } from "./support/capture-harness";

const text = (bytes: number) => randomBytes(bytes).toString("hex").slice(0, bytes);
const request = (messages: string[]) => Buffer.from(`POST /v1/messages HTTP/1.1\r\nx-id: ${text(12)}\r\n\r\n${JSON.stringify({ messages })}`);
const rowOf = (seq: number, bytes: Buffer) => ({ seq, kind: "req", host: "api.anthropic.com", raw: bytes.toString("base64"), agent: "ag1" });
const rebuilt = (p: NonNullable<ReturnType<typeof packRow>>["pack"], base?: Base) => {
  const fresh = brotliDecompressSync(Buffer.from(p.data, "base64"));
  let at = 0;
  const out = p.ops.flatMap(([n, b, len]) => [fresh.subarray(at, (at += n)), base!.bytes.subarray(b, b + len)]);
  return Buffer.concat([...out, fresh.subarray(at)]);
};

describe("packing a row", () => {
  it("gives the exact bytes back for any mix of kept, moved, changed and new parts", () => {
    for (let round = 0; round < 60; round++) {
      const old = Array.from({ length: 12 }, () => randomBytes(1 + Math.floor(Math.random() * 3000)));
      const next = [...old].sort(() => Math.random() - 0.5).slice(0, 9).flatMap((b) => (Math.random() < 0.3 ? [b.subarray(3), randomBytes(50)] : [b]));
      const x = Buffer.concat([Buffer.alloc(3000 + round, "ab"), ...next]);
      const base = packRow(rowOf(1, Buffer.concat([Buffer.alloc(3100, "ab"), ...old])), [])!.base;
      const made = packRow(rowOf(2, x), [{ ...base, group: packRow(rowOf(2, x), [])!.base.group }])!;
      expect(rebuilt(made.pack, base).equals(x)).toBe(true);
      expect(JSON.stringify({ ...made.pack.row, raw: x.toString("base64") })).toBe(JSON.stringify(rowOf(2, x)));
    }
  });

  it("sends of a longer conversation about what is new in it, and copies from the row that shares the most", () => {
    const talk = [text(40_000), text(40_000)];
    const first = packRow(rowOf(1, request(talk)), [])!.base;
    const other = packRow(rowOf(2, request([text(40_000), talk[1]!])), [first])!.base;
    const made = packRow(rowOf(3, request([...talk, text(2_000)])), [first, other])!;
    expect(made.pack.base).toBe(1);
    expect(JSON.stringify(made.pack).length).toBeLessThan(3_000);
  });

  it("leaves small rows, rows without a body and text that is no exact base64 alone", () => {
    expect(packRow(rowOf(1, Buffer.from("short")), [])).toBeNull();
    expect(packRow({ seq: 1, kind: "open" }, [])).toBeNull();
    expect(packRow({ seq: 1, kind: "req", raw: `${"QUJD".repeat(3000)}\n` }, [])).toBeNull();
  });

  it("keeps the newest rows of each kind and a bounded number of bytes", () => {
    const b = (seq: number, group: string, bytes = 10): Base => ({ seq, group, bytes: Buffer.alloc(bytes), anchors: new Map() });
    const many = Array.from({ length: 140 }, (_, i) => b(i, i % 2 ? "a" : "b"));
    expect(keepBases([], many).map((x) => x.seq)).toEqual(many.slice(12).map((x) => x.seq));
    expect(keepBases([b(1, "a", 40 << 20)], [b(2, "b", 40 << 20)]).map((x) => x.seq)).toEqual([2]);
  });
});

describe("many conversations at once", () => {
  it("keeps the last request of each, so that none goes up whole a second time", () => {
    const talks = Array.from({ length: 60 }, () => [text(20_000)]);
    let bases: Base[] = [];
    let seq = 0;
    for (let round = 0; round < 3; round++) {
      for (const said of talks) {
        said.push(text(300));
        const made = packRow(rowOf(++seq, request(said)), bases)!;
        if (round > 0) expect(JSON.stringify(made.pack).length).toBeLessThan(1_500);
        bases = keepBases(bases, [made.base]);
      }
    }
    expect(bases.map((b) => b.seq)).toEqual(Array.from({ length: 60 }, (_, i) => 121 + i));
  });
});

describe("upload of a conversation", () => {
  /** `turns` requests, each with the whole conversation so far, as a coding tool sends them. */
  const talk = (h: ReturnType<typeof setup>, turns: number, said: string[]) => {
    for (let i = 0; i < turns; i++) {
      said.push(text(6_000));
      h.queue.append({ kind: "req", ex: `m${said.length}`, tool: "claude", host: "api.anthropic.com", agent: "ag1", pid: null, raw: request(said).toString("base64") });
    }
  };
  const packedOf = (h: ReturnType<typeof setup>) => h.core.wire.flatMap((b) => b.rows).filter((r) => (r as PackedRow).pack);
  const expectAllStored = (h: ReturnType<typeof setup>) => {
    const want = readQueue(h.recorderData, 0, 1_000).rows.map((r) => redactRow(r));
    const have = [...h.core.whole.values()].sort((a, b) => Number(a.seq) - Number(b.seq)).map(({ d: _, ...r }) => r);
    expect(have).toEqual(want);
  };

  it("sends each part of it once, and Core holds every request whole", async () => {
    const h = setup();
    h.core.packs = true;
    const up = h.make();
    const said: string[] = [];
    talk(h, 1, said);
    await up.tick();
    const before = h.core.wireSizes.reduce((a, b) => a + b, 0);
    talk(h, 40, said);
    await up.tick();
    expectAllStored(h);
    // 40 requests of up to 246 KB hold 240 KB of new text, which is hex: half of it on the wire.
    expect(h.core.wireSizes.reduce((a, b) => a + b, 0) - before).toBeLessThan(200_000);
  });

  it("sends whole rows to a Core that does not say it takes packed ones", async () => {
    const h = setup();
    const up = h.make();
    const said: string[] = [];
    talk(h, 1, said);
    await up.tick();
    talk(h, 5, said);
    await up.tick();
    expect(packedOf(h)).toEqual([]);
    expectAllStored(h);
  });

  it.each([
    ["no longer has the row that the copies come from", (h: ReturnType<typeof setup>) => void (h.core.forgets = true)],
    ["is an older one again", (h: ReturnType<typeof setup>) => void (h.core.packs = false)],
  ])("loses nothing when Core %s", async (_, change) => {
    const h = setup();
    h.core.packs = true;
    const up = h.make();
    const said: string[] = [];
    talk(h, 3, said);
    await up.tick();
    change(h);
    // Large enough that a packed row goes as parts too.
    said.push(text(200_000));
    talk(h, 4, said);
    for (let i = 0; i < 12; i++) {
      h.clock.now += 120_000;
      await up.tick();
    }
    expect(packedOf(h).length + h.core.partCalls.length).toBeGreaterThan(0);
    expect(h.logs.some((l) => l.includes("refused packed rows"))).toBe(true);
    expect(h.logs.filter((l) => l.includes("refuses row"))).toEqual([]);
    expectAllStored(h);
  });
});
