import { describe, expect, it } from "vitest";
import { computeLeadSummary } from "../../src/core/lead-summary.js";
import { computeOverview } from "../../src/core/metrics.js";

const CLOSED = ["Dead Lead", "Lead Lost", "Looking For Job", "Junk Lead"];
const row = (status: string | null, ownerId: string | null, converted: boolean, n: number) => ({ status, ownerId, converted, n });

describe("computeLeadSummary", () => {
  it("counts open (not converted, not closed), untouched, unassigned and per owner", () => {
    const s = computeLeadSummary([
      row("Untouched Lead", "u1", false, 5), row("Untouched Lead", null, false, 2), row("Follow-up", "u1", false, 3),
      row("Dead Lead", "u1", false, 100), row("Untouched Lead", "u2", true, 7), row(null, "u2", false, 4),
    ], CLOSED);
    expect(s).toMatchObject({ total: 121, converted: 7, closed: 100, open: 14, untouched: 7, unassigned: 2, measured: { n: 10, of: 14 } });
    expect(s.byOwner).toEqual([{ ownerId: "u1", open: 8, untouched: 5 }, { ownerId: "u2", open: 4, untouched: 0 }, { ownerId: null, open: 2, untouched: 2 }]);
  });
  it("an empty set is all zeros and measures 0 of 0", () => {
    const s = computeLeadSummary([], CLOSED);
    expect(s).toMatchObject({ total: 0, open: 0, untouched: 0, unassigned: 0, measured: { n: 0, of: 0 }, byOwner: [] });
  });
  it("overview reports 0 of 0 measured for coverage when no records are managed", () => {
    const o = computeOverview({ leads: [], opportunities: [], tasksByRecord: {}, now: new Date(), sla: {} as never });
    expect(o.nextActionMeasured).toEqual({ leads: { covered: 0, of: 0 }, opportunities: { covered: 0, of: 0 } });
    expect(o.leads).toBeNull();
  });
});
