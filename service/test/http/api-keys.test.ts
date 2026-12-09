import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { purgeApiLog } from "../../src/http/api-key-auth.js";
import type { GateResult } from "../../src/core/gate.js";

const held: GateResult = { outcome: "hold", reasons: ["needs_review"], dm: "decision_maker", dmSource: "title", preScore: 50, priority: "P2",
  matchedSignals: [], failedGates: [], basis: "research", evaluatedAt: "2026-11-20T00:00:00Z", gateVersion: "x" };

async function setup() {
  const t = setupEnrichment({ env: { ALLOWED_EMAIL_DOMAINS: "example.com", MANAGER_EMAILS: "boss@example.com" } });
  t.crm.addLead({ id: "H1", lastName: "Mine", company: "A", ownerId: "rep_1", createdAt: "2026-11-16T17:30:00.000Z" } as never);
  t.crm.addLead({ id: "X1", lastName: "Theirs", company: "B", ownerId: "rep_2", createdAt: "2026-11-17T17:30:00.000Z" } as never);
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const ops = await (async () => {
    const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId: "ops_1" } });
    return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  })();
  const createKey = async (body: Record<string, unknown>) => {
    const r = await app.inject({ method: "POST", url: "/api/admin/api-keys", payload: body, cookies: ops });
    expect(r.statusCode, r.body).toBe(201);
    return r.json() as { id: string; key: string; prefix: string };
  };
  const call = (key: string, method: "GET" | "POST", url: string, payload?: object) =>
    app.inject({ method, url, headers: { "x-api-key": key }, ...(payload ? { payload } : {}) });
  return { ...t, app, ops, createKey, call };
}

