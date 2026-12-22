import { describe, expect, it } from "vitest";
import { noTimer, slaAction, timers } from "../../src/core/allocation.js";
import { allocateLead, allocationSweep, loadAll, loadConfig, overrideAssignment, saveConfig, setDeptTimers, setTimersPaused, setZohoOwnerSync, syncZohoOwner } from "../../src/services/allocation.js";
import { previousAllocConfig } from "../helpers/previous-alloc.js";
import { makeTestDeps } from "../helpers/deps.js";

const setup = async () => {
  const t = makeTestDeps({ now: "2026-11-24T05:00:00.000Z" }); // 10:30 IST, a Tuesday
  for (const id of ["OLD", "NEW", "MOVED"]) t.crm.addLead({ id, firstName: id, lastName: "X", company: "Acme", leadSource: "Calendly", phone: "+919800000000" });
  await saveConfig(t.deps, { ...previousAllocConfig(), enabled: true });
  return t;
};

describe("resume call timers for new leads only", () => {
  it("leads held before the resume are never moved; leads given out after it are", async () => {
    const t = await setup();
    await allocateLead(t.deps, "OLD", { priority: "P1" });
    await allocateLead(t.deps, "MOVED", { priority: "P1" });
    await setTimersPaused(t.deps, true, "Mgr");
    t.clock.advance(60 * 60_000);
    const r = await setTimersPaused(t.deps, false, "Mgr", { newOnly: true });
    expect(r).toMatchObject({ paused: false, restarted: 0, withoutTimer: 2 });
    const cfg = await loadConfig(t.deps);
    expect(cfg.timersPaused).toBeUndefined();
    expect(cfg.timersFrom).toBe(t.clock.now().toISOString());
    const oldRep = (await loadAll(t.deps)).OLD!.rep;
    const sentBefore = t.notifier.notifications.length;
    t.clock.advance(60_000);
    await allocateLead(t.deps, "NEW", { priority: "P1" });
    // a manager moves MOVED: it changes hands after the resume, so it gets a timer again
    await overrideAssignment(t.deps, "MOVED", "nafis", "Mgr", "covering");
    t.clock.advance(6 * 3_600_000); // well past every timer, same working day
    await allocationSweep(t.deps);
    const all = await loadAll(t.deps);
    expect(all.OLD!.rep).toBe(oldRep); // no timer: stays with its holder
    expect(all.OLD!.missedBy).toEqual([]);
    expect(all.NEW!.missedBy.length).toBeGreaterThan(0); // new lead: missed and moved on
    expect(all.MOVED!.missedBy).toContain("nafis");
    expect(t.notifier.notifications.slice(sentBefore).some((n) => n.message.includes("OLD X"))).toBe(false); // no reminder for the old lead after the resume
  });
  it("a row set to never move: the lead stays with its holder with no reminder, company-wide and with department timers; other rows still move", async () => {
    for (const dept of [false, true]) {
      const t = await setup();
      t.crm.addLead({ id: "LI", firstName: "LI", lastName: "X", company: "Acme", leadSource: "Incorporation LinkdIn", phone: "+919800000001" });
      const cfg = await loadConfig(t.deps);
      cfg.reps = cfg.reps.map((r) => ({ ...r, email: `${r.key}@example.com` }));
      const li = cfg.rows.filter((r) => r.types.includes("linkedin"));
      expect(li.length).toBeGreaterThan(0);
      li.forEach((r) => { r.noReassign = true; });
      await saveConfig(t.deps, cfg);
      if (dept) {
        await t.deps.stores.kv.set("org:departments", JSON.stringify({ version: 1, departments: [{ id: "d1", name: "CFO 3", head: null, managers: [], members: cfg.reps.map((r) => r.email) }] }));
        await setTimersPaused(t.deps, true, "Mgr");
        await setDeptTimers(t.deps, "d1", true, "Mgr");
        t.clock.advance(1000);
      }
      await allocateLead(t.deps, "LI", { priority: "P1" });
      await allocateLead(t.deps, "NEW", { priority: "P1" });
      const first = (await loadAll(t.deps)).LI!;
      expect(li.map((r) => r.id)).toContain(first.rowId);
      await allocationSweep(t.deps); // starts department timers
      const sent = t.notifier.notifications.length;
      for (let i = 0; i < 4; i++) { t.clock.advance(65 * 60_000); await allocationSweep(t.deps); }
      const all = await loadAll(t.deps);
      expect(all.LI!.rep).toBe(first.rep);
      expect(all.LI!.missedBy).toEqual([]);
      expect(all.NEW!.missedBy.length).toBeGreaterThan(0);
      expect(t.notifier.notifications.slice(sent).some((n) => n.message.includes("LI X"))).toBe(false);
    }
  });
  it("resuming without newOnly restarts every timer and clears timersFrom", async () => {
    const t = await setup();
    await allocateLead(t.deps, "OLD", { priority: "P1" });
    await setTimersPaused(t.deps, true, "Mgr");
    await setTimersPaused(t.deps, false, "Mgr", { newOnly: true });
    await setTimersPaused(t.deps, true, "Mgr");
    const r = await setTimersPaused(t.deps, false, "Mgr");
    expect(r.restarted).toBe(1);
    expect((await loadConfig(t.deps)).timersFrom).toBeUndefined();
  });
  it("department timers: only new leads of people in a switched-on department run a timer; everyone else stays paused", async () => {
    const t = await setup();
    const cfg0 = await loadConfig(t.deps);
    // every rep gets an email; the first rep is outside the department, the rest are in it
    cfg0.reps = cfg0.reps.map((r) => ({ ...r, email: `${r.key}@example.com` }));
    await saveConfig(t.deps, cfg0);
    const [outside, ...inside] = cfg0.reps.map((r) => r.key);
    await t.deps.stores.kv.set("org:departments", JSON.stringify({ version: 1, departments: [{ id: "d1", name: "CFO 3", head: null, managers: [], members: inside.map((k) => `${k}@example.com`) }] }));
    await allocateLead(t.deps, "OLD", { priority: "P1" });
    await setTimersPaused(t.deps, true, "Mgr");
    await expect(setDeptTimers(t.deps, "d1", true, "Mgr")).resolves.toHaveProperty("d1");
    t.clock.advance(60_000);
    // after the switch-on: NEW goes to someone in the department, MOVED to the one outside it
    await allocateLead(t.deps, "NEW", { priority: "P1" });
    await overrideAssignment(t.deps, "NEW", inside[0]!, "Mgr", "dept test");
    await allocateLead(t.deps, "MOVED", { priority: "P1" });
    await overrideAssignment(t.deps, "MOVED", outside!, "Mgr", "dept test");
    const oldRep = (await loadAll(t.deps)).OLD!.rep;
    await allocationSweep(t.deps); // the minute sweep: arms the new department lead (a fresh timer from now), nothing moves yet
    expect((await loadAll(t.deps)).NEW!.timerArmed).toBeTruthy();
    t.clock.advance(6 * 3_600_000);
    await allocationSweep(t.deps);
    const all = await loadAll(t.deps);
    expect(all.OLD!.rep).toBe(oldRep); // held from before: no timer
    expect(all.OLD!.missedBy).toEqual([]);
    expect(all.NEW!.missedBy).toContain(inside[0]); // the department's new lead: timer ran, moved on
    expect(all.NEW!.rep === null || inside.includes(all.NEW!.rep)).toBe(true); // ...but only to someone in the department (or the manager queue)
    expect(all.NEW!.rep).not.toBe(outside);
    expect(all.MOVED!.missedBy).toEqual([]); // outside the department: paused
    // an armed timer survives a moment out of the department (a board edit or a failed read): not dropped, not skipped
    expect(all.NEW!.timerSkip).toBeUndefined();
    // switching off, and a company-wide resume, clear it
    await setDeptTimers(t.deps, "d1", false, "Mgr");
    expect((await loadConfig(t.deps)).deptTimers).toBeUndefined();
    await setDeptTimers(t.deps, "d1", true, "Mgr");
    await setTimersPaused(t.deps, false, "Mgr", { newOnly: true });
    expect((await loadConfig(t.deps)).deptTimers).toBeUndefined();
    // only while the company-wide timers are paused
    await expect(setDeptTimers(t.deps, "d1", true, "Mgr")).rejects.toThrow("timers_running");
  });
  it("department timers: someone placed in the department later never has their backlog reminded or moved; a tier change does not start a timer", async () => {
    const t = await setup();
    const cfg0 = await loadConfig(t.deps);
    cfg0.reps = cfg0.reps.map((r) => ({ ...r, email: `${r.key}@example.com` }));
    await saveConfig(t.deps, cfg0);
    const keys = cfg0.reps.map((r) => r.key);
    const board = (members: string[]) => t.deps.stores.kv.set("org:departments", JSON.stringify({ version: 1, departments: [{ id: "d1", name: "CFO 3", head: null, managers: [], members: members.map((k) => `${k}@example.com`) }] }));
    await board([]); // nobody in it yet
    await setTimersPaused(t.deps, true, "Mgr");
    await setDeptTimers(t.deps, "d1", true, "Mgr");
    t.clock.advance(60_000);
    await allocateLead(t.deps, "NEW", { priority: "P1" }); // given out after the switch-on, but its holder is in no department yet
    const holder = (await loadAll(t.deps)).NEW!.rep!;
    await allocationSweep(t.deps);
    t.clock.advance(2 * 60 * 60_000);
    await board(keys); // two hours later everyone is placed in the department
    await allocationSweep(t.deps); // sees NEW as a held lead: no timer
    t.clock.advance(6 * 3_600_000);
    await allocationSweep(t.deps);
    const a = (await loadAll(t.deps)).NEW!;
    expect(a.rep).toBe(holder);
    expect(a.missedBy).toEqual([]);
    expect(a.timerSkip).toBe(a.assignedAt);
  });
  it("Zoho owner sync: Zoho owner follows the current holder of a lead given out (or moved) after the sync start", async () => {
    const t = await setup();
    const cfg0 = await loadConfig(t.deps);
    cfg0.reps = cfg0.reps.map((r) => ({ ...r, email: `${r.key}@example.com`, zohoUserId: `9000${cfg0.reps.indexOf(r)}` }));
    await saveConfig(t.deps, cfg0);
    await t.deps.stores.kv.set("org:departments", JSON.stringify({ version: 1, departments: [{ id: "d1", name: "CFO 3", head: null, managers: [], members: cfg0.reps.map((r) => r.email) }] }));
    await allocateLead(t.deps, "OLD", { priority: "P1" }); // held before anything is switched on
    t.clock.advance(60_000);
    await setTimersPaused(t.deps, true, "Mgr");
    await setDeptTimers(t.deps, "d1", true, "Mgr");
    await setZohoOwnerSync(t.deps, true, "Mgr");
    t.clock.advance(60_000);
    await allocateLead(t.deps, "NEW", { priority: "P1" });
    await allocationSweep(t.deps); // arms NEW
    await allocationSweep(t.deps); // writes its owner
    const all = await loadAll(t.deps);
    const zidOf = (key: string) => cfg0.reps.find((r) => r.key === key)!.zohoUserId;
    expect(t.crm.ownerWrites).toEqual([{ id: "NEW", ownerId: zidOf(all.NEW!.rep!) }]);
    expect(all.NEW!.zohoOwnerSynced).toBe(zidOf(all.NEW!.rep!));
    await allocationSweep(t.deps);
    expect(t.crm.ownerWrites).toHaveLength(1); // written once
    // a lead held from before, moved after the switch-on: Zoho follows the new holder
    const other = cfg0.reps.find((r) => r.key !== all.OLD!.rep)!.key;
    await overrideAssignment(t.deps, "OLD", other, "Mgr", "covering");
    await allocationSweep(t.deps);
    expect(t.crm.ownerWrites.map((w) => w.id)).toEqual(["NEW", "OLD"]);
    expect(t.crm.ownerWrites[1]!.ownerId).toBe(zidOf(other));
    await setZohoOwnerSync(t.deps, false, "Mgr");
    expect((await loadConfig(t.deps)).zohoOwnerSync).toBeUndefined();
  });
  it("office hours from 10:30: a lead given out at 10:00 IST starts counting at 10:30", () => {
    const hours = { days: [1, 2, 3, 4, 5, 6], startHour: 10.5, endHour: 19 };
    const row = { id: "r", firstCallMin: 5, reassignMin: 60 } as never;
    const t0 = new Date("2026-12-22T04:30:00.000Z"); // Tue 10:00 IST
    const tm = timers(row, t0, hours);
    expect(tm.slaDueAt).toBe("2026-12-22T05:05:00.000Z"); // 10:35 IST
    expect(tm.reassignAt).toBe("2026-12-22T06:00:00.000Z"); // 11:30 IST
  });
  it("noTimer / slaAction rule", () => {
    const a = { leadId: "x", tier: "A", rep: "r", assignedAt: "2026-12-01T00:00:00.000Z", slaStartAt: "2026-12-01T00:00:00.000Z", slaDueAt: "2026-12-01T00:05:00.000Z", reassignAt: "2026-12-01T00:30:00.000Z", missedBy: [], warned: {}, overrides: 0, calls: [], log: [] } as never;
    expect(noTimer(a, "2026-12-02T00:00:00.000Z")).toBe(true);
    expect(noTimer(a, null)).toBe(false);
    expect(slaAction(a, new Date("2026-12-03T00:00:00.000Z"), null, "2026-12-02T00:00:00.000Z")).toBe("none");
    expect(slaAction(a, new Date("2026-12-03T00:00:00.000Z"), null, null)).toBe("reassign");
  });
});
