/** AC4 (§17.4, §11): customer-facing outreach stays a draft until the salesperson approves it. */
import { describe, expect, it } from "vitest";
import { followupScan, reconciliation, staleScan } from "../../src/jobs/index.js";
import { acceptance, clayRow, deliver } from "./harness.js";

const DAY = 86_400_000;

describe("AC4 draft until approved", () => {
  it("nothing is sent before approval; approval sends exactly one email carrying the approval id", async () => {
    const h = acceptance();
    expect(h.config.policy.autoSendEnabled).toBe(false);
    await deliver(h, h.clay(clayRow()));
    const lead = [...h.crm.leads.values()][0]!;

    // Time passes and every scheduled job runs: still nothing leaves without approval.
    h.clock.advance(5 * DAY);
    await followupScan(h.deps); await staleScan(h.deps); await reconciliation(h.deps); await h.drain();
    expect(h.crm.sentEmails).toHaveLength(0);
    expect(h.crm.callsTo("sendEmail")).toHaveLength(0);

    const list = await h.api("rep_1", "GET", "/api/reviews?kind=outreach_draft");
    expect(list.statusCode).toBe(200);
    const drafts = list.json() as { id: string; status: string; record: { id: string }; payload: { channel: string; sequenceStep: number } }[];
    // The overdue first touch advanced the sequence: that produced another DRAFT, never a send.
    expect(drafts.length).toBeGreaterThanOrEqual(1);
    for (const d of drafts) expect(d.status).toBe("pending");
    const draft = drafts.find((d) => d.payload.sequenceStep === 0)!;
    expect(draft.record.id).toBe(lead.id);
    expect(draft.payload.channel).toBe("email");

    const res = await h.approve("rep_1", draft.id, { edits: { subject: "Edited by Riya", body: "Hi Asha, edited body." } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().result.status).toBe("sent");
    await h.drain();
    expect(h.crm.sentEmails).toHaveLength(1);
    expect(h.crm.sentEmails[0]).toMatchObject({ approvalId: draft.id, to: "asha@acme.io", subject: "Edited by Riya", body: "Hi Asha, edited body." });

    // A second approval is refused and nothing is resent.
    expect((await h.approve("rep_1", draft.id)).statusCode).toBe(409);
    await h.drain();
    expect(h.crm.sentEmails).toHaveLength(1);
    const updated = h.crm.leads.get(lead.id)!;
    expect(updated.status).toBe("contacted");
    expect(updated.lastContactedAt).toBeTruthy();
  });

  it("a rejected draft is never sent, and another rep cannot approve it", async () => {
    const h = acceptance();
    await deliver(h, h.clay(clayRow()));
    const [draft] = await h.reviews("outreach_draft");
    expect((await h.approve("rep_2", draft!.id)).statusCode).toBe(403);
    expect(h.crm.sentEmails).toHaveLength(0);
    const rej = await h.reject("rep_1", draft!.id, "not the right angle");
    expect(rej.statusCode, rej.body).toBe(200);
    await h.drain();
    expect(h.crm.sentEmails).toHaveLength(0);
    expect(h.crm.callsTo("sendEmail")).toHaveLength(0);
  });

  it("an opted-out lead cannot be emailed even after approval", async () => {
    const h = acceptance();
    await deliver(h, h.clay(clayRow()));
    const lead = [...h.crm.leads.values()][0]!;
    h.crm.leads.set(lead.id, { ...lead, consent: { emailOptOut: true, whatsappConsent: false } });
    const [draft] = await h.reviews("outreach_draft");
    const res = await h.approve("rep_1", draft!.id);
    expect(res.statusCode).toBe(422);
    expect(h.crm.sentEmails).toHaveLength(0);
    expect((await h.deps.stores.reviews.get(draft!.id))!.status).toBe("pending");
  });
});
