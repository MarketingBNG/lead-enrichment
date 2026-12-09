/**
 * Decision-maker rules of 8 Dec 2026 (each behind a gate switch, off by default): another confirmed decision maker at the
 * company, a strong company with nobody found yet, one solid source for Tier A, big-employer staff, research that contradicts itself.
 */
import { describe, expect, it } from "vitest";
import { loadAppConfig } from "../../src/config/load.js";
import { confirmedOtherDm, contactTiedToCompany, decideGate, isBigEmployer, ownerLevelTitle, researchContradiction, triage } from "../../src/core/gate.js";
import type { DecisionMakerContact, ResearchData } from "../../src/schemas/research.js";
import { EnrichmentConfig, type AppConfig } from "../../src/config/schema.js";
import { CONFIG_DIR } from "../helpers/deps.js";
import { lead } from "./fixtures.js";

const loaded = loadAppConfig(CONFIG_DIR);
// Baseline: the rules before the switches were turned on (9 Dec 2026, R03 included); each test switches on what it checks.
const OFF = { otherDmRelease: false, strongCompanyFindDm: false, roleOneSolidSource: false, bigEmployerGuard: false, consistencyCheck: false, freshTriggersOnly: false, revenueStatedOnly: false };
const shipped: AppConfig = { ...loaded, enrichment: { ...loaded.enrichment, gate: { ...loaded.enrichment.gate, ...OFF } } };
const now = new Date("2026-12-08T10:00:00Z");
const withGate = (over: Partial<AppConfig["enrichment"]["gate"]>): AppConfig => ({ ...shipped, enrichment: { ...shipped.enrichment, gate: { ...shipped.enrichment.gate, ...over } } });
const ALL_ON = { otherDmRelease: true, strongCompanyFindDm: true, roleOneSolidSource: true, bigEmployerGuard: true, consistencyCheck: true };

const DIRECTOR: DecisionMakerContact = { name: "Sunil Mehta", title: "Director", decisionMaker: "yes", source: "apollo", apolloId: "a1" };

function research(over: Partial<ResearchData> & { company?: Partial<ResearchData["company"]> } = {}): ResearchData {
  const { company, ...rest } = over;
  return {
    company: {
      found: true, summary: "Acme makes accounting software for SMEs.", industry: "Software", employeeRange: "51-200", hqCountry: "US",
      usPresence: "yes", indiaPresence: "yes", crossBorderEvidence: [], website: "acme.com", signals: [], publiclyListed: false, ...company,
    },
    poc: { decisionMaker: "unknown", confirmedTitle: null, reasoning: "r", linkedinFound: false },
    sources: [{ url: "https://acme.com/about", note: "about page" }], confidence: "medium",
    siteCheck: { status: "live", url: "https://acme.com", checkedAt: now.toISOString() },
    ...rest,
  };
}
// A strong lead: US expansion is a Tier A reason; the generic mailbox leaves the contact's role unknown.
const strong = { triggers: [{ type: "us_expansion" as const, detail: "Opening a US office", date: null, sourceUrl: "https://acme.com/news" }] } as Partial<ResearchData>;
const person = (over: Parameters<typeof lead>[0] = {}) => lead({ title: "", email: "info@acme.com", phone: "+14155550100", country: "US", employeeCount: 50, industry: "Software", ...over });
const decide = (l: ReturnType<typeof lead>, r: ResearchData, cfg: AppConfig) => decideGate({ lead: l, tier0: triage(l, cfg), research: r, cfg, now });

