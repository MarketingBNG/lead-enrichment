/** OverlayCrm (ZOHO_READ_ONLY): reads merge the local overlay; writes never reach the inner CRM. */
import { describe, expect, it } from "vitest";
import { OverlayCrm, isLocalId } from "../../../src/adapters/overlay/index.js";
import { ReadOnlyError } from "../../../src/ports/index.js";
import { readOnlyConfig } from "../../../src/container.js";
import { applyReviewDecision, markManualSent, ReviewValidationError } from "../../../src/review/actions.js";
import { makeTestDeps, type TestDeps } from "../../helpers/deps.js";

function overlayDeps(t: TestDeps) {
  const crm = new OverlayCrm({ inner: t.crm, store: t.deps.stores.overlay!, clock: t.clock, ids: t.deps.ids, policy: t.config.policy });
  const deps = { ...t.deps, crm, config: readOnlyConfig(t.config) };
  return { crm, deps };
}

describe("OverlayCrm", () => {
  it("lead patches are local: the inner CRM is never written, reads show the merged record", async () => {
    const t = makeTestDeps();
    const { crm } = overlayDeps(t);
    const zl = t.crm.addLead({ lastName: "Doe", company: "Acme", email: "doe@acme.io", status: "assigned", ownerId: "rep_1" });
    const out = await crm.updateLead(zl.id, { status: "contacted", industry: "SaaS", salesOsManaged: true });
    expect(out).toMatchObject({ id: zl.id, status: "contacted", industry: "SaaS", lastName: "Doe" });
    expect((await crm.getLead(zl.id))!.status).toBe("contacted");
    expect(t.crm.leads.get(zl.id)!.status).toBe("assigned");
    expect((await crm.findByEmails(["DOE@acme.io"])).leads[0]!.status).toBe("contacted");
    expect((await crm.listActiveLeads()).map((l) => l.id)).toContain(zl.id);
    expect(t.crm.writeCount).toBe(0);
  });

  it("creates local leads that dedupe and match like Zoho ones", async () => {
    const t = makeTestDeps();
    const { crm } = overlayDeps(t);
    const l = await crm.createLead({ source: "apollo", company: "Beta", domain: "beta.io", lastName: "Roe", email: "roe@beta.io", status: "new_enriched", salesOsManaged: true, converted: false, consent: { emailOptOut: false, whatsappConsent: false } });
    expect(isLocalId(l.id)).toBe(true);
    expect((await crm.getLead(l.id))!.email).toBe("roe@beta.io");
    expect((await crm.findMatches({ email: "roe@beta.io" })).leads.map((x) => x.id)).toEqual([l.id]);
    expect((await crm.findMatches({ lastName: "roe", domain: "www.beta.io" })).leads).toHaveLength(1);
    expect((await crm.findByEmails(["roe@beta.io"])).leads).toHaveLength(1);
    expect(t.crm.leads.size).toBe(0);
  });

  it("opportunity discovery deep-merges and stage transitions enforce evidence", async () => {
    const t = makeTestDeps();
    const { crm } = overlayDeps(t);
    const o = t.crm.addOpportunity({ name: "Deal", stage: "discovery", salesOsManaged: true, discovery: { problemStatement: "slow close" } });
    await crm.updateOpportunity(o.id, { discovery: { useCase: "automation" } });
    expect((await crm.getOpportunity(o.id))!.discovery).toEqual({ problemStatement: "slow close", useCase: "automation" });
    await expect(crm.transitionStage(o.id, "proposal", {})).rejects.toMatchObject({ name: "ZohoValidationError" });
    const moved = await crm.transitionStage(o.id, "proposal", { amount: 1000, stageEvidence: "scoped", nextActionAt: "2026-03-05T10:00:00.000Z" });
    expect(moved.stage).toBe("proposal");
    expect(moved.stageEnteredAt).toBeDefined();
    expect(t.crm.opportunities.get(o.id)!.stage).toBe("discovery");
    expect(t.crm.writeCount).toBe(0);
  });

  it("tasks, notes, activities and conversations live in the overlay", async () => {
    const t = makeTestDeps();
    const { crm } = overlayDeps(t);
    const zl = t.crm.addLead({ lastName: "Doe", company: "Acme" });
    const ref = { type: "lead" as const, id: zl.id };
    const zohoTask = await t.crm.createTask({ subject: "old", type: "call", dueAt: "2026-03-03T10:00:00.000Z", ownerId: "rep_1", linked: ref, source: "human" });
    const before = t.crm.writeCount;
    const local = await crm.createTask({ subject: "new", type: "email", dueAt: "2026-03-04T10:00:00.000Z", ownerId: "rep_1", linked: ref, source: "system" });
    expect((await crm.openTasks(ref)).map((x) => x.id).sort()).toEqual([local.id, zohoTask.id].sort());
    await crm.completeTask(zohoTask.id);
    await crm.completeTask(local.id);
    expect(await crm.openTasks(ref)).toEqual([]);
    expect(t.crm.tasks.get(zohoTask.id)!.status).toBe("open"); // Zoho untouched
    await crm.addNote(ref, "n", "body");
    expect(await t.deps.stores.overlay!.notesFor(ref)).toHaveLength(1);
    await crm.logActivity({ type: "email", channel: "email", timestamp: "2026-03-02T06:00:00.000Z", linked: ref, outcome: "sent" });
    expect((await crm.recentActivities(ref, 5)).map((a) => a.outcome)).toEqual(["sent"]);
    const c1 = await crm.upsertConversation({ leadId: zl.id, providerRef: "ff1", meetingTime: "2026-03-02T06:00:00.000Z", summary: "a", confidence: "high" });
    const c2 = await crm.upsertConversation({ leadId: zl.id, providerRef: "ff1", meetingTime: "2026-03-02T06:00:00.000Z", summary: "b", confidence: "high" });
    expect(c2.id).toBe(c1.id);
    expect(t.crm.writeCount).toBe(before);
  });

  it("converts a lead locally and idempotently", async () => {
    const t = makeTestDeps();
    const { crm } = overlayDeps(t);
    const zl = t.crm.addLead({ lastName: "Doe", company: "Acme", domain: "acme.io", ownerId: "rep_1", status: "engaged", salesOsManaged: true });
    const r1 = await crm.convertLead(zl.id, "Acme deal");
    const r2 = await crm.convertLead(zl.id, "Acme deal");
    expect(r2).toEqual(r1);
    expect([r1.accountId, r1.contactId, r1.opportunityId].every(isLocalId)).toBe(true);
    const opp = (await crm.getOpportunity(r1.opportunityId))!;
    expect(opp).toMatchObject({ name: "Acme deal", stage: "discovery", accountId: r1.accountId, ownerId: "rep_1" });
    expect(Object.keys(opp).some((k) => k.startsWith("_"))).toBe(false);
    expect((await crm.getLead(zl.id))!.converted).toBe(true);
    expect((await crm.openOpportunitiesForAccount(r1.accountId)).map((o) => o.id)).toEqual([r1.opportunityId]);
    expect(t.crm.writeCount).toBe(0);
  });

  it("sendEmail throws ReadOnlyError and never reaches the inner CRM", async () => {
    const t = makeTestDeps();
    const { crm } = overlayDeps(t);
    await expect(crm.sendEmail({ approvalId: "a", to: "x@y.z", subject: "s", body: "b", fromUserId: "rep_1", linked: { type: "lead", id: "L" } }))
      .rejects.toBeInstanceOf(ReadOnlyError);
    expect(t.crm.sentEmails).toHaveLength(0);
  });
});

