import { describe, expect, it } from "vitest";
import { allocateLead, loadAll, loadConfig, saveConfig, setZohoOwnerSync, zohoOwnerSyncPass } from "../../src/services/allocation.js";
import { allocationConfigChanges } from "../../src/services/activity.js";
import { previousAllocConfig } from "../helpers/previous-alloc.js";
import { makeTestDeps } from "../helpers/deps.js";

const OWNERS = ["sadhana", "amit", "madhu", "debesh"];
/** LinkedIn rows: Sadhana and Amit; Madhu works another row only; "outsider" is a person in no row. */
const setup = async (keep = true) => {
  const t = makeTestDeps({ now: "2026-11-24T05:00:00.000Z" });
  const cfg = { ...previousAllocConfig(), enabled: true };
  const base = cfg.reps[0]!;
  cfg.reps = [...OWNERS, "outsider"].map((key) => ({ ...base, key, name: key, email: `${key}@example.com`, status: key === "debesh" ? "leave" as const : "active" as const, limits: { A: 1, B: 1, C: 1 } }));
  const row = { label: "x", firstCallMin: 5, reassignMin: 60, noReassign: true, ...(keep ? { keepCrmOwner: true } : {}) };
  cfg.rows = [
    { ...row, id: "ab_li", tiers: ["A", "B"], types: ["linkedin"], reps: ["amit", "sadhana"], fewestThisMonth: true },
    { ...row, id: "c_li", tiers: ["C"], types: ["linkedin"], reps: ["amit"] },
    { id: "rest", label: "rest", tiers: ["A", "B", "C"], types: ["direct", "form", "canada", "us_tax", "meta", "google", "website", "other"], reps: ["amit", "madhu", "debesh"], firstCallMin: 5, reassignMin: 60 },
  ];
  await saveConfig(t.deps, cfg);
  for (const r of cfg.reps) t.crm.addUser({ id: `z_${r.key}`, name: r.name, email: r.email!, role: "salesperson" });
  t.crm.addUser({ id: "z_admin", name: "Admin", email: "admin@example.com", role: "ops_admin" });
  const give = async (id: string, owner?: string, priority = "P1", leadSource = "Incorporation LinkdIn") => {
    t.crm.addLead({ id, firstName: id, lastName: "X", company: `Co ${id}`, leadSource, phone: `+9198000${String(id.length * 7919 + id.charCodeAt(id.length - 1)).padStart(5, "0")}`, ...(owner ? { ownerId: `z_${owner}` } : {}) });
    await allocateLead(t.deps, id, { priority });
    return (await loadAll(t.deps))[id]!;
  };
  return { t, give };
};

describe("rows that keep the CRM owner", () => {
  it("a new lead stays with its CRM owner, past limits and even from another row, and the owner sync writes nothing", async () => {
    const { t, give } = await setup();
    await setZohoOwnerSync(t.deps, true, "Mgr");
    expect(await give("L1", "sadhana")).toMatchObject({ rep: "sadhana", zohoOwnerSynced: "z_sadhana" });
    expect((await give("L22", "sadhana")).rep).toBe("sadhana"); // over her limit of 1
    const m = await give("L333", "madhu");
    expect(m.rep).toBe("madhu");
    expect(m.log.at(-1)).toMatchObject({ kind: "assigned", reason: "Kept the CRM owner" });
    await zohoOwnerSyncPass(t.deps);
    expect(t.crm.ownerWrites).toEqual([]);
  });
  it("owner on leave, in no row, not a rep, or missing: picked as usual, and the sync writes the pick", async () => {
    for (const owner of ["debesh", "outsider", "admin", undefined]) {
      const { t, give } = await setup();
      await setZohoOwnerSync(t.deps, true, "Mgr");
      expect((await give("L1", owner)).rep).toBe("amit");
      await zohoOwnerSyncPass(t.deps);
      expect(t.crm.ownerWrites).toEqual([{ id: "L1", ownerId: "z_amit" }]);
    }
  });
  it("setting off, or a lead of another row: picked as usual", async () => {
    expect((await (await setup(false)).give("L1", "sadhana")).rep).toBe("amit");
    expect((await (await setup()).give("L1", "madhu", "P1", "Calendly")).rep).toBe("amit");
  });
  it("a tier change to another keeping row leaves the holder and the hand-out time", async () => {
    const { t, give } = await setup();
    const a = await give("L1", "sadhana");
    t.clock.advance(60_000);
    await allocateLead(t.deps, "L1", { priority: "P3" });
    const b = (await loadAll(t.deps)).L1!;
    expect(b).toMatchObject({ rep: "sadhana", tier: "C", rowId: "c_li", assignedAt: a.assignedAt, zohoOwnerSynced: "z_sadhana" });
  });
  it("the activity log says what changed", async () => {
    const { t } = await setup(false);
    const cfg = await loadConfig(t.deps);
    const next = structuredClone(cfg); next.rows[0]!.keepCrmOwner = true;
    expect(allocationConfigChanges(cfg, next)).toEqual(["x: new leads stay with their Zoho owner"]);
  });
});
