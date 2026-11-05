/** AC5 (§17.5, §9): a completed Fireflies call links to the right CRM record and yields structured discovery output. */
import { describe, expect, it } from "vitest";
import { acceptance, deliver, DISCOVERY_SENTENCES, meeting, seedDeal } from "./harness.js";

describe("AC5 Fireflies to the correct record", () => {
  it("a webhook for a call with the deal's contact creates a discovery_facts review on that deal", async () => {
    const h = acceptance();
    const { opp, contact } = seedDeal(h);
    // A decoy deal at another account must not be picked.
    const other = h.crm.addAccount({ name: "Other", domain: "other.example" });
    const oc = h.crm.addContact({ lastName: "Else", email: "else@other.example", accountId: other.id });
    h.crm.addOpportunity({ name: "Other deal", accountId: other.id, contactId: oc.id, stage: "discovery", ownerId: "rep_2", salesOsManaged: true });

    h.llm.setResponder("discovery_extraction", () => ({
      fields: [{ field: "problemStatement", value: "Manual invoice reconciliation", confidence: "high", evidence: [{ quote: DISCOVERY_SENTENCES[0]!.text }] }],
      summary: "Manual invoice reconciliation.", actionItems: ["Send case study"],
      stageSignals: { proposalSent: false, demoDone: false, termsDiscussed: false, commitment: false, lostSignal: false },
    }));
    h.fireflies.addMeeting(meeting("ff_1", ["riya@ourco.example", contact.email!]));
    await deliver(h, h.firefliesHook("ff_1"));
    await deliver(h, h.firefliesHook("ff_1"));                       // duplicate webhook

    const items = await h.reviews("discovery_facts");
    expect(items).toHaveLength(1);
    const r = items[0]!;
    expect(r.record).toEqual({ type: "opportunity", id: opp.id });
    expect(r.assigneeId).toBe("rep_1");
    expect(r.payload.proposedConversion).toBe(false);
    const fields = r.payload.fields as { field: string; evidence: { quote: string }[]; requiresValidation: boolean }[];
    expect(fields.length).toBeGreaterThan(0);
    for (const f of fields) expect(f.evidence.length).toBeGreaterThan(0);
    expect(typeof r.payload.summary).toBe("string");
    const conv = await h.deps.stores.conversations.byProviderRef("ff_1");
    expect(conv?.linked).toEqual({ type: "opportunity", id: opp.id });
    // Nothing reaches the CRM before a human approves.
    expect(h.crm.callsTo("updateOpportunity")).toHaveLength(0);
    expect(h.crm.notes.size).toBe(0);

    // The rep sees it in the console.
    const list = await h.api("rep_1", "GET", "/api/reviews?kind=discovery_facts");
    expect(list.json().map((i: { id: string }) => i.id)).toEqual([r.id]);
  });

  it("a call with a lead's email links to that lead and proposes conversion", async () => {
    const h = acceptance();
    const lead = h.crm.addLead({ firstName: "Lena", lastName: "Lead", company: "Beta Co", domain: "beta.example", email: "lena@beta.example", status: "contacted", salesOsManaged: true, ownerId: "rep_2", source: "apollo" });
    h.fireflies.addMeeting(meeting("ff_2", ["lena@beta.example"]));
    await deliver(h, h.firefliesHook("ff_2"));
    const [r] = await h.reviews("discovery_facts");
    expect(r!.record).toEqual({ type: "lead", id: lead.id });
    expect(r!.assigneeId).toBe("rep_2");
    expect(r!.payload.proposedConversion).toBe(true);
  });

  it("an unmatched meeting goes to the review queue as lead_quality, not to a guessed record", async () => {
    const h = acceptance();
    seedDeal(h);
    h.fireflies.addMeeting(meeting("ff_3", ["stranger@nowhere.example"], "Intro with unknown"));
    await deliver(h, h.firefliesHook("ff_3"));
    expect(await h.reviews("discovery_facts")).toHaveLength(0);
    const [lq] = await h.reviews("lead_quality");
    expect(lq!.record).toEqual({ type: "conversation", id: "ff_3" });
    expect(lq!.assigneeId).toBe("mgr_1");
    expect(h.llm.callsFor("discovery_extraction")).toHaveLength(0);
  });

  it("rejects a webhook with a bad signature", async () => {
    const h = acceptance();
    const r = await h.app.inject({ method: "POST", url: "/webhooks/fireflies", headers: { "content-type": "application/json", "x-hub-signature": "00" }, payload: JSON.stringify({ meetingId: "x", eventType: "Transcription completed" }) });
    expect(r.statusCode).toBe(401);
  });
});
