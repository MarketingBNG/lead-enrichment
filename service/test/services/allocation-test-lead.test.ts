import { describe, expect, it } from "vitest";
import { allocationSweep, allocateLead, assignTestLead, followOwnerMove, loadAll, loadConfig, saveConfig, setOutcome } from "../../src/services/allocation.js";
import { makeTestDeps } from "../helpers/deps.js";

const setup = async () => {
  const t = makeTestDeps({ now: "2026-12-11T05:00:00.000Z" });
  t.crm.addLead({ id: "T1", lastName: "UIC Test Lead", company: "UIC Test", phone: "+910000000000" });
  t.crm.addLead({ id: "L1", firstName: "Asha", lastName: "Rao", company: "Acme", leadSource: "Calendly", phone: "+919800000000", email: "a@acme.com" });
  const c = await loadConfig(t.deps);
  c.enabled = true;
  c.reps.push({ key: "tester", name: "Tester", email: "tester@example.com", status: "active", limits: { A: 0, B: 0, C: 0 } });
  await saveConfig(t.deps, c);
  return t;
};

describe("test lead given straight to a tester", () => {
  it("stays with the tester: no reminders, moves or re-allocation; an outcome ends it", async () => {
    const t = await setup();
    const a = await assignTestLead(t.deps, "T1", "tester", "Ops");
    expect(a).toMatchObject({ rep: "tester", test: true, leadName: "UIC Test Lead", company: "UIC Test", rowId: null });
    t.clock.advance(3 * 86_400_000);
    const out = await allocationSweep(t.deps);
    expect(out).toMatchObject({ warned: 0, reassigned: 0 });
    // Research passing later never hands it to a real rep.
    await allocateLead(t.deps, "T1", { priority: "P1" });
    const after = (await loadAll(t.deps)).T1!;
    expect(after).toMatchObject({ rep: "tester", test: true, missedBy: [], warned: {} });
    expect(after.closed).toBeFalsy();
    await setOutcome(t.deps, "T1", "not_fit", "Tester");
    expect((await loadAll(t.deps)).T1).toMatchObject({ closed: true, rep: "tester" });
  });

  it("refuses an unknown person, a missing lead, and a lead a real rep already holds", async () => {
    const t = await setup();
    await expect(assignTestLead(t.deps, "T1", "nobody", "Ops")).rejects.toMatchObject({ status: 400 });
    await expect(assignTestLead(t.deps, "NOPE", "tester", "Ops")).rejects.toMatchObject({ status: 404 });
    expect(await allocateLead(t.deps, "L1", { priority: "P1" })).toBeTruthy();
    await expect(assignTestLead(t.deps, "L1", "tester", "Ops")).rejects.toMatchObject({ status: 409 });
  });

  it("an old-lead move never takes it from the tester; closed or bad ids are refused", async () => {
    const t = await setup();
    t.crm.addLead({ id: "J1", lastName: "Converted", company: "X", converted: true } as never);
    await assignTestLead(t.deps, "T1", "tester", "Ops");
    const real = (await loadConfig(t.deps)).reps.find((r) => r.key !== "tester")!.key;
    await followOwnerMove(t.deps, "T1", real, "Follow-up 10 days");
    expect((await loadAll(t.deps)).T1!.rep).toBe("tester");
    await expect(assignTestLead(t.deps, "J1", "tester", "Ops")).rejects.toMatchObject({ status: 409 });
    await expect(assignTestLead(t.deps, "", "tester", "Ops")).rejects.toMatchObject({ status: 400 });
  });
});

describe("call timers paused by a manager", () => {
  it("no reminders or moves while paused; new leads are still given out; resuming restarts waiting timers", async () => {
    const t = await setup();
    const { setTimersPaused } = await import("../../src/services/allocation.js");
    await allocateLead(t.deps, "L1", { priority: "P1" });
    const before = (await loadAll(t.deps)).L1!;
    expect((await setTimersPaused(t.deps, true, "Mgr")).paused).toBe(true);
    t.clock.advance(3 * 86_400_000);
    expect(await allocationSweep(t.deps)).toMatchObject({ warned: 0, reassigned: 0 });
    const held = (await loadAll(t.deps)).L1!;
    expect(held.rep).toBe(before.rep);
    expect(held.missedBy).toEqual([]);
    t.crm.addLead({ id: "L2", firstName: "New", lastName: "Lead", company: "Co", leadSource: "Calendly", phone: "+919811111111" });
    expect(await allocateLead(t.deps, "L2", { priority: "P1" })).toBeTruthy();
    const r = await setTimersPaused(t.deps, false, "Mgr");
    expect(r).toMatchObject({ paused: false });
    expect(r.restarted).toBeGreaterThanOrEqual(1);
    const after = (await loadAll(t.deps)).L1!;
    expect(Date.parse(after.reassignAt)).toBeGreaterThan(Date.parse(t.clock.now().toISOString()));
    expect((await loadConfig(t.deps)).timersPaused).toBeUndefined();
  });
});

describe("resuming keeps a same-day lead same-day", () => {
  it("a lead handed out with an end-of-day deadline is not given the row's minutes on resume", async () => {
    const t = await setup();
    const { setTimersPaused } = await import("../../src/services/allocation.js");
    await allocateLead(t.deps, "L1", { priority: "P1" });
    const all = await loadAll(t.deps);
    all.L1!.slaDueAt = all.L1!.reassignAt; // same-day shape (as a queue hand-out leaves it)
    await t.deps.stores.kv.set("alloc:assignments", JSON.stringify(all));
    await setTimersPaused(t.deps, true, "Mgr");
    t.clock.advance(60_000);
    await setTimersPaused(t.deps, false, "Mgr");
    const a = (await loadAll(t.deps)).L1!;
    expect(a.slaDueAt).toBe(a.reassignAt);
  });
});
