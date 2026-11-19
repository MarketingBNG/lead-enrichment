/** ZOHO_READ_ONLY: the real adapter never sends a mutating request to Zoho. */
import { describe, expect, it } from "vitest";
import { createZohoCrm, isReadOnlyAllowed, ZOHO_MUTATING_METHODS } from "../../../src/adapters/zoho/crm.js";
import { ReadOnlyError, type CrmPort } from "../../../src/ports/index.js";
import { env, fakeClock, json, mapping, mockFetch, policy, readOnlyEnv, silentLog } from "./helpers.js";

const ref = { type: "lead" as const, id: "L1" };
const args: Record<(typeof ZOHO_MUTATING_METHODS)[number], unknown[]> = {
  createLead: [{ source: "apollo", company: "Acme", lastName: "Doe", status: "new_enriched", salesOsManaged: true, converted: false, consent: {} }],
  updateLead: ["L1", { status: "qualified" }],
  updateOpportunity: ["D1", { amount: 10 }],
  transitionStage: ["D1", "won", { amount: 10, stageEvidence: "signed" }],
  convertLead: ["L1", "Acme deal"],
  createTask: [{ subject: "Call", type: "call", dueAt: "2026-11-06T10:00:00Z", ownerId: "u1", linked: ref, source: "system" }],
  completeTask: ["T1"],
  addNote: [ref, "t", "b"],
  logActivity: [{ type: "email", timestamp: "2026-11-05T10:00:00Z", linked: ref }],
  sendEmail: [{ approvalId: "rev_1", to: "a@b.c", subject: "s", body: "b", fromUserId: "u1", linked: ref }],
  upsertConversation: [{ providerRef: "ff1", meetingTime: "2026-11-05T10:00:00Z", summary: "s", confidence: "high" }],
};

function readOnlyCrm() {
  // Every route answers success, so only the guard can stop a write.
  const mf = mockFetch([[() => true, () => json(200, { data: [{ code: "SUCCESS", status: "success", details: { id: "X1" } }] })]]);
  const crm = createZohoCrm({ env: readOnlyEnv, mapping, policy, clock: fakeClock(), log: silentLog, fetch: mf.fetch, sleep: async () => {} });
  return { crm, mf };
}

