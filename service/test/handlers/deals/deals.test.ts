import { describe, expect, it } from "vitest";
import { applyReviewDecision, EvidenceMissingError, ForbiddenError } from "../../../src/review/actions.js";
import { verifyEvidence } from "../../../src/handlers/call-completed.js";
import { meeting, publish, seedDeal, seedLead, setup, SENTENCES } from "./fixtures.js";

const richExtraction = () => ({
  fields: [
    { field: "problemStatement", value: "Invoice reconciliation is manual", confidence: "high",
      evidence: [{ quote: "invoice reconciliation is fully manual today", speaker: "Priya Buyer", startSeconds: 12 }] },
    { field: "timeline", value: "lt_30d", confidence: "low",
      evidence: [{ quote: "We need something live within the next month." }] },
    { field: "budgetSignal", value: "confirmed", confidence: "high",
      evidence: [{ quote: "We have approved a $50k budget for Q2" }] }, // hallucinated
    { field: "nextStep", value: null, confidence: "low", evidence: [] },
  ],
  summary: "Manual reconciliation; wants a fix within a month.",
  actionItems: ["Send case study"],
  stageSignals: { proposalSent: false, demoDone: false, termsDiscussed: false, commitment: false, lostSignal: false },
});

describe("call.completed (AC5, AC6)", () => {
  it("AC5: links a meeting to the right contact's deal, ignoring internal attendees", async () => {
    const t = setup();
    const { opp } = seedDeal(t);
    t.crm.addOpportunity({ name: "Other deal", stage: "discovery", accountId: "account_other", ownerId: "rep_2", salesOsManaged: true });
    t.fireflies.addMeeting(meeting("ff_1", ["rep1@example.com", "Priya@Acme.example"]));
    const out = await publish(t, "call.completed", { type: "conversation", id: "ff_1" }, "call:ff_1", { providerRef: "ff_1" });
    expect(out.map((o) => o.status)).toEqual(["done"]);
    const [item] = await t.deps.stores.reviews.list({ kind: "discovery_facts" });
    expect(item!.record).toEqual({ type: "opportunity", id: opp.id });
    expect(item!.assigneeId).toBe("rep_1");
    expect(item!.payload.proposedConversion).toBe(false);
    expect(t.notifier.forUser("rep_1")).toHaveLength(1);
  });

  it("AC5: an unmatched meeting goes to the review queue for a manager", async () => {
    const t = setup();
    t.fireflies.addMeeting(meeting("ff_2", ["stranger@nowhere.example"]));
    await publish(t, "call.completed", { type: "conversation", id: "ff_2" }, "call:ff_2", { providerRef: "ff_2" });
    const lq = await t.deps.stores.reviews.list({ kind: "lead_quality" });
    expect(lq).toHaveLength(1);
    expect(lq[0]!.assigneeId).toBe("mgr_1");
    expect(lq[0]!.record).toEqual({ type: "conversation", id: "ff_2" });
    expect(await t.deps.stores.reviews.list({ kind: "discovery_facts" })).toHaveLength(0);
    expect(t.llm.callsFor("discovery_extraction")).toHaveLength(0);
  });

  it("AC6: no CRM write before approval; low confidence flagged; hallucinated evidence dropped", async () => {
    const t = setup();
    const { opp } = seedDeal(t);
    t.llm.setResponder("discovery_extraction", richExtraction);
    t.fireflies.addMeeting(meeting("ff_3", ["priya@acme.example"]));
    await publish(t, "call.completed", { type: "conversation", id: "ff_3" }, "call:ff_3", { providerRef: "ff_3" });

    expect(t.crm.writeCount).toBe(0);
    const [item] = await t.deps.stores.reviews.list({ kind: "discovery_facts" });
    const fields = item!.payload.fields as { field: string; requiresValidation: boolean; confidence: string }[];
    expect(fields.map((f) => f.field).sort()).toEqual(["problemStatement", "timeline"]);
    expect(fields.find((f) => f.field === "timeline")!.requiresValidation).toBe(true);
    expect(item!.payload.droppedFields).toEqual(["budgetSignal"]);
    const conv = await t.deps.stores.conversations.byProviderRef("ff_3");
    expect(conv?.linked).toEqual({ type: "opportunity", id: opp.id });
    expect(JSON.stringify(conv?.extraction)).not.toContain("fully manual today.\""); // no raw transcript stored

    // Approve only problemStatement + the human-ticked timeline.
    const { result } = await applyReviewDecision(t.deps, item!.id, {
      status: "approved", by: "rep_1", role: "salesperson", edits: { include: ["problemStatement", "timeline"] },
    });
    const after = t.crm.opportunities.get(opp.id)!;
    expect(after.discovery).toMatchObject({ problemStatement: "Invoice reconciliation is manual", timeline: "lt_30d" });
    expect(after.discovery.budgetSignal).toBeUndefined();
    expect(after.stage).toBe("discovery");
    expect(after.nextActionAt).toBeDefined();
    expect([...t.crm.notes.values()].some((n) => n.linked.id === opp.id)).toBe(true);
    expect(t.crm.conversations.size).toBe(1);
    expect((result as { appliedFields: string[] }).appliedFields.sort()).toEqual(["problemStatement", "timeline"]);
    const audit = await t.deps.stores.audit.forRecord({ type: "opportunity", id: opp.id });
    expect(audit.some((a) => a.actorType === "human" && a.actorId === "rep_1" && "discovery.timeline" in a.fields)).toBe(true);
  });

  it("transcript not ready -> retried (TransientError), then processed", async () => {
    const t = setup();
    seedDeal(t);
    let calls = 0;
    const orig = t.fireflies.getMeeting.bind(t.fireflies);
    t.fireflies.getMeeting = async (ref) => { calls++; return calls === 1 ? null : orig(ref); };
    t.fireflies.addMeeting(meeting("ff_4", ["priya@acme.example"]));
    const out = await publish(t, "call.completed", { type: "conversation", id: "ff_4" }, "call:ff_4", { providerRef: "ff_4" });
    expect(out[0]).toMatchObject({ status: "done", attempts: 2 });
  });

  it("no transcript ever (deleted / private / silent recording): waits ~90 min, then finishes quietly, not a failed event", async () => {
    const t = setup();
    seedDeal(t);
    let calls = 0;
    // Each try happens ~25 minutes after the last one.
    t.fireflies.getMeeting = async () => { calls++; t.clock.advance(25 * 60_000); return null; };
    const out = await publish(t, "call.completed", { type: "conversation", id: "ff_gone" }, "call:ff_gone", { providerRef: "ff_gone" });
    expect(out[0]).toMatchObject({ status: "done" });
    expect(calls).toBe(4); // 25, 50, 75 min: not yet; 100 min: past the wait
    expect(await t.deps.stores.deadLetters.count({ pending: true })).toBe(0);
  });

  it("an old failed 'transcript not ready' event sent again finishes quietly", async () => {
    const t = setup();
    t.fireflies.getMeeting = async () => null;
    const out = await publish(t, "call.completed", { type: "conversation", id: "ff_old" }, "call:ff_old", { providerRef: "ff_old" });
    expect(out[0]).toMatchObject({ status: "dead_lettered" }); // the clock never moved: every try was inside the wait
    t.clock.advance(3 * 3_600_000);
    const [dl] = await t.deps.stores.deadLetters.list(10, { pending: true });
    expect(await t.dispatcher.replay(dl!.id)).toMatchObject({ status: "done" });
  });

  it("verifyEvidence matches case-insensitively across whitespace", () => {
    const { kept, dropped } = verifyEvidence([
      { field: "useCase", value: "x", confidence: "high", evidence: [{ quote: "OUR CFO has   set aside budget" }] },
      { field: "painImpact", value: "y", confidence: "high", evidence: [{ quote: "made up" }] },
    ], SENTENCES);
    expect(kept.map((f) => f.field)).toEqual(["useCase"]);
    expect(dropped).toEqual(["painImpact"]);
  });
});

