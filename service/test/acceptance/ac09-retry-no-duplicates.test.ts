/** AC9 (§17.9, §14): failed events are retryable and observable, with no duplicate CRM records or customer messages. */
import { describe, expect, it } from "vitest";
import { OutcomeUnknownError, TransientError, type SendEmailRequest } from "../../src/ports/index.js";
import { sendApprovedEmail } from "../../src/services/send.js";
import { acceptance, clayRow, deliver, meeting, seedDeal } from "./harness.js";

describe("AC9 retryable with no duplicates", () => {
  it("a double-delivered webhook leaves one CRM write set", async () => {
    const h = acceptance();
    const a = await h.clay(clayRow());
    const b = await h.clay(clayRow());
    expect(a.statusCode).toBe(202);
    expect(b.statusCode).toBe(202);
    const outcomes = await h.drain();
    expect(outcomes.filter((o) => o.status === "skipped_duplicate").length).toBeGreaterThanOrEqual(1);
    expect(h.crm.leads.size).toBe(1);
    expect(h.crm.callsTo("createLead")).toHaveLength(1);

    const { contact } = seedDeal(h);
    h.fireflies.addMeeting(meeting("ff_dup", [contact.email!]));
    await deliver(h, h.firefliesHook("ff_dup"));
    await deliver(h, h.firefliesHook("ff_dup"));
    expect(await h.reviews("discovery_facts")).toHaveLength(1);
    expect(h.llm.callsFor("discovery_extraction")).toHaveLength(1);
  });

  it("a CRM failure retries, dead-letters, is visible to ops, and replays exactly once into one record", async () => {
    const h = acceptance();
    h.crm.failNext("createLead", new TransientError("Zoho 503"), 5);
    await deliver(h, h.clay(clayRow()));
    expect(h.crm.callsTo("createLead")).toHaveLength(5);         // bounded retries
    expect(h.crm.leads.size).toBe(0);

    const dls = await h.api("ops_1", "GET", "/api/ops/dead-letters");
    expect(dls.statusCode).toBe(200);
    const list = dls.json() as { id: string; reason: string; event: { event_type: string } }[];
    expect(list).toHaveLength(1);
    expect(list[0]!.event.event_type).toBe("lead.enriched");
    expect(list[0]!.reason).toMatch(/max_attempts_exceeded/);
    expect(h.notifier.forUser("ops_1").some((n) => n.message.includes("dead-lettered"))).toBe(true);
    const summary = (await h.api("ops_1", "GET", "/api/ops/summary")).json();
    expect(summary.deadLetterCount).toBe(1);
    expect((await h.api("rep_1", "GET", "/api/ops/dead-letters")).statusCode).toBe(403);

    const replay = await h.api("ops_1", "POST", `/api/ops/dead-letters/${list[0]!.id}/replay`);
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json().outcome.status).toBe("done");
    await h.drain();
    expect(h.crm.leads.size).toBe(1);
    expect((await h.api("ops_1", "POST", `/api/ops/dead-letters/${list[0]!.id}/replay`)).statusCode).toBe(409);
    await h.drain();
    // A redelivery of the original webhook after the replay changes nothing.
    await deliver(h, h.clay(clayRow()));
    expect(h.crm.leads.size).toBe(1);
    expect([...h.crm.tasks.values()].filter((t) => t.type === "first_touch")).toHaveLength(1);
    expect(await h.reviews("outreach_draft")).toHaveLength(1);
  });

  it("a send that times out after leaving delivers exactly one email and hands the outcome back to the rep", async () => {
    const h = acceptance();
    await deliver(h, h.clay(clayRow()));
    // The provider accepts the message but the response times out.
    const realSend = h.crm.sendEmail.bind(h.crm);
    let timeouts = 1;
    h.crm.sendEmail = async (req: SendEmailRequest) => {
      const r = await realSend(req);
      if (timeouts-- > 0) throw new OutcomeUnknownError("timeout after request was sent");
      return r;
    };
    const [draft] = await h.reviews("outreach_draft");
    const res = await h.approve("rep_1", draft!.id);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().result.status).toBe("pending_confirmation");
    await h.drain();
    expect(h.crm.sentEmails).toHaveLength(1);

    // Any retry of the send path goes through the ledger and never sends again.
    const again = await sendApprovedEmail(h.deps, (await h.deps.stores.reviews.get(draft!.id))!, "rep_1");
    expect(again.status).toBe("pending_confirmation");
    expect((await h.approve("rep_1", draft!.id)).statusCode).toBe(409);
    expect(h.crm.sentEmails).toHaveLength(1);

    const [su, ...rest] = await h.reviews("send_unknown");
    expect(rest).toHaveLength(0);
    expect(su!.assigneeId).toBe("rep_1");
    expect(su!.payload.draftReviewId).toBe(draft!.id);
    const confirm = await h.approve("rep_1", su!.id, { edits: { wasSent: true } });
    expect(confirm.statusCode, confirm.body).toBe(200);
    expect(confirm.json().result.status).toBe("sent");
    await h.drain();
    expect(h.crm.sentEmails).toHaveLength(1);
    expect((await h.reviews("outreach_draft")).filter((d) => d.payload.sequenceStep === 0)).toHaveLength(0); // no resend draft
    expect(h.crm.leads.get(draft!.record.id)!.status).toBe("contacted");
  });

  it("a send refused before leaving is not sent and comes back as a fresh draft", async () => {
    const h = acceptance();
    await deliver(h, h.clay(clayRow()));
    h.crm.failNext("sendEmail", new TransientError("Zoho 503"));
    const [draft] = await h.reviews("outreach_draft");
    const res = await h.approve("rep_1", draft!.id);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().result.status).toBe("failed_before_send");
    expect(h.crm.sentEmails).toHaveLength(0);
    const retryId = res.json().result.retryReviewId as string;
    const retry = await h.approve("rep_1", retryId);
    expect(retry.json().result.status).toBe("sent");
    expect(h.crm.sentEmails).toHaveLength(1);
  });
});
