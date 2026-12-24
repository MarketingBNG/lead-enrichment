import { describe, expect, it, vi } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { OverlayCrm } from "../../src/adapters/overlay/index.js";
import type { GateResult } from "../../src/core/gate.js";
import type { Deps } from "../../src/deps.js";
import { convertedMirrorCheck, leadMirrorSync, mirrorReady, readMirrorState } from "../../src/services/lead-mirror.js";

const HOUR = 3_600_000;
const BASE = Date.parse("2026-03-01T00:00:00Z");
const gate = (outcome: "pass" | "hold", priority: "P1" | "P2" | "P3", extra: Partial<GateResult> = {}): GateResult => ({
  outcome, reasons: outcome === "hold" ? ["company_not_found"] : [], dm: "decision_maker", dmSource: "title", preScore: 50, priority,
  matchedSignals: [], failedGates: [], basis: "research", evaluatedAt: "2026-02-20T00:00:00Z", gateVersion: "x", ...extra,
});

function setup(opts: { mirror?: Record<string, unknown> } = {}) {
  const t = setupEnrichment({ config: { enrichment: { leadMirror: { ...opts.mirror } } } });
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const login = async (userId: string) => {
    const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
    return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  };
  const lead = (id: string, over: Record<string, unknown> = {}) =>
    t.crm.addLead({ id, lastName: `Last ${id}`, firstName: "Fi", company: `Co ${id}`, createdAt: new Date(BASE).toISOString(), modifiedAt: "2026-01-01T00:00:00.000Z", ...over } as never);
  const mirrorIds = async () => (await t.deps.stores.leadMirror!.query({ limit: 1000 })).items.map((l) => l.id).sort();
  return { ...t, app, login, lead, mirrorIds };
}

