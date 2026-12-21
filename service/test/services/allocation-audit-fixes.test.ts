import { describe, expect, it } from "vitest";
import { allocateLead, allocationSweep, groupNotes, handOverLead, loadAll, saveConfig, setTimersPaused } from "../../src/services/allocation.js";
import { repLoads, OWNER_RESET_REASON, type Assignment } from "../../src/core/allocation.js";
import { leadInScope, type Scope } from "../../src/services/dept-scope.js";
import { previousAllocConfig } from "../helpers/previous-alloc.js";
import { makeTestDeps } from "../helpers/deps.js";

const setup = async () => {
  const t = makeTestDeps({ now: "2026-11-24T05:00:00.000Z" });
  t.crm.addLead({ id: "L1", firstName: "Asha", lastName: "Rao", company: "Acme", leadSource: "Calendly", phone: "+919800000000", email: "a@acme.com" });
  await saveConfig(t.deps, { ...previousAllocConfig(), enabled: true });
  return t;
};
const gates = (t: Awaited<ReturnType<typeof setup>>, g: Record<string, { outcome: string; priority?: string }>) => {
  const r = t.deps.stores.research as unknown as { forLeads: unknown; leadIdsByGate: unknown };
  r.leadIdsByGate = async () => [];
  r.forLeads = async (ids: string[]) => Object.fromEntries(ids.filter((id) => g[id]).map((id) => [id, [{ status: "done", gate: { reasons: [], ...g[id] }, requestedAt: "2026-11-24T04:00:00.000Z", completedAt: "2026-11-24T04:30:00.000Z" }]]));
};

