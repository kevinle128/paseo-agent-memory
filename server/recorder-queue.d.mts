export interface QueueRow {
  seq: number;
  t: number;
  kind: string;
  ex?: string;
  tool?: "claude" | "codex" | "agy";
  host?: string;
  agent?: string | null;
  pid?: number | null;
  login?: string | null;
  account?: string | null;
  status?: number;
  dir?: "c2s" | "s2c";
  hidden?: boolean;
  retry?: boolean;
  truncated?: boolean;
  raw?: string;
  req?: string;
  res?: string;
  [key: string]: unknown;
}
export function openQueue(dir: string, options?: { segmentBytes?: number; faultFile?: string }): { append(row: Record<string, unknown>): number; probe(): void; close(): void };
export function readQueue(dir: string, afterSeq: number, limit: number, log?: (line: string) => void): { rows: QueueRow[]; stalled: { file: string; error: string } | null };
export function lastSeq(dir: string): number | null;
export function pruneBelow(dir: string, seq: number): number;