describe("meeting.scheduled and conversion", () => {
  it("builds the brief, notifies the owner, proposes conversion; approval gives a managed deal at discovery", async () => {
    const t = setup();
    const lead = seedLead(t);
    const out = await publish(t, "meeting.scheduled", { type: "event", id: "ev_1" }, "mtg:ev_1",
      { eventId: "ev_1", attendeeEmails: ["lena@beta.example", "rep1@example.com"], startAt: "2026-03-03T10:00:00.000Z" });
    expect(out[0]!.status).toBe("done");
    const note = t.notifier.forUser("rep_1")[0]!;
    expect(note.link).toContain(`/brief/lead/${lead.id}`);
    const [conv] = await t.deps.stores.reviews.list({ kind: "lead_conversion" });
    expect(conv!.idempotencyKey).toBe(`conv:${lead.id}`);
    expect(t.crm.leads.get(lead.id)!.converted).toBe(false); // nothing converted before approval

    const { result } = await applyReviewDecision(t.deps, conv!.id, { status: "approved", by: "rep_1", role: "salesperson" });
    const oppId = (result as { opportunityId: string }).opportunityId;
    const opp = t.crm.opportunities.get(oppId)!;
    expect(opp.stage).toBe("discovery");
    expect(opp.salesOsManaged).toBe(true);
    expect(t.crm.leads.get(lead.id)!.converted).toBe(true);
    expect((await t.crm.openTasks({ type: "opportunity", id: oppId })).length).toBeGreaterThan(0);
  });

  it("an unlinked meeting creates a lead_quality review", async () => {
    const t = setup();
    await publish(t, "meeting.scheduled", { type: "event", id: "ev_2" }, "mtg:ev_2", { eventId: "ev_2", attendeeEmails: ["x@unknown.example"] });
    const lq = await t.deps.stores.reviews.list({ kind: "lead_quality" });
    expect(lq).toHaveLength(1);
    expect(lq[0]!.idempotencyKey).toBe("lq:mtg:ev_2");
  });

  it("call.completed on a lead proposes conversion; approving discovery converts and supersedes the meeting proposal", async () => {
    const t = setup();
    const lead = seedLead(t);
    t.llm.setResponder("discovery_extraction", richExtraction);
    await publish(t, "meeting.scheduled", { type: "event", id: "ev_3" }, "mtg:ev_3", { eventId: "ev_3", attendeeEmails: ["lena@beta.example"] });
    t.fireflies.addMeeting(meeting("ff_5", ["lena@beta.example"]));
    await publish(t, "call.completed", { type: "conversation", id: "ff_5" }, "call:ff_5", { providerRef: "ff_5" });
    const [df] = await t.deps.stores.reviews.list({ kind: "discovery_facts" });
    expect(df!.payload.proposedConversion).toBe(true);
    const { result } = await applyReviewDecision(t.deps, df!.id, {
      status: "approved", by: "rep_1", role: "salesperson", edits: { include: ["problemStatement"] },
    });
    const r = result as { opportunityId: string; converted: boolean };
    expect(r.converted).toBe(true);
    expect(t.crm.opportunities.get(r.opportunityId)!.discovery.problemStatement).toBeTruthy();
    const [conv] = await t.deps.stores.reviews.list({ kind: "lead_conversion" });
    expect(conv!.status).toBe("superseded");
    expect(t.crm.leads.get(lead.id)!.converted).toBe(true);
  });
});

