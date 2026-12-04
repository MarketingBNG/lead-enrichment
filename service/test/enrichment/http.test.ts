import { describe, expect, it } from "vitest";
import { setupEnrichment, ZOHO_WRITE_METHODS } from "./helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { enqueueEnrichment } from "../../src/enrichment/index.js";

const SECRET = "clay-secret-123";
const stub = {} as HttpServices;

function setup() {
  const t = setupEnrichment({ env: { CLAY_WEBHOOK_SECRET: SECRET } });
  t.crm.addLead({ id: "R1", lastName: "One", company: "A", email: "a@a.com", ownerId: "rep_1" });
  t.crm.addLead({ id: "R2", lastName: "Two", company: "B", email: "b@b.com", ownerId: "rep_2" });
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: stub });
  const login = async (userId: string) => {
    const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
    expect(r.statusCode).toBe(200);
    return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  };
  return { ...t, app, login };
}

describe("lead routes RBAC", () => {
  it("requires a session", async () => {
    const t = setup();
    expect((await t.app.inject({ method: "GET", url: "/api/leads" })).statusCode).toBe(401);
  });

  it("salesperson sees only own leads; manager sees all", async () => {
    const t = setup();
    const rep = await t.login("rep_1");
    const list = (await t.app.inject({ method: "GET", url: "/api/leads", cookies: rep })).json();
    expect(list.items.map((l: { id: string }) => l.id)).toEqual(["R1"]);
    expect(list.items[0].enrichment).toEqual({ status: "none", lastEnrichedAt: null, providers: [] });
    expect((await t.app.inject({ method: "GET", url: "/api/leads/R2", cookies: rep })).statusCode).toBe(403);
    expect((await t.app.inject({ method: "POST", url: "/api/leads/R2/enrich", cookies: rep, payload: {} })).statusCode).toBe(403);
    const mgr = await t.login("mgr_1");
    const all = (await t.app.inject({ method: "GET", url: "/api/leads", cookies: mgr })).json();
    expect(all.items.map((l: { id: string }) => l.id).sort()).toEqual(["R1", "R2"]);
  });

  it("a salesperson enrichs an own lead; force, enrich anyway and other people's leads stay refused", async () => {
    const t = setup();
    const salesRep = await t.login("rep_1");
    const post = (id: string, payload: object) => t.app.inject({ method: "POST", url: `/api/leads/${id}/enrich`, cookies: salesRep, payload });
    expect((await post("R1", { override: true })).statusCode).toBe(403);
    expect((await post("R1", { force: true })).statusCode).toBe(403);
    expect((await post("R1", { includeExcluded: true })).statusCode).toBe(403);
    expect((await post("R2", {})).statusCode).toBe(403); // R2 belongs to rep_2
    const before = t.apollo.calls.length + t.clay.calls.length;
    const ok = await post("R1", {});
    expect(ok.statusCode).toBe(202);
    expect(ok.json().status).toBe("queued");
    await t.drain();
    expect(t.apollo.calls.length + t.clay.calls.length).toBeGreaterThan(before);
    expect((await post("R1", {})).json().status).toBe("skipped_recent");
    const row = (await t.deps.stores.enrichment.forLead("R1", 5))[0]!;
    expect(row).toMatchObject({ reason: "on_demand", requestedBy: "rep_1" });
  });

  it("the per-person daily limit stops a salesperson (429 user_capped)", async () => {
    const t = setupEnrichment({ config: { enrichment: { onDemandPerUserDailyCap: 1, onDemandDailyCap: 50 } } as never });
    t.crm.addLead({ id: "A1", lastName: "One", company: "Acme", email: "a1@acme.com", ownerId: "rep_1" });
    t.crm.addLead({ id: "A2", lastName: "Two", company: "Beta", email: "a2@beta.com", ownerId: "rep_1" });
    const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
    const login = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId: "rep_1" } });
    const cookies = { [SESSION_COOKIE]: login.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
    expect((await app.inject({ method: "POST", url: "/api/leads/A1/enrich", cookies, payload: {} })).statusCode).toBe(202);
    const second = await app.inject({ method: "POST", url: "/api/leads/A2/enrich", cookies, payload: {} });
    expect(second.statusCode).toBe(429);
    expect(second.json().status).toBe("user_capped");
  });

  it("enrich by a manager: queued, then skipped_recent", async () => {
    const t = setup();
    const rep = await t.login("mgr_1");
    const r1 = await t.app.inject({ method: "POST", url: "/api/leads/R1/enrich", cookies: rep, payload: {} });
    expect(r1.statusCode).toBe(202);
    expect(r1.json().status).toBe("queued");
    await t.drain();
    expect((await t.app.inject({ method: "POST", url: "/api/leads/R1/enrich", cookies: rep, payload: {} })).json().status).toBe("skipped_recent");
    const detail = (await t.app.inject({ method: "GET", url: "/api/leads/R1", cookies: rep })).json();
    expect(detail.profile.fields.title).toMatchObject({ value: "CFO", source: "apollo" });
    expect(detail.history).toHaveLength(2);
    const usage = (await t.app.inject({ method: "GET", url: "/api/enrichment/usage", cookies: rep })).json();
    expect(usage.caps).toEqual({ new: 100, backfill: 50, on_demand: 25, on_demand_per_user: 10 });
    expect(usage.queue).toMatchObject({ done: 1, requested: 1 });
    expect(t.crm.writeCount).toBe(0);
  });
});

