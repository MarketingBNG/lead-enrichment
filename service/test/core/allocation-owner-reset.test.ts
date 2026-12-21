import { describe, expect, it } from "vitest";
import { fromOwnerReset, openCounts, OWNER_RESET_REASON, type Assignment } from "../../src/core/allocation.js";
import { allocateLead, loadAll, overrideAssignment, saveConfig } from "../../src/services/allocation.js";
import { previousAllocConfig } from "../helpers/previous-alloc.js";
import { makeTestDeps } from "../helpers/deps.js";

const base = (over: Partial<Assignment>): Assignment => ({
  leadId: "x", tier: "B", leadType: "meta", rowId: "b_meta", rep: "amit", assignedAt: "2026-12-11T13:22:00.000Z",
  slaDueAt: "2026-12-12T13:30:00.000Z", reassignAt: "2026-12-12T13:30:00.000Z", missedBy: [], warned: {}, overrides: 0, calls: [], log: [],
  ...over,
} as Assignment);
const reset = (rep: string) => ({ at: "2026-12-11T13:22:00.000Z", kind: "override" as const, rep, by: "m", reason: OWNER_RESET_REASON });

describe("leads from the reset to CRM owners do not count toward the open-lead limit", () => {
  it("fromOwnerReset: only while the reset is the last change of hands", () => {
    expect(fromOwnerReset(base({ log: [{ at: "t", kind: "assigned", rep: "sadhana" }, reset("amit")] }))).toBe(true);
    // a call or warning after the reset does not change who holds it
    expect(fromOwnerReset(base({ log: [reset("amit"), { at: "t", kind: "warn_rep", rep: "amit" }] }))).toBe(true);
    // handed out, moved or overridden after the reset: a normal lead again
    expect(fromOwnerReset(base({ rep: "ravi", log: [reset("amit"), { at: "t", kind: "reassigned", rep: "ravi" }] }))).toBe(false);
    expect(fromOwnerReset(base({ log: [reset("amit"), { at: "t", kind: "override", rep: "amit", reason: "manager" }] }))).toBe(false);
    expect(fromOwnerReset(base({ log: [{ at: "t", kind: "assigned", rep: "amit" }] }))).toBe(false);
    expect(fromOwnerReset(base({ log: [] }))).toBe(false);
  });
  it("openCounts: limit mode leaves reset leads out, all mode keeps them", () => {
    const list = [
      base({ leadId: "1", log: [reset("amit")] }),
      base({ leadId: "2", log: [{ at: "t", kind: "assigned", rep: "amit" }] }),
      base({ leadId: "3", log: [reset("amit")], firstCallAt: "2026-12-12T05:00:00.000Z" }), // called: not open either way
    ];
    expect(openCounts(list)).toEqual({ amit: { A: 0, B: 1, C: 0 } });
    expect(openCounts(list, "all")).toEqual({ amit: { A: 0, B: 2, C: 0 } });
  });
  it("a rep full of reset leads still gets new leads; normal leads still fill the limit", async () => {
    const t = makeTestDeps({ now: "2026-11-24T05:00:00.000Z" });
    for (const id of ["L1", "L2", "L3", "L4"]) t.crm.addLead({ id, firstName: id, lastName: "X", company: "Acme", leadSource: "Calendly", phone: "+919800000000" });
    const cfg = { ...previousAllocConfig(), enabled: true };
    for (const r of cfg.reps) r.limits = { A: 1, B: 1, C: 1 };
    await saveConfig(t.deps, cfg);
    expect((await allocateLead(t.deps, "L1", { priority: "P1" }))?.rep).toBe("sadhana");
    // the reset hands L1 to Nafis: it must not fill Nafis's limit
    await overrideAssignment(t.deps, "L1", "nafis", "m", OWNER_RESET_REASON);
    expect((await allocateLead(t.deps, "L2", { priority: "P1" }))?.rep).toBe("sadhana");
    const l3 = await allocateLead(t.deps, "L3", { priority: "P1" });
    expect(l3?.rep).toBe("nafis"); // before the fix: Nafis counted L1, was at the limit, and L3 went to the manager queue
    // L3 is a normal lead: Sadhana and Nafis are now full, so the next one skips both as "at_limit"
    const l4 = await allocateLead(t.deps, "L4", { priority: "P1" });
    expect(l4?.rep).not.toBe("sadhana");
    expect(l4?.rep).not.toBe("nafis");
    const skipped = (await loadAll(t.deps)).L4!.log.flatMap((e) => e.skipped ?? []);
    expect(skipped).toEqual(expect.arrayContaining([{ rep: "sadhana", why: "at_limit" }, { rep: "nafis", why: "at_limit" }]));
    expect((await loadAll(t.deps)).L1!.rep).toBe("nafis"); // the reset lead stays where it was
  });
});