describe("lead mirror sync", () => {
  it("first run loads every lead in windows (ties and a window on one second do not loop) and only then is the mirror ready", async () => {
    const t = setup({ mirror: { pageSize: 2, windowPages: 2 } });
    expect(await mirrorReady(t.deps)).toBe(false);
    for (let i = 1; i <= 9; i++) t.lead(`L${i}`, { createdAt: new Date(BASE + (i >= 4 && i <= 6 ? 4 : i) * 86_400_000).toISOString() });
    const r = await leadMirrorSync(t.deps);
    expect(r).toMatchObject({ mode: "initial", reconciled: false });
    expect(await t.mirrorIds()).toEqual(["L1", "L2", "L3", "L4", "L5", "L6", "L7", "L8", "L9"]);
    expect(await mirrorReady(t.deps)).toBe(true);
    const s = await readMirrorState(t.deps);
    expect(s.fullLoadCompletedAt).toBeTruthy();
    expect(s.loadAfter).toBeUndefined();
    // a whole window on one second terminates (leads beyond the window on that second are caught by Modified_Time / the nightly pass)
    const u = setup({ mirror: { pageSize: 2, windowPages: 2 } });
    for (let i = 1; i <= 9; i++) u.lead(`S${i}`);
    await leadMirrorSync(u.deps);
    expect((await u.mirrorIds()).length).toBeGreaterThanOrEqual(4);
  });

  it("leads on one second beyond a window cannot be read: the copy is flagged incomplete and the page stays on Zoho until a full pass can read them", async () => {
    const t = setup({ mirror: { pageSize: 2, windowPages: 2 } });
    for (let i = 1; i <= 9; i++) t.lead(`S${i}`); // nine leads created on the same second: the first pass reads four of them
    await leadMirrorSync(t.deps);
    expect(await t.mirrorIds()).toEqual(["S1", "S2", "S3", "S4"]);
    // S9 is edited in Zoho: the Modified_Time sync brings it in, but the Created_Time pass can never reach it
    t.clock.advance(5 * 60_000);
    t.crm.leads.set("S9", { ...t.crm.leads.get("S9")!, modifiedAt: t.clock.now().toISOString() });
    await leadMirrorSync(t.deps);
    expect(await t.mirrorIds()).toEqual(["S1", "S2", "S3", "S4", "S9"]);
    expect(await mirrorReady(t.deps)).toBe(false); // the first load already skipped leads: not usable
    expect((await readMirrorState(t.deps)).incomplete).toMatch(/share one second/);
    // while flagged, a full pass is tried again after the retry wait (not at every tick), and keeps the page on Zoho
    t.clock.advance(65 * 60_000);
    const r = await leadMirrorSync(t.deps);
    expect(r).toMatchObject({ reconciled: true, deleted: 0 });
    expect(await t.mirrorIds()).toEqual(["S1", "S2", "S3", "S4", "S9"]);
    expect((await readMirrorState(t.deps)).lastError).toMatch(/share one second/);
    expect(await mirrorReady(t.deps)).toBe(false);
    expect(t.log.lines.some((l) => l.level === "error" && /share one second/.test(l.msg ?? ""))).toBe(true);
    // once Zoho no longer has that many leads on one second, a full pass clears the flag and the page uses the copy
    for (const id of ["S5", "S6", "S7", "S8", "S9"]) t.crm.leads.delete(id);
    t.clock.advance(65 * 60_000);
    await leadMirrorSync(t.deps);
    expect((await readMirrorState(t.deps)).incomplete).toBeUndefined();
    expect(await mirrorReady(t.deps)).toBe(true);
    expect(await t.mirrorIds()).toEqual(["S1", "S2", "S3", "S4"]); // S9 was confirmed deleted in Zoho
  });

  it("a Modified_Time window on one second that cannot be read flags the copy until the next full pass repairs it", async () => {
    const t = setup({ mirror: { pageSize: 2, windowPages: 2 } });
    t.lead("A");
    await leadMirrorSync(t.deps);
    expect(await mirrorReady(t.deps)).toBe(true);
    t.clock.advance(5 * 60_000);
    const when = t.clock.now().toISOString();
    for (let i = 1; i <= 9; i++) t.lead(`M${i}`, { modifiedAt: when }); // a mass update: nine leads modified on one second
    await leadMirrorSync(t.deps);
    expect((await readMirrorState(t.deps)).incomplete).toBeTruthy();
    expect(await mirrorReady(t.deps)).toBe(false);
  });

  it("not ready while the first load is running or failed: a failed load keeps the page on Zoho and is resumed", async () => {
    const t = setup({ mirror: { pageSize: 2, windowPages: 1 } });
    for (let i = 1; i <= 6; i++) t.lead(`L${i}`, { createdAt: new Date(BASE + i * 86_400_000).toISOString() });
    let calls = 0;
    const real = t.crm.listLeads.bind(t.crm);
    t.crm.listLeads = async (o) => { if (++calls === 3) throw new Error("zoho down"); return real(o); };
    await expect(leadMirrorSync(t.deps)).rejects.toThrow("zoho down");
    expect(await mirrorReady(t.deps)).toBe(false);
    const mid = await readMirrorState(t.deps);
    expect(mid.loadAfter).toBeTruthy();
    expect(mid.lastError).toMatch(/zoho down/);
    expect((await t.mirrorIds()).length).toBeGreaterThan(0);
    expect((await leadMirrorSync(t.deps)).mode).toBe("initial"); // resumes
    expect(await t.mirrorIds()).toHaveLength(6);
    expect(await mirrorReady(t.deps)).toBe(true);
    expect((await readMirrorState(t.deps)).lastError).toBeUndefined();
  });

  it("incremental sync copies only leads created or modified since the last pass (new lead, edited lead)", async () => {
    const t = setup();
    t.lead("A"); t.lead("B");
    await leadMirrorSync(t.deps);
    t.clock.advance(5 * 60_000);
    t.lead("C", { modifiedAt: t.clock.now().toISOString() });
    t.crm.leads.set("A", { ...t.crm.leads.get("A")!, company: "Renamed", modifiedAt: t.clock.now().toISOString() });
    const r = await leadMirrorSync(t.deps);
    expect(r).toMatchObject({ mode: "incremental", read: 2, reconciled: false });
    expect(await t.mirrorIds()).toEqual(["A", "B", "C"]);
    expect((await t.deps.stores.leadMirror!.query({ limit: 5, ids: ["A"] })).items[0]!.company).toBe("Renamed");
    // nothing changed since: only the newest changes inside the 5-minute overlap are read again (idempotent), never the old leads
    t.clock.advance(5 * 60_000);
    expect((await leadMirrorSync(t.deps)).read).toBe(2);
    expect(await t.mirrorIds()).toEqual(["A", "B", "C"]);
    t.clock.advance(5 * 60_000);
    t.lead("D", { modifiedAt: t.clock.now().toISOString() });
    expect((await leadMirrorSync(t.deps)).read).toBe(1); // only D: A and C were copied two reads ago (after a big load this re-read hundreds of leads at every tick)
    t.clock.advance(5 * 60_000);
    expect((await leadMirrorSync(t.deps)).read).toBe(1); // the cursor moved on: only D is inside the overlap now
  });

  it("the daily full pass removes leads deleted in Zoho, but never mass-deletes", async () => {
    const t = setup();
    for (const id of ["A", "B", "C"]) t.lead(id);
    await leadMirrorSync(t.deps);
    t.crm.leads.delete("B");
    t.clock.advance(30 * 60_000);
    expect(await leadMirrorSync(t.deps)).toMatchObject({ reconciled: false, deleted: 0 });
    expect(await t.mirrorIds()).toEqual(["A", "B", "C"]);
    t.clock.advance(24 * HOUR);
    expect(await leadMirrorSync(t.deps)).toMatchObject({ reconciled: true, deleted: 1 });
    expect(await t.mirrorIds()).toEqual(["A", "C"]);
    // not due again until the next day
    t.clock.advance(HOUR);
    expect(await leadMirrorSync(t.deps)).toMatchObject({ reconciled: false });

    // Zoho returns nothing (outage / permissions): the copy is not wiped
    const u = setup();
    for (let i = 1; i <= 100; i++) u.lead(`X${i}`);
    await leadMirrorSync(u.deps);
    u.crm.leads.clear();
    u.clock.advance(25 * HOUR);
    const r = await leadMirrorSync(u.deps);
    expect(r.deleted).toBe(0);
    expect(await u.mirrorIds()).toHaveLength(100);
    expect((await readMirrorState(u.deps)).lastError).toMatch(/skipped removing 100 of 100/);
  });

  it("the first full pass runs about an hour after the first load, not a day later", async () => {
    const t = setup();
    t.lead("A"); t.lead("B");
    await leadMirrorSync(t.deps);
    t.clock.advance(30 * 60_000);
    expect(await leadMirrorSync(t.deps)).toMatchObject({ reconciled: false });
    t.clock.advance(31 * 60_000);
    expect(await leadMirrorSync(t.deps)).toMatchObject({ reconciled: true });
    t.clock.advance(HOUR);
    expect(await leadMirrorSync(t.deps)).toMatchObject({ reconciled: false });
  });

  it("a lead the full pass did not see but Zoho still has (asked by id) is kept and refreshed, never deleted", async () => {
    const t = setup();
    for (const id of ["A", "B", "C"]) t.lead(id);
    await leadMirrorSync(t.deps);
    t.crm.leads.set("B", { ...t.crm.leads.get("B")!, company: "Renamed in Zoho", modifiedAt: "2026-01-05T00:00:00.000Z" });
    t.clock.advance(25 * HOUR);
    // the Created_Time pass skips B (a reordered page boundary, or another instance with a different clock, could do that); a read by id still finds it
    const real = t.crm.listLeads.bind(t.crm);
    t.crm.listLeads = async (o) => { const r = await real(o); return o.ids ? r : { ...r, items: r.items.filter((l) => l.id !== "B") }; };
    expect(await leadMirrorSync(t.deps)).toMatchObject({ reconciled: true, deleted: 0 });
    expect(await t.mirrorIds()).toEqual(["A", "B", "C"]);
    expect((await t.deps.stores.leadMirror!.query({ limit: 5, ids: ["B"] })).items[0]!.company).toBe("Renamed in Zoho");
  });

  it("a full pass that fails is retried after the retry wait, not at every tick (it re-reads every lead)", async () => {
    const t = setup();
    t.lead("A");
    await leadMirrorSync(t.deps);
    t.clock.advance(25 * HOUR);
    const real = t.crm.listLeads.bind(t.crm);
    let fullPassReads = 0, fail = true;
    t.crm.listLeads = async (o) => { if (o.order === "created_asc") { fullPassReads++; if (fail) throw new Error("zoho 429"); } return real(o); };
    await expect(leadMirrorSync(t.deps)).rejects.toThrow("zoho 429");
    expect(fullPassReads).toBe(1);
    for (let i = 0; i < 5; i++) { t.clock.advance(5 * 60_000); await leadMirrorSync(t.deps); } // ticks inside the wait: incremental only
    expect(fullPassReads).toBe(1);
    expect(await mirrorReady(t.deps)).toBe(true); // the incremental part kept succeeding
    fail = false;
    t.clock.advance(61 * 60_000);
    expect(await leadMirrorSync(t.deps)).toMatchObject({ reconciled: true });
    expect(fullPassReads).toBe(2);
  });

  it("a lead that moves up while an incremental scan is between pages is not skipped (pages overlap)", async () => {
    const t = setup({ mirror: { pageSize: 20, windowPages: 10 } });
    const N = 45;
    const id = (i: number) => `L${String(i).padStart(2, "0")}`;
    for (let i = 0; i < N; i++) t.lead(id(i), { company: "old" });
    await leadMirrorSync(t.deps);
    t.clock.advance(10 * 60_000);
    const base = t.clock.now().getTime();
    for (let i = 0; i < N; i++) t.crm.leads.set(id(i), { ...t.crm.leads.get(id(i))!, company: "new", modifiedAt: new Date(base + i * 1000).toISOString() });
    // after the first page is read, L00 (already read) is edited again in Zoho: it moves to the end and every later row shifts up by one
    const real = t.crm.listLeads.bind(t.crm);
    let calls = 0;
    t.crm.listLeads = async (o) => {
      const r = await real(o);
      if (++calls === 1) t.crm.leads.set("L00", { ...t.crm.leads.get("L00")!, modifiedAt: new Date(base + 10_000_000).toISOString() });
      return r;
    };
    await leadMirrorSync(t.deps);
    const stored = (await t.deps.stores.leadMirror!.query({ limit: 100 })).items;
    expect(stored.filter((l) => l.company !== "new").map((l) => l.id)).toEqual([]);
  });

  it("two instances syncing at once leave one consistent copy", async () => {
    const t = setup({ mirror: { pageSize: 2, windowPages: 2 } });
    for (let i = 1; i <= 7; i++) t.lead(`L${i}`, { createdAt: new Date(BASE + i * 86_400_000).toISOString() });
    await Promise.all([leadMirrorSync(t.deps), leadMirrorSync(t.deps)]);
    expect(await t.mirrorIds()).toHaveLength(7);
    expect(await mirrorReady(t.deps)).toBe(true);
  });

  it("is off when disabled in config", async () => {
    const t = setup({ mirror: { enabled: false } });
    t.lead("A");
    expect((await leadMirrorSync(t.deps)).mode).toBe("disabled");
    expect(await t.mirrorIds()).toEqual([]);
    expect(await mirrorReady(t.deps)).toBe(false);
  });

  it("falls back to Zoho when the last successful sync is too old", async () => {
    const t = setup();
    t.lead("A");
    await leadMirrorSync(t.deps);
    expect(await mirrorReady(t.deps)).toBe(true);
    t.clock.advance(11 * 60_000);
    expect(await mirrorReady(t.deps)).toBe(false);
    expect(t.log.lines.some((l) => l.level === "warn" && /stale/.test(l.msg ?? ""))).toBe(true);
    await leadMirrorSync(t.deps);
    expect(await mirrorReady(t.deps)).toBe(true);
  });
});

