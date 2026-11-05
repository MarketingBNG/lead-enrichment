import { describe, expect, it } from "vitest";
import { OutcomeUnknownError, TransientError } from "../../src/ports/index.js";
import { applyReviewDecision, ConflictError, ForbiddenError, markManualSent, markReplied, ReviewValidationError } from "../../src/review/actions.js";
import { sendApprovedEmail } from "../../src/services/send.js";
import { makeTestDeps, type TestDeps } from "../helpers/deps.js";

function seed(t: TestDeps, over: Record<string, unknown> = {}) {
  return t.crm.addLead({
    firstName: "Lena", lastName: "Lead", company: "Beta Co", email: "lena@beta.example", status: "assigned",
    salesOsManaged: true, ownerId: "rep_1", source: "apollo", ...over,
  });
}

async function draft(t: TestDeps, leadId: string, channel = "email", key = `od:${leadId}:0:${channel}`) {
  return t.deps.stores.reviews.create({
    kind: "outreach_draft", record: { type: "lead", id: leadId }, assigneeId: "rep_1", title: "draft",
    payload: { channel, sequenceStep: 0, subject: "Idea for Beta", body: "Hi Lena", talkingPoints: [], toEmail: "lena@beta.example" },
    idempotencyKey: key,
  });
}

const approve = (t: TestDeps, id: string, edits?: Record<string, unknown>, by = "rep_1") =>
  applyReviewDecision(t.deps, id, { status: "approved", by, role: "salesperson", ...(edits ? { edits } : {}) });

describe("outreach send (AC9)", () => {
  it("sends once with edits applied, marks the lead contacted and creates the follow-up", async () => {
    const t = makeTestDeps();
    const lead = seed(t);
    const d = await draft(t, lead.id);
    const { item, result } = await approve(t, d.id, { subject: "Edited subject" });
    expect(result).toMatchObject({ status: "sent" });
    expect(t.crm.sentEmails).toHaveLength(1);
    expect(t.crm.sentEmails[0]!.subject).toBe("Edited subject");
    expect(t.crm.sentEmails[0]!.approvalId).toBe(d.id);

    // A retried send for the same approval never sends again.
    expect(await sendApprovedEmail(t.deps, item, "rep_1")).toMatchObject({ status: "sent", alreadySent: true });
    expect(t.crm.sentEmails).toHaveLength(1);

    const l = t.crm.leads.get(lead.id)!;
    expect(l.status).toBe("contacted");
    expect(l.lastContactedAt).toBe(t.clock.now().toISOString());
    const tasks = await t.crm.openTasks({ type: "lead", id: lead.id });
    expect(tasks.map((x) => x.subject)).toEqual(["Follow-up 1/4 via email"]);
    expect(l.nextActionAt).toBe(tasks[0]!.dueAt);
    expect([...t.crm.activities.values()].filter((a) => a.type === "email")).toHaveLength(1);
  });

  it("double approval -> 409", async () => {
    const t = makeTestDeps();
    const d = await draft(t, seed(t).id);
    await approve(t, d.id);
    const err = await approve(t, d.id).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.statusCode).toBe(409);
    expect(t.crm.sentEmails).toHaveLength(1);
  });

  it("OutcomeUnknownError -> send_unknown review, retries never resend; confirmation records the send", async () => {
    const t = makeTestDeps();
    const lead = seed(t);
    const d = await draft(t, lead.id);
    // Simulate a send that left the building but timed out.
    const orig = t.crm.sendEmail.bind(t.crm);
    let first = true;
    t.crm.sendEmail = async (req) => {
      if (first) { first = false; await orig(req); throw new OutcomeUnknownError("timeout after send"); }
      return orig(req);
    };
    const { item, result } = await approve(t, d.id);
    expect(result).toMatchObject({ status: "pending_confirmation" });
    expect(t.crm.sentEmails).toHaveLength(1);

    for (let i = 0; i < 3; i++) expect((await sendApprovedEmail(t.deps, item, "rep_1")).status).toBe("pending_confirmation");
    expect(t.crm.sentEmails).toHaveLength(1);
    expect((await t.deps.stores.sends.byApproval(d.id))!.state).toBe("unknown");

    const [su] = await t.deps.stores.reviews.list({ kind: "send_unknown" });
    expect(su!.assigneeId).toBe("rep_1");
    await approve(t, su!.id, { outcome: "sent" });
    expect((await t.deps.stores.sends.byApproval(d.id))!.state).toBe("sent");
    expect(t.crm.leads.get(lead.id)!.status).toBe("contacted");
    expect(t.crm.sentEmails).toHaveLength(1);
  });

  it("send_unknown 'not sent' (reject) -> ledger failed_before_send and a fresh draft whose approval sends once", async () => {
    const t = makeTestDeps();
    const lead = seed(t);
    const d = await draft(t, lead.id);
    t.crm.failNext("sendEmail", new OutcomeUnknownError("timeout"));
    await approve(t, d.id);
    const [su] = await t.deps.stores.reviews.list({ kind: "send_unknown" });
    const { result } = await applyReviewDecision(t.deps, su!.id, { status: "rejected", by: "rep_1", role: "salesperson", note: "Not sent; allow resend" });
    const retryId = (result as { retryReviewId: string }).retryReviewId;
    expect((await t.deps.stores.sends.byApproval(d.id))!.state).toBe("failed_before_send");
    await approve(t, retryId);
    expect(t.crm.sentEmails).toHaveLength(1);
    expect(t.crm.sentEmails[0]!.approvalId).toBe(retryId);
  });

  it("transient failure before send -> failed_before_send and a retry draft", async () => {
    const t = makeTestDeps();
    const d = await draft(t, seed(t).id);
    t.crm.failNext("sendEmail", new TransientError("429", 1000));
    const { result } = await approve(t, d.id);
    expect(result).toMatchObject({ status: "failed_before_send" });
    expect((await t.deps.stores.sends.byApproval(d.id))!.state).toBe("failed_before_send");
    expect((await t.deps.stores.reviews.list({ kind: "outreach_draft", status: "pending" }))).toHaveLength(1);
  });

  it("refuses opted-out recipients before deciding; manual channels await a manual send", async () => {
    const t = makeTestDeps();
    const optedOut = seed(t, { consent: { emailOptOut: true, whatsappConsent: false } });
    const d1 = await draft(t, optedOut.id);
    await expect(approve(t, d1.id)).rejects.toBeInstanceOf(ReviewValidationError);
    expect((await t.deps.stores.reviews.get(d1.id))!.status).toBe("pending");
    expect(await t.deps.stores.sends.byApproval(d1.id)).toBeNull();

    const lead = seed(t, { email: "x@beta.example" });
    const d2 = await draft(t, lead.id, "linkedin");
    const { result } = await approve(t, d2.id);
    expect(result).toEqual({ awaitingManualSend: true, channel: "linkedin" });
    expect(t.crm.sentEmails).toHaveLength(0);
    expect(await markManualSent(t.deps, d2.id, "linkedin", "rep_1")).toEqual({ status: "sent", alreadyRecorded: false });
    expect(await markManualSent(t.deps, d2.id, "linkedin", "rep_1")).toEqual({ status: "sent", alreadyRecorded: true });
    expect(t.crm.leads.get(lead.id)!.status).toBe("contacted");
  });

  it("a salesperson cannot decide someone else's item; rejection keeps the lead's next action", async () => {
    const t = makeTestDeps();
    const lead = seed(t, { nextAction: "Call", nextActionAt: "2026-03-03T05:30:00.000Z" });
    const d = await draft(t, lead.id);
    await expect(approve(t, d.id, undefined, "rep_2")).rejects.toBeInstanceOf(ForbiddenError);
    const { item } = await applyReviewDecision(t.deps, d.id, { status: "rejected", by: "rep_1", role: "salesperson", note: "Too generic" });
    expect(item.decisionNote).toBe("Too generic");
    expect(t.crm.leads.get(lead.id)!.nextActionAt).toBe("2026-03-03T05:30:00.000Z");
    expect(t.bus.queue.some((e) => e.event_type === "review.rejected")).toBe(true);
  });
});

