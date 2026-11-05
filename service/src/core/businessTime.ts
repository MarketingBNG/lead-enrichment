import type { SlaConfig } from "../config/schema.js";

const DAY_MS = 86_400_000;
const WD: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const fmtCache = new Map<string, Intl.DateTimeFormat>();

export type BusinessCalendar = Pick<SlaConfig, "timezone" | "businessDays">;

/** Day of week (0 = Sunday) of an instant in the given IANA timezone. */
export function weekdayIn(d: Date, timezone: string): number {
  let f = fmtCache.get(timezone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: timezone, weekday: "short" });
    fmtCache.set(timezone, f);
  }
  return WD[f.format(d)] ?? 0;
}

export function isBusinessDay(d: Date, sla: BusinessCalendar): boolean {
  return sla.businessDays.includes(weekdayIn(d, sla.timezone));
}

/**
 * Adds N business days in sla.timezone, keeping the time of day. Steps whole
 * 24h days (exact for zones without DST such as Asia/Kolkata). N <= 0 returns `from`.
 */
export function addBusinessDays(from: Date, days: number, sla: BusinessCalendar): Date {
  if (sla.businessDays.length === 0) throw new Error("sla.businessDays is empty");
  let t = from.getTime();
  let left = Math.max(0, Math.ceil(days));
  while (left > 0) {
    t += DAY_MS;
    if (isBusinessDay(new Date(t), sla)) left--;
  }
  return new Date(t);
}

export function addHours(from: Date, h: number): Date {
  return new Date(from.getTime() + h * 3_600_000);
}

export function hoursBetween(a: Date, b: Date): number {
  return (b.getTime() - a.getTime()) / 3_600_000;
}

const ymdCache = new Map<string, Intl.DateTimeFormat>();
function ymdFmt(timezone: string): Intl.DateTimeFormat {
  let f = ymdCache.get(timezone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" });
    ymdCache.set(timezone, f);
  }
  return f;
}

/** Calendar date (YYYY-MM-DD) of an instant in the given IANA timezone. */
export function localDateIn(d: Date, timezone: string): string {
  const parts = ymdFmt(timezone).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** Offset (minutes, east positive) of `timezone` at instant `d`. */
export function tzOffsetMinutes(d: Date, timezone: string): number {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return Math.round((asUtc - Math.floor(d.getTime() / 1000) * 1000) / 60_000);
}

/** End (23:59:59 local, whole seconds so it round-trips through Zoho datetimes) of calendar date `ymd` in `timezone`. */
export function endOfLocalDay(ymd: string, timezone: string): Date {
  const [y, m, dd] = ymd.split("-").map(Number) as [number, number, number];
  const utcGuess = Date.UTC(y, m - 1, dd, 23, 59, 59, 0);
  const off = tzOffsetMinutes(new Date(utcGuess), timezone);
  return new Date(utcGuess - off * 60_000);
}
