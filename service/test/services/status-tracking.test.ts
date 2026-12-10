import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { CALL_SUMMARY_VERSION, MIRROR_STATE_KEY, leadMirrorSync } from "../../src/services/lead-mirror.js";
import { needsAction } from "../../src/core/needs-action.js";
import { defaultAllocConfig, migrateAllocConfig, type Assignment } from "../../src/core/allocation.js";
import { allocationSweep, loadAll, saveConfig } from "../../src/services/allocation.js";

const BASE = Date.parse("2026-03-01T00:00:00Z");
type Calls = Record<string, { count: number; first: string | null; last: string | null; lastBy?: string; missed?: { count: number; last: string }; changedAt?: string }>;

function setup() {
  const t = setupEnrichment({});
  const calls: Calls = {};
  const changed: Array<{ recordId: string; modifiedAt: string }> = [];
  const crm = t.deps.crm as unknown as Record<string, unknown>;
  crm.callSummary = async (ids?: string[]) => Object.fromEntries(Object.entries(calls).filter(([id]) => !ids || ids.includes(id)));
  crm.callsChangedAfter = async (after: string) => ({ items: changed.filter((c) => c.modifiedAt > after), nextCursor: null });
  const lead = (id: string, over: Record<string, unknown> = {}) =>
    t.crm.addLead({ id, lastName: `Last ${id}`, firstName: "Fi", company: `Co ${id}`, createdAt: new Date(BASE).toISOString(), modifiedAt: "2026-02-01T00:00:00.000Z", ...over } as never);
  const copy = async (id: string) => (await t.deps.stores.leadMirror!.query({ ids: [id], limit: 1 })).items[0];
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const login = async (userId: string) => {
    const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
    return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  };
  return { ...t, calls, changed, lead, copy, app, login };
}

