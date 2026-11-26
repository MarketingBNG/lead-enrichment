import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { currentMonthIst, monthBounds } from "../../src/services/sales-report.js";
import type { GateResult } from "../../src/core/gate.js";

const gate = (priority: "P1" | "P2" | "P3"): GateResult => ({
  outcome: "pass", reasons: [], dm: "yes", dmSource: "title", preScore: 80, priority, matchedSignals: [], failedGates: [], basis: "research",
} as unknown as GateResult);

async function setup() {
  const t = setupEnrichment({});
  const add = async (id: string, o: { owner: string; tier?: "P1" | "P2" | "P3"; converted?: boolean; services?: string; at?: string }) => {
    t.crm.addLead({ id, lastName: id, company: id, ownerId: o.owner, converted: o.converted ?? false, servicesRequired: o.services,
      createdAt: o.at ?? "2026-03-10T05:00:00.000Z" } as never);
    if (o.tier) {
      const { record } = await t.deps.stores.research.create({ zohoLeadId: id, requestKey: `k:${id}`, reason: "backfill", day: "2026-03-10", status: "requested" });
      await t.deps.stores.research.complete(record.id, { status: "done", gate: gate(o.tier) });
    }
  };
  // Tier A: 6 leads, 1 converted (rep_1). Tier B: 6 leads, 3 converted (rep_2). One untiered lead.
  for (let i = 0; i < 6; i++) await add(`A${i}`, { owner: "rep_1", tier: "P1", converted: i === 0, services: i < 3 ? "Tax and accounting" : "Company incorporation" });
  for (let i = 0; i < 6; i++) await add(`B${i}`, { owner: "rep_2", tier: "P2", converted: i < 3, services: "Canada" });
  await add("N0", { owner: "rep_2" });
  await add("OLD", { owner: "rep_1", tier: "P1", converted: true, at: "2026-02-10T05:00:00.000Z" }); // another month
  // Allocation log for rep_1: one call within SLA (10 of 15 min), one late (40 of 15 min), one miss.
  const base = { tier: "A", leadType: "other", rowId: null, rep: "rep_1", slaDueAt: "2026-03-10T05:15:00.000Z", reassignAt: "2026-03-10T05:30:00.000Z", missedBy: [], warned: {}, overrides: 0, calls: [] };
  await t.deps.stores.kv.set("alloc:assignments", JSON.stringify({
    A0: { ...base, leadId: "A0", assignedAt: "2026-03-10T05:00:00.000Z", firstCallAt: "2026-03-10T05:10:00.000Z", log: [] },
    A1: { ...base, leadId: "A1", assignedAt: "2026-03-10T05:00:00.000Z", firstCallAt: "2026-03-10T05:40:00.000Z", log: [{ at: "x", kind: "miss", rep: "rep_1" }] },
  }));
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const login = async (userId: string) => {
    const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
    return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  };
  return { ...t, app, login };
}

describe("sales report", () => {
  it("month helpers use IST", () => {
    expect(currentMonthIst(new Date("2026-02-28T19:00:00Z"))).toBe("2026-03");
    expect(monthBounds("2026-03")).toEqual({ from: "2026-02-28T18:30:00.000Z", to: "2026-03-31T18:30:00.000Z" });
    expect(monthBounds("2026-13")).toBeNull();
  });

  it("403 for salespeople, 400 for a bad month", async () => {
    const t = await setup();
    expect((await t.app.inject({ method: "GET", url: "/api/sales-report", cookies: await t.login("rep_1") })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "GET", url: "/api/sales-report?month=nope", cookies: await t.login("mgr_1") })).statusCode).toBe(400);
  });

  it("conversion by tier, flag when Tier A is not better than B", async () => {
    const t = await setup();
    const r = (await t.app.inject({ method: "GET", url: "/api/sales-report?month=2026-03", cookies: await t.login("mgr_1") })).json();
    expect(r.totalLeads).toBe(13);
    const tier = (k: string) => r.tiers.find((x: { tier: string }) => x.tier === k);
    expect(tier("A")).toMatchObject({ leads: 6, converted: 1, pct: 16.7 });
    expect(tier("B")).toMatchObject({ leads: 6, converted: 3, pct: 50 });
    expect(tier("none")).toMatchObject({ leads: 1, converted: 0, pct: 0 });
    expect(r.tierFlag).toMatch(/need review/);
  });

  it("rep ranking, speed, SLA, misses and the skill matrix", async () => {
    const t = await setup();
    const r = (await t.app.inject({ method: "GET", url: "/api/sales-report?month=2026-03", cookies: await t.login("ops_1") })).json();
    expect(r.reps.map((x: { rep: string }) => x.rep)).toEqual(["rep_2", "rep_1"]); // 3/7 beats 1/6
    const one = r.reps.find((x: { rep: string }) => x.rep === "rep_1");
    expect(one).toMatchObject({ name: "Riya Rep", leads: 6, converted: 1, assigned: 2, called: 2, avgMinToFirstCall: 25, pctWithinSla: 33, misses: 1 });
    expect(one.byTier.A).toMatchObject({ leads: 6, converted: 1 });
    expect(one.byService.tax_accounting).toMatchObject({ leads: 3, converted: 1, pct: 33.3 });
    expect(one.byService.incorporation).toMatchObject({ leads: 3, converted: 0, pct: 0 });
    const two = r.reps.find((x: { rep: string }) => x.rep === "rep_2");
    expect(two).toMatchObject({ leads: 7, assigned: 0, avgMinToFirstCall: null, pctWithinSla: null });
    expect(two.byService.canada).toMatchObject({ leads: 6, converted: 3, pct: 50 });
    expect(two.byService.other.leads).toBe(1);
    expect(r.hints.calls).toBeNull();
  });

  it("shows no fake numbers when there is nothing, and hints at missing calls", async () => {
    const t = await setup();
    const empty = (await t.app.inject({ method: "GET", url: "/api/sales-report?month=2025-01", cookies: await t.login("mgr_1") })).json();
    expect(empty.totalLeads).toBe(0);
    expect(empty.tiers.every((x: { pct: number | null }) => x.pct === null)).toBe(true);
    expect(empty.tierFlag).toBeNull();
    await t.deps.stores.kv.set("alloc:assignments", "{}");
    const nocalls = (await t.app.inject({ method: "GET", url: "/api/sales-report?month=2026-03&fresh=1", cookies: await t.login("mgr_1") })).json();
    expect(nocalls.reps.every((x: { avgMinToFirstCall: number | null }) => x.avgMinToFirstCall === null)).toBe(true);
    expect(nocalls.hints.calls).toMatch(/No calls/);
  });
});
