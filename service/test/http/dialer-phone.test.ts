import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { loadAll, loadConfig, saveConfig } from "../../src/services/allocation.js";

/** Phone lookup for dialers (GET /api/leads/by-phone) and the dialer webhook with only a phone number. */
async function setup() {
  const t = setupEnrichment({ env: { DIALER_WEBHOOK_SECRET: "s3cret", ALLOWED_EMAIL_DOMAINS: "example.com" } });
  const l1 = t.crm.addLead({ id: "L1", firstName: "Asha", lastName: "One", company: "Acme", phone: "+91 12345 67890", ownerId: "rep_1", createdAt: "2026-11-20T00:00:00.000Z" } as never);
  const l3 = t.crm.addLead({ id: "L3", lastName: "Old", company: "Acme", phone: "1234567890", ownerId: "rep_2", createdAt: "2026-10-01T00:00:00.000Z" } as never);
  const x1 = t.crm.addLead({ id: "X1", lastName: "Other", company: "Beta", phone: "+919999999999", ownerId: "rep_2", createdAt: "2026-11-21T00:00:00.000Z" } as never);
  await t.deps.stores.leadMirror!.upsertMany([l1, l3, x1] as never, "2026-11-22T00:00:00.000Z");
  const cfg = await loadConfig(t.deps);
  cfg.reps = [{ ...cfg.reps[0]!, key: "r1", name: "Riya", email: "rep1@example.com" }, { ...cfg.reps[0]!, key: "r2", name: "Sam", email: "rep2@example.com" }];
  await saveConfig(t.deps, cfg);
  const asg = { tier: "A", leadType: "form", rowId: null, slaDueAt: "2026-11-20T01:00:00Z", reassignAt: "2026-11-20T02:00:00Z", missedBy: [], warned: {}, overrides: 0, calls: [], log: [] };
  await t.deps.stores.kv.set("alloc:assignments", JSON.stringify({
    L1: { ...asg, leadId: "L1", rep: "r1", assignedAt: "2026-11-20T00:00:00Z" },
    L3: { ...asg, leadId: "L3", rep: "r2", assignedAt: "2026-10-01T00:00:00Z", closed: true, closedReason: "rep", outcome: "not_fit" },
  }));
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId: "ops_1" } });
  const ops = { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  const key = async (body: object) => (await app.inject({ method: "POST", url: "/api/admin/api-keys", payload: body, cookies: ops })).json().key as string;
  const dialer = (payload: object) => app.inject({ method: "POST", url: "/webhooks/dialer", headers: { "x-dialer-secret": "s3cret" }, payload });
  return { ...t, app, key, dialer };
}

describe("GET /api/leads/by-phone", () => {
  it("finds every lead with the number in any format, open ones first, with tier, research and allocation", async () => {
    const t = await setup();
    const k = await t.key({ name: "UIC Dialer", role: "manager" });
    const res = await t.app.inject({ method: "GET", url: `/api/leads/by-phone?phone=${encodeURIComponent("(123) 456-7890")}`, headers: { "x-api-key": k } });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.phone).toBe("1234567890");
    expect(body.leads.map((l: { id: string }) => l.id)).toEqual(["L1", "L3"]);
    expect(body.leads[0]).toMatchObject({ id: "L1", name: "Asha One", company: "Acme", ownerId: "rep_1", ownerName: "Riya Rep", converted: false,
      allocation: { rep: "r1", repName: "Riya", closed: false, calls: 0 } });
    expect(body.leads[0]).toHaveProperty("tier");
    expect(body.leads[0].research).toMatchObject({ status: "none" });
    expect(body.leads[1].allocation).toMatchObject({ closed: true, outcome: "not_fit" });
  });

  it("a salesperson key sees only its own or allocated leads; a short number is 400; no match is an empty list", async () => {
    const t = await setup();
    const k = await t.key({ name: "Riya phone", role: "salesperson", actsAsEmail: "rep1@example.com" });
    const get = (phone: string) => t.app.inject({ method: "GET", url: `/api/leads/by-phone?phone=${encodeURIComponent(phone)}`, headers: { "x-api-key": k } });
    expect((await get("+911234567890")).json().leads.map((l: { id: string }) => l.id)).toEqual(["L1"]);
    expect((await get("9999999999")).json().leads).toEqual([]);
    expect((await get("12345")).statusCode).toBe(400);
    expect((await get("+1 555 000 0000")).json()).toEqual({ phone: "5550000000", leads: [] });
  });
});

