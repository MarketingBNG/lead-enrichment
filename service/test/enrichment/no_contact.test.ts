import { describe, expect, it } from "vitest";
import { dataHasContact, mergeProfile } from "../../src/enrichment/profile.js";
import { createMemoryEnrichmentStore } from "../../src/store/memory/enrichment.js";
import { fixedClock } from "../../src/util/clock.js";
import { sequentialIds } from "../../src/util/ids.js";
import type { EnrichmentData, EnrichmentRecord } from "../../src/ports/index.js";
import { enrichmentState, researchSkip, NO_CONTACT_LABEL, SKIP_SHORT, SKIP_TITLE } from "../../../console/src/researchState.js";

const NOW = "2026-03-02T05:30:00.000Z";

describe("enriched but no contact found", () => {
  it("a result with only a title or LinkedIn is not a contact", () => {
    expect(dataHasContact({ title: "CFO", linkedinUrl: "https://linkedin.com/in/x" } as EnrichmentData)).toBe(false);
    expect(dataHasContact({ email: "  " } as EnrichmentData)).toBe(false);
    expect(dataHasContact({ phone: "+1 555" } as EnrichmentData)).toBe(true);
    expect(dataHasContact({ personalEmail: "a@b.com" } as EnrichmentData)).toBe(true);
    expect(dataHasContact(undefined)).toBe(false);
  });

  it("the merged profile has no enriched date without an email or phone", () => {
    const rec: EnrichmentRecord = { id: "1", zohoLeadId: "L", provider: "apollo", status: "done", requestKey: "k", reason: "new", day: "2026-03-01", requestedAt: NOW, completedAt: NOW, data: { title: "CFO" } };
    expect(mergeProfile("L", [rec]).lastEnrichedAt).toBeNull();
  });

  it("'contacts found' counts only leads that got an email or phone", async () => {
    const s = createMemoryEnrichmentStore(fixedClock(NOW), sequentialIds());
    const finish = async (lead: string, data: EnrichmentData) => {
      const { record } = await s.createRequest({ zohoLeadId: lead, provider: "apollo", requestKey: `apollo:${lead}`, reason: "new", day: "2026-03-02" });
      await s.complete(record.id, { status: "done", data });
    };
    await finish("A", { email: "a@co.com" });
    await finish("B", { title: "CFO" });
    await finish("C", { phone: "+1 555" });
    expect(await s.leadsEnrichedInRange("2026-03-01T00:00:00.000Z", "2026-03-04T00:00:00.000Z")).toBe(2);
  });

  it("badge state: done without a contact is 'no contact', not 'contact'", () => {
    expect(enrichmentState({ status: "done", lastEnrichedAt: null })).toBe("no_contact");
    expect(enrichmentState({ status: "done", lastEnrichedAt: NOW })).toBe("contact");
    expect(enrichmentState({ status: "not_found", lastEnrichedAt: null })).toBe("not_found");
    expect(enrichmentState({ status: "requested", lastEnrichedAt: null })).toBe("pending");
    expect(enrichmentState(undefined)).toBe("none");
    expect(NO_CONTACT_LABEL).toBe("Enriched · no contact found");
  });
});

describe("research skipped", () => {
  it("a lead judged from the form only says research was skipped, with the reason", () => {
    expect(researchSkip({ formOnly: true, individual: true, noCompany: true, gate: "pass", reasons: [] })).toEqual({ ready: true, reason: "no company name and no website to research" });
    expect(researchSkip({ formOnly: true, individual: true, noCompany: false, gate: "pass", reasons: [] })?.reason).toBe("the company name is not a real company and there is no website to research");
    expect(researchSkip({ formOnly: true, gate: "hold", reasons: ["insufficient_data"] })).toEqual({ ready: false, reason: "no company name and no website to research" });
    expect(researchSkip({ formOnly: true, gate: "hold", reasons: ["name_unreadable"] })?.reason).toBe("no readable name");
    expect(researchSkip({ formOnly: true, gate: "pass", reasons: [] })?.reason).toBe("too little information to research");
  });
  it("a researched lead is never marked skipped", () => {
    expect(researchSkip({ status: "done", formOnly: false, individual: true, gate: "pass", reasons: [] })).toBeNull();
    expect(researchSkip(undefined)).toBeNull();
    expect(SKIP_SHORT).toBe("Research skipped · not enough info");
    expect(SKIP_TITLE).toBe("Research skipped: not enough info");
  });
});
