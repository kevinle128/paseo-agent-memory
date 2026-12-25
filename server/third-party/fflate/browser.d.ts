/** Types of the part of `browser.js` (fflate) that the plugin uses. */
export function zipSync(
  data: Record<string, [Uint8Array, { os: number; attrs: number }]>,
  options: { level: 6; mtime: Date },
): Uint8Array;