describe("Clay enrichment callback", () => {
  async function pending(t: ReturnType<typeof setup>) {
    await enqueueEnrichment(t.deps, "R1", { reason: "on_demand" });
    await t.drain();
    return (await t.deps.stores.enrichment.forLead("R1")).find((r) => r.provider === "clay")!;
  }
  const post = (t: ReturnType<typeof setup>, payload: object, secret = SECRET) =>
    t.app.inject({ method: "POST", url: "/webhooks/clay/enrichment", headers: { "x-clay-secret": secret }, payload });

  it("rejects a bad secret", async () => {
    const t = setup();
    const rec = await pending(t);
    expect((await post(t, { request_id: rec.id, zoho_lead_id: "R1" }, "wrong")).statusCode).toBe(401);
  });

  it("rejects an unknown request id and a mismatched lead id", async () => {
    const t = setup();
    const rec = await pending(t);
    expect((await post(t, { request_id: "nope", zoho_lead_id: "R1" })).statusCode).toBe(404);
    expect((await post(t, { request_id: rec.id, zoho_lead_id: "R2" })).statusCode).toBe(404);
  });

  it("stores the result once; a duplicate is a no-op", async () => {
    const t = setup();
    const rec = await pending(t);
    const r = await post(t, { request_id: rec.id, zoho_lead_id: "R1", job_title: "VP Finance", phone: "+1 555", technologies: "NetSuite, Bill.com" });
    expect(r.statusCode).toBe(200);
    expect(r.json().status).toBe("done");
    const dup = await post(t, { request_id: rec.id, zoho_lead_id: "R1", job_title: "Other" });
    expect(dup.json().duplicate).toBe(true);
    const stored = await t.deps.stores.enrichment.get(rec.id);
    expect(stored!.data!.title).toBe("VP Finance");
    expect(stored!.data!.technologies).toEqual(["NetSuite", "Bill.com"]);
    for (const m of ZOHO_WRITE_METHODS) expect(t.crm.callsTo(m)).toHaveLength(0);
  });

  it("the legacy /webhooks/clay route still accepts rows", async () => {
    const t = setup();
    const r = await t.app.inject({ method: "POST", url: "/webhooks/clay", headers: { "x-clay-secret": SECRET }, payload: {} });
    expect([202, 400]).toContain(r.statusCode);
  });
});
