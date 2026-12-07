/**
 * People Data Labs as a second title source (7 Dec 2026): a lead held only because the contact's role is unknown is looked up
 * by name + company. PDL charges 1 credit per match (no match is free) and the free plan has ~100 a month, so matches are
 * counted per month (PDL_MONTHLY_CAP) and calls run one at a time. Never throws: research must not fail because PDL did.
 *
 * A title counts only for the same person (first name and last name) at the lead's company (the same website, or the same
 * name): PDL found Jayanta Makur's LinkedIn profile but at another employer (a site engineer at Mallick Infra), which says
 * nothing about his role at Neo Metaliks. It found Amit Kumar as Founder of MyOnlineJet (myonlinejet.com), which research,
 * Apollo and Clay had all missed.
 */
import type { Deps } from "../deps.js";
import type { PdlPerson } from "../ports/index.js";
import type { ResearchData } from "../schemas/research.js";
import { isFreeMail, isPlatformDomain } from "../core/gate.js";
import { normalizeDomain } from "../core/normalize.js";
import { nameSearchable, sameNamedCompany, samePerson } from "./contacts.js";

/** 2 (7 Dec 2026): keeps the same person found at another employer (pdlOther) and reads their job history. Answers from 1 did not
 *  keep that, so those leads are asked again once (about 5 matches). */
export const PDL_VERSION = 2;
/** PDL's match score (1-10) below which a match is not trusted. */
export const PDL_MIN_LIKELIHOOD = 6;
const monthKey = (d: Date) => `pdl:matches:${d.toISOString().slice(0, 7)}`;
let queue: Promise<unknown> = Promise.resolve();
/** The last answers, by person + company, so two runs for the same lead never pay twice (one process, last 500). */
const recent = new Map<string, PdlPerson | null>();
/** Tests only. */
export function forgetPdlAnswers(): void { recent.clear(); }
function remember(k: string, p: PdlPerson | null) { recent.delete(k); recent.set(k, p); if (recent.size > 500) recent.delete(recent.keys().next().value!); }

/** The hold is only for want of the contact's role: a title can release the lead (otherwise a match would be spent for nothing). */
export function heldOnlyForRole(reasons: string[]): boolean {
  return reasons.includes("dm_unknown") && reasons.every((r) => r === "dm_unknown" || r === "needs_review");
}

