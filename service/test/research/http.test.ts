import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";

function setup() {
  const t = setupEnrichment({ config: { enrichment: { gate: { enabled: true }, providerStrategy: "waterfall" } } as never });
  t.crm.addLead({ id: "R1", lastName: "One", firstName: "Asha", company: "Acme", title: "CFO", email: "a@acme.com", country: "US", employeeCount: 50, industry: "Software", ownerId: "rep_1" });
  t.crm.addLead({ id: "R2", lastName: "Two", company: "Beta", title: "Sales Executive", email: "b@beta.com", ownerId: "rep_1" });
  t.crm.addLead({ id: "R3", lastName: "Three", company: "Gamma", email: "c@gamma.com", ownerId: "rep_2" });
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const login = async (userId: string) => {
    const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
    return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  };
  return { ...t, app, login };
}

describe("research routes", () => {
  it("research then list shows the gate; detail returns research data", async () => {
    const t = setup();
    const rep = await t.login("rep_1");
    const r = await t.app.inject({ method: "POST", url: "/api/leads/R1/research", cookies: rep, payload: {} });
    expect(r.statusCode).toBe(202);
    await t.drain();
    const list = (await t.app.inject({ method: "GET", url: "/api/leads", cookies: rep })).json();
    const row = list.items.find((i: { id: string }) => i.id === "R1");
    expect(row.research).toMatchObject({ status: "done", gate: "pass", dm: "decision_maker" });
    const held = (await t.app.inject({ method: "GET", url: "/api/leads?gate=none", cookies: rep })).json();
    expect(held.items.map((i: { id: string }) => i.id)).toEqual(["R2"]);
    const d = (await t.app.inject({ method: "GET", url: "/api/leads/R1", cookies: rep })).json();
    expect(d.research.lastDone.data.company.found).toBe(true);
    expect(d.research.history[0].data).toBeUndefined();
  });

  it("salesperson cannot research another rep's lead or force", async () => {
    const t = setup();
    const rep = await t.login("rep_1");
    expect((await t.app.inject({ method: "POST", url: "/api/leads/R3/research", cookies: rep, payload: {} })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "POST", url: "/api/leads/R1/research", cookies: rep, payload: { force: true } })).statusCode).toBe(403);
  });

  it("enrich needs research, refuses a held lead, and allows an audited override", async () => {
    const t = setup();
    const rep = await t.login("rep_1");
    const none = await t.app.inject({ method: "POST", url: "/api/leads/R2/enrich", cookies: await t.login("mgr_1"), payload: {} });
    expect(none.statusCode).toBe(409);
    expect(none.json().status).toBe("research_required");
    // On demand, the junior title does not hold by itself: research runs, and the unverified role keeps it held.
    expect((await t.app.inject({ method: "POST", url: "/api/leads/R2/research", cookies: rep, payload: {} })).json().status).toBe("queued");
    await t.drain();
    const held = await t.app.inject({ method: "POST", url: "/api/leads/R2/enrich", cookies: await t.login("mgr_1"), payload: {} });
    expect(held.statusCode).toBe(409);
    expect(held.json()).toMatchObject({ status: "gate_hold", gate: { reasons: expect.arrayContaining(["not_decision_maker"]) } });
    const ok = await t.app.inject({ method: "POST", url: "/api/leads/R2/enrich", cookies: await t.login("mgr_1"), payload: { override: true } });
    expect(ok.statusCode).toBe(202);
    const audit = await t.deps.stores.audit.forRecord({ type: "lead", id: "R2" });
    expect(audit[0]).toMatchObject({ action: "enrichment.override", actorId: "mgr_1" });
    expect(audit[0]!.reason).toContain("not_decision_maker");
  });

  it("usage reports research caps and gate counts", async () => {
    const t = setup();
    const rep = await t.login("rep_1");
    await t.app.inject({ method: "POST", url: "/api/leads/R1/research", cookies: rep, payload: {} });
    const u = (await t.app.inject({ method: "GET", url: "/api/enrichment/usage", cookies: rep })).json();
    expect(u.strategy).toBe("waterfall");
    expect(u.research).toMatchObject({ enabled: true, available: true, usedThisMonth: 1 });
    expect(u.gate.researchByStatus.requested).toBe(1);
    expect(u.used.find((x: { provider: string }) => x.provider === "research").used).toBe(1);
  });

  it("feedback is stored per part and shows up as accuracy in usage", async () => {
    const t = setup();
    const rep = await t.login("rep_1");
    await t.app.inject({ method: "POST", url: "/api/leads/R1/research", cookies: rep, payload: {} });
    await t.drain();
    const rid = (await t.deps.stores.research.forLead("R1"))[0]!.id;
    const url = `/api/leads/R1/research/${rid}/feedback`;
    const ok = await t.app.inject({ method: "POST", url, cookies: rep, payload: { part: "poc", verdict: "correct" } });
    expect(ok.json().feedback.poc).toMatchObject({ verdict: "correct", by: "rep_1" });
    await t.app.inject({ method: "POST", url, cookies: rep, payload: { part: "triggers", verdict: "wrong", note: "old" } });
    expect((await t.app.inject({ method: "POST", url, cookies: rep, payload: { part: "nope", verdict: "correct" } })).statusCode).toBe(400);
    expect((await t.app.inject({ method: "POST", url: `/api/leads/R1/research/res_x/feedback`, cookies: rep, payload: { part: "poc", verdict: "correct" } })).statusCode).toBe(404);
    expect((await t.app.inject({ method: "POST", url: `/api/leads/R3/research/${rid}/feedback`, cookies: rep, payload: { part: "poc", verdict: "correct" } })).statusCode).toBe(403);
    const u = (await t.app.inject({ method: "GET", url: "/api/enrichment/usage", cookies: rep })).json();
    expect(u.research.accuracy.poc).toEqual({ correct: 1, wrong: 0 });
    expect(u.research.accuracy.triggers).toEqual({ correct: 0, wrong: 1 });
    const cleared = await t.app.inject({ method: "POST", url, cookies: rep, payload: { part: "poc", verdict: null } });
    expect(cleared.json().feedback.poc).toBeUndefined();
  });

  it("managers get the list of research marked wrong, with the note and who said it; reps do not", async () => {
    const t = setup();
    const rep = await t.login("rep_1");
    await t.app.inject({ method: "POST", url: "/api/leads/R1/research", cookies: rep, payload: {} });
    await t.drain();
    const rid = (await t.deps.stores.research.forLead("R1"))[0]!.id;
    const url = `/api/leads/R1/research/${rid}/feedback`;
    await t.app.inject({ method: "POST", url, cookies: rep, payload: { part: "triggers", verdict: "wrong", note: "funding news is from 2023" } });
    await t.app.inject({ method: "POST", url, cookies: rep, payload: { part: "poc", verdict: "correct" } });
    expect((await t.app.inject({ method: "GET", url: "/api/research/feedback/wrong", cookies: rep })).statusCode).toBe(403);
    const r = await t.app.inject({ method: "GET", url: "/api/research/feedback/wrong?days=7", cookies: await t.login("mgr_1") });
    expect(r.statusCode).toBe(200);
    const lead = await t.deps.crm.getLead("R1");
    expect(r.json()).toEqual({ days: 7, items: [expect.objectContaining({ leadId: "R1", researchId: rid, part: "triggers", note: "funding news is from 2023", by: expect.any(String), company: lead?.company ?? null })] });
    expect(r.json().items[0].by).not.toBe(""); // the name given at sign-in, kept with the vote
    // Taken back: gone from the list.
    await t.app.inject({ method: "POST", url, cookies: rep, payload: { part: "triggers", verdict: null } });
    expect((await t.app.inject({ method: "GET", url: "/api/research/feedback/wrong", cookies: await t.login("mgr_1") })).json().items).toEqual([]);
  });
});