describe("stage suggestions (AC7)", () => {
  it("missing evidence -> 422 and the suggestion stays actionable; with evidence it succeeds", async () => {
    const t = setup();
    const { opp } = seedDeal(t, { stage: "demo_presentation", nextActionAt: "2026-03-05T05:30:00.000Z" });
    await publish(t, "opportunity.stage_candidate", { type: "opportunity", id: opp.id }, "stgc:1",
      { opportunityId: opp.id, to: "proposal", evidence: "A proposal was sent." });
    expect(t.crm.opportunities.get(opp.id)!.stage).toBe("demo_presentation"); // never changed by the handler
    const tasks = await t.crm.openTasks({ type: "opportunity", id: opp.id });
    expect(tasks.some((x) => x.type === "stage_review")).toBe(true);
    const [sug] = await t.deps.stores.reviews.list({ kind: "stage_suggestion" });

    const err = await applyReviewDecision(t.deps, sug!.id, { status: "approved", by: "rep_1", role: "salesperson" }).catch((e) => e);
    expect(err).toBeInstanceOf(EvidenceMissingError);
    expect(err.statusCode).toBe(422);
    expect(err.missing).toContain("amount");
    expect(t.crm.opportunities.get(opp.id)!.stage).toBe("demo_presentation");
    const pending = await t.deps.stores.reviews.list({ kind: "stage_suggestion", status: "pending" });
    expect(pending.map((p) => p.id)).toEqual([err.reopenedReviewId]);
    expect((await t.deps.stores.audit.forRecord({ type: "opportunity", id: opp.id })).some((a) => a.action === "opportunity.transition_stage")).toBe(false);

    await applyReviewDecision(t.deps, err.reopenedReviewId, {
      status: "approved", by: "rep_1", role: "salesperson", edits: { amount: 12000, stageEvidence: "Proposal v1 emailed on 1 March" },
    });
    const after = t.crm.opportunities.get(opp.id)!;
    expect(after.stage).toBe("proposal");
    expect(after.amount).toBe(12000);
    expect((await t.crm.openTasks({ type: "opportunity", id: opp.id })).some((x) => x.type === "stage_review")).toBe(false);
  });

  it("a salesperson cannot approve a move to won", async () => {
    const t = setup();
    const { opp } = seedDeal(t, { stage: "negotiation" });
    await publish(t, "opportunity.stage_candidate", { type: "opportunity", id: opp.id }, "stgc:2", { opportunityId: opp.id, to: "won", evidence: "Signed" });
    const [sug] = await t.deps.stores.reviews.list({ kind: "stage_suggestion" });
    await expect(applyReviewDecision(t.deps, sug!.id, { status: "approved", by: "rep_1", role: "salesperson" })).rejects.toBeInstanceOf(ForbiddenError);
    expect((await t.deps.stores.reviews.get(sug!.id))!.status).toBe("pending");
  });
});

