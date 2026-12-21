import { describe, expect, it } from "vitest";
import { allocateLead, loadAll, loadConfig, resetToCrmOwners, saveConfig } from "../../src/services/allocation.js";
import { CALL_SUMMARY_VERSION, MIRROR_STATE_KEY } from "../../src/services/lead-mirror.js";
import { makeTestDeps } from "../helpers/deps.js";

const setup = async () => {
  const t = makeTestDeps({ now: "2026-12-11T05:00:00.000Z" });
  const c = await loadConfig(t.deps);
  c.enabled = true;
  c.reps = c.reps.map((r) => (r.key === "sadhana" ? { ...r, zohoUserId: "rep_1" } : r.key === "ravi" ? { ...r, email: "rep2@example.com" } : r));
  await saveConfig(t.deps, c);
  const leads = [
    t.crm.addLead({ id: "L1", firstName: "A", lastName: "One", company: "Acme", leadSource: "Calendly", phone: "+919800000001", ownerId: "rep_1" } as never),
    t.crm.addLead({ id: "L2", firstName: "B", lastName: "Two", company: "Beta", leadSource: "Calendly", phone: "+919800000002", ownerId: "rep_2" } as never),
    t.crm.addLead({ id: "L3", firstName: "C", lastName: "Three", company: "Gamma", leadSource: "Calendly", phone: "+919800000003", ownerId: "mgr_1" } as never),
  ];
  await t.deps.stores.leadMirror!.upsertMany(leads as never, "2026-12-11T04:00:00.000Z");
  await t.deps.stores.kv.set(MIRROR_STATE_KEY, JSON.stringify({ fullLoadCompletedAt: "2026-12-11T04:00:00.000Z", lastSyncAt: "2026-12-11T04:59:00.000Z", callSummaryVersion: CALL_SUMMARY_VERSION }));
  for (const id of ["L1", "L2", "L3"]) await allocateLead(t.deps, id, { priority: "P1" });
  const all = await loadAll(t.deps);
  for (const id of ["L1", "L2", "L3"]) all[id]!.rep = "prateek";
  await t.deps.stores.kv.set("alloc:assignments", JSON.stringify(all));
  return t;
};

describe("reset every open lead to its CRM owner", () => {
  it("preview changes nothing; apply moves leads to the owner's rep with a same-day timer; non-rep owners stay", async () => {
    const t = await setup();
    const p = await resetToCrmOwners(t.deps, { apply: false, by: "Ops" });
    expect(p).toMatchObject({ applied: false, open: 3, moved: 2, unchanged: 0, notInCopy: 0 });
    expect(p.notARep).toEqual([{ owner: "Maya Manager", count: 1 }]);
    expect((await loadAll(t.deps)).L1!.rep).toBe("prateek");
    const r = await resetToCrmOwners(t.deps, { apply: true, by: "Ops" });
    expect(r).toMatchObject({ applied: true, moved: 2 });
    const all = await loadAll(t.deps);
    expect(all.L1!.rep).toBe("sadhana");
    expect(all.L2!.rep).toBe("ravi");
    expect(all.L3!.rep).toBe("prateek");
    expect(all.L1!.slaDueAt).toBe(all.L1!.reassignAt);
    expect(all.L1!.log.at(-1)).toMatchObject({ kind: "override", reason: "Reset to the CRM owner" });
    expect((await resetToCrmOwners(t.deps, { apply: false, by: "Ops" })).moved).toBe(0);
  });
  it("queueOnly: only queued, never-called leads go to their owner; held, called and non-rep-owned leads stay", async () => {
    const t = await setup();
    const all = await loadAll(t.deps);
    all.L1!.rep = null; // queued, owner is a rep
    all.L2!.rep = null; all.L2!.firstCallAt = "2026-12-11T04:30:00.000Z"; // queued but already called: not in scope
    all.L3!.rep = null; // queued, owner is not a rep: stays queued
    await t.deps.stores.kv.set("alloc:assignments", JSON.stringify(all));
    const p = await resetToCrmOwners(t.deps, { apply: false, by: "Ops", queueOnly: true });
    expect(p).toMatchObject({ open: 2, moved: 1 });
    expect(p.notARep).toEqual([{ owner: "Maya Manager", count: 1 }]);
    await resetToCrmOwners(t.deps, { apply: true, by: "Ops", queueOnly: true });
    const after = await loadAll(t.deps);
    expect(after.L1!.rep).toBe("sadhana");
    expect(after.L1!.log.at(-1)).toMatchObject({ kind: "override", reason: "Reset to the CRM owner" });
    expect(after.L2!.rep).toBeNull();
    expect(after.L3!.rep).toBeNull();
    // a lead someone holds is never touched in queue-only mode
    after.L1!.rep = "prateek"; await t.deps.stores.kv.set("alloc:assignments", JSON.stringify(after));
    expect((await resetToCrmOwners(t.deps, { apply: false, by: "Ops", queueOnly: true })).moved).toBe(0);
  });
});