describe("Leads route: mirror vs live Zoho", () => {
  const N = 130;
  async function dataset() {
    const t = setup();
    const statuses = ["Untouched Lead", "Not Reachable", "Dead Lead", undefined];
    for (let i = 0; i < N; i++) {
      const id = `P${String(i).padStart(3, "0")}`;
      t.lead(id, {
        company: i % 9 === 0 ? `Acme Holdings ${i}` : `Co ${id}`, email: `p${i}@${i % 2 ? "gmail.com" : "firm.com"}`,
        ownerId: i % 2 ? "rep_1" : "rep_2", rawStatus: statuses[i % 4], converted: i % 11 === 0,
        createdAt: new Date(BASE - i * 20 * HOUR).toISOString(),
        ...(i % 6 === 0 ? { servicesRequired: "Taxation and accounting" } : {}),
        ...(i % 5 === 0 ? { leadSource: "Ref by AA" } : i % 3 === 0 ? { leadSource: "Meta" } : {}),
      });
      const mk = async (outcome: "pass" | "hold", priority: "P1" | "P2" | "P3", status: "done" | "requested" = "done") => {
        const { record } = await t.deps.stores.research.create({ zohoLeadId: id, requestKey: `k:${id}`, reason: "backfill", day: "2026-02-20", status: "requested" });
        if (status === "done") await t.deps.stores.research.complete(record.id, { status: "done", gate: gate(outcome, priority, { preScore: 100 - i }), data: { sources: [], confidence: "low", triggers: [] } as never });
      };
      if (i % 3 === 0) await mk("pass", i % 2 ? "P1" : "P2");
      else if (i % 5 === 0) await mk("hold", "P3");
      else if (i % 7 === 0) await mk("hold", "P3", "requested");
      if (i % 4 === 0) {
        const r = await t.deps.stores.enrichment.createRequest({ zohoLeadId: id, provider: "apollo", requestKey: `e:${id}`, reason: "backfill", day: "2026-02-20" });
        await t.deps.stores.enrichment.complete(r.record.id, { status: "done", data: { email: "x@y.com", raw: { big: 1 } } });
      }
      // calls: on some Untouched leads (now "Called, still Untouched") and some Not Reachable ones (follow-up due)
      if (i % 8 === 0 || i % 8 === 5) await t.crm.logActivity({ type: "call", channel: "call", timestamp: new Date(BASE - 40 * 86_400_000).toISOString(), linked: { type: "lead", id } } as never);
    }
    const off: Deps = { ...t.deps, config: { ...t.config, enrichment: { ...t.config.enrichment, leadMirror: { ...t.config.enrichment.leadMirror, enabled: false } } } };
    const liveApp = buildServer(off, { dispatcher: t.dispatcher, services: {} as HttpServices });
    const mgr = await t.login("mgr_1");
    const get = async (app: typeof t.app, qs: string) => (await app.inject({ method: "GET", url: `/api/leads${qs}`, cookies: mgr })).json();
    /** Every page followed to the end: [ids, first page body]. */
    const all = async (app: typeof t.app, qs: string) => {
      const ids: string[] = [];
      let cursor: string | null = null, first: unknown;
      for (let i = 0; i < 20; i++) {
        const b = await get(app, `${qs}${cursor ? `${qs.includes("?") ? "&" : "?"}cursor=${encodeURIComponent(cursor)}` : ""}`);
        first ??= b;
        ids.push(...b.items.map((x: { id: string }) => x.id));
        cursor = b.nextCursor;
        if (!cursor) break;
      }
      return { ids, first };
    };
    return { ...t, liveApp, mgr, get, all, mirrorApp: t.app };
  }

  it("lists give the same leads in the same order for every filter, sort and tab", async () => {
    const t = await dataset();
    await leadMirrorSync(t.deps);
    t.crm.hideConverted = true; // live Zoho hides converted leads; the mirror holds them but the Leads page must hide them too
    const queries = [
      "", "?sort=oldest", "?search=acme", "?search=P01", "?search=GMAIL", "?status=Not%20Reachable", "?owner=rep_1", "?from=2026-01-10&to=2026-01-20",
      "?gate=pass", "?gate=hold", "?gate=none", "?gate=stale", "?gate=pending", "?gate=todo", "?gate=review", "?tier=A", "?tier=B&gate=pass", "?tier=C",
      "?enriched=yes", "?enriched=no", "?service=tax_accounting", "?source=referral", "?source=meta&owner=rep_2", "?followup=due", "?called=1", "?status=Untouched%20Lead&called=1",
      "?sort=tier", "?sort=score", "?sort=timer", "?gate=pass&sort=oldest", "?enriched=no&gate=none&from=2026-01-01",
    ];
    for (const qs of queries) {
      const live = await t.all(t.liveApp, qs);
      const mirror = await t.all(t.mirrorApp, qs);
      expect(mirror.ids, qs).toEqual(live.ids);
    }
    // sanity: the filters above are not all empty
    // called leads: Not Reachable ones are "follow-up due"; Untouched ones are "Called, still Untouched" instead
    expect((await t.all(t.mirrorApp, "?followup=due")).ids.length).toBeGreaterThan(0);
    expect((await t.all(t.mirrorApp, "?called=1")).ids.length).toBeGreaterThan(0);
    expect((await t.all(t.mirrorApp, "?gate=pass")).ids.length).toBeGreaterThan(0);
    expect((await t.all(t.mirrorApp, "?search=acme")).ids.length).toBeGreaterThan(5);
    // whole first-page rows are identical too (research summary, form, follow-up, owner, assignment...)
    for (const qs of ["", "?gate=pass", "?enriched=yes", "?service=tax_accounting"]) {
      expect((await t.all(t.mirrorApp, qs)).first, qs).toEqual((await t.all(t.liveApp, qs)).first);
    }
  });

  it("tab counts are identical for the same filters", async () => {
    const t = await dataset();
    await leadMirrorSync(t.deps);
    t.crm.hideConverted = true; // live Zoho hides converted leads; the mirror holds them but the Leads page must hide them too
    for (const qs of ["", "&from=2026-01-10&to=2026-02-20", "&owner=rep_1", "&search=acme", "&status=Not%20Reachable", "&service=tax_accounting",
      "&source=referral", "&tier=A", "&enriched=yes", "&enriched=no", "&followup=due", "&gate=pass"]) {
      const live = await t.get(t.liveApp, `?counts=1${qs}`);
      const mirror = await t.get(t.mirrorApp, `?counts=1${qs}`);
      expect(mirror, qs).toEqual(live);
    }
    const c = (await t.get(t.mirrorApp, "?counts=1")).counts;
    expect(c.all).toBe(N - Math.ceil(N / 11)); // converted leads (every 11th) are hidden
    expect(c.pass + c.hold + c.pending + c.none).toBeGreaterThan(0);
  });

  it("the mirror path never reads leads from Zoho; before the first load, or with the mirror off, it does", async () => {
    const t = await dataset();
    const read = () => t.crm.callsTo("listLeads").length;
    const b0 = read();
    expect((await t.get(t.mirrorApp, "")).items).toHaveLength(50); // first load not done: live Zoho
    expect(read()).toBeGreaterThan(b0);
    await leadMirrorSync(t.deps);
    const b1 = read();
    await t.get(t.mirrorApp, "");
    await t.get(t.mirrorApp, "?counts=1");
    await t.get(t.mirrorApp, "?gate=pass");
    await t.get(t.mirrorApp, "?enriched=yes");
    expect(read()).toBe(b1);
    await t.get(t.liveApp, "");
    expect(read()).toBeGreaterThan(b1);
  });

  it("counts every matching lead: no 10,000-lead cap", async () => {
    const t = setup();
    const many = Array.from({ length: 12_000 }, (_, i) => ({ id: `M${i}`, lastName: "x", company: "c", source: "legacy", status: null, salesOsManaged: false, converted: false,
      consent: { emailOptOut: false, whatsappConsent: false }, modifiedAt: "2026-01-01T00:00:00.000Z", createdAt: new Date(BASE - i * 1000).toISOString() }));
    await t.deps.stores.leadMirror!.upsertMany(many as never, t.clock.now().toISOString());
    await t.deps.stores.kv.set("leadMirror:state", JSON.stringify({ fullLoadCompletedAt: t.clock.now().toISOString(), lastSyncAt: t.clock.now().toISOString() }));
    const mgr = await t.login("mgr_1");
    const r = (await t.app.inject({ method: "GET", url: "/api/leads?counts=1", cookies: mgr })).json();
    expect(r).toMatchObject({ counts: { all: 12_000, none: 12_000 }, capped: false });
  });

  it("overlay: local patches are applied when reading, the mirror keeps Zoho's own values, and local-only leads stay unlisted", async () => {
    const t = setup();
    const overlay = new OverlayCrm({ inner: t.crm, store: t.deps.stores.overlay!, clock: t.clock, ids: t.deps.ids, policy: t.config.policy });
    const deps: Deps = { ...t.deps, crm: overlay };
    const app = buildServer(deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
    const mgr = { [SESSION_COOKIE]: (await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId: "mgr_1" } })).cookies.find((c) => c.name === SESSION_COOKIE)!.value };
    t.lead("A", { company: "Zoho name" }); t.lead("B");
    await leadMirrorSync(deps);
    // a local change that never touches Zoho's Modified_Time: lead A converted locally, B renamed
    await overlay.updateLead("A", { converted: true });
    await overlay.updateLead("B", { company: "Local name" });
    const local = await overlay.createLead({ lastName: "Only", company: "Local only", source: "manual", status: null, salesOsManaged: true, converted: false, consent: { emailOptOut: false, whatsappConsent: false } } as never);
    const before = t.crm.callsTo("listLeads").length;
    const body = (await app.inject({ method: "GET", url: "/api/leads", cookies: mgr })).json();
    expect(t.crm.callsTo("listLeads").length).toBe(before);
    const row = (id: string) => body.items.find((x: { id: string }) => x.id === id);
    expect(row("A")).toMatchObject({ converted: true, closedInZoho: true });
    expect(row("B").company).toBe("Local name");
    expect(body.items.some((x: { id: string }) => x.id === local.id)).toBe(false); // same as the live listing: local-only leads are not listed
    // the stored copy is Zoho's, unpatched
    const stored = (await deps.stores.leadMirror!.query({ limit: 5, ids: ["A", "B"] })).items;
    expect(stored.find((l) => l.id === "A")!.converted).toBe(false);
    expect(stored.find((l) => l.id === "B")!.company).toBe("Co B");
    // counts see the patch too
    expect((await app.inject({ method: "GET", url: "/api/leads?counts=1", cookies: mgr })).json().counts.all).toBe(2);
    // the patch list is read once for requests close together, and a local write is visible at once
    const reads = vi.spyOn(deps.stores.overlay!, "listRecords");
    await app.inject({ method: "GET", url: "/api/leads", cookies: mgr });
    await app.inject({ method: "GET", url: "/api/leads", cookies: mgr });
    await app.inject({ method: "GET", url: "/api/leads?counts=1&search=x", cookies: mgr });
    expect(reads.mock.calls.filter((c) => c[0] === "lead").length).toBeLessThanOrEqual(1);
    await overlay.updateLead("B", { company: "Local name 2" });
    expect((await app.inject({ method: "GET", url: "/api/leads", cookies: mgr })).json().items.find((x: { id: string }) => x.id === "B").company).toBe("Local name 2");
    reads.mockRestore();
    // a lead patched locally is excluded when ONLY the patch says converted: the pass tab drops it
    await overlay.updateLead("B", { converted: true });
    expect((await app.inject({ method: "GET", url: "/api/leads?counts=1", cookies: mgr })).json().counts.pass).toBe(0);
  });
});