describe("won and lost (AC8)", () => {
  it("won -> handover review and tasks; stage does not change until handover approval", async () => {
    const t = setup();
    const { opp } = seedDeal(t, { stage: "negotiation", amount: 20000 });
    await publish(t, "opportunity.stage_candidate", { type: "opportunity", id: opp.id }, "stgc:3", { opportunityId: opp.id, to: "won", evidence: "PO received" });
    const [sug] = await t.deps.stores.reviews.list({ kind: "stage_suggestion" });
    await applyReviewDecision(t.deps, sug!.id, { status: "approved", by: "mgr_1", role: "manager" });
    await t.drain();

    let cur = t.crm.opportunities.get(opp.id)!;
    expect(cur.stage).toBe("won");
    expect(cur.handoverStatus).toBe("pending");
    const [ho] = await t.deps.stores.reviews.list({ kind: "handover" });
    expect(ho).toBeDefined();
    const checklist = ho!.payload.checklist as { item: string; done: boolean }[];
    expect(checklist).toHaveLength(t.config.policy.handoverChecklist.length);
    const hoTasks = (await t.crm.openTasks({ type: "opportunity", id: opp.id })).filter((x) => x.type === "handover");
    expect(hoTasks).toHaveLength(checklist.length);

    // Re-delivery of opportunity.won is idempotent.
    await publish(t, "opportunity.won", { type: "opportunity", id: opp.id }, "won:again", { opportunityId: opp.id });
    expect((await t.crm.openTasks({ type: "opportunity", id: opp.id })).filter((x) => x.type === "handover")).toHaveLength(checklist.length);

    // Incomplete checklist -> 422, nothing changes.
    const err = await applyReviewDecision(t.deps, ho!.id, {
      status: "approved", by: "rep_1", role: "salesperson", edits: { checklist, receivingOwnerId: "rep_2" },
    }).catch((e) => e);
    expect(err.statusCode).toBe(422);
    expect(t.crm.opportunities.get(opp.id)!.stage).toBe("won");

    await applyReviewDecision(t.deps, ho!.id, {
      status: "approved", by: "rep_1", role: "salesperson",
      edits: { checklist: checklist.map((c) => ({ ...c, done: true })), receivingOwnerId: "rep_2" },
    });
    cur = t.crm.opportunities.get(opp.id)!;
    expect(cur.stage).toBe("delivery_in_progress");
    expect(cur.handoverStatus).toBe("confirmed");
    expect(cur.handoverOwnerId).toBe("rep_2");
    expect((await t.crm.openTasks({ type: "opportunity", id: opp.id })).filter((x) => x.type === "handover")).toHaveLength(0);
  });

  it("lost without a reason -> task for the owner; nurture-eligible reason -> reactivation task", async () => {
    const t = setup();
    const { opp } = seedDeal(t, { stage: "lost" });
    await publish(t, "opportunity.lost", { type: "opportunity", id: opp.id }, "lost:1", { opportunityId: opp.id });
    const tasks = await t.crm.openTasks({ type: "opportunity", id: opp.id });
    expect(tasks.map((x) => x.type)).toEqual(["loss_reason"]);
    expect(tasks[0]!.ownerId).toBe("rep_1");

    const opp2 = t.crm.addOpportunity({ name: "Gamma", stage: "lost", lossReason: "Price", ownerId: "rep_2", salesOsManaged: true });
    await publish(t, "opportunity.lost", { type: "opportunity", id: opp2.id }, "lost:2", { opportunityId: opp2.id });
    const t2 = await t.crm.openTasks({ type: "opportunity", id: opp2.id });
    expect(t2.map((x) => x.type)).toEqual(["reactivation"]);
    expect(Date.parse(t2[0]!.dueAt) - t.clock.now().getTime()).toBe(90 * 86_400_000);
  });
});
