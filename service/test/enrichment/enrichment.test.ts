import { describe, expect, it } from "vitest";
import { setupEnrichment, ZOHO_WRITE_METHODS, FakeEnricher } from "./helpers.js";
import { enqueueEnrichment, getEnrichedProfile, mergeProfile } from "../../src/enrichment/index.js";
import { enrichmentBackfill, newLeadsSync, NEW_LEADS_CURSOR_KEY } from "../../src/jobs/enrichment.js";
import { createMemoryEnrichmentStore } from "../../src/store/memory/enrichment.js";
import { fixedClock } from "../../src/util/clock.js";
import { sequentialIds } from "../../src/util/ids.js";
import { TransientError, type EnrichmentRecord } from "../../src/ports/index.js";

const NOW = "2026-03-02T05:30:00.000Z";
const DAY = "2026-03-02";

function addLeads(t: ReturnType<typeof setupEnrichment>, n: number, extra: Record<string, unknown> = {}) {
  return Array.from({ length: n }, (_, i) => t.crm.addLead({
    id: `L${i}`, lastName: `Last${i}`, company: `Co${i}`, email: `p${i}@co${i}.com`, ownerId: "rep_1",
    modifiedAt: new Date(Date.parse(NOW) - (n - i) * 60_000).toISOString(), ...extra,
  }));
}

describe("credit cap", () => {
  it("never exceeds the cap, even with concurrent requests", async () => {
    const t = setupEnrichment({ config: { enrichment: { onDemandDailyCap: 5 } } as never });
    addLeads(t, 30);
    const res = await Promise.all(Array.from({ length: 30 }, (_, i) => enqueueEnrichment(t.deps, `L${i}`, { reason: "on_demand" })));
    // Interleaving may split a lead across providers; the invariant is per provider.
    for (const p of ["apollo", "clay"]) {
      expect(res.flatMap((r) => r.providers).filter((x) => x.provider === p && x.status === "queued")).toHaveLength(5);
      expect(res.flatMap((r) => r.providers).filter((x) => x.provider === p && x.status === "capped")).toHaveLength(25);
    }
    const used = await t.deps.stores.enrichment.creditsUsed(DAY);
    expect(used.filter((u) => u.bucket === "on_demand").map((u) => u.used)).toEqual([5, 5]);
    await t.drain();
    expect(t.apollo.calls).toHaveLength(5);
    expect(t.clay.calls).toHaveLength(5);
  });

  it("memory reserveCredit is atomic under Promise.all and cap 0 always refuses", async () => {
    const s = createMemoryEnrichmentStore(fixedClock(NOW), sequentialIds());
    const r = await Promise.all(Array.from({ length: 50 }, () => s.reserveCredit("apollo", DAY, "backfill", 7)));
    expect(r.filter(Boolean)).toHaveLength(7);
    expect(await s.reserveCredit("clay", DAY, "backfill", 0)).toBe(false);
  });

  it("capped: no provider is called", async () => {
    const t = setupEnrichment({ config: { enrichment: { onDemandDailyCap: 0 } } as never });
    addLeads(t, 1);
    expect((await enqueueEnrichment(t.deps, "L0", { reason: "on_demand" })).status).toBe("capped");
    await t.drain();
    expect(t.apollo.calls).toHaveLength(0);
    expect(t.clay.calls).toHaveLength(0);
  });

  it("releases the credit on an uncharged not_found, keeps it on failure", async () => {
    const t = setupEnrichment({ config: { enrichment: { providers: ["apollo"] } } as never });
    addLeads(t, 2);
    t.apollo.next = { status: "not_found", charged: false };
    await enqueueEnrichment(t.deps, "L0", { reason: "backfill" });
    await t.drain();
    expect((await t.deps.stores.enrichment.creditsUsed(DAY))[0]!.used).toBe(0);
    t.apollo.next = new Error("400 bad request");
    await enqueueEnrichment(t.deps, "L1", { reason: "backfill" });
    await t.drain();
    expect((await t.deps.stores.enrichment.creditsUsed(DAY))[0]!.used).toBe(1);
    expect((await t.deps.stores.enrichment.forLead("L1"))[0]!.status).toBe("failed");
  });

  it("transient errors are retried without reserving another credit", async () => {
    const t = setupEnrichment({ config: { enrichment: { providers: ["apollo"] } } as never });
    addLeads(t, 1);
    let n = 0;
    t.apollo.enrich = async () => { n++; if (n === 1) throw new TransientError("429"); return { status: "done", data: { title: "CEO" } }; };
    await enqueueEnrichment(t.deps, "L0", { reason: "on_demand" });
    await t.drain();
    expect(n).toBe(2);
    expect((await t.deps.stores.enrichment.forLead("L0"))[0]!.status).toBe("done");
    expect((await t.deps.stores.enrichment.creditsUsed(DAY))[0]!.used).toBe(1);
  });
});