describe("allocation audit fixes (21 Dec 2026)", () => {
  it("a tier change never takes back a lead a person placed (hand-over / override)", async () => {
    const t = await setup();
    const a0 = await allocateLead(t.deps, "L1", { priority: "P3" });
    const other = (await loadAll(t.deps)).L1!.rep === "sadhana" ? "debesh" : "sadhana";
    await handOverLead(t.deps, "L1", other, null, "m", "number belongs to another rep");
    gates(t, { L1: { outcome: "pass", priority: "P1" } });
    t.clock.advance(60_000);
    await allocationSweep(t.deps);
    const a = (await loadAll(t.deps)).L1!;
    expect(a0).toBeTruthy();
    expect(a.tier).toBe("A");
    expect(a.rep).toBe(other);
  });

  it("no 'Call within' promise while timers are paused", async () => {
    const t = await setup();
    await setTimersPaused(t.deps, true, "m");
    t.notifier.notifications.length = 0;
    await allocateLead(t.deps, "L1", { priority: "P2" });
    const msgs = t.notifier.notifications.map((n) => n.message ?? (n as unknown as { msg: string }).msg ?? JSON.stringify(n));
    expect(msgs.length).toBeGreaterThan(0);
    expect(msgs.join(" ")).not.toMatch(/Call within/);
  });

  it("with timers on, the new-lead message still gives the deadline", async () => {
    const t = await setup();
    t.notifier.notifications.length = 0;
    await allocateLead(t.deps, "L1", { priority: "P2" });
    expect(JSON.stringify(t.notifier.notifications)).toMatch(/Call within/);
  });

  it("handing back to the CRM owner is not counted as a lead given out", () => {
    const now = new Date("2026-12-21T06:00:00.000Z");
    const a = { leadId: "x", rowId: "b_meta", assignedAt: now.toISOString(), log: [
      { at: now.toISOString(), kind: "assigned", rep: "madhu", rowId: "b_meta" },
      { at: now.toISOString(), kind: "override", rep: "prateek", reason: OWNER_RESET_REASON },
    ] } as unknown as Assignment;
    const l = repLoads([a], now);
    expect(l.byRow.b_meta).toEqual({ madhu: 1 });
  });

  it("grouped manager notes keep who they are about", () => {
    const n = (about: string) => ({ repKey: null, leadId: about, about, msg: "x", group: "queue", many: (k: number) => `${k} leads` });
    const out = groupNotes([n("a"), n("a"), n("a"), n("a"), n("b"), n("b"), n("b"), n("b")]);
    expect(out.map((o) => o.about).sort()).toEqual(["a", "b"]);
  });

  it("switching allocation back on restarts timers that ran out while off: nobody is moved", async () => {
    const t = await setup();
    await allocateLead(t.deps, "L1", { priority: "P2" });
    const rep0 = (await loadAll(t.deps)).L1!.rep;
    const { loadConfig } = await import("../../src/services/allocation.js");
    const c = await loadConfig(t.deps);
    await saveConfig(t.deps, { ...c, enabled: true, disabledAt: t.deps.clock.now().toISOString() });
    t.clock.advance(3 * 3600_000);
    gates(t, { L1: { outcome: "pass", priority: "P2" } });
    const out = await allocationSweep(t.deps);
    const a = (await loadAll(t.deps)).L1!;
    expect(out.reassigned).toBe(0);
    expect(a.rep).toBe(rep0);
    expect(Date.parse(a.reassignAt)).toBeGreaterThan(t.deps.clock.now().getTime());
    expect((await loadConfig(t.deps)).disabledAt).toBeUndefined();
  });

  it("scheduled switch-on, and leads from before 'new leads from' are never given out", async () => {
    const t = await setup();
    const { loadConfig } = await import("../../src/services/allocation.js");
    const c = await loadConfig(t.deps);
    const from = new Date(t.deps.clock.now().getTime() + 3600_000).toISOString();
    await saveConfig(t.deps, { ...c, enabled: false, enableAt: from, newLeadsFrom: from });
    (t.crm as unknown as { addLead: (l: object) => void }).addLead({ id: "L2", firstName: "New", lastName: "One", company: "N", leadSource: "Calendly", phone: "+919800000009", createdAt: new Date(Date.parse(from) + 60_000).toISOString() });
    (await t.crm.getLead("L1") as { createdAt?: string }).createdAt = new Date(Date.parse(from) - 86_400_000).toISOString();
    t.clock.advance(2 * 3600_000);
    const r = t.deps.stores.research as unknown as { forLeads: unknown; leadIdsByGate: unknown };
    const at = t.deps.clock.now().toISOString();
    r.leadIdsByGate = async () => ["L1", "L2"];
    r.forLeads = async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, [{ status: "done", gate: { outcome: "pass", priority: "P2", reasons: [] }, requestedAt: at, completedAt: at }]]));
    await allocationSweep(t.deps);
    const all = await loadAll(t.deps);
    expect((await loadConfig(t.deps)).enabled).toBe(true);
    expect(all.L1).toBeUndefined();
    expect(all.L2?.rep).toBeTruthy();
  });

  it("a row with noOpenLimit ignores reps' open-lead limits", async () => {
    const { pickRep, defaultAllocConfig } = await import("../../src/core/allocation.js");
    const cfg = defaultAllocConfig();
    const row = cfg.rows.find((r) => r.id === "b_meta")!;
    const full = Object.fromEntries(row.reps.map((k) => [k, { A: 0, B: 99, C: 0 }]));
    expect(pickRep(cfg, row, "B", full).rep).toBeNull();
    expect(pickRep(cfg, { ...row, noOpenLimit: true }, "B", full).rep).toBeTruthy();
  });

  it("a department manager sees a queued lead their rep missed", () => {
    const scope = { all: false, ownerIds: new Set<string>(), repKeys: new Set(["r1"]) } as unknown as Scope;
    expect(leadInScope(scope, "admin", { rep: null, closed: false, missedBy: ["r1"] })).toBe(true);
    expect(leadInScope(scope, "admin", { rep: null, closed: false, missedBy: ["r2"] })).toBe(false);
  });
});
