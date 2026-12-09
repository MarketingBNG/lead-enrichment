import { describe, expect, it } from "vitest";
import { loadAppConfig } from "../../src/config/load.js";
import { classifyTitle, decideGate, isReferralPartner, isUnreadableName, registryState, triage } from "../../src/core/gate.js";
import { followUpDue, parseLeadForm } from "../../src/core/lead-form.js";
import { fromZohoLead } from "../../src/adapters/zoho/mapper.js";
import type { ResearchData } from "../../src/schemas/research.js";
import { CONFIG_DIR } from "../helpers/deps.js";
import { lead } from "./fixtures.js";
import { mapping } from "../adapters/zoho/helpers.js";

// Baseline with R03 (revenueStatedOnly) off, so these tests keep checking how an estimated revenue scores; the R03 test switches it on itself.
const loadedCfg = loadAppConfig(CONFIG_DIR);
const cfg = { ...loadedCfg, enrichment: { ...loadedCfg.enrichment, gate: { ...loadedCfg.enrichment.gate, revenueStatedOnly: false } } };
const now = new Date("2026-11-20T10:00:00Z");

function research(over: Partial<ResearchData> = {}, website: string | null = "acme.com"): ResearchData {
  return {
    company: { found: true, summary: "s", industry: "Software", employeeRange: "11-50", hqCountry: "India", usPresence: "unknown", indiaPresence: "yes",
      crossBorderEvidence: [], website, signals: [], publiclyListed: false },
    poc: { decisionMaker: "yes", confirmedTitle: null, reasoning: "r", linkedinFound: false },
    sources: [], confidence: "medium", ...over,
  };
}
const gate = (l: ReturnType<typeof lead>, r?: ResearchData) => decideGate({ lead: l, tier0: triage(l, cfg), ...(r ? { research: r } : {}), cfg, now });

describe("parseLeadForm", () => {
  it("reads concatenated meta answers", () => {
    expect(parseLeadForm({ servicesRequired: "Company registration in U.S.", description: "Company registration in U.S.Access to the US market" }))
      .toMatchObject({ services: ["incorporation"], reason: "us_market", source: "unknown", spam: false });
    expect(parseLeadForm({ description: "Indian founder planning Canada expansionNew company incorporationWithin 3 months", leadSource: "Canada Meta Ads" }))
      .toMatchObject({ services: ["incorporation", "canada"], reason: "expansion", timeline: "3m", source: "meta" });
    expect(parseLeadForm({ description: "Consultant / freelancer serving Canada clientsBusiness expansionImmediately" }).timeline).toBe("now");
    expect(parseLeadForm({ description: "Already moved / moving to CanadaBusiness expansionExploring only" }).timeline).toBe("exploring");
    expect(parseLeadForm({ servicesRequired: "All of the above", description: "All of the aboveEasier access to funding" })).toMatchObject({ services: ["all"], reason: "funding" });
    expect(parseLeadForm({ servicesRequired: "Complete Setup (LLC + EIN + Banking + Compliance)" }).services).toEqual(["incorporation", "compliance", "bank_account"]);
    expect(parseLeadForm({ description: "Service: India CFO Services\r\nMessage: need help\r\nPage: /contact/" }).services).toEqual(["cfo"]);
    expect(parseLeadForm({ clientCategory: "Individual" }).individual).toBe(true);
  });
  it("maps lead sources and referrers", () => {
    const src = (s?: string) => parseLeadForm({ leadSource: s });
    expect(src("Ref by AA")).toMatchObject({ source: "referral", referrer: "AA" });
    expect(src("fb").source).toBe("meta");
    expect(src("Incorporation LinkdIn").source).toBe("linkedin");
    expect(src("IRS Google Ads").source).toBe("google");
    expect(src("USAIndiaCFO Site").source).toBe("website");
    expect(src("Landing Page").source).toBe("landing_page");
    expect(src("Calendly").source).toBe("calendly");
    expect(src("NG Podcast").source).toBe("event");
    expect(src("Call").source).toBe("call");
    expect(src(undefined).source).toBe("unknown");
  });
  it("flags website vendor spam", () => {
    expect(parseLeadForm({ description: "Message: We offer a contextual link placement on our blog" }).spam).toBe(true);
    expect(parseLeadForm({ description: "Claim your listing on bookkeepersranked.com" }).spam).toBe(true);
    expect(parseLeadForm({ description: "Company registration in U.S." }).spam).toBe(false);
  });
});

describe("zoho read", () => {
  it("maps the form fields onto Lead", () => {
    const m = mapping;
    const l = fromZohoLead(m, { id: "1", Last_Name: "R", Company: "X", Services_Required: ["Taxation and accounting", "Legal compliance"], Lead_Source: "Ref by AA", Description: "d", Client_Category: "Individual" });
    expect(l).toMatchObject({ servicesRequired: "Taxation and accounting; Legal compliance", leadSource: "Ref by AA", description: "d", clientCategory: "Individual" });
  });
});