describe("API keys", () => {
  it("an admin creates a key once; the list never shows the key or its hash", async () => {
    const t = await setup();
    const k = await t.createKey({ name: "Zapier", role: "manager" });
    expect(k.key).toMatch(/^sos_live_[A-Za-z0-9_-]{43}$/);
    expect(k.key.startsWith(k.prefix)).toBe(true);
    const list = await t.app.inject({ method: "GET", url: "/api/admin/api-keys", cookies: t.ops });
    expect(list.statusCode).toBe(200);
    expect(list.body).not.toContain(k.key);
    expect(list.body).not.toContain("hash");
    expect(list.json()[0]).toMatchObject({ name: "Zapier", role: "manager", canSpend: false, ratePerMin: 60 });
    expect((await t.call(k.key, "GET", "/api/me")).json()).toMatchObject({ id: `api:${k.id}`, role: "manager" });
  });

  it("rejects bad input: a salesperson key needs a person; unknown domain; bad rate", async () => {
    const t = await setup();
    const bad = async (body: object) => (await t.app.inject({ method: "POST", url: "/api/admin/api-keys", payload: body, cookies: t.ops })).statusCode;
    expect(await bad({ name: "x", role: "salesperson" })).toBe(400);
    expect(await bad({ name: "x", role: "manager", actsAsEmail: "a@other.com" })).toBe(400);
    expect(await bad({ name: "x", role: "manager", ratePerMin: 0 })).toBe(400);
    expect(await bad({ name: "", role: "manager" })).toBe(400);
    expect(await bad({ name: "x", role: "boss" })).toBe(400);
    expect(await bad({ name: "x", role: "manager", expiresAt: "2020-01-01" })).toBe(400);
  });

  it("401 for a wrong, revoked or expired key, and for no credentials", async () => {
    const t = await setup();
    expect((await t.call("sos_live_nope", "GET", "/api/me")).statusCode).toBe(401);
    expect((await t.app.inject({ method: "GET", url: "/api/me", headers: { authorization: "Bearer sos_live_nope" } })).statusCode).toBe(401);
    const k = await t.createKey({ name: "a", role: "manager" });
    expect((await t.app.inject({ method: "GET", url: "/api/me", headers: { authorization: `Bearer ${k.key}` } })).statusCode).toBe(200);
    expect((await t.app.inject({ method: "POST", url: `/api/admin/api-keys/${k.id}/revoke`, cookies: t.ops })).json().revokedAt).toBeTruthy();
    const revoked = await t.call(k.key, "GET", "/api/me");
    expect(revoked.statusCode).toBe(401);
    expect(revoked.json().message).toMatch(/revoked/);
    const e = await t.createKey({ name: "b", role: "manager", expiresAt: "2026-03-05" });
    expect((await t.call(e.key, "GET", "/api/me")).statusCode).toBe(200);
    t.clock.advance(4 * 86_400_000);
    expect((await t.call(e.key, "GET", "/api/me")).json().message).toMatch(/expired/);
  });

  it("a salesperson key acting as a rep sees only that rep's leads", async () => {
    const t = await setup();
    const k = await t.createKey({ name: "rep app", role: "salesperson", actsAsEmail: "rep1@example.com" });
    const list = await t.call(k.key, "GET", "/api/leads");
    expect(list.statusCode).toBe(200);
    expect(list.json().items.map((i: { id: string }) => i.id)).toEqual(["H1"]);
    expect((await t.call(k.key, "GET", "/api/leads/X1")).statusCode).toBe(403);
    expect((await t.call(k.key, "GET", "/api/leads/H1")).statusCode).toBe(200);
  });

  it("a key for a removed person stops working", async () => {
    const t = await setup();
    const k = await t.createKey({ name: "rep app", role: "salesperson", actsAsEmail: "rep1@example.com" });
    await t.app.inject({ method: "DELETE", url: `/api/admin/users/${encodeURIComponent("rep1@example.com")}`, cookies: t.ops });
    const r = await t.call(k.key, "GET", "/api/leads");
    expect(r.statusCode).toBe(403);
    expect(r.json().message).toMatch(/removed/);
  });

  it("keys never reach admin endpoints, even an ops_admin key", async () => {
    const t = await setup();
    const k = await t.createKey({ name: "ops", role: "ops_admin", canSpend: true });
    for (const url of ["/api/admin/users", "/api/admin/api-keys", "/api/admin/api-log"]) expect((await t.call(k.key, "GET", url)).statusCode).toBe(403);
    expect((await t.call(k.key, "POST", "/api/admin/api-keys", { name: "y", role: "ops_admin" })).statusCode).toBe(403);
    expect((await t.call(k.key, "GET", "/api/ops/summary")).statusCode).toBe(200);
  });

  it("paid endpoints need 'can spend'; their free forms do not", async () => {
    const t = await setup();
    const k = await t.createKey({ name: "m", role: "manager" });
    const r = await t.call(k.key, "POST", "/api/leads/H1/research", {});
    expect(r.statusCode).toBe(403);
    expect(r.json().error).toBe("spend_not_allowed");
    expect((await t.call(k.key, "POST", "/api/leads/bulk", { ids: ["H1"], action: "research" })).statusCode).toBe(403);
    expect((await t.call(k.key, "GET", "/api/briefs/lead/H1")).statusCode).toBe(403);
    expect((await t.call(k.key, "POST", "/api/research/rerun", { set: "held" })).statusCode).toBe(403);
    expect((await t.call(k.key, "POST", "/api/research/rerun", { set: "held", dryRun: true })).statusCode).toBe(200);
    expect((await t.call(k.key, "POST", "/api/research/recheck", {})).statusCode).toBe(403);
    expect((await t.call(k.key, "POST", "/api/research/recheck", { noEnrich: true })).statusCode).toBe(200);
    const s = await t.createKey({ name: "s", role: "manager", canSpend: true });
    expect((await t.call(s.key, "POST", "/api/research/rerun", { set: "held" })).statusCode).toBe(200);
  });

  it("an admin deletes a key: an active one stops at once, its calls stay in the log under its prefix", async () => {
    const t = await setup();
    const k = await t.createKey({ name: "Old dialer", role: "manager" });
    expect((await t.call(k.key, "GET", "/api/me")).statusCode).toBe(200);
    const del = await t.app.inject({ method: "DELETE", url: `/api/admin/api-keys/${k.id}`, cookies: t.ops });
    expect([del.statusCode, del.json()]).toEqual([200, { ok: true, id: k.id, was: "active" }]);
    expect((await t.call(k.key, "GET", "/api/me")).statusCode).toBe(401);
    const list = await t.app.inject({ method: "GET", url: "/api/admin/api-keys", cookies: t.ops });
    expect(list.json().map((x: { id: string }) => x.id)).not.toContain(k.id);
    const log = (await t.app.inject({ method: "GET", url: `/api/admin/api-log?keyId=${k.id}`, cookies: t.ops })).json();
    expect(log.rows[0]).toMatchObject({ keyId: k.id, keyName: null, keyPrefix: k.prefix, status: 200 });
    expect((await t.app.inject({ method: "DELETE", url: `/api/admin/api-keys/${k.id}`, cookies: t.ops })).statusCode).toBe(404);
    // A revoked key can be deleted too; another key cannot reach admin pages to delete anything.
    const r = await t.createKey({ name: "Revoked one", role: "manager" });
    await t.app.inject({ method: "POST", url: `/api/admin/api-keys/${r.id}/revoke`, cookies: t.ops });
    expect((await t.app.inject({ method: "DELETE", url: `/api/admin/api-keys/${r.id}`, cookies: t.ops })).json()).toMatchObject({ was: "revoked" });
    const other = await t.createKey({ name: "Admin app", role: "ops_admin" });
    const s = await t.createKey({ name: "Keep me", role: "manager" });
    expect((await t.app.inject({ method: "DELETE", url: `/api/admin/api-keys/${s.id}`, headers: { "x-api-key": other.key } })).statusCode).toBe(403);
  });

  it("429 with Retry-After over the key's calls a minute", async () => {
    const t = await setup();
    const k = await t.createKey({ name: "slow", role: "manager", ratePerMin: 2 });
    expect((await t.call(k.key, "GET", "/api/me")).statusCode).toBe(200);
    expect((await t.call(k.key, "GET", "/api/me")).statusCode).toBe(200);
    const r = await t.call(k.key, "GET", "/api/me");
    expect(r.statusCode).toBe(429);
    expect(Number(r.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    t.clock.advance(30_000);
    expect((await t.call(k.key, "GET", "/api/me")).statusCode).toBe(200);
  });

  it("every call with a key is logged (wrong keys too); console calls are not", async () => {
    const t = await setup();
    const k = await t.createKey({ name: "log me", role: "manager" });
    await t.app.inject({ method: "GET", url: "/api/me?secret=1", headers: { "x-api-key": k.key } });
    await t.call(k.key, "POST", "/api/leads/H1/research", {});
    await t.call("sos_live_wrongwrongwrong", "GET", "/api/me");
    await t.call("not-ours-at-all", "GET", "/api/me");
    await t.app.inject({ method: "GET", url: "/api/me", cookies: t.ops });
    const log = await t.app.inject({ method: "GET", url: "/api/admin/api-log", cookies: t.ops });
    const rows = log.json().rows as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(4);
    expect(rows[3]).toMatchObject({ keyId: k.id, keyName: "log me", method: "GET", route: "/api/me", path: "/api/me", status: 200 });
    expect(rows[2]).toMatchObject({ keyId: k.id, route: "/api/leads/:id/research", status: 403, errorCode: "spend_not_allowed" });
    expect(rows[1]).toMatchObject({ keyId: null, keyPrefix: "sos_live_wrongwr", status: 401 });
    expect(rows[0]).toMatchObject({ keyId: null, keyPrefix: null, status: 401 });
    expect(JSON.stringify(rows)).not.toContain("secret");
    const errors = (await t.app.inject({ method: "GET", url: `/api/admin/api-log?keyId=${k.id}&status=error`, cookies: t.ops })).json().rows;
    expect(errors).toHaveLength(1);
    const page = (await t.app.inject({ method: "GET", url: "/api/admin/api-log?limit=2", cookies: t.ops })).json();
    expect(page.rows).toHaveLength(2);
    const next = (await t.app.inject({ method: "GET", url: `/api/admin/api-log?limit=2&cursor=${page.nextCursor}`, cookies: t.ops })).json();
    expect(next.rows.map((r: { seq: number }) => r.seq)).toEqual([2, 1]);
    expect((await t.deps.stores.apiKeys!.get(k.id))!.lastUsedAt).toBeTruthy();
  });

  it("a failing log write never fails the call", async () => {
    const t = await setup();
    const k = await t.createKey({ name: "x", role: "manager" });
    t.deps.stores.apiKeys!.log = async () => { throw new Error("db down"); };
    expect((await t.call(k.key, "GET", "/api/me")).statusCode).toBe(200);
    expect(t.log.lines.some((l) => l.level === "warn" && /API log/.test(l.msg ?? ""))).toBe(true);
  });

  it("changes made with a key are audited as source api, by the key", async () => {
    const t = await setup();
    const { record } = await t.deps.stores.research.create({ zohoLeadId: "H1", requestKey: "k:H1", reason: "backfill", day: "2026-11-20", status: "requested" });
    await t.deps.stores.research.complete(record.id, { status: "done", gate: held });
    const k = await t.createKey({ name: "m", role: "manager" });
    expect((await t.call(k.key, "POST", "/api/leads/H1/review", { decision: "approve" })).statusCode).toBe(200);
    const a = (await t.deps.stores.audit.forRecord({ type: "lead", id: "H1" }))[0]!;
    expect(a).toMatchObject({ action: "gate.review.approve", source: "api", actorId: `api:${k.id}` });
  });

  it("the daily purge drops log rows older than 90 days", async () => {
    const t = await setup();
    const k = await t.createKey({ name: "x", role: "manager" });
    await t.call(k.key, "GET", "/api/me");
    t.clock.advance(91 * 86_400_000);
    await t.call(k.key, "GET", "/api/me");
    expect(await purgeApiLog(t.deps)).toEqual({ deleted: 1 });
    expect(await t.deps.stores.apiKeys!.listLog({})).toHaveLength(1);
  });
});

describe("API keys that act for any person (x-act-as)", () => {
  const as = (t: Awaited<ReturnType<typeof setup>>, key: string, email: string | string[], url: string) =>
    t.app.inject({ method: "GET", url, headers: { "x-api-key": key, "x-act-as": email } });

  it("each call names the person: it sees only what they may see, never more than the key's role, and the log says who", async () => {
    const t = await setup();
    const k = await t.createKey({ name: "Dialer", role: "manager", actsForAny: true });
    expect((await t.app.inject({ method: "GET", url: "/api/admin/api-keys", cookies: t.ops })).json()[0]).toMatchObject({ actsForAny: true, actsAsEmail: null });

    const me = await as(t, k.key, " Rep1@Example.com ", "/api/me");
    expect(me.json()).toMatchObject({ id: `api:${k.id}:rep1@example.com`, email: "rep1@example.com", role: "salesperson", name: "rep1@example.com via API: Dialer" });
    // Each person on the key is a separate caller (per-person caps, snoozes and "by" fields).
    expect((await as(t, k.key, "rep2@example.com", "/api/me")).json().id).toBe(`api:${k.id}:rep2@example.com`);
    expect((await as(t, k.key, "rep1@example.com", "/api/leads")).json().items.map((i: { id: string }) => i.id)).toEqual(["H1"]);
    expect((await as(t, k.key, "rep1@example.com", "/api/leads/X1")).statusCode).toBe(403);
    // A manager named on the call is a manager; without the header the key acts with its own role.
    expect((await as(t, k.key, "boss@example.com", "/api/me")).json().role).toBe("manager");
    expect((await t.call(k.key, "GET", "/api/me")).json()).toMatchObject({ role: "manager", email: null });

    const log = (await t.app.inject({ method: "GET", url: "/api/admin/api-log", cookies: t.ops })).json().rows as Array<{ actedAs: string | null }>;
    expect(log.map((r) => r.actedAs)).toEqual([null, "boss@example.com", "rep1@example.com", "rep1@example.com", "rep2@example.com", "rep1@example.com"]);
    const mine = (await t.app.inject({ method: "GET", url: "/api/admin/api-log?actedAs=REP1@example.com", cookies: t.ops })).json().rows;
    expect(mine).toHaveLength(3);
  });

  it("a salesperson key that acts for anyone caps a manager at salesperson and needs the header", async () => {
    const t = await setup();
    const k = await t.createKey({ name: "Dialer", role: "salesperson", actsForAny: true });
    expect((await as(t, k.key, "boss@example.com", "/api/me")).json().role).toBe("salesperson");
    const none = await t.call(k.key, "GET", "/api/leads");
    expect(none.statusCode).toBe(400);
    expect(none.json().error).toBe("act_as_required");
  });

  it("refuses x-act-as on other keys, bad emails, other domains and removed people", async () => {
    const t = await setup();
    const k = await t.createKey({ name: "Dialer", role: "manager", actsForAny: true });
    const plain = await t.createKey({ name: "Plain", role: "manager" });
    const r1 = await as(t, plain.key, "rep1@example.com", "/api/me");
    expect([r1.statusCode, r1.json().error]).toEqual([403, "act_as_not_allowed"]);
    const r2 = await as(t, k.key, "not an email", "/api/me");
    expect([r2.statusCode, r2.json().error]).toEqual([400, "invalid_act_as"]);
    expect((await as(t, k.key, ["rep1@example.com", "rep2@example.com"], "/api/me")).statusCode).toBe(400);
    expect((await as(t, k.key, "someone@other.com", "/api/me")).statusCode).toBe(403);
    await t.app.inject({ method: "DELETE", url: `/api/admin/users/${encodeURIComponent("rep1@example.com")}`, cookies: t.ops });
    const gone = await as(t, k.key, "rep1@example.com", "/api/leads");
    expect(gone.statusCode).toBe(403);
    expect(gone.json().message).toMatch(/removed/);
    // Admin endpoints stay closed whoever is named.
    expect((await as(t, k.key, "ops@example.com", "/api/admin/users")).statusCode).toBe(403);
  });

  it("create: not together with one fixed person; must be true or false", async () => {
    const t = await setup();
    const bad = async (body: object) => (await t.app.inject({ method: "POST", url: "/api/admin/api-keys", payload: body, cookies: t.ops })).statusCode;
    expect(await bad({ name: "x", role: "manager", actsForAny: true, actsAsEmail: "rep1@example.com" })).toBe(400);
    expect(await bad({ name: "x", role: "manager", actsForAny: "yes" })).toBe(400);
    expect(await bad({ name: "x", role: "salesperson", actsForAny: true })).toBe(201);
  });
});
