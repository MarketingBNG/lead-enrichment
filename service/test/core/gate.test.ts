import { describe, expect, it } from "vitest";
import { loadAppConfig } from "../../src/config/load.js";
import { classifyTitle, isJunkCompany, combineDm, companyDomainOf, decideGate, isFreeMail, isOffService, triage, sameCompanyName } from "../../src/core/gate.js";
import type { ResearchData } from "../../src/schemas/research.js";
import { CONFIG_DIR } from "../helpers/deps.js";
import { lead } from "./fixtures.js";

const shipped = loadAppConfig(CONFIG_DIR);
// Most rules below are written against "hold" for an unknown role; the shipped setting is tested separately.
const cfg = { ...shipped, enrichment: { ...shipped.enrichment, gate: { ...shipped.enrichment.gate, treatUnknownDmAs: "hold" as const } } };
const dmCfg = cfg.icp.decisionMaker;
const now = new Date("2026-11-07T10:00:00Z");

function research(over: { dm?: ResearchData["poc"]["decisionMaker"]; found?: boolean; us?: ResearchData["company"]["usPresence"]; listed?: boolean; range?: ResearchData["company"]["employeeRange"] } = {}): ResearchData {
  return {
    company: {
      found: over.found ?? true, summary: "s", industry: "Software", employeeRange: over.range ?? "51-200", hqCountry: "US",
      usPresence: over.us ?? "yes", indiaPresence: "yes", crossBorderEvidence: [], website: "acme.com", signals: [], publiclyListed: over.listed ?? false,
    },
    poc: { decisionMaker: over.dm ?? "yes", confirmedTitle: null, reasoning: "r", linkedinFound: false },
    sources: [], confidence: "medium",
  };
}

describe("classifyTitle", () => {
  it.each([
    ["CEO", "decision_maker"], ["Chief Executive Officer", "decision_maker"], ["Executive Director", "decision_maker"],
    ["Co-Founder", "decision_maker"], ["Finance Director", "decision_maker"], ["Head of Finance", "decision_maker"],
    ["Associate Director", "decision_maker"], ["Assistant Vice President", "decision_maker"], ["AVP Finance", "decision_maker"],
    ["Associate Vice President - Finance", "decision_maker"],
    ["Executive Assistant", "not_decision_maker"], ["Senior Executive", "not_decision_maker"], ["Sales Executive", "not_decision_maker"],
    ["Intern", "not_decision_maker"], ["Associate", "not_decision_maker"],
    ["Finance Manager", "influencer"], ["Chartered Accountant", "influencer"],
    ["Software Engineer", "unknown"], ["", "unknown"], [undefined, "unknown"],
  ])("%s -> %s", (title, want) => {
    expect(classifyTitle(title as string | undefined, dmCfg)).toBe(want);
  });
});

describe("domains", () => {
  it("free mail and corporate email", () => {
    expect(isFreeMail("a@gmail.com", cfg.enrichment.gate.freeMailDomains)).toBe(true);
    expect(isFreeMail("a@acme.com", cfg.enrichment.gate.freeMailDomains)).toBe(false);
    expect(companyDomainOf(lead({ email: "a@acme.com" }), cfg.enrichment.gate.freeMailDomains)).toBe("acme.com");
    expect(companyDomainOf(lead({ email: "a@gmail.com" }), cfg.enrichment.gate.freeMailDomains)).toBeUndefined();
    expect(companyDomainOf(lead({ domain: "https://www.acme.io/x" }), cfg.enrichment.gate.freeMailDomains)).toBe("acme.io");
  });
});

describe("triage", () => {
  it("holds a junior title for free", () => {
    expect(triage(lead({ title: "Accounts Executive" }), cfg).holdReasons).toEqual(["not_decision_maker"]);
  });
  it("holds job seekers", () => {
    expect(triage(lead({ title: "Student" }), cfg).holdReasons).toContain("job_seeker");
  });
  it("holds when there is no company and only free mail", () => {
    expect(triage(lead({ company: "", email: "x@gmail.com", title: "CEO" }), cfg).holdReasons).toEqual(["insufficient_data"]);
  });
  it("passes a CEO with a corporate email", () => {
    const t = triage(lead({ title: "CEO", email: "a@acme.com" }), cfg);
    expect(t).toMatchObject({ dm: "decision_maker", holdReasons: [], companyDomain: "acme.com" });
  });
});

