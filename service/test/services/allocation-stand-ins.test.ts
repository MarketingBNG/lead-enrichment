import { describe, expect, it } from "vitest";
import { repLoads } from "../../src/core/allocation.js";
import { allocateLead, allocationSweep, handOverLead, loadAll, loadConfig, moveHeldLeads, saveConfig, setZohoOwnerSync, zohoOwnerSyncPass } from "../../src/services/allocation.js";
import { allocationConfigChanges } from "../../src/services/activity.js";
import { previousAllocConfig } from "../helpers/previous-alloc.js";
import { makeTestDeps } from "../helpers/deps.js";

/** As live: amit + sadhana on LinkedIn (kept owner), narpat (on leave, capped) + madhu on Meta. Stand-ins from 25 Nov (India). */
const setup = async (now: string, patch: (c: Awaited<ReturnType<typeof loadConfig>>) => void = () => undefined) => {
  const t = makeTestDeps({ now });
  const cfg = { ...previousAllocConfig(), enabled: true };
  const base = cfg.reps[0]!;
  const { dailyCap: _, ...plain } = base;
  cfg.reps = ["amit", "sadhana", "madhu", "narpat", "rikshita", "sanchit"].map((key) => ({ ...plain, key, name: key, email: `${key}@example.com`, status: key === "narpat" ? "leave" as const : "active" as const, limits: { A: 0, B: 0, C: 0 }, ...(key === "narpat" ? { dailyCap: 2 } : {}) }));
  const m = { firstCallMin: 5, reassignMin: 60, fewestThisMonth: true, tiers: ["A", "B", "C"] as Array<"A" | "B" | "C"> };
  cfg.rows = [
    { ...m, id: "li", label: "LinkedIn", types: ["linkedin"], reps: ["amit", "sadhana"], noReassign: true, keepCrmOwner: true },
    { ...m, id: "meta", label: "Meta", types: ["direct"], reps: ["narpat", "madhu"] },
  ];
  cfg.standIns = { amit: { to: ["rikshita", "sanchit"], from: "2026-11-25" }, narpat: { to: ["amit"], from: "2026-11-25" } };
  patch(cfg);
  await saveConfig(t.deps, cfg);
  for (const r of cfg.reps) t.crm.addUser({ id: `z_${r.key}`, name: r.name, email: r.email!, role: "salesperson" });
  const give = async (id: string, leadSource: string, owner?: string) => {
    t.crm.addLead({ id, firstName: id, lastName: "X", company: `Co ${id}`, leadSource, ...(owner ? { ownerId: `z_${owner}` } : {}) });
    await allocateLead(t.deps, id, { priority: "P2" });
    return (await loadAll(t.deps))[id]!.rep;
  };
  const many = async (n: number, p: string, src: string, owner?: string) => { const out: Array<string | null> = []; for (let i = 0; i < n; i++) out.push(await give(`${p}${i}`, src, owner)); return out; };
  return { t, give, many };
};
const LI = "Incorporation LinkdIn", META = "Calendly", BEFORE = "2026-11-24T18:29:00.000Z", AFTER = "2026-11-24T18:31:00.000Z";

describe("stand-ins for new leads", () => {
  it("nothing changes before the start day (India time)", async () => {
    const { give } = await setup(BEFORE);
    expect(await give("L1", LI, "amit")).toBe("amit");
    expect(await give("M1", META)).toBe("madhu"); // narpat is on leave
  });
  it("leads owned by amit in the CRM are split equally; sadhana keeps hers; the CRM owner is not marked as synced", async () => {
    const { t, many, give } = await setup(AFTER);
    expect(await many(6, "L", LI, "amit")).toEqual(["rikshita", "sanchit", "rikshita", "sanchit", "rikshita", "sanchit"]);
    expect(await give("S1", LI, "sadhana")).toBe("sadhana");
    const a = (await loadAll(t.deps)).L0!;
    expect(a.log[0]).toMatchObject({ kind: "assigned", rep: "rikshita", via: "amit" });
    expect(a.zohoOwnerSynced).toBeUndefined();
  });
  it("with no usable CRM owner, amit's share is split and sadhana's stays half", async () => {
    const { many } = await setup(AFTER);
    const got = await many(8, "L", LI);
    expect([got.filter((x) => x === "sadhana").length, got.filter((x) => x === "rikshita").length, got.filter((x) => x === "sanchit").length]).toEqual([4, 2, 2]);
  });
  it("narpat's share (on leave) goes to amit only, with narpat's daily cap, and is not passed on to amit's stand-ins", async () => {
    const { t, many } = await setup(AFTER);
    expect(await many(6, "M", META)).toEqual(["amit", "madhu", "amit", "madhu", "madhu", "madhu"]); // cap 2 a day
    t.clock.advance(86_400_000);
    const next = await many(2, "N", META); // the month counts are narpat's 2 vs madhu's 4
    expect(next).toEqual(["amit", "amit"]);
  });
  it("a stand-in on leave: the other one takes all; nobody free: the row goes on", async () => {
    const one = await setup(AFTER, (c) => { c.reps.find((r) => r.key === "rikshita")!.status = "leave"; });
    expect(await one.many(2, "L", LI, "amit")).toEqual(["sanchit", "sanchit"]);
    const none = await setup(AFTER, (c) => { for (const r of c.reps) if (r.key === "rikshita" || r.key === "sanchit") r.status = "leave"; });
    expect(await none.give("L1", LI, "amit")).toBe("sadhana");
  });
  it("a missed lead of narpat's share does not come back to amit", async () => {
    const { t, give } = await setup("2026-11-25T05:00:00.000Z");
    expect(await give("M1", META)).toBe("amit");
    t.clock.advance(61 * 60_000); await allocationSweep(t.deps);
    expect((await loadAll(t.deps)).M1!).toMatchObject({ rep: "madhu", missedBy: ["amit"] });
  });
  it("a tier change keeps a stand-in's lead with them", async () => {
    const { t, give } = await setup(AFTER, (c) => { c.rows[1]!.tiers = ["A", "B"]; c.rows.push({ ...c.rows[1]!, id: "meta_c", tiers: ["C"] }); });
    expect(await give("M1", META)).toBe("amit");
    await allocateLead(t.deps, "M1", { priority: "P3" });
    expect((await loadAll(t.deps)).M1!).toMatchObject({ rep: "amit", rowId: "meta_c" });
  });
  it("the activity log names the change", async () => {
    const { t } = await setup(AFTER);
    const c = await loadConfig(t.deps); const { standIns: _, ...without } = c;
    expect(allocationConfigChanges(without, c)).toEqual(["amit: new leads go to rikshita, sanchit from 2026-11-25", "narpat: new leads go to amit from 2026-11-25"]);
  });
});

