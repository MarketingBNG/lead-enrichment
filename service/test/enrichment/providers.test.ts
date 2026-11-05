import { describe, expect, it } from "vitest";
import { createApolloEnricher, apolloMatchParams } from "../../src/adapters/apollo/index.js";
import { createClayEnricher } from "../../src/adapters/clay/index.js";
import { TransientError } from "../../src/ports/index.js";
import type { Lead } from "../../src/schemas/canonical.js";

const lead = (o: Partial<Lead> = {}): Lead => ({
  id: "Z1", source: "legacy", company: "Acme", lastName: "Doe", firstName: "Jane", status: null,
  salesOsManaged: false, converted: false, consent: { emailOptOut: false, whatsappConsent: false }, ...o,
} as Lead);

function mockFetch(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe("Apollo enricher", () => {
  it("match params: email, else LinkedIn, else name+domain", () => {
    expect(apolloMatchParams(lead({ email: "j@acme.com", linkedinUrl: "x" }))).toEqual({ email: "j@acme.com" });
    expect(apolloMatchParams(lead({ linkedinUrl: "https://linkedin.com/in/j" }))).toEqual({ linkedin_url: "https://linkedin.com/in/j" });
    expect(apolloMatchParams(lead({ domain: "https://www.Acme.com/x" }))).toEqual({ first_name: "Jane", last_name: "Doe", domain: "acme.com" });
    expect(apolloMatchParams(lead({ lastName: "", company: "" }))).toBeNull();
  });

  it("calls people/match without reveals and normalizes the person", async () => {
    const { f, calls } = mockFetch(200, { person: {
      title: "CFO", seniority: "c_suite", linkedin_url: "https://linkedin.com/in/j", match_confidence: "high",
      organization: { estimated_num_employees: 120, industry: "fintech", primary_domain: "acme.com", country: "India", annual_revenue: 5e6, technology_names: ["NetSuite"] },
    } });
    const e = createApolloEnricher({ apiKey: "k", baseUrl: "https://api.apollo.io/", fetch: f });
    const r = await e.enrich({ requestId: "enr_1", lead: lead({ email: "j@acme.com" }) });
    expect(calls[0]!.url).toBe("https://api.apollo.io/api/v1/people/match");
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body).toMatchObject({ email: "j@acme.com", reveal_personal_emails: false, reveal_phone_number: false });
    expect((calls[0]!.init.headers as Record<string, string>)["x-api-key"]).toBe("k");
    expect(r).toMatchObject({ status: "done", data: { title: "CFO", employeeCount: 120, companyDomain: "acme.com", companyRevenue: 5e6, technologies: ["NetSuite"] } });
  });

  it("no person => not_found uncharged; 429 => TransientError; disabled without a key", async () => {
    expect(await createApolloEnricher({ apiKey: "k", baseUrl: "https://a", fetch: mockFetch(200, { person: null }).f })
      .enrich({ requestId: "x", lead: lead({ email: "a@b.c" }) })).toEqual({ status: "not_found", charged: false });
    await expect(createApolloEnricher({ apiKey: "k", baseUrl: "https://a", fetch: mockFetch(429, {}).f })
      .enrich({ requestId: "x", lead: lead({ email: "a@b.c" }) })).rejects.toBeInstanceOf(TransientError);
    expect(createApolloEnricher({ apiKey: "", baseUrl: "https://a", fetch: mockFetch(200, {}).f }).enabled()).toBe(false);
  });
});

describe("Clay enricher", () => {
  it("posts the row to the table webhook and stays pending", async () => {
    const { f, calls } = mockFetch(200, {});
    const e = createClayEnricher({ tableWebhookUrl: "https://api.clay.com/v3/sources/webhook/abc", tableWebhookToken: "tok", fetch: f });
    expect(await e.enrich({ requestId: "enr_9", lead: lead({ email: "j@acme.com", domain: "acme.com" }) })).toEqual({ status: "pending" });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      zoho_lead_id: "Z1", request_id: "enr_9", email: "j@acme.com", first_name: "Jane", last_name: "Doe",
      company: "Acme", domain: "acme.com", linkedin_url: null,
    });
    expect((calls[0]!.init.headers as Record<string, string>)["x-clay-webhook-auth"]).toBe("tok");
    expect(createClayEnricher({ fetch: f }).enabled()).toBe(false);
  });
});