describe("idempotency and skip rules", () => {
  it("is idempotent per provider, lead and day (even when forced)", async () => {
    const t = setupEnrichment();
    addLeads(t, 1);
    expect((await enqueueEnrichment(t.deps, "L0", { reason: "on_demand" })).status).toBe("queued");
    const again = await enqueueEnrichment(t.deps, "L0", { reason: "on_demand", force: true });
    expect(again.status).toBe("too_soon"); // force needs forceMinHours since the last attempt (and the per-day key still holds)
    await t.drain();
    expect(t.apollo.calls).toHaveLength(1);
    expect((await t.deps.stores.enrichment.creditsUsed(DAY)).every((u) => u.used === 1)).toBe(true);
    const rows = await t.deps.stores.enrichment.forLead("L0");
    expect(rows.map((r) => r.requestKey).sort()).toEqual([`apollo:L0:${DAY}`, `clay:L0:${DAY}`]);
  });

  it("skips leads enriched within refreshDays unless forced; force works the next day", async () => {
    const t = setupEnrichment({ config: { enrichment: { providers: ["apollo"] } } as never });
    addLeads(t, 1);
    await enqueueEnrichment(t.deps, "L0", { reason: "backfill" });
    await t.drain();
    t.clock.set(new Date(Date.parse(NOW) + 10 * 86_400_000));
    expect((await enqueueEnrichment(t.deps, "L0", { reason: "on_demand" })).status).toBe("skipped_recent");
    expect((await enqueueEnrichment(t.deps, "L0", { reason: "on_demand", force: true })).status).toBe("queued");
    t.clock.set(new Date(Date.parse(NOW) + 91 * 86_400_000));
    expect((await enqueueEnrichment(t.deps, "L0", { reason: "backfill" })).status).toBe("queued");
  });

  it("only Untouched / Not Reachable / Follow-up / Dead leads; others and converted leads are excluded", async () => {
    const t = setupEnrichment();
    t.crm.addLead({ id: "D", lastName: "x", company: "c", status: null, legacyStatus: "Semi-Qualified Lead" });
    t.crm.addLead({ id: "J", lastName: "x", company: "c", status: null, legacyStatus: "Junk Lead" });
    t.crm.addLead({ id: "C", lastName: "x", company: "c", converted: true });
    for (const id of ["D", "J", "C"]) expect((await enqueueEnrichment(t.deps, id, { reason: "backfill" })).status).toBe("excluded");
    t.crm.addLead({ id: "OK", lastName: "x", company: "c", status: "disqualified", legacyStatus: "Dead Lead" });
    expect((await enqueueEnrichment(t.deps, "OK", { reason: "backfill" })).status).toBe("queued");
  });
});

describe("jobs", () => {
  it("backfill: newest first, excluded statuses skipped, stops at the daily cap, resumes the rest of the budget", async () => {
    const t = setupEnrichment({ config: { enrichment: { backfillDailyCap: 3, providers: ["apollo"] } } as never });
    addLeads(t, 10);
    t.crm.leads.set("L9", { ...t.crm.leads.get("L9")!, legacyStatus: "Lead Lost" });
    const r = await enrichmentBackfill(t.deps);
    expect(r.queued).toBe(3);
    await t.drain();
    expect(t.apollo.calls.map((c) => c.leadId)).toEqual(["L8", "L7", "L6"]);
    const r2 = await enrichmentBackfill(t.deps); // hourly re-run: budget used up
    expect(r2.queued).toBe(0);
    t.clock.set(new Date(Date.parse(NOW) + 86_400_000));
    await enrichmentBackfill(t.deps);
    await t.drain();
    expect(t.apollo.calls.map((c) => c.leadId)).toEqual(["L8", "L7", "L6", "L5", "L4", "L3"]);
  });

  it("newLeadsSync: first run sets the cursor only; later runs enqueue leads created after it", async () => {
    const t = setupEnrichment({ config: { enrichment: { providers: ["apollo"] } } as never });
    addLeads(t, 5);
    expect((await newLeadsSync(t.deps)).queued).toBe(0);
    expect(await t.deps.stores.kv.get(NEW_LEADS_CURSOR_KEY)).toBe(NOW);
    t.clock.set(new Date(Date.parse(NOW) + 60_000));
    t.crm.addLead({ id: "NEW1", lastName: "n", company: "c", email: "n@c.com" });
    const r = await newLeadsSync(t.deps);
    expect(r.queued).toBe(1);
    await t.drain();
    expect(t.apollo.calls.map((c) => c.leadId)).toEqual(["NEW1"]);
    expect((await t.deps.stores.enrichment.forLead("NEW1"))[0]!.reason).toBe("new");
  });
});