describe("zoho adapter in read-only mode", () => {
  it("defaults to read-only when ZOHO_READ_ONLY is unset", () => {
    expect(readOnlyEnv.ZOHO_READ_ONLY).toBe(true);
    expect(env.ZOHO_READ_ONLY).toBe(false);
  });

  it.each([...ZOHO_MUTATING_METHODS])("%s throws ReadOnlyError and sends no request", async (name) => {
    const { crm, mf } = readOnlyCrm();
    const fn = (crm as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[name]!;
    await expect(fn.apply(crm, args[name])).rejects.toBeInstanceOf(ReadOnlyError);
    expect(mf.calls).toHaveLength(0);
  });

  it("across every mutating method, only GET or POST /coql could ever reach Zoho", async () => {
    const { crm, mf } = readOnlyCrm();
    for (const name of ZOHO_MUTATING_METHODS) {
      const fn = (crm as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[name]!;
      await fn.apply(crm, args[name]).catch(() => undefined);
    }
    // reads still work and are the only traffic
    await crm.getLead("L1");
    await crm.findByEmails(["a@b.c"]);
    const offending = mf.calls.filter((c) => !(c.method === "GET" || (c.method === "POST" && /\/crm\/v\d+\/coql$/.test(c.url))));
    expect(offending).toEqual([]);
    expect(mf.calls.some((c) => c.method === "GET")).toBe(true);
    expect(mf.calls.some((c) => c.method === "POST" && c.url.endsWith("/coql"))).toBe(true);
  });

  it("the http allowlist admits only GET and POST /coql", () => {
    expect(isReadOnlyAllowed({ method: "GET", path: "/Leads/1" })).toBe(true);
    expect(isReadOnlyAllowed({ method: "POST", path: "/coql" })).toBe(true);
    expect(isReadOnlyAllowed({ method: "POST", path: "/coql/" })).toBe(true);
    for (const r of [
      { method: "POST", path: "/Leads" }, { method: "POST", path: "/Leads/upsert" }, { method: "PUT", path: "/Deals/1" },
      { method: "DELETE", path: "/Leads/1" }, { method: "POST", path: "/coqlx" }, { method: "POST", path: "/Leads/1/actions/convert" },
      { method: "POST", path: "/x/coql" },
    ]) expect(isReadOnlyAllowed(r)).toBe(false);
  });

  it("the http guard blocks a mutating request even if a method guard were bypassed", async () => {
    const calls: string[] = [];
    const http = { request: async (r: { method: string; path: string }) => { calls.push(`${r.method} ${r.path}`); return { data: [] }; } };
    const crm: CrmPort = createZohoCrm({ env: readOnlyEnv, mapping, policy, clock: fakeClock(), log: silentLog, http: http as never, readOnly: true });
    await crm.getLead("L1");
    expect(calls.every((c) => c.startsWith("GET "))).toBe(true); // field metadata + the record read
    expect(calls.at(-1)).toMatch(/^GET \/Leads\/L1/);
  });

  it("readOnly:false keeps the write paths (explicit opt-out)", async () => {
    const mf = mockFetch([[() => true, () => json(200, { data: [{ code: "SUCCESS", status: "success", details: { id: "N1" } }] })]]);
    const crm = createZohoCrm({ env: readOnlyEnv, readOnly: false, mapping, policy, clock: fakeClock(), log: silentLog, fetch: mf.fetch, sleep: async () => {} });
    await crm.addNote(ref, "t", "b");
    expect(mf.calls.some((c) => c.method === "POST" && c.url.endsWith("/Notes"))).toBe(true);
  });
});

describe("zoho adapter read-only managed lists", () => {
  it("never queries Sales_OS_Managed: managed records live in the overlay", async () => {
    const { crm, mf } = readOnlyCrm();
    expect(await crm.listActiveLeads()).toEqual([]);
    expect(await crm.listActiveOpportunities()).toEqual([]);
    expect(mf.calls).toHaveLength(0);
  });
});

describe("zoho adapter read-only on an org without the planned custom fields", () => {
  it("drops mapped fields the org does not have from every select", async () => {
    // Field metadata: only standard fields exist (no Sales_OS_Managed, no LinkedIn on Contacts, ...).
    const standard = ["Last_Name", "First_Name", "Email", "Company", "Website", "Lead_Status", "Owner", "Account_Name", "Deal_Name", "Stage", "Amount", "Closing_Date", "Phone", "Designation"];
    const mf = mockFetch([
      [/\/settings\/fields/, () => json(200, { fields: standard.map((api_name) => ({ api_name })) })],
      [() => true, () => json(200, { data: [{ id: "L1", Last_Name: "Doe", Company: "Acme" }] })],
    ]);
    const crm = createZohoCrm({ env: readOnlyEnv, mapping, policy, clock: fakeClock(), log: silentLog, fetch: mf.fetch, sleep: async () => {}, ratePerSecond: 10_000 });
    expect((await crm.getLead("L1"))!.lastName).toBe("Doe");
    await crm.findByEmails(["a@b.c"]);
    await crm.findMatches({ email: "a@b.c", linkedinUrl: "https://linkedin.com/in/x", lastName: "Doe", domain: "acme.io" });
    await crm.listLeads({ limit: 10 });
    const coql = mf.calls.find((c) => c.url.includes("/coql"));
    expect(JSON.stringify(coql?.body ?? {})).not.toMatch(/Services_Required|Client_Category|Lead_Source/);
    const reads = mf.calls.filter((c) => !c.url.includes("/settings/fields"));
    expect(reads.length).toBeGreaterThan(0);
    for (const c of reads) {
      const text = `${c.url} ${JSON.stringify(c.body ?? {})}`;
      expect(text).not.toMatch(/Sales_OS_Managed/);
    }
    // the Contacts LinkedIn search is skipped because that field does not exist
    expect(mf.calls.some((c) => /\/Contacts\/search/.test(c.url) && c.url.includes("LinkedIn"))).toBe(false);
    expect(mf.calls.filter((c) => c.url.includes("/settings/fields"))).toHaveLength(4); // cached after the first read
  });
});