describe("GET /api/overview", () => {
  it("counts this month's passed and held leads, reasons, spend and the ready list", async () => {
    const t = setup();
    const rep = await t.login("rep_1");
    await t.app.inject({ method: "POST", url: "/api/leads/R1/research", cookies: rep, payload: {} });
    await t.app.inject({ method: "POST", url: "/api/leads/R2/research", cookies: rep, payload: {} });
    await t.drain();
    expect((await t.app.inject({ method: "GET", url: "/api/overview", cookies: rep })).statusCode).toBe(403);
    const mgr = await t.login("mgr_1");
    const r = await t.app.inject({ method: "GET", url: "/api/overview", cookies: mgr });
    expect(r.statusCode).toBe(200);
    const o = r.json();
    expect(o).toMatchObject({ passed: 1, held: 1, researched: 2, researching: 0 });
    expect(o.reasons[0]).toMatchObject({ reason: "not_decision_maker", count: 1 });
    expect(o.ready).toHaveLength(1);
    expect(o.ready[0]).toMatchObject({ leadId: "R1", name: "Asha One", company: "Acme" });
    expect(o.spend).toMatchObject({ budgetUsd: expect.any(Number), researchCalls: 2 });
    expect(o.enrichedLeads).toBeGreaterThanOrEqual(0);
  });

  it("rerun dry run is manager-only and counts without spending; an unknown set is refused", async () => {
    const t = setup();
    const url = "/api/research/rerun";
    expect((await t.app.inject({ method: "POST", url, payload: { set: "held", dryRun: true }, cookies: await t.login("rep_1") })).statusCode).toBe(403);
    const mgr = await t.login("mgr_1");
    const before = t.llm.calls.length;
    const r = await t.app.inject({ method: "POST", url, payload: { set: "held", limit: 500, dryRun: true }, cookies: mgr });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ set: "held", eligible: expect.any(Number), willRun: expect.any(Number), limit: 500, queued: 0 });
    expect(t.llm.calls.length).toBe(before);
    for (const set of ["passed", "role_unknown"]) {
      expect((await t.app.inject({ method: "POST", url, payload: { set, dryRun: true }, cookies: mgr })).json()).toMatchObject({ set, queued: 0, capped: false });
    }
    expect((await t.app.inject({ method: "POST", url, payload: { set: "everyone" }, cookies: mgr })).statusCode).toBe(400);
    expect((await t.app.inject({ method: "POST", url, payload: { set: "passed", batch: true }, cookies: mgr })).statusCode).toBe(400);
  });

  it("the old research maintenance paths are gone; recheck and batch status answer managers only", async () => {
    const t = setup();
    const mgr = await t.login("mgr_1"), rep = await t.login("rep_1");
    for (const [method, url] of [["GET", "/api/research/rerun-held/preview"], ["POST", "/api/research/rerun-held"], ["POST", "/api/research/refresh-passed"], ["POST", "/api/research/recheck-held"], ["GET", "/api/research/held-ids"]] as const) {
      expect((await t.app.inject({ method, url, cookies: mgr, ...(method === "POST" ? { payload: {} } : {}) })).statusCode).toBe(404);
    }
    expect((await t.app.inject({ method: "POST", url: "/api/research/recheck", payload: { noEnrich: true }, cookies: rep })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "POST", url: "/api/research/recheck", payload: { noEnrich: true }, cookies: mgr })).json()).toMatchObject({ checked: expect.any(Number), nowPass: expect.any(Number) });
    expect((await t.app.inject({ method: "GET", url: "/api/research/batch", cookies: rep })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "GET", url: "/api/research/batch", cookies: mgr })).statusCode).toBe(200);
  });

  it("revenue rule preview (R03): counts leads with an unstated revenue figure and the tier moves; managers only; saves nothing", async () => {
    const t = setup();
    const mgr = await t.login("mgr_1"), rep = await t.login("rep_1");
    await t.app.inject({ method: "POST", url: "/api/leads/R1/research", cookies: rep, payload: {} });
    await t.drain();
    const [rec] = await t.deps.stores.research.forLead("R1", 1);
    const data = { ...rec!.data!, details: { ...rec!.data!.details, annualRevenueUsd: 5_000_000, revenueBasis: "estimated" as const } };
    await t.deps.stores.research.setData(rec!.id, data);
    const url = "/api/research/revenue-rule-preview";
    expect((await t.app.inject({ method: "GET", url, cookies: rep })).statusCode).toBe(403);
    const r = (await t.app.inject({ method: "GET", url, cookies: mgr })).json();
    expect(r).toMatchObject({ ruleOn: t.deps.config.enrichment.gate.revenueStatedOnly, checked: 1, byBasis: { estimated: 1, unknown: 0, notRecorded: 0 } });
    expect(typeof r.tierChanges).toBe("object");
    // A stated figure is not affected, so it is not counted.
    await t.deps.stores.research.setData(rec!.id, { ...data, details: { ...data.details, revenueBasis: "stated" } });
    expect((await t.app.inject({ method: "GET", url, cookies: mgr })).json().checked).toBe(0);
    expect((await t.deps.stores.research.forLead("R1", 1))[0]!.gate).toEqual(rec!.gate);
  });

  it("requires sign-in", async () => {
    const t = setup();
    expect((await t.app.inject({ method: "GET", url: "/api/overview" })).statusCode).toBe(401);
  });
});
