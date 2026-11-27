import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";

function setup(research: object = {}) {
  const t = setupEnrichment({ config: { enrichment: { gate: { enabled: true }, providerStrategy: "waterfall", research } } as never });
  t.crm.addLead({ id: "R1", lastName: "One", firstName: "Asha", company: "Acme", title: "CFO", email: "a@acme.com", country: "US", employeeCount: 50, industry: "Software", ownerId: "rep_1" });
  t.crm.addLead({ id: "R2", lastName: "Two", company: "Beta", title: "Sales Executive", email: "b@beta.com", ownerId: "rep_1" });
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const login = async (userId: string) => {
    const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
    return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  };
  return { ...t, app, login };
}
const GOOD = { firstName: "  Nina ", lastName: "Shah", company: "Shah Foods", website: "https://www.shahfoods.com/about", email: "Nina@ShahFoods.com", linkedinUrl: "linkedin.com/in/nina-shah", title: "Founder", phone: "+1 (555) 010-2000" };

describe("POST /leads/bulk (research / enrich chosen leads)", () => {
  const bulk = (t: ReturnType<typeof setup>, cookies: Record<string, string>, payload: object) => t.app.inject({ method: "POST", url: "/api/leads/bulk", cookies, payload });

  it("is for managers and admins only", async () => {
    const t = setup();
    const rep = await t.login("rep_1");
    expect((await bulk(t, rep, { ids: ["R1"], action: "research" })).statusCode).toBe(403);
    expect((await bulk(t, rep, { ids: ["R1"], action: "enrich" })).statusCode).toBe(403);
  });

  it("lets only admins research past the daily on-demand limit", async () => {
    const t = setup({ onDemandDailyCap: 0 });
    const mgr = await t.login("mgr_1");
    expect((await bulk(t, mgr, { ids: ["R1"], action: "research", overrideCap: true })).statusCode).toBe(403);
    expect((await bulk(t, mgr, { ids: ["R1"], action: "research" })).json().counts.capped).toBe(1);
    const admin = await t.login("ops_1");
    const r = await bulk(t, admin, { ids: ["R1", "R2"], action: "research", overrideCap: true });
    expect(r.statusCode).toBe(200);
    expect(r.json().counts.capped).toBe(0);
  });

  it("rejects bad input and more than 50 leads", async () => {
    const t = setup();
    const mgr = await t.login("mgr_1");
    expect((await bulk(t, mgr, { ids: ["R1"], action: "delete" })).statusCode).toBe(400);
    expect((await bulk(t, mgr, { ids: [], action: "research" })).statusCode).toBe(400);
    expect((await bulk(t, mgr, { ids: [1], action: "research" })).statusCode).toBe(400);
    expect((await bulk(t, mgr, { action: "research" })).statusCode).toBe(400);
    const many = Array.from({ length: 51 }, (_, i) => `L${i}`);
    expect((await bulk(t, mgr, { ids: many, action: "research" })).statusCode).toBe(400);
    const ok = await bulk(t, mgr, { ids: many.slice(0, 50), action: "research" });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().counts.not_found).toBe(50);
  });

  it("researches the chosen leads (duplicates once, unknown ids counted) and a repeat is already done", async () => {
    const t = setup();
    const mgr = await t.login("mgr_1");
    const r = await bulk(t, mgr, { ids: ["R1", "R2", "R1", "NOPE"], action: "research" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ action: "research", total: 3, counts: { queued: 2, not_found: 1, failed: 0 } });
    expect(r.json().results).toEqual([{ id: "R1", status: "queued" }, { id: "R2", status: "queued" }, { id: "NOPE", status: "not_found" }]);
    const again = await bulk(t, mgr, { ids: ["R1", "R2"], action: "research" });
    expect(again.json().counts).toMatchObject({ already_done: 2, queued: 0 });
  });

  it("enriches with an audited override, even for a lead research never passed", async () => {
    const t = setup();
    const mgr = await t.login("mgr_1");
    const r = await bulk(t, mgr, { ids: ["R1", "R2"], action: "enrich" });
    expect(r.statusCode).toBe(200);
    expect(r.json().counts).toMatchObject({ queued: 2, failed: 0 });
    expect(t.apollo.calls).toHaveLength(0); // queued, not yet run
    const audit = await t.deps.stores.audit.forRecord({ type: "lead", id: "R1" });
    expect(audit.filter((a) => a.action === "enrichment.override")).toHaveLength(1);
    const again = await bulk(t, mgr, { ids: ["R1"], action: "enrich" });
    expect(again.json().counts.already_done).toBe(1);
  });
});
