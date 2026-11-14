/** Lead research (Claude + web search) output. Also the submit_output tool schema. Facts only: the gate decides. */
import { z } from "zod";

export const DmVerdict = z.enum(["yes", "likely", "unlikely", "unknown"]);
export const Presence = z.enum(["yes", "likely", "no", "unknown"]);
export const TriggerType = z.enum(["funding", "finance_hiring", "us_expansion", "india_expansion", "leadership_change", "compliance_issue", "acquisition", "other"]);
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
  }),
  /** Proof for the facts the gate relies on: official registry record + the source URLs behind each key fact. */
  verification: z.object({
    registry: z.object({
      found: z.enum(["yes", "no", "unknown"]),
      /** Legal entity name as registered, e.g. "Acme Technologies Private Limited". */
      legalName: z.string().max(160).nullable(),
      jurisdiction: z.string().max(60).nullable(),
      status: z.string().max(40).nullable(),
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
export type ResearchData = Omit<ResearchLlmData, Optional> & Partial<Pick<ResearchLlmData, Optional>> & { decisionMakers?: DecisionMakerContact[]; check?: VerificationCheck; factCheck?: FactCheckResult };
