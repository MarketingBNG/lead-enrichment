import { describe, expect, it } from "vitest";
import { makeTestDeps } from "../../helpers/deps.js";
import { makeEvent } from "../../../src/util/envelope.js";
import type { EnrichedLeadInput, Lead } from "../../../src/schemas/canonical.js";
import type { EventEnvelope } from "../../../src/schemas/events.js";
import { buildPreCallBrief } from "../../../src/services/brief.js";

function input(over: Partial<{ email: string; sourceRecordId: string; title: string; countries: string[]; lastName: string }> = {}): EnrichedLeadInput {
  return {
    source: "clay",
    sourceRecordId: over.sourceRecordId ?? "clay:t1:r1",
    enrichedAt: "2026-03-01T10:00:00.000Z",
    person: { firstName: "Asha", lastName: over.lastName ?? "Patel", title: over.title ?? "CFO", email: over.email ?? "asha@acme.io" },
    company: { name: "Acme", domain: "acme.io", industry: "SaaS", employeeCount: 50, country: "US", countries: over.countries ?? ["US"] },
    signals: {},
  };
}

function enriched(t: ReturnType<typeof makeTestDeps>, i: EnrichedLeadInput, key = `clay:${i.sourceRecordId}`): EventEnvelope {
  return makeEvent(t.deps, { type: "lead.enriched", source: "clay", object: { type: "lead", id: i.sourceRecordId }, key, data: { input: i } });
}

async function ingest(t: ReturnType<typeof makeTestDeps>, i: EnrichedLeadInput, key?: string) {
  await t.bus.publish(enriched(t, i, key));
  return t.drain();
}

