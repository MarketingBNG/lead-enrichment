import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { leadMirrorSync } from "../../src/services/lead-mirror.js";
import { ownerWorkload } from "../../src/services/sales-report.js";

describe("owner workload: Untouched 7+ days matches the link's calendar-day rule", () => {
  it("counts leads created up to the end of the IST day 7 days ago (clock 2026-03-02T05:30Z)", async () => {
    const t = setupEnrichment({ config: { enrichment: { leadMirror: {} } } });
    const mk = (id: string, createdAt: string) => t.crm.addLead({ id, lastName: id, firstName: "F", company: id, ownerId: "rep_1", status: "Untouched Lead", createdAt, modifiedAt: "2026-01-01T00:00:00.000Z" } as never);
    mk("in_day", "2026-02-23T12:00:00.000Z"); // under 7x24h old, but on the link's day: listed, so counted
    mk("after", "2026-02-23T19:00:00.000Z"); // 00:30 IST on the 24th: not in the list
    mk("old", "2026-02-20T00:00:00.000Z");
    await leadMirrorSync(t.deps);
    const w = await ownerWorkload(t.deps, true);
    expect(w.totals.untouched).toBe(3);
    expect(w.totals.untouchedOver7d).toBe(2);
  });
});