describe("gate: form signals", () => {
  const base = { title: "Founder", email: "a@acme.com", country: "India", industry: "Software" };
  it("scores timeline, referral, bundled ask and investor up; exploring down", () => {
    const plain = gate(lead(base), research()).preScore!;
    expect(gate(lead({ ...base, description: "Immediately" }), research()).matchedSignals).toContain("timeline_soon");
    expect(gate(lead({ ...base, leadSource: "Ref by AA" }), research()).preScore).toBe(Math.min(100, plain + 20));
    const b = gate(lead({ ...base, servicesRequired: "All of the above" }), research());
    expect(b.matchedSignals).toContain("bundled_ask");
    const free = { ...base, email: "a@gmail.com" }; // below the 100 cap
    expect(gate(lead({ ...free, description: "Exploring only" }), research()).preScore).toBe(Math.max(0, gate(lead(free), research()).preScore! - 15));
    const inv = gate(lead(base), research({ triggers: [{ type: "funding", detail: "Raised seed", date: null, sourceUrl: null }] }));
    expect(inv.matchedSignals).toContain("investor_driven");
  });
  it("compliance gap, revenue and US hiring", () => {
    const r = research({ triggers: [{ type: "compliance_issue", detail: "Form 5472 not filed for 2024", date: null, sourceUrl: null },
      { type: "us_hiring", detail: "Hiring SDRs in Austin", date: null, sourceUrl: null }],
      details: { annualRevenueUsd: 400_000 } });
    expect(gate(lead(base), r).matchedSignals).toEqual(expect.arrayContaining(["compliance_gap", "revenue_over_min", "us_hiring"]));
  });
  it("revenue bands (stated or estimated): +5 from $150k, +10 from $1M, +15 from $5M", () => {
    const at = (usd: number | null) => gate(lead(base), research({ details: { annualRevenueUsd: usd, revenueBasis: "estimated" } }));
    const none = at(null).preScore!;
    expect(at(100_000).preScore).toBe(none);
    expect(at(400_000).preScore).toBe(Math.min(100, none + 5));
    expect(at(2_000_000).preScore).toBe(Math.min(100, none + 10));
    expect(at(2_000_000).matchedSignals).toContain("revenue_1m");
    expect(at(20_000_000).preScore).toBe(Math.min(100, none + 15));
    expect(at(20_000_000).matchedSignals).toContain("revenue_5m");
  });
  it("win/loss learned points: lead source and company email", () => {
    const free = { ...base, email: "a@gmail.com", description: "Exploring only" }; // keep the score off the 100 cap
    const p = (x: object) => gate(lead({ ...free, ...x }), research()).preScore!;
    const plain = p({});
    expect(p({ leadSource: "Whatsapp" })).toBe(plain + 5);
    expect(p({ leadSource: "Landing Page" })).toBe(plain + 5);
    expect(p({ leadSource: "Trademark Google Ads" })).toBe(Math.max(0, plain - 10));
    expect(p({ leadSource: "Incorporation LinkdIn" })).toBe(Math.max(0, plain - 5));
    expect(p({ leadSource: "fb" })).toBe(plain);
    expect(p({ email: "a@acme.com" })).toBe(plain + 5);
    expect(gate(lead({ ...free, email: "a@acme.com" }), research()).matchedSignals).toContain("corporate_email");
  });
  it("idea stage with no website and no domain scores down", () => {
    const l = lead({ ...base, email: "a@gmail.com" });
    expect(gate(l, research({}, null)).matchedSignals).toContain("idea_stage_no_site");
    expect(gate(lead(base), research({}, null)).matchedSignals).not.toContain("idea_stage_no_site");
  });
});

describe("gate: individual track", () => {
  it("passes a no-company lead that names a service, tiered from the form", () => {
    const l = lead({ company: "", email: "a@gmail.com", servicesRequired: "Company registration in U.S.", description: "Immediately" });
    const t = triage(l, cfg);
    expect(t.individual).toBe(true);
    expect(t.holdReasons).not.toContain("insufficient_data");
    const g = gate(l);
    expect(g).toMatchObject({ outcome: "pass", dm: "decision_maker", priority: "P3", tierReason: expect.stringMatching(/^Tier C: .* · Not B because: no real company/) });
    expect(g.matchedSignals).toContain("individual_track");
    expect(gate(lead({ company: "Self employed", firstName: "A", email: "a@gmail.com", servicesRequired: "Taxation and accounting", description: "Exploring only" })).priority).toBe("P3");
    expect(gate(lead({ company: "", email: "a@gmail.com", servicesRequired: "Company registration", description: "Exploring only" })).priority).toBe("P3");
    // Stored research that did not find a company never holds an individual.
    expect(gate(l, research({ company: { ...research().company, found: false } })).reasons).not.toContain("company_not_found");
  });
  it("without a stated service, no company still holds", () => {
    expect(triage(lead({ company: "", email: "a@gmail.com" }), cfg).holdReasons).toContain("insufficient_data");
  });
});

describe("gate: referral partner", () => {
  it("detects CA/CPA/lawyers and never holds them for role", () => {
    expect(isReferralPartner({ title: "CA", company: "X" })).toBe(true);
    expect(isReferralPartner({ title: "Partner", company: "Mehta & Associates" })).toBe(true);
    expect(isReferralPartner({ title: "Advocate", company: "X" })).toBe(true);
    expect(isReferralPartner({ title: "Founder", company: "Castle Foods" })).toBe(false);
    const strict = { ...cfg, enrichment: { ...cfg.enrichment, gate: { ...cfg.enrichment.gate, treatUnknownDmAs: "hold" as const } } };
    const l = lead({ title: "Attorney", company: "Rao Law", email: "a@raolaw.com", country: "India" });
    const g = decideGate({ lead: l, tier0: triage(l, strict), research: research({ poc: { ...research().poc, decisionMaker: "unlikely" } }), cfg: strict, now });
    expect(g.reasons).not.toEqual(expect.arrayContaining(["not_decision_maker"]));
    expect(g.reasons).not.toContain("dm_unknown");
    expect(g.matchedSignals).toContain("referral_partner");
  });
});