describe("lead.enriched (AC1, AC2)", () => {
  it("creates, qualifies, routes, sets next action and drafts outreach without sending", async () => {
    const t = makeTestDeps();
    const outcomes = await ingest(t, input());
    expect(outcomes.every((o) => o.status === "done")).toBe(true);
    const leads = [...t.crm.leads.values()];
    expect(leads).toHaveLength(1);
    const lead = leads[0]!;
    expect(lead.status).toBe("assigned");
    expect(lead.ownerId).toBe("rep_1");
    expect(lead.nextActionAt).toBeTruthy();
    expect(lead.priority).toBe("P1");
    const tasks = [...t.crm.tasks.values()].filter((x) => x.linked.id === lead.id);
    expect(tasks.map((x) => x.type)).toEqual(["first_touch"]);
    const drafts = await t.deps.stores.reviews.list({ kind: "outreach_draft" });
    expect(drafts).toHaveLength(1);
    expect(drafts[0]!.idempotencyKey).toBe(`od:${lead.id}:0:email`);
    expect(drafts[0]!.assigneeId).toBe("rep_1");
    expect(drafts[0]!.payload.toEmail).toBe("asha@acme.io");
    expect(t.crm.sentEmails).toHaveLength(0);
    expect(t.crm.callsTo("sendEmail")).toHaveLength(0);
    const audit = await t.deps.stores.audit.forRecord({ type: "lead", id: lead.id });
    expect(audit.map((a) => a.action)).toContain("lead.create");
  });

  it("replaying the same record (same or new key) gives one lead and no re-route", async () => {
    const t = makeTestDeps();
    await ingest(t, input(), "k1");
    await ingest(t, input(), "k1");
    await ingest(t, input(), "k2");
    expect(t.crm.leads.size).toBe(1);
    expect([...t.crm.leads.values()][0]!.ownerId).toBe("rep_1");
    expect([...t.crm.tasks.values()].filter((x) => x.type === "first_touch")).toHaveLength(1);
  });

  it("round-robins two new leads across the pool and every assigned lead has owner + nextActionAt", async () => {
    const t = makeTestDeps();
    await ingest(t, input());
    await ingest(t, input({ email: "bo@beta.io", sourceRecordId: "clay:t1:r2", lastName: "Bose" }));
    const leads = [...t.crm.leads.values()];
    expect(leads.map((l) => l.ownerId).sort()).toEqual(["rep_1", "rep_2"]);
    for (const l of leads.filter((x) => x.status === "assigned")) {
      expect(l.ownerId).toBeTruthy();
      expect(l.nextActionAt).toBeTruthy();
    }
  });

  it("an existing contact gives no lead and a lead_quality review for the contact owner", async () => {
    const t = makeTestDeps();
    const c = t.crm.addContact({ lastName: "Patel", email: "asha@acme.io", ownerId: "rep_2" });
    await ingest(t, input());
    expect(t.crm.leads.size).toBe(0);
    const [r] = await t.deps.stores.reviews.list({ kind: "lead_quality" });
    expect(r!.payload.reason).toBe("existing_customer_contact");
    expect(r!.record).toEqual({ type: "contact", id: c.id });
    expect(r!.assigneeId).toBe("rep_2");
    expect(r!.idempotencyKey).toBe("lq:clay:t1:r1");
  });

  it("a legacy match is not re-routed and its status is unchanged", async () => {
    const t = makeTestDeps();
    const legacy = t.crm.addLead({ lastName: "Patel", company: "Acme", email: "asha@acme.io", ownerId: "rep_2", status: null, legacyStatus: "Follow-up", salesOsManaged: false });
    const before = structuredClone(t.crm.leads.get(legacy.id)) as Lead;
    await ingest(t, input());
    expect(t.crm.leads.size).toBe(1);
    expect(t.crm.leads.get(legacy.id)).toEqual(before);
    expect(t.crm.callsTo("updateLead")).toHaveLength(0);
    const [r] = await t.deps.stores.reviews.list({ kind: "lead_quality" });
    expect(r!.payload.reason).toBe("adopt_legacy");
    expect(r!.assigneeId).toBe("rep_2");
  });

  it("a managed match only fills blanks", async () => {
    const t = makeTestDeps();
    await ingest(t, input());
    const lead = [...t.crm.leads.values()][0]!;
    const i2 = input();
    i2.person.phone = "+1 555 0100";
    i2.person.title = "Chief Financial Officer";
    await ingest(t, i2, "k-re");
    const after = t.crm.leads.get(lead.id)!;
    expect(after.phone).toBe("+1 555 0100");
    expect(after.title).toBe("CFO");
    expect(after.status).toBe("assigned");
    expect(after.ownerId).toBe(lead.ownerId);
  });

  it("missing required fields -> invalid_record review, no lead", async () => {
    const t = makeTestDeps();
    const bad = { ...input(), person: { lastName: "" } };
    await t.bus.publish(makeEvent(t.deps, { type: "lead.enriched", source: "clay", object: { type: "lead", id: "x" }, key: "bad", data: { input: bad } }));
    await t.drain();
    expect(t.crm.leads.size).toBe(0);
    const [r] = await t.deps.stores.reviews.list({ kind: "lead_quality" });
    expect(r!.payload.reason).toBe("invalid_record");
    expect(r!.assigneeId).toBe("mgr_1");
  });

  it("hard-gate failure disqualifies; low score goes to nurture", async () => {
    const t = makeTestDeps();
    await ingest(t, input({ title: "Student intern" }));
    const low = input({ email: "x@acme.io", sourceRecordId: "r9", title: "Engineer", countries: [], lastName: "Xu" });
    low.company.industry = "Retail"; // 30 points < 40 threshold
    await ingest(t, low);
    const byEmail = Object.fromEntries([...t.crm.leads.values()].map((l) => [l.email, l]));
    expect(byEmail["asha@acme.io"]!.status).toBe("disqualified");
    expect(byEmail["asha@acme.io"]!.ownerId).toBeUndefined();
    expect(byEmail["x@acme.io"]!.status).toBe("nurture");
    expect(byEmail["x@acme.io"]!.nurtureReason).toMatch(/icp_score_below_threshold/);
  });

  it("no owner available -> lead kept and a no_owner_available review", async () => {
    const t = makeTestDeps({ config: { routing: { defaultPoolUserIds: [] } } });
    await ingest(t, input());
    const lead = [...t.crm.leads.values()][0]!;
    expect(lead.status).toBe("qualified");
    const [r] = await t.deps.stores.reviews.list({ kind: "lead_quality" });
    expect(r!.payload.detail).toBe("no_owner_available");
    expect(r!.record).toEqual({ type: "lead", id: lead.id });
  });
});

