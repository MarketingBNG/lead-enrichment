import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";

function setup(opts: Parameters<typeof setupEnrichment>[0] = {}) {
  const t = setupEnrichment(opts);
  // Created 16 Nov 23:00 IST (= 17:30 UTC), 17 Nov 10:00 IST, 18 Nov 09:00 IST.
  t.crm.addLead({ id: "D1", lastName: "One", company: "A", ownerId: "rep_1", createdAt: "2026-11-16T17:30:00.000Z" } as never);
  t.crm.addLead({ id: "D2", lastName: "Two", company: "B", ownerId: "rep_2", createdAt: "2026-11-17T04:30:00.000Z" } as never);
  t.crm.addLead({ id: "D3", lastName: "Three", company: "C", ownerId: "rep_1", createdAt: "2026-11-18T03:30:00.000Z" } as never);
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const login = async (userId: string) => {
    const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
    return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  };
  return { ...t, app, login };
}
const ids = (r: { json(): { items: { id: string }[] } }) => r.json().items.map((i) => i.id).sort();

describe("leads tab counts follow the filters", () => {
  it("counts change with the date and owner filters", async () => {
    const t = setup();
    const mgr = await t.login("mgr_1");
    const c = async (qs: string) => (await t.app.inject({ method: "GET", url: `/api/leads?counts=1${qs}`, cookies: mgr })).json();
    expect((await c("")).counts.all).toBe(3);
    expect((await c("")).counts.none).toBe(3);
    expect((await c("&from=2026-11-17&to=2026-11-17")).counts.all).toBe(1);
    expect((await c("&owner=rep_1")).counts.all).toBe(2);
    expect((await c("&gate=pass")).counts.all).toBe(3); // the tab itself does not change the counts
    expect((await c("")).capped).toBe(false);
  });
});

describe("leads list: Zoho created date, owner", () => {
  it("filters by created day in India time and shows the owner's name", async () => {
    const t = setup();
    const mgr = await t.login("mgr_1");
    const one = await t.app.inject({ method: "GET", url: "/api/leads?from=2026-11-17&to=2026-11-17", cookies: mgr });
    expect(ids(one)).toEqual(["D2"]);
    expect(ids(await t.app.inject({ method: "GET", url: "/api/leads?from=2026-11-16&to=2026-11-17", cookies: mgr }))).toEqual(["D1", "D2"]);
    expect(ids(await t.app.inject({ method: "GET", url: "/api/leads?from=2026-11-18", cookies: mgr }))).toEqual(["D3"]);
    expect(one.json().items[0].ownerName).toBe("Sam Rep");
  });
  it("managers filter by owner; salespeople always see only their own", async () => {
    const t = setup();
    const mgr = await t.login("mgr_1");
    expect(ids(await t.app.inject({ method: "GET", url: "/api/leads?owner=rep_2", cookies: mgr }))).toEqual(["D2"]);
    const rep = await t.login("rep_1");
    expect(ids(await t.app.inject({ method: "GET", url: "/api/leads?owner=rep_2", cookies: rep }))).toEqual(["D1", "D3"]);
    await t.deps.stores.roles!.setRole("rep1@example.com", "salesperson", "test");
    const owners = (await t.app.inject({ method: "GET", url: "/api/leads/owners", cookies: mgr })).json();
    expect(owners.map((o: { name: string }) => o.name)).toContain("Riya Rep");
  });
  it("owner filter lists the app's sales team (salesperson / manager in Users), not removed users or admins", async () => {
    const t = setup();
    t.crm.addUser({ id: "bd_1", name: "Bina Sales", email: "b@x.com", role: "salesperson" });
    t.crm.addUser({ id: "pm_1", name: "Pat Project", email: "p@x.com", role: "salesperson" });
    t.crm.addUser({ id: "rs_1", name: "Rahul Gone", email: "r@x.com", role: "salesperson" });
    t.crm.addUser({ id: "ad_1", name: "Ada Admin", email: "a@x.com", role: "salesperson" });
    const roles = t.deps.stores.roles!;
    await roles.setRole("b@x.com", "salesperson", "test");
    await roles.setRole("r@x.com", "salesperson", "test");
    await roles.setRole("a@x.com", "ops_admin", "test");
    // Pat is in Zoho but not in the app's Users: not listed.
    const ops = await t.login("ops_1");
    expect((await t.app.inject({ method: "DELETE", url: "/api/admin/users/r%40x.com", cookies: ops })).statusCode).toBe(200);
    const mgr = await t.login("mgr_1");
    const names = (await t.app.inject({ method: "GET", url: "/api/leads/owners", cookies: mgr })).json().map((o: { name: string }) => o.name);
    expect(names).toContain("Bina Sales");
    expect(names).not.toContain("Pat Project");
    expect(names).not.toContain("Rahul Gone");
    expect(names).not.toContain("Ada Admin");
    const users = (await t.app.inject({ method: "GET", url: "/api/admin/users", cookies: ops })).json().map((u: { email: string }) => u.email);
    expect(users).not.toContain("r@x.com");
  });
});