describe("converted leads in the mirror", () => {
  it("copies converted leads (hidden from the normal Zoho read) incrementally and in the full pass, and never removes them as stale", async () => {
    const t = setup({ mirror: { pageSize: 2, windowPages: 2 } });
    t.crm.hideConverted = true; // like Zoho COQL
    t.lead("A"); t.lead("B"); t.lead("C", { converted: true });
    await leadMirrorSync(t.deps); // first load: the normal read does not see C, the converted read brings it in
    expect(await t.mirrorIds()).toEqual(["A", "B", "C"]);
    expect(await t.deps.stores.leadMirror!.countConverted()).toBe(1);
    expect((await t.deps.stores.leadMirror!.query({ limit: 5, onlyConverted: true })).items.map((l) => l.id)).toEqual(["C"]);
    // A converts in Zoho (Modified_Time moves): the incremental converted read brings the flag in
    t.clock.advance(5 * 60_000);
    t.crm.leads.set("A", { ...t.crm.leads.get("A")!, converted: true, modifiedAt: t.clock.now().toISOString() });
    await leadMirrorSync(t.deps);
    expect(await t.deps.stores.leadMirror!.countConverted()).toBe(2);
    // the daily full pass keeps converted leads (they are not "stale")
    t.clock.advance(25 * HOUR);
    const r = await leadMirrorSync(t.deps);
    expect(r).toMatchObject({ reconciled: true, deleted: 0 });
    expect(await t.mirrorIds()).toEqual(["A", "B", "C"]);
    expect(await t.deps.stores.leadMirror!.countConverted()).toBe(2);
    expect(await convertedMirrorCheck(t.deps)).toMatchObject({ ok: true, converted: 2 });
  });

  it("a failing converted read is recorded and does not stop the normal sync; the full pass removes nothing until it works", async () => {
    const t = setup();
    t.lead("A"); t.lead("B");
    await leadMirrorSync(t.deps);
    const real = t.crm.listLeads.bind(t.crm);
    t.crm.listLeads = async (o) => { if (o.onlyConverted) throw new Error("coql converted down"); return real(o); };
    t.crm.leads.delete("B");
    t.clock.advance(25 * HOUR);
    await expect(leadMirrorSync(t.deps)).rejects.toThrow(/converted-leads read failed/);
    expect(await t.mirrorIds()).toEqual(["A", "B"]);
    expect((await readMirrorState(t.deps)).convertedError).toMatch(/coql converted down/);
    t.crm.listLeads = real;
    t.clock.advance(65 * 60_000);
    expect(await leadMirrorSync(t.deps)).toMatchObject({ reconciled: true, deleted: 1 });
    expect((await readMirrorState(t.deps)).convertedError).toBeUndefined();
  });

  it("Ops check flags a ready mirror with zero converted leads", async () => {
    const t = setup();
    t.lead("A"); t.lead("B");
    expect(await convertedMirrorCheck(t.deps)).toMatchObject({ ok: true, mirrorReady: false });
    await leadMirrorSync(t.deps);
    const c = await convertedMirrorCheck(t.deps);
    expect(c).toMatchObject({ ok: false, mirrorReady: true, converted: 0, total: 2 });
    expect(c.message).toMatch(/0 of 2 copied leads/);
    t.lead("C", { converted: true, modifiedAt: t.clock.now().toISOString() });
    t.clock.advance(20_000);
    await leadMirrorSync(t.deps);
    expect((await convertedMirrorCheck(t.deps)).ok).toBe(true);
  });
});