const compact = (s: string | undefined) => (s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
const sameSite = (a: string | undefined, b: string | undefined) => !!a && !!b && (a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`));

/** PDL's match is the lead's own contact (same first and last name, a match score PDL trusts), wherever they work. */
export function pdlSamePerson(p: PdlPerson, pocName: string): boolean {
  if (p.likelihood < PDL_MIN_LIKELIHOOD) return false;
  const parts = (p.fullName ?? "").split(/\s+/).filter(Boolean);
  return samePerson(pocName, p.firstName ?? parts[0], p.lastName ?? (parts.length > 1 ? parts[parts.length - 1] : undefined));
}
/** An employer (name and/or website) is the lead's company ("myonlinejet" for myonlinejet.com). */
export function isLeadCompany(name: string | undefined, site: string | undefined, leadCompany: string | null | undefined, domain: string | undefined): boolean {
  const label = domain?.split(".")[0];
  return sameSite(site, domain) || sameNamedCompany(leadCompany, name) || (!!label && label.length >= 5 && compact(name) === compact(label));
}
/** The PDL match is the lead's own contact, currently at the lead's company. */
export function pdlMatches(p: PdlPerson, pocName: string, leadCompany: string | null | undefined, domain: string | undefined): boolean {
  return !!p.title && pdlSamePerson(p, pocName) && isLeadCompany(p.companyName, p.companyDomain, leadCompany, domain);
}

/**
 * What PDL's answer says about the lead's contact:
 *   - currently at the lead's company: that title (pdlPoc);
 *   - the same person, working elsewhere now, with the lead's company in their history: still there (a start month and no end
 *     month: a second current job) gives that title; an end month means they left (shown on the lead page, no title);
 *   - the same person elsewhere with nothing settled: kept as pdlOther, for the AI job check (research/job-check.ts).
 * A different person (or a weak match) gives nothing.
 */
export function readPdl(p: PdlPerson | null, pocName: string, leadCompany: string | null | undefined, domain: string | undefined): Pick<ResearchData, "pdlPoc" | "pdlOther"> {
  if (!p) return { pdlPoc: null };
  if (pdlMatches(p, pocName, leadCompany, domain)) return { pdlPoc: { title: p.title!, company: p.companyName ?? null, linkedinUrl: p.linkedinUrl ?? null, likelihood: p.likelihood } };
  if (!pdlSamePerson(p, pocName)) return { pdlPoc: null };
  const there = (p.experience ?? []).find((e) => isLeadCompany(e.company, e.companyDomain, leadCompany, domain));
  if (there?.title && there.start && !there.end)
    return { pdlPoc: { title: there.title, company: there.company ?? null, linkedinUrl: p.linkedinUrl ?? null, likelihood: p.likelihood, via: "history" } };
  return { pdlPoc: null, pdlOther: { title: p.title ?? null, company: p.companyName ?? null, linkedinUrl: p.linkedinUrl ?? null, likelihood: p.likelihood,
    leadCompanyTitle: there?.title ?? null, leftLeadCompanyAt: there?.end ?? null } };
}

/** What to look the person up by: the lead's own website, else the one research confirmed, else the company name. */
function companyFor(deps: Deps, lead: { company?: string | null }, companyDomain: string | undefined, data: ResearchData, pocName: string): { company: string; domain?: string } | null {
  if (companyDomain) return { company: companyDomain, domain: companyDomain };
  const site = normalizeDomain(data.company.website ?? undefined);
  if (site && !isPlatformDomain(site) && !isFreeMail(`x@${site}`, deps.config.enrichment.gate.freeMailDomains) && data.company.found && data.company.identityMatch !== "mismatch")
    return { company: site, domain: site };
  return nameSearchable(lead.company, pocName) ? { company: lead.company!.trim() } : null;
}

/**
 * Looks the contact up in PDL once (pdlCheckedAt) and stores the title when it is the same person at the lead's company.
 * Returns the data unchanged when PDL is not set up, the name is one word, nothing identifies the company, the month's
 * matches are used up, or the call failed (it is tried again next time).
 */
export async function applyPdlFacts(deps: Deps, lead: { company?: string | null }, companyDomain: string | undefined, data: ResearchData, pocName: string): Promise<ResearchData> {
  const cap = deps.env.PDL_MONTHLY_CAP ?? 90;
  if (!deps.pdl || cap <= 0 || (data.pdlCheckedAt && (data.pdlVersion ?? 1) >= PDL_VERSION)) return data;
  if (pocName.trim().split(/\s+/).filter((w) => w.length >= 2).length < 2) return data;
  const target = companyFor(deps, lead, companyDomain, data, pocName);
  if (!target) return data;
  const ask = `${pocName.trim().toLowerCase()}|${target.company.toLowerCase()}`;
  const run = queue.then(async (): Promise<ResearchData> => {
    const result = (p: PdlPerson | null): ResearchData => ({ ...data, pdlCheckedAt: deps.clock.now().toISOString(), pdlVersion: PDL_VERSION, ...readPdl(p, pocName, lead.company, target.domain) });
    // The same person was just asked about (live research and a re-check at once): use that answer, no second charge.
    if (recent.has(ask)) return result(recent.get(ask)!);
    const key = monthKey(deps.clock.now());
    let used: number;
    try { used = Number((await deps.stores.kv.get(key)) ?? 0) || 0; } catch { return data; }
    if (used >= cap) { deps.log.info({ used, cap }, "pdl: monthly matches used up; not looked up"); return data; }
    let p: PdlPerson | null;
    try { p = await deps.pdl!.findPerson({ name: pocName, company: target.company }); }
    catch (err) { deps.log.warn({ err: String(err) }, "pdl lookup failed; continuing without it"); return data; }
    remember(ask, p);
    // A match is charged whether or not it is the lead's contact. The answer is kept even if the count cannot be saved.
    if (p) await deps.stores.kv.set(key, String(used + 1)).catch((err) => deps.log.warn({ err: String(err) }, "pdl: match count not saved"));
    deps.log.info({ found: !!p, used: !!p && pdlMatches(p, pocName, lead.company, target.domain), likelihood: p?.likelihood }, "pdl lookup");
    return result(p);
  });
  queue = run.catch(() => undefined);
  return run;
}