describe("leads list: form, source and follow-up", () => {
  it("returns the parsed form and filters by service, source and follow-up due", async () => {
    const t = setup();
    t.crm.addLead({ id: "F1", lastName: "Form", company: "F", servicesRequired: "Taxation and accounting", leadSource: "Ref by AA", createdAt: "2026-11-10T04:30:00.000Z" } as never);
    await t.crm.logActivity({ type: "call", channel: "call", timestamp: "2020-01-01T10:00:00Z", linked: { type: "lead", id: "F1" } } as never);
    const mgr = await t.login("mgr_1");
    const svc = await t.app.inject({ method: "GET", url: "/api/leads?service=tax_accounting", cookies: mgr });
    expect(ids(svc)).toEqual(["F1"]);
    expect(svc.json().items[0].form).toMatchObject({ services: ["tax_accounting"], source: "referral", referrer: "AA" });
    expect(ids(await t.app.inject({ method: "GET", url: "/api/leads?source=referral", cookies: mgr }))).toEqual(["F1"]);
    const due = await t.app.inject({ method: "GET", url: "/api/leads?followup=due", cookies: mgr });
    expect(ids(due)).toEqual(["F1"]);
    expect(due.json().items[0].followUp).toMatchObject({ calls: 1, due: true });
  });
});

describe("leads list: title role for the Why card", () => {
  it("classifies the job title with the gate's own rules (no substring matches)", async () => {
    const t = setup();
    t.crm.addLead({ id: "T1", lastName: "Ceo", company: "X", title: "Founder & CEO", createdAt: "2026-11-18T03:30:00.000Z" } as never);
    t.crm.addLead({ id: "T2", lastName: "Coord", company: "X", title: "Accounts Coordinator", createdAt: "2026-11-18T03:30:00.000Z" } as never);
    t.crm.addLead({ id: "T3", lastName: "Asst", company: "X", title: "Assistant to CEO", createdAt: "2026-11-18T03:30:00.000Z" } as never);
    const mgr = await t.login("mgr_1");
    const items = (await t.app.inject({ method: "GET", url: "/api/leads", cookies: mgr })).json().items as Array<{ id: string; titleRole: { dm: string } | null }>;
    const dm = (id: string) => items.find((i) => i.id === id)?.titleRole?.dm;
    expect(dm("T1")).toBe("decision_maker");
    expect(dm("T2")).not.toBe("decision_maker");
    expect(dm("T3")).not.toBe("decision_maker");
    expect(items.find((i) => i.id === "D1")?.titleRole).toBeNull();
  });
});

describe("Not our service tab", () => {
  it("held trademark / hiring leads leave Held and get their own tab", async () => {
    const t = setup({ config: { enrichment: { gate: { enabled: true }, providerStrategy: "waterfall" } } as never });
    t.crm.addLead({ id: "T1", lastName: "Mark", email: "tm@gmail.com", leadSource: "Trademark Google Ads", createdAt: "2026-11-18T03:30:00.000Z" } as never);
    t.crm.addLead({ id: "H1", lastName: "Hire", email: "h@gmail.com", leadSource: "Hiring LinkedIn Ads", createdAt: "2026-11-18T03:30:00.000Z" } as never);
    t.crm.addLead({ id: "N1", lastName: "None", email: "n@gmail.com", leadSource: "Landing Page", createdAt: "2026-11-18T03:30:00.000Z" } as never);
    const { evaluateLead } = await import("../../src/research/orchestrator.js");
    for (const id of ["T1", "H1", "N1"]) { const r = await evaluateLead(t.deps, id, { reason: "backfill" }); expect([id, r.status, r.gate?.reasons]).toEqual([id, "held", expect.anything()]); }
    const mgr = await t.login("mgr_1");
    const counts = (await t.app.inject({ method: "GET", url: "/api/leads?counts=1", cookies: mgr })).json().counts;
    expect(counts.hold).toBe(1);
    expect(counts.offservice).toBe(2);
    expect(ids(await t.app.inject({ method: "GET", url: "/api/leads?gate=hold", cookies: mgr }))).toEqual(["N1"]);
    expect(ids(await t.app.inject({ method: "GET", url: "/api/leads?gate=offservice", cookies: mgr }))).toEqual(["H1", "T1"]);
    expect(ids(await t.app.inject({ method: "GET", url: "/api/leads?gate=todo", cookies: mgr }))).toEqual(["N1"]);
  });
});