describe("lead status tracking", () => {
  it("logs each Zoho status change the sync sees (once), with from, to, time and owner", async () => {
    const t = setup();
    t.lead("A", { rawStatus: "Untouched Lead", ownerId: "rep_1" });
    await leadMirrorSync(t.deps); // first load: the baseline, nothing logged
    t.clock.advance(60_000);
    await leadMirrorSync(t.deps);
    expect(await t.deps.stores.statusLog!.forLead("A")).toEqual([]);
    const at = new Date(t.clock.now().getTime() + 30_000).toISOString();
    t.crm.leads.set("A", { ...t.crm.leads.get("A")!, rawStatus: "Contacted", modifiedAt: at } as never);
    t.clock.advance(60_000);
    await leadMirrorSync(t.deps);
    t.clock.advance(60_000);
    await leadMirrorSync(t.deps); // the overlap re-reads the same change: still one row
    const log = await t.deps.stores.statusLog!.forLead("A");
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ from: "Untouched Lead", to: "Contacted", changedAt: at, ownerId: "rep_1", leadName: "Fi Last A" });
  });

  it("copies Zoho calls per lead and keeps them when the lead itself is re-read", async () => {
    const t = setup();
    t.lead("C", { rawStatus: "Untouched Lead" });
    t.calls.C = { count: 2, first: "2026-03-02T05:00:00.000Z", last: "2026-03-03T05:00:00.000Z", lastBy: "rep_1" };
    await leadMirrorSync(t.deps);
    t.clock.advance(60_000);
    await leadMirrorSync(t.deps); // first call pass reads every call
    expect((await t.copy("C"))?.zohoCalls).toMatchObject({ count: 2, last: "2026-03-03T05:00:00.000Z" });
    t.crm.leads.set("C", { ...t.crm.leads.get("C")!, company: "Renamed", modifiedAt: t.clock.now().toISOString() } as never);
    t.clock.advance(60_000);
    await leadMirrorSync(t.deps);
    expect((await t.copy("C"))).toMatchObject({ company: "Renamed", zohoCalls: { count: 2 } });
  });

  it("a new missed call alone updates the copy (nothing else about the calls changed)", async () => {
    const t = setup();
    t.lead("M", { rawStatus: "Untouched Lead" });
    await leadMirrorSync(t.deps);
    t.clock.advance(60_000);
    await leadMirrorSync(t.deps);
    expect((await t.copy("M"))?.zohoCalls).toEqual({ count: 0, first: null, last: null });
    t.calls.M = { count: 0, first: null, last: null, missed: { count: 1, last: "2026-03-01T06:00:00.000Z" } };
    t.changed.push({ recordId: "M", modifiedAt: t.clock.now().toISOString() });
    t.clock.advance(60_000);
    await leadMirrorSync(t.deps);
    expect((await t.copy("M"))?.zohoCalls).toMatchObject({ count: 0, missed: { count: 1, last: "2026-03-01T06:00:00.000Z" } });
  });

  it("copies made under older call rules are all re-read on the next pass, not a day later", async () => {
    const t = setup();
    t.lead("V", { rawStatus: "Not Reachable" });
    t.calls.V = { count: 1, first: "2026-02-20T05:00:00.000Z", last: "2026-02-20T05:00:00.000Z" };
    await leadMirrorSync(t.deps);
    t.clock.advance(60_000);
    await leadMirrorSync(t.deps);
    const state = JSON.parse((await t.deps.stores.kv.get(MIRROR_STATE_KEY))!);
    expect(state.callSummaryVersion).toBe(CALL_SUMMARY_VERSION);
    // A copy made before the rules changed (e.g. a missed call counted as a call made); no call changed in Zoho since.
    t.calls.V = { count: 0, first: null, last: null, missed: { count: 1, last: "2026-02-20T05:00:00.000Z" }, changedAt: "2026-02-20T05:00:00.000Z" };
    await t.deps.stores.kv.set(MIRROR_STATE_KEY, JSON.stringify({ ...state, callSummaryVersion: CALL_SUMMARY_VERSION - 1 }));
    t.clock.advance(60_000);
    await leadMirrorSync(t.deps);
    expect((await t.copy("V"))?.zohoCalls).toEqual(t.calls.V);
    expect(JSON.parse((await t.deps.stores.kv.get(MIRROR_STATE_KEY))!).callSummaryVersion).toBe(CALL_SUMMARY_VERSION);
  });

  it("a called lead still marked Untouched needs a status update, not a first call", () => {
    const now = new Date("2026-03-10T06:00:00Z");
    const l = { status: "Untouched Lead", createdAt: "2026-03-01T00:00:00Z" };
    expect(needsAction(l, now)?.kind).toBe("untouched");
    expect(needsAction({ ...l, calledAt: "2026-03-08T05:00:00Z" }, now)).toMatchObject({ kind: "update_status", days: 2, urgent: false });
  });

  it("the allocation timer never moves a lead that was called from a phone and logged in Zoho", async () => {
    const t = setup();
    t.lead("Z", { rawStatus: "Untouched Lead", createdAt: "2026-03-01T04:00:00.000Z" });
    t.calls.Z = { count: 1, first: "2026-03-01T04:20:00.000Z", last: "2026-03-01T04:20:00.000Z" };
    await leadMirrorSync(t.deps);
    t.clock.advance(60_000);
    await leadMirrorSync(t.deps);
    await saveConfig(t.deps, { ...defaultAllocConfig(), enabled: true });
    const due = "2026-03-01T05:00:00.000Z";
    const a: Assignment = { leadId: "Z", leadName: "Z", tier: "A", leadType: "meta", rowId: "a_meta", rep: "prateek", createdAt: "2026-03-01T04:00:00.000Z", assignedAt: "2026-03-01T04:00:00.000Z",
      slaDueAt: due, reassignAt: due, missedBy: [], warned: {}, overrides: 0, log: [{ at: "2026-03-01T04:00:00.000Z", kind: "assigned", rep: "prateek", rowId: "a_meta" }], calls: [] };
    await t.deps.stores.kv.set("alloc:assignments", JSON.stringify({ Z: a }));
    await allocationSweep(t.deps);
    const z = (await loadAll(t.deps)).Z!;
    expect(z.rep).toBe("prateek");
    expect(z.firstCallAt).toBe("2026-03-01T04:20:00.000Z");
    expect(z.log.some((e) => e.kind === "miss")).toBe(false);
    expect(z.calls.at(-1)).toMatchObject({ source: "zoho" });
  });

  it("status changes report and the 'Called, still Untouched' workload count (managers)", async () => {
    const t = setup();
    t.lead("U1", { rawStatus: "Untouched Lead", ownerId: "rep_1" });
    t.lead("U2", { rawStatus: "Untouched Lead", ownerId: "rep_1" });
    t.calls.U1 = { count: 1, first: "2026-03-02T05:00:00.000Z", last: "2026-03-02T05:00:00.000Z" };
    await leadMirrorSync(t.deps);
    t.clock.advance(60_000);
    await leadMirrorSync(t.deps);
    t.crm.leads.set("U2", { ...t.crm.leads.get("U2")!, rawStatus: "Contacted", modifiedAt: t.clock.now().toISOString() } as never);
    t.clock.advance(60_000);
    await leadMirrorSync(t.deps);
    const mgr = await t.login("mgr_1");
    expect((await t.app.inject({ method: "GET", url: "/api/status-changes?days=7", cookies: await t.login("rep_1") })).statusCode).toBe(403);
    const sc = (await t.app.inject({ method: "GET", url: "/api/status-changes?days=7", cookies: mgr })).json();
    expect(sc).toMatchObject({ available: true, total: 1, byStatus: [{ status: "Contacted", n: 1 }] });
    expect(sc.recent[0]).toMatchObject({ leadId: "U2", from: "Untouched Lead", to: "Contacted" });
    const w = (await t.app.inject({ method: "GET", url: "/api/owner-workload?fresh=1", cookies: mgr })).json();
    expect(w.rows.find((r: { owner: string }) => r.owner === "rep_1")).toMatchObject({ untouched: 1, calledUntouched: 1 });
    // the Leads list: the called one is "update status", and called=1 lists just it
    const list = (await t.app.inject({ method: "GET", url: "/api/leads?gate=&called=1", cookies: mgr })).json();
    expect(list.items.map((i: { id: string }) => i.id)).toEqual(["U1"]);
    expect(list.items[0].action.kind).toBe("update_status");
  });

  it("a closed status with 'Follow-up due' answers at once (never matches)", async () => {
    const t = setup();
    t.lead("D", { rawStatus: "Dead Lead" });
    const mgr = await t.login("mgr_1");
    const r = (await t.app.inject({ method: "GET", url: "/api/leads?gate=&status=Dead%20Lead&followup=due", cookies: mgr })).json();
    expect(r).toEqual({ items: [], nextCursor: null });
    const c = (await t.app.inject({ method: "GET", url: "/api/leads?counts=1&status=Dead%20Lead&followup=due", cookies: mgr })).json();
    expect(c).toMatchObject({ capped: false, counts: { all: 0 } });
  });

  it("rows a manager edited at plan 2 are kept when upgrading to plan 3", () => {
    const d = defaultAllocConfig();
    const edited = { ...d, planVersion: 2, rows: d.rows.map((r) => (r.id === "a_meta" ? { ...r, reps: ["ravi"], firstCallMin: 7 } : r.id === "c_linkedin" ? { ...r, reps: ["sadhana", "amit", "ravi"] } : r)) };
    const { cfg, changed } = migrateAllocConfig(edited);
    expect(changed).toBe(true);
    expect(cfg.planVersion).toBe(3);
    expect(cfg.rows.find((r) => r.id === "a_meta")).toMatchObject({ reps: ["ravi"], firstCallMin: 7 });
    expect(cfg.rows.find((r) => r.id === "c_linkedin")!.reps).toEqual(["sadhana", "amit", "sadhana", "ravi"]);
  });
});
