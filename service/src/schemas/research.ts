/** Lead research (Claude + web search) output. Also the submit_output tool schema. Facts only: the gate decides. */
import { z } from "zod";

export const DmVerdict = z.enum(["yes", "likely", "unlikely", "unknown"]);
export const Presence = z.enum(["yes", "likely", "no", "unknown"]);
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
  }),
  sources: z.array(z.object({ url: z.string().max(300), note: z.string().max(160) })).max(8),
  confidence: z.enum(["high", "medium", "low"]),
});
export type ResearchData = z.infer<typeof ResearchLlmOutput>;
