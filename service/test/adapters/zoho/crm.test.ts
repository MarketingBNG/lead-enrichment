import { describe, expect, it } from "vitest";
import { createZohoCrm } from "../../../src/adapters/zoho/crm.js";
import { ZohoValidationError } from "../../../src/adapters/zoho/http.js";
import { OutcomeUnknownError } from "../../../src/ports/index.js";
import { env, fakeClock, json, mapping, mockFetch, policy, silentLog } from "./helpers.js";
import type { ZohoMapping } from "../../../src/config/schema.js";

const deal = {
  id: "D1", Deal_Name: "Acme", Stage: "Discovery", Sales_OS_Managed: true,
  Problem_Statement: "Manual close", Use_Case: "Close automation", Buying_Timeline_Bucket: "30-90d",
  Budget_Signal: "Mentioned", Next_Action_At: "2026-11-10T09:00:00+05:30", Stakeholders: "CFO",
};

function crmWith(routes: Parameters<typeof mockFetch>[0], m: ZohoMapping = mapping) {
  const mf = mockFetch(routes);
  const crm = createZohoCrm({ env, mapping: m, policy, clock: fakeClock(), log: silentLog, fetch: mf.fetch, coqlPageSize: 2, sleep: async () => {} });
  return { crm, mf };
}