describe("otherDmRelease: another decision maker at the company", () => {
  it("off: an unknown role at a strong company waits for a person, as before", () => {
    const g = decide(person(), research({ decisionMakers: [DIRECTOR] }), shipped);
    expect(g.outcome).toBe("hold");
    expect(g.reasons).toEqual(["dm_unknown", "needs_review"]);
  });
  it("on: a decision maker Apollo finds at the company's website releases the lead, in Tier B, named on the card", () => {
    const g = decide(person(), research({ decisionMakers: [DIRECTOR] }), withGate({ otherDmRelease: true }));
    expect(g.outcome).toBe("pass");
    expect(g.dmBasis).toBe("other_decision_maker");
    expect(g.dm).toBe("unknown"); // the contact's own role is not changed
    expect(g.priority).toBe("P2");
    expect(g.tierReason).toContain("decision maker at the company: Sunil Mehta (Director)");
    expect(g.matchedSignals).toContain("other_decision_maker");
  });
  it("a junior contact is fine too when a decision maker is confirmed there", () => {
    const l = person({ title: "Accounts Executive" });
    expect(decide(l, research({ decisionMakers: [DIRECTOR] }), shipped).reasons).toContain("not_decision_maker");
    expect(decide(l, research({ decisionMakers: [DIRECTOR] }), withGate({ otherDmRelease: true })).outcome).toBe("pass");
  });
  it("Tier A when that decision maker has 2 sources (web research and Apollo) and the lead has a strong reason", () => {
    const g = decide(person(), research({ ...strong, decisionMakers: [{ ...DIRECTOR, source: "both" }] }), withGate({ otherDmRelease: true }));
    expect(g.priority).toBe("P1");
    expect(g.tierReason).toMatch(/^Tier A: decision maker at the company: Sunil Mehta \(Director\), 2 sources/);
  });
  it("a free-mail contact tied only by the company name they typed stops at Tier B (Later / later.com, 8 Dec)", () => {
    const l = person({ email: "write2mario@gmail.com", company: "Acme", domain: "acme.com" });
    const g = decide(l, research({ ...strong, decisionMakers: [{ ...DIRECTOR, title: "Chief Executive Officer", source: "both" }] }), withGate({ otherDmRelease: true }));
    expect(g.outcome).toBe("pass");
    expect(g.dmBasis).toBe("other_decision_maker");
    expect(g.priority).toBe("P2");
    expect(g.tierReason).toContain("contact's own email is not at the company");
  });
  it("a name only the AI found elsewhere on the web does not count; one on the company's own site does", () => {
    const cfg = withGate({ otherDmRelease: true });
    const web: DecisionMakerContact = { ...DIRECTOR, source: "web", apolloId: undefined, sourceUrl: "https://www.zaubacorp.com/acme" };
    expect(decide(person(), research({ decisionMakers: [web] }), cfg).outcome).toBe("hold");
    expect(decide(person(), research({ decisionMakers: [{ ...web, sourceUrl: "https://www.acme.com/team" }] }), cfg).outcome).toBe("pass");
    expect(confirmedOtherDm(research({ decisionMakers: [web] }), "acme.com")).toBeUndefined();
  });
  it("only a decision-maker title counts, and only when the company itself is proven", () => {
    const cfg = withGate({ otherDmRelease: true });
    expect(decide(person(), research({ decisionMakers: [{ ...DIRECTOR, title: "Accounts Manager", decisionMaker: "likely" }] }), cfg).outcome).toBe("hold");
    // Site down and nothing else backs the company: research's people there prove nothing.
    const down = research({ decisionMakers: [DIRECTOR], siteCheck: { status: "dead", url: "https://acme.com", checkedAt: now.toISOString() } });
    expect(decide(person(), down, cfg).dmBasis).not.toBe("other_decision_maker");
  });
});

describe("otherDmRelease: guards (review of 8 Dec)", () => {
  const cfg = withGate({ otherDmRelease: true });
  it("a free-mail lead with no website: Apollo searched research's site, which may be another company of that name, so nothing is released", () => {
    const l = person({ email: "finex.owner@gmail.com", company: "Acme" });
    expect(decide(l, research({ decisionMakers: [DIRECTOR] }), cfg).dmBasis).not.toBe("other_decision_maker");
  });
  it("the listed decision maker is the contact themself (Apollo masks the last name): not someone else", () => {
    const l = person({ firstName: "Sunil", lastName: "Mehta" });
    expect(decide(l, research({ decisionMakers: [{ ...DIRECTOR, name: "Sunil M***a" }] }), cfg).dmBasis).not.toBe("other_decision_maker");
  });
  it("a web source on a look-alike host does not count as the company's own site", () => {
    const web: DecisionMakerContact = { ...DIRECTOR, source: "web", apolloId: undefined, sourceUrl: "https://notacme.com/team" };
    expect(decide(person(), research({ decisionMakers: [web] }), cfg).dmBasis).not.toBe("other_decision_maker");
    expect(decide(person(), research({ decisionMakers: [{ ...web, sourceUrl: "https://team.acme.com/people" }] }), cfg).dmBasis).toBe("other_decision_maker");
  });
  it("never for a big firm, even with the big-employer switch off", () => {
    const r = research({ company: { employeeRange: "5000+" }, decisionMakers: [DIRECTOR] });
    expect(decide(person({ employeeCount: undefined }), r, cfg).dmBasis).not.toBe("other_decision_maker");
  });
});

