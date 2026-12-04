import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { API_ROUTES, buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { ROUTE_LABELS, SESSION_IDLE_MS, activityHook, allocationConfigChanges, logActivity, safeDetails } from "../../src/services/activity.js";
import type { ActivityEntry } from "../../src/ports/index.js";

async function setup(env: Record<string, string> = {}) {
  const t = setupEnrichment({ env: { ALLOWED_EMAIL_DOMAINS: "example.com", ...env } });
  t.crm.addLead({ id: "L1", firstName: "Asha", lastName: "Rao", company: "Acme", ownerId: "rep_1", createdAt: "2026-11-16T17:30:00.000Z" } as never);
  t.crm.addLead({ id: "L2", lastName: "Mehta", company: "Beta", ownerId: "rep_2", createdAt: "2026-11-17T17:30:00.000Z" } as never);
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const login = async (userId: string) => {
    const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
    return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  };
  const [ops, mgr, rep] = [await login("ops_1"), await login("mgr_1"), await login("rep_1")];
  const store = t.deps.stores.activity!;
  /** Log writes are fire and forget: wait until the log has `n` rows (or, without n, give them a moment). */
  const rows = async (n?: number): Promise<ActivityEntry[]> => {
    if (n !== undefined) await vi.waitFor(async () => { expect((await store.list({ limit: 200 })).items.length).toBe(n); }, { timeout: 2000 });
    else await new Promise((r) => setTimeout(r, 30));
    return (await store.list({ limit: 200 })).items;
  };
  return { ...t, app, ops, mgr, rep, store, rows };
}

describe("activity log: the request hook", () => {
  it("a write by a person is one row with the actor, the plain label, the record and a redacted body", async () => {
    const t = await setup();
    const r = await t.app.inject({ method: "PUT", url: "/api/admin/users/new@example.com", cookies: t.ops,
      payload: { role: "manager", token: "TOPSECRET", note: { password: "p", apiKey: "k", fine: "x".repeat(300) }, list: Array.from({ length: 30 }, (_, i) => i) } });
    expect(r.statusCode).toBe(200);
    const all = await t.rows(2); // "Opened Sales OS" + the change
    const row = all.find((x) => x.action === "user.role")!;
    expect(row).toMatchObject({ actorType: "user", actorId: "ops_1", role: "ops_admin", label: "Set role of new@example.com to manager", recordType: "user", recordId: "new@example.com",
      method: "PUT", route: "/api/admin/users/:email", status: 200, ok: true });
    expect(row.ms).toBeGreaterThanOrEqual(0);
    const d = row.details as { role: string; note: { fine: string }; list: number[] };
    expect(d.role).toBe("manager");
    expect(d.note.fine.length).toBeLessThanOrEqual(203);
    expect(d.list).toHaveLength(20);
    expect(JSON.stringify(row.details)).not.toMatch(/TOPSECRET|password|apiKey|token/i);
  });

  it("a failed write is logged as not ok with its status", async () => {
    const t = await setup();
    const r = await t.app.inject({ method: "POST", url: "/api/reviews/dismiss-unlinked", cookies: t.rep });
    expect(r.statusCode).toBe(403);
    const row = (await t.rows(2)).find((x) => x.action === "review.dismiss_unlinked")!;
    expect(row).toMatchObject({ ok: false, status: 403, actorId: "rep_1", role: "salesperson" });
  });

  it("a write with an API key is logged as the key; the new key's secret is never logged", async () => {
    const t = await setup();
    const created = await t.app.inject({ method: "POST", url: "/api/admin/api-keys", cookies: t.ops, payload: { name: "Zapier", role: "manager" } });
    expect(created.statusCode).toBe(201);
    const { id, key } = created.json() as { id: string; key: string };
    const r = await t.app.inject({ method: "POST", url: "/api/reviews/dismiss-unlinked", headers: { "x-api-key": key } });
    expect(r.statusCode).toBe(200);
    const all = await t.rows(3); // ops session start, key created, the key's write (keys have no session row)
    expect(all.find((x) => x.action === "apikey.create")).toMatchObject({ actorType: "user", label: "Created API key Zapier", recordType: "api_key", recordName: "Zapier" });
    expect(all.find((x) => x.action === "review.dismiss_unlinked")).toMatchObject({ actorType: "api_key", actorId: id, actorName: "Zapier", role: "manager", ok: true });
    expect(JSON.stringify(all)).not.toContain(key);
  });

  it("a wrong API key and an unauthenticated write make no row", async () => {
    const t = await setup();
    await t.app.inject({ method: "POST", url: "/api/reviews/dismiss-unlinked", headers: { "x-api-key": "sos_live_nope" } });
    await t.app.inject({ method: "POST", url: "/api/reviews/dismiss-unlinked" });
    expect(await t.rows()).toHaveLength(0);
  });

  it("reads are not logged; the first request of a person logs Opened Sales OS once, again after 30 idle minutes", async () => {
    const t = await setup();
    for (let i = 0; i < 3; i++) await t.app.inject({ method: "GET", url: "/api/me", cookies: t.mgr });
    await t.app.inject({ method: "GET", url: "/api/leads", cookies: t.mgr });
    let all = await t.rows(1);
    expect(all[0]).toMatchObject({ action: "session.start", label: "Opened Sales OS", actorId: "mgr_1", method: null });
    t.clock.advance(SESSION_IDLE_MS - 60_000);
    await t.app.inject({ method: "GET", url: "/api/me", cookies: t.mgr }); // refreshes the idle time
    t.clock.advance(SESSION_IDLE_MS - 60_000);
    await t.app.inject({ method: "GET", url: "/api/me", cookies: t.mgr });
    expect(await t.rows()).toHaveLength(1);
    t.clock.advance(SESSION_IDLE_MS + 1000);
    await t.app.inject({ method: "GET", url: "/api/me", cookies: t.mgr });
    all = await t.rows(2);
    expect(all.every((x) => x.action === "session.start")).toBe(true);
  });

  it("after a restart a person seen in the last 30 minutes is not logged as opening again", async () => {
    const t = await setup();
    await t.app.inject({ method: "GET", url: "/api/me", cookies: t.mgr });
    await t.rows(1);
    t.clock.advance(5 * 60_000);
    const app2 = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices }); // a new process: no memory of who was seen
    await app2.inject({ method: "GET", url: "/api/me", cookies: t.mgr });
    expect(await t.rows()).toHaveLength(1);
  });

  it("signing out is logged, and the next visit opens a new session", async () => {
    const t = await setup();
    await t.app.inject({ method: "GET", url: "/api/me", cookies: t.rep });
    expect((await t.app.inject({ method: "POST", url: "/api/activity/sign-out", cookies: t.rep })).json()).toEqual({ ok: true });
    await t.rows(2);
    await t.app.inject({ method: "GET", url: "/api/me", cookies: t.rep });
    const all = await t.rows(3);
    expect(all.map((x) => x.action)).toEqual(["session.start", "session.end", "session.start"]);
    expect(all[1]).toMatchObject({ label: "Signed out", actorId: "rep_1" });
  });

  it("a webhook call is one row without the body or the token; rejected calls make no row", async () => {
    const t = await setup();
    const r = await t.app.inject({ method: "POST", url: "/webhooks/zoho/stage-changed?token=SUPERSECRETTOKEN", payload: { secret: "BODYSECRET", id: "x" } });
    expect(r.statusCode).toBeGreaterThanOrEqual(400); // no Zoho token is configured in tests: refused
    await t.app.inject({ method: "POST", url: "/webhooks/zoho/whatever-event?token=SUPERSECRETTOKEN", payload: {} }); // unknown event: 404
    expect(await t.rows()).toHaveLength(0); // turned away: nothing logged
    await t.app.inject({ method: "GET", url: "/webhooks/nothing-here" });
    const t2 = await setup({ ZOHO_WEBHOOK_TOKEN: "SUPERSECRETTOKEN" }); // a call with the right token is accepted: one row, the known event name
    const ok = await t2.app.inject({ method: "POST", url: "/webhooks/zoho/stage-changed?token=SUPERSECRETTOKEN", payload: { secret: "BODYSECRET", id: "x" } });
    expect(ok.statusCode).not.toBe(401);
    const all = await t2.rows(1);
    expect(all[0]).toMatchObject({ actorType: "webhook", actorId: "zoho", action: "webhook.zoho", label: "Zoho webhook (stage-changed)", method: "POST", route: "/webhooks/zoho/:event", status: ok.statusCode, details: { event: "stage-changed" } });
    expect(JSON.stringify(all)).not.toMatch(/SUPERSECRETTOKEN|BODYSECRET|whatever-event/);
  });

  it("saving allocation rules logs what changed; a bulk action logs one row per lead without the id list", async () => {
    const t = await setup();
    const cfg = (await t.app.inject({ method: "GET", url: "/api/allocation/config", cookies: t.mgr })).json();
    const next = structuredClone(cfg);
    next.reps[0].dailyCap = 7; next.reps[0].status = "leave"; next.enabled = true;
    expect((await t.app.inject({ method: "PUT", url: "/api/allocation/config", cookies: t.mgr, payload: next })).statusCode).toBe(200);
    const bulk = await t.app.inject({ method: "POST", url: "/api/leads/bulk", cookies: t.mgr, payload: { ids: ["L1", "L2"], action: "research" } });
    expect(bulk.statusCode).toBe(200);
    const all = await t.rows(4); // session start, config, 2 bulk rows
    const changed = (all.find((x) => x.action === "allocation.config")!.details as { changed: string[] }).changed;
    expect(changed).toContain("Allocation switched on");
    expect(changed.some((x) => /daily cap .* -> 7/.test(x))).toBe(true);
    expect(changed.some((x) => /status active -> leave/.test(x))).toBe(true);
    const b = all.filter((x) => x.action === "leads.bulk");
    expect(b.map((x) => x.recordId).sort()).toEqual(["L1", "L2"]);
    expect(b[0]).toMatchObject({ recordType: "lead", label: expect.stringMatching(/research/i), details: { action: "research", count: 2 } });
    expect(JSON.stringify(b[0]!.details)).not.toContain("L1");
  });

  it("an unknown write route falls back to http.other", async () => {
    const t = await setup();
    const app = Fastify();
    app.decorateRequest("user", null); app.decorateRequest("apiKey", null); app.decorateRequest("activity", null);
    app.addHook("preHandler", async (req) => { req.user = { id: "mgr_1", role: "manager" }; });
    app.addHook("onResponse", activityHook(t.deps));
    app.post("/x/zzz", async () => ({}));
    await app.inject({ method: "POST", url: "/x/zzz" });
    const all = await t.rows(2);
    expect(all.find((x) => x.action === "http.other")).toMatchObject({ label: "POST /x/zzz" });
  });
});