describe("Not our service: overrides and bulk lists", () => {
  const GATED = { config: { enrichment: { gate: { enabled: true }, providerStrategy: "waterfall" } } as never };
  it("a person asking for research is not blocked by the campaign source; bulk research skips the lead", async () => {
    const t = setup(GATED);
    t.crm.addLead({ id: "T2", lastName: "Mark", firstName: "Tina", title: "CEO", company: "Acme Corp", website: "acme.com", email: "tina@acme.com", leadSource: "Trademark Google Ads" } as never);
    const { evaluateLead } = await import("../../src/research/orchestrator.js");
    const auto = await evaluateLead(t.deps, "T2", { reason: "backfill" });
    expect(auto.status).toBe("held");
    expect(auto.gate?.reasons).toContain("off_service");
    const manual = await evaluateLead(t.deps, "T2", { reason: "on_demand" });
    expect(manual.status).toBe("queued");
    await t.drain();
    const latest = (await t.deps.stores.research.forLead("T2", 1))[0]!;
    expect(latest.gate?.reasons ?? []).not.toContain("off_service");
    const { offServiceIds } = await import("../../src/research/batch.js");
    expect([...(await offServiceIds(t.deps, ["T2", "D1"]))]).toEqual(["T2"]);
  });
  it("a lead that already passed keeps passing on a refresh", async () => {
    const t = setup(GATED);
    t.crm.addLead({ id: "T3", lastName: "Hire", firstName: "Hal", title: "CEO", company: "Beta Corp", website: "beta.com", email: "hal@beta.com", leadSource: "Hiring LinkedIn Ads" } as never);
    const { everPassed, waiveOffService, triage } = await import("../../src/core/gate.js");
    expect(everPassed([{ status: "done", gate: { outcome: "pass" } }])).toBe(true);
    expect(everPassed([{ status: "requested", gate: { outcome: "pass" } }, { status: "skipped", gate: { outcome: "hold" } }])).toBe(false);
    const lead = await t.deps.crm.getLead("T3");
    expect(waiveOffService(triage(lead!, t.deps.config)).holdReasons).not.toContain("off_service");
  });
});

