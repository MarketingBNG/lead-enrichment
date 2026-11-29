import { describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { ZOHO_USER_CACHE_TTL_MS, resolveZohoUserId } from "../../src/http/auth.js";

const SECRET = "proxy-shared-secret-0123456789";
async function setup() {
  const t = setupEnrichment({ env: { DIALER_WEBHOOK_SECRET: "s3cret", SERVICE_SHARED_SECRET: SECRET, ALLOWED_EMAIL_DOMAINS: "example.com" } });
  t.crm.addLead({ id: "L1", lastName: "One", company: "A", phone: "+911234567890", ownerId: "rep_1" } as never);
  const asg = { leadId: "L1", tier: "A", leadType: "form", rowId: null, rep: "rep_1", assignedAt: "2026-11-20T00:00:00Z", slaDueAt: "2026-11-20T01:00:00Z", reassignAt: "2026-11-20T02:00:00Z", missedBy: [], warned: {}, overrides: 0, calls: [], log: [] };
  // rep_1 is linked to the config rep "r1" (by e-mail), which is the allocated rep.
  const { loadConfig, saveConfig } = await import("../../src/services/allocation.js");
  const cfg = await loadConfig(t.deps); cfg.reps = [{ ...cfg.reps[0]!, key: "r1", email: "rep1@example.com" }];
  await saveConfig(t.deps, cfg);
  asg.rep = "r1";
  t.crm.addLead({ id: "L2", lastName: "Two", company: "B", phone: "+911234567891", ownerId: "rep_2" } as never);
  await t.deps.stores.kv.set("alloc:assignments", JSON.stringify({ L1: asg, L2: { ...asg, leadId: "L2" } }));
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const login = async (userId: string) => {
    const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
    return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  };
  const hdr = (email: string) => { const ts = String(t.clock.now().getTime()); return { "x-user-email": email, "x-user-name": "N", "x-auth-ts": ts, "x-auth-sig": createHmac("sha256", SECRET).update(`${email}.N.${ts}`).digest("hex") }; };
  return { ...t, app, login, hdr };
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
    expect((await t.app.inject({ method: "POST", url: "/api/allocation/lead/L1/call", headers: t.hdr("rep1@example.com") })).statusCode).toBe(200); // the allocated rep (linked by e-mail)
    const mgr = await t.login("mgr_1");
    expect((await t.app.inject({ method: "GET", url: "/api/allocation/lead/L1", cookies: mgr })).statusCode).toBe(200);
    expect((await t.app.inject({ method: "POST", url: "/api/allocation/lead/L1/outcome", payload: { outcome: "no_answer" }, cookies: mgr })).statusCode).toBe(200);
  });
});

describe("allocation: only the allocated rep may call or set outcomes (#16)", () => {
  it("the Zoho owner who is not the allocated rep gets 403 and nothing changes; the allocated rep and a manager pass", async () => {
    const t = await setup();
    const zohoOwner = await t.login("rep_2"); // Zoho owner of L2, allocated to r1 (= rep_1)
    for (const [url, payload] of [["/api/allocation/lead/L2/call", undefined], ["/api/allocation/lead/L2/outcome", { outcome: "not_fit" }]] as const) {
      expect((await t.app.inject({ method: "POST", url, ...(payload ? { payload } : {}), cookies: zohoOwner })).statusCode).toBe(403);
    }
    const a = JSON.parse((await t.deps.stores.kv.get("alloc:assignments"))!).L2;
    expect(a.firstCallAt).toBeUndefined(); expect(a.closed).toBeUndefined(); expect(a.calls).toEqual([]);
    const mgr = await t.login("mgr_1");
    expect((await t.app.inject({ method: "POST", url: "/api/allocation/lead/L2/outcome", payload: { outcome: "no_answer" }, cookies: mgr })).statusCode).toBe(200);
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