describe("other review kinds", () => {
  it("lead_quality adopt maps the legacy status and keeps the owner; stale escalation needs a manager", async () => {
    const t = makeTestDeps();
    const legacy = t.crm.addLead({ lastName: "Old", company: "Legacy Inc", status: null, legacyStatus: "Contacted", ownerId: "rep_2", salesOsManaged: false });
    const lq = await t.deps.stores.reviews.create({
      kind: "lead_quality", record: { type: "lead", id: legacy.id }, assigneeId: "mgr_1", title: "Adopt?",
      payload: { reason: "adopt_legacy", input: {}, candidates: [{ type: "lead", id: legacy.id }] }, idempotencyKey: "lq:adopt:1",
    });
    await expect(applyReviewDecision(t.deps, lq.id, { status: "approved", by: "mgr_1", role: "manager", edits: { action: "adopt" } }))
      .rejects.toBeInstanceOf(ReviewValidationError);
    const { result } = await applyReviewDecision(t.deps, lq.id, { status: "approved", by: "mgr_1", role: "manager", edits: { action: "adopt", targetId: legacy.id } });
    const l = t.crm.leads.get(legacy.id)!;
    expect(l.salesOsManaged).toBe(true);
    expect(l.ownerId).toBe("rep_2");
    expect(result).toMatchObject({ action: "adopt", leadId: legacy.id });

    const st = await t.deps.stores.reviews.create({
      kind: "stale_escalation", record: { type: "lead", id: legacy.id }, assigneeId: "rep_2", title: "Stale",
      payload: { daysSinceActivity: 9, level: "manager" }, idempotencyKey: "stale:1",
    });
    await expect(applyReviewDecision(t.deps, st.id, { status: "approved", by: "rep_2", role: "salesperson" })).rejects.toBeInstanceOf(ForbiddenError);
    expect((await applyReviewDecision(t.deps, st.id, { status: "approved", by: "mgr_1", role: "manager" })).result).toEqual({ acknowledged: true });
  });

  it("markReplied publishes outreach.response", async () => {
    const t = makeTestDeps({ registry: {} });
    await markReplied(t.deps, { type: "lead", id: "lead_x" }, "linkedin", "rep_1", "Interested");
    expect(t.bus.queue.map((e) => e.event_type)).toEqual(["outreach.response"]);
    expect(t.bus.queue[0]!.data).toMatchObject({ channel: "linkedin", note: "Interested" });
  });
});