describe("Cold backlog", () => {
  it("Not Reachable / Follow-up leads with nothing on them for 90 days leave Needs action for Cold backlog; Untouched never does", async () => {
    const t = setup();
    const now = t.deps.clock.now().getTime();
    const ago = (d: number) => new Date(now - d * 86_400_000).toISOString();
    const day = (d: number) => new Date(now - d * 86_400_000 + 5.5 * 3_600_000).toISOString().slice(0, 10);
    t.crm.addLead({ id: "W1", phone: "9100000011", lastName: "Warm", company: "A", ownerId: "rep_1", legacyStatus: "Not Reachable", createdAt: ago(200), lastActivityAt: ago(40) } as never);
    t.crm.addLead({ id: "C1", phone: "9100000012", lastName: "ColdCnr", company: "B", ownerId: "rep_1", legacyStatus: "Not Reachable", createdAt: ago(300), lastActivityAt: ago(120) } as never);
    t.crm.addLead({ id: "C2", phone: "9100000013", lastName: "ColdFu", company: "C", ownerId: "rep_1", legacyStatus: "Follow-up", createdAt: ago(400), lastActivityAt: ago(200) } as never);
    t.crm.addLead({ id: "C3", phone: "9100000014", lastName: "OldTask", company: "D", ownerId: "rep_1", legacyStatus: "Follow-up", createdAt: ago(400), followUpAt: day(100) } as never);
    t.crm.addLead({ id: "W2", phone: "9100000015", lastName: "RecentTask", company: "E", ownerId: "rep_1", legacyStatus: "Follow-up", createdAt: ago(400), followUpAt: day(10) } as never);
    t.crm.addLead({ id: "U1", phone: "9100000016", lastName: "OldUntouched", company: "F", ownerId: "rep_1", legacyStatus: "Untouched Lead", createdAt: ago(500) } as never);
    // Same number as C1: listed once.
    t.crm.addLead({ id: "C4", phone: "9100000012", lastName: "ColdTwin", company: "B", ownerId: "rep_1", legacyStatus: "Not Reachable", createdAt: ago(310), lastActivityAt: ago(130) } as never);
    // An old cold lead of a person whose other lead (W1, same number) is live in Needs action: not in the Cold backlog.
    t.crm.addLead({ id: "C5", phone: "9100000011", lastName: "WarmTwin", company: "A", ownerId: "rep_1", legacyStatus: "Follow-up", createdAt: ago(400), lastActivityAt: ago(300) } as never);
    const mgr = await t.login("mgr_1");
    const ids = async (gate: string) => ((await t.app.inject({ method: "GET", url: `/api/leads?gate=${gate}`, cookies: mgr })).json().items as Array<{ id: string }>).map((i) => i.id).sort();
    expect(await ids("action")).toEqual(["U1", "W1", "W2"]);
    const cold = (await t.app.inject({ method: "GET", url: "/api/leads?gate=cold", cookies: mgr })).json().items as Array<{ id: string; action: { cold?: boolean } }>;
    // C1 and C4 share a number: one of them is listed.
    expect(cold).toHaveLength(3);
    expect(cold.map((i) => i.id)).toEqual(expect.arrayContaining(["C2", "C3"]));
    expect(cold.filter((i) => i.id === "C1" || i.id === "C4")).toHaveLength(1);
    expect(cold.every((i) => i.action.cold === true)).toBe(true);
    const counts = (await t.app.inject({ method: "GET", url: "/api/leads?counts=1", cookies: mgr })).json().counts;
    expect(counts).toMatchObject({ action: 3, cold: 3 });
    // A date range does not change either count (both tabs clear the range when opened).
    const ranged = (await t.app.inject({ method: "GET", url: `/api/leads?counts=1&from=${day(5)}&to=${day(0)}`, cookies: mgr })).json().counts;
    expect(ranged).toMatchObject({ action: 3, cold: 3 });
    // Follow-up due (Today, owner workload) never lists a cold lead.
    const due = ((await t.app.inject({ method: "GET", url: "/api/leads?followup=due", cookies: mgr })).json().items as Array<{ id: string }>).map((i) => i.id);
    expect(due.some((id) => id.startsWith("C"))).toBe(false);
  });
});

