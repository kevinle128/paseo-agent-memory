import { decodePayload, type PublishPayloadFile } from "./publish-local";
import { zipSync } from "./third-party/fflate/browser.js";

/**
 * A package as one zip, with its paths at the root and the executable bit in the Unix mode of each entry. The time
 * and the order of the entries are fixed: the upload id comes from these bytes, so the same package must give the
 * same zip on a later try.
 */
export function publishZip(files: readonly PublishPayloadFile[]): Uint8Array {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const entries = Object.fromEntries(
    sorted.map((file): [string, [Uint8Array, { os: number; attrs: number }]] => {
      const mode = file.is_executable ? 0o100755 : 0o100644;
      return [file.path, [decodePayload(file), { os: 3, attrs: (mode << 16) >>> 0 }]];
    }),
  );
  return zipSync(entries, { level: 6, mtime: new Date(1980, 0, 1) });
}
