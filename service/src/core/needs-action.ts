import { bookedState, type BookedCall, type BookedState } from "./booked-call.js";
import { followUpDue } from "./lead-form.js";
import { rawStatusesFor, statusGroup } from "./status-groups.js";

/**
 * Leads a rep must act on now. Untouched: always (red after 1 day). Not Reachable: no contact for 2 days. Follow-up: no contact for 7 days.
 * A call booked in the CRM comes before all of these: the lead waits until its day, then is due, and is late when nobody called.
 * coldAfterDays: a Not Reachable or Follow-up lead with nothing on it for this long (added, last contact, last call and its follow-up
 * task date all older) is "cold": it leaves Needs action and Today for the Cold backlog view. Untouched leads are never cold.
 */
export const ACTION_RULES = { untouchedRedDays: 1, notReachableDays: 2, followUpDays: 7, coldAfterDays: 90 } as const;

/** update_status = Zoho still says Untouched Lead although the lead was called: the rep should update the status in Zoho. */
/** booked_call = a call booked in the CRM is due today, or its time passed and nobody called (`booked`). */
export type ActionKind = "untouched" | "cnr" | "followup" | "update_status" | "booked_call";
export interface NeedsAction {
  kind: ActionKind;
  /** Whole days the lead has waited (since it was added for Untouched, since the last contact otherwise). Null when no date is known. */
  days: number | null;
  /** Red: Untouched for 1+ day, or a booked call nobody made. */
  urgent: boolean;
  /** When the wait started; the tab lists the oldest first. */
  sinceAt: string | null;
  /** Not Reachable / Follow-up with nothing on it for ACTION_RULES.coldAfterDays: shown in the Cold backlog, not in Needs action. */
  cold?: true;
  /** booked_call only: when the call is booked for, and whether it is due or missed. */
  booked?: BookedState;
}

const DAY = 86_400_000;

/**
 * The CRM's "last activity" time as a contact time, or undefined when it only marks call bookkeeping: Zoho moves a lead's
 * Last_Activity_Time when any call on it is logged or edited (a missed call from the lead logged, an old call's result filled in).
 * callsChangedAt = the newest time a call on the lead was logged or edited. Real calls are counted from their own start times.
 */
export function contactActivityAt(lastActivityAt: string | null | undefined, callsChangedAt: string | null | undefined): string | undefined {
  if (!lastActivityAt) return undefined;
  const a = Date.parse(lastActivityAt), c = callsChangedAt ? Date.parse(callsChangedAt) : NaN;
  return Number.isFinite(a) && Number.isFinite(c) && Math.abs(a - c) <= 2 * 60_000 ? undefined : lastActivityAt;
}
const ts = (s?: string | null): number | null => { const n = s ? Date.parse(s) : NaN; return Number.isFinite(n) ? n : null; };

/** Leads being progressed (semi-qualified, qualified...) need action only for a booked call. */
export const bookedOnlyStatuses = (): string[] => rawStatusesFor("progressing");
/** The CRM words of the groups Needs action works on (untouched, unreachable, follow-up). */
export const actionStatuses = (): string[] => [...rawStatusesFor("untouched"), ...rawStatusesFor("unreachable"), ...rawStatusesFor("followup")];

/** IST calendar day "YYYY-MM-DD". */
const istDay = (t: number) => new Date(t + 5.5 * 3_600_000).toISOString().slice(0, 10);

/**
 * calledAt: the last call on the lead (Zoho Calls or Sales OS), when there is one.
 * followUpAt: earliest due date of the lead's open Zoho Tasks (yyyy-MM-dd, "0000-00-00" = task with no date; null = no open task;
 * undefined = not known). A Follow-up lead with a task is due when that date has come (India day); otherwise the 7-day rule applies.
 * bookedCalls: calls booked in the CRM (core/booked-call.ts). An open one decides on its own, whatever the open tasks say.
 */
