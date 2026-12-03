/** Fixes from the full Apollo comparison (3 Dec 2026): own title by LinkedIn, decision makers at the found website, platform "websites". */
import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { applyApolloFacts } from "../../src/research/contacts.js";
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
});
