import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { runGatePreview } from "../../src/research/gate-preview.js";
import type { GateResult } from "../../src/core/gate.js";
import type { ResearchData } from "../../src/schemas/research.js";

const held: GateResult = { outcome: "hold", reasons: ["dm_unknown", "needs_review"], dm: "unknown", dmSource: "research", dmBasis: "unverified", preScore: 80, priority: "P2",
  matchedSignals: [], failedGates: [], basis: "research", evaluatedAt: "2026-11-20T00:00:00Z", gateVersion: "x" };

const data = (dms: ResearchData["decisionMakers"]): ResearchData => ({
  company: { found: true, summary: "Acme makes accounting software.", industry: "Software", employeeRange: "51-200", hqCountry: "US",
    usPresence: "yes", indiaPresence: "yes", crossBorderEvidence: [], website: "acme.com", signals: [], publiclyListed: false },
  poc: { decisionMaker: "unknown", confirmedTitle: null, reasoning: "r", linkedinFound: false },
  sources: [{ url: "https://acme.com", note: "site" }], confidence: "medium",
  siteCheck: { status: "live", url: "https://acme.com", checkedAt: "2026-11-20T00:00:00Z" },
  decisionMakers: dms,
});

// The preview measures switches against the rules before they were turned on (all five off).
const OFF = { otherDmRelease: false, strongCompanyFindDm: false, roleOneSolidSource: false, bigEmployerGuard: false, consistencyCheck: false, freshTriggersOnly: false };

async function setup() {
  const t = setupEnrichment({ config: { enrichment: { gate: OFF } } });
  const add = async (id: string, dms: ResearchData["decisionMakers"]) => {
    t.crm.addLead({ id, lastName: id, title: "", company: "Acme", email: "info@acme.com", phone: "+14155550100", country: "US", employeeCount: 50, industry: "Software", ownerId: "rep_1" } as never);
    const { record } = await t.deps.stores.research.create({ zohoLeadId: id, requestKey: `k:${id}`, reason: "backfill", day: "2026-11-20", status: "requested" });
    await t.deps.stores.research.complete(record.id, { status: "done", gate: held, data: data(dms) } as never);
  };
  await add("H1", [{ name: "Sunil Mehta", title: "Director", decisionMaker: "yes", source: "apollo" }]);
  await add("H2", []);
  return t;
}

describe("gate preview", () => {
  it("shows what a switch would change, on stored research, without changing any lead", async () => {
    const t = await setup();
    const r = await runGatePreview(t.deps, { otherDmRelease: true }, "2026-12-08T00:00:00Z");
    expect(r.checked).toBe(2);
    expect(r.outcomeChanges).toEqual({ "hold→pass": 1 });
    expect(r.bySwitch).toEqual({ otherDmRelease: { "hold→pass": 1 } });
    expect(r.changes.map((c) => [c.leadId, c.to.outcome, c.to.dmBasis])).toEqual([["H1", "pass", "other_decision_maker"]]);
    // Nothing saved: the stored gate is unchanged.
    expect((await t.deps.stores.research.forLead("H1", 1))[0]!.gate!.outcome).toBe("hold");
  });

  it("a lead whose newest research is still running is left out; a tier-only switch shows in its own breakdown", async () => {
    const t = await setup();
    await t.deps.stores.research.create({ zohoLeadId: "H2", requestKey: "k:H2:again", reason: "backfill", day: "2026-11-21", status: "requested" });
    const r = await runGatePreview(t.deps, { otherDmRelease: true, roleOneSolidSource: true }, "2026-12-08T00:00:00Z");
    expect(r.checked).toBe(1);
    expect(r.bySwitch.otherDmRelease).toEqual({ "hold→pass": 1 });
    expect(r.bySwitch.roleOneSolidSource).toBeUndefined(); // changed nothing here
  });

  it("the API takes gate switches only, runs in the background and returns the last result", async () => {
    const t = await setup();
    const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
    const r0 = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId: "mgr_1" } });
    const mgr = { [SESSION_COOKIE]: r0.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
    expect((await app.inject({ method: "POST", url: "/api/research/gate-preview", payload: { rules: { nope: true } }, cookies: mgr })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/research/gate-preview", payload: { rules: { otherDmRelease: "yes" } }, cookies: mgr })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/research/gate-preview", payload: { rules: {} }, cookies: mgr })).statusCode).toBe(400);
    // The config file's limits apply (whole number, at least 1).
    expect((await app.inject({ method: "POST", url: "/api/research/gate-preview", payload: { rules: { bigEmployerEmployees: 0 } }, cookies: mgr })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/research/gate-preview", payload: { rules: { bigEmployerEmployees: 1.5 } }, cookies: mgr })).statusCode).toBe(400);
    const s = await app.inject({ method: "POST", url: "/api/research/gate-preview", payload: { rules: { otherDmRelease: true } }, cookies: mgr });
    expect(s.json()).toEqual({ started: true });
    let last = { status: "running" } as { status: string; outcomeChanges?: Record<string, number> };
    for (let i = 0; i < 50 && last.status === "running"; i++) {
      await new Promise((res) => setTimeout(res, 20));
      last = (await app.inject({ method: "GET", url: "/api/research/gate-preview", cookies: mgr })).json();
    }
    expect(last.status).toBe("done");
    expect(last.outcomeChanges).toEqual({ "hold→pass": 1 });
    const rep = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId: "rep_1" } });
    const repCookie = { [SESSION_COOKIE]: rep.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
    expect((await app.inject({ method: "GET", url: "/api/research/gate-preview", cookies: repCookie })).statusCode).toBe(403);
  });
});
