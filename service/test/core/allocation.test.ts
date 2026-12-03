import { describe, expect, it } from "vitest";
import { defaultAllocConfig, leadTypeOf, pickRep, rowFor, slaAction, speedReport, timers, type Assignment } from "../../src/core/allocation.js";
import { allocateLead, allocationSweep, loadAll, loadConfig, overrideAssignment, recordDialerCall, saveConfig, setOutcome, startCall } from "../../src/services/allocation.js";
import { previousAllocConfig } from "../helpers/previous-alloc.js";
import { makeTestDeps } from "../helpers/deps.js";

describe("allocation rules", () => {
  it("lead type from the Zoho Lead Source (revised plan)", () => {
    const t = (source: string | undefined, services: string[] = []) => leadTypeOf({ tier: "B", source, services, text: "" });
    expect(t("Calendly")).toBe("direct");
    expect(t("Ref by AA")).toBe("direct");
    expect(t("Reference")).toBe("direct");
    expect(t("Meta", ["canada"])).toBe("canada");
    expect(t("Canada Meta Ads")).toBe("canada");
    expect(t("ig")).toBe("meta");
    expect(t("fb")).toBe("meta");
    expect(t("Meta - Landing Page")).toBe("meta");
    expect(t("WhatsApp - USAINDIACFO-+917232075551")).toBe("meta");
    expect(t(undefined)).toBe("form"); // no source: the Meta row
    expect(t("Incorporation LinkdIn")).toBe("linkedin");
    expect(t("LinkedIn")).toBe("linkedin");
    expect(t("Google Landing Page")).toBe("google");
    expect(t("Incorporation Google Ads")).toBe("google");
    expect(t("Landing Page")).toBe("website");
    expect(t("USAIndiaCFO Site")).toBe("website");
    expect(t("Smartlead")).toBe("other");
  });
  it("Tier A direct goes to Sadhana; in a meeting it goes to Nafis Sir with the reason logged", () => {
    const cfg = previousAllocConfig();
    const row = rowFor(cfg, "A", "direct")!;
    expect(pickRep(cfg, row, "A", {}).rep).toBe("sadhana");
    cfg.reps.find((r) => r.key === "sadhana")!.status = "meeting";
    expect(pickRep(cfg, row, "A", {})).toMatchObject({ rep: "nafis", skipped: [{ rep: "sadhana", why: "meeting" }] });
  });
  it("skips reps at their limit; everyone skipped means manager queue (never outside the row)", () => {
    const cfg = previousAllocConfig();
    const row = rowFor(cfg, "A", "direct")!;
    const full = Object.fromEntries(row.reps.map((k) => [k, { A: 15, B: 0, C: 0 }]));
    expect(pickRep(cfg, row, "A", full).rep).toBeNull();
  });
  it("Tier C takes equal turns", () => {
    const cfg = previousAllocConfig();
    const row = rowFor(cfg, "C", "other")!;
    const a = pickRep(cfg, row, "C", {}); cfg.cursor[row.id] = a.cursor!;
    const b = pickRep(cfg, row, "C", {});
    expect([a.rep, b.rep]).toEqual(["hemlata", "hardik"]);
  });
  it("SLA: warn rep at 50%, manager at 80%, reassign at the reassign time", () => {
    const now = new Date("2026-11-24T05:00:00Z");
    const row = rowFor(previousAllocConfig(), "A", "direct")!;
    const a = { rep: "sadhana", assignedAt: now.toISOString(), ...timers(row, now), warned: {}, missedBy: [], log: [], calls: [] } as unknown as Assignment;
    expect(slaAction(a, new Date(now.getTime() + 10 * 60_000))).toBe("none");
    expect(slaAction(a, new Date(now.getTime() + 16 * 60_000))).toBe("warn_rep");
    a.warned.rep = true;
    expect(slaAction(a, new Date(now.getTime() + 25 * 60_000))).toBe("warn_manager");
    expect(slaAction(a, new Date(now.getTime() + 30 * 60_000))).toBe("reassign");
  });
});