describe("zoho crm transitionStage", () => {
  it("uses the Blueprint API when a transition id is configured", async () => {
    const m = { ...mapping, blueprint: { enabled: true, transitionIds: { qualified_opportunity: "T42" } } };
    const { crm, mf } = crmWith([
      [/GET .*\/Deals\/D1/, () => json(200, { data: [deal] })],
      [/PUT .*\/Deals\/D1\/actions\/blueprint/, () => json(200, { code: "SUCCESS", status: "success" })],
    ], m);
    await crm.transitionStage("D1", "qualified_opportunity", { stageEvidence: "BANT ok" });
    const put = mf.calls.find((c) => c.method === "PUT")!;
    expect(put.url).toMatch(/\/crm\/v8\/Deals\/D1\/actions\/blueprint$/);
    expect(put.body).toEqual({ blueprint: [{ transition_id: "T42", data: { Stage_Evidence: "BANT ok" } }] });
  });

  it("falls back to a Stage field update when no transition id is configured", async () => {
    const { crm, mf } = crmWith([
      [/GET .*\/Deals\/D1/, () => json(200, { data: [deal] })],
      [/PUT .*\/Deals\/D1$/, () => json(200, { data: [{ code: "SUCCESS", status: "success", details: { id: "D1" } }] })],
    ]);
    await crm.transitionStage("D1", "qualified_opportunity", {});
    const put = mf.calls.find((c) => c.method === "PUT")!;
    expect(put.body).toEqual({ data: [{ Stage: "Qualified Deal" }] });
  });

  it("rejects locally with the missing evidence fields and never calls Zoho to write", async () => {
    const { crm, mf } = crmWith([[/GET .*\/Deals\/D1/, () => json(200, { data: [deal] })]]);
    const err = await crm.transitionStage("D1", "proposal", {}).catch((e) => e);
    expect(err).toBeInstanceOf(ZohoValidationError);
    expect(err.missingFields).toEqual(["amount", "stageEvidence"]);
    expect(mf.calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("surfaces a Zoho Blueprint/mandatory-field rejection as ZohoValidationError", async () => {
    const { crm } = crmWith([
      [/GET .*\/Deals\/D1/, () => json(200, { data: [deal] })],
      [/PUT/, () => json(400, { data: [{ code: "MANDATORY_NOT_FOUND", status: "error", message: "required", details: { api_name: "Amount" } }] })],
    ]);
    await expect(crm.transitionStage("D1", "qualified_opportunity", {})).rejects.toBeInstanceOf(ZohoValidationError);
  });

  it("refuses stage changes through updateOpportunity", async () => {
    const { crm } = crmWith([]);
    await expect(crm.updateOpportunity("D1", { stage: "won" })).rejects.toBeInstanceOf(ZohoValidationError);
  });
});

describe("zoho crm queries", () => {
  it("paginates COQL for listActiveLeads", async () => {
    const pages = [
      { data: [{ id: "1", Last_Name: "A", Company: "X", Lead_Status: "Assigned", Sales_OS_Managed: true }, { id: "2", Last_Name: "B", Company: "X", Lead_Status: "Contacted" }], info: { more_records: true } },
      { data: [{ id: "3", Last_Name: "C", Company: "X", Lead_Status: "Engaged" }], info: { more_records: false } },
    ];
    let i = 0;
    const { crm, mf } = crmWith([[/POST .*\/coql$/, () => json(200, pages[i++])]]);
    const leads = await crm.listActiveLeads();
    expect(leads.map((l) => l.id)).toEqual(["1", "2", "3"]);
    const q0 = (mf.calls[0]!.body as { select_query: string }).select_query;
    expect(q0).toMatch(/from Leads where Sales_OS_Managed = true and Lead_Status in \('New \/ Enriched', 'Qualified', 'Assigned', 'Contacted', 'Engaged'\)/);
    expect(q0).toMatch(/limit 0, 2$/);
    expect((mf.calls[1]!.body as { select_query: string }).select_query).toMatch(/limit 2, 2$/);
  });

  it("maps user roles", async () => {
    const { crm } = crmWith([[/GET .*\/users/, () => json(200, { users: [
      { id: "u1", full_name: "Admin", email: "a@x.com", status: "active", profile: { name: "Administrator" }, role: { name: "CEO" } },
      { id: "u2", full_name: "Mgr", email: "m@x.com", status: "active", profile: { name: "Standard" }, role: { name: "Sales Manager" } },
      { id: "u3", full_name: "Rep", email: "r@x.com", status: "active", profile: { name: "Standard" }, role: { name: "Sales Rep" } },
    ], info: { more_records: false } })]]);
    expect((await crm.listUsers()).map((u) => u.role)).toEqual(["ops_admin", "manager", "salesperson"]);
  });

  it("findMatches searches by email and treats 204 as no match", async () => {
    const { crm, mf } = crmWith([
      [/Leads\/search.*email=/, () => json(200, { data: [{ id: "L1", Last_Name: "Lee", Company: "Acme", Email: "a@acme.com" }] })],
      [/Contacts\/search/, () => new Response(null, { status: 204 })],
    ]);
    const r = await crm.findMatches({ email: "a@acme.com" });
    expect(r.leads.map((l) => l.id)).toEqual(["L1"]);
    expect(r.contacts).toEqual([]);
    expect(mf.calls).toHaveLength(2);
  });
});

describe("zoho crm writes", () => {
  it("createLead upserts on Source_Record_Id with Sales_OS_Managed=true", async () => {
    const { crm, mf } = crmWith([
      [/POST .*\/Leads\/upsert/, () => json(200, { data: [{ code: "SUCCESS", status: "success", action: "insert", details: { id: "L9" } }] })],
      [/GET .*\/Leads\/L9/, () => json(200, { data: [{ id: "L9", Last_Name: "Lee", Company: "Acme", Sales_OS_Managed: true, Enrichment_Source: "Clay" }] })],
    ]);
    const l = await crm.createLead({ source: "clay", sourceRecordId: "c1", company: "Acme", lastName: "Lee", status: "new_enriched", salesOsManaged: false, converted: false, consent: { emailOptOut: false, whatsappConsent: false } });
    expect(l.id).toBe("L9");
    const body = mf.calls[0]!.body as { data: Record<string, unknown>[]; duplicate_check_fields: string[] };
    expect(body.data[0]!.Sales_OS_Managed).toBe(true);
    expect(body.duplicate_check_fields).toEqual(["Source_Record_Id"]);
  });

  it("convertLead creates the Deal at Discovery with the managed flag", async () => {
    const { crm, mf } = crmWith([[/actions\/convert/, () => json(200, { data: [{ code: "SUCCESS", status: "success", details: { Contacts: { id: "C1" }, Deals: { id: "D1" }, Accounts: { id: "A1" } } }] })]]);
    expect(await crm.convertLead("L1", "Acme - Advisory")).toEqual({ accountId: "A1", contactId: "C1", opportunityId: "D1" });
    const body = mf.calls[0]!.body as { data: { Deals: Record<string, unknown> }[] };
    expect(body.data[0]!.Deals).toMatchObject({ Deal_Name: "Acme - Advisory", Stage: "Discovery", Sales_OS_Managed: true });
    expect(body.data[0]!.Deals.Closing_Date).toBe("2026-12-05");
  });

  it("sendEmail sends from the owner's address; a timeout is OutcomeUnknownError with a single attempt", async () => {
    const { crm, mf } = crmWith([
      [/GET .*\/users/, () => json(200, { users: [{ id: "U1", full_name: "Rep", email: "rep@example.com", status: "active" }] })],
      [/send_mail/, () => { throw Object.assign(new Error("timed out"), { name: "TimeoutError" }); }],
    ]);
    const req = { approvalId: "r1", to: "ann@acme.com", subject: "Hi", body: "Hello", fromUserId: "U1", linked: { type: "lead" as const, id: "L1" } };
    await expect(crm.sendEmail(req)).rejects.toBeInstanceOf(OutcomeUnknownError);
    const sends = mf.calls.filter((c) => c.url.includes("send_mail"));
    expect(sends).toHaveLength(1);
    expect((sends[0]!.body as { data: { from: { email: string } }[] }).data[0]!.from.email).toBe("rep@example.com");
  });

  it("sendEmail returns the message id on success", async () => {
    const { crm } = crmWith([
      [/GET .*\/users/, () => json(200, { users: [{ id: "U1", full_name: "Rep", email: "rep@example.com", status: "active" }] })],
      [/send_mail/, () => json(200, { data: [{ code: "SUCCESS", status: "success", details: { message_id: "m1" } }] })],
    ]);
    const r = await crm.sendEmail({ approvalId: "r1", to: "a@b.com", subject: "s", body: "b", fromUserId: "U1", linked: { type: "opportunity", id: "D1" } });
    expect(r.messageId).toBe("m1");
  });

  it("upsertConversation targets the mapped custom module on providerRef", async () => {
    const { crm, mf } = crmWith([[/POST .*\/Conversations\/upsert/, () => json(200, { data: [{ status: "success", details: { id: "CV1" } }] })]]);
    expect(await crm.upsertConversation({ opportunityId: "D1", providerRef: "ff1", meetingTime: "2026-11-05T10:00:00Z", summary: "s", confidence: "high" })).toEqual({ id: "CV1" });
    const body = mf.calls[0]!.body as { data: Record<string, unknown>[]; duplicate_check_fields: string[] };
    expect(body.duplicate_check_fields).toEqual(["Provider_Ref"]);
    expect(body.data[0]).toMatchObject({ Deal: { id: "D1" }, Confidence: "High", Meeting_Time: "2026-11-05T10:00:00+00:00" });
  });
});

describe("COQL condition grouping", () => {
  it("brackets every join past the second condition (Zoho rejects a and b and c)", async () => {
    const { coqlAnd } = await import("../../../src/adapters/zoho/crm.js");
    expect(coqlAnd(["a = 1"])).toBe("a = 1");
    expect(coqlAnd(["a = 1", "b = 2"])).toBe("a = 1 and b = 2");
    expect(coqlAnd(["a = 1", "b = 2", "c = 3", "d = 4"])).toBe("((a = 1 and b = 2) and c = 3) and d = 4");
    expect(coqlAnd(["x", "y", "z"], "or")).toBe("(x or y) or z");
  });
});
