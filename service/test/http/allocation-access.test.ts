import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { ZOHO_USER_CACHE_TTL_MS, resolveZohoUserId } from "../../src/http/auth.js";

async function setup() {
  const t = setupEnrichment({ env: { DIALER_WEBHOOK_SECRET: "s3cret" } });
  t.crm.addLead({ id: "L1", lastName: "One", company: "A", phone: "+911234567890", ownerId: "rep_1" } as never);
  const asg = { leadId: "L1", tier: "A", leadType: "form", rowId: null, rep: "rep_1", assignedAt: "2026-11-20T00:00:00Z", slaDueAt: "2026-11-20T01:00:00Z", reassignAt: "2026-11-20T02:00:00Z", missedBy: [], warned: {}, overrides: 0, calls: [], log: [] };
  await t.deps.stores.kv.set("alloc:assignments", JSON.stringify({ L1: asg }));
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const login = async (userId: string) => {
    const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
    return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  };
  return { ...t, app, login };
}

describe("allocation lead routes: ownership", () => {
  it("another rep gets 403 on read, call and outcome and nothing changes; owner and manager are allowed", async () => {
    const t = await setup();
    const other = await t.login("rep_2");
    for (const [method, url, payload] of [["GET", "/api/allocation/lead/L1", undefined], ["POST", "/api/allocation/lead/L1/call", undefined], ["POST", "/api/allocation/lead/L1/outcome", { outcome: "not_fit" }]] as const) {
      expect((await t.app.inject({ method, url, ...(payload ? { payload } : {}), cookies: other })).statusCode).toBe(403);
    }
    const a = JSON.parse((await t.deps.stores.kv.get("alloc:assignments"))!).L1;
    expect(a.closed).toBeUndefined();
    expect(a.outcomePending).toBeUndefined();
    const owner = await t.login("rep_1");
    expect((await t.app.inject({ method: "POST", url: "/api/allocation/lead/L1/call", cookies: owner })).statusCode).toBe(200);
    const mgr = await t.login("mgr_1");
    expect((await t.app.inject({ method: "GET", url: "/api/allocation/lead/L1", cookies: mgr })).statusCode).toBe(200);
    expect((await t.app.inject({ method: "POST", url: "/api/allocation/lead/L1/outcome", payload: { outcome: "no_answer" }, cookies: mgr })).statusCode).toBe(200);
  });
});

describe("dialer webhook", () => {
  it("an unparseable startedAt does not 500, and a wrong secret is 401", async () => {
    const t = await setup();
    const ok = await t.app.inject({ method: "POST", url: "/webhooks/dialer", headers: { "x-dialer-secret": "s3cret" }, payload: { leadId: "L1", callId: "c1", startedAt: "N/A" } });
    expect(ok.statusCode).toBe(200);
    const bad = await t.app.inject({ method: "POST", url: "/webhooks/dialer", headers: { "x-dialer-secret": "nope" }, payload: { leadId: "L1", callId: "c1" } });
    expect(bad.statusCode).toBe(401);
  });
});

describe("Zoho user lookup failure", () => {
  it("keeps the stale cached id and backs off instead of retrying every request", async () => {
    let now = 1_000_000_000_000; let calls = 0; let fail = false;
    const deps = {
      clock: { now: () => new Date(now) }, log: { warn: () => {} },
      crm: { listUsers: async () => { calls++; if (fail) throw new Error("zoho down"); return [{ id: "z1", email: "a@x.com", active: true }]; } },
    } as never;
    expect(await resolveZohoUserId(deps, "a@x.com")).toBe("z1");
    now += ZOHO_USER_CACHE_TTL_MS + 1; fail = true;
    expect(await resolveZohoUserId(deps, "a@x.com")).toBe("z1");
    const after = calls;
    now += 5_000;
    expect(await resolveZohoUserId(deps, "a@x.com")).toBe("z1");
    expect(calls).toBe(after); // backed off, no new Zoho call
  });
});
