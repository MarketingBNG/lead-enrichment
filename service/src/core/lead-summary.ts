/** Manager overview numbers from the lead mirror (real Zoho leads), not from Sales-OS-managed records (there are none in read-only mode). */
import { statusGroup } from "./status-groups.js";

/** One row per (status, owner, converted) in the lead mirror. */
export interface LeadCountRow { status: string | null; ownerId: string | null; converted: boolean; n: number }

export interface OwnerLeadCount { ownerId: string | null; open: number; untouched: number }
export interface LeadSummary {
  /** Every lead in the copy. */
  total: number;
  converted: number;
  /** Not converted, but Dead / Lost / Junk / Looking for job. */
  closed: number;
  /** Not converted and not closed. */
  open: number;
  /** Open leads still at "Untouched Lead". */
  untouched: number;
  /** Open leads with no owner. */
  unassigned: number;
  /** Open leads whose status is known. Untouched is only measured on these: n of N. */
  measured: { n: number; of: number };
  byOwner: OwnerLeadCount[];
}


export function computeLeadSummary(rows: LeadCountRow[], closedStatuses: readonly string[]): LeadSummary {
  const closedSet = new Set(closedStatuses);
  const s: LeadSummary = { total: 0, converted: 0, closed: 0, open: 0, untouched: 0, unassigned: 0, measured: { n: 0, of: 0 }, byOwner: [] };
  const owners = new Map<string | null, OwnerLeadCount>();
  for (const r of rows) {
    s.total += r.n;
    if (r.converted) { s.converted += r.n; continue; }
    if (r.status !== null && closedSet.has(r.status)) { s.closed += r.n; continue; }
    s.open += r.n;
    const owner = r.ownerId || null;
    const o = owners.get(owner) ?? { ownerId: owner, open: 0, untouched: 0 };
    o.open += r.n;
    owners.set(owner, o);
    if (owner === null) s.unassigned += r.n;
    if (r.status !== null) {
      s.measured.n += r.n;
      if (statusGroup(r.status) === "untouched") { s.untouched += r.n; o.untouched += r.n; }
    }
  }
  s.measured.of = s.open;
  s.byOwner = [...owners.values()].sort((a, b) => b.open - a.open || (a.ownerId ?? "").localeCompare(b.ownerId ?? ""));
  return s;
}