describe("isJunkCompany / no_real_company", () => {
  it.each([
    ["Self-Employed", true], ["NA", true], ["freelancer", true], ["-", true], ["Ashwani Kumar", true], ["Acme Pvt Ltd", false], ["Kumar Industries", false],
  ])("%s -> %s", (company, junk) => expect(isJunkCompany({ company, firstName: "Ashwani", lastName: "Kumar" })).toBe(junk));
  it("holds only without a company domain", () => {
    expect(triage(lead({ title: "CEO", company: "Self-Employed", email: "a@gmail.com" }), cfg).holdReasons).toContain("no_real_company");
    expect(triage(lead({ title: "CEO", company: "Self-Employed", email: "a@acme.com" }), cfg).holdReasons).not.toContain("no_real_company");
  });
});

describe("combineDm", () => {
  it("title DM wins over research unlikely", () => expect(combineDm("decision_maker", research({ dm: "unlikely" })).dm).toBe("decision_maker"));
  it("research upgrades unknown", () => expect(combineDm("unknown", research({ dm: "likely" }))).toEqual({ dm: "decision_maker", source: "research" }));
  it("research downgrades influencer", () => expect(combineDm("influencer", research({ dm: "unlikely" })).dm).toBe("not_decision_maker"));
  it("no research keeps the title", () => expect(combineDm("unknown").dm).toBe("unknown"));
});