describe("activity log: routes", () => {
  it("only managers and ops admins can read it", async () => {
    const t = await setup();
    for (const url of ["/api/activity", "/api/activity/people", "/api/leads/L1/activity"]) {
      expect((await t.app.inject({ method: "GET", url, cookies: t.rep })).statusCode, url).toBe(403);
      expect((await t.app.inject({ method: "GET", url })).statusCode, url).toBe(401);
      expect((await t.app.inject({ method: "GET", url, cookies: t.mgr })).statusCode, url).toBe(200);
      expect((await t.app.inject({ method: "GET", url, cookies: t.ops })).statusCode, url).toBe(200);
    }
  });

  it("lists newest first with filters, a cursor and lead names; rejects bad input", async () => {
    const t = await setup();
    await logActivity(t.deps, [
      { actorType: "system", actorId: "allocation", actorName: "Sales OS", action: "allocation.assign", label: "Assigned new lead to Ravi", recordType: "lead", recordId: "L1" },
      { actorType: "system", actorId: "old-lead-moves", actorName: "Sales OS", action: "oldleads.move", label: "Moved an old lead", recordType: "lead", recordId: "L2", ok: false },
      { actorType: "webhook", actorId: "zoho", action: "webhook.zoho", label: "Zoho webhook" },
    ]);
    await t.deps.stores.leadMirror!.upsertMany([{ id: "L2", lastName: "Mehta", company: "Beta" } as never, { id: "L1", firstName: "Asha", lastName: "Rao" } as never], t.clock.now().toISOString());
    const get = (qs: string) => t.app.inject({ method: "GET", url: "/api/activity" + qs, cookies: t.mgr });
    expect((await get("?actor=nobody-here")).json().items).toEqual([]);
    const first = (await get("?type=system&limit=1")).json() as { items: ActivityEntry[]; next: string | null };
    expect(first.items.map((i) => i.label)).toEqual(["Moved an old lead"]);
    expect(first.items[0]).toMatchObject({ recordName: "Mehta" }); // filled from the lead mirror or Zoho
    expect(first.next).toBeTruthy();
    const p2 = (await get("?type=system&limit=1&before=" + first.next)).json();
    expect(p2.items.map((i: ActivityEntry) => i.label)).toEqual(["Assigned new lead to Ravi"]);
    expect(p2.items[0].recordName).toBe("Asha Rao");
    expect(p2.next).toBeNull();
    expect((await get("?failed=1")).json().items).toHaveLength(1);
    expect((await get("?type=webhook")).json().items).toHaveLength(1);
    expect((await get("?action=oldleads")).json().items).toHaveLength(1);
    expect((await get("?actor=allocation")).json().items).toHaveLength(1);
    expect((await get("?lead=L1")).json().items).toHaveLength(1);
    expect((await get("?q=ravi")).json().items).toHaveLength(1);
    expect((await get("?from=2099-01-01")).json().items).toHaveLength(0);
    expect((await get("?from=nope")).statusCode).toBe(400);
    expect((await get("?to=nope")).statusCode).toBe(400);
    expect((await get("?type=alien")).statusCode).toBe(400);
    expect((await get("?before=abc")).statusCode).toBe(400);
    expect((await get("?limit=abc")).statusCode).toBe(400);
    expect((await get("?limit=9999&type=system")).json().items).toHaveLength(2); // clamped to 200
  });

  it("people lists who appears; a lead's activity merges the Zoho status changes Sales OS saw", async () => {
    const t = await setup();
    await logActivity(t.deps, [
      { actorType: "user", actorId: "ravi@example.com", actorName: "Ravi", action: "lead.status", label: "Changed lead status", recordType: "lead", recordId: "L1", recordName: "Asha Rao" },
      { actorType: "user", actorId: "ravi@example.com", actorName: "Ravi", action: "lead.status", label: "Changed lead status", recordType: "lead", recordId: "L9" },
    ]);
    const people = (await t.app.inject({ method: "GET", url: "/api/activity/people?days=30", cookies: t.mgr })).json();
    expect(people.people).toEqual([{ actorType: "user", actorId: "ravi@example.com", actorName: "Ravi", count: 2 }]);
    t.clock.advance(1000);
    const now = t.clock.now().toISOString();
    await t.deps.stores.statusLog!.append([{ leadId: "L1", from: "Not Contacted", to: "Contacted", changedAt: now, detectedAt: now, ownerId: "rep_1" }]);
    const r = (await t.app.inject({ method: "GET", url: "/api/leads/L1/activity", cookies: t.mgr })).json() as { items: ActivityEntry[] };
    expect(r.items).toHaveLength(2);
    expect(r.items[0]).toMatchObject({ actorType: "webhook", actorId: "zoho", action: "zoho.status", label: "Status in Zoho: Not Contacted -> Contacted", ok: true, recordId: "L1" });
    expect(r.items[1]).toMatchObject({ action: "lead.status", actorName: "Ravi" });
  });
});

