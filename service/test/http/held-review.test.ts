import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { regateHeld } from "../../src/research/regate.js";
import type { GateResult } from "../../src/core/gate.js";

const held: GateResult = { outcome: "hold", reasons: ["company_not_found"], dm: "decision_maker", dmSource: "title", preScore: 50, priority: "P2",
  matchedSignals: [], failedGates: [], basis: "research", evaluatedAt: "2026-11-20T00:00:00Z", gateVersion: "x" };

async function setup() {
  const t = setupEnrichment({});
  for (const id of ["H1", "H2"]) {
    t.crm.addLead({ id, firstName: "Asha", lastName: id, title: "CEO", company: "Acme", email: `a@acme${id}.com`, country: "US", ownerId: "rep_1" } as never);
    const { record } = await t.deps.stores.research.create({ zohoLeadId: id, requestKey: `k:${id}`, reason: "backfill", day: "2026-11-20", status: "requested" });
    await t.deps.stores.research.complete(record.id, { status: "done", gate: held });
  }
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const login = async (userId: string) => {
    const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
    return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  };
  return { ...t, app, login };
}

describe("held queue review", () => {
  it("approve passes the lead, reject keeps it held; both leave the queue and are audited", async () => {
    const t = await setup();
    const mgr = await t.login("mgr_1");
    expect(await t.deps.stores.research.leadIdsByGate({ gate: "todo" })).toEqual(expect.arrayContaining(["H1", "H2"]));
    const a = await t.app.inject({ method: "POST", url: "/api/leads/H1/review", payload: { decision: "approve" }, cookies: mgr });
    expect(a.json().gate.outcome).toBe("pass");
    const r = await t.app.inject({ method: "POST", url: "/api/leads/H2/review", payload: { decision: "reject", note: "student" }, cookies: mgr });
    expect(r.json().gate.outcome).toBe("hold");
    expect(await t.deps.stores.research.leadIdsByGate({ gate: "todo" })).toEqual([]);
    expect(await t.deps.stores.enrichment.forLead("H1")).toHaveLength(0); // no paid lookup
    expect((await t.app.inject({ method: "POST", url: "/api/leads/H1/review", payload: { decision: "reject" }, cookies: mgr })).statusCode).toBe(409);
    expect((await t.app.inject({ method: "POST", url: "/api/leads/H1/review", payload: { decision: "x" }, cookies: mgr })).statusCode).toBe(400);
  });
  it("regate never overrides a person's decision", async () => {
    const t = await setup();
    const mgr = await t.login("mgr_1");
    await t.app.inject({ method: "POST", url: "/api/leads/H2/review", payload: { decision: "reject" }, cookies: mgr });
    await regateHeld(t.deps, { force: true });
    expect((await t.deps.stores.research.forLead("H2"))[0]!.gate!.review?.decision).toBe("reject");
  });
});