describe("dialer webhook with a phone number", () => {
  it("logs the call on the open allocated lead with that number", async () => {
    const t = await setup();
    const res = await t.dialer({ phone: "+91 12345 67890", callId: "d1", durationSec: 42, rep: "r1" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, leadId: "L1" });
    const a = (await loadAll(t.deps)).L1!;
    expect(a.calls).toHaveLength(1);
    expect(a.calls[0]).toMatchObject({ id: "d1", durationSec: 42, source: "dialer" });
    expect(a.outcomePending).toBe(true);
    expect((await loadAll(t.deps)).L3!.calls).toHaveLength(0);
  });

  it("404 when no allocated lead has the number; 400 without callId or a usable number; leadId still works", async () => {
    const t = await setup();
    const none = await t.dialer({ phone: "+919999999999", callId: "d2" });
    expect(none.statusCode).toBe(404);
    expect(none.json().error).toBe("no_allocated_lead");
    expect((await t.dialer({ phone: "+919999999999" })).statusCode).toBe(400);
    expect((await t.dialer({ phone: "123", callId: "d3" })).statusCode).toBe(400);
    const byId = await t.dialer({ leadId: "L1", callId: "d4" });
    expect(byId.json()).toEqual({ ok: true, leadId: "L1" });
  });

  it("takes an API key instead of the secret: a key that acts for anyone, or a manager key; logged in the API log", async () => {
    const t = await setup();
    const post = (headers: Record<string, string>, callId: string) =>
      t.app.inject({ method: "POST", url: "/webhooks/dialer", headers, payload: { phone: "+91 12345 67890", callId } });
    const dialerKey = await t.key({ name: "Dialer", role: "salesperson", actsForAny: true });
    const ok = await post({ "x-api-key": dialerKey }, "k1");
    expect([ok.statusCode, ok.json()]).toEqual([200, { ok: true, leadId: "L1" }]);
    expect((await post({ authorization: `Bearer ${await t.key({ name: "Mgr", role: "manager" })}` }, "k2")).statusCode).toBe(200);
    expect((await loadAll(t.deps)).L1!.calls.map((c) => c.id)).toEqual(["k1", "k2"]);
    // A key for one person cannot post calls; a wrong key is refused even next to the right secret.
    expect((await post({ "x-api-key": await t.key({ name: "One rep", role: "salesperson", actsAsEmail: "rep1@example.com" }) }, "k3")).statusCode).toBe(403);
    expect((await post({ "x-api-key": "sos_live_wrong", "x-dialer-secret": "s3cret" }, "k4")).statusCode).toBe(401);
    expect((await post({}, "k5")).statusCode).toBe(401);
    const log = (await t.deps.stores.apiKeys!.listLog({})).map((r) => [r.route, r.status]);
    expect(log).toEqual([["/webhooks/dialer", 401], ["/webhooks/dialer", 403], ["/webhooks/dialer", 200], ["/webhooks/dialer", 200]]);
  });

  it("webhook calls never count toward the key's calls a minute, so a busy team cannot make it drop call logs", async () => {
    const t = await setup();
    const k = await t.key({ name: "Dialer", role: "manager", actsForAny: true, ratePerMin: 1 });
    const me = () => t.app.inject({ method: "GET", url: "/api/me", headers: { "x-api-key": k } });
    expect((await me()).statusCode).toBe(200);
    expect((await me()).statusCode).toBe(429);
    for (const callId of ["r1", "r2", "r3"]) {
      expect((await t.app.inject({ method: "POST", url: "/webhooks/dialer", headers: { "x-api-key": k }, payload: { phone: "1234567890", callId, rep: "r1" } })).statusCode).toBe(200);
    }
  });
});