describe("allocation service", () => {
  const setup = () => {
    const t = makeTestDeps({ now: "2026-11-24T05:00:00.000Z" });
    t.crm.addLead({ id: "L1", firstName: "Asha", lastName: "Rao", company: "Acme", leadSource: "Calendly", phone: "+919800000000", email: "a@acme.com" });
    return t;
  };
  const on = async (t: ReturnType<typeof makeTestDeps>) => { const c = { ...previousAllocConfig(), enabled: true }; await saveConfig(t.deps, c); };
  it("assigns, reassigns on a miss at 30 min with the miss logged, then the call stops the timer", async () => {
    const t = setup(); await on(t);
    const a = await allocateLead(t.deps, "L1", { priority: "P1", tierReason: "Tier A: direct enquiry" });
    expect(a).toMatchObject({ rep: "sadhana", tier: "A", leadType: "direct", rowId: "a_direct" });
    expect(t.notifier.notifications.some((n) => /New Tier A lead: Asha Rao/.test(n.message))).toBe(true);
    t.clock.advance(31 * 60_000);
    await allocationSweep(t.deps);
    const b = (await loadAll(t.deps)).L1!;
    expect(b.rep).toBe("nafis");
    expect(b.missedBy).toEqual(["sadhana"]);
    expect(b.log.map((e) => e.kind)).toEqual(expect.arrayContaining(["assigned", "miss", "reassigned"]));
    expect(await recordDialerCall(t.deps, { leadId: "L1", callId: "c1", durationSec: 90 })).toBe(true);
    t.clock.advance(60 * 60_000);
    await allocationSweep(t.deps);
    expect((await loadAll(t.deps)).L1!.rep).toBe("nafis");
  });
  it("a rep must pick the last call's outcome before the next call; callback needs a time", async () => {
    const t = setup(); await on(t);
    t.crm.addLead({ id: "L2", firstName: "B", lastName: "C", company: "Beta", leadSource: "Calendly", phone: "+919800000001" });
    await allocateLead(t.deps, "L1", { priority: "P1" });
    await allocateLead(t.deps, "L2", { priority: "P1" });
    expect((await startCall(t.deps, "L1", "sadhana")).dialUrl).toBe("tel:+919800000000");
    expect((await startCall(t.deps, "L2", "sadhana")).status).toBe("outcome_pending");
    await expect(setOutcome(t.deps, "L1", "callback", "x")).rejects.toThrow("callback_time_required");
    await setOutcome(t.deps, "L1", "callback", "x", "2026-11-25T06:00:00Z");
    expect((await startCall(t.deps, "L2", "sadhana")).status).toBe("ok");
  });
  it("a call on a lead with no phone is not recorded and leaves the SLA and outcome prompt alone", async () => {
    const t = setup(); await on(t);
    t.crm.addLead({ id: "L3", firstName: "N", lastName: "P", company: "NoPhone", leadSource: "Calendly" });
    await allocateLead(t.deps, "L3", { priority: "P1" });
    const r = await startCall(t.deps, "L3", "sadhana");
    expect(r.status).toBe("no_phone"); expect(r.dialUrl).toBeNull();
    const a = (await loadAll(t.deps)).L3!;
    expect(a.calls).toEqual([]); expect(a.firstCallAt).toBeUndefined(); expect(a.outcomePending).toBeFalsy();
  });
  it("missesByWeek buckets by IST Monday", () => {
    const mk = (at: string): Assignment => ({ leadId: "X", tier: "A", rep: "r", assignedAt: "2026-11-01T00:00:00Z", calls: [], log: [{ kind: "miss", rep: "r", at }] } as unknown as Assignment);
    const r = speedReport([mk("2026-11-29T19:00:00Z")], "2026-01-01T00:00:00Z");
    expect(r.missesByWeek[0]!.week).toBe("2026-11-30");
  });
  it("manager override needs a rep and is logged and counted", async () => {
    const t = setup(); await on(t);
    await allocateLead(t.deps, "L1", { priority: "P1" });
    const a = await overrideAssignment(t.deps, "L1", "ravi", "Maya", "knows the client");
    expect(a).toMatchObject({ rep: "ravi", overrides: 1 });
    expect(a.log.at(-1)).toMatchObject({ kind: "override", by: "Maya", reason: "knows the client" });
  });
  it("disabled allocation assigns nothing; no Zoho owner write happens on assignment", async () => {
    const t = setup(); await on(t);
    const cfg = await loadConfig(t.deps); cfg.enabled = false; await saveConfig(t.deps, cfg);
    expect(await allocateLead(t.deps, "L1", { priority: "P1" })).toBeNull();
    cfg.enabled = true; await saveConfig(t.deps, cfg);
    await allocateLead(t.deps, "L1", { priority: "P1" });
    expect((await t.deps.crm.getLead("L1"))?.ownerId).not.toBe("sadhana");
  });
  it("speed report counts misses and SLA", async () => {
    const t = setup(); await on(t);
    await allocateLead(t.deps, "L1", { priority: "P1" });
    await startCall(t.deps, "L1", "sadhana");
    const r = speedReport(Object.values(await loadAll(t.deps)), "2026-01-01T00:00:00Z");
    expect(r.byRepTier[0]).toMatchObject({ rep: "sadhana", tier: "A", called: 1, pctWithinSla: 100 });
  });
});