describe("gate: not a fit", () => {
  const r = (l: ReturnType<typeof lead>) => triage(l, cfg).holdReasons;
  it("spam, bank-only, visa-only, wealth-only, NGO/course", () => {
    expect(r(lead({ email: "a@x.com", description: "We offer guest post and contextual link placement" }))).toContain("junk_lead");
    expect(r(lead({ email: "a@x.com", country: "UK", servicesRequired: "US Business Bank Account" }))).toContain("bank_account_only");
    expect(r(lead({ email: "a@x.in", servicesRequired: "US Business Bank Account" }))).not.toContain("bank_account_only");
    expect(r(lead({ email: "a@x.com", description: "Need H1B visa help" }))).toContain("visa_only");
    expect(r(lead({ email: "a@x.com", description: "Looking for wealth management" }))).toContain("wealth_management_only");
    expect(r(lead({ email: "a@x.com", company: "Hope Foundation" }))).toContain("non_profit_or_course");
    expect(r(lead({ email: "a@x.com", description: "We sell an online course" }))).toContain("non_profit_or_course");
    expect(r(lead({ email: "a@x.com", company: "Sunrise Academy" }))).not.toContain("non_profit_or_course");
    expect(r(lead({ email: "a@x.com", description: "Yes of course, call me" }))).not.toContain("non_profit_or_course");
  });
  it("never junks Canada, UAE or Singapore setups", () => {
    for (const d of ["Indian company selling to CanadaBusiness expansionExploring only", "Company setup in Dubai UAE", "Singapore company registration"]) {
      expect(r(lead({ email: "a@x.com", country: "UAE", description: d }))).toEqual([]);
    }
  });
});

describe("gate: Apollo fills a blank role", () => {
  it("uses the Apollo title and upgrades to decision maker", () => {
    const strict = { ...cfg, enrichment: { ...cfg.enrichment, gate: { ...cfg.enrichment.gate, treatUnknownDmAs: "hold" as const } } };
    const l = lead({ email: "a@acme.com", country: "India" });
    const g = decideGate({ lead: l, tier0: triage(l, strict), research: { ...research({ poc: { ...research().poc, decisionMaker: "unknown" } }), apolloPoc: { apolloId: "p1", title: "Co-Founder" } }, cfg: strict, now });
    expect(g.dm).toBe("decision_maker");
    expect(g.dmSource).toBe("research");
    expect(g.reasons).not.toContain("dm_unknown");
  });
});

describe("followUpDue", () => {
  it("latest call older than 7 days, nothing since (any number of calls)", () => {
    expect(followUpDue(["2026-11-01T10:00:00Z"], now)).toBe(true);
    expect(followUpDue(["2026-11-18T10:00:00Z"], now)).toBe(false);
    expect(followUpDue(["2026-11-01T10:00:00Z", "2026-11-05T10:00:00Z"], now)).toBe(true);
    expect(followUpDue(["2026-11-01T10:00:00Z", "2026-11-18T10:00:00Z"], now)).toBe(false);
    expect(followUpDue([], now)).toBe(false);
  });
});

describe("referral partner (review fixes)", () => {
  it("does not treat a US state code, junior staff or in-house legal as a partner", async () => {
    const { isReferralPartner } = await import("../../src/core/gate.js");
    expect(isReferralPartner({ title: "Founder", company: "Acme Inc, CA" })).toBe(false);
    expect(isReferralPartner({ title: "Junior Accountant", company: "Acme Pvt Ltd" })).toBe(false);
    expect(isReferralPartner({ title: "Legal Assistant", company: "Acme" })).toBe(false);
    expect(isReferralPartner({ title: "CA", company: "Shah & Co" })).toBe(true);
    expect(isReferralPartner({ title: "Partner", company: "Mehta Chartered Accountants" })).toBe(true);
    expect(isReferralPartner({ title: "Attorney", company: "Acme" })).toBe(true);
  });
});

describe("gate: legal form and customer geography", () => {
  const base = { title: "Founder", email: "a@acme.com", country: "India", industry: "Software" };
  it("holds trusts/NGOs and small India-only proprietorships; keeps companies and US-linked ones", () => {
    const g = (details: object, company: object = {}) => gate(lead(base), research({ details, company: { ...research().company, usPresence: "no", ...company } } as never));
    expect(g({ legalForm: "trust_or_society" }).reasons).toContain("non_profit_or_course");
    expect(gate(lead(base), research({ company: { ...research().company, summary: "ISKCON temple in Hubli, donation funded" } })).reasons).toContain("non_profit_or_course");
    expect(g({ legalForm: "proprietorship", revenueGeography: "india_only" }).reasons).toContain("local_india_only");
    expect(g({ legalForm: "partnership", revenueGeography: "india_only" }).reasons).toContain("local_india_only");
    expect(g({ legalForm: "private_limited", revenueGeography: "india_only" }).reasons).not.toContain("local_india_only");
    const asked = gate(lead({ ...base, description: "Company registration in U.S.Access to the US market" }),
      research({ details: { legalForm: "partnership", revenueGeography: "india_only" }, company: { ...research().company, usPresence: "no" } } as never));
    expect(asked.reasons).not.toContain("local_india_only");
    expect(g({ legalForm: "proprietorship", revenueGeography: "india_and_us" }).reasons).not.toContain("local_india_only");
    const proven = gate(lead(base), research({ details: { legalForm: "proprietorship", revenueGeography: "india_only" }, company: { ...research().company, usPresence: "likely" },
      verification: { usPresenceSources: ["https://x.com/us-office"] } } as never));
    expect(proven.reasons).not.toContain("local_india_only");
  });
});

describe("gate: incorporation track", () => {
  const base = { title: "Founder", email: "a@gmail.com", country: "India", industry: "Software" };
  it("asked for a US company: no score / company-not-found hold, flagged; others still held", () => {
    const notFound = research({ company: { ...research().company, found: false, summary: "nothing found" } }, null);
    const asked = gate(lead({ ...base, description: "Company registration in U.S.Access to the US market" }), notFound);
    expect(asked.reasons).not.toContain("company_not_found");
    expect(asked.reasons).not.toContain("pre_score_below_min");
    expect(asked.matchedSignals).toContain("incorporation_track");
    expect(gate(lead(base), notFound).reasons).toContain("company_not_found");
    const low = research({ confidence: "low", check: {} as never });
    expect(gate(lead({ ...base, description: "Company registration in U.S." }), low).reasons).not.toContain("needs_review");
  });
});