describe("outreach and follow-up", () => {
  async function assignedLead(t: ReturnType<typeof makeTestDeps>) {
    await ingest(t, input());
    return [...t.crm.leads.values()][0]!;
  }

  it("email opt-out picks a manual channel", async () => {
    const t = makeTestDeps();
    const lead = await assignedLead(t);
    await t.crm.updateLead(lead.id, { consent: { emailOptOut: true, whatsappConsent: false } });
    await t.bus.publish(makeEvent(t.deps, { type: "outreach.ready", source: "system", object: { type: "lead", id: lead.id }, key: "o2", data: { step: 0, channel: "email" } }));
    await t.drain();
    const drafts = await t.deps.stores.reviews.list({ kind: "outreach_draft" });
    expect(drafts.map((d) => d.payload.channel)).toContain("linkedin");
  });

  it("response -> engaged, sequence tasks closed, response task, drafts superseded, nothing sent", async () => {
    const t = makeTestDeps();
    const lead = await assignedLead(t);
    await t.bus.publish(makeEvent(t.deps, { type: "outreach.response", source: "console", object: { type: "lead", id: lead.id }, key: "resp:email:m1", data: { channel: "email" } }));
    await t.drain();
    const after = t.crm.leads.get(lead.id)!;
    expect(after.status).toBe("engaged");
    expect(after.lastContactedAt).toBe("2026-03-02T05:30:00.000Z");
    const open = await t.crm.openTasks({ type: "lead", id: lead.id });
    expect(open.map((x) => x.type)).toEqual(["response"]);
    expect(after.nextActionAt).toBe(open[0]!.dueAt);
    expect(await t.deps.stores.reviews.list({ kind: "outreach_draft", status: "pending" })).toHaveLength(0);
    expect(t.crm.sentEmails).toHaveLength(0);
  });

  it("sequence advances and then exhausts into nurture with a reactivation task", async () => {
    const t = makeTestDeps();
    const lead = await assignedLead(t);
    const steps = t.config.sla.followUp.steps;
    for (let s = 0; s < steps; s++) {
      const open = await t.crm.openTasks({ type: "lead", id: lead.id });
      const task = open.find((x) => x.type === (s === 0 ? "first_touch" : `follow_up_${t.config.sla.followUp.channels[s]}`))!;
      expect(task, `task for step ${s}`).toBeTruthy();
      await t.bus.publish(makeEvent(t.deps, { type: "followup.due", source: "scheduler", object: { type: "lead", id: lead.id }, key: `fu:${task.id}`, data: { taskId: task.id, ref: { type: "lead", id: lead.id } } }));
      await t.drain();
    }
    const after = t.crm.leads.get(lead.id)!;
    expect(after.status).toBe("nurture");
    expect(after.nurtureReason).toBe("no_response_after_sequence");
    const open = await t.crm.openTasks({ type: "lead", id: lead.id });
    expect(open.map((x) => x.type)).toEqual(["reactivation"]);
    expect(after.nextActionAt).toBe(open[0]!.dueAt);
    const drafts = await t.deps.stores.reviews.list({ kind: "outreach_draft" });
    expect(drafts.map((d) => d.payload.sequenceStep)).toEqual([0, 1, 2, 3]);
    expect(t.notifier.forUser("rep_1").length).toBe(steps);
    expect(t.crm.sentEmails).toHaveLength(0);
  });
});

describe("record.stale", () => {
  it("manager level notifies owner, escalates to a manager and creates a recovery task (idempotent)", async () => {
    const t = makeTestDeps();
    const lead = t.crm.addLead({ lastName: "Old", company: "Stale Co", status: "contacted", salesOsManaged: true, ownerId: "rep_2" });
    for (const key of ["s1", "s2"]) {
      await t.bus.publish(makeEvent(t.deps, { type: "record.stale", source: "scheduler", object: { type: "lead", id: lead.id }, key, data: { ref: { type: "lead", id: lead.id }, daysSinceActivity: 12, level: "manager" } }));
      await t.drain();
    }
    expect(t.notifier.forUser("rep_2").length).toBeGreaterThan(0);
    const reviews = await t.deps.stores.reviews.list({ kind: "stale_escalation" });
    expect(reviews).toHaveLength(1);
    expect(reviews[0]!.assigneeId).toBe("mgr_1");
    expect(reviews[0]!.idempotencyKey.startsWith(`stale:lead:${lead.id}:manager:`)).toBe(true);
    const open = await t.crm.openTasks({ type: "lead", id: lead.id });
    expect(open.filter((x) => x.type === "recovery")).toHaveLength(1);
    expect(t.crm.leads.get(lead.id)!.nextActionAt).toBeTruthy();
  });
});

describe("brief", () => {
  it("falls back to playbook questions when the LLM fails, and caches for an hour", async () => {
    const t = makeTestDeps();
    const lead = t.crm.addLead({ lastName: "Patel", firstName: "Asha", company: "Acme", status: "assigned", salesOsManaged: true, ownerId: "rep_1" });
    t.llm.failNext("brief", new Error("boom"));
    const b1 = await buildPreCallBrief(t.deps, { type: "lead", id: lead.id });
    expect(b1.provenance.questions).toBe("playbook");
    expect(b1.who.accountOwner).toBe("Riya Rep");
    expect(b1.questions).toEqual(t.config.playbook.questionBank.default!.slice(0, 6));
    const b2 = await buildPreCallBrief(t.deps, { type: "lead", id: lead.id });
    expect(b2).toEqual(b1);
    t.clock.advance(61 * 60_000);
    const b3 = await buildPreCallBrief(t.deps, { type: "lead", id: lead.id });
    expect(b3.provenance.questions).toBe("generated");
  });
});
