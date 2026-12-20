import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { setup } from "./support/capture-harness";

/**
 * A plugin of the tagged version 0.7.3 runs on the files this version wrote, and this version runs again after it. The old
 * uploader is the tag's own code (`git archive`); the test is skipped where the tag is not in the clone.
 */
const tag = "v0.7.3";
const hasTag = (() => {
  try {
    execFileSync("git", ["rev-parse", "-q", "--verify", `refs/tags/${tag}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const cleanup: string[] = [];
afterAll(() => {
  for (const d of cleanup) rmSync(d, { recursive: true, force: true });
});

describe.skipIf(!hasTag)(`a downgrade to ${tag} and an upgrade again`, () => {
  it("loses and doubles nothing: a pending gap, a turn end that Core has not got, and a queue that is half uploaded", async () => {
    const old = mkdtempSync(join(tmpdir(), "pam-old-"));
    cleanup.push(old);
    execFileSync("tar", ["-x", "-C", old], { input: execFileSync("git", ["archive", tag, "server", "shared"], { maxBuffer: 64 * 1024 * 1024 }) });
    symlinkSync(join(process.cwd(), "node_modules"), join(old, "node_modules"));
    const oldCode = (await import(join(old, "server/capture-uploader.ts"))) as typeof import("../server/capture-uploader");

    const h = setup({ segmentBytes: 600, batchRows: 1 });
    for (let i = 0; i < 15; i++) h.exchange(`ag${i}`);
    const dir = join(h.recorderData, "queue");
    const files = (await import("node:fs")).readdirSync(dir).filter((f) => f.startsWith("seg-")).sort();
    const seg = join(dir, files[1]!);
    renameSync(seg, `${seg}.away`);
    mkdirSync(seg);
    // This version: the rows behind the unreadable segment go up ahead of the hole, Core processes past it, and a turn end waits.
    const first = h.make();
    for (let i = 0; i < 6; i++) {
      await first.tick();
      h.clock.now += 70_000;
    }
    expect(first.status().pendingGaps).toBe(1);
    await first.noteTurnEnd({ tool: "claude", session: "ag1", agent: "ag1" });
    expect(first.status().pendingMarks).toBe(1);
    rmSync(seg, { recursive: true });
    renameSync(`${seg}.away`, seg);

    // The tagged version on the same folders. It takes the cursor field as where Core holds every row, so it sends from the gap.
    const older = oldCode.createCaptureUploader({ dir: h.dir, queueDir: h.recorderData, post: (b) => h.core.post(b), postPart: (p) => h.core.postPart(p), injections: { list: async () => [] }, now: () => h.clock.now, settleMs: 0, log: () => undefined });
    await older.start();
    for (let i = 0; i < 10 && older.status().cursor < 45; i++) await older.tick();
    expect(older.status().cursor).toBe(45);
    expect(h.core.stream(first.status().streamId).gaps).toEqual([]);

    // This version again: it reads what the old one wrote, and the turn end the journal kept goes up.
    const again = h.make();
    await again.start();
    await again.tick();
    expect(again.status()).toMatchObject({ cursor: 45, pendingMarks: 0, streamId: first.status().streamId });
    expect(h.core.marks).toHaveLength(1);
    expect(h.core.held()).toEqual(Array.from({ length: 45 }, (_, i) => i + 1));
    // Each number was stored once, though the rows behind the hole went up twice.
    expect(h.core.rows.get(first.status().streamId)).toHaveLength(45);
  });
});
