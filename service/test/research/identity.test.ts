/** Fixes from the Apollo/Clay comparison (1 Dec 2026): company from title, company from LinkedIn, no famous-CEO results. */
import { describe, expect, it } from "vitest";
import { companyFromTitle, withInferredCompany } from "../../src/research/identity.js";
import { createApollo } from "../../src/adapters/apollo/client.js";

const kvMap = new Map<string, string>();
const deps = (hit: unknown, calls = { n: 0 }) => ({
  stores: { kv: { get: async (k: string) => kvMap.get(k) ?? null, set: async (k: string, v: string) => { kvMap.set(k, v); } } },
  log: { warn: () => undefined },
  apollo: { searchPersonByLinkedin: async () => { calls.n++; return hit as never; } },
}) as never;

describe("company inference", () => {
  it("reads the employer from the title", () => {
    expect(companyFromTitle("Head of Sales at Shalby Home Care")).toBe("Shalby Home Care");
    expect(companyFromTitle("CFO @ Acme Pvt Ltd")).toBe("Acme Pvt Ltd");
    expect(companyFromTitle("Founder")).toBeUndefined();
    expect(companyFromTitle("Working at home")).toBeUndefined();
  });

  it("fills company and domain from the LinkedIn profile once, then from cache", async () => {
    const calls = { n: 0 };
    const lead = { id: "L1", firstName: "Jitendra", linkedinUrl: "https://www.linkedin.com/in/jsaklani" } as never;
    const d = deps({ apolloId: "a", firstName: "Jitendra", title: "Manager", orgName: "Chambal Fertilisers", orgDomain: "chambalfertilisers.com" }, calls);
    const out = await withInferredCompany(d, lead) as { company?: string; domain?: string; title?: string };
    expect(out).toMatchObject({ company: "Chambal Fertilisers", domain: "chambalfertilisers.com", title: "Manager" });
    await withInferredCompany(d, lead);
    expect(calls.n).toBe(1);
  });

  it("leaves a lead with a company alone", async () => {
    const lead = { id: "L2", company: "Acme", linkedinUrl: "https://linkedin.com/in/x" } as never;
    expect(await withInferredCompany(deps(null), lead)).toBe(lead);
  });
});

describe("apollo decision-maker search", () => {
  const mk = (people: unknown[]) => {
    const calls: string[] = [];
    const fetch = (async (_u: string, init: { body: string }) => { calls.push(init.body); return new Response(JSON.stringify({ people }), { status: 200 }); }) as never;
    return { apollo: createApollo({ apiKey: "k", baseUrl: "https://api.apollo.test", fetch, clock: { now: () => new Date() }, query: {} } as never), calls };
  };
  it("does not search a junk domain (no famous CEOs)", async () => {
    const { apollo, calls } = mk([{ id: "1", first_name: "Larry", title: "CEO", organization: { primary_domain: "blackrock.com" } }]);
    expect(await apollo.searchPeople!({ domain: "no", seniorities: ["owner"] })).toEqual([]);
    expect(calls).toHaveLength(0);
  });
  it("drops people whose employer is another domain", async () => {
    const { apollo } = mk([
      { id: "1", first_name: "Larry", title: "CEO", organization: { primary_domain: "blackrock.com" } },
      { id: "2", first_name: "Asha", title: "Founder", organization: { primary_domain: "acme.in" } },
    ]);
    const r = await apollo.searchPeople!({ domain: "www.acme.in", seniorities: ["owner"] });
    expect(r.map((p) => p.firstName)).toEqual(["Asha"]);
  });
});

describe("apollo name search", () => {
  it("drops characters Apollo rejects (\"invalid character: [\", \"Unclosed quotation mark\")", async () => {
    const bodies: string[] = [];
    const fetch = (async (_u: string, init: { body: string }) => { bodies.push(init.body); return new Response(JSON.stringify({ people: [] }), { status: 200 }); }) as never;
    const apollo = createApollo({ apiKey: "k", baseUrl: "https://api.apollo.test", fetch, clock: { now: () => new Date() }, query: {} } as never);
    await apollo.searchPersonByName!({ name: "Ravi O'Neil", company: "Acme [India] (Pvt) Ltd: \"R&D\" Wing*" });
    expect(JSON.parse(bodies[0]!).q_keywords).toBe("Ravi O Neil Acme India Pvt Ltd R&D Wing");
    await apollo.searchPersonByName!({ name: "प्रिया कुमार", company: "சென்னை [Tech]" }); // vowel signs are kept
    expect(JSON.parse(bodies[1]!).q_keywords).toBe("प्रिया कुमार சென்னை Tech");
  });
});
