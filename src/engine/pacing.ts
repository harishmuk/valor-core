import type { PacingDef } from "../workspace/schema.js";

/** UTC offset in ms of `tz` at instant `d`. */
function offset(d: Date, tz: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(d)
      .map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return asUtc - Math.floor(d.getTime() / 1000) * 1000;
}

/** The instant at local date `ymd` and time `hm` in `tz`. */
export function zoned(ymd: string, hm: string, tz: string): Date {
  const [y, m, d] = ymd.split("-").map(Number);
  const [h, mi] = hm.split(":").map(Number);
  const guess = Date.UTC(y, m - 1, d, h, mi);
  const o1 = offset(new Date(guess), tz);
  const o2 = offset(new Date(guess - o1), tz);
  return new Date(guess - o2);
}

export function localDay(d: Date, tz: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

function addDays(ymd: string, n: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

export interface Slot {
  from: Date;
  to: Date;
  day: string;
}

/**
 * The next slot in which a paced go-ahead may be released: under the daily cap for its key,
 * inside an allowed window in the recipient's time zone, outside freeze dates.
 */
export function nextSlot(p: PacingDef, tz: string, now: Date, used: (day: string) => number, maxDays = 120): Slot | null {
  let day = localDay(now, tz);
  for (let i = 0; i < maxDays; i++, day = addDays(day, 1)) {
    if (p.freeze.some((f) => day >= f.from && day <= f.to)) continue;
    if (typeof p.daily_cap === "number" && used(day) >= p.daily_cap) continue;
    const dow = new Date(day + "T12:00:00Z").getUTCDay();
    const windows = p.windows.length ? p.windows.filter((w) => w.days.includes(dow)) : [{ from: "00:00", to: "24:00" }];
    for (const w of windows.sort((a, b) => a.from.localeCompare(b.from))) {
      const start = zoned(day, w.from, tz);
      const end = w.to === "24:00" ? zoned(addDays(day, 1), "00:00", tz) : zoned(day, w.to, tz);
      const from = start > now ? start : now;
      if (from < end) return { from, to: end, day };
    }
  }
  return null;
}
