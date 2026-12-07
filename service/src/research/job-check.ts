/**
 * Job check (7 Dec 2026): People Data Labs found the lead's contact working somewhere else now (research/pdl.ts, pdlOther), and
 * their PDL job history does not settle whether they are still at the lead's company. One short AI call with up to 2 web searches
 * asks just that: does this person work at the lead's company now, and as what?
 *   yes + a title + a source link -> that title settles an unknown role, as PDL's would (pdlPoc via "job_check")
 *   no / unknown                  -> shown on the lead page; the lead stays held for a person (no new hold reason)
 * Paid (about 2-3 cents), so: only for leads held for nothing but the role (the caller checks), never while research is paused,
 * at most JOB_CHECK_DAILY_CAP a day, once per research (jobCheck). Never throws.
 */
import { z } from "zod";
import type { Deps } from "../deps.js";
import type { ResearchData } from "../schemas/research.js";
import { block, INJECTION_GUARD } from "../adapters/llm/prompts.js";
import { researchPaused } from "./pause.js";

export const JobCheckOutput = z.object({
  atLeadCompany: z.enum(["yes", "no", "unknown"]),
  title: z.string().max(120).nullable(),
  employer: z.string().max(200).nullable(),
  sourceUrl: z.string().max(1000).nullable(),
  note: z.string().max(600),
});
const WEB_URL = /^https?:\/\/[^\s/]+\.[^\s/]+(\/\S*)?$/i;
const dayKey = (d: Date) => `jobcheck:day:${d.toISOString().slice(0, 10)}`;

export function jobCheckPrompt(pocName: string, company: string, domain: string | undefined, o: NonNullable<ResearchData["pdlOther"]>): { system: string; prompt: string } {
  const system = [
    "You check one fact for a sales team: does this person work at this company now, and what is their job title there?",
    "Search the web (LinkedIn profiles, the company's own website, news). Use at most 2 searches.",
    "Answer \"yes\" only if a page you found says they work at that company now; give the title it states and that page's URL as sourceUrl.",
    "Answer \"no\" if a current page shows them working only somewhere else. Answer \"unknown\" if you cannot tell. Never guess a title.",
    INJECTION_GUARD,
  ].join("\n");
  const prompt = [
    block("person", pocName),
    block("company", `${company}${domain ? ` (${domain})` : ""}`),
    block("hint", `A people database lists them now as ${o.title ?? "(no title)"} at ${o.company ?? "(unknown employer)"}` +
      (o.leadCompanyTitle ? `, and earlier as ${o.leadCompanyTitle} at the company above (no dates).` : ".") + " It may be out of date."),
  ].join("\n\n");
  return { system, prompt };
}

/** Runs the job check when PDL left the question open; returns the data unchanged when it cannot or should not run. */
export async function applyJobCheck(deps: Deps, lead: { company?: string | null }, companyDomain: string | undefined, data: ResearchData, pocName: string): Promise<ResearchData> {
  const o = data.pdlOther;
  const cap = deps.env.JOB_CHECK_DAILY_CAP ?? 10;
  if (!o || data.pdlPoc || data.jobCheck !== undefined || o.leftLeadCompanyAt || cap <= 0 || deps.llm.available === false) return data;
  const company = lead.company?.trim() || companyDomain || "";
  if (!company) return data;
  try {
    if (await researchPaused(deps)) return data;
    const key = dayKey(deps.clock.now());
    const used = Number((await deps.stores.kv.get(key)) ?? 0) || 0;
    if (used >= cap) return data;
    await deps.stores.kv.set(key, String(used + 1)); // counted before the call: a failed call is still paid for
    const p = jobCheckPrompt(pocName, company, companyDomain, o);
    const r = deps.config.enrichment.research;
    const out = await deps.llm.structured({
      task: "lead_job_check", system: p.system, prompt: p.prompt, schema: JobCheckOutput, maxTokens: 1500,
      webSearch: { maxUses: 2, toolType: r.webSearchTool, blockedDomains: r.blockedDomains },
    });
    // A title counts only with a real web address for the page that states it ("linkedin" or "n/a" is no source).
    const yes = out.atLeadCompany === "yes" && !!out.title?.trim() && WEB_URL.test(out.sourceUrl?.trim() ?? "");
    const at = deps.clock.now().toISOString();
    deps.log.info({ atLeadCompany: out.atLeadCompany, used: yes }, "job check");
    return { ...data,
      jobCheck: { atLeadCompany: out.atLeadCompany, title: out.title?.trim() || null, employer: out.employer?.trim() || null, sourceUrl: out.sourceUrl?.trim() || null, note: out.note.slice(0, 300), at },
      ...(yes ? { pdlPoc: { title: out.title!.trim(), company, linkedinUrl: o.linkedinUrl, likelihood: o.likelihood, via: "job_check" as const, sourceUrl: out.sourceUrl!.trim() } } : {}) };
  } catch (err) {
    deps.log.warn({ err: String(err) }, "job check failed; lead left as it is");
    return data;
  }
}
