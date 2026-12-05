/** Regressions for the read-only Zoho / enrichment credit findings (zoho-setup, Clay/Apollo re-calls, caps, owner filter, LIKE). */
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { enqueueEnrichment } from "../../src/enrichment/index.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { TransientError } from "../../src/ports/index.js";
import { createZohoCrm } from "../../src/adapters/zoho/crm.js";
import { assertWritesAllowed, checkApplyAllowed } from "../../../zoho-setup/apply.js";
import { env as zEnv, fakeClock, json, mapping, mockFetch, policy, silentLog } from "../adapters/zoho/helpers.js";

function lead(t: ReturnType<typeof setupEnrichment>, id = "L1", extra: Record<string, unknown> = {}) {
  return t.crm.addLead({ id, lastName: "Last", company: "Co", email: `${id}@co.com`, ownerId: "rep_1", ...extra });
}
async function requestOne(t: ReturnType<typeof setupEnrichment>, provider: "apollo" | "clay") {
  const res = await enqueueEnrichment(t.deps, "L1", { reason: "backfill" });
  return res.providers.find((p) => p.provider === provider)!.enrichmentId!;
}
const ev = (enrichmentId: string) => ({ type: "enrichment.requested", data: { enrichmentId } }) as never;

describe("zoho-setup/apply.ts refuses to write while ZOHO_READ_ONLY is not 'false'", () => {
  it("throws for unset and 'true'; allows only an explicit 'false'", () => {
    expect(() => assertWritesAllowed({})).toThrow(/CRM_READ_ONLY/);
    expect(() => assertWritesAllowed({ ZOHO_READ_ONLY: "true", ZOHO_SETUP_ALLOW_PROD: "yes" })).toThrow(/Refusing/);
    expect(() => assertWritesAllowed({ ZOHO_READ_ONLY: "false" })).not.toThrow();
  });
  it("reads CRM_READ_ONLY (the current name) and refuses when the two names disagree", () => {
    expect(() => assertWritesAllowed({ CRM_READ_ONLY: "false" })).not.toThrow();
    expect(() => assertWritesAllowed({ CRM_READ_ONLY: "true" })).toThrow(/Refusing/);
    expect(() => assertWritesAllowed({ CRM_READ_ONLY: "true", ZOHO_READ_ONLY: "false" })).toThrow(/disagree/);
    expect(() => assertWritesAllowed({ CRM_READ_ONLY: "false", ZOHO_READ_ONLY: "false" })).not.toThrow();
  });
  it("--apply checks the read-only switch before anything else, even with sandbox or production confirmed", () => {
    const sandbox = { ZOHO_API_DOMAIN: "https://sandbox.zohoapis.com" };
    const prod = { ZOHO_API_DOMAIN: "https://www.zohoapis.com", ZOHO_SETUP_ALLOW_PROD: "yes" };
    expect(() => checkApplyAllowed(sandbox, new Set(["--apply", "--sandbox-confirmed"]))).toThrow(/CRM_READ_ONLY/);
    expect(() => checkApplyAllowed({ ...prod, CRM_READ_ONLY: "true" }, new Set(["--apply", "--production-confirmed"]))).toThrow(/CRM_READ_ONLY/);
    expect(checkApplyAllowed({ ...sandbox, CRM_READ_ONLY: "false" }, new Set(["--apply", "--sandbox-confirmed"]))).toEqual({ apiDomain: sandbox.ZOHO_API_DOMAIN, production: false });
    expect(checkApplyAllowed({ ...prod, CRM_READ_ONLY: "false" }, new Set(["--apply", "--production-confirmed"]))).toMatchObject({ production: true });
    expect(() => checkApplyAllowed({ CRM_READ_ONLY: "false" }, new Set(["--apply"]))).toThrow(/requires/);
  });
});