describe("decideGate", () => {
  const l = lead({ title: "CFO", email: "a@acme.com", country: "US", employeeCount: 50, industry: "Software" });
  it("passes a strong lead", () => {
    const g = decideGate({ lead: l, tier0: triage(l, cfg), research: research(), cfg, now });
    expect(g.outcome).toBe("pass");
    expect(g.preScore).toBeGreaterThanOrEqual(cfg.enrichment.gate.minPreScore);
    expect(g.basis).toBe("research");
  });
  it("buying triggers and no finance head raise the pre-score, capped", () => {
    const x = lead({ title: "CFO", email: "a@acme.com", country: "US" });
    const base = decideGate({ lead: x, tier0: triage(x, cfg), research: research(), cfg, now }).preScore!;
    const t = (type: "funding" | "finance_hiring" | "us_expansion" | "acquisition") => ({ type, detail: "d", date: null, sourceUrl: null });
    const r = { ...research(), triggers: [t("funding"), t("finance_hiring"), t("us_expansion"), t("acquisition")], financeTeam: { hasFinanceHead: "no" as const, financeHeadName: null, note: "" } };
    const g = decideGate({ lead: x, tier0: triage(x, cfg), research: r, cfg, now });
    expect(g.preScore).toBe(Math.min(100, base + 15 + 5 + 15)); // triggers (capped) + no finance head + US expansion
    expect(g.matchedSignals).toEqual(expect.arrayContaining(["trigger:funding", "trigger:finance_hiring", "no_finance_head"]));
  });
  it("unknown size at a found company gets partial size credit; known size does not", () => {
    const x = lead({ title: "CFO", email: "a@acme.com", country: "US" });
    const unknown = decideGate({ lead: x, tier0: triage(x, cfg), research: research({ range: "unknown" }), cfg, now });
    expect(unknown.matchedSignals).toContain("size_unknown");
    const off = decideGate({ lead: x, tier0: triage(x, cfg), research: research({ range: "unknown" }), cfg: { ...cfg, enrichment: { ...cfg.enrichment, gate: { ...cfg.enrichment.gate, unknownSizeCredit: 0 } } }, now });
    expect(unknown.preScore).toBe(off.preScore! + 15);
    const known = lead({ title: "CFO", email: "a@acme.com", country: "US", employeeCount: 50 });
    expect(decideGate({ lead: known, tier0: triage(known, cfg), research: research(), cfg, now }).matchedSignals).not.toContain("size_unknown");
  });
  it("family-office / investor lead with no company goes to review, not a silent no-data hold", () => {
    const x = lead({ title: "Family Office Principal", email: "a@gmail.com", company: "" });
    expect(triage(x, cfg).holdReasons).toEqual(["needs_review"]);
    const y = lead({ title: "Manager", email: "a@gmail.com", company: "" });
    expect(triage(y, cfg).holdReasons).toContain("insufficient_data");
  });
  it("strong company with only an unknown role goes to review", () => {
    const x = lead({ title: "", email: "info@acme.com", country: "US", employeeCount: 50, industry: "Software" });
    const g = decideGate({ lead: x, tier0: triage(x, cfg), research: research({ dm: "unknown" }), cfg, now });
    expect(g.preScore).toBeGreaterThanOrEqual(70);
    expect(g.reasons).toEqual(["dm_unknown", "needs_review"]);
  });
  it("shipped config: an unknown role at a strong score goes to review, not an automatic pass", () => {
    const x = lead({ title: "", email: "info@acme.com", country: "US", employeeCount: 50, industry: "Software" });
    const g = decideGate({ lead: x, tier0: triage(x, shipped), research: research({ dm: "unknown" }), cfg: shipped, now });
    expect(g.dm).toBe("unknown");
    expect(g.outcome).toBe("hold");
    expect(g.reasons).toEqual(["dm_unknown", "needs_review"]);
    expect(g.dmBasis).toBe("unverified");
  });
  it("shipped config: an unknown role below the review score still passes; threshold 0 turns the review off", () => {
    const x = lead({ title: "", email: "info@acme.com", country: "US", employeeCount: 50, industry: "Software" });
    const high = { ...shipped, enrichment: { ...shipped.enrichment, gate: { ...shipped.enrichment.gate, reviewUnknownRoleAtScore: 100 } } };
    const low = decideGate({ lead: x, tier0: triage(x, high), research: research({ dm: "unknown" }), cfg: high, now });
    expect(low.outcome).toBe("pass");
    const off = { ...shipped, enrichment: { ...shipped.enrichment, gate: { ...shipped.enrichment.gate, reviewUnknownRoleAtScore: 0 } } };
    expect(decideGate({ lead: x, tier0: triage(x, off), research: research({ dm: "unknown" }), cfg: off, now }).outcome).toBe("pass");
  });
  it("own-domain rule needs a known company size", () => {
    const x = lead({ email: "arun@acme.com", country: "US" });
    const g = decideGate({ lead: x, tier0: triage(x, cfg), research: research({ dm: "unknown", range: "unknown" }), cfg, now });
    expect(g.reasons).toContain("dm_unknown");
    expect(g.matchedSignals).not.toContain("own_domain_email");
    const known = decideGate({ lead: x, tier0: triage(x, cfg), research: research({ dm: "unknown", range: "11-50" }), cfg, now });
    expect(known.dmBasis).toBe("own_domain_email");
  });
  it("dmBasis says what the decision-maker verdict rests on", () => {
    const basis = (t: string, dm: ResearchData["poc"]["decisionMaker"]) => {
      const x = lead({ title: t, email: "a@acme.com", country: "US" });
      return decideGate({ lead: x, tier0: triage(x, cfg), research: research({ dm }), cfg, now }).dmBasis;
    };
    expect(basis("CEO", "unknown")).toBe("title");
    expect(basis("CEO", "yes")).toBe("both");
    expect(basis("", "yes")).toBe("research");
    const x = lead({ email: "ravi.rao@gmail.com", country: "US" });
    const g = decideGate({ lead: x, tier0: triage(x, cfg), research: { ...research({ dm: "unknown", range: "11-50" }), apolloPoc: { apolloId: "a1", title: "Founder & CEO" } }, cfg, now });
    expect(g.dmBasis).toBe("apollo_title");
  });
  it("People Data Labs' title settles an unknown role only (Amit Kumar, Founder of MyOnlineJet, 7 Dec 2026)", () => {
    const x = lead({ email: "amit@gmail.com", country: "US" });
    const pdlPoc = { title: "Founder", company: "myonlinejet", linkedinUrl: null, likelihood: 8 };
    const unknown = decideGate({ lead: x, tier0: triage(x, cfg), research: research({ dm: "unknown", range: "11-50" }), cfg, now });
    expect(unknown.reasons).toContain("dm_unknown");
    const g = decideGate({ lead: x, tier0: triage(x, cfg), research: { ...research({ dm: "unknown", range: "11-50" }), pdlPoc }, cfg, now });
    expect(g.reasons).not.toContain("dm_unknown");
    expect(g.dmBasis).toBe("pdl_title");
    expect(g.matchedSignals).toContain("pdl_title");
    // A junior PDL title makes the role clear (not a decision maker), it does not release. ("Site Engineer" is no title the app reads as junior.)
    const junior = decideGate({ lead: x, tier0: triage(x, cfg), research: { ...research({ dm: "unknown", range: "11-50" }), pdlPoc: { ...pdlPoc, title: "Junior Accountant" } }, cfg, now });
    expect(junior.reasons).toContain("not_decision_maker");
    // A role research already settled, or Apollo's title, wins over PDL.
    const research_ = decideGate({ lead: x, tier0: triage(x, cfg), research: { ...research({ dm: "yes", range: "11-50" }), pdlPoc: { ...pdlPoc, title: "Site Engineer" } }, cfg, now });
    expect(research_.reasons).not.toContain("not_decision_maker");
    const apollo = decideGate({ lead: x, tier0: triage(x, cfg), research: { ...research({ dm: "unknown", range: "11-50" }), apolloPoc: { apolloId: "a1", title: "Founder & CEO" }, pdlPoc: { ...pdlPoc, title: "Site Engineer" } }, cfg, now });
    expect(apollo.dmBasis).toBe("apollo_title");
  });
  it("Clay's title settles an unknown role only, after Apollo and PDL (Walson Data Solutions, 7 Dec 2026 held-lead run)", () => {
    const x = lead({ email: "saranya@gmail.com", country: "US" });
    const clayPoc = { title: "Director, Co-Founder", company: "WALSON DATA SOLUTIONS", linkedinUrl: null, at: "2026-12-07T00:00:00Z" };
    const g = decideGate({ lead: x, tier0: triage(x, cfg), research: { ...research({ dm: "unknown", range: "11-50" }), clayPoc }, cfg, now });
    expect(g.reasons).not.toContain("dm_unknown");
    expect(g.dmBasis).toBe("clay_title");
    expect(g.matchedSignals).toContain("clay_title");
    // A junior Clay title makes the role clear (not a decision maker), it does not release.
    const junior = decideGate({ lead: x, tier0: triage(x, cfg), research: { ...research({ dm: "unknown", range: "11-50" }), clayPoc: { ...clayPoc, title: "Junior Accountant" } }, cfg, now });
    expect(junior.reasons).toContain("not_decision_maker");
    // An in-between title (influencer) from Clay or PDL does not release: in the dry run "Test Specialist" at Coforge and
    // "Manager" at Forsa Consultants would have passed as influencers. The role stays unknown for a person.
    for (const title of ["Test Specialist", "Manager"]) {
      const mid = decideGate({ lead: x, tier0: triage(x, cfg), research: { ...research({ dm: "unknown", range: "11-50" }), clayPoc: { ...clayPoc, title } }, cfg, now });
      expect(mid.outcome, title).toBe("hold");
      expect(mid.reasons, title).toContain("dm_unknown");
      const pdl = decideGate({ lead: x, tier0: triage(x, cfg), research: { ...research({ dm: "unknown", range: "11-50" }), pdlPoc: { title, company: null, linkedinUrl: null, likelihood: 8 } }, cfg, now });
      expect(pdl.reasons, title).toContain("dm_unknown");
    }
    // Research's settled role, Apollo's title and PDL's title all win over Clay's.
    expect(decideGate({ lead: x, tier0: triage(x, cfg), research: { ...research({ dm: "yes", range: "11-50" }), clayPoc: { ...clayPoc, title: "Junior Accountant" } }, cfg, now }).reasons).not.toContain("not_decision_maker");
    expect(decideGate({ lead: x, tier0: triage(x, cfg), research: { ...research({ dm: "unknown", range: "11-50" }), apolloPoc: { apolloId: "a1", title: "Founder & CEO" }, clayPoc: { ...clayPoc, title: "Junior Accountant" } }, cfg, now }).dmBasis).toBe("apollo_title");
    expect(decideGate({ lead: x, tier0: triage(x, cfg), research: { ...research({ dm: "unknown", range: "11-50" }), pdlPoc: { title: "Founder", company: null, linkedinUrl: null, likelihood: 8 }, clayPoc: { ...clayPoc, title: "Junior Accountant" } }, cfg, now }).dmBasis).toBe("pdl_title");
    // An Apollo title the app cannot read does not block Clay's (Shweta Pokhriyal: Apollo "Chief Marketing Strategist", Clay "Founder and Marketing Strategist").
    const shweta = decideGate({ lead: x, tier0: triage(x, cfg), research: { ...research({ dm: "unknown", range: "11-50" }), apolloPoc: { apolloId: "a1", title: "Chief Marketing Strategist" },
      clayPoc: { ...clayPoc, title: "Founder and Marketing Strategist" } }, cfg, now });
    expect(shweta.dmBasis).toBe("clay_title");
    expect(shweta.reasons).not.toContain("dm_unknown");
    expect(decideGate({ lead: x, tier0: triage(x, cfg), research: { ...research({ dm: "unknown", range: "11-50" }), apolloPoc: { apolloId: "a1", title: "Chief Marketing Strategist" },
      pdlPoc: { title: "Founder", company: null, linkedinUrl: null, likelihood: 8 } }, cfg, now }).dmBasis).toBe("pdl_title");
  });
  it("holds an unknown role when set to hold", () => {
    const x = lead({ title: "Software Engineer", email: "info@acme.com", country: "US" });
    expect(decideGate({ lead: x, tier0: triage(x, cfg), research: research({ dm: "unknown" }), cfg, now }).reasons).toContain("dm_unknown");
  });
  it("a personal mailbox on the company's own domain at a small company counts as a decision maker (unknown title)", () => {
    const x = lead({ email: "arun@acme.com", country: "US" });
    const g = decideGate({ lead: x, tier0: triage(x, cfg), research: research({ dm: "unknown", range: "11-50" }), cfg, now });
    expect(g.reasons).not.toContain("dm_unknown");
    expect(g.matchedSignals).toContain("own_domain_email");
  });
  it("Apollo's free-search title settles an unknown role and flags a conflict with a guessed one", () => {
    const x = lead({ email: "ravi.rao@gmail.com", country: "US" });
    const withApollo = (dm: ResearchData["poc"]["decisionMaker"], title: string) =>
      decideGate({ lead: x, tier0: triage(x, cfg), research: { ...research({ dm, range: "11-50" }), apolloPoc: { apolloId: "a1", title } }, cfg, now });
    const confirmed = withApollo("unknown", "Founder & CEO");
    expect(confirmed.reasons).not.toContain("dm_unknown");
    expect(confirmed.matchedSignals).toContain("apollo_title_confirms_dm");
    expect(withApollo("unknown", "Sales Intern").reasons).toContain("not_decision_maker");
    expect(withApollo("likely", "Junior Accountant").reasons).toContain("apollo_title_conflict");
    expect(withApollo("yes", "Junior Accountant").reasons).not.toContain("apollo_title_conflict");
  });
  it("Apollo lists a senior title for someone we would hold as not a decision maker: Apollo wins at once", () => {
    const x = lead({ email: "ravi.rao@gmail.com", country: "US" });
    const g = decideGate({ lead: x, tier0: triage(x, cfg), research: { ...research({ dm: "unlikely", range: "11-50" }), apolloPoc: { apolloId: "a1", title: "Founder & CEO" } }, cfg, now });
    expect(g.reasons).not.toContain("not_decision_maker");
    expect(g.reasons).not.toContain("needs_review");
    expect(g.dm).toBe("decision_maker");
    expect(g.matchedSignals).toContain("apollo_title_overrides");
    // Without Apollo: research's "unlikely" with no title for the person is a doubt, so a person checks (no silent hold, no pass).
    const plain = decideGate({ lead: x, tier0: triage(x, cfg), research: research({ dm: "unlikely", range: "11-50" }), cfg, now });
    expect(plain.outcome).toBe("hold");
    expect(plain.reasons).toEqual(expect.arrayContaining(["dm_unknown", "needs_review"]));
  });
  it("company not found by research but listed by Apollo under the same name: the hold is dropped; another name stays 'not found'", () => {
    const x = lead({ email: "ravi.rao@gmail.com", country: "US", company: "Finex Private Consultancy" });
    const g = (name: string) => decideGate({ lead: x, tier0: triage(x, cfg), research: { ...research({ found: false, range: "11-50" }), apolloCompany: { name, people: 3 } }, cfg, now });
    expect(g("Finex").reasons).not.toContain("company_not_found");
    expect(g("Finex").matchedSignals).toContain("apollo_knows_company");
    expect(g("Snap Inc.").reasons).toContain("company_not_found");
    const clay = decideGate({ lead: x, tier0: triage(x, cfg), research: { ...research({ found: false, range: "11-50" }), clayCompany: { name: "Finex Advisors", at: "2026-12-03T00:00:00Z" } }, cfg, now });
    expect(clay.reasons).not.toContain("company_not_found");
    expect(clay.matchedSignals).toContain("clay_knows_company");
    expect(sameCompanyName("Acme Solutions Pvt Ltd", "Zenith Solutions Pvt Ltd")).toBe(false);
  });
  it("own-domain rule skips generic mailboxes, free mail, big companies and research that says 'unlikely'", () => {
    const at = (email: string, over: Parameters<typeof research>[0] = {}) => {
      const x = lead({ email, country: "US" });
      return decideGate({ lead: x, tier0: triage(x, cfg), research: research({ dm: "unknown", range: "11-50", ...over }), cfg, now }).reasons;
    };
    expect(at("hr@acme.com")).toContain("dm_unknown");
    expect(at("arun@gmail.com")).toContain("dm_unknown");
    expect(at("arun@acme.com", { range: "1001-5000" })).toContain("dm_unknown");
    // Research said "unlikely" (no title found): the own-domain shortcut does not pass it; a person checks.
    expect(at("arun@acme.com", { dm: "unlikely" })).toEqual(expect.arrayContaining(["dm_unknown", "needs_review"]));
  });
  it("holds a low pre-score", () => {
    const x = lead({ title: "CEO", company: "Tiny", email: "a@tiny.de", country: "Germany" });
    const g = decideGate({ lead: x, tier0: triage(x, cfg), cfg, now });
    expect(g.reasons).toContain("pre_score_below_min");
  });
  it("a missing title is not treated as a job seeker", () => {
    const x = lead({ title: undefined, email: "a@acme.com", country: "US", employeeCount: 50, industry: "Software" });
    const g = decideGate({ lead: x, tier0: triage(x, cfg), research: research(), cfg, now });
    expect(g.reasons).not.toContain("gate:not_job_seeker");
    expect(g.outcome).toBe("pass");
  });
  it("shipped config: an India-only company with no US presence is a prospect (US incorporation)", () => {
    const x = lead({ title: "Founder", email: "a@acme.in", country: "India", employeeCount: 20, industry: "Software" });
    expect(decideGate({ lead: x, tier0: triage(x, shipped), research: research({ us: "no" }), cfg: shipped, now }).reasons).not.toContain("no_us_presence");
  });
  it("holds an India-only company with no US presence when the rule is on", () => {
    const x = lead({ title: "Founder", email: "a@acme.in", country: "India", employeeCount: 20, industry: "Software" });
    const cfg = { ...shipped, enrichment: { ...shipped.enrichment, gate: { ...shipped.enrichment.gate, requireUsPresence: true } } };
    expect(decideGate({ lead: x, tier0: triage(x, cfg), research: research({ us: "no" }), cfg, now }).reasons).toContain("no_us_presence");
    expect(decideGate({ lead: x, tier0: triage(x, cfg), research: research({ us: "unknown" }), cfg, now }).reasons).not.toContain("no_us_presence");
    expect(decideGate({ lead: x, tier0: triage(x, cfg), research: research({ us: "likely" }), cfg, now }).reasons).not.toContain("no_us_presence");
  });
  it("holds large and listed companies (when switched on; shipped config has both off)", () => {
    expect(shipped.enrichment.gate.maxEmployees).toBe(0);
    expect(shipped.enrichment.gate.holdPublicCompanies).toBe(false);
    const cfg = { ...shipped, enrichment: { ...shipped.enrichment, gate: { ...shipped.enrichment.gate, maxEmployees: 1000, holdPublicCompanies: true } } };
    const big = lead({ title: "CFO", email: "a@big.com", country: "US", industry: "Software" });
    const g = decideGate({ lead: big, tier0: triage(big, cfg), research: research({ range: "1001-5000", listed: true }), cfg, now });
    expect(g.reasons).toEqual(expect.arrayContaining(["too_large", "public_company"]));
    const zoho = lead({ title: "CFO", email: "a@big.com", country: "US", employeeCount: 5000 });
    expect(decideGate({ lead: zoho, tier0: triage(zoho, cfg), cfg, now }).reasons).toContain("too_large");
  });
  it("holds when research could not find the company and Zoho has no domain", () => {
    const x = lead({ title: "CEO", email: "x@gmail.com", country: "US", employeeCount: 50 });
    expect(decideGate({ lead: x, tier0: triage(x, cfg), research: research({ found: false }), cfg, now }).reasons).toContain("company_not_found");
  });
});

