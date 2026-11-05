/** Regressions for the hitl-safety and review-decision findings (#1-#4, #6, #12). */
import { describe, expect, it } from "vitest";
import { TransientError } from "../../src/ports/index.js";
import { applyReviewDecision, ForbiddenError, ReviewValidationError, type Role } from "../../src/review/actions.js";
import type { EnrichedLeadInput } from "../../src/schemas/canonical.js";
import { makeTestDeps, type TestDeps } from "../helpers/deps.js";

const input: EnrichedLeadInput = {
  source: "clay", sourceRecordId: "clay:t1:r9", enrichedAt: "2026-03-01T10:00:00.000Z",
  person: { firstName: "Asha", lastName: "Patel", title: "CFO", email: "asha@acme.io" },
  company: { name: "Acme", domain: "acme.io", industry: "SaaS", employeeCount: 50, country: "US", countries: ["US"] },
  signals: {},
};

const decide = (t: TestDeps, id: string, edits: Record<string, unknown> | undefined, by = "rep_1", role: Role = "salesperson") =>
  applyReviewDecision(t.deps, id, { status: "approved", by, role, ...(edits ? { edits } : {}) });

function lq(t: TestDeps, candidates: { type: "lead"; id: string }[], reason = "adopt_legacy", assigneeId = "rep_1") {
  return t.deps.stores.reviews.create({
    kind: "lead_quality", record: { type: "lead", id: candidates[0]?.id ?? "x" }, assigneeId, title: "lq",
    payload: { reason, input, candidates }, idempotencyKey: `lq:${reason}:${candidates.map((c) => c.id).join(",")}`,
  });
}

describe("regression #1: lead_quality targetId must be a candidate the approver may act on", () => {
  it("rejects adopt/merge_into of a lead outside the candidates or owned by another rep", async () => {
    const t = makeTestDeps();
    const mine = t.crm.addLead({ lastName: "Mine", company: "A", ownerId: "rep_1", salesOsManaged: false });
    const theirs = t.crm.addLead({ lastName: "Theirs", company: "B", ownerId: "rep_2", salesOsManaged: false });

    const item = await lq(t, [{ type: "lead", id: mine.id }]);
    await expect(decide(t, item.id, { action: "adopt", targetId: theirs.id })).rejects.toBeInstanceOf(ReviewValidationError);
    await expect(decide(t, item.id, { action: "merge_into", targetId: theirs.id })).rejects.toBeInstanceOf(ReviewValidationError);
    expect(t.crm.leads.get(theirs.id)!.salesOsManaged).toBe(false);
    expect((await t.deps.stores.reviews.get(item.id))!.status).toBe("pending");

    // Even as a listed candidate, a salesperson cannot adopt another rep's lead.
    const both = await lq(t, [{ type: "lead", id: mine.id }, { type: "lead", id: theirs.id }]);
    await expect(decide(t, both.id, { action: "adopt", targetId: theirs.id })).rejects.toBeInstanceOf(ForbiddenError);
    // A manager can.
    const r = await decide(t, both.id, { action: "adopt", targetId: theirs.id }, "mgr_1", "manager");
    expect(r.result).toMatchObject({ action: "adopt", leadId: theirs.id });
    expect(t.crm.leads.get(theirs.id)!.salesOsManaged).toBe(true);
  });

  it("still lets the owner adopt their own candidate lead", async () => {
    const t = makeTestDeps();
    const mine = t.crm.addLead({ lastName: "Mine", company: "A", ownerId: "rep_1", salesOsManaged: false });
    const item = await lq(t, [{ type: "lead", id: mine.id }]);
    await decide(t, item.id, { action: "adopt", targetId: mine.id });
    expect(t.crm.leads.get(mine.id)!.salesOsManaged).toBe(true);
  });
});