describe("merged profile", () => {
  it("Apollo first, Clay fills blanks, with per-field provenance", async () => {
    const rec = (p: "apollo" | "clay", data: object, at: string): EnrichmentRecord => ({
      id: `${p}${at}`, zohoLeadId: "L", provider: p, status: "done", requestKey: `${p}:L:${at}`, reason: "new", day: at.slice(0, 10),
      requestedAt: at, completedAt: at, data,
    });
    const p = mergeProfile("L", [
      rec("clay", { title: "Head of Finance", phone: "+1 555", technologies: ["NetSuite"] }, "2026-03-03T00:00:00.000Z"),
      rec("apollo", { title: "CFO", industry: "Fintech" }, "2026-03-01T00:00:00.000Z"),
      rec("apollo", { title: "Old title", seniority: "c_suite" }, "2026-01-01T00:00:00.000Z"),
    ]);
    expect(p.fields.title).toEqual({ value: "CFO", source: "apollo", at: "2026-03-01T00:00:00.000Z" });
    expect(p.fields.seniority?.source).toBe("apollo");
    expect(p.fields.phone).toEqual({ value: "+1 555", source: "clay", at: "2026-03-03T00:00:00.000Z" });
    expect(p.fields.technologies?.value).toEqual(["NetSuite"]);
    expect(p.lastEnrichedAt).toBe("2026-03-03T00:00:00.000Z");
  });

  it("getEnrichedProfile reads only done results from the store", async () => {
    const t = setupEnrichment();
    addLeads(t, 1);
    await enqueueEnrichment(t.deps, "L0", { reason: "on_demand" });
    await t.drain();
    const p = await getEnrichedProfile(t.deps, "L0");
    expect(p.fields.title?.value).toBe("CFO");
    expect(p.fields.title?.source).toBe("apollo");
  });
});

describe("Zoho stays read-only", () => {
  it("no Zoho write is attempted across enqueue, jobs, handler and profile", async () => {
    const t = setupEnrichment();
    addLeads(t, 5);
    await enrichmentBackfill(t.deps);
    await t.deps.stores.kv.set(NEW_LEADS_CURSOR_KEY, "2000-01-01T00:00:00.000Z");
    await newLeadsSync(t.deps);
    await enqueueEnrichment(t.deps, "L0", { reason: "on_demand", force: true });
    await t.drain();
    await getEnrichedProfile(t.deps, "L0");
    expect(t.crm.writeCount).toBe(0);
    for (const m of ZOHO_WRITE_METHODS) expect(t.crm.callsTo(m)).toHaveLength(0);
  });

  it("disabled providers reserve nothing", async () => {
    const t = setupEnrichment({ enrichers: { apollo: new FakeEnricher("apollo", false), clay: new FakeEnricher("clay", false) } });
    addLeads(t, 1);
    expect((await enqueueEnrichment(t.deps, "L0", { reason: "on_demand" })).status).toBe("no_providers");
    expect(await t.deps.stores.enrichment.creditsUsed(DAY)).toEqual([]);
  });
});

import { isUnchargedFailure } from "../../src/enrichment/handler.js";

describe("uncharged failures are retryable (bug 3)", () => {
  it("matches provider refusals by status, not by digits inside ids", () => {
    expect(isUnchargedFailure(new Error("apollo match 401: unauthorized"))).toBe(true);
    expect(isUnchargedFailure(new Error("HTTP 402 payment required"))).toBe(true);
    expect(isUnchargedFailure(Object.assign(new Error("x"), { httpStatus: 403 }))).toBe(true);
    expect(isUnchargedFailure(new TransientError("apollo 500", undefined, 500))).toBe(false);
    expect(isUnchargedFailure(new Error("apollo match 500: person id 5a401b7c not found"))).toBe(false);
    expect(isUnchargedFailure(new Error("request 40123 timed out"))).toBe(false);
  });
  it("a 401 failure does not block the lead for refreshDays; a charged failure still does", async () => {
    const { recentlyAttempted, UNCHARGED_PREFIX } = await import("../../src/enrichment/orchestrator.js");
    const now = new Date("2026-11-10T12:00:00Z");
    const row = (error: string) => [{ status: "failed", requestedAt: "2026-11-10T09:00:00Z", completedAt: "2026-11-10T09:00:05Z", error }] as never;
    expect(recentlyAttempted(row(UNCHARGED_PREFIX + "apollo match 401"), now, 90)).toBe(false);
    expect(recentlyAttempted(row("apollo match 500: boom"), now, 90)).toBe(true);
  });
});