describe("company domain ignores platform sites", () => {
  it("linkedin/facebook websites fall back to the work email domain", async () => {
    const { companyDomainOf, isPlatformDomain } = await import("../../src/core/gate.js");
    expect(isPlatformDomain("linkedin.com")).toBe(true);
    expect(isPlatformDomain("in.linkedin.com")).toBe(true);
    expect(isPlatformDomain("telus.com")).toBe(false);
    expect(isPlatformDomain("xyz.com")).toBe(false);
    expect(companyDomainOf({ domain: "https://www.linkedin.com/company/telus", email: "s@telus.com" } as never, [])).toBe("telus.com");
    expect(companyDomainOf({ domain: "facebook.com/acme", email: "a@gmail.com" } as never, ["gmail.com"])).toBeUndefined();
  });
});

describe("junk leads", () => {
  const j = (over: Record<string, string>) => triage(lead({ company: "Acme", email: "info@acme.com", ...over }), cfg).holdReasons;
  it("holds test records, city/placeholder companies, fake emails and business names in the person field", () => {
    expect(j({ firstName: "CNR", lastName: "Test Lead" })).toContain("junk_lead");
    expect(j({ company: "Moradabad" })).toContain("junk_lead");
    // "Need to create" is no company yet, not junk (6 Dec 2026); see lead-form.test.ts "held-lead check" for the no-domain cases.
    expect(j({ company: "Need to create" })).not.toContain("junk_lead");
    expect(j({ email: "x@noways.com" })).toContain("junk_lead");
    expect(j({ firstName: "Swadeshi", lastName: "Mart" })).toContain("junk_lead");
  });
  it("keeps a normal lead", () => {
    expect(j({ firstName: "Asha", lastName: "Rao" })).not.toContain("junk_lead");
  });
});