describe("read-only outreach", () => {
  async function draft(t: TestDeps, leadId: string, key = "od:ro") {
    return t.deps.stores.reviews.create({
      kind: "outreach_draft", record: { type: "lead", id: leadId }, assigneeId: "rep_1", title: "draft",
      payload: { channel: "email", sequenceStep: 0, subject: "Hi", body: "Hello", talkingPoints: [] }, idempotencyKey: key,
    });
  }

  it("approving an email draft never sends; Mark sent logs a local activity audited as 'overlay'", async () => {
    const t = makeTestDeps();
    const { deps } = overlayDeps(t);
    const lead = t.crm.addLead({ lastName: "Lead", company: "Beta", email: "lena@beta.example", ownerId: "rep_1", status: "assigned", salesOsManaged: true });
    const d = await draft(t, lead.id);
    const { result } = await applyReviewDecision(deps, d.id, { status: "approved", by: "rep_1", role: "salesperson" });
    expect(result).toMatchObject({ awaitingManualSend: true, channel: "email", instructions: expect.stringMatching(/copy and send from your mailbox/i) });
    expect(t.crm.sentEmails).toHaveLength(0);
    expect(await deps.stores.sends.byApproval(d.id)).toBeNull();

    expect(await markManualSent(deps, d.id, "email", "rep_1")).toEqual({ status: "sent", alreadyRecorded: false });
    expect(await markManualSent(deps, d.id, "email", "rep_1")).toEqual({ status: "sent", alreadyRecorded: true });
    const acts = await deps.stores.overlay!.activitiesFor({ type: "lead", id: lead.id }, 10);
    expect(acts).toHaveLength(1);
    expect(acts[0]).toMatchObject({ type: "email", channel: "email" });
    expect((await deps.crm.getLead(lead.id))!.status).toBe("contacted");
    expect(t.crm.leads.get(lead.id)!.status).toBe("assigned");
    expect(t.crm.writeCount).toBe(0);
    const audit = await deps.stores.audit.forRecord({ type: "lead", id: lead.id });
    expect(audit.length).toBeGreaterThan(0);
    expect(audit.every((a) => a.source === "overlay")).toBe(true);
    expect(audit.find((a) => a.action === "activity.log")!.reason).toMatch(/^\[review:outreach_draft\]/);
  });

  it("still refuses an opted-out recipient", async () => {
    const t = makeTestDeps();
    const { deps } = overlayDeps(t);
    const lead = t.crm.addLead({ lastName: "Lead", company: "Beta", email: "no@beta.example", ownerId: "rep_1", status: "assigned", salesOsManaged: true, consent: { emailOptOut: true, whatsappConsent: false } });
    const d = await draft(t, lead.id, "od:optout");
    await expect(applyReviewDecision(deps, d.id, { status: "approved", by: "rep_1", role: "salesperson" })).rejects.toBeInstanceOf(ReviewValidationError);
    expect((await deps.stores.reviews.get(d.id))!.status).toBe("pending");
  });
});
