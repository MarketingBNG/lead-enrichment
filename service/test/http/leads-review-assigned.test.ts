import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { createHmac } from "node:crypto";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import type { GateResult } from "../../src/core/gate.js";

const held: GateResult = { outcome: "hold", reasons: ["needs_review"], dm: "decision_maker", dmSource: "title", preScore: 50, priority: "P2",
  matchedSignals: [], failedGates: [], basis: "research", evaluatedAt: "2026-11-20T00:00:00Z", gateVersion: "x" };

const SECRET = "proxy-shared-secret-0123456789";
async function setup() {
  const t = setupEnrichment({ env: { SERVICE_SHARED_SECRET: SECRET, ALLOWED_EMAIL_DOMAINS: "example.com" } });
  t.crm.addLead({ id: "H1", lastName: "H1", company: "A", ownerId: "rep_1", createdAt: "2026-11-16T17:30:00.000Z" } as never);
  t.crm.addLead({ id: "M1", lastName: "Mine", company: "B", ownerId: "rep_1", createdAt: "2026-11-17T17:30:00.000Z" } as never);
  t.crm.addLead({ id: "A1", lastName: "Alloc", company: "C", ownerId: "someone_else", createdAt: "2026-11-18T17:30:00.000Z" } as never);
  const asg = { leadId: "A1", tier: "A", leadType: "form", rowId: null, rep: "rep_1", assignedAt: "2026-11-20T00:00:00Z", slaDueAt: "2026-11-20T01:00:00Z", reassignAt: "2026-11-20T02:00:00Z", missedBy: [], warned: {}, overrides: 0, calls: [], log: [] };
  await t.deps.stores.kv.set("alloc:assignments", JSON.stringify({ A1: asg }));
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const login = async (userId: string) => {
    const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
    return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  };
  const hdr = (email: string) => { const ts = String(t.clock.now().getTime()); return { "x-user-email": email, "x-user-name": "N", "x-auth-ts": ts, "x-auth-sig": createHmac("sha256", SECRET).update(`${email}.N.${ts}`).digest("hex") }; };
  return { ...t, app, login, hdr };
}

describe("held review role + effective row", () => {
  it("a salesperson gets 403 on review", async () => {
    const t = await setup();
    const { record } = await t.deps.stores.research.create({ zohoLeadId: "H1", requestKey: "k:H1", reason: "backfill", day: "2026-11-20", status: "requested" });
    await t.deps.stores.research.complete(record.id, { status: "done", gate: held });
    const rep = await t.login("rep_1");
    expect((await t.app.inject({ method: "POST", url: "/api/leads/H1/review", payload: { decision: "approve" }, cookies: rep })).statusCode).toBe(403);
    expect((await t.deps.stores.research.forLead("H1"))[0]!.gate!.outcome).toBe("hold");
  });
  it("approve acts on the effective row even when a newer re-research failed or is running", async () => {
    const t = await setup();
    const { record } = await t.deps.stores.research.create({ zohoLeadId: "H1", requestKey: "k:H1", reason: "backfill", day: "2026-11-20", status: "requested" });
    await t.deps.stores.research.complete(record.id, { status: "done", gate: held });
    const f = await t.deps.stores.research.create({ zohoLeadId: "H1", requestKey: "k:H1:2", reason: "on_demand", day: "2026-11-21", status: "requested" });
    const mgr = await t.login("mgr_1");
    // newer row still running (gate null): approve must still work on the older held row
    const ok = await t.app.inject({ method: "POST", url: "/api/leads/H1/review", payload: { decision: "approve" }, cookies: mgr });
    expect(ok.statusCode).toBe(200);
    const rows = await t.deps.stores.research.forLead("H1", 20);
    expect(rows.find((r) => r.id === record.id)!.gate!.outcome).toBe("pass");
    expect(rows.find((r) => r.id === f.record.id)!.gate ?? null).toBeNull();
  });
});

describe("rep sees Sales OS assigned leads in the Leads list and counts", () => {
  it("lists and counts a lead assigned to the rep while Zoho names another owner", async () => {
    const t = await setup();
    const cfg = { reps: [{ key: "rep_1", name: "Riya", status: "active", limits: { A: 15, B: 25, C: 40 }, zohoUserId: "rep_1", email: "rep1@example.com" }] };
    await t.deps.stores.kv.set("alloc:config", JSON.stringify(cfg));
    const list = (await t.app.inject({ method: "GET", url: "/api/leads", headers: t.hdr("rep1@example.com") })).json();
    expect(list.items.map((i: { id: string }) => i.id).sort()).toEqual(["A1", "H1", "M1"]);
    const counts = (await t.app.inject({ method: "GET", url: "/api/leads?counts=1", headers: t.hdr("rep1@example.com") })).json();
    expect(counts.counts.all).toBe(3);
    expect((await t.app.inject({ method: "GET", url: "/api/leads", headers: t.hdr("rep2@example.com") })).json().items.map((i: { id: string }) => i.id)).not.toContain("A1");
  });
});