describe("US link", () => {
  it("holds a non-US lead when US presence is unknown and there is no cross-border evidence", () => {
    const x = lead({ title: "CEO", email: "info@acme.com", country: "India" });
    const r = research({ dm: "yes", us: "unknown" });
    r.company.crossBorderEvidence = [];
    const on = { ...cfg, enrichment: { ...cfg.enrichment, gate: { ...cfg.enrichment.gate, requireUsLink: true } } };
    expect(decideGate({ lead: x, tier0: triage(x, on), research: r, cfg: on, now }).reasons).toContain("no_us_link");
  });
  it("a US lead needs no extra link", () => {
    const x = lead({ title: "CEO", email: "info@acme.com", country: "US" });
    const r = research({ dm: "yes", us: "unknown" });
    r.company.crossBorderEvidence = [];
    expect(decideGate({ lead: x, tier0: triage(x, cfg), research: r, cfg, now }).reasons).not.toContain("no_us_link");
  });
});

describe("not our service (trademark / hiring campaigns)", () => {
  it("holds trademark and hiring-ad leads before research, not other sources", () => {
    for (const src of ["Trademark Google Ads", "Trademark - Landingpage", "Hiring LinkedIn Ads"]) {
      const t = triage({ ...lead({ company: "Acme Corp", website: "acme.com", title: "CEO" }), leadSource: src } as never, cfg);
      expect(t.holdReasons, src).toContain("off_service");
      expect(isOffService({ leadSource: src }, cfg)).toBe(true);
    }
    for (const src of ["Landing Page", "Incorporation LinkdIn", "WhatsApp", undefined]) {
      expect(isOffService({ leadSource: src }, cfg), String(src)).toBe(false);
      const t = triage({ ...lead({ company: "Acme Corp", website: "acme.com", title: "CEO" }), leadSource: src } as never, cfg);
      expect(t.holdReasons).not.toContain("off_service");
    }
  });
});