describe("Needs action tab", () => {
  it("lists Untouched, Not Reachable (2+ days) and Follow-up (7+ days) leads, oldest first, own leads only for reps", async () => {
    const t = setup();
    const now = t.deps.clock.now().getTime();
    const ago = (d: number) => new Date(now - d * 86_400_000).toISOString();
    t.crm.addLead({ id: "A1", phone: "9100000001", lastName: "Fresh", company: "A", ownerId: "rep_1", legacyStatus: "Untouched Lead", createdAt: ago(0.1) } as never);
    t.crm.addLead({ id: "A2", phone: "9100000002", lastName: "Old", company: "B", ownerId: "rep_1", legacyStatus: "Untouched Lead", createdAt: ago(5) } as never);
    t.crm.addLead({ id: "A3", phone: "9100000003", lastName: "Cnr", company: "C", ownerId: "rep_1", legacyStatus: "Not Reachable", createdAt: ago(20), lastActivityAt: ago(3) } as never);
    t.crm.addLead({ id: "A4", phone: "9100000004", lastName: "CnrRecent", company: "D", ownerId: "rep_1", legacyStatus: "Not Reachable", createdAt: ago(20), lastActivityAt: ago(1) } as never);
    t.crm.addLead({ id: "A5", phone: "9100000005", lastName: "Fu", company: "E", ownerId: "rep_2", legacyStatus: "Follow-up", createdAt: ago(30), lastActivityAt: ago(10) } as never);
    t.crm.addLead({ id: "A6", phone: "9100000006", lastName: "FuRecent", company: "F", ownerId: "rep_2", legacyStatus: "Follow-up", createdAt: ago(30), lastActivityAt: ago(4) } as never);
    const mgr = await t.login("mgr_1");
    const list = (await t.app.inject({ method: "GET", url: "/api/leads?gate=action", cookies: mgr })).json();
    expect(list.items.map((i: { id: string }) => i.id)).toEqual(["A1", "A3", "A2", "A5"]); // newest first by default
    expect((await t.app.inject({ method: "GET", url: "/api/leads?gate=action&sort=longwait", cookies: mgr })).json().items.map((i: { id: string }) => i.id)).toEqual(["A5", "A2", "A3", "A1"]);
    expect(list.items.find((i: { id: string }) => i.id === "A2").action).toMatchObject({ kind: "untouched", days: 5, urgent: true });
    expect(list.items.find((i: { id: string }) => i.id === "A1").action.urgent).toBe(false);
    expect((await t.app.inject({ method: "GET", url: "/api/leads?counts=1", cookies: mgr })).json().counts.action).toBe(4);
    const rep = await t.login("rep_1");
    expect((await t.app.inject({ method: "GET", url: "/api/leads?gate=action", cookies: rep })).json().items.map((i: { id: string }) => i.id)).toEqual(["A1", "A3", "A2"]);
    expect((await t.app.inject({ method: "GET", url: "/api/leads?counts=1", cookies: rep })).json().counts.action).toBe(3);
  });

  it("call list: ready first, then not researched, then held; junk, duplicate and no-phone leads left out; one entry per phone number", async () => {
    const t = setup();
    const now = t.deps.clock.now().getTime();
    const ago = (d: number) => new Date(now - d * 86_400_000).toISOString();
    const add = (id: string, d: number, phone?: string) =>
      t.crm.addLead({ id, lastName: id, company: "Co " + id, ownerId: "rep_1", legacyStatus: "Untouched Lead", createdAt: ago(d), ...(phone ? { phone } : {}) } as never);
    add("B1", 3, "+91 90000 00001"); add("B2", 5, "9000000002"); add("B3", 2, "9000000003"); add("B4", 1, "9000000004"); add("B5", 1);
    add("B6", 0.5, "919000000001"); // same number as B1, newer
    const gateOf = (outcome: string, reasons: string[]) => ({ outcome, reasons, dm: "decision_maker", dmSource: "research", preScore: 70, priority: "P2", matchedSignals: [], failedGates: [], basis: "research", evaluatedAt: ago(0), gateVersion: "x" });
    for (const [id, outcome, reasons] of [["B2", "pass", []], ["B3", "hold", ["pre_score_below_min"]], ["B4", "hold", ["junk_lead"]]] as const) {
      const { record } = await t.deps.stores.research.create({ zohoLeadId: id, requestKey: `research:${id}:x`, reason: "backfill", day: "2026-03-02", status: "requested" });
      await t.deps.stores.research.complete(record.id, { status: "done", gate: gateOf(outcome, [...reasons]) as never, data: undefined as never });
    }
    const mgr = await t.login("mgr_1");
    const items = (await t.app.inject({ method: "GET", url: "/api/leads?gate=action", cookies: mgr })).json().items as Array<{ id: string; sameNumber: number }>;
    // B2 ready; B6 (not researched, the newer of the two with that number); B3 held. B4 junk and B5 (no phone) are not call-list leads.
    expect(items.map((i) => i.id)).toEqual(["B2", "B6", "B3"]);
    expect(items.find((i) => i.id === "B6")!.sameNumber).toBe(1);
    expect(items.find((i) => i.id === "B2")!.sameNumber).toBe(0);
    // The count is people (phone numbers), the same as the list.
    expect((await t.app.inject({ method: "GET", url: "/api/leads?counts=1", cookies: mgr })).json().counts.action).toBe(3);
    // Longest wait first keeps the ready-first grouping.
    expect((await t.app.inject({ method: "GET", url: "/api/leads?gate=action&sort=longwait", cookies: mgr })).json().items.map((i: { id: string }) => i.id)).toEqual(["B2", "B6", "B3"]);
  });
});

describe("lead card: form and last contact", () => {
  it("GET /leads/:id carries the parsed form and the latest contact time", async () => {
    const t = setup();
    const last = new Date(t.deps.clock.now().getTime() - 2 * 86_400_000).toISOString();
    t.crm.addLead({ id: "F1", lastName: "Form", company: "F", ownerId: "rep_1", servicesRequired: "India CFO Services", description: "Service: India CFO Services", createdAt: "2026-11-10T04:30:00.000Z", lastActivityAt: last } as never);
    const mgr = await t.login("mgr_1");
    const r = (await t.app.inject({ method: "GET", url: "/api/leads/F1", cookies: mgr })).json();
    expect(r.lead.form.services).toContain("cfo");
    expect(r.lead.lastActivityAt).toBe(last);
    const none = (await t.app.inject({ method: "GET", url: "/api/leads/D1", cookies: mgr })).json();
    expect(none.lead.form.services).toEqual([]);
  });
});
