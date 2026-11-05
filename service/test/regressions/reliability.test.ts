/** Regressions for the idempotency/reliability findings (#5, #7-#11). */
import { describe, expect, it, vi } from "vitest";
import { OutcomeUnknownError, TransientError } from "../../src/ports/index.js";
import { applyReviewDecision, ConflictError, markManualSent } from "../../src/review/actions.js";
import { sweepSends } from "../../src/services/send.js";
import { createLeadAudited } from "../../src/services/writes.js";
import { makeEvent } from "../../src/util/envelope.js";
import type { Handler } from "../../src/deps.js";
import { makeTestDeps, type TestDeps } from "../helpers/deps.js";

function lead(t: TestDeps) {
  return t.crm.addLead({
    firstName: "Lena", lastName: "Lead", company: "Beta Co", email: "lena@beta.example", status: "assigned",
    salesOsManaged: true, ownerId: "rep_1", source: "apollo",
  });
}
function draft(t: TestDeps, leadId: string, channel = "email") {
  return t.deps.stores.reviews.create({
    kind: "outreach_draft", record: { type: "lead", id: leadId }, assigneeId: "rep_1", title: "draft",
    payload: { channel, sequenceStep: 0, subject: "Idea", body: "Hi Lena", talkingPoints: [], toEmail: "lena@beta.example" },
    idempotencyKey: `od:${leadId}:${channel}`,
  });
}
const approve = (t: TestDeps, id: string) => applyReviewDecision(t.deps, id, { status: "approved", by: "rep_1", role: "salesperson" });
const activities = (t: TestDeps) => [...t.crm.activities.values()];

describe("regression #5: post-send bookkeeping failure never reopens a sent email", () => {
  it("a 429 on logActivity after send_mail keeps the ledger 'sent', creates no resend draft, and the sweep finishes the bookkeeping", async () => {
    const t = makeTestDeps();
    const l = lead(t);
    const d = await draft(t, l.id);
    t.crm.failNext("logActivity", new TransientError("429"));
    const { result } = await approve(t, d.id);
    expect(result).toMatchObject({ status: "sent" });
    expect(t.crm.sentEmails).toHaveLength(1);
    expect((await t.deps.stores.sends.byApproval(d.id))!.state).toBe("sent");
    expect(await t.deps.stores.reviews.list({ kind: "outreach_draft", status: "pending" })).toHaveLength(0);
    expect(await t.deps.stores.reviews.list({ kind: "send_unknown" })).toHaveLength(0);

    const sweep = await sweepSends(t.deps);
    expect(sweep.recorded).toEqual([d.id]);
    expect(activities(t).filter((a) => a.type === "email")).toHaveLength(1);
    expect(t.crm.leads.get(l.id)!.status).toBe("contacted");
    // Re-running the sweep does nothing more.
    expect((await sweepSends(t.deps)).recorded).toEqual([]);
    expect(activities(t).filter((a) => a.type === "email")).toHaveLength(1);
    expect(t.crm.sentEmails).toHaveLength(1);
  });

  it("the ledger cannot leave 'sent'", async () => {
    const t = makeTestDeps();
    const { attempt } = await t.deps.stores.sends.begin("rev_z");
    await t.deps.stores.sends.finish(attempt.id, "sent", { messageId: "M1" });
    await t.deps.stores.sends.finish(attempt.id, "failed_before_send", { error: "late" });
    expect((await t.deps.stores.sends.byApproval("rev_z"))!.state).toBe("sent");
  });
});