describe("regression #2: lead_quality create_new ownerId override", () => {
  it("is refused for a salesperson and for unknown users, allowed for a manager with an active user", async () => {
    const t = makeTestDeps();
    const a = await lq(t, [], "invalid_record");
    await expect(decide(t, a.id, { action: "create_new", ownerId: "rep_2" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(decide(t, a.id, { action: "create_new", ownerId: "ghost" }, "mgr_1", "manager")).rejects.toBeInstanceOf(ReviewValidationError);
    expect(t.crm.leads.size).toBe(0);
    const r = await decide(t, a.id, { action: "create_new", ownerId: "rep_2" }, "mgr_1", "manager");
    expect(r.result).toMatchObject({ action: "create_new", ownerId: "rep_2" });
  });

  it("defaults to the item's assignee when no override is given", async () => {
    const t = makeTestDeps();
    const a = await lq(t, [], "invalid_record");
    const r = await decide(t, a.id, { action: "create_new" });
    expect(r.result).toMatchObject({ ownerId: "rep_1" });
  });
});

describe("regression #3: handover approval requires the deal to be won", () => {
  async function handover(t: TestDeps, stage: "won" | "negotiation") {
    const opp = t.crm.addOpportunity({ name: "Acme deal", stage, ownerId: "rep_1", salesOsManaged: true });
    const item = await t.deps.stores.reviews.create({
      kind: "handover", record: { type: "opportunity", id: opp.id }, assigneeId: "rep_1", title: "handover",
      payload: { opportunityId: opp.id, checklist: [{ item: "Scope agreed", done: true }], receivingOwnerId: "rep_2" },
      idempotencyKey: `ho:${opp.id}`,
    });
    return { opp, item };
  }

  it("refuses a stale handover when the deal was moved back from won", async () => {
    const t = makeTestDeps();
    const { opp, item } = await handover(t, "negotiation");
    await expect(decide(t, item.id, undefined)).rejects.toBeInstanceOf(ReviewValidationError);
    expect(t.crm.opportunities.get(opp.id)!.stage).toBe("negotiation");
    expect((await t.deps.stores.reviews.get(item.id))!.status).toBe("pending");
  });

  it("moves a won deal to delivery_in_progress", async () => {
    const t = makeTestDeps();
    const { opp, item } = await handover(t, "won");
    await decide(t, item.id, undefined);
    expect(t.crm.opportunities.get(opp.id)!.stage).toBe("delivery_in_progress");
  });
});

describe("regression #4: an edited toEmail is checked against the recipient's own consent", () => {
  it("refuses to send to an opted-out contact even though the draft's lead has consent", async () => {
    const t = makeTestDeps();
    const lead = t.crm.addLead({ lastName: "Lead", company: "Beta", email: "lena@beta.example", ownerId: "rep_1", status: "assigned", salesOsManaged: true });
    t.crm.addContact({ lastName: "Optout", email: "no@other.example", consent: { emailOptOut: true, whatsappConsent: false } });
    const d = await t.deps.stores.reviews.create({
      kind: "outreach_draft", record: { type: "lead", id: lead.id }, assigneeId: "rep_1", title: "draft",
      payload: { channel: "email", sequenceStep: 0, subject: "Hi", body: "Hello", talkingPoints: [], toEmail: "lena@beta.example" },
      idempotencyKey: "od:consent",
    });
    await expect(decide(t, d.id, { toEmail: "NO@other.example" })).rejects.toBeInstanceOf(ReviewValidationError);
    expect(t.crm.sentEmails).toHaveLength(0);
  });
});

describe("regression #6: a failed side effect after the decision leaves a retryable item", () => {
  it("lead_conversion with a 429 on convert reopens a pending copy", async () => {
    const t = makeTestDeps();
    const lead = t.crm.addLead({ lastName: "Lead", company: "Beta", email: "l@beta.example", ownerId: "rep_1", status: "contacted", salesOsManaged: true });
    const item = await t.deps.stores.reviews.create({
      kind: "lead_conversion", record: { type: "lead", id: lead.id }, assigneeId: "mgr_1", title: "convert",
      payload: { leadId: lead.id, dealName: "Beta - Advisory" }, idempotencyKey: `conv:${lead.id}`,
    });
    t.crm.failNext("convertLead", new TransientError("429"));
    const err = await decide(t, item.id, undefined, "mgr_1", "manager").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TransientError);
    const reopenedId = (err as { reopenedReviewId?: string }).reopenedReviewId;
    expect(reopenedId).toBeTruthy();
    const reopened = await t.deps.stores.reviews.get(reopenedId!);
    expect(reopened).toMatchObject({ status: "pending", kind: "lead_conversion" });
    expect(reopened!.payload).toMatchObject({ reopenedFrom: item.id, leadId: lead.id });

    // The retry applies the decision.
    const r = await decide(t, reopenedId!, undefined, "mgr_1", "manager");
    expect(r.result).toMatchObject({ opportunityId: expect.any(String) });
  });
});

describe("regression #12: approving a send_unknown needs an explicit outcome", () => {
  it("a bare approve is a 422 and does not reopen a resend draft", async () => {
    const t = makeTestDeps();
    const su = await t.deps.stores.reviews.create({
      kind: "send_unknown", record: { type: "lead", id: "L1" }, assigneeId: "rep_1", title: "su",
      payload: { draftReviewId: "rev_x", attemptId: "snd_x", error: "timeout" }, idempotencyKey: "su:rev_x",
    });
    const err = await decide(t, su.id, undefined).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReviewValidationError);
    expect((err as { statusCode?: number }).statusCode).toBe(422);
    expect((await t.deps.stores.reviews.get(su.id))!.status).toBe("pending");
    expect(await t.deps.stores.reviews.list({ kind: "outreach_draft" })).toHaveLength(0);
  });
});
