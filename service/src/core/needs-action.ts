import { followUpDue } from "./lead-form.js";

/** Leads a rep must act on now. Untouched: always (red after 1 day). Not Reachable: no contact for 2 days. Follow-up: no contact for 7 days. */
export const ACTION_RULES = { untouchedRedDays: 1, notReachableDays: 2, followUpDays: 7 } as const;

export type ActionKind = "untouched" | "cnr" | "followup";
export interface NeedsAction {
  kind: ActionKind;
  /** Whole days the lead has waited (since it was added for Untouched, since the last contact otherwise). Null when no date is known. */
  days: number | null;
  /** Red: Untouched for 1+ day. */
  urgent: boolean;
  /** When the wait started; the tab lists the oldest first. */
  sinceAt: string | null;
}

const DAY = 86_400_000;
const ts = (s?: string | null): number | null => { const n = s ? Date.parse(s) : NaN; return Number.isFinite(n) ? n : null; };

export const ACTION_STATUSES = ["Untouched Lead", "Not Reachable", "Follow-up"] as const;

export function needsAction(l: { status?: string | null; createdAt?: string | null; modifiedAt?: string | null; lastActivityAt?: string | null }, now: Date): NeedsAction | null {
  const created = ts(l.createdAt);
  const last = ts(l.lastActivityAt);
  const t = now.getTime();
  const daysSince = (from: number | null) => (from === null ? null : Math.max(0, Math.floor((t - from) / DAY)));
  if (l.status === "Untouched Lead") {
    const days = daysSince(created);
    return { kind: "untouched", days, urgent: days !== null && days >= ACTION_RULES.untouchedRedDays, sinceAt: created === null ? null : new Date(created).toISOString() };
  }
  // No contact on record (or the copy of the lead has no contact time yet): the wait starts when the lead last changed in Zoho
  // (usually when it was set to this status), else when it was added. Never earlier than that, so no lead looks overdue just for missing data.
  const from = last ?? ts(l.modifiedAt) ?? created;
  if (from === null) return null;
  const sinceAt = new Date(from).toISOString();
  if (l.status === "Not Reachable") {
    return t - from >= ACTION_RULES.notReachableDays * DAY ? { kind: "cnr", days: daysSince(from), urgent: false, sinceAt } : null;
  }
  if (l.status === "Follow-up") {
    return followUpDue([sinceAt], now, ACTION_RULES.followUpDays) ? { kind: "followup", days: daysSince(from), urgent: false, sinceAt } : null;
  }
  return null;
}