describe("a provider is called at most once per enrichment request", () => {
  it("Clay: a redelivery or replay of the same event does not POST again", async () => {
    const t = setupEnrichment();
    lead(t);
    const id = await requestOne(t, "clay");
    await t.drain();
    expect(t.clay.calls).toHaveLength(1);
    const { handle } = await import("../../src/enrichment/handler.js");
    await handle(t.deps, ev(id));
    await handle(t.deps, ev(id));
    expect(t.clay.calls).toHaveLength(1);
    expect((await t.deps.stores.enrichment.get(id))!.status).toBe("requested"); // still waiting for the callback
  });

  it("Clay 5xx after send is failed, not retried", async () => {
    const t = setupEnrichment();
    lead(t);
    t.clay.next = new TransientError("clay table webhook 502", undefined, 502);
    const id = await requestOne(t, "clay");
    await t.drain();
    expect(t.clay.calls).toHaveLength(1);
    expect((await t.deps.stores.enrichment.get(id))!.status).toBe("failed");
  });

  it("Apollo 5xx/timeout is failed (credit kept) and never re-called; a replay does not re-call either", async () => {
    const t = setupEnrichment();
    lead(t);
    t.apollo.next = new TransientError("apollo match 504", undefined, 504);
    const id = await requestOne(t, "apollo");
    await t.drain();
    expect(t.apollo.calls).toHaveLength(1);
    const rec = (await t.deps.stores.enrichment.get(id))!;
    expect(rec.status).toBe("failed");
    const { handle } = await import("../../src/enrichment/handler.js");
    await handle(t.deps, ev(id));
    expect(t.apollo.calls).toHaveLength(1);
  });

  it("Apollo 429 (rejected before processing) is retried", async () => {
    const t = setupEnrichment();
    lead(t);
    let n = 0;
    t.apollo.enrich = async () => { n++; if (n === 1) throw new TransientError("apollo match 429", undefined, 429); return { status: "done", data: { title: "CEO" } }; };
    const id = await requestOne(t, "apollo");
    await t.drain();
    expect(n).toBe(2);
    expect((await t.deps.stores.enrichment.get(id))!.status).toBe("done");
  });

  it("Apollo redelivered after dispatch (crash mid-call) is marked failed without calling again", async () => {
    const t = setupEnrichment();
    lead(t);
    const res = await enqueueEnrichment(t.deps, "L1", { reason: "backfill" });
    const id = res.providers.find((p) => p.provider === "apollo")!.enrichmentId!;
    expect(await t.deps.stores.enrichment.markDispatched(id)).toBe(true); // simulates a crash right after the call
    expect(await t.deps.stores.enrichment.markDispatched(id)).toBe(false);
    const { handle } = await import("../../src/enrichment/handler.js");
    await handle(t.deps, ev(id));
    expect(t.apollo.calls).toHaveLength(0);
    expect((await t.deps.stores.enrichment.get(id))!.status).toBe("failed");
  });
});

describe("on-demand per-user cap", () => {
  it("one user cannot use the whole shared on-demand budget", async () => {
    const t = setupEnrichment({ config: { enrichment: { onDemandDailyCap: 25, onDemandPerUserDailyCap: 2 } } as never });
    for (let i = 0; i < 5; i++) lead(t, `U${i}`);
    const out = [];
    for (let i = 0; i < 5; i++) out.push((await enqueueEnrichment(t.deps, `U${i}`, { reason: "on_demand", requestedBy: "rep_1" })).status);
    expect(out).toEqual(["queued", "queued", "user_capped", "user_capped", "user_capped"]);
    expect((await enqueueEnrichment(t.deps, "U4", { reason: "on_demand", requestedBy: "rep_2" })).status).toBe("queued");
  });
});

describe("manager force", () => {
  it("still needs forceMinHours since the last attempt, and keeps exclusions unless includeExcluded", async () => {
    const t = setupEnrichment();
    lead(t);
    lead(t, "X1", { converted: true });
    expect((await enqueueEnrichment(t.deps, "L1", { reason: "on_demand" })).status).toBe("queued");
    await t.drain();
    t.clock.advance(25 * 3_600_000);
    expect((await enqueueEnrichment(t.deps, "L1", { reason: "on_demand", force: true })).status).toBe("too_soon");
    expect((await enqueueEnrichment(t.deps, "X1", { reason: "on_demand", force: true })).status).toBe("excluded");
    expect((await enqueueEnrichment(t.deps, "X1", { reason: "on_demand", force: true, includeExcluded: true })).status).toBe("queued");
  });
});

describe("GET /api/leads filters a Google-signed-in salesperson by Zoho owner id", () => {
  it("uses zohoUserId, not the email session id", async () => {
    const SECRET = "proxy-shared-secret-0123456789";
    const t = setupEnrichment({ env: { SERVICE_SHARED_SECRET: SECRET, ALLOWED_EMAIL_DOMAINS: "example.com" } });
    t.crm.addUser({ id: "zu_123", name: "Rep", email: "rep@example.com", role: "salesperson" } as never);
    lead(t, "R1", { ownerId: "zu_123" });
    const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
    const email = "rep@example.com", name = "Rep", ts = String(t.clock.now().getTime());
    const headers = { "x-user-email": email, "x-user-name": name, "x-auth-ts": ts, "x-auth-sig": createHmac("sha256", SECRET).update(`${email}.${name}.${ts}`).digest("hex") };
    const r = await app.inject({ method: "GET", url: "/api/leads", headers });
    expect(r.statusCode).toBe(200);
    const call = t.crm.callsTo("listLeads").at(-1)!;
    expect((call.args[0] as { ownerId?: string }).ownerId).toBe("zu_123");
    expect((r.json() as { items: { id: string }[] }).items.map((i) => i.id)).toEqual(["R1"]);
    void SESSION_COOKIE;
  });
});

describe("lead search strips LIKE wildcards", () => {
  it("'%' and '_' are not sent as wildcards", async () => {
    const f = mockFetch([[/coql/, () => json(200, { data: [], info: { more_records: false } })]]);
    const crm = createZohoCrm({ env: zEnv, mapping, policy, sla: { timezone: "Asia/Kolkata" }, clock: fakeClock(), log: silentLog, fetch: f.fetch, sleep: async () => {} });
    await crm.listLeads({ search: "a_b%", limit: 10, order: "created_desc", cursor: null });
    const body = JSON.stringify(f.calls.at(-1)!.body);
    expect(body).toContain("%a%"); // "a_b%" -> words "a" and "b", each matched literally
    expect(body).toContain("%b%");
    expect(body).not.toMatch(/a_b|b%%/);
  });
});
