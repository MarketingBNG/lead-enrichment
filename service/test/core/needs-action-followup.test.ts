import { describe, expect, it } from "vitest";
import { needsAction } from "../../src/core/needs-action.js";
import { followUpIsDue } from "../../src/services/sales-report.js";

const now = new Date("2026-03-10T06:00:00Z"); // 11:30 IST
const base = { status: "Follow-up", createdAt: "2026-03-01T00:00:00Z", modifiedAt: "2026-03-09T00:00:00Z", lastActivityAt: "2026-03-09T00:00:00Z" };

describe("follow-up uses the open Zoho task date", () => {
  it("due only once the task date has come (India day); no task = 7-day rule", () => {
    expect(needsAction({ ...base, followUpAt: "2026-03-11" }, now)).toBeNull();
    expect(needsAction({ ...base, followUpAt: "2026-03-10" }, now)?.kind).toBe("followup");
    expect(needsAction({ ...base, followUpAt: "2026-03-07" }, now)?.days).toBe(3);
    expect(needsAction({ ...base, followUpAt: null }, now)).toBeNull(); // contact yesterday, no task: not yet 7 days
  });
  it("manager workload count matches", () => {
    expect(followUpIsDue({ followUpAt: "2026-03-11" }, now.getTime())).toBe(false);
    expect(followUpIsDue({ followUpAt: "2026-03-10" }, now.getTime())).toBe(true);
    // no open task: the same 7-day rule as Needs action (contact yesterday: not due; nothing for 9 days: due)
    expect(followUpIsDue({ followUpAt: null, lastActivityAt: "2026-03-09T00:00:00Z" }, now.getTime())).toBe(false);
    expect(followUpIsDue({ followUpAt: null, lastActivityAt: "2026-03-01T00:00:00Z" }, now.getTime())).toBe(true);
  });
});
