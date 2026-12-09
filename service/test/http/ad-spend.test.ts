import { describe, expect, it } from "vitest";
import { setupEnrichment } from "../enrichment/helpers.js";
import { buildServer } from "../../src/http/server.js";
import type { HttpServices } from "../../src/http/types.js";
import { SESSION_COOKIE } from "../../src/http/session.js";
import { applySpend, spendProblem, type AllSourceRows } from "../../src/services/ad-spend.js";
import type { SalesReport, SourceRow } from "../../src/services/sales-report.js";

/** Ad spend per campaign / source / UTM and what it buys (G27). */
const row = (key: string, leads: number, converted: number, won: number, wonValue: number): SourceRow => ({ key, leads, converted, pct: null, won, wonPct: null, wonValue });

async function setup() {
  const t = setupEnrichment({});
  const add = (id: string, o: { campaign?: string; source?: string; utm?: [string, string]; converted?: boolean; won?: boolean; amount?: number }) =>
    t.crm.addLead({ id, lastName: id, company: id, ownerId: "rep_1", converted: o.converted ?? false, createdAt: "2026-03-01T05:00:00.000Z",
      ...(o.campaign ? { adCampaign: o.campaign } : {}), ...(o.source ? { leadSource: o.source } : {}),
      ...(o.utm ? { utmSource: o.utm[0], utmMedium: o.utm[1] } : {}),
      ...(o.converted ? { deal: { stage: o.won ? "Project Completed" : "Qualification", ...(o.amount ? { amount: o.amount } : {}) } } : {}) } as never);
  // Campaign "Search": 4 leads, 2 converted, 1 won (5,000). Campaign "Display": 2 leads, none converted.
  add("S1", { campaign: "Search", source: "Landing Page", utm: ["google", "cpc"], converted: true, won: true, amount: 5000 });
  add("S2", { campaign: "Search", source: "Landing Page", utm: ["google", "cpc"], converted: true });
  add("S3", { campaign: "Search", source: "Landing Page", utm: ["google", "cpc"] });
  add("S4", { campaign: "Search", source: "WhatsApp" });
  add("D1", { campaign: "Display", source: "Landing Page", utm: ["meta", "paid"] });
  add("D2", { campaign: "Display", source: "WhatsApp" });
  const app = buildServer(t.deps, { dispatcher: t.dispatcher, services: {} as HttpServices });
  const login = async (userId: string) => {
    const r = await app.inject({ method: "POST", url: "/auth/dev-login", payload: { userId } });
    return { [SESSION_COOKIE]: r.cookies.find((c) => c.name === SESSION_COOKIE)!.value };
  };
  const mgr = await login("mgr_1");
  const set = (payload: object, cookies = mgr) => app.inject({ method: "PUT", url: "/api/ad-spend", payload, cookies });
  const report = async () => (await app.inject({ method: "GET", url: "/api/sales-report?month=2026-03", cookies: mgr })).json() as SalesReport;
  return { ...t, app, login, mgr, set, report };
}

