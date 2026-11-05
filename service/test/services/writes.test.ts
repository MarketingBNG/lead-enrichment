import { describe, expect, it } from "vitest";
import { makeTestDeps } from "../helpers/deps.js";
import {
  addNoteAudited, convertLeadAudited, createTaskAudited, diffFields, logActivityAudited,
  transitionStageAudited, updateLeadAudited, updateOpportunityAudited, type WriteCtx,
} from "../../src/services/writes.js";
import { ensureNextAction } from "../../src/services/next-action.js";
import { buildDeps } from "../../src/container.js";
import { EnvConfig } from "../../src/config/schema.js";

const ctx: WriteCtx = { actorType: "system", actorId: "sales-os", reason: "test", source: "test" };

describe("audited writes", () => {
  it("updateLeadAudited records the before/after diff of changed fields only", async () => {
    const t = makeTestDeps();
    const lead = t.crm.addLead({ lastName: "Doe", company: "Acme", status: "qualified", salesOsManaged: true, ownerId: "rep_1" });
    await updateLeadAudited(t.deps, lead.id, { status: "assigned", ownerId: "rep_1", priority: "P1" }, ctx);
    const [entry] = await t.deps.stores.audit.forRecord({ type: "lead", id: lead.id });
    expect(entry!.action).toBe("lead.update");
    expect(entry!.fields).toEqual({ status: { before: "qualified", after: "assigned" }, priority: { before: undefined, after: "P1" } });
    expect(entry!.workflowVersion).toBe("test-1");
    expect(entry!).toMatchObject({ actorType: "system", actorId: "sales-os", reason: "test", source: "test" });
  });

  it("each write produces one audit entry", async () => {
    const t = makeTestDeps();
    const opp = t.crm.addOpportunity({ name: "Deal", stage: "discovery", salesOsManaged: true, ownerId: "rep_1" });
    const ref = { type: "opportunity" as const, id: opp.id };
    await updateOpportunityAudited(t.deps, opp.id, { amount: 5000, discovery: { problemStatement: "slow" } }, ctx);
    await createTaskAudited(t.deps, { subject: "Call", type: "follow_up", dueAt: "2026-03-03T05:30:00.000Z", ownerId: "rep_1", linked: ref, source: "system" }, ctx);
    await addNoteAudited(t.deps, ref, "Note", "body", ctx);
    await logActivityAudited(t.deps, { type: "call", timestamp: "2026-03-02T05:30:00.000Z", linked: ref }, ctx);
    const entries = await t.deps.stores.audit.forRecord(ref);
    expect(entries.map((e) => e.action).sort()).toEqual(["activity.log", "note.add", "opportunity.update", "task.create"]);
    const upd = entries.find((e) => e.action === "opportunity.update")!;
    expect(upd.fields["discovery.problemStatement"]).toEqual({ before: undefined, after: "slow" });
    await expect(updateOpportunityAudited(t.deps, opp.id, { stage: "won" }, ctx)).rejects.toThrow(/transitionStageAudited/);
  });

  it("transitionStageAudited audits the stage change and does not audit a rejected move", async () => {
    const t = makeTestDeps();
    const opp = t.crm.addOpportunity({ name: "Deal", stage: "discovery", salesOsManaged: true, ownerId: "rep_1" });
    const ref = { type: "opportunity" as const, id: opp.id };
    await expect(transitionStageAudited(t.deps, opp.id, "won", {}, ctx)).rejects.toThrow();
    expect(await t.deps.stores.audit.forRecord(ref)).toHaveLength(0);
    await transitionStageAudited(t.deps, opp.id, "demo_presentation", { stageEvidence: "demo booked", nextActionAt: "2026-03-04T05:30:00.000Z" }, ctx);
    const entries = await t.deps.stores.audit.forRecord(ref);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.action).toBe("opportunity.transition_stage");
    expect(entries[0]!.fields.stage).toEqual({ before: "discovery", after: "demo_presentation" });
    expect(entries[0]!.fields.stageEvidence).toEqual({ before: undefined, after: "demo booked" });
  });

  it("convertLeadAudited audits the lead and the new opportunity", async () => {
    const t = makeTestDeps();
    const lead = t.crm.addLead({ lastName: "Doe", company: "Acme", status: "engaged", salesOsManaged: true, ownerId: "rep_1" });
    const r = await convertLeadAudited(t.deps, lead.id, "Acme deal", ctx);
    expect((await t.deps.stores.audit.forRecord({ type: "lead", id: lead.id }))[0]!.action).toBe("lead.convert");
    expect((await t.deps.stores.audit.forRecord({ type: "opportunity", id: r.opportunityId }))).toHaveLength(1);
  });

  it("diffFields ignores unchanged and undefined values", () => {
    expect(diffFields({ a: 1, b: [1] }, { a: 1, b: [1], c: undefined, d: 2 })).toEqual({ d: { before: undefined, after: 2 } });
  });
});

