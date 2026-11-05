/** AC1 (§17.1): an enriched lead enters the CRM without duplicating an existing company, contact or lead. */
import { describe, expect, it } from "vitest";
import { apolloPoll } from "../../src/jobs/index.js";
import { acceptance, clayRow, deliver, seedDeal } from "./harness.js";

describe("AC1 no duplicate on enriched lead", () => {
  it("the same Clay row twice plus email and domain variants gives exactly one lead, routed once", async () => {
    const h = acceptance();
    await deliver(h, h.clay(clayRow()));
    await deliver(h, h.clay(clayRow()));                                                   // identical redelivery
    await deliver(h, h.clay(clayRow({ row_id: "r1-v2", email: "ASHA@Acme.io", title: "Chief Financial Officer" }))); // same email, other row
    await deliver(h, h.clay(clayRow({ row_id: "r1-v3", email: undefined })));             // same last name + domain
    const leads = [...h.crm.leads.values()];
    expect(leads).toHaveLength(1);
    expect(leads[0]!.ownerId).toBe("rep_1");
    expect(leads[0]!.status).toBe("assigned");
    expect(h.crm.callsTo("createLead")).toHaveLength(1);
    expect([...h.crm.tasks.values()].filter((t) => t.type === "first_touch")).toHaveLength(1);
    expect(h.crm.accounts.size).toBe(0);
    expect(h.crm.contacts.size).toBe(0);
  });

  it("the same Apollo record pulled twice gives one lead", async () => {
    const h = acceptance();
    const input = {
      source: "apollo" as const, sourceRecordId: "ap_9", enrichedAt: "2026-03-01T10:00:00.000Z",
      person: { firstName: "Bo", lastName: "Bose", title: "CFO", email: "bo@beta.io" },
      company: { name: "Beta", domain: "beta.io", industry: "SaaS", employeeCount: 50, country: "US", countries: ["US"] },
      signals: {},
    };
    h.apollo.addPage([{ raw: {}, input }]);
    await apolloPoll(h.deps); await h.drain();
    await apolloPoll(h.deps); await h.drain();                                             // cursor wrapped: same record again
    h.apollo.addPage([{ raw: {}, input: { ...input, sourceRecordId: "ap_9b", enrichedAt: "2026-03-02T10:00:00.000Z" } }]);
    await apolloPoll(h.deps); await h.drain();                                             // same person, new Apollo id
    expect(h.crm.leads.size).toBe(1);
    expect(h.crm.callsTo("createLead")).toHaveLength(1);
  });

  it("an existing contact on an account with an open deal produces no lead and a lead_quality review", async () => {
    const h = acceptance();
    const { contact } = seedDeal(h);
    await deliver(h, h.clay(clayRow({ email: "priya@acme.example", last_name: "Buyer", first_name: "Priya", company_name: "Acme Ltd", company_domain: "acme.example" })));
    expect(h.crm.leads.size).toBe(0);
    expect(h.crm.contacts.size).toBe(1);
    expect(h.crm.accounts.size).toBe(1);
    const items = await h.reviews("lead_quality");
    expect(items).toHaveLength(1);
    expect(items[0]!.record).toEqual({ type: "contact", id: contact.id });
    expect(items[0]!.payload.reason).toBe("existing_customer_contact");
    expect(items[0]!.payload.detail).toMatch(/open opportunity/);
    expect(items[0]!.assigneeId).toBe("rep_1");
  });

  it("a legacy owned lead keeps its owner and status and gets an adopt review; adopting never re-routes", async () => {
    const h = acceptance();
    const legacy = h.crm.addLead({
      id: "lead_legacy", source: "legacy", company: "Acme", domain: "acme.io", lastName: "Patel", email: "asha@acme.io",
      status: null, legacyStatus: "Follow-up", ownerId: "rep_2", salesOsManaged: false,
    });
    await deliver(h, h.clay(clayRow()));
    expect(h.crm.leads.size).toBe(1);
    const after = h.crm.leads.get(legacy.id)!;
    expect(after.ownerId).toBe("rep_2");
    expect(after.status).toBeNull();
    expect(after.legacyStatus).toBe("Follow-up");
    expect(after.salesOsManaged).toBe(false);
    expect(h.crm.callsTo("updateLead")).toHaveLength(0);

    const [r] = await h.reviews("lead_quality");
    expect(r!.payload.reason).toBe("adopt_legacy");
    expect(r!.assigneeId).toBe("rep_2");
    const res = await h.approve("rep_2", r!.id, { edits: { action: "adopt", targetId: legacy.id } });
    expect(res.statusCode, res.body).toBe(200);
    await h.drain();
    const adopted = h.crm.leads.get(legacy.id)!;
    expect(adopted.ownerId).toBe("rep_2");
    expect(adopted.salesOsManaged).toBe(true);
    expect(adopted.status).toBe("contacted"); // legacy "Follow-up" read through the mapping, not re-routed
    expect(adopted.nextActionAt).toBeTruthy();
    expect(h.crm.leads.size).toBe(1);
  });
});
