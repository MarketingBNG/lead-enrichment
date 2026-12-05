/**
 * The lead's local time, worked out from the phone number, and whether now is a sensible time to call.
 * A hint only: a country or area code says where the number was issued, not where the person is today.
 * Pure (no UI), so tests can import it.
 */
import { AREA, COUNTRY, ZONES } from "./phoneZones";
import { parsePhone } from "./phone";

/** Calling hours in the lead's own time: 9 am to 6 pm, Monday to Friday. One place to change it. */
export const CALL_FROM_HOUR = 9;
export const CALL_UNTIL_HOUR = 18;

let tables: { area: Map<string, string[]>; country: Map<string, string[]> } | undefined;
function load() {
  if (tables) return tables;
  const read = (s: string) => new Map(s.split(" ").filter(Boolean).map((e) => {
    const [k, v] = e.split(":");
    return [k!, (v ?? "").split(".").map((i) => ZONES[Number(i)]).filter((z): z is string => !!z)] as [string, string[]];
  }));
  tables = { area: read(AREA), country: read(COUNTRY) };
  return tables;
}

const INDIA = /^(in|ind|india|bharat)$/i;
const NORTH_AMERICA = /^(us|usa|u\.s\.?|u\.s\.a\.?|united states|united states of america|america|canada)$/i;

/**
 * Time zones the number can be in (one, or a few when an area code spans zones). Empty = not known.
 * A number with a country code is read from the code. A bare number is only placed when `country` says India, the US or Canada:
 * a bare 10-digit number can be either an Indian mobile or a US number, and guessing would show a wrong time.
 */
export function zonesForPhone(rawPhone: string | null | undefined, country?: string | null): string[] {
  const p = rawPhone ? parsePhone(rawPhone) : null;
  if (!p) return [];
  const t = load();
  const d = p.digits;
  if (p.intl) {
    if (d.startsWith("1")) return d.length === 11 ? t.area.get(d.slice(1, 4)) ?? [] : [];
    for (const n of [1, 2, 3]) { const z = t.country.get(d.slice(0, n)); if (z) return z; }
    return [];
  }
  const c = (country ?? "").trim();
  const national = d.length === 11 && d.startsWith("0") ? d.slice(1) : d;
  if (INDIA.test(c)) return national.length === 10 ? ["Asia/Kolkata"] : [];
  if (NORTH_AMERICA.test(c)) return national.length === 10 && /^[2-9]/.test(national) ? t.area.get(national.slice(0, 3)) ?? [] : [];
  return [];
}

interface Clock { day: number; minutes: number; offset: number }
const DAY_INDEX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function clockIn(zone: string, now: Date): Clock | null {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
    const v = (k: string) => parts.find((x) => x.type === k)?.value ?? "";
    const hour = Number(v("hour")) % 24, minute = Number(v("minute"));
    const day = DAY_INDEX[v("weekday")];
    if (day === undefined || Number.isNaN(hour) || Number.isNaN(minute)) return null;
    const asUtc = Date.UTC(Number(v("year")), Number(v("month")) - 1, Number(v("day")), hour, minute);
    return { day, minutes: hour * 60 + minute, offset: Math.round((asUtc - now.getTime()) / 60_000) };
  } catch { return null; } // a zone this browser does not know
}

const DAY_NAME = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
function timeText(c: Clock): string {
  const h = Math.floor(c.minutes / 60), m = c.minutes % 60;
  return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`;
}
const clockText = (c: Clock): string => `${DAY_NAME[c.day]} ${timeText(c)}`;

export interface LocalTime {
  /** "Tue 9:42 am", or "Tue 9:42 am to 10:42 am" when the area code spans time zones. */
  text: string;
  /** Inside calling hours in every zone the number can be in. */
  ok: boolean;
  /** Why not, in a few words. Empty when ok. */
  why: string;
  /** More than one possible clock. */
  spans: boolean;
}

/** The local time for those zones at `now`, and whether it is inside calling hours. Null when no zone is known. */
export function localTimeOf(zones: string[], now: Date): LocalTime | null {
  const seen = new Map<number, Clock>();
  for (const z of zones) { const c = clockIn(z, now); if (c && !seen.has(c.offset)) seen.set(c.offset, c); }
  const clocks = [...seen.values()].sort((a, b) => a.offset - b.offset);
  if (!clocks.length) return null;
  const first = clocks[0]!, last = clocks[clocks.length - 1]!;
  const from = CALL_FROM_HOUR * 60, until = CALL_UNTIL_HOUR * 60;
  const weekend = clocks.some((c) => c.day === 0 || c.day === 6);
  const early = clocks.some((c) => c.minutes < from), late = clocks.some((c) => c.minutes >= until);
  const ok = !weekend && !early && !late;
  const hour = (h: number) => `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? "am" : "pm"}`;
  const why = ok ? "" : weekend ? "weekend there" : early && late ? "outside calling hours" : early ? `before ${hour(CALL_FROM_HOUR)} there` : `after ${hour(CALL_UNTIL_HOUR)} there`;
  // The day is named once when both ends fall on the same day: "Tue 8:30 am to 9:30 am".
  const text = clocks.length === 1 ? clockText(first) : `${clockText(first)} to ${first.day === last.day ? timeText(last) : clockText(last)}`;
  return { text, ok, why, spans: clocks.length > 1 };
}