describe("gate: developer brief phase 1 (tiers + data checks)", () => {
  it("domainMismatch: flags a website that shares nothing with the company name", async () => {
    const { domainMismatch } = await import("../../src/core/gate.js");
    expect(domainMismatch("Sutherland Global", "start.com")).toBe(true);
    expect(domainMismatch("Sutherland Global", "sutherlandglobal.com")).toBe(false);
    expect(domainMismatch("BNG Advisors Pvt Ltd", "bngadvisors.com")).toBe(false);
    expect(domainMismatch("Tata Consultancy Services", "tcs.com")).toBe(false);
    expect(domainMismatch("Pvt Ltd", "x.com")).toBe(false);
  });
  it("holds a lead with no phone and no email", () => {
    expect(gate(lead({ email: undefined, phone: undefined })).reasons).toContain("no_contact");
  });
  it("'Business - ceramic' is not a real company", () => {
    expect(triage(lead({ company: "Business - ceramic", email: "a@gmail.com" }), cfg).holdReasons).toContain("no_real_company");
  });
  it("a generic company name next to a real domain goes to a person", () => {
    expect(gate(lead({ company: "Self Employed", email: "a@acme.com" })).reasons).toEqual(expect.arrayContaining(["generic_company", "needs_review"]));
  });
  it("Tier A never without a strong reason; always says why", () => {
    for (const l of [lead({ leadSource: "Meta" }), lead({ leadSource: "Calendly" })]) {
      const g = gate(l);
      if (g.priority === "P1") expect(g.tierReason).toMatch(/^Tier A/);
      expect(g.tierReason).toMatch(/^Tier [ABC]:/);
    }
  });
});

describe("gate: false-information checks", () => {
  const base = { title: "Founder", email: "a@acme.com", country: "India", industry: "Software" };
  it("US presence without a source counts as unknown", async () => {
    const { withProvenUsPresence } = await import("../../src/core/gate.js");
    const r = research({ company: { ...research().company, usPresence: "yes" } });
    expect(withProvenUsPresence(r).company.usPresence).toBe("unknown");
    const proven = { ...r, verification: { usPresenceSources: ["https://acme.com/contact-us"] } } as never;
    expect(withProvenUsPresence(proven).company.usPresence).toBe("yes");
  });
  it("dead / for-sale website and a different business are held (flagged only on the incorporation track)", () => {
    const parked = research({ siteCheck: { status: "parked", url: "https://imps.com/", checkedAt: "x" } } as never);
    expect(gate(lead(base), parked).reasons).toContain("website_not_live");
    const asked = gate(lead({ ...base, description: "Company registration in U.S." }), parked);
    expect(asked.reasons).not.toContain("website_not_live");
    expect(asked.matchedSignals).toContain("website_not_live");
    const other = research({ company: { ...research().company, website: "shopx.com", summary: "The CRM name 'Facebook' does not match the domain shopx.com" } });
    expect(gate(lead(base), other).reasons).toContain("company_mismatch");
    expect(gate(lead(base), research({ company: { ...research().company, identityMatch: "match", summary: "could not confirm the founder" } })).reasons).not.toContain("company_mismatch");
  });
});

describe("gate: domain_mismatch spares a found company on a live site", () => {
  it("brand vs legal name with a live site is not held; no research still is", () => {
    const l = lead({ company: "ClimeUp", domain: "greenworks.in", email: "a@greenworks.in" });
    const live = research({ siteCheck: { status: "live", url: "https://greenworks.in", checkedAt: "2026-11-24T00:00:00Z" } }, "greenworks.in");
    expect(gate(l, live).reasons).not.toContain("domain_mismatch");
    expect(gate(l).reasons).toContain("domain_mismatch");
  });
});

describe("gate: a wrong Zoho company name is not a different company", () => {
  // Zoho said "Merchant Navy" (a job field); research found Navi Grace Ship Management at the lead's own email domain, registry active.
  const l = lead({ title: "Director", company: "Merchant Navy", domain: "navigraceship.com", email: "jose@navigraceship.com", country: "India", phone: "+919800000000" });
  const found = (website: string) => research({
    company: { ...research().company, website: `https://${website}`, summary: "The CRM name 'Merchant Navy' does not match the registered name" },
    verification: { registry: { found: "yes", status: "Active", legalName: "NAVI GRACE SHIP MANAGEMENT LLP", jurisdiction: "India" } },
  } as never, website);
  it("research at the lead's own domain + registry: no domain or company mismatch hold", () => {
    const g = gate(l, found("navigraceship.com"));
    expect(g.reasons).not.toContain("domain_mismatch");
    expect(g.reasons).not.toContain("company_mismatch");
    expect(g.reasons).not.toContain("needs_review");
    expect(g.matchedSignals).not.toContain("company_mismatch");
  });
  it("research about a different domain is still a mismatch", () => {
    const g = gate(l, found("othership.com"));
    expect(g.matchedSignals).toContain("company_mismatch");
    expect(g.reasons).toContain("domain_mismatch");
  });
});