describe("ensureNextAction", () => {
  it("creates a task for an active lead with none and mirrors it", async () => {
    const t = makeTestDeps();
    const lead = t.crm.addLead({ lastName: "Doe", company: "Acme", status: "assigned", salesOsManaged: true, ownerId: "rep_1" });
    const r = await ensureNextAction(t.deps, { type: "lead", id: lead.id }, ctx);
    expect(r.action).toBe("created");
    const after = await t.crm.getLead(lead.id);
    expect(after?.nextActionAt).toBeTruthy();
    expect(await t.crm.openTasks({ type: "lead", id: lead.id })).toHaveLength(1);
    expect((await ensureNextAction(t.deps, { type: "lead", id: lead.id }, ctx)).action).toBe("already_set");
  });

  it("is a no-op for an inactive lead", async () => {
    const t = makeTestDeps();
    const lead = t.crm.addLead({ lastName: "Doe", company: "Acme", status: "disqualified", salesOsManaged: true, ownerId: "rep_1" });
    expect((await ensureNextAction(t.deps, { type: "lead", id: lead.id }, ctx)).action).toBe("inactive");
    expect(t.crm.writeCount).toBe(0);
  });

  it("never touches unmanaged legacy records", async () => {
    const t = makeTestDeps();
    const lead = t.crm.addLead({ lastName: "Doe", company: "Acme", status: "assigned", salesOsManaged: false, ownerId: "rep_1" });
    expect((await ensureNextAction(t.deps, { type: "lead", id: lead.id }, ctx)).action).toBe("inactive");
    expect(t.crm.writeCount).toBe(0);
  });
});

describe("container", () => {
  it("uses fakes without credentials in test and refuses production without them", async () => {
    const t = makeTestDeps();
    // Default ZOHO_READ_ONLY=true: the fake is wrapped in the local overlay and email becomes manual.
    const deps = await buildDeps(EnvConfig.parse({ NODE_ENV: "test" }), t.config, { log: t.log });
    expect(deps.crm.constructor.name).toBe("OverlayCrm");
    expect(deps.crm.readOnly).toBe(true);
    expect(deps.config.policy.connectedChannels).toEqual([]);
    expect(deps.config.policy.manualChannels).toContain("email");
    expect(t.config.policy.connectedChannels).toContain("email"); // input config not mutated
    const rw = await buildDeps(EnvConfig.parse({ NODE_ENV: "test", ZOHO_READ_ONLY: "false" }), t.config, { log: t.log });
    expect(rw.crm.constructor.name).toBe("FakeCrm");
    expect(rw.config.policy.connectedChannels).toEqual(t.config.policy.connectedChannels);
    await expect(buildDeps(EnvConfig.parse({ NODE_ENV: "production", SERVICE_SHARED_SECRET: "s".repeat(32), SESSION_SECRET: "x".repeat(32), ALLOWED_EMAIL_DOMAINS: "example.com" }), t.config, { log: t.log })).rejects.toThrow(/ZOHO_CLIENT_ID/);
  });
});
