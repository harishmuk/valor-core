const UNITS: Record<string, number> = { s: 1e3, m: 60e3, h: 3600e3, d: 86400e3, w: 7 * 86400e3 };

/** Parses "30m", "2h", "14d", "1h30m" into milliseconds. Numbers are taken as milliseconds. */
export function ms(d: string | number | undefined, fallback?: number): number {
  if (d == null || d === "") {
    if (fallback == null) throw new Error("duration required");
    return fallback;
  }
  if (typeof d === "number") return d;
  let total = 0;
  const re = /(\d+(?:\.\d+)?)\s*([smhdw])/g;
  let m: RegExpExecArray | null;
  let matched = "";
  while ((m = re.exec(d))) {
    total += Number(m[1]) * UNITS[m[2]];
    matched += m[0];
  }
  if (!matched || matched.replace(/\s/g, "") !== d.replace(/\s/g, "")) throw new Error(`bad duration: ${d}`);
  return total;
}
