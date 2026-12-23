/**
 * Who is at work, from the HR system's check-ins (Zoho People). Pure functions; nothing here writes or calls anything.
 * Unknown (person not in HR, no answer, or an old answer) is never "away": allocation then works as it did without attendance.
 */
import { nextWorkInstant, validWorkHours, workMinutesBetween, type WorkHours } from "./allocation.js";

/** One person's day as last read: `in` = checked in and not out (or on a break) at `at`. */
export interface PersonDay { in: boolean; at: string }
/** Keyed by lower-case email. */
export interface AttendanceSnapshot { people: Record<string, PersonDay> }
export type AttendanceMode = "trial" | "on";

/** An answer older than this is not used. */
export const STALE_MS = 10 * 60_000;
/** After opening, leads that waited overnight are shared evenly for this long, so the first person in does not get them all. */
export const MORNING_SHARE_MIN = 30;
/** Away this many office minutes = not back from lunch: their uncalled timed leads move on. */
export const GONE_MIN = 75;
/** A lead waiting this many office minutes for someone at work: the managers are told once. */
export const WAIT_ALERT_MIN = 30;
/** Someone last seen out, with no fresh answer for this many office minutes: taken as back (timers never stand still for long). */
export const UNSURE_MIN = 30;
/** A call this recent counts as at work, whatever the check-in says (someone forgot to check in). */
export const CALL_IS_WORK_MS = 30 * 60_000;

const blank = (v: unknown): boolean => { const s = String(v ?? "").trim(); return !s || s === "-" || s === "--" || /^null$/i.test(s); };
const pick = (o: Record<string, unknown>, ...keys: string[]): unknown => { for (const k of keys) if (k in o) return o[k]; return undefined; };

/**
 * Checked in now, from Zoho People's entries of one day; null when the answer is not an attendance answer (then: unknown).
 * An entry with an in and no out = at work; an open break = away; an empty day = has not come in.
 */
export function parseDayEntries(body: unknown): { in: boolean } | null {
  let v: unknown = body;
  for (let i = 0; i < 4 && v && typeof v === "object"; i++) {
    if (Array.isArray(v)) { v = v[0]; continue; }
    const o = v as Record<string, unknown>;
    if ("entries" in o || "firstIn" in o || "FirstIn" in o || "allowedToCheckIn" in o) break;
    const next = pick(o, "response", "result", "data");
    if (next === undefined) return null;
    v = next;
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (!("entries" in o || "firstIn" in o || "FirstIn" in o || "allowedToCheckIn" in o)) return null;
  const cameIn = !blank(pick(o, "firstIn", "FirstIn"));
  const list = o.entries;
  // Only clear evidence says "not in"; anything not understood is unknown.
  if (list === undefined || list === null) return cameIn || !("firstIn" in o || "FirstIn" in o) ? null : { in: false };
  if (!Array.isArray(list)) return null;
  if (!list.length) return cameIn ? null : { in: false };
  const entries = list.filter((e): e is Record<string, unknown> => !!e && typeof e === "object");
  const inOf = (e: Record<string, unknown>) => pick(e, "checkIn", "checkInTime", "CheckIn"), outOf = (e: Record<string, unknown>) => pick(e, "checkOut", "checkOutTime", "CheckOut");
  const known = entries.filter((e) => !blank(inOf(e)));
  if (!known.length) return null;
  const open = known.filter((e) => blank(outOf(e)));
  if (open.some((e) => !blank(e.breakId) || !blank(e.breakName))) return { in: false };
  return { in: open.length > 0 };
}

/** Opening instant of today's office day, or null when it is not an office day. */
export function openingToday(now: number, h: WorkHours): number | null {
  const IST = 330 * 60_000, day = Math.floor((now + IST) / 86_400_000) * 86_400_000;
  if (!h.days.includes(new Date(day).getUTCDay())) return null;
  return day + h.startHour * 3_600_000 - IST;
}
export type Phase = "before" | "morning" | "open" | "after";
/** Where now is in the office day. No valid office hours = always open. */
export function phaseOf(now: number, h?: WorkHours | null): Phase {
  if (!validWorkHours(h)) return "open";
  const open = openingToday(now, h);
  if (open === null || now < open) return "before";
  if (nextWorkInstant(now, h) !== now) return "after";
  return now < open + MORNING_SHARE_MIN * 60_000 ? "morning" : "open";
}
/** Office minutes between two times (plain minutes when no office hours are set). */
export const officeMinutes = (from: number, to: number, h?: WorkHours | null): number =>
  to <= from ? 0 : validWorkHours(h) ? workMinutesBetween(from, to, h) : (to - from) / 60_000;

/** Rep keys known to be away now. */
export function awayReps(reps: Array<{ key: string; email?: string }>, snap: AttendanceSnapshot | null, now: number, lastCall: Record<string, number>): Set<string> {
  const out = new Set<string>();
  for (const r of reps) {
    const p = r.email ? snap?.people[r.email.trim().toLowerCase()] : undefined;
    if (!p || p.in) continue;
    const at = Date.parse(p.at);
    if (!(now - at <= STALE_MS) || at > now + 60_000) continue;
    if (now - (lastCall[r.key] ?? 0) <= CALL_IS_WORK_MS) continue;
    out.add(r.key);
  }
  return out;
}
/** Rep keys known to be at work now (for a lead that comes in after closing). */
export function presentReps(reps: Array<{ key: string; email?: string }>, snap: AttendanceSnapshot | null, now: number): Set<string> {
  return new Set(reps.filter((r) => { const p = r.email ? snap?.people[r.email.trim().toLowerCase()] : undefined; return !!p?.in && now - Date.parse(p.at) <= STALE_MS; }).map((r) => r.key));
}