describe("guards from the live preview of 8 Dec (135 releases checked by hand)", () => {
  const cfg = withGate({ otherDmRelease: true, strongCompanyFindDm: true });
  const lyptus = (over: Partial<ResearchData> = {}) => research({
    company: { website: "https://lyptus-tech.com" }, apolloCompany: { name: "Lyptus Technologies", people: 10 } as ResearchData["apolloCompany"],
    decisionMakers: [{ ...DIRECTOR, name: "Srinidhi Kadagattur", title: "CEO", source: "both" }],
    siteCheck: { status: "live", url: "https://lyptus-tech.com", checkedAt: now.toISOString() }, ...over,
  });
  it("a free-mail contact whose company field names another business is not tied to the website's company: nothing stands in for them", () => {
    const l = person({ email: "oyag1.technologies@gmail.com", company: "Tech Mahidnra", domain: "www.lyptus-tech.com" });
    const g = decide(l, lyptus(), cfg);
    expect(g.dmBasis).not.toBe("other_decision_maker");
    expect(g.outcome).toBe("hold");
    for (const company of ["Studying", "No", "Xyz", "Self", "bussiness man", "Digital", "जातिगत आरक्षण"]) {
      expect(decide(person({ email: "a.b@gmail.com", company, domain: "lyptus-tech.com" }), lyptus(), cfg).dmBasis, company).not.toBe("other_decision_maker");
    }
  });
  it("tied by the company name (Apollo's or the registry's name, or the website's own name), or by an email at the domain", () => {
    for (const company of ["Lyptus", "Lyptus Tech Pvt Ltd"]) {
      expect(decide(person({ email: "a.b@gmail.com", company, domain: "lyptus-tech.com" }), lyptus(), cfg).dmBasis, company).toBe("other_decision_maker");
    }
    // A junk company field next to a mailbox at the domain: the email ties them.
    expect(decide(person({ email: "info@lyptus-tech.com", company: "Self", domain: "lyptus-tech.com" }), lyptus(), cfg).dmBasis).toBe("other_decision_maker");
    const tie = (company: string, site: string) => contactTiedToCompany({ company, email: "x@gmail.com" }, research({ company: { website: site } }), site, shipped.enrichment.gate.freeMailDomains);
    expect(tie("Pay your taxes", "payurtaxes.com")).toBe(true);
    expect(tie("Sai Enterprises", "sai.in")).toBe(true);
    expect(tie("Sai Enterprises", "sai-group.in")).toBe(true);
    // A short word inside a longer site name is chance, not a tie.
    expect(tie("Ram Traders", "programmers.com")).toBe(false);
    expect(tie("Sai Enterprises", "saitech.in")).toBe(false);
  });
  it("strong company, find the decision maker: also only when the contact is tied to it", () => {
    const r = research({ ...strong, company: { website: "acme.com" } });
    expect(decide(person({ email: "kid@gmail.com", company: "Studying", domain: "acme.com" }), r, cfg).matchedSignals).not.toContain("find_decision_maker");
    expect(decide(person({ email: "kid@gmail.com", company: "", domain: "acme.com" }), r, cfg).matchedSignals).not.toContain("find_decision_maker");
    expect(decide(person({ email: "kid@gmail.com", company: "Acme", domain: "acme.com" }), r, cfg).matchedSignals).toContain("find_decision_maker");
  });
  it("only an owner-level title stands in for the contact", () => {
    for (const t of ["Founder", "Co-Founder & CFO", "CEO (per company About page)", "Chief Executive Officer", "Managing Director", "Owner & Managing Director", "Director",
      "Director (DIN 00392737)", "Founder & Director", "Director & Founder", "Partner", "Managing Partner", "Founder/ Scrum Master", "Business Owner and Director",
      "Vice-Chairman & Managing Director", "President", "President & CEO", "Chairman", "Founder & CEO, Acme India Pvt Ltd", "Director (listed as Chairman on website)", "Founder, India", "CEO | Global", "Founder & CEO (India)"]) {
      expect(ownerLevelTitle(t), t).toBe(true);
    }
    for (const t of ["Assistant Director of Admissions", "Deputy General Manager of Finance", "Chief Human Resources Officer", "Sales Director", "Creative Director",
      "SAP Account Director", "Director of Business Development Western Region", "CTO (Chief Technology Officer)", "Chief Operating Officer", "Vice President",
      "Chief Business Development Officer", "Product Owner", "President: Advisory Board of Directors", "Ex-CEO", "Business Partner", "Director, Sales",
      "Director - Business Development", "Director (Technology)", "Partner, Sales", "President - Sales", "Chief of Staff to CEO", "Founder Office Executive", "PA to MD", "Managing Director, Quantum, EMEA", "Regional Managing Director",
      "Managing Director - India", "Country Director", null]) {
      expect(ownerLevelTitle(t), String(t)).toBe(false);
    }
    expect(decide(person(), research({ decisionMakers: [{ ...DIRECTOR, title: "Sales Director" }] }), cfg).dmBasis).not.toBe("other_decision_maker");
  });
  it("Apollo's people at a company of another name (a shop page on a site builder) do not count", () => {
    const site = "royal-maratha-novelty.grexa.site";
    const r = research({ company: { website: `https://${site}` }, apolloCompany: { name: "NetCore global solutions", people: 10 } as ResearchData["apolloCompany"],
      decisionMakers: [{ ...DIRECTOR, name: "Vinit Singh", title: "Owner & Managing Director" }], siteCheck: { status: "live", url: `https://${site}`, checkedAt: now.toISOString() } });
    expect(confirmedOtherDm(r, site, { firstName: "Ashish", lastName: "Mane", company: "royal Maratha Novelty gift house" })).toBeUndefined();
    expect(confirmedOtherDm({ ...r, apolloCompany: { name: "Royal Maratha Novelty", people: 3 } as ResearchData["apolloCompany"] }, site,
      { firstName: "Ashish", lastName: "Mane", company: "royal Maratha Novelty gift house" })?.name).toBe("Vinit Singh");
    // An Apollo name of generic words only proves nothing either.
    expect(confirmedOtherDm({ ...r, apolloCompany: { name: "Tech Solutions", people: 3 } as ResearchData["apolloCompany"] }, site,
      { firstName: "Ashish", lastName: "Mane", company: "royal Maratha Novelty gift house" })).toBeUndefined();
  });
  it("the big-employer guard never releases: points it takes away still send an unknown role to a person", () => {
    const mi = research({ company: { website: "https://www.milifestylemarketing.com/", employeeRange: "unknown" },
      details: { annualRevenueUsd: 115_000_000, revenueBasis: "estimated" } as ResearchData["details"] });
    const l = { ...person({ email: "milifestyle@gmail.com", company: "Equitas Small Finance Bank", domain: "https://www.milifestylemarketing.com/", employeeCount: undefined }),
      servicesRequired: "US company incorporation" } as ReturnType<typeof lead>;
    const off = decide(l, mi, shipped);
    const on = decide(l, mi, withGate({ bigEmployerGuard: true }));
    expect(on.matchedSignals).toContain("big_employer");
    expect(on.outcome).toBe(off.outcome);
    expect(on.reasons).toEqual(expect.arrayContaining(off.reasons));
  });
});