describe("lead mirror: converted Deal", () => {
  function withDeals(t: ReturnType<typeof setup>) {
    const deals = new Map<string, { id: string; stage?: string; amount?: number; modifiedAt?: string }>();
    const crm = t.deps.crm as unknown as Record<string, unknown>;
    crm.dealsByIds = async (ids: string[]) => ids.map((id) => deals.get(id)).filter(Boolean);
    crm.dealsModifiedAfter = async (after: string) => ({ items: [...deals.values()].filter((d) => (d.modifiedAt ?? "") > after), nextCursor: null });
    return deals;
  }
  const copied = async (t: ReturnType<typeof setup>, id: string) => (await t.deps.stores.leadMirror!.query({ ids: [id], limit: 1 })).items[0];

  it("copies the Deal each converted lead became, and refreshes it when only the Deal changes in Zoho", async () => {
    const t = setup();
    const deals = withDeals(t);
    deals.set("D1", { id: "D1", stage: "Open Deal Flow", amount: 500, modifiedAt: "2026-02-01T00:00:00.000Z" });
    t.lead("C1", { converted: true, dealId: "D1" });
    t.lead("O1");
    await leadMirrorSync(t.deps);
    expect((await copied(t, "C1"))?.deal).toMatchObject({ id: "D1", stage: "Open Deal Flow", amount: 500 });
    expect((await copied(t, "O1"))?.deal).toBeUndefined();
    // next tick starts the deal cursor; the Deal is then won in Zoho without touching the lead
    t.clock.advance(60_000);
    await leadMirrorSync(t.deps);
    t.clock.advance(60_000);
    deals.set("D1", { id: "D1", stage: "Project In Progress", amount: 900, modifiedAt: t.clock.now().toISOString() });
    t.clock.advance(60_000);
    await leadMirrorSync(t.deps);
    expect((await copied(t, "C1"))?.deal).toMatchObject({ stage: "Project In Progress", amount: 900 });
    expect((await readMirrorState(t.deps)).dealError).toBeUndefined();
  });

  it("deal refresh queries the mirror by Deal id (never every converted lead)", async () => {
    const t = setup();
    const deals = withDeals(t);
    deals.set("D1", { id: "D1", stage: "Open", modifiedAt: "2026-02-01T00:00:00.000Z" });
    t.lead("C1", { converted: true, dealId: "D1" });
    t.lead("C2", { converted: true, dealId: "D2" });
    await leadMirrorSync(t.deps);
    t.clock.advance(60_000);
    await leadMirrorSync(t.deps);
    const store = t.deps.stores.leadMirror!;
    const seen: unknown[] = [];
    const q = store.query.bind(store);
    store.query = async (o) => { seen.push(o.dealIds); return q(o); };
    t.clock.advance(60_000);
    deals.set("D1", { id: "D1", stage: "Won", modifiedAt: t.clock.now().toISOString() });
    t.clock.advance(20_000);
    await leadMirrorSync(t.deps);
    expect(seen).toContainEqual(["D1"]);
    expect(seen.filter((d) => d !== undefined).every((d) => Array.isArray(d) && !d.includes("D2"))).toBe(true);
    expect((await copied(t, "C1"))?.deal?.stage).toBe("Won");
    expect((await store.query({ dealIds: ["D2"], limit: 10 })).items.map((l) => l.id)).toEqual(["C2"]);
  });

  it("a mirror copied before Deals were read gets them on the next full pass (data version bump)", async () => {
    const t = setup();
    t.lead("C1", { converted: true, dealId: "D1" });
    await leadMirrorSync(t.deps); // no deal reader yet: copied without a Deal
    expect((await copied(t, "C1"))?.deal).toBeUndefined();
    const s = await readMirrorState(t.deps);
    await t.deps.stores.kv.set("leadMirror:state", JSON.stringify({ ...s, dataVersion: 2, lastReconcileAttemptAt: undefined }));
    const deals = withDeals(t);
    deals.set("D1", { id: "D1", stage: "Deal Lost" });
    t.clock.advance(60_000);
    expect(await leadMirrorSync(t.deps)).toMatchObject({ reconciled: true });
    expect((await copied(t, "C1"))?.deal).toMatchObject({ stage: "Deal Lost" });
  });
});

