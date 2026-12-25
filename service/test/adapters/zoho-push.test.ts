import { describe, expect, it } from "vitest";
import { createZohoCrm, FILL_FIELDS, SALES_OS_FIELDS } from "../../src/adapters/zoho/crm.js";
import { ZohoValidationError, type ZohoRequest } from "../../src/adapters/zoho/http.js";
import type { LeadPushFill, LeadPushOwn } from "../../src/ports/index.js";
import { fixedClock } from "../../src/util/clock.js";
import { makeTestDeps, testLogger } from "../helpers/deps.js";

const OWN: LeadPushOwn = { tier: "B", result: "Pass", reason: "r", score: 65, decisionMaker: "Yes", summary: "s", talkingPoints: "t", research: "x", history: null, duplicate: false, readyAt: "2026-12-24T07:00:00.000Z", updatedAt: "2026-12-24T07:00:00.000Z", link: "https://x/leads/1" };
const FULL: LeadPushFill = { title: "CEO", linkedinUrl: "https://linkedin.com/in/a", secondaryEmail: "b@b.com", employeeCount: 12, annualRevenue: 1000 };
const EMPTY = { Designation: null, LinkedIn_Profile_Url: null, Secondary_Email: null, No_of_Employees: null, Annual_Revenue: null };

/** A small Zoho: one lead, honours If-Unmodified-Since. */
function zoho(rec: Record<string, unknown>, o: { onRead?: (n: number, rec: Record<string, unknown>) => void } = {}) {
  const live: Record<string, unknown> = { id: "1", Email: "a@a.com", Modified_Time: "2026-12-24T11:00:00+05:30", Last_Activity_Time: "2026-12-23T11:00:00+05:30", Converted__s: false, ...rec };
  const puts: ZohoRequest[] = []; let reads = 0;
  const { config, deps } = makeTestDeps();
  const crm = createZohoCrm({ env: deps.env, mapping: config.zoho, policy: config.policy, clock: fixedClock("2026-12-24T07:30:00.000Z"), log: testLogger(), readOnly: true, http: {
    async request<T>(r: ZohoRequest): Promise<T | null> {
      if (r.method === "GET") { const ans = { data: [structuredClone(live)] } as T; o.onRead?.(++reads, live); return ans; }
      puts.push(r);
      const since = r.headers?.["If-Unmodified-Since"];
      if (since && Date.parse(String(live.Modified_Time)) > Date.parse(since)) throw new ZohoValidationError("Record updated time has already passed", 412, "ALREADY_MODIFIED");
      Object.assign(live, (r.body as { data: object[] }).data[0], { Modified_Time: "2026-12-24T13:00:00+05:30" });
      return { data: [{ status: "success", code: "SUCCESS", details: { Modified_Time: "2026-12-24T13:00:00+05:30" } }] } as T;
    } } });
  const sent = () => puts.map((p) => (p.body as { data: Array<Record<string, unknown>> }).data[0]!);
  return { crm, live, puts, sent };
}

