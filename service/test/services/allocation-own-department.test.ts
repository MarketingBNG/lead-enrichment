import { describe, expect, it } from "vitest";
import { allocateLead, allocationSweep, loadAll, overrideAssignment, resetRepDepartmentsCache, saveConfig, setDeptTimers, setOwnerSyncSkipDepts, setTimersPaused, setZohoOwnerSync, zohoOwnerSyncPass } from "../../src/services/allocation.js";
import { previousAllocConfig } from "../helpers/previous-alloc.js";
import { makeTestDeps } from "../helpers/deps.js";

/** Live set-up: d3 (hem, pra) has timers and the owner sync; d2 (deb, rik) is left out of both. Only d3 is in the row. */
const setup = async () => {
  resetRepDepartmentsCache();
  const t = makeTestDeps({ now: "2026-11-24T06:00:00.000Z" });
  const cfg = { ...previousAllocConfig(), enabled: true };
  const { dailyCap: _, ...base } = cfg.reps[0]!;
  cfg.reps = ["hem", "pra", "deb", "rik"].map((key) => ({ ...base, key, name: key, email: `${key}@example.com`, status: key === "deb" ? "leave" as const : "active" as const, limits: { A: 0, B: 0, C: 0 } }));
  cfg.rows = [{ id: "m", label: "Meta", tiers: ["A", "B", "C"], types: ["direct"], reps: ["hem", "pra"], firstCallMin: 15, reassignMin: 60, fewestThisMonth: true }];
  await saveConfig(t.deps, cfg);
  for (const r of cfg.reps) t.crm.addUser({ id: `z_${r.key}`, name: r.name, email: r.email!, role: "salesperson" });
  await t.deps.stores.kv.set("org:departments", JSON.stringify({ version: 1, departments: [{ id: "d3", name: "CFO 3", head: null, managers: [], members: ["hem@example.com", "pra@example.com"] }, { id: "d2", name: "CFO 2", head: null, managers: ["rik@example.com"], members: ["deb@example.com"] }] }));
  await setTimersPaused(t.deps, true, "M"); await setDeptTimers(t.deps, "d3", true, "M"); await setOwnerSyncSkipDepts(t.deps, ["d2"]); await setZohoOwnerSync(t.deps, true, "M");
  t.clock.advance(1000);
  const give = async (id: string, owner: string) => { t.crm.addLead({ id, firstName: id, lastName: "X", company: `Co ${id}`, leadSource: "Calendly", ownerId: `z_${owner}` }); await allocateLead(t.deps, id, { priority: "P2" }); return (await loadAll(t.deps))[id]!; };
  return { t, give };
};

describe("a department left out of the owner sync keeps its CRM leads", () => {
  it("their leads stay with them, run no timer, never move, and the CRM is not written", async () => {
    const { t, give } = await setup();
    expect((await give("D1", "deb")).rep).toBe("deb"); // on leave, in no row
    expect((await give("R1", "rik")).rep).toBe("rik");
    for (let i = 0; i < 5; i++) { t.clock.advance(65 * 60_000); await allocationSweep(t.deps); }
    const all = await loadAll(t.deps);
    expect([all.D1!.rep, all.R1!.rep]).toEqual(["deb", "rik"]);
    expect([...all.D1!.missedBy, ...all.R1!.missedBy]).toEqual([]);
    expect(all.D1!.log.filter((e) => e.kind.startsWith("warn") || e.kind === "miss")).toEqual([]);
    expect(t.crm.ownerWrites).toEqual([]);
  });
  it("other departments' leads work as before", async () => {
    const { t, give } = await setup();
    expect((await give("P1", "pra")).rep).toBe("hem");
    await zohoOwnerSyncPass(t.deps);
    expect(t.crm.ownerWrites).toEqual([{ id: "P1", ownerId: "z_hem" }]);
  });
  it("the sync never replaces their name in the CRM, even when someone else holds the lead here", async () => {
    const { t, give } = await setup();
    await give("D1", "deb"); await overrideAssignment(t.deps, "D1", "pra", "Mgr", "covering");
    await give("P1", "hem"); await overrideAssignment(t.deps, "P1", "pra", "Mgr", "covering");
    await zohoOwnerSyncPass(t.deps);
    expect(t.crm.ownerWrites).toEqual([{ id: "P1", ownerId: "z_pra" }]);
  });
  it("departments cannot be read: nothing is given out or written until they can", async () => {
    const { t } = await setup();
    const doc = (await t.deps.stores.kv.get("org:departments"))!; await t.deps.stores.kv.set("org:departments", "{broken");
    t.crm.addLead({ id: "D1", firstName: "D", lastName: "X", company: "C", leadSource: "Calendly", ownerId: "z_deb" });
    expect(await allocateLead(t.deps, "D1", { priority: "P2" })).toBeNull();
    await t.deps.stores.kv.set("org:departments", doc);
    expect((await allocateLead(t.deps, "D1", { priority: "P2" }))!.rep).toBe("deb");
  });
});
