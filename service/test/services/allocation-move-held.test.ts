import { describe, expect, it } from "vitest";
import { fromOwnerReset, openCounts, repLoads } from "../../src/core/allocation.js";
import { allocateLead, allocationSweep, loadAll, loadConfig, moveHeldLeads, overrideAssignment, saveConfig, setOwnerSyncSkipDepts, setDeptTimers, setTimersPaused, setZohoOwnerSync, syncZohoOwner, zohoOwnerSyncPass } from "../../src/services/allocation.js";
import { previousAllocConfig } from "../helpers/previous-alloc.js";
import { makeTestDeps } from "../helpers/deps.js";

const setup = async () => {
  const t = makeTestDeps({ now: "2026-11-24T05:00:00.000Z" });
  const cfg = { ...previousAllocConfig(), enabled: true };
  const base = cfg.reps[0]!;
  cfg.reps = ["a", "b", "c", "d", "e"].map((key) => ({ ...base, key, name: key.toUpperCase(), email: `${key}@example.com`, status: "active" as const, limits: { A: 0, B: 0, C: 0 } }));
  cfg.rows = [{ id: "all", label: "all", tiers: ["A", "B", "C"], types: ["direct"], reps: ["e"], firstCallMin: 5, reassignMin: 60 }];
  await saveConfig(t.deps, cfg);
  for (const r of cfg.reps) t.crm.addUser({ id: `z_${r.key}`, name: r.name, email: r.email!, role: "salesperson" });
  const add = async (id: string, rep: string, priority: string) => {
    t.crm.addLead({ id, firstName: id, lastName: "X", company: `Co ${id}`, leadSource: "Calendly" });
    await allocateLead(t.deps, id, { priority });
    await overrideAssignment(t.deps, id, rep, "Mgr", "setup");
  };
  for (let i = 0; i < 7; i++) await add(`A${i}`, "a", ["P1", "P2", "P3"][i % 3]!);
  for (let i = 0; i < 3; i++) await add(`D${i}`, "d", "P2");
  await add("E0", "e", "P2");
  t.clock.advance(60_000);
  await t.deps.stores.kv.set("org:departments", JSON.stringify({ version: 1, departments: [{ id: "d1", name: "X", head: null, managers: [], members: cfg.reps.map((r) => r.email) }] }));
  await setTimersPaused(t.deps, true, "Mgr");
  await setDeptTimers(t.deps, "d1", true, "Mgr");
  await setZohoOwnerSync(t.deps, true, "Mgr");
  t.clock.advance(60_000);
  return t;
};
const MOVES = [{ from: "a", to: ["b", "c"] }, { from: "d", to: ["a"] }];
const held = async (t: Awaited<ReturnType<typeof setup>>) => {
  const n: Record<string, number> = {};
  for (const a of Object.values(await loadAll(t.deps))) if (a.rep) n[a.rep] = (n[a.rep] ?? 0) + 1;
  return n;
};