describe("regression #7: an interrupted event never leaves its idempotency key silently claimed", () => {
  it("a store error during processing dead-letters the event", async () => {
    const t = makeTestDeps({ registry: { "crm.updated": async () => {} } });
    const ev = makeEvent(t.deps, { type: "crm.updated", source: "zoho", object: { type: "lead", id: "L1" }, key: "k-store" });
    const spy = vi.spyOn(t.deps.stores.events, "incrementAttempts").mockRejectedValueOnce(new Error("pg down"));
    const out = await t.dispatcher.process(ev);
    spy.mockRestore();
    expect(out.status).toBe("dead_lettered");
    expect(await t.deps.stores.deadLetters.count()).toBe(1);
  });

  it("sweepStuck dead-letters events stuck in processing past the threshold, and replay re-runs them", async () => {
    let calls = 0;
    const handler: Handler = async () => { calls++; };
    const t = makeTestDeps({ registry: { "crm.updated": handler } });
    const ev = makeEvent(t.deps, { type: "crm.updated", source: "zoho", object: { type: "lead", id: "L1" }, key: "k-stuck" });
    // Simulate a crash mid-processing: key claimed, status processing, no completion.
    await t.deps.stores.events.claim(ev.idempotency_key, ev.event_id);
    await t.deps.stores.events.record(ev, "processing");
    expect((await t.dispatcher.process({ ...ev, event_id: "evt_redelivery" })).status).toBe("skipped_duplicate");

    expect((await t.dispatcher.sweepStuck(60 * 60_000)).deadLettered).toEqual([]);
    t.clock.advance(2 * 60 * 60_000);
    expect((await t.dispatcher.sweepStuck(60 * 60_000)).deadLettered).toEqual([ev.event_id]);
    const [dl] = await t.deps.stores.deadLetters.list();
    expect(dl!.reason).toMatch(/^stuck_processing/);
    expect((await t.dispatcher.replay(dl!.id)).status).toBe("done");
    expect(calls).toBe(1);
  });
});

describe("regression #8: a send stuck in 'attempting' gets a send_unknown review", () => {
  it("sweepSends marks it unknown and creates su:<approvalId>, never resending", async () => {
    const t = makeTestDeps();
    const d = await draft(t, lead(t).id);
    await t.deps.stores.reviews.decide(d.id, { status: "approved", by: "rep_1" });
    await t.deps.stores.sends.begin(d.id); // process died here, before finish()
    expect((await sweepSends(t.deps)).unknown).toEqual([]); // not yet past the HTTP timeout
    t.clock.advance(11 * 60_000);
    expect((await sweepSends(t.deps)).unknown).toEqual([d.id]);
    expect((await t.deps.stores.sends.byApproval(d.id))!.state).toBe("unknown");
    const su = await t.deps.stores.reviews.list({ kind: "send_unknown" });
    expect(su).toHaveLength(1);
    expect(su[0]!.idempotencyKey).toBe(`su:${d.id}`);
    expect(t.crm.sentEmails).toHaveLength(0);
  });
});

describe("regression #9: markManualSent re-runs failed bookkeeping and refuses in-flight system emails", () => {
  it("a 429 on logActivity is retried on the next click instead of returning alreadyRecorded", async () => {
    const t = makeTestDeps();
    const l = lead(t);
    const d = await draft(t, l.id, "linkedin");
    await approve(t, d.id);
    t.crm.failNext("logActivity", new TransientError("429"));
    await expect(markManualSent(t.deps, d.id, "linkedin", "rep_1")).rejects.toBeInstanceOf(TransientError);
    expect(await markManualSent(t.deps, d.id, "linkedin", "rep_1")).toEqual({ status: "sent", alreadyRecorded: false });
    expect(activities(t)).toHaveLength(1);
    expect(t.crm.leads.get(l.id)!.status).toBe("contacted");
    expect(await markManualSent(t.deps, d.id, "linkedin", "rep_1")).toEqual({ status: "sent", alreadyRecorded: true });
  });

  it("an 'attempting' system email cannot be marked sent manually", async () => {
    const t = makeTestDeps();
    const d = await draft(t, lead(t).id);
    await t.deps.stores.reviews.decide(d.id, { status: "approved", by: "rep_1" });
    await t.deps.stores.sends.begin(d.id);
    await expect(markManualSent(t.deps, d.id, "email", "rep_1")).rejects.toBeInstanceOf(ConflictError);
  });
});