describe("a lead a manager moved in bulk", () => {
  it("cannot be handed back by the dialer's key; the rep and managers still can", async () => {
    const { t, give } = await setup(BEFORE);
    await setZohoOwnerSync(t.deps, true, "Mgr", "2026-11-24T18:30:00.000Z");
    expect(await give("M1", META)).toBe("madhu");
    await moveHeldLeads(t.deps, [{ from: "madhu", to: ["amit"] }], { apply: true, by: "Mgr" });
    await expect(handOverLead(t.deps, "M1", "madhu@example.com", "amit", "Dialer", "Number owned by another dialer rep", true)).rejects.toMatchObject({ message: "moved_by_manager", status: 409 });
    expect((await loadAll(t.deps)).M1!.rep).toBe("amit");
    expect((await handOverLead(t.deps, "M1", "sadhana", "amit", "Amit", "covering")).rep).toBe("sadhana");
    expect((await handOverLead(t.deps, "M1", "madhu", "sadhana", "Dialer", "number", true)).rep).toBe("madhu"); // placed by a person since: allowed
  });
});

describe("a person who follows the CRM", () => {
  const follow = (c: Awaited<ReturnType<typeof loadConfig>>) => { delete c.standIns; const m = c.reps.find((r) => r.key === "narpat")!; m.crmLeadsOnly = true; m.limits = { A: 1, B: 1, C: 1 }; };
  it("keeps every lead the CRM gives them (on leave, past limits and cap) and gets no other; the CRM owner is not written", async () => {
    const { t, give, many } = await setup(AFTER, (c) => { follow(c); c.rows[1]!.reps = ["narpat", "madhu"]; });
    await setZohoOwnerSync(t.deps, true, "Mgr", "2026-11-24T18:30:00.000Z");
    expect(await many(4, "N", META, "narpat")).toEqual(["narpat", "narpat", "narpat", "narpat"]);
    expect(await give("L1", LI, "narpat")).toBe("narpat");
    await zohoOwnerSyncPass(t.deps);
    expect(t.crm.ownerWrites).toEqual([]);
    expect(await many(2, "M", META, "madhu")).toEqual(["madhu", "madhu"]);
    expect(await give("X1", META)).toBe("madhu");
  });
  it("active status changes nothing; a tier change keeps the lead with them", async () => {
    const { t, give } = await setup(AFTER, (c) => { follow(c); c.reps.find((r) => r.key === "narpat")!.status = "active"; c.rows[1]!.tiers = ["A", "B"]; c.rows.push({ ...c.rows[1]!, id: "meta_c", tiers: ["C"] }); });
    expect(await give("X1", META)).toBe("madhu");
    expect(await give("N1", META, "narpat")).toBe("narpat");
    await allocateLead(t.deps, "N1", { priority: "P3" });
    expect((await loadAll(t.deps)).N1!).toMatchObject({ rep: "narpat", rowId: "meta_c" });
  });
});

describe("a bulk move handed straight back", () => {
  it("does not count as a new lead for the person it came from; a later real move does", async () => {
    const { t, give } = await setup("2026-10-28T06:00:00.000Z");
    expect(await give("M1", META)).toBe("madhu"); // given out last month
    t.clock.advance(Date.parse("2026-11-24T06:00:00.000Z") - t.clock.now().getTime());
    await moveHeldLeads(t.deps, [{ from: "madhu", to: ["amit"] }], { apply: true, by: "Mgr" });
    await handOverLead(t.deps, "M1", "madhu", "amit", "Dialer", "Number owned by another dialer rep");
    const loads = async () => repLoads(Object.values(await loadAll(t.deps)), t.clock.now());
    expect(await loads()).toMatchObject({ month: {}, today: {}, byRow: {}, shareToday: {} });
    await handOverLead(t.deps, "M1", "sadhana", "madhu", "Madhu", "covering");
    expect((await loads()).month).toEqual({ sadhana: 1 });
  });
});