describe("bigEmployerGuard: staff of a big firm", () => {
  const techMahindra = (over: Partial<ResearchData["company"]> = {}) => research({
    company: { website: "techmahindra.com", employeeRange: "5000+", publiclyListed: true, ...over },
    details: { annualRevenueUsd: 6_000_000_000, revenueBasis: "estimated" } as ResearchData["details"],
    decisionMakers: [{ ...DIRECTOR, name: "CP Gurnani", title: "CEO" }],
    siteCheck: { status: "live", url: "https://techmahindra.com", checkedAt: now.toISOString() },
  });
  const employee = person({ email: "ravi.k@gmail.com", company: "Tech Mahindra", employeeCount: undefined, domain: "techmahindra.com" });
  it("is a big employer when listed, 1,000+ staff or $100M+ revenue", () => {
    const g = shipped.enrichment.gate;
    expect(isBigEmployer({}, techMahindra(), g)).toBe(true);
    expect(isBigEmployer({}, research({ company: { employeeRange: "1001-5000" } }), g)).toBe(true);
    expect(isBigEmployer({ employeeCount: 40 }, research(), g)).toBe(false);
    expect(isBigEmployer({}, research({ details: { annualRevenueUsd: 150_000_000 } as ResearchData["details"] }), g)).toBe(true);
  });
  it("the employer's revenue no longer makes an employee look like Tier A, its CEO releases nothing, and a person checks", () => {
    const off = decide(employee, techMahindra(), withGate({ otherDmRelease: true }));
    const on = decide(employee, techMahindra(), withGate({ otherDmRelease: true, bigEmployerGuard: true }));
    expect(on.preScore!).toBeLessThan(off.preScore!);
    expect(on.tierReason).not.toContain("big company (revenue)");
    expect(on.dmBasis).not.toBe("other_decision_maker");
    expect(on.outcome).toBe("hold");
    expect(on.reasons).toEqual(expect.arrayContaining(["big_company_employee", "needs_review"]));
    expect(on.matchedSignals).toContain("big_employer");
  });
  it("research's own \"likely\" is not a confirmed decision maker at a big firm", () => {
    const r = techMahindra();
    r.poc = { decisionMaker: "likely", confirmedTitle: null, reasoning: "r", linkedinFound: false };
    const g = decide(employee, r, withGate({ bigEmployerGuard: true }));
    expect(g.reasons).toContain("big_company_employee");
    expect(g.tierReason).not.toContain("big company (revenue)");
  });
  it("asking us for a US company is their own ask: no hold, but the employer's revenue still does not count", () => {
    const l = { ...employee, servicesRequired: "US company incorporation" } as ReturnType<typeof lead>;
    const g = decide(l, techMahindra(), withGate({ bigEmployerGuard: true }));
    expect(g.reasons).not.toContain("big_company_employee");
  });
  it("a confirmed decision maker at a big firm is not touched", () => {
    const boss = person({ title: "Chief Financial Officer", email: "cfo@techmahindra.com", company: "Tech Mahindra", employeeCount: undefined, domain: "techmahindra.com" });
    expect(decide(boss, techMahindra(), withGate(ALL_ON)).reasons).not.toContain("big_company_employee");
  });
});