describe("regression #10: CRM writes keep an audit trail even when the audit append fails", () => {
  it("retries the append and does not throw after the CRM write", async () => {
    const t = makeTestDeps();
    const spy = vi.spyOn(t.deps.stores.audit, "append").mockRejectedValueOnce(new Error("pg blip"));
    const l = await createLeadAudited(t.deps, { lastName: "X", company: "Y", status: "assigned", ownerId: "rep_1", salesOsManaged: true } as never,
      { actorType: "system", actorId: "sales-os", reason: "test", source: "test" });
    spy.mockRestore();
    const audit = await t.deps.stores.audit.forRecord({ type: "lead", id: l.id });
    expect(audit.map((a) => a.action)).toEqual(["lead.create"]);
  });

  it("falls back to kv + error log when the audit store stays down", async () => {
    const t = makeTestDeps();
    const spy = vi.spyOn(t.deps.stores.audit, "append").mockRejectedValue(new Error("pg down"));
    const l = await createLeadAudited(t.deps, { lastName: "X", company: "Y", status: "assigned", ownerId: "rep_1", salesOsManaged: true } as never,
      { actorType: "system", actorId: "sales-os", reason: "test", source: "test" });
    spy.mockRestore();
    expect(l.id).toBeTruthy();
    expect(t.log.lines.some((x) => x.level === "error" && String(x.msg).includes("audit append failed"))).toBe(true);
  });

  it("the email send itself is audited with approval and message id", async () => {
    const t = makeTestDeps();
    const l = lead(t);
    const d = await draft(t, l.id);
    await approve(t, d.id);
    const audit = await t.deps.stores.audit.forRecord({ type: "lead", id: l.id });
    const send = audit.find((a) => a.action === "email.send");
    expect(send?.fields.approvalId?.after).toBe(d.id);
    expect(send?.fields.messageId?.after).toEqual(expect.any(String));
  });
});

describe("regression #11: dead-letter replay is a compare-and-set and survives a failed replay", () => {
  async function deadLettered(t: TestDeps) {
    const ev = makeEvent(t.deps, { type: "crm.updated", source: "zoho", object: { type: "lead", id: "L1" }, key: "k-dl" });
    const out = await t.dispatcher.process(ev);
    expect(out.status).toBe("dead_lettered");
    return (out as { deadLetterId: string }).deadLetterId;
  }

  it("two concurrent replays: exactly one runs", async () => {
    let fail = true;
    const t = makeTestDeps({ registry: { "crm.updated": async () => { if (fail) throw new OutcomeUnknownError("x"); } } });
    const id = await deadLettered(t);
    fail = false;
    const res = await Promise.allSettled([t.dispatcher.replay(id), t.dispatcher.replay(id)]);
    expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(res.filter((r) => r.status === "rejected")).toHaveLength(1);
  });

  it("a replay that fails before re-processing stays replayable", async () => {
    let fail = true;
    const t = makeTestDeps({ registry: { "crm.updated": async () => { if (fail) throw new OutcomeUnknownError("x"); } } });
    const id = await deadLettered(t);
    fail = false;
    const spy = vi.spyOn(t.deps.stores.events, "release").mockRejectedValueOnce(new Error("pg blip"));
    await expect(t.dispatcher.replay(id)).rejects.toThrow("pg blip");
    spy.mockRestore();
    expect((await t.deps.stores.deadLetters.get(id))!.replayedAt).toBeUndefined();
    expect((await t.dispatcher.replay(id)).status).toBe("done");
  });
});

describe("regression #5 (sweep scope): only sends confirmed by the new path are re-recorded", () => {
  it("a historical 'sent' attempt without the pending marker is left alone", async () => {
    const t = makeTestDeps();
    const d = await draft(t, lead(t).id);
    await t.deps.stores.reviews.decide(d.id, { status: "approved", by: "rep_1" });
    const { attempt } = await t.deps.stores.sends.begin(d.id);
    await t.deps.stores.sends.finish(attempt.id, "sent", { messageId: "OLD" });
    expect(await sweepSends(t.deps)).toEqual({ unknown: [], recorded: [], recordFailed: [] });
    expect(activities(t)).toHaveLength(0);
  });
});
