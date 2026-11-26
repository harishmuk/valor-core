import { createHash, randomBytes } from "node:crypto";

/** Time-ordered id with a prefix, e.g. T-01JD3K... for tasks. */
export function newId(prefix: string, now = Date.now()): string {
  const t = now.toString(36).toUpperCase().padStart(9, "0");
  const r = randomBytes(5).toString("hex").toUpperCase();
  return `${prefix}-${t}${r}`;
}

/** OpenTelemetry-format ids: 16-byte trace id, 8-byte span id, lowercase hex. */
export const newTraceId = () => randomBytes(16).toString("hex");
export const newSpanId = () => randomBytes(8).toString("hex");

/** Unguessable token for per-task reply addresses and go-ahead fencing. */
export const newToken = (bytes = 6) => randomBytes(bytes).toString("base64url").replace(/[-_]/g, "x").toLowerCase();

export function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Deterministic number in [0,1) from a string, used for sampling such as the 1-in-10 re-check. */
export function unitHash(s: string): number {
  return parseInt(sha256(s).slice(0, 8), 16) / 0x100000000;
}