describe("Zoho: Sales OS data never replaces anything", () => {
  it("fills only empty fields; every combination of filled and empty ones", async () => {
    const keys = Object.keys(FILL_FIELDS) as (keyof LeadPushFill)[];
    for (let mask = 0; mask < 2 ** keys.length; mask++) {
      const rec: Record<string, unknown> = { ...EMPTY };
      keys.forEach((k, i) => { if (mask & (1 << i)) rec[FILL_FIELDS[k]] = i % 2 ? "theirs" : 0; }); // 0 is a value too
      const z = zoho(rec); const before = structuredClone(z.live);
      expect((await z.crm.pushLeadData!("1", OWN, FULL)).status).toBe("written");
      keys.forEach((k, i) => { if (mask & (1 << i)) { expect(FILL_FIELDS[k] in z.sent()[0]!).toBe(false); expect(z.live[FILL_FIELDS[k]]).toBe(before[FILL_FIELDS[k]]); } else expect(z.live[FILL_FIELDS[k]]).toBe(FULL[k]); });
    }
  });
  it("the body holds only allowed names, whatever is passed in", async () => {
    const z = zoho(EMPTY); await z.crm.pushLeadData!("1", OWN, FULL);
    const ok = new Set<string>([...Object.values(SALES_OS_FIELDS), ...Object.values(FILL_FIELDS)]);
    expect(Object.keys(z.sent()[0]!).filter((k) => !ok.has(k))).toEqual([]);
    for (const bad of [{ Owner: "9" }, { Lead_Status: "Dead" }, { ownerId: "9" }, { constructor: "x" }, { __proto__x: 1 }]) {
      await expect(z.crm.pushLeadData!("1", { ...OWN, ...bad } as never, {})).rejects.toThrow(/not a Sales OS field/);
      await expect(z.crm.pushLeadData!("1", OWN, bad as never)).rejects.toThrow(/may not be filled/);
    }
    expect(z.puts.length).toBe(1);
  });
  it("someone fills the field between our read and our write: theirs stays", async () => {
    const z = zoho(EMPTY, { onRead: (n, live) => { if (n === 1) { live.Designation = "Typed by a person"; live.Modified_Time = "2026-12-24T12:59:00+05:30"; } } });
    expect((await z.crm.pushLeadData!("1", OWN, FULL)).status).toBe("written");
    expect(z.live.Designation).toBe("Typed by a person");
    expect("Designation" in z.sent()[1]!).toBe(false);
  });
  it("someone keeps changing it: nothing is written", async () => {
    let t = 0;
    const z = zoho(EMPTY, { onRead: (_n, live) => { live.Modified_Time = `2026-12-24T12:5${t++}:00+05:30`; } });
    expect((await z.crm.pushLeadData!("1", OWN, FULL)).status).toBe("busy");
    expect(z.live.Sales_OS_Tier).toBeUndefined();
  });
  it("a field hidden from us, or no modified time: never filled", async () => {
    const { Designation: _d, ...hidden } = EMPTY;
    const z = zoho(hidden); await z.crm.pushLeadData!("1", OWN, { title: "CEO" }); expect("Designation" in z.sent()[0]!).toBe(false);
    const y = zoho({ ...EMPTY, Modified_Time: undefined }); await y.crm.pushLeadData!("1", OWN, FULL); expect(Object.keys(y.sent()[0]!).every((k) => k.startsWith("Sales_OS_"))).toBe(true);
  });
  it("changed in the last seconds: waits instead of filling", async () => {
    const z = zoho({ ...EMPTY, Modified_Time: "2026-12-24T07:29:55+00:00" });
    expect((await z.crm.pushLeadData!("1", OWN, FULL)).status).toBe("busy"); expect(z.puts).toEqual([]);
    expect((await z.crm.pushLeadData!("1", OWN, {})).status).toBe("written");
  });
  it("rules in Zoho do not run unless asked; converted leads are left alone; the guard check is refused", async () => {
    const z = zoho(EMPTY);
    await z.crm.pushLeadData!("1", OWN, {}); expect((z.puts[0]!.body as { trigger: unknown }).trigger).toEqual([]);
    await z.crm.pushLeadData!("1", OWN, {}, { workflows: true }); expect((z.puts[1]!.body as { trigger: unknown }).trigger).toEqual([]); // it already had its Ready At
    const w = zoho({ ...EMPTY, Sales_OS_Ready_At: null }); await w.crm.pushLeadData!("1", OWN, {}, { workflows: true }); expect((w.puts[0]!.body as { trigger: unknown }).trigger).toEqual(["workflow"]);
    expect((await z.crm.pushLeadData!("1", OWN, {}, { pretendReadAt: "2026-12-24T01:00:00.000Z" })).status).toBe("busy");
    const c = zoho({ Converted__s: true }); expect((await c.crm.pushLeadData!("1", OWN, FULL)).status).toBe("converted"); expect(c.puts).toEqual([]);
  });
  it("taking back: empties only a field that still holds exactly what we wrote, and nothing else is in the body", async () => {
    const ours = Object.fromEntries(Object.entries(FULL).map(([k, v]) => [FILL_FIELDS[k as keyof LeadPushFill], v])), keys = Object.keys(FILL_FIELDS) as (keyof LeadPushFill)[];
    for (let mask = 0; mask < 2 ** keys.length; mask++) {
      const rec: Record<string, unknown> = { ...ours, Lead_Status: "Contacted" }; keys.forEach((k, i) => { if (mask & (1 << i)) rec[FILL_FIELDS[k]] = i % 2 ? "theirs" : null; });
      const z = zoho(rec), before = structuredClone(z.live), mine = keys.filter((_k, i) => !(mask & (1 << i))), r = await z.crm.clearLeadFill!("1", FULL);
      expect(r.cleared).toEqual(mine); expect(r.status).toBe(mine.length ? "cleared" : "nothing"); expect(z.puts.length).toBe(mine.length ? 1 : 0);
      if (mine.length) { expect(z.sent()[0]).toEqual(Object.fromEntries(mine.map((k) => [FILL_FIELDS[k], null]))); expect((z.puts[0]!.body as { trigger: unknown }).trigger).toEqual([]); expect(z.puts[0]!.headers).toHaveProperty("If-Unmodified-Since"); }
      for (const [f, v] of Object.entries(before)) if (f !== "Modified_Time" && !mine.some((k) => FILL_FIELDS[k] === f)) expect(z.live[f], f).toEqual(v);
    }
  });
  it("taking back: a change in between, a fresh change, a dry run, a converted lead or an unknown name writes nothing", async () => {
    const ours = { Designation: "CEO" };
    const a = zoho(ours, { onRead: (n, live) => { if (n === 1) { live.Designation = "Typed by a person"; live.Modified_Time = "2026-12-24T12:59:00+05:30"; } } }); expect(await a.crm.clearLeadFill!("1", { title: "CEO" })).toMatchObject({ status: "nothing", kept: { title: "Typed by a person" } }); expect(a.live.Designation).toBe("Typed by a person");
    const b = zoho({ ...ours, Modified_Time: "2026-12-24T07:29:55+00:00" }); expect((await b.crm.clearLeadFill!("1", { title: "CEO" })).status).toBe("busy"); expect(b.puts).toEqual([]);
    const c = zoho(ours); expect(await c.crm.clearLeadFill!("1", { title: "CEO" }, { dryRun: true })).toMatchObject({ status: "cleared", cleared: ["title"] }); expect(c.puts).toEqual([]);
    const d = zoho({ ...ours, Converted__s: true }); expect((await d.crm.clearLeadFill!("1", { title: "CEO" })).status).toBe("converted"); expect(d.puts).toEqual([]);
    const e = zoho({ ...ours, Modified_Time: undefined }); expect((await e.crm.clearLeadFill!("1", { title: "CEO" })).status).toBe("busy"); expect(e.puts).toEqual([]);
    for (const bad of [{ Owner: "9" }, { tier: "A" }, { Designation: "CEO" }, { constructor: "x" }]) await expect(c.crm.clearLeadFill!("1", bad as never)).rejects.toThrow(/may not be cleared/);
  });
  it("every other write is still refused", async () => { await expect(zoho({}).crm.updateLead("1", { title: "x" } as never)).rejects.toThrow(/read-only/); });
});