describe("ad spend", () => {
  it("cost per lead, per deal and per won deal and the return, per campaign; spend shows at once even though the report is cached", async () => {
    const t = await setup();
    const before = await t.report();
    expect(before.campaigns.find((c) => c.key === "Search")).toMatchObject({ leads: 4, converted: 2, won: 1, spend: null, costPerLead: null });
    expect(before.utm!.map((u) => u.key).sort()).toEqual(["google / cpc", "meta / paid", "No UTM"].sort());
    const r = await t.set({ month: "2026-03", kind: "campaign", key: "Search", amount: 2000 });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true, month: "2026-03", kind: "campaign", key: "Search", before: null, amount: 2000 });
    const search = (await t.report()).campaigns.find((c) => c.key === "Search")!;
    expect(search).toMatchObject({ spend: 2000, costPerLead: 500, costPerDeal: 1000, costPerWon: 2000, returnX: 2.5 });
    // A row with no leads that still has spend shows up: wasted spend is visible.
    await t.set({ month: "2026-03", kind: "campaign", key: "Old promo", amount: 300 });
    const rep = await t.report();
    expect(rep.campaigns.find((c) => c.key === "Old promo")).toMatchObject({ leads: 0, spend: 300, costPerLead: null });
    expect(rep.spend!.totals.campaign).toMatchObject({ rows: 2, spend: 2300, leads: 4, won: 1 });
    expect(rep.spend!.totals.campaign.costPerLead).toBe(575);
  });

  it("a name that starts with 'Other' takes spend; names hidden in the Other row are listed; 600-character and odd names work", async () => {
    const t = await setup();
    const long = "x".repeat(500);
    for (const [kind, key] of [["utm", "Other / cpc"], ["campaign", long], ["campaign", "constructor"]] as const) {
      expect((await t.set({ month: "2026-03", kind, key, amount: 10 })).statusCode, key.slice(0, 20)).toBe(200);
    }
    expect((await t.set({ month: "2026-03", kind: "campaign", key: "__proto__", amount: 10 })).statusCode).toBe(400);
    expect((await t.set({ month: "2026-03", kind: "campaign", key: "x".repeat(601), amount: 10 })).statusCode).toBe(400);
    const rep = await t.report();
    expect(rep.utm!.find((u) => u.key === "Other / cpc")).toMatchObject({ spend: 10 });
    expect(rep.utm!.some((u) => u.other)).toBe(false);
    expect(rep.campaigns.find((c) => c.key === "constructor")).toMatchObject({ spend: 10 });
    expect(rep.spend!.totals.campaign.spend).toBe(20);
    expect(rep.spend!.more).toEqual({ campaign: [], source: [], utm: [] });
  });

  it("sources and UTM take spend too; clearing removes it; amounts are checked", async () => {
    const t = await setup();
    await t.set({ month: "2026-03", kind: "source", key: "Landing Page", amount: 900 });
    await t.set({ month: "2026-03", kind: "utm", key: "google / cpc", amount: 600 });
    const r = await t.report();
    expect(r.sources.find((s) => s.key === "Landing Page")).toMatchObject({ leads: 4, spend: 900, costPerLead: 225 });
    expect(r.utm!.find((s) => s.key === "google / cpc")).toMatchObject({ leads: 3, spend: 600, costPerLead: 200, costPerWon: 600 });
    await t.set({ month: "2026-03", kind: "source", key: "Landing Page", amount: null });
    expect((await t.report()).sources.find((s) => s.key === "Landing Page")!.spend).toBeNull();
    for (const bad of [{ amount: -1 }, { amount: "5" }, { amount: 1e12 }, { amount: undefined }, { kind: "x" }, { key: "" }, { key: "Other campaigns" }, { month: "2026-13" }, { month: "2027-01" }]) {
      expect((await t.set({ month: "2026-03", kind: "campaign", key: "Search", amount: 1, ...bad })).statusCode, JSON.stringify(bad)).toBe(400);
    }
  });

  it("only managers and ops admins; every change is audited with before and after", async () => {
    const t = await setup();
    expect((await t.set({ month: "2026-03", kind: "campaign", key: "Search", amount: 1 }, await t.login("rep_1"))).statusCode).toBe(403);
    await t.set({ month: "2026-03", kind: "campaign", key: "Search", amount: 100 });
    await t.set({ month: "2026-03", kind: "campaign", key: "Search", amount: 150.456 });
    const audit = await t.deps.stores.audit.forRecord({ type: "ad_spend", id: "2026-03" } as never);
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(["ad_spend_set"]));
    expect(JSON.stringify(audit)).toContain("100");
    expect(JSON.stringify(audit)).toContain("150.46");
  });

  it("two people typing at once do not undo each other", async () => {
    const t = await setup();
    await Promise.all(["Search", "Display", "Other", "Another"].map((k, i) => t.set({ month: "2026-03", kind: "campaign", key: k, amount: (i + 1) * 10 })));
    const rep = await t.report();
    expect(rep.spend!.totals.campaign.spend).toBe(100);
  });
});