describe("strongCompanyFindDm: Tier A on everything but the role, nobody found yet", () => {
  it("passes at the top of Tier B for the rep to find the decision maker, instead of waiting for a person", () => {
    const r = research({ ...strong });
    expect(decide(person(), r, shipped).reasons).toEqual(["dm_unknown", "needs_review"]);
    const g = decide(person(), r, withGate({ strongCompanyFindDm: true }));
    expect(g.outcome).toBe("pass");
    expect(g.priority).toBe("P2");
    expect(g.tierReason).toMatch(/^Tier B: strong company, find the decision maker · /);
    expect(g.matchedSignals).toContain("find_decision_maker");
  });
  it("not without a strong reason (a good fit only still goes to a person)", () => {
    expect(decide(person(), research(), withGate({ strongCompanyFindDm: true })).reasons).toEqual(["dm_unknown", "needs_review"]);
  });
  it("never for a big firm's staff, even with the big-employer switch off", () => {
    const r = research({ ...strong, company: { employeeRange: "5000+" } });
    expect(decide(person({ employeeCount: undefined }), r, withGate({ strongCompanyFindDm: true })).matchedSignals).not.toContain("find_decision_maker");
  });
  it("not when research doubted the role", () => {
    const r = research({ ...strong, poc: { decisionMaker: "unlikely", confirmedTitle: null, reasoning: "r", linkedinFound: false } });
    expect(decide(person(), r, withGate({ strongCompanyFindDm: true })).outcome).toBe("hold");
  });
});