describe("audit 4 Dec 2026: rules that held good leads", () => {
  const reg = (legalName: string, status = "Active") => ({ verification: { registry: { found: "yes", status, legalName, jurisdiction: "India" } } });
  it("titles: an owner word beats a soft junior word; working for the owner stays junior", () => {
    const dmc = cfg.icp.decisionMaker;
    for (const t of ["Founder & Sales Executive", "Owner - Marketing Executive", "CEO & Executive Coach", "Chief Executive", "Associate Managing Director",
      "Executive Coach/Master Trainer/Founder", "Proprietor | Account Executive", "Executive Director", "Managing Partner"]) expect(classifyTitle(t, dmc), t).toBe("decision_maker");
    for (const t of ["Executive Assistant to the Founder", "Assistant to the CEO", "Associate - Founder's Office", "Founder's Office Intern", "Founder Office Intern",
      "Sales Executive", "Jr Partner", "Associate", "Student Founder"]) expect(classifyTitle(t, dmc), t).toBe("not_decision_maker");
  });
  it("unreadable names: decoration is not unreadable, question marks and symbols still are", () => {
    expect(isUnreadableName("\u2591S\u2591O\u2591H\u2591A\u2591I\u2591L\u2591 \u2591A\u2591H\u2591M\u2591E\u2591D\u2591")).toBe(false);
    expect(isUnreadableName("Priya\u{1F496}\u{1F496}\u{1F496}")).toBe(false);
    expect(isUnreadableName("Ravi Kumar")).toBe(false);
    for (const n of ["?????", "?????? ?????", "who$$$$$???", "P.$", "\u{1F496}\u{1F496}"]) expect(isUnreadableName(n), n).toBe(true);
  });
  it("registry status: only a clear closed status is closed", () => {
    expect(registryState("Strike Off")).toBe("closed");
    expect(registryState("Dissolved")).toBe("closed");
    expect(registryState("Active")).toBe("active");
    expect(registryState("Listed as a proprietorship incorporated 13-Dec-2021; explicit active/struck-off status not stated")).toBe("active"); // 9 Dec 2026: not a closure
    expect(registryState("Active per thecompanycheck and Instafinancials; Vakilsearch lists inactive for e-filing")).toBe("active");
    expect(registryState("Conflicting: MCA shows struck off; Crunchbase and Tracxn show active")).toBe("unclear");
    const l = lead({ title: "Founder", company: "Utech Enc", email: "a@utechenc.com", country: "India", industry: "Engineering" });
    const unclear = gate(l, research(reg("Utech Enc", "Conflicting: MCA shows struck off; Tracxn shows active") as never, "utechenc.com"));
    expect(unclear.reasons).not.toContain("company_inactive");
    expect(unclear.reasons).toEqual(expect.arrayContaining(["company_status_unclear", "needs_review"]));
    expect(gate(l, research(reg("Utech Enc", "Strike Off") as never, "utechenc.com")).reasons).toContain("company_inactive");
  });
  it("company mismatch: the registry names the lead's company, though the email domain is elsewhere", () => {
    const l = lead({ title: "Founder", company: "Sofist Solutions Pvt.Ltd.", email: "a@codecresttech.com", country: "India", industry: "Software" });
    const said = { ...research().company, website: "https://www.sofistsolutions.com/", summary: "The CRM domain (codecresttech.com) does not match the company's site" };
    expect(gate(l, research({ company: said, ...reg("SOFIST SOLUTIONS PRIVATE LIMITED") } as never)).reasons).not.toContain("company_mismatch");
    expect(gate(l, research({ company: said, ...reg("HERBALICIOUS FOODS PRIVATE LIMITED") } as never)).reasons).toContain("company_mismatch");
    expect(gate(l, research({ company: said, ...reg("SOFIST SOLUTIONS PRIVATE LIMITED", "Strike Off") } as never)).reasons).toContain("company_mismatch");
  });
  it("generic Zoho name: fine when research found the company at the lead's own domain and backs it", () => {
    const l = lead({ title: "Owner", company: "Self-employed", domain: "divinemetrology.in", email: "a@gmail.com", country: "India", industry: "Manufacturing" });
    const live = { siteCheck: { status: "live", url: "https://www.divinemetrology.in/", checkedAt: "x" } };
    expect(gate(l, research(live as never, "https://www.divinemetrology.in/")).reasons).not.toContain("generic_company");
    expect(gate(l, research(live as never, "https://othersite.com/")).reasons).toContain("generic_company");
    expect(gate(l, research({ ...live, company: { ...research().company, found: false } } as never, "https://www.divinemetrology.in/")).reasons).toContain("generic_company");
    expect(gate(l).reasons).toContain("generic_company");
  });
  it("website down: a registry-confirmed company is not held for a dead site; a parked one still is", () => {
    const l = lead({ title: "Director", company: "", email: "k@nuvvagen.in", country: "India", industry: "Pharma" });
    const at = (status: string, legal = "NUVVAGEN BIOSCIENCE PRIVATE LIMITED") =>
      gate(l, research({ siteCheck: { status, url: "https://nuvvagen.com", checkedAt: "x" }, ...reg(legal) } as never, "https://nuvvagen.com")).reasons;
    expect(at("dead")).not.toContain("website_not_live");
    expect(at("parked")).toContain("website_not_live");
    expect(at("dead", "OTHER PHARMA PRIVATE LIMITED")).toContain("website_not_live");
  });
  it("domain mismatch: the person's work email matches the company name, the Website field does not", () => {
    const base = { title: "CEO", company: "NTPL world", domain: "doctorondoor.in", country: "India", industry: "Software" };
    expect(gate(lead({ ...base, email: "ceoaklesh@ntpl.world" })).reasons).not.toContain("domain_mismatch");
    expect(gate(lead({ ...base, email: "aklesh@gmail.com" })).reasons).toContain("domain_mismatch");
  });
  it("role: research 'unlikely' with a senior title or no title goes to a person, with a junior title it holds", () => {
    const l = lead({ company: "Terv", email: "s@terv.pro", country: "India", industry: "Software" });
    const r = (confirmedTitle: string | null) => research({ poc: { decisionMaker: "unlikely", confirmedTitle, reasoning: "r", linkedinFound: true } }, "terv.pro");
    for (const t of ["Chief Technical Officer", null]) {
      const g = gate(l, r(t));
      expect(g.outcome).toBe("hold");
      expect(g.reasons).not.toContain("not_decision_maker");
      expect(g.reasons).toEqual(expect.arrayContaining(["dm_unknown", "needs_review"]));
    }
    expect(gate(l, r("Sales Executive")).reasons).toContain("not_decision_maker");
  });
  it("no company in Zoho but research found a registered company: a person checks, not a silent hold", () => {
    const l = lead({ title: "Co-Founder", company: "", email: "g@gmail.com", country: "India" });
    const g = gate(l, research(reg("YBS INDUSTRIES LLP") as never, null));
    expect(g.reasons).not.toContain("insufficient_data");
    expect(g.reasons).toEqual(expect.arrayContaining(["company_found_by_name", "needs_review"]));
    expect(gate(l).reasons).toContain("insufficient_data");
    expect(gate(l, research({ company: { ...research().company, found: false } }, null)).reasons).toContain("insufficient_data");
  });
  it("typos of free mail are not a company domain", () => {
    expect(triage(lead({ title: "Founder", company: "", email: "a@gamil.com", country: "India" }), cfg).holdReasons).toContain("insufficient_data");
    expect(triage(lead({ title: "Founder", company: "", email: "a@email.com", country: "India" }), cfg).holdReasons).toContain("insufficient_data");
  });
  it("the website the lead gave us names the person as its founder: that business is theirs, whatever Zoho's name", () => {
    // Herbalicious: Zoho company 'Stacx', Website herbalicious.in, research refused it over the name; Tracxn names founder Farah Arif Khan.
    const l = lead({ lastName: "Arif Khan", company: "Stacx", domain: "herbalicious.in", email: "arif.khans@gmail.com", phone: "+919800002201", country: "India", industry: "Cosmetics" });
    const r = (note: string, website = "https://herbalicious.in", site = "live") => research({
      company: { ...research().company, found: false, identityMatch: "mismatch", website, summary: "The CRM name 'Stacx' does not match the domain herbalicious.in." },
      siteCheck: { status: site, url: website, checkedAt: "x" }, sources: [{ url: "https://tracxn.com/x", note }], confidence: "low",
    } as never, website);
    const g = gate(l, r("Tracxn profile: Mumbai-based, founded 2017, founder Farah Arif Khan"));
    for (const x of ["domain_mismatch", "company_mismatch", "company_not_found", "needs_review"]) expect(g.reasons, x).not.toContain(x);
    expect(g.dm).toBe("decision_maker");
    expect(g.matchedSignals).toContain("owner_named_on_site");
    // Still held: the name is not there, the site is someone else's, the site is down, or the sentence says it is not them.
    expect(gate(l, r("Tracxn profile: founder Farah Siddiqui")).reasons).toContain("domain_mismatch");
    expect(gate(l, r("founder Farah Arif Khan", "https://otherbrand.com")).matchedSignals).not.toContain("owner_named_on_site");
    expect(gate(l, r("founder Farah Arif Khan", "https://herbalicious.in", "dead")).matchedSignals).not.toContain("owner_named_on_site");
    expect(gate(l, r("Arif Khan is not the founder of this brand")).matchedSignals).not.toContain("owner_named_on_site");
    // One-word names never match.
    expect(gate(lead({ lastName: "Khan", company: "Stacx", domain: "herbalicious.in", email: "k@gmail.com", country: "India" }), r("founder Farah Arif Khan")).matchedSignals).not.toContain("owner_named_on_site");
  });
  it("website down for now: the person named as its founder on the web (2+ sources), or Apollo/Clay knowing it, backs the company", () => {
    // ExpansiveTEK: site down at the re-check; research had LinkedIn + RocketReach naming Manish Mehta Founder and President.
    const l = lead({ firstName: "Manish", lastName: "Mehta", company: "Self employed", domain: "expansivetek.com", email: "manish@gmail.com", phone: "+14155550100", country: "India", industry: "Engineering" });
    const r = (site: string, over: Record<string, unknown> = {}) => research({
      company: { ...research().company, found: true, website: "https://expansivetek.com", summary: "ExpansiveTEK is a small engineering services firm. Its founder and president, Manish Mehta, is listed in San Francisco." },
      siteCheck: { status: site, url: "https://expansivetek.com/", checkedAt: "x" },
      sources: [{ url: "https://www.linkedin.com/in/x/", note: "Founder and President profile, ExpansiveTEK" }, { url: "https://rocketreach.co/x", note: "Lists Founder and President at ExpansiveTEK" }],
      ...over,
    } as never, "https://expansivetek.com");
    const down = gate(l, r("dead"));
    for (const x of ["generic_company", "website_not_live"]) expect(down.reasons, x).not.toContain(x);
    // For sale is not "down for now": the domain is not theirs any more.
    expect(gate(l, r("parked")).reasons).toContain("website_not_live");
    // One source only, nothing from Apollo/Clay: not enough.
    const one = gate(l, r("dead", { sources: [{ url: "https://www.linkedin.com/in/x/", note: "profile" }] }));
    expect(one.reasons).toEqual(expect.arrayContaining(["generic_company", "website_not_live"]));
    // Apollo's free search knows the company: enough on its own.
    const apollo = gate(l, r("dead", { sources: [], company: { ...research().company, found: true, website: "https://expansivetek.com", summary: "s" }, apolloCompany: { name: "ExpansiveTEK", people: 2 } }));
    for (const x of ["generic_company", "website_not_live"]) expect(apollo.reasons, x).not.toContain(x);
    // Someone else named as the founder: not backed.
    const other = gate(l, r("dead", { company: { ...research().company, found: true, website: "https://expansivetek.com", summary: "Its founder, Rahul Shah, runs it." } }));
    expect(other.reasons).toContain("website_not_live");
  });
  it("role unknown but the lead's own phone (or own email) is on their own website: they run it, decision maker", () => {
    // Furniture Port: no title in Zoho, research could not find Shubham Sachdeva online; his mobile is the site's 'Call Us' number.
    const l = lead({ lastName: "Shubham Sachdeva", company: "Furniture port", domain: "furnitureport.in", email: "furnitureportsrs@gmail.com", phone: "7988379292", country: "India", industry: "Retail" });
    const r = (cos?: { phone: boolean; email: boolean }, dm = "unknown") => research({
      poc: { decisionMaker: dm, confirmedTitle: null, reasoning: "No source ties him to the company", linkedinFound: false },
      ...(cos ? { contactOnSite: { ...cos, at: "x" } } : {}),
    } as never, "https://furnitureport.in");
    const g = gate(l, r({ phone: true, email: false }));
    expect(g.dm).toBe("decision_maker");
    expect(g.dmBasis).toBe("contact_on_site");
    expect(g.matchedSignals).toContain("contact_on_own_site");
    for (const x of ["dm_unknown", "needs_review"]) expect(g.reasons, x).not.toContain(x);
    // No match: still unknown, a person checks.
    expect(gate(l, r({ phone: false, email: false })).reasons).toContain("dm_unknown");
    expect(gate(l, r()).reasons).toContain("dm_unknown");
    // A junior title still wins.
    expect(gate(lead({ ...l, title: "Sales Executive" } as never), r({ phone: true, email: false })).dm).not.toBe("decision_maker");
    // An info@-style mailbox on the site is not the person.
    expect(gate(lead({ ...l, email: "info@furnitureport.in", phone: "1" } as never), r({ phone: false, email: true })).reasons).toContain("dm_unknown");
  });
  it("local India-only: a Canada ask is cross-border", () => {
    const r = research({ details: { legalForm: "proprietorship", revenueGeography: "india_only" }, company: { ...research().company, usPresence: "no" } } as never);
    const base = { title: "Owner", email: "a@acme.com", country: "India", industry: "Architecture" };
    expect(gate(lead({ ...base, servicesRequired: "Canada company setup" }), r).reasons).not.toContain("local_india_only");
    expect(gate(lead(base), r).reasons).toContain("local_india_only");
  });
});

