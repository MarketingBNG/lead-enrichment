/** Fixes from the full Apollo comparison (3 Dec 2026): own title by LinkedIn, decision makers at the found website, platform "websites". */
import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { applyApolloFacts, samePerson, sameNamedCompany } from "../../src/research/contacts.js";
import { loadAppConfig } from "../../src/config/load.js";
import type { ResearchData } from "../../src/schemas/research.js";

const config = loadAppConfig(fileURLToPath(new URL("../../../config", import.meta.url)));
const data = (website: string | null, found = true) => ({ company: { found, website }, poc: { linkedinUrl: null, decisionMaker: "unknown" } }) as unknown as ResearchData;
const deps = (o: { people?: unknown[]; person?: unknown; domains?: string[] }) => ({
  config, clock: { now: () => new Date("2026-12-03T00:00:00Z") }, log: { warn: () => undefined },
  apollo: {
    searchPeople: async (q: { domain: string }) => { o.domains?.push(q.domain); return (o.people ?? []) as never; },
    searchPersonByLinkedin: async () => (o.person ?? null) as never,
  },
}) as never;

describe("free Apollo facts", () => {
  it("searches decision makers at the website research found when the lead gave none", async () => {
    const domains: string[] = [];
    const out = await applyApolloFacts(deps({ domains, people: [{ apolloId: "p1", firstName: "Maanav", lastName: "Mi***a", title: "Director", orgName: "TechHire Global" }] }),
      { company: "TechHire", email: "x@gmail.com" }, undefined, data("https://www.techhireglobal.com/about"), [], "Ravi Rao");
    expect(domains).toEqual(["techhireglobal.com"]);
    expect(out.decisionMakers?.map((d) => d.name)).toEqual(["Maanav Mi***a"]);
    expect(out.apolloCompany).toEqual({ name: "TechHire Global", people: 1 });
  });
  it("a platform address is not the company website and is never searched", async () => {
    const domains: string[] = [];
    const out = await applyApolloFacts(deps({ domains }), { company: "Satyam Agencies" }, undefined, data("https://www.indiamart.com/satyam"), [], "Ravi Rao");
    expect(domains).toEqual([]);
    expect(out.company.website).toBeNull();
  });
  it("takes the contact's own title from the LinkedIn profile only at the same employer and for the same person", async () => {
    const person = { apolloId: "a9", firstName: "Chethan", lastName: "Narasimhamurthy", title: "Founder & CEO", orgName: "PESILO" };
    const lead = { company: "Pesilo Technologies", linkedinUrl: "https://www.linkedin.com/in/chethan" };
    expect((await applyApolloFacts(deps({ person }), lead, undefined, data(null, false), [], "Chethan Narasimhamurthy")).apolloPoc?.title).toBe("Founder & CEO");
    expect((await applyApolloFacts(deps({ person }), { ...lead, company: "Natsoft" }, undefined, data(null, false), [], "Chethan Narasimhamurthy")).apolloPoc).toBeUndefined();
    expect((await applyApolloFacts(deps({ person }), lead, undefined, data(null, false), [], "Akash Rachamalla")).apolloPoc).toBeUndefined();
  });
  it("no company domain (Gmail): searches Apollo by name and company; only the same person at that company counts (Anjali Raikwar)", async () => {
    const queries: unknown[] = [];
    const withName = (people: unknown[]) => ({ ...(deps({}) as object), apollo: { searchPeople: async () => [], searchPersonByLinkedin: async () => null,
      searchPersonByName: async (q: unknown) => { queries.push(q); return people as never; } } }) as never;
    const hit = { apolloId: "a1", firstName: "Anjali", lastName: "Ra***r", title: "Co-Founder", orgName: "Finearray & co." };
    const lead = { company: "Finearray & co.", email: "a@gmail.com" };
    const out = await applyApolloFacts(withName([hit]), lead, undefined, data(null, false), [], "Anjali Raikwar");
    expect(queries).toEqual([{ name: "Anjali Raikwar", company: "Finearray & co." }]);
    expect(out.apolloPoc?.title).toBe("Co-Founder");
    expect(out.apolloCompany).toEqual({ name: "Finearray & co.", people: 1 });
    expect(out.apolloNameSearchedAt).toBeTruthy();
    // Same name at another employer, or another person at that employer: not her.
    expect((await applyApolloFacts(withName([{ ...hit, orgName: "HCLTech" }]), lead, undefined, data(null, false), [], "Anjali Raikwar")).apolloPoc).toBeUndefined();
    expect((await applyApolloFacts(withName([{ ...hit, firstName: "Priya" }]), lead, undefined, data(null, false), [], "Anjali Raikwar")).apolloPoc).toBeUndefined();
    // A one-word name or a generic company is never searched.
    queries.length = 0;
    await applyApolloFacts(withName([hit]), lead, undefined, data(null, false), [], "Anjali");
    await applyApolloFacts(withName([hit]), { company: "Self employed" }, undefined, data(null, false), [], "Anjali Raikwar");
    expect(queries).toEqual([]);
  });
  it("name search matches strictly: the same company name and the same person, not one shared word (6 Dec 2026 run)", () => {
    // Kept in the run: same company, or the lead's name followed by more.
    for (const [a, b] of [["Finearray & co.", "Finearray & co."], ["Marktine Technology", "Marktine Technology Solutions Pvt Ltd"], ["Tcs", "TCS"],
      ["Embroshyal private limited", "Embroshyal Private Limited"], ["Galway", "Galway Official"]]) expect(sameNamedCompany(a, b), `${a} / ${b}`).toBe(true);
    // Wrong in the run: one shared word, generic names, a short name followed by more.
    for (const [a, b] of [["business", "Orange Business"], ["farmer", "Farmer Brothers"], ["digital marketing", "Digital Marketing"], ["Self", "Self."],
      ["Alok enterprise", "mTraction Enterprise"], ["Zion", "Zion Werkstatt Pvt. Ltd."]]) expect(sameNamedCompany(a, b), `${a} / ${b}`).toBe(false);
    expect(samePerson("Anjali Raikwar", "Anjali", "Ra***r")).toBe(true);
    expect(samePerson("Anjali Raikwar", "Anjali", "Raikwar")).toBe(true);
    expect(samePerson("Anjali Raikwar", "Anjali", "Ro***r")).toBe(false);
    expect(samePerson("Anjali Raikwar", "Anjali", "Ra***t")).toBe(false);
    expect(samePerson("Anjali Raikwar", "Anita", "Ra***r")).toBe(false);
    expect(samePerson("Anjali", "Anjali", "Ra***r")).toBe(false);
  });
});
