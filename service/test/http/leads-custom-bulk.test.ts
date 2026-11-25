import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";

function setup() {
  const t = setupEnrichment({ config: { enrichment: { gate: { enabled: true }, providerStrategy: "waterfall" } } as never });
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

describe("POST /leads/custom (add lead by hand)", () => {
  it("is for managers and admins only", async () => {
    const t = setup();
    const rep = await t.login("rep_1");
    expect((await t.app.inject({ method: "POST", url: "/api/leads/custom", cookies: rep, payload: GOOD })).statusCode).toBe(403);
    expect(t.crm.callsTo("createLead")).toHaveLength(0);
  });

  it("creates the lead, starts research and lists it in the Added by hand view", async () => {
    const t = setup();
    const mgr = await t.login("mgr_1");
    const r = await t.app.inject({ method: "POST", url: "/api/leads/custom", cookies: mgr, payload: { ...GOOD, ownerId: "rep_2" } });
    expect(r.statusCode).toBe(201);
    const { id, research } = r.json();
    expect(research.status).toBe("queued");
    const lead = t.crm.leads.get(id)!;
    expect(lead).toMatchObject({ firstName: "Nina", lastName: "Shah", email: "nina@shahfoods.com", domain: "shahfoods.com", linkedinUrl: "https://www.linkedin.com/in/nina-shah", leadSource: "Added in Sales OS", ownerId: "rep_2" });
    expect((lead as { createdAt?: string }).createdAt).toBe(t.clock.now().toISOString());
    const list = (await t.app.inject({ method: "GET", url: "/api/leads?local=1", cookies: mgr })).json();
    expect(list.items.map((i: { id: string }) => i.id)).toEqual([id]);
    expect(list.items[0].research.status).toBe("requested");
    const counts = (await t.app.inject({ method: "GET", url: "/api/leads?local=1&counts=1", cookies: mgr })).json();
    expect(counts.counts.all).toBe(1);
    expect((await t.app.inject({ method: "GET", url: `/api/leads/${id}`, cookies: mgr })).statusCode).toBe(200);
  });

  it("validates and trims input", async () => {
    const t = setup();
    const mgr = await t.login("mgr_1");
    const post = (payload: object) => t.app.inject({ method: "POST", url: "/api/leads/custom", cookies: mgr, payload });
    expect((await post({ ...GOOD, lastName: "  " })).statusCode).toBe(400);
    expect((await post({ ...GOOD, firstName: undefined })).statusCode).toBe(400);
    expect((await post({ ...GOOD, email: "not-an-email" })).statusCode).toBe(400);
    expect((await post({ ...GOOD, website: "not a site" })).statusCode).toBe(400);
    expect((await post({ ...GOOD, linkedinUrl: "https://example.com/in/x" })).statusCode).toBe(400);
    expect((await post({ ...GOOD, phone: "call me" })).statusCode).toBe(400);
    expect((await post({ ...GOOD, company: "x".repeat(161) })).statusCode).toBe(400);
    expect((await post({ ...GOOD, ownerId: "nobody" })).statusCode).toBe(400);
    expect((await post({ ...GOOD, title: 5 })).statusCode).toBe(400);
    expect(t.crm.callsTo("createLead")).toHaveLength(0);
    // Only the names are required.
    expect((await post({ firstName: "A", lastName: "B" })).statusCode).toBe(201);
  });

  it("returns 409 with the existing id when the email was already added", async () => {
    const t = setup();
    const mgr = await t.login("mgr_1");
    const first = await t.app.inject({ method: "POST", url: "/api/leads/custom", cookies: mgr, payload: GOOD });
    const again = await t.app.inject({ method: "POST", url: "/api/leads/custom", cookies: mgr, payload: { ...GOOD, firstName: "Other", email: "NINA@shahfoods.com" } });
    expect(again.statusCode).toBe(409);
    expect(again.json().id).toBe(first.json().id);
    expect(t.crm.callsTo("createLead")).toHaveLength(1);
  });
});

describe("POST /leads/bulk (research / enrich chosen leads)", () => {
  const bulk = (t: ReturnType<typeof setup>, cookies: Record<string, string>, payload: object) => t.app.inject({ method: "POST", url: "/api/leads/bulk", cookies, payload });

  it("is for managers and admins only", async () => {
    const t = setup();
    const rep = await t.login("rep_1");
    expect((await bulk(t, rep, { ids: ["R1"], action: "research" })).statusCode).toBe(403);
    expect((await bulk(t, rep, { ids: ["R1"], action: "enrich" })).statusCode).toBe(403);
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