describe("decideGate: members' bodies and a Zoho name that is not the email domain's company (5 Dec 2026)", () => {
  const withSummary = (summary: string, dm: ResearchData["poc"]["decisionMaker"] = "yes"): ResearchData => { const r = research({ dm }); return { ...r, company: { ...r.company, summary } }; };
  const gateOf = (l: ReturnType<typeof lead>, r: ResearchData, c = cfg) => decideGate({ lead: l, tier0: triage(l, c), research: r, cfg: c, now });

  it("holds an industry body or trade association described by research, and a federation / chamber of commerce by name", () => {
    const l = lead({ title: "CEO", email: "a@cpos.in", country: "US", company: "Charge Point Operators Society of India" });
    expect(gateOf(l, withSummary("CPOS is a New Delhi-based association for EV charge point operators: an independent, voluntary association.")).reasons).toContain("non_profit_or_course");
    expect(gateOf(lead({ title: "CEO", email: "a@acme.com", country: "US" }), withSummary("Acme is an industry body for logistics firms.")).reasons).toContain("non_profit_or_course");
    expect(gateOf(lead({ title: "CEO", email: "a@fieo.org", country: "US", company: "Federation of Indian Export Organisations" }), withSummary("s")).reasons).toContain("non_profit_or_course");
    expect(gateOf(lead({ title: "CEO", email: "a@icc.org", country: "US", company: "Indo-American Chamber of Commerce" }), withSummary("s")).reasons).toContain("non_profit_or_course");
  });

  it("does not hold a business that only has 'association' in its name or text", () => {
    const tax = lead({ title: "CEO", email: "a@yogirajtax.com", country: "US", company: "Yogiraj Tax Association" });
    expect(gateOf(tax, withSummary("Yogiraj Tax Association is a tax, GST and accounting practice in Kangra.")).reasons).not.toContain("non_profit_or_course");
    const acme = lead({ title: "CEO", email: "a@acme.com", country: "US", employeeCount: 50, industry: "Software" });
    for (const summary of ["Acme builds software in association with US banks.", "Acme is a Dutch software firm registered with the Chamber of Commerce (KvK).",
      "Acme is a member of the trade association for logistics.", "Acme is a software firm. It serves industry associations and federations."]) {
      expect(gateOf(acme, withSummary(summary)).outcome, summary).toBe("pass");
    }
  });

  it("role unknown, no Website field, Zoho company is not the email domain's company: a person checks", () => {
    const l = lead({ email: "a@milifestylemarketing.com", country: "IN", company: "Equitas Small Finance Bank" });
    const r = { ...withSummary("Mi Lifestyle Marketing Global is a direct-selling company.", "unknown"), company: { ...withSummary("x").company, summary: "Mi Lifestyle Marketing Global is a direct-selling company.", website: "milifestylemarketing.com", employeeRange: "unknown" as const } };
    expect(gateOf(l, r, shipped).reasons).toEqual(expect.arrayContaining(["domain_mismatch", "needs_review"]));
    // A known role, or a Zoho name that matches the domain: no such hold.
    expect(gateOf({ ...l, title: "CEO" }, { ...r, poc: { ...r.poc, decisionMaker: "yes" } }, shipped).reasons).not.toContain("domain_mismatch");
    expect(gateOf({ ...l, company: "Mi Lifestyle Marketing" }, r, shipped).reasons).not.toContain("domain_mismatch");
  });
});
