/**
 * Old-lead moves (CFO3 Lead Allocation revised, Dec 2026): pure rules. Which leads move, to whom, and when.
 *  - Untouched (never called) 24 hours after it was added (or last moved) -> the next person in its allocation row.
 *    A lead that was called (Zoho Calls or Sales OS) is never moved, even when Zoho still says Untouched.
 *  - Dead Lead / Lead Lost: 24 hours after it was marked -> Hardik.
 *  - Follow-up with no contact for 90+ days -> KanSingh (5 a day); still no contact 7 days later -> Hardik (5 a day).
 * Only leads from `since` on: added since then (Untouched), marked since then (Dead / Lost). Moves change the owner inside Sales OS
 * only (Zoho is read-only). Leads with an open Sales OS allocation are left to the allocation timers.
 */
import { statusGroup } from "./status-groups.js";

export type OldRule = "untouched" | "dead" | "lost" | "followup";
export interface OldLeadRules {
  /** Off until a manager switches it on in Allocation > Rules. */
  enabled: boolean;
  /** India day "YYYY-MM-DD": Untouched leads added, and Dead / Lost leads marked, from this day on. */
  since: string;
  untouchedHours: number;
  closedHours: number;
  /** Rep key that gets Dead and Lead Lost leads. */
  closedTo: string;
  followUpDays: number;
  followUpPerDay: number;
  /** Rep keys: first round, second round. */
  followUpTo: [string, string];
  secondRoundDays: number;
}
export const DEFAULT_OLD_LEADS: OldLeadRules = {
  enabled: false, since: "2026-11-01", untouchedHours: 24, closedHours: 24, closedTo: "hardik",
  followUpDays: 90, followUpPerDay: 5, followUpTo: ["kansingh", "hardik"], secondRoundDays: 7,
};
export const rulesOf = (r?: Partial<OldLeadRules> | null): OldLeadRules => ({ ...DEFAULT_OLD_LEADS, ...(r ?? {}) });

export interface OldMove { rule: OldRule; round: number; from: string | null; to: string; toRep: string; at: string; leadName?: string; /** Allocation row (Untouched moves). */ rowId?: string }

const H = 3_600_000, DAY = 86_400_000;
export const sinceMs = (r: OldLeadRules) => Date.parse(`${r.since}T00:00:00+05:30`);

/** What one lead looks like to the rules (from the copy of Zoho, with local owner changes and Sales OS calls merged in). */
export interface OldLeadFacts {
  id: string;
  status: string | null;
  createdAt: string | null;
  /** When it was marked Dead / Lead Lost (status log or Zoho timeline); null = not known yet. */
  markedAt: string | null;
  /** Last real contact: Zoho activity, Zoho calls, Sales OS calls. */
  lastContactAt: string | null;
  /** Any call since the lead was added (Zoho Calls or Sales OS). */
  called: boolean;
  /** Earliest open Zoho task date ("0000-00-00" = no date), null = none. */
  followUpAt: string | null | undefined;
  ownerRep: string | null;
  /** An open Sales OS allocation (its timers decide). */
  allocated: boolean;
}

export type Decision =
  | { move: true; rule: OldRule; round: number; to: "next_in_row" | string }
  | { move: false; rule?: OldRule; why: "not_old" | "not_yet" | "called" | "allocated" | "already_moved" | "has_task" | "already_owner" | "marked_unknown" | "contacted" };

/** The rule for one lead now. `moves` = this lead's earlier old-lead moves (oldest first). */
export function decide(l: OldLeadFacts, rules: OldLeadRules, moves: OldMove[], now: Date, istToday: string): Decision {
  const t = now.getTime(), since = sinceMs(rules);
  const last = moves[moves.length - 1];
  const group = statusGroup(l.status);
  if (group === "untouched") {
    const created = l.createdAt ? Date.parse(l.createdAt) : NaN;
    if (!Number.isFinite(created) || created < since) return { move: false, rule: "untouched", why: "not_old" };
    if (l.called) return { move: false, rule: "untouched", why: "called" };
    if (l.allocated) return { move: false, rule: "untouched", why: "allocated" };
    const from = last?.rule === "untouched" ? Date.parse(last.at) : created;
    if (t - from < rules.untouchedHours * H) return { move: false, rule: "untouched", why: "not_yet" };
    return { move: true, rule: "untouched", round: moves.filter((m) => m.rule === "untouched").length + 1, to: "next_in_row" };
  }
  if (group === "dead" || group === "lost") {
    const rule: OldRule = group;
    if (!l.markedAt) return { move: false, rule, why: "marked_unknown" };
    const marked = Date.parse(l.markedAt);
    if (marked < since) return { move: false, rule, why: "not_old" };
    if (moves.some((m) => m.rule === rule && Date.parse(m.at) >= marked)) return { move: false, rule, why: "already_moved" };
    if (l.ownerRep === rules.closedTo) return { move: false, rule, why: "already_owner" };
    if (t - marked < rules.closedHours * H) return { move: false, rule, why: "not_yet" };
    return { move: true, rule, round: 1, to: rules.closedTo };
  }
  if (group === "followup") {
    // A dated open task today or later: a rep planned the call, so it is not taken away.
    if (l.followUpAt && l.followUpAt !== "0000-00-00" && l.followUpAt >= istToday) return { move: false, rule: "followup", why: "has_task" };
    const fu = moves.filter((m) => m.rule === "followup");
    const lastFu = fu[fu.length - 1];
    const contact = l.lastContactAt ? Date.parse(l.lastContactAt) : l.createdAt ? Date.parse(l.createdAt) : NaN;
    if (!lastFu) {
      if (l.ownerRep === rules.followUpTo[0] || l.ownerRep === rules.followUpTo[1]) return { move: false, rule: "followup", why: "already_owner" };
      if (!Number.isFinite(contact) || t - contact < rules.followUpDays * DAY) return { move: false, rule: "followup", why: "contacted" };
      return { move: true, rule: "followup", round: 1, to: rules.followUpTo[0] };
    }
    if (lastFu.round >= 2) return { move: false, rule: "followup", why: "already_moved" };
    const movedAt = Date.parse(lastFu.at);
    if (Number.isFinite(contact) && contact > movedAt) return { move: false, rule: "followup", why: "contacted" };
    if (t - movedAt < rules.secondRoundDays * DAY) return { move: false, rule: "followup", why: "not_yet" };
    if (l.ownerRep !== lastFu.toRep) return { move: false, rule: "followup", why: "already_moved" }; // someone moved it by hand since
    return { move: true, rule: "followup", round: 2, to: rules.followUpTo[1] };
  }
  return { move: false, why: "not_old" };
}