export function needsAction(l: { status?: string | null; createdAt?: string | null; modifiedAt?: string | null; /** The last change by anyone but Sales OS's own data push; used instead of modifiedAt. */ touchedAt?: string | null; lastActivityAt?: string | null; followUpAt?: string | null; calledAt?: string | null; bookedCalls?: readonly BookedCall[] | null }, now: Date): NeedsAction | null {
  const created = ts(l.createdAt);
  const last = ts(l.lastActivityAt);
  const t = now.getTime();
  const daysSince = (from: number | null) => (from === null ? null : Math.max(0, Math.floor((t - from) / DAY)));
  const group = statusGroup(l.status);
  const booked = group === "untouched" || group === "unreachable" || group === "followup" || group === "progressing" ? bookedState(l.bookedCalls, l.calledAt, now) : null;
  if (booked) {
    if (booked.state === "later") return null;
    const at = Date.parse(booked.at);
    // Nothing on the lead since for coldAfterDays: the same Cold backlog rule as below (an Untouched lead is never cold).
    const newest = Math.max(created ?? -Infinity, last ?? -Infinity, ts(l.calledAt) ?? -Infinity, at,
      l.followUpAt && l.followUpAt !== "0000-00-00" ? Date.parse(`${l.followUpAt}T00:00:00+05:30`) : -Infinity);
    return { kind: "booked_call", days: daysSince(at), urgent: booked.state === "missed", sinceAt: booked.at, booked, ...(group !== "untouched" && t - newest >= ACTION_RULES.coldAfterDays * DAY ? { cold: true as const } : {}) };
  }
  if (group === "untouched") {
    // Called (logged in Zoho or from Sales OS) but the status was never changed: not untouched any more, the status needs updating.
    const called = ts(l.calledAt);
    if (called !== null) return { kind: "update_status", days: daysSince(called), urgent: false, sinceAt: new Date(called).toISOString() };
    const days = daysSince(created);
    return { kind: "untouched", days, urgent: days !== null && days >= ACTION_RULES.untouchedRedDays, sinceAt: created === null ? null : new Date(created).toISOString() };
  }
  // No contact on record (or the copy of the lead has no contact time yet): the wait starts when the lead last changed in Zoho
  // (usually when it was set to this status), else when it was added. Never earlier than that, so no lead looks overdue just for missing data.
  const from = last ?? ts(l.touchedAt) ?? ts(l.modifiedAt) ?? created;
  // Cold: added, last contact, last call and the follow-up task date are all older than coldAfterDays (a missing one does not count).
  const newest = Math.max(created ?? -Infinity, last ?? -Infinity, ts(l.calledAt) ?? -Infinity,
    l.followUpAt && l.followUpAt !== "0000-00-00" ? Date.parse(`${l.followUpAt}T00:00:00+05:30`) : -Infinity);
  const cold = Number.isFinite(newest) && t - newest >= ACTION_RULES.coldAfterDays * DAY ? { cold: true as const } : {};
  // A dated open Zoho task decides on its own (no contact time needed). A task with no date is due now (counted from the last change).
  if (group === "followup" && l.followUpAt && l.followUpAt !== "0000-00-00") {
    if (l.followUpAt > istDay(t)) return null;
    const dueAt = Date.parse(`${l.followUpAt}T00:00:00+05:30`);
    return { kind: "followup", days: daysSince(dueAt), urgent: false, sinceAt: new Date(dueAt).toISOString(), ...cold };
  }
  if (from === null) return null;
  const sinceAt = new Date(from).toISOString();
  if (group === "unreachable") {
    return t - from >= ACTION_RULES.notReachableDays * DAY ? { kind: "cnr", days: daysSince(from), urgent: false, sinceAt, ...cold } : null;
  }
  if (group === "followup") {
    if (l.followUpAt === "0000-00-00") return { kind: "followup", days: daysSince(from), urgent: false, sinceAt, ...cold };
    return followUpDue([sinceAt], now, ACTION_RULES.followUpDays) ? { kind: "followup", days: daysSince(from), urgent: false, sinceAt, ...cold } : null;
  }
  return null;
}