describe("moving held leads to other people", () => {
  it("the preview changes nothing", async () => {
    const t = await setup();
    const before = JSON.stringify(await loadAll(t.deps));
    expect(await moveHeldLeads(t.deps, MOVES, { apply: false, by: "Mgr" })).toMatchObject({ applied: false, moved: 10, skipped: 0 });
    expect(JSON.stringify(await loadAll(t.deps))).toBe(before);
  });
  it("splits equally, keeps the chain apart, and never reaches the CRM, timers, notifications or lead counts", async () => {
    const t = await setup();
    const before = await loadAll(t.deps), month = repLoads(Object.values(before), t.clock.now()).month;
    const sent = t.notifier.notifications.length;
    await moveHeldLeads(t.deps, MOVES, { apply: true, by: "Mgr" });
    expect(await held(t)).toEqual({ b: 4, c: 3, a: 3, e: 1 });
    const all = await loadAll(t.deps);
    expect(Object.values(all).filter((a) => a.rep === "a").map((a) => a.leadId).sort()).toEqual(["D0", "D1", "D2"]);
    for (const id of Object.keys(all)) expect(all[id]!.assignedAt).toBe(before[id]!.assignedAt);
    expect(all.A0!.log.at(-1)).toMatchObject({ kind: "override", by: "Mgr", detail: "A → B" });
    expect(fromOwnerReset(all.A0!)).toBe(true);
    expect(openCounts(Object.values(all)).b).toBeUndefined();
    expect(repLoads(Object.values(all), t.clock.now()).month).toEqual(month);
    for (let i = 0; i < 4; i++) { t.clock.advance(65 * 60_000); await allocationSweep(t.deps); }
    expect(await held(t)).toEqual({ b: 4, c: 3, a: 3, e: 1 });
    expect(t.crm.ownerWrites).toEqual([]);
    expect(t.notifier.notifications.length).toBe(sent);
  });
  it("a lead the owner sync would write stays with its holder", async () => {
    const t = await setup();
    await overrideAssignment(t.deps, "A0", "a", "Mgr", "given today");
    const r = await moveHeldLeads(t.deps, [{ from: "a", to: ["b"] }], { apply: true, by: "Mgr" });
    expect(r.skipped).toBe(1);
    expect((await loadAll(t.deps)).A0!.rep).toBe("a");
  });
  it("refuses unknown people, repeats and a move to oneself", async () => {
    const t = await setup();
    for (const m of [[], [{ from: "a", to: [] }], [{ from: "a", to: ["zz"] }], [{ from: "a", to: ["a"] }], [{ from: "a", to: ["b", "b"] }], [{ from: "a", to: ["b"] }, { from: "a", to: ["c"] }]])
      await expect(moveHeldLeads(t.deps, m, { apply: true, by: "Mgr" })).rejects.toThrow("unknown_rep");
    expect((await loadConfig(t.deps)).enabled).toBe(true);
  });
  it("a department left out of the owner sync is never written, also by hand or when departments cannot be read; others still are", async () => {
    const t = await setup();
    await t.deps.stores.kv.set("org:departments", JSON.stringify({ version: 1, departments: [{ id: "d1", name: "X", head: null, managers: [], members: ["e@example.com"] }, { id: "d2", name: "Y", head: "a@example.com", managers: ["b@example.com"], members: ["c@example.com", "d@example.com"] }] }));
    await expect(setOwnerSyncSkipDepts(t.deps, ["nope"])).rejects.toThrow("unknown_department");
    await setOwnerSyncSkipDepts(t.deps, ["d2"]);
    await overrideAssignment(t.deps, "A0", "a", "Mgr", "given today");
    await overrideAssignment(t.deps, "A1", "b", "Mgr", "given today");
    await overrideAssignment(t.deps, "A2", "e", "Mgr", "given today");
    await zohoOwnerSyncPass(t.deps);
    expect(t.crm.ownerWrites).toEqual([{ id: "A2", ownerId: "z_e" }]);
    await expect(syncZohoOwner(t.deps, "A0", "Mgr")).rejects.toThrow("not_eligible");
    // kept when the sync is switched off and on; a lead given out today moves inside the left-out department
    const from = (await loadConfig(t.deps)).zohoOwnerSync!.from;
    await setZohoOwnerSync(t.deps, false, "Mgr"); await setZohoOwnerSync(t.deps, true, "Mgr", from);
    expect(await moveHeldLeads(t.deps, [{ from: "a", to: ["c"] }], { apply: true, by: "Mgr" })).toMatchObject({ skipped: 0, moved: 5 });
    await zohoOwnerSyncPass(t.deps);
    expect(t.crm.ownerWrites.length).toBe(1);
    await overrideAssignment(t.deps, "A3", "e", "Mgr", "given today");
    await t.deps.stores.kv.set("org:departments", "{broken");
    await expect(zohoOwnerSyncPass(t.deps)).rejects.toThrow("departments_unreadable");
    expect(t.crm.ownerWrites.length).toBe(1);
  });
});
