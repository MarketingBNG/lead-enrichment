/** Lead research (Claude + web search) output. Also the submit_output tool schema. Facts only: the gate decides. */
import { z } from "zod";

export const DmVerdict = z.enum(["yes", "likely", "unlikely", "unknown"]);
export const Presence = z.enum(["yes", "likely", "no", "unknown"]);
export const TriggerType = z.enum(["funding", "finance_hiring", "us_expansion", "india_expansion", "leadership_change", "compliance_issue", "compliance_gap", "us_hiring", "acquisition", "other"]);
export const EmployeeRange = z.enum(["1-10", "11-50", "51-200", "201-500", "501-1000", "1001-5000", "5000+", "unknown"]);

export const ResearchLlmOutput = z.object({
  company: z.object({
    /** false: the company could not be identified confidently (leave the rest unknown/null). */
    found: z.boolean(),
    summary: z.string().max(600),
    industry: z.string().max(80).nullable(),
    employeeRange: EmployeeRange,
    hqCountry: z.string().max(60).nullable(),
    usPresence: Presence,
    indiaPresence: Presence,
    crossBorderEvidence: z.array(z.string().max(200)).max(5),
    website: z.string().max(200).nullable(),
    signals: z.array(z.string().max(200)).max(5),
    /** Shares listed on a stock exchange (NYSE, NASDAQ, NSE, BSE...). */
    publiclyListed: z.boolean(),
    /** Does the company found match the lead's company name / email domain / website? mismatch = research found a different business. */
    identityMatch: z.enum(["match", "mismatch", "unsure"]).optional(),
  }),
  poc: z.object({
    decisionMaker: DmVerdict,
    confirmedTitle: z.string().max(120).nullable(),
    reasoning: z.string().max(400),
    linkedinFound: z.boolean(),
    /** The POC's personal LinkedIn profile URL, when a search result shows it. */
    linkedinUrl: z.string().max(300).nullable().optional(),
  }),
  /** Other leaders at the company found on the web (owners, founders, C-level, directors, finance heads). */
  contacts: z.array(z.object({
    name: z.string().max(120),
    title: z.string().max(120).nullable(),
    linkedinUrl: z.string().max(300).nullable(),
    decisionMaker: DmVerdict,
    evidence: z.string().max(200),
    sourceUrl: z.string().max(300).nullable(),
  })).max(6),
  /** Everything else public about the company and the contact. Business facts only (no personal phone/email/address). */
  details: z.object({
    companyLinkedinUrl: z.string().max(1000).nullable().optional(),
    foundedYear: z.string().max(40).nullable().optional(),
    registryId: z.string().max(1000).nullable().optional(),
    hqAddress: z.string().max(1000).nullable().optional(),
    usOffice: z.string().max(1000).nullable().optional(),
    indiaOffice: z.string().max(1000).nullable().optional(),
    publicPhone: z.string().max(1000).nullable().optional(),
    publicEmail: z.string().max(1000).nullable().optional(),
    revenueRange: z.string().max(1000).nullable().optional(),
    /** Annual revenue in USD (e.g. 2000000): stated by a source, or the model's best estimate (see revenueBasis); null when there is no basis. */
    annualRevenueUsd: z.number().nullable().optional(),
    /** stated = a source gives the figure; estimated = inferred (headcount x typical revenue per employee, funding, registry capital, pricing); unknown = no basis. */
    revenueBasis: z.enum(["stated", "estimated", "unknown"]).nullable().optional(),
    /** idea = no product/customers yet; pre_revenue = building, no revenue; operating = selling. */
    businessStage: z.enum(["idea", "pre_revenue", "operating", "unknown"]).nullable().optional(),
    funding: z.string().max(1000).nullable().optional(),
    openFinanceRoles: z.array(z.string().max(1000)).max(10).nullable().optional(),
    recentNews: z.array(z.object({ headline: z.string().max(1000), date: z.string().max(40).nullable(), url: z.string().max(1000).nullable() })).max(10).nullable().optional(),
    pocBackground: z.string().max(1000).nullable().optional(),
    /** Legal form from the registry / site: who we would actually contract with. */
    legalForm: z.enum(["private_limited", "public_limited", "llp", "partnership", "proprietorship", "trust_or_society", "us_corp", "us_llc", "other", "unknown"]).nullable().optional(),
    /** Where their customers / revenue are. */
    revenueGeography: z.enum(["india_only", "us", "india_and_us", "other_international", "unknown"]).nullable().optional(),
  }).nullable().optional(),
  /** Reasons they may need a fractional CFO now. Only with a source; recent (last ~12 months) preferred. */
  triggers: z.array(z.object({
    type: TriggerType,
    detail: z.string().max(200),
    date: z.string().max(20).nullable(),
    sourceUrl: z.string().max(300).nullable(),
  })).max(5),
  /** Does the company have a finance leader (CFO, VP Finance, Finance Director, Controller)? "no" = opportunity. */
  financeTeam: z.object({
    hasFinanceHead: z.enum(["yes", "no", "unknown"]),
    financeHeadName: z.string().max(120).nullable(),
    note: z.string().max(200),
  }),
  /** For the sales rep: grounded in the research above, no invented facts. */
  outreach: z.object({
    openingLine: z.string().max(300),
    talkingPoints: z.array(z.string().max(200)).max(3),
    /** Facts the web rarely shows; the rep asks them on the call (current CPA/accountant, US entity, accounting software, investors). */
    discoveryQuestions: z.array(z.string().max(200)).max(4).optional(),
  }),
  /** Proof for the facts the gate relies on: official registry record + the source URLs behind each key fact. */
  verification: z.object({
    registry: z.object({
      found: z.enum(["yes", "no", "unknown"]),
      /** Legal entity name as registered, e.g. "Acme Technologies Private Limited". */
      legalName: z.string().max(160).nullable(),
      jurisdiction: z.string().max(300).nullable(),
      status: z.string().max(300).nullable(),
      url: z.string().max(300).nullable(),
    }),
    /** URLs (from your searches) backing each fact; 2+ independent sites = verified. */
    companySources: z.array(z.string().max(300)).max(4),
    usPresenceSources: z.array(z.string().max(300)).max(4),
    indiaPresenceSources: z.array(z.string().max(300)).max(4),
    pocRoleSources: z.array(z.string().max(300)).max(4),
  }),
  sources: z.array(z.object({ url: z.string().max(300), note: z.string().max(160) })).max(8),
  confidence: z.enum(["high", "medium", "low"]),
});
export type ResearchLlmData = z.infer<typeof ResearchLlmOutput>;