describe("tier: revenue as a strong reason", () => {
  const base = { title: "Founder", email: "a@acme.com", country: "India", industry: "Software", phone: "+919800000000" };
  it("small estimated revenue does not make Tier A; $1.2M+ can", () => {
    const at = (usd: number) => gate(lead(base), research({ details: { annualRevenueUsd: usd, revenueBasis: "estimated" },
      company: { ...research().company, usPresence: "yes", crossBorderEvidence: ["US LLC + India office"] },
      verification: { usPresenceSources: ["https://a.com", "https://b.com"] } } as never));
    const small = at(300_000), big = at(5_000_000);
    expect(small.priority).not.toBe("P1");
    if (big.priority === "P1") expect(big.tierReason).toMatch(/^Tier A/);
    expect(["P1", "P2"]).toContain(big.priority);
  });
  it("R03 stated-only: an estimated or unrecorded revenue adds no points and is not a Tier A reason; a stated one still counts", () => {
    const on = { ...cfg, enrichment: { ...cfg.enrichment, gate: { ...cfg.enrichment.gate, revenueStatedOnly: true } } };
    const at = (c: typeof cfg, basis?: "stated" | "estimated", usd: number | null = 5_000_000) => decideGate({ lead: lead(base), tier0: triage(lead(base), c), now, cfg: c,
      research: research({ details: { annualRevenueUsd: usd, ...(basis ? { revenueBasis: basis } : {}) } } as never) });
    const noRevenue = at(cfg, undefined, null);
    expect(cfg.enrichment.gate.revenueStatedOnly).toBe(false);
    const offEst = at(cfg, "estimated"), onEst = at(on, "estimated"), onNone = at(on), onStated = at(on, "stated");
    expect(offEst.matchedSignals).toContain("revenue_5m");
    expect(offEst.tierReason).toContain("big company (revenue)");
    for (const g of [onEst, onNone]) {
      expect(g.matchedSignals).not.toContain("revenue_5m");
      expect(g.tierReason).not.toContain("big company (revenue)");
      expect(g.preScore).toBe(noRevenue.preScore);
      expect(g.priority).toBe(noRevenue.priority);
    }
    expect(onStated.matchedSignals).toContain("revenue_5m");
    expect(onStated.preScore).toBe(offEst.preScore);
  });
});

