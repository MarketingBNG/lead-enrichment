import { describe, expect, it } from "vitest";
import { fromZohoLead, fromZohoOpportunity, toZohoLead, toZohoOpportunity } from "../../../src/adapters/zoho/mapper.js";
import type { Lead, Opportunity } from "../../../src/schemas/canonical.js";
import { mapping } from "./helpers.js";

describe("zoho mapper", () => {
  it("round-trips a lead", () => {
    const lead: Lead = {
      id: "L1", source: "apollo", sourceRecordId: "ap_1", company: "Acme", domain: "acme.com", firstName: "Ann", lastName: "Lee",
      email: "ann@acme.com", employeeCount: 120, icpFit: 80, priority: "P1", ownerId: "U1", status: "assigned",
      salesOsManaged: true, nextActionAt: "2026-11-06T09:00:00+00:00", converted: false,
      consent: { emailOptOut: true, whatsappConsent: false },
    };
    const z = toZohoLead(mapping, lead);
    expect(z.Lead_Status).toBe("Assigned");
    expect(z.Owner).toEqual({ id: "U1" });
    expect(z.Enrichment_Source).toBe("Apollo");
    expect(z.Email_Opt_Out).toBe(true);
    expect(z.Converted__s).toBeUndefined(); // read-only
    const back = fromZohoLead(mapping, { ...z, id: "L1", Converted__s: false });
    expect(back).toEqual(lead);
  });

  it("keeps the Mobile too when Phone is also filled with another number; one number when they are the same", () => {
    const both = fromZohoLead(mapping, { id: "1", Last_Name: "X", Company: "Y", Phone: "7988379292", Mobile: "+917876452608" });
    expect(both.phone).toBe("7988379292");
    expect(both.mobile).toBe("+917876452608");
    const same = fromZohoLead(mapping, { id: "2", Last_Name: "X", Company: "Y", Phone: "7876452608", Mobile: "+91 78764 52608" });
    expect(same.mobile).toBeUndefined();
    const onlyMobile = fromZohoLead(mapping, { id: "3", Last_Name: "X", Company: "Y", Mobile: "+917876452608" });
    expect(onlyMobile.phone).toBe("+917876452608");
    expect(onlyMobile.mobile).toBeUndefined();
  });

  it("maps legacy lead statuses on read and keeps the raw value", () => {
    const l = fromZohoLead(mapping, { id: "1", Last_Name: "X", Company: "Y", Lead_Status: "Not Reachable" });
    expect(l.status).toBe("contacted");
    expect(l.legacyStatus).toBe("Not Reachable");
    const lost = fromZohoLead(mapping, { id: "2", Last_Name: "X", Company: "Y", Lead_Status: "Lead Lost" });
    expect(lost.status).toBeNull();
    expect(lost.source).toBe("legacy");
  });

  it("round-trips an opportunity with discovery facts", () => {
    const opp: Opportunity = {
      id: "D1", name: "Acme - Advisory", accountId: "A1", contactId: "C1", stage: "proposal", amount: 25000, ownerId: "U1",
      salesOsManaged: true, stageEvidence: "Proposal sent", discoveryConfidence: "medium", handoverStatus: "pending",
      discovery: {
        problemStatement: "Manual close", stakeholders: ["CFO Jane", "Controller Raj"], budgetSignal: "confirmed",
        timeline: "lt_30d", objections: ["price", "timing"],
      },
    };
    const z = toZohoOpportunity(mapping, opp);
    expect(z.Stage).toBe("Proposal");
    expect(z.Stakeholders).toBe("CFO Jane\nController Raj");
    expect(z.Objections).toEqual(["price", "timing"]);
    expect(z.Buying_Timeline_Bucket).toBe("<30d");
    expect(z.Discovery_Confidence).toBe("Medium");
    expect(z.Account_Name).toEqual({ id: "A1" });
    expect(fromZohoOpportunity(mapping, { ...z, id: "D1" })).toEqual(opp);
  });

  it("maps legacy stages and delivery stages", () => {
    expect(fromZohoOpportunity(mapping, { id: "1", Stage: "Open Deal Flow" })).toMatchObject({ stage: null, legacyStage: "Open Deal Flow" });
    expect(fromZohoOpportunity(mapping, { id: "2", Stage: "Project In Progress" }).stage).toBe("delivery_in_progress");
  });

  it("formats datetimes the Zoho way", () => {
    const z = toZohoLead(mapping, { nextActionAt: "2026-11-06T09:00:00.000Z" });
    expect(z.Next_Action_At).toBe("2026-11-06T09:00:00+00:00");
  });
});