/** A decision-maker candidate at the lead's company: from the web (Claude), Apollo people search (free), or both. */
export interface DecisionMakerContact {
  name: string;
  title: string | null;
  decisionMaker: z.infer<typeof DmVerdict>;
  source: "web" | "apollo" | "both";
  linkedinUrl?: string | null;
  evidence?: string;
  sourceUrl?: string | null;
  /** Apollo person id: lets "Reveal" match exactly (1 Apollo credit). */
  apolloId?: string;
  hasEmail?: boolean;
  hasDirectPhone?: boolean;
}
/** Stored research: the LLM output plus the merged decision-maker list (older rows lack both new fields). */
/** Result of the two-source rule (research/verify.ts). */
export interface VerificationCheck {
  /** Facts with 2+ independent sources (or an official registry record for the company). */
  verified: Array<"company" | "usPresence" | "indiaPresence" | "pocRole">;
  /** Facts the AI said "yes" with fewer than 2 sources: downgraded to "likely". */
  downgraded: Array<"usPresence" | "indiaPresence" | "pocRole">;
  registry: boolean;
  /** The AI's own confidence before the rule. */
  aiConfidence: "high" | "medium" | "low";
}
import type { FactCheckResult } from "../research/factcheck.js";
type Optional = "contacts" | "triggers" | "financeTeam" | "outreach" | "verification";
export type ResearchData = Omit<ResearchLlmData, Optional> & Partial<Pick<ResearchLlmData, Optional>> & { siteCheck?: import("../research/site-check.js").SiteCheck; decisionMakers?: DecisionMakerContact[]; check?: VerificationCheck; factCheck?: FactCheckResult; freshNews?: import("../research/fresh-news.js").FreshNewsResult;
  /** The contact as found by Apollo's FREE people search (no credit): an independent title source, and whether Apollo has a work email. */
  apolloPoc?: { apolloId: string; title: string | null; hasEmail?: boolean; hasDirectPhone?: boolean } | null;
  /** The lead's own phone/mobile or email appears on the lead's own website (free check when the site is read). */
  contactOnSite?: { phone: boolean; email: boolean; at: string };
  /** The company as Apollo's FREE search has it at the lead's website (name + how many senior people it lists). */
  apolloCompany?: { name: string; people: number } | null;
  /** The company as Clay's FREE company search has it at the lead's website (added from outside, no credits). */
  clayCompany?: { name: string; size?: string | null; employees?: number | null; country?: string | null; industry?: string | null; linkedin?: string | null; at: string } | null;
  /** When the free Apollo facts above were last looked up. */
  apolloFactsAt?: string;
  /** False when that lookup failed (Apollo busy): the free refresh tries again. */
  apolloFactsOk?: boolean;
  /** When Apollo was searched by the person's name and company name (leads with no company domain; since 6 Dec 2026). */
  apolloNameSearchedAt?: string;
  /** Matching rules of that search (contacts.ts NAME_SEARCH_VERSION); absent = 1. */
  apolloNameSearchVersion?: number;
  /** The contact's current title as People Data Labs has it (same person at the lead's company, research/pdl.ts); null = no usable match. */
  pdlPoc?: { title: string; company: string | null; linkedinUrl: string | null; likelihood: number;
    /** Where the title came from when not PDL's current job: PDL's job history (a second current job), or the AI job check. */
    via?: "history" | "job_check"; sourceUrl?: string | null } | null;
  /** PDL has the same person at another employer now (research/pdl.ts). leadCompanyTitle / leftLeadCompanyAt: the lead's company in
   *  their PDL job history (end month = they left). The AI job check asks the web whether they still work at the lead's company. */
  pdlOther?: { title: string | null; company: string | null; linkedinUrl: string | null; likelihood: number; leadCompanyTitle: string | null; leftLeadCompanyAt: string | null } | null;
  /** The AI job check's answer (research/job-check.ts): does the contact work at the lead's company now, and as what. */
  jobCheck?: { atLeadCompany: "yes" | "no" | "unknown"; title: string | null; employer: string | null; sourceUrl: string | null; note: string; at: string } | null;
  /** When PDL was asked (once per research). */
  pdlCheckedAt?: string;
  /** When the daily PDL step last picked this lead but PDL could not be asked (one-word name, no company, month's matches used):
   *  it waits 30 days, so it does not take a place every day (research/pdl-daily.ts). */
  pdlTriedAt?: string;
  /** What PDL's answer was read for (research/pdl.ts PDL_VERSION); absent = 1. */
  pdlVersion?: number;
  /** The contact's current title as Clay's FREE people search has it: the same person found at the lead's company (added from outside, no credits). */
  clayPoc?: { title: string; company: string | null; linkedinUrl: string | null; at: string } | null;
  /** When the app looked the lead up in Clay's search itself (research/clay.ts; once per research): set even when nothing matched. */
  clayCheckedAt?: string };

/** Lenient limits above avoid paid retries; trim to display sizes when saving. */
export function trimDetails<T extends { details?: Record<string, unknown> | null }>(o: T): T {
  const d = o.details;
  if (!d) return o;
  const cut = (v: unknown, n: number) => (typeof v === "string" ? v.slice(0, n) : v);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(d)) {
    if (Array.isArray(v)) out[k] = v.slice(0, 3).map((x) => (x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([a, b]) => [a, cut(b, 300)])) : cut(x, 120)));
    else out[k] = cut(v, k === "pocBackground" ? 300 : 200);
  }
  return { ...o, details: out };
}