describe("spend rows (pure)", () => {
  const report = { conversionAvailable: true, wonValueAvailable: false } as SalesReport;
  const many: AllSourceRows = { campaign: Array.from({ length: 20 }, (_, i) => row(`c${String(i).padStart(2, "0")}`, 100 - i, 1, 0, 0)), source: [], utm: [] };

  it("top 15 plus every row with spend, the rest as one Other row; no return without readable deal amounts", () => {
    const r = applySpend(report, many, { campaign: { c19: 50 }, source: {}, utm: {} });
    expect(r.campaigns).toHaveLength(17); // 15 + c19 (has spend) + Other (4 left)
    expect(r.campaigns.find((c) => c.key === "c19")).toMatchObject({ spend: 50, costPerLead: 0.62, returnX: null });
    expect(r.campaigns.at(-1)).toMatchObject({ key: "Other campaigns", leads: 85 + 84 + 83 + 82, spend: null });
  });

  it("rows folded into Other are named in `more`; the Other row is flagged; an inherited name like 'toString' is not spend", () => {
    const r = applySpend(report, many, { campaign: {}, source: {}, utm: {} });
    expect(r.campaigns.at(-1)).toMatchObject({ key: "Other campaigns", other: true });
    expect(r.campaigns.filter((c) => c.other)).toHaveLength(1);
    expect(r.spend!.more.campaign).toEqual(["c15", "c16", "c17", "c18", "c19"].slice(0, 5));
    const odd = applySpend(report, { campaign: [row("toString", 3, 0, 0, 0)], source: [], utm: [] }, { campaign: {}, source: {}, utm: {} });
    expect(odd.campaigns[0]).toMatchObject({ key: "toString", spend: null });
    expect(odd.spend!.totals.campaign).toMatchObject({ rows: 0, spend: 0 });
  });

  it("a row with spend 0 (organic) stays out of the totals so it does not dilute the cost per lead", () => {
    const rows: AllSourceRows = { campaign: [row("paid", 10, 0, 0, 0), row("organic", 90, 0, 0, 0)], source: [], utm: [] };
    const r = applySpend(report, rows, { campaign: { paid: 1000, organic: 0 }, source: {}, utm: {} });
    expect(r.campaigns.find((c) => c.key === "organic")).toMatchObject({ spend: 0, costPerLead: null });
    expect(r.spend!.totals.campaign).toMatchObject({ rows: 1, spend: 1000, leads: 10, costPerLead: 100 });
    const only0 = applySpend(report, rows, { campaign: { organic: 0 }, source: {}, utm: {} });
    expect(only0.spend!.totals.campaign).toMatchObject({ rows: 0, spend: 0, costPerLead: null });
  });

  it("zero spend gives no costs; the return needs spend and readable amounts", () => {
    const r = applySpend({ ...report, wonValueAvailable: true }, { campaign: [row("a", 10, 4, 2, 1000)], source: [], utm: [] }, { campaign: { a: 0 }, source: {}, utm: {} });
    expect(r.campaigns[0]).toMatchObject({ spend: 0, costPerLead: null, returnX: null });
    const r2 = applySpend({ ...report, wonValueAvailable: true }, { campaign: [row("a", 10, 4, 2, 1000)], source: [], utm: [] }, { campaign: { a: 250 }, source: {}, utm: {} });
    expect(r2.campaigns[0]).toMatchObject({ costPerLead: 25, costPerDeal: 62.5, costPerWon: 125, returnX: 4 });
    const r3 = applySpend({ ...report, conversionAvailable: false }, { campaign: [row("a", 10, 0, 0, 0)], source: [], utm: [] }, { campaign: { a: 250 }, source: {}, utm: {} });
    expect(r3.campaigns[0]!.costPerDeal).toBeNull();
  });

  it("checks entries", () => {
    expect(spendProblem("campaign", "Search", 10)).toBeNull();
    expect(spendProblem("campaign", "Search", null)).toBeNull();
    expect(spendProblem("campaign", "x".repeat(601), 1)).toMatch(/1 to 600/);
    expect(spendProblem("campaign", "x".repeat(600), 1)).toBeNull();
    expect(spendProblem("nope", "a", 1)).toMatch(/kind/);
  });
});
