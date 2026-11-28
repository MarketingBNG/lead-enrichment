/** AC10 (§17.10): managers see stale records, stage aging, next-action coverage and funnel conversion. */
import { describe, expect, it } from "vitest";
import { acceptance } from "./harness.js";

const DAY = 86_400_000;
const NOW = Date.parse("2026-03-02T05:30:00.000Z");
const iso = (d: number) => new Date(NOW + d * DAY).toISOString();

function seed(h: ReturnType<typeof acceptance>) {
  const lead = (id: string, status: string, over: Record<string, unknown> = {}) => h.crm.addLead({
    id, lastName: id, company: `Co ${id}`, source: "clay", status: status as never, salesOsManaged: true, ownerId: "rep_1",
    nextAction: "Call", nextActionAt: iso(1), modifiedAt: iso(-1), lastContactedAt: iso(-1), ...over,
  });
  // Funnel: 6 managed leads (1 nurture, 1 assigned, 2 contacted, 1 engaged, 1 converted) + 1 unmanaged legacy lead.
  lead("l_nurture", "nurture");
  lead("l_assigned", "assigned");
  lead("l_contacted_stale", "contacted", { lastContactedAt: iso(-12), modifiedAt: iso(-12) });       // stale (> 7 days)
  lead("l_contacted_nona", "contacted", { nextAction: undefined, nextActionAt: undefined });           // missing next action
  lead("l_engaged", "engaged");
  lead("l_converted", "engaged", { converted: true });
  h.crm.addLead({ id: "l_legacy", lastName: "Legacy", company: "Old", source: "legacy", status: null, legacyStatus: "Follow-up", ownerId: "rep_2", salesOsManaged: false });
  for (const id of ["l_assigned", "l_contacted_stale", "l_engaged"]) {
    h.crm.tasks.set(`t_${id}`, { id: `t_${id}`, type: "follow_up", subject: "Call", dueAt: iso(1), ownerId: "rep_1", status: "open", source: "system", linked: { type: "lead", id } });
  }

  const opp = (id: string, stage: string, enteredDaysAgo: number, over: Record<string, unknown> = {}) => {
    h.crm.addOpportunity({
      id, name: `Deal ${id}`, stage: stage as never, ownerId: "rep_2", salesOsManaged: true, amount: 10_000,
      stageEnteredAt: iso(-enteredDaysAgo), lastActivityAt: iso(-1), modifiedAt: iso(-1), nextAction: "Next", nextActionAt: iso(2), ...over,
    });
    h.crm.tasks.set(`t_${id}`, { id: `t_${id}`, type: "follow_up", subject: "Next", dueAt: iso(2), ownerId: "rep_2", status: "open", source: "system", linked: { type: "opportunity", id } });
  };
  opp("o_disc_1", "discovery", 4);
  opp("o_disc_2", "discovery", 10);
  opp("o_prop", "proposal", 20, { lastActivityAt: iso(-20), modifiedAt: iso(-20) });                 // stale (> 14 days)
  opp("o_neg_overdue", "negotiation", 3, { nextActionAt: iso(-3) });                                  // overdue next action
  h.crm.tasks.set("t_o_neg_overdue", { id: "t_o_neg_overdue", type: "follow_up", subject: "Next", dueAt: iso(-3), ownerId: "rep_2", status: "open", source: "system", linked: { type: "opportunity", id: "o_neg_overdue" } });
  opp("o_won", "won", 2, { nextAction: undefined, nextActionAt: undefined });
  opp("o_lost", "lost", 2, { lossReason: "Price", nextAction: undefined, nextActionAt: undefined });
}

describe("AC10 manager visibility", () => {
  it("GET /api/manager/overview reports stale records, stage aging, next-action coverage and the funnel", async () => {
    const h = acceptance();
    seed(h);
    const res = await h.api("mgr_1", "GET", "/api/manager/overview");
    expect(res.statusCode, res.body).toBe(200);
    const o = res.json();

    // Every owner id on the page comes with a name.
    const owned = [...o.stale, ...o.overdue].map((r: { ownerId?: string }) => r.ownerId).filter(Boolean);
    expect(owned.length).toBeGreaterThan(0);
    for (const id of owned) expect(typeof o.ownerNames[id]).toBe("string");

    const staleIds = o.stale.map((s: { record: { id: string } }) => s.record.id).sort();
    expect(staleIds).toEqual(["l_contacted_stale", "o_prop"]);
    const staleProp = o.stale.find((s: { record: { id: string } }) => s.record.id === "o_prop");
    expect(staleProp.daysSinceActivity).toBeGreaterThanOrEqual(14);

    const aging = Object.fromEntries(o.stageAging.map((a: { stage: string; count: number; avgDays: number }) => [a.stage, a]));
    expect(aging.discovery).toEqual({ stage: "discovery", count: 2, avgDays: 7 });
    expect(aging.proposal).toEqual({ stage: "proposal", count: 1, avgDays: 20 });
    expect(aging.negotiation).toEqual({ stage: "negotiation", count: 1, avgDays: 3 });
    expect(aging.qualified_opportunity.count).toBe(0);

    // Active leads: assigned, contacted x2, engaged (nurture and converted are not active) -> 3 of 4 covered.
    expect(o.nextActionCoverage.leads).toBe(0.75);
    expect(o.nextActionCoverage.opportunities).toBe(1); // overdue still counts as covered
    const overdue = Object.fromEntries(o.overdue.map((x: { record: { id: string }; violation: string }) => [x.record.id, x.violation]));
    expect(overdue).toMatchObject({ l_contacted_nona: "missing", o_neg_overdue: "overdue" });

    expect(o.funnel).toEqual({ enriched: 6, qualified: 5, contacted: 4, engaged: 2, discovery: 6, won: 1, lost: 1 });
  });

  it("staleness follows the clock, and salespeople cannot see the manager view", async () => {
    const h = acceptance();
    seed(h);
    h.clock.advance(10 * DAY);
    const o = (await h.api("mgr_1", "GET", "/api/manager/overview")).json();
    expect(o.stale.length).toBeGreaterThan(2);
    expect((await h.api("rep_1", "GET", "/api/manager/overview")).statusCode).toBe(403);
    expect((await h.api("ops_1", "GET", "/api/manager/overview")).statusCode).toBe(200);
  });
});
