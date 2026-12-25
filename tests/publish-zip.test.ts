import { unzipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PublishPayloadFile } from "../server/publish-local";
import { publishZip } from "../server/publish-zip";

const text = (path: string, content: string, executable = false): PublishPayloadFile => ({ path, content, encoding: "utf-8", is_executable: executable });

const FILES: PublishPayloadFile[] = [
  text("plugin.json", '{"name":"pack"}'),
  text("bin/run.sh", "#!/bin/sh\n", true),
  text("docs/hướng-dẫn.md", "# Hướng dẫn\n"),
  text("a/b/c/deep.txt", "deep"),
  text("empty.txt", ""),
  { path: "logo.bin", content: Buffer.from([0, 255, 1, 254]).toString("base64"), encoding: "base64", is_executable: false },
];

/** The Unix mode of every entry, from the central directory: that is where a zip keeps it. */
function modes(zip: Uint8Array): Record<string, number> {
  const bytes = Buffer.from(zip);
  const found: Record<string, number> = {};
  for (let at = bytes.indexOf("PK\u0001\u0002"); at >= 0; at = bytes.indexOf("PK\u0001\u0002", at + 4)) {
    const name = bytes.toString("utf8", at + 46, at + 46 + bytes.readUInt16LE(at + 28));
    // 3 is Unix: a reader takes the mode only from an entry made there.
    expect(bytes.readUInt8(at + 5), name).toBe(3);
    found[name] = (bytes.readUInt32LE(at + 38) >>> 16) & 0o777;
  }
  return found;
}

afterEach(() => vi.useRealTimers());

describe("the zip of a plugin package", () => {
  it("holds the same paths, bytes and executable bits as the package", () => {
    const zip = publishZip(FILES);
    const read = unzipSync(zip);
    expect(Object.fromEntries(Object.entries(read).map(([path, bytes]) => [path, Buffer.from(bytes).toString("base64")]))).toEqual(
      Object.fromEntries(FILES.map((file) => [file.path, Buffer.from(file.content, file.encoding === "base64" ? "base64" : "utf8").toString("base64")])),
    );
    expect(modes(zip)).toEqual(Object.fromEntries(FILES.map((file) => [file.path, file.is_executable ? 0o755 : 0o644])));
  });

  it("is the same bytes on a later day and in another file order, so a new try continues the same upload", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-01T10:00:00Z"));
    const first = publishZip(FILES);
    vi.setSystemTime(new Date("2027-08-20T23:30:00Z"));
    expect(Buffer.from(publishZip([...FILES].reverse())).equals(Buffer.from(first))).toBe(true);
  });
});