describe("lead mirror: follow-up dates from Zoho Tasks", () => {
  function withTasks(t: ReturnType<typeof setup>) {
    const tasks: { id: string; recordId: string; due: string; open: boolean; modifiedAt: string }[] = [];
    const crm = t.deps.crm as unknown as Record<string, unknown>;
    crm.openTaskDueDates = async (ids?: string[]) => {
      const out: Record<string, string> = {};
      for (const x of tasks) if (x.open && (!ids || ids.includes(x.recordId)) && (!out[x.recordId] || x.due < out[x.recordId]!)) out[x.recordId] = x.due;
      return out;
    };
    crm.tasksModifiedAfter = async (after: string) => ({ items: tasks.filter((x) => x.modifiedAt > after).map((x) => ({ recordId: x.recordId, modifiedAt: x.modifiedAt })), nextCursor: null });
    return tasks;
  }
  const copied = async (t: ReturnType<typeof setup>, id: string) => (await t.deps.stores.leadMirror!.query({ ids: [id], limit: 1 })).items[0];

  it("keeps the earliest open task date per lead, updates it when a task changes, and keeps it when the lead itself is re-read", async () => {
    const t = setup();
    const tasks = withTasks(t);
    t.lead("A"); t.lead("B");
    tasks.push({ id: "T1", recordId: "A", due: "2026-03-05", open: true, modifiedAt: "2026-02-01T00:00:00.000Z" },
      { id: "T2", recordId: "A", due: "2026-03-02", open: true, modifiedAt: "2026-02-01T00:00:00.000Z" });
    await leadMirrorSync(t.deps); // initial load
    t.clock.advance(60_000);
    await leadMirrorSync(t.deps); // first task pass reads every open task
    expect((await copied(t, "A"))?.followUpAt).toBe("2026-03-02");
    expect((await copied(t, "B"))?.followUpAt).toBeNull();
    // T2 completed in Zoho: only A's date is re-read
    t.clock.advance(60_000);
    Object.assign(tasks[1]!, { open: false, modifiedAt: t.clock.now().toISOString() });
    t.clock.advance(60_000);
    await leadMirrorSync(t.deps);
    expect((await copied(t, "A"))?.followUpAt).toBe("2026-03-05");
    // A edited in Zoho (re-read without the date): the date is kept
    t.crm.leads.set("A", { ...t.crm.leads.get("A")!, company: "Renamed", modifiedAt: t.clock.now().toISOString() });
    t.clock.advance(60_000);
    await leadMirrorSync(t.deps);
    const a = await copied(t, "A");
    expect(a?.company).toBe("Renamed");
    expect(a?.followUpAt).toBe("2026-03-05");
  });
});
