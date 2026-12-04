import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { makeTestDeps } from "../helpers/deps.js";
import { previousAllocConfig } from "../helpers/previous-alloc.js";
import { allocateLead, allocationSweep, saveConfig } from "../../src/services/allocation.js";
import { defaultAllocConfig } from "../../src/core/allocation.js";
import { DEFAULT_OLD_LEADS } from "../../src/core/old-leads.js";
import { leadMirrorSync } from "../../src/services/lead-mirror.js";
import { oldLeadsIdle, oldLeadsPass } from "../../src/services/old-leads.js";
import { evaluateLead } from "../../src/research/orchestrator.js";

/** The Activity log rows written so far (logging is not awaited by the actions, so give it a moment). */
async function rows(deps: { stores: unknown }) {
  await new Promise((r) => setTimeout(r, 30));
  const r = await (deps.stores as { activity: { list: (q: object) => Promise<unknown> } }).activity.list({});
  return (Array.isArray(r) ? r : (r as { items: unknown[] }).items) as Array<{ actorType: string; actorId: string; actorName: string | null; action: string; label: string; recordType: string | null; recordId: string | null; recordName: string | null; details: Record<string, unknown> | null }>;
}

describe("Activity log: automatic actions", () => {
  it("an automatic assign and the 60-minute move are logged as Sales OS", async () => {
    const t = makeTestDeps({ now: "2026-11-24T05:00:00.000Z" });
    t.crm.addLead({ id: "L1", firstName: "Asha", lastName: "Rao", company: "Acme", leadSource: "Calendly", phone: "+919800000000", email: "a@acme.com" });
    await saveConfig(t.deps, { ...previousAllocConfig(), enabled: true });
    const a = await allocateLead(t.deps, "L1", { priority: "P1" });
    expect(a?.rep).toBeTruthy();
    let r = await rows(t.deps);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ actorType: "system", actorId: "allocation", actorName: "Sales OS", action: "allocation.assign", recordType: "lead", recordId: "L1", recordName: "Asha Rao" });
    expect(r[0]!.label).toMatch(/^Assigned new lead to \S+/);
    expect(r[0]!.details).toMatchObject({ rep: a!.rep, tier: "A" });
    // Nobody calls: after the reassign time the sweep moves it.
    t.clock.advance(61 * 60_000);
    await allocationSweep(t.deps);
    r = await rows(t.deps);
    const mv = r.find((x) => x.action === "allocation.reassign");
    expect(mv).toBeTruthy();
    expect(mv!.label).toMatch(/^Moved lead to .+ \(not called within \d+ min\)$/);
    expect(mv!.details).toMatchObject({ from: a!.rep });
    expect(mv!.recordId).toBe("L1");
  });

  it("an old-lead move is logged with the rule in words", async () => {
    const t = setupEnrichment({});
    expect(t.clock.set).toBeTypeOf("function");
    t.clock.set!("2026-12-04T06:00:00.000Z");
    const crm = t.deps.crm as unknown as Record<string, unknown>;
    crm.readOnly = true;
    crm.statusHistory = async () => [{ at: "2026-11-20T05:00:00.000Z", from: "Untouched Lead", to: "Dead Lead", by: "Rep" }];
    const cfg = defaultAllocConfig();
    cfg.reps = cfg.reps.map((x) => (x.key === "hardik" ? { ...x, zohoUserId: "z_hardik" } : x));
    cfg.oldLeads = { ...DEFAULT_OLD_LEADS, enabled: true };
    await saveConfig(t.deps, cfg);
    t.crm.addLead({ id: "D1", lastName: "Dead", company: "Co", rawStatus: "Dead Lead", ownerId: "z_ravi", createdAt: "2026-11-01T05:00:00.000Z", modifiedAt: "2026-11-20T05:00:00.000Z" } as never);
    await leadMirrorSync(t.deps);
    await new Promise((r) => setTimeout(r, 50));
    await oldLeadsIdle();
    await oldLeadsPass(t.deps, true);
    const mv = (await rows(t.deps)).filter((x) => x.action === "oldleads.move");
    expect(mv).toHaveLength(1);
    expect(mv[0]).toMatchObject({ actorType: "system", actorId: "old-lead-moves", recordId: "D1", details: { rule: "dead", to: "hardik" } });
    expect(mv[0]!.label).toMatch(/^Moved old lead to .+ \(Dead\)$/);
  });

  it("a finished research run is logged (passed, with the tier)", async () => {
    const t = setupEnrichment({ config: { enrichment: { gate: { enabled: true }, providerStrategy: "waterfall", skipWhenWorkEmail: false } } as never });
    t.crm.addLead({ id: "L1", lastName: "Rao", firstName: "Asha", company: "Acme", title: "CFO", email: "asha@acme-L1.com", country: "US", employeeCount: 50, industry: "Software", ownerId: "rep_1", leadSource: "Calendly" } as never);
    await evaluateLead(t.deps, "L1", { reason: "new" });
    await t.drain();
    const r = (await rows(t.deps)).filter((x) => x.action.startsWith("research."));
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ actorType: "system", actorId: "research", action: "research.done", recordType: "lead", recordId: "L1", recordName: "Asha Rao" });
    expect(r[0]!.label).toMatch(/^Researched lead: passed, tier A/);
  });
});