describe("roleOneSolidSource: Tier A on one solid source for the contact's role", () => {
  it("an Apollo decision-maker title is enough for Tier A when everything else is there", () => {
    const r = research({ ...strong, apolloPoc: { apolloId: "p1", title: "Founder" } });
    const off = decide(person(), r, shipped);
    expect(off.priority).toBe("P2");
    expect(off.tierReason).toContain("role not backed by 2 sources");
    const on = decide(person(), r, withGate({ roleOneSolidSource: true }));
    expect(on.priority).toBe("P1");
  });
  it("only an owner-level outside title: a functional chief stays Tier B (Chief Research Officer, Head of Operations, 8 Dec)", () => {
    for (const title of ["Chief Research Officer", "Director of Operations", "Head of Operations"]) {
      const r = research({ ...strong, apolloPoc: { apolloId: "p1", title } });
      const g = decide(person(), r, withGate({ roleOneSolidSource: true }));
      expect(g.dm, title).toBe("decision_maker");
      expect(g.priority, title).toBe("P2");
    }
  });
  it("not when research doubted the role (Apollo's senior title overrode an \"unlikely\")", () => {
    const r = research({ ...strong, apolloPoc: { apolloId: "p1", title: "Founder" }, poc: { decisionMaker: "unlikely", confirmedTitle: null, reasoning: "r", linkedinFound: false } });
    expect(decide(person(), r, withGate({ roleOneSolidSource: true })).priority).not.toBe("P1");
  });
});

describe("consistencyCheck: research that contradicts itself", () => {
  it("company marked found while its summary says it was not: a person checks", () => {
    const r = research({ decisionMakers: [DIRECTOR], company: { summary: "Could not identify a business at acme.com. Searches returned unrelated firms." } });
    expect(researchContradiction(r, shipped.icp.decisionMaker)).toMatch(/summary says/);
    const g = decide(person({ title: "CEO" }), r, withGate({ consistencyCheck: true }));
    expect(g.reasons).toEqual(expect.arrayContaining(["research_inconsistent", "needs_review"]));
    expect(decide(person({ title: "CEO" }), r, shipped).reasons).not.toContain("research_inconsistent");
  });
  it("a decision maker whose confirmed title is junior", () => {
    const r = research({ poc: { decisionMaker: "yes", confirmedTitle: "Accounts Executive", reasoning: "r", linkedinFound: false } });
    expect(researchContradiction(r, shipped.icp.decisionMaker)).toMatch(/junior/);
  });
  it("ordinary research is not flagged, including summaries that only could not confirm a detail", () => {
    expect(researchContradiction(research(), shipped.icp.decisionMaker)).toBeUndefined();
    for (const summary of ["No company registration found; Acme runs acme.in, a live accounting firm.", "Could not confirm revenue, but Acme is an active firm.",
      "Could not find a registry record for Acme; its own site lists services.", "Unable to verify the founder's title."]) {
      expect(researchContradiction(research({ company: { summary } }), shipped.icp.decisionMaker)).toBeUndefined();
    }
    expect(researchContradiction(research({ company: { summary: "Could not confidently identify a business at acme.com." } }), shipped.icp.decisionMaker)).toMatch(/summary/);
    expect(researchContradiction(research({ company: { summary: "No business was identified at acme.com." } }), shipped.icp.decisionMaker)).toMatch(/summary/);
    expect(researchContradiction(research({ company: { found: false, summary: "Could not identify a business at x.com." } }), shipped.icp.decisionMaker)).toBeUndefined();
  });
});

describe("consistencyCheck: Tier A with nothing behind it", () => {
  it("a live site counts as a source; no source, no registry and no live site goes to a person", () => {
    const cfg = withGate({ consistencyCheck: true });
    const boss = person({ title: "CEO" });
    const bare = research({ ...strong, sources: [] });
    expect(decide(boss, bare, cfg).reasons).not.toContain("research_inconsistent"); // live site
    const g = decide(boss, { ...bare, siteCheck: undefined, verification: { registry: { found: "yes", legalName: "Acme Pvt Ltd", jurisdiction: "IN", status: "Active", url: "https://mca.gov.in/x" }, companySources: [], usPresenceSources: [], indiaPresenceSources: [], pocRoleSources: [] } as never }, cfg);
    expect(g.reasons).not.toContain("research_inconsistent"); // registry
  });
});

describe("switches", () => {
  it("off by default in the schema, on in the shipped config since 9 Dec 2026", () => {
    const d = EnrichmentConfig.parse({}).gate;
    expect([d.otherDmRelease, d.strongCompanyFindDm, d.roleOneSolidSource, d.bigEmployerGuard, d.consistencyCheck]).toEqual([false, false, false, false, false]);
    const g = loaded.enrichment.gate;
    expect([g.otherDmRelease, g.strongCompanyFindDm, g.roleOneSolidSource, g.bigEmployerGuard, g.consistencyCheck]).toEqual([true, true, true, true, true]);
  });
});