describe("gate: tier reason lines (tier rules doc)", () => {
  it("Tier B and C say what is missing for the tier above; Tier A names its signals", () => {
    for (const l of [lead({ leadSource: "Calendly" }), lead({ leadSource: "Meta" }), lead({ company: "", email: "a@gmail.com", servicesRequired: "Company registration" })]) {
      const g = gate(l);
      if (g.priority === "P2") expect(g.tierReason).toMatch(/^Tier B: .* · Not A because: /);
      if (g.priority === "P3") expect(g.tierReason).toMatch(/^Tier C: .* · Not B because: /);
      if (g.priority === "P1") expect(g.tierReason).not.toMatch(/strong trigger/);
    }
  });
  it("Tier A needs the role backed by 2 sources and a proven company", () => {
    const g = gate(lead({ leadSource: "Calendly" }), research({}));
    expect(g.priority).not.toBe("P1");
    expect(g.tierReason).toMatch(/Not A because: .*(role not backed|company not proven)/);
  });
});

// From the 6 Dec 2026 check of 52 held leads (7 held wrongly): each rule change here is one of those leads. A second source or the
// form already showed the lead was real; one rule still held it. Holds for missing data (no company, not found, site down) were right.
describe("held-lead check, 6 Dec 2026", () => {
  const lowConf = { confidence: "low" as const, check: { verified: [], downgraded: [], registry: false, aiConfidence: "low" as const } };
  it("a US state picked on the form is a US company ask (Harjeet Singh: 'investorsWyoming (Tax benefits)', answers joined with no space)", () => {
    const description = "I run a profitable bootstrapped company in IndiaTo raise venture capital or attract investorsWyoming (Tax benefits)";
    expect(parseLeadForm({ description }).services).toContain("incorporation");
    expect(parseLeadForm({ description: "Delaware C corp" }).services).toContain("incorporation");
    const l = lead({ company: undefined, lastName: "Harjeet Singh", email: "h@gmail.com", phone: "+919800000001", description });
    const r = research({ ...lowConf, company: { ...research().company, found: false, website: null }, poc: { decisionMaker: "unknown", confirmedTitle: null, reasoning: "r", linkedinFound: false } }, null);
    expect(gate(l, r).reasons).toEqual([]);
  });
  it("'Need to create' with a placeholder website is no company yet, not junk; with a US company ask they are the buyer (Balaji)", () => {
    const l = lead({ company: "Need to create", lastName: "Balaji", domain: "nil.com", email: "b@gmail.com", phone: "9952000001", description: "Company registration in U.S.Access to the US market" });
    const t = triage(l, cfg);
    expect(t).toMatchObject({ individual: true, holdReasons: [] });
    expect(t.companyDomain).toBeUndefined();
    expect(gate(l, research({ company: { ...research().company, found: false, website: null } }, null)).reasons).toEqual([]);
    // No form answer: still held, as missing a company (not as junk).
    expect(triage(lead({ ...l, description: undefined }), cfg).holdReasons).toEqual(["insufficient_data"]);
    // A city as the company stays junk; a placeholder website next to a named company is left as it was.
    expect(triage(lead({ ...l, company: "Mumbai" }), cfg).holdReasons).toContain("junk_lead");
    expect(triage(lead({ ...l, company: "TCS" }), cfg).companyDomain).toBe("nil.com");
  });
  it("US bank account only: an Indian phone or an Indian company form is the India link (EAG Softwares Private Limited)", () => {
    const l = lead({ company: "EAG Softwares Private Limited", firstName: "Shiva", lastName: "C", email: "s@eagsoftwares.com", phone: "+919300000001", servicesRequired: "US Business Bank Account" });
    expect(triage(l, cfg).holdReasons).not.toContain("bank_account_only");
    expect(triage(lead({ ...l, phone: "+14155550100" }), cfg).holdReasons).not.toContain("bank_account_only"); // "Private Limited"
    expect(triage(lead({ ...l, company: "EAG Softwares", phone: "+14155550100" }), cfg).holdReasons).toContain("bank_account_only");
  });
  it("low confidence does not send to a person when a second source proves the company and the contact is a decision maker (ASI Solutions)", () => {
    const l = lead({ company: "ASI Solutions", firstName: "Tanveer", lastName: "Ahmad", email: "info@asisolutions.in", phone: "+919800000002", country: "India" });
    const r = (site: string) => research({ ...lowConf, siteCheck: { status: site, url: "https://asisolutions.in/", checkedAt: "x" },
      poc: { decisionMaker: "likely", confirmedTitle: "Managing Director", reasoning: "r", linkedinFound: false } } as never, "https://asisolutions.in");
    expect(gate(l, r("live")).reasons).not.toContain("needs_review");
    // Nothing backs the company: still a person's check.
    expect(gate(l, r("unknown")).reasons).toContain("needs_review");
  });
  it("a Website typed without its ending still names the site research found (Cargo Matters: 'www.cargomatters' for cargomatters.in)", () => {
    const l = lead({ company: "Cargo Matters", firstName: undefined, lastName: "Cargo Matters", domain: "www.cargomatters", phone: "+918800000001", country: "India" });
    const r = research({ siteCheck: { status: "live", url: "https://www.cargomatters.in/", checkedAt: "x" } } as never, "https://www.cargomatters.in");
    expect(gate(l, r).reasons).not.toContain("generic_company");
    // Another site is not theirs.
    expect(gate(l, research({ siteCheck: { status: "live", url: "https://cargo.com/", checkedAt: "x" } } as never, "https://cargo.com")).reasons).toContain("generic_company");
  });
  it("struck off but the business's website is live: a person checks instead of 'company closed' (Tantra T-Shirts)", () => {
    const l = lead({ company: "Tantra T-Shirts", firstName: "Ranjiv", lastName: "R", email: "r@tantrauniverse.com", phone: "+919800000003", country: "India" });
    const r = (site: string) => research({ siteCheck: { status: site, url: "https://tantratshirts.com/", checkedAt: "x" },
      verification: { registry: { found: "yes", legalName: "TANTRA T-SHIRTS PRIVATE LIMITED", jurisdiction: "India", status: "Strike Off", url: null }, companySources: [], usPresenceSources: [], indiaPresenceSources: [], pocRoleSources: [] } } as never, "https://tantratshirts.com");
    const live = gate(l, r("live"));
    expect(live.reasons).toEqual(expect.arrayContaining(["company_status_unclear", "needs_review"]));
    expect(live.reasons).not.toContain("company_inactive");
    expect(gate(l, r("dead")).reasons).toContain("company_inactive");
  });
});