describe("activity log: helpers", () => {
  it("every write route under /api has a label (a new route without one fails here)", async () => {
    await setup(); // builds a server, which fills API_ROUTES
    const writes = [...API_ROUTES].filter((k) => !/^(GET|HEAD|OPTIONS) /.test(k));
    expect(writes.length).toBeGreaterThanOrEqual(30);
    const missing = writes.filter((k) => !ROUTE_LABELS[k]);
    expect(missing, "add these to ROUTE_LABELS in services/activity.ts: " + missing.join(", ")).toEqual([]);
  });

  it("details are redacted and never more than 2 KB", () => {
    const big = safeDetails({ a: "x".repeat(200), b: Array.from({ length: 20 }, () => "y".repeat(200)), c: Array.from({ length: 20 }, () => "z".repeat(200)), keep: 1, secretThing: 1, nested: { authHeader: "h", cookie: "c", sig: "s", ok: 2 } });
    expect(Buffer.byteLength(JSON.stringify(big))).toBeLessThanOrEqual(2048);
    expect(big).toMatchObject({ _truncated: true });
    expect(safeDetails({ nested: { authHeader: "h", cookie: "c", sig: "s", ok: 2 }, secretThing: 1 })).toEqual({ nested: { ok: 2 } });
    expect(safeDetails(null)).toBeNull();
    expect(safeDetails({})).toBeNull();
  });

  it("logActivity never throws, and says so in the log when the store fails", async () => {
    const t = await setup();
    const deps = { ...t.deps, stores: { ...t.deps.stores, activity: { ...t.deps.stores.activity!, append: async () => { throw new Error("db down"); } } } };
    await expect(logActivity(deps, { actorType: "system", actorId: "allocation", action: "x", label: "y" })).resolves.toBeUndefined();
    expect(t.log.lines.some((l) => l.level === "warn" && /activity log/.test(l.msg ?? ""))).toBe(true);
  });

  it("logActivity deletes rows older than 400 days (once a day)", async () => {
    const t = await setup();
    const old = new Date(t.clock.now().getTime() - 401 * 86_400_000).toISOString();
    await t.store.append([{ id: "old", at: old, actorType: "system", actorId: "allocation", actorName: null, role: null, action: "x", label: "old", recordType: null, recordId: null, recordName: null, method: null, route: null, status: null, ok: true, ms: null, details: null }]);
    await logActivity(t.deps, { actorType: "system", actorId: "allocation", action: "x", label: "new" });
    expect((await t.store.list({})).items.map((i) => i.label)).toEqual(["new"]);
  });

  it("allocationConfigChanges says what changed in plain words", () => {
    const a = { enabled: true, reps: [{ key: "ravi", name: "Ravi", status: "active", limits: { A: 3, B: 3, C: 3 }, dailyCap: 4 }], rows: [{ id: "r1", label: "Canada", reps: ["ravi"], firstCallMin: 10, reassignMin: 30 }], oldLeads: { enabled: false } };
    const b = { enabled: true, reps: [{ key: "ravi", name: "Ravi", email: "r@x.com", status: "leave", limits: { A: 3, B: 5, C: 3 }, dailyCap: 5 }, { key: "amit", name: "Amit" }], rows: [{ id: "r1", label: "Canada", reps: ["ravi", "amit"], firstCallMin: 15, reassignMin: 30 }], oldLeads: { enabled: true } };
    expect(allocationConfigChanges(a, b)).toEqual([
      "Ravi: email none -> r@x.com", "Ravi: status active -> leave", "Ravi: daily cap 4 -> 5", "Ravi: limit B 3 -> 5", "Added person Amit",
      "Canada: people ravi -> ravi, amit", "Canada: first call 10 -> 15 min", "Old leads: enabled false -> true",
    ]);
    expect(allocationConfigChanges(a, a)).toEqual([]);
    expect(allocationConfigChanges(a, undefined)).toBeInstanceOf(Array);
  });
});
