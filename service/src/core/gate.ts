/**
 * Research-first enrichment gate (pure). Decides, before any Apollo/Clay credit is spent, whether a Zoho lead is
 * worth enriching:
 *   Tier 0 (free): classify the Zoho title, hold clearly junior / job-seeker titles and leads with no company or domain.
 *   Tier 1 (research): Claude + web search facts (see research/handler.ts) refine the decision-maker verdict and the
 *   pre-score. The DECISION is always made here, in code, from config.
 */
import type { AppConfig, DecisionMakerConfig } from "../config/schema.js";
import type { EnrichedLeadInput, Lead, Priority } from "../schemas/canonical.js";
import type { ResearchData } from "../schemas/research.js";
import type { ListedLead } from "../ports/index.js";
import { priorityFor, scoreIcp } from "./icp.js";
import { getPath } from "./rules.js";
import { normalizeCountry, normalizeDomain } from "./normalize.js";

export type DmClass = "decision_maker" | "influencer" | "not_decision_maker" | "unknown";
export type GateOutcome = "pass" | "hold";
export interface GateResult {
  outcome: GateOutcome;
  /** Machine codes, e.g. not_decision_maker, dm_unknown, insufficient_data, pre_score_below_min. Empty when pass. */
  reasons: string[];
  dm: DmClass;
  dmSource: "title" | "research" | "both";
  preScore: number | null;
  priority?: Priority;
  matchedSignals: string[];
  failedGates: string[];
  basis: "tier0" | "research";
  evaluatedAt: string;
  gateVersion: string;
}
export interface Tier0Result { dm: DmClass; holdReasons: string[]; companyDomain?: string }

const JOB_SEEKER = /\b(student|intern|job ?seeker|looking for)\b/i;

function anyMatch(patterns: string[], s: string): boolean {
  return patterns.some((p) => { try { return new RegExp(p, "i").test(s); } catch { return false; } });
}

export function classifyTitle(title: string | undefined, cfg: DecisionMakerConfig): DmClass {
  const t = title?.trim();
  if (!t) return "unknown";
  if (anyMatch(cfg.notDecisionMakerPatterns, t)) return "not_decision_maker";
  if (anyMatch(cfg.decisionMakerPatterns, t)) return "decision_maker";
  if (anyMatch(cfg.influencerPatterns, t)) return "influencer";
  return "unknown";
}

export function isFreeMail(email: string | undefined, freeMailDomains: string[]): boolean {
  const d = email?.split("@")[1]?.trim().toLowerCase();
  return !!d && freeMailDomains.includes(d);
}

/** Zoho Website, else the domain of a corporate (non free-mail) email. */
/** Sites people paste as their "website" that are not their company (Apollo would return the platform's own staff). */
const PLATFORM_DOMAINS = /(^|\.)(linkedin|facebook|fb|instagram|twitter|x|youtube|youtu|google|goo|github|medium|wa|whatsapp|t|telegram|linktr|bit|tinyurl|wix|wixsite|wordpress|blogspot|sites|notion|indiamart|justdial|crunchbase|glassdoor|naukri|indeed|upwork|fiverr|behance|about|carrd|godaddysites|square)\.(com|me|ly|ee|be|co|in|site|so)$/i;
export const isPlatformDomain = (d: string) => PLATFORM_DOMAINS.test(d);

export function companyDomainOf(lead: Lead | ListedLead, freeMailDomains: string[]): string | undefined {
  const site = normalizeDomain(lead.domain);
  if (site && !isPlatformDomain(site)) return site;
  const email = lead.email?.trim().toLowerCase();
  if (!email || !email.includes("@") || isFreeMail(email, freeMailDomains)) return undefined;
  return normalizeDomain(email.split("@")[1]);
}

const JUNK_COMPANY = /^(self[\s-]*employed|freelanc\w*|independent|individual|personal|private|own business|business ?owner|student|unemployed|home ?maker|housewife|retired|na|n\/a|none|nil|null|test|not applicable|no company|company|[-.\s]*)$/i;
const squash = (s: string | undefined) => (s ?? "").toLowerCase().replace(/[^a-z]/g, "");
/** "Self-Employed", "NA", or the person's own name typed as the company (only matters when there is no company domain). */
export function isJunkCompany(lead: Pick<Lead, "company" | "firstName" | "lastName">): boolean {
  const c = lead.company?.trim() ?? "";
  if (JUNK_COMPANY.test(c)) return true;
  const sq = squash(c);
  const first = squash(lead.firstName), last = squash(lead.lastName);
  return !!sq && (sq === first + last || sq === last + first || (!!first && sq === first) || (!!last && last.length > 2 && sq === last));
}

const JUNK_LEAD_COMPANY = /^(need to create|will disclose later|to be (decided|updated)|tbd|not disclosed|moradabad|gondal|bangalore|bengaluru|mumbai|delhi|new delhi|pune|hyderabad|chennai|kolkata|noida|gurgaon|gurugram|ahmedabad|jaipur|lucknow|indore|surat)$/i;
const BUSINESS_WORDS = /\b(pvt|private limited|ltd|limited|llp|llc|inc|solutions|technologies|enterprises|services|mart|traders|industries|consultancy|infotech|hire|kart)\b/i;
const FAKE_EMAIL_DOMAIN = /^(noways?|example|test|abc|xyz|none|na|asdf|fake)\.[a-z.]+$/i;
/** Test records, a city or placeholder as the company, a fake email, or a business name where the person's name should be. */
export function isJunkLead(lead: Pick<Lead, "company" | "firstName" | "lastName" | "email">): boolean {
  const name = `${lead.firstName ?? ""} ${lead.lastName ?? ""}`.trim();
  if (/\btest\b/i.test(name)) return true;
  if (JUNK_LEAD_COMPANY.test(lead.company?.trim() ?? "")) return true;
  const dom = lead.email?.split("@")[1]?.trim().toLowerCase();
  if (dom && FAKE_EMAIL_DOMAIN.test(dom)) return true;
  return BUSINESS_WORDS.test(name);
}

const FAMILY_OFFICE = /\b(family office|hni|uhni|nri|investor|angel|wealth|private equity|venture)\b/i;

export function triage(lead: Lead | ListedLead, cfg: AppConfig): Tier0Result {
  const g = cfg.enrichment.gate;
  const holdReasons: string[] = [];
  const dm = classifyTitle(lead.title, cfg.icp.decisionMaker);
  if (lead.title && JOB_SEEKER.test(lead.title)) holdReasons.push("job_seeker");
  else if (dm === "not_decision_maker" && g.requireDecisionMaker) holdReasons.push("not_decision_maker");
  const companyDomain = companyDomainOf(lead, g.freeMailDomains);
  // Family-office / HNI leads often have no company: a person checks them instead of a silent "no data" hold.
  if (!lead.company?.trim() && !companyDomain) holdReasons.push(FAMILY_OFFICE.test(`${lead.title ?? ""} ${lead.company ?? ""}`) ? "needs_review" : "insufficient_data");
  else if (!companyDomain && isJunkCompany(lead)) holdReasons.push("no_real_company");
  if (isJunkLead(lead)) holdReasons.push("junk_lead");
  return { dm, holdReasons, ...(companyDomain ? { companyDomain } : {}) };
}

const RANGE_MID: Record<string, number> = {
  "1-10": 5, "11-50": 30, "51-200": 120, "201-500": 350, "501-1000": 750, "1001-5000": 3000, "5000+": 8000,
};
export function employeeCountFromRange(r: string | undefined): number | undefined {
  return r ? RANGE_MID[r] : undefined;
}

const present = (v: string | undefined) => v === "yes" || v === "likely";

/** EnrichedLeadInput for scoreIcp from Zoho facts, filled in by research. Zoho values win. */
export function buildPreScoreInput(lead: Lead | ListedLead, now: Date, research?: ResearchData, companyDomain?: string): EnrichedLeadInput {
  const c = research?.company;
  const countries = [...new Set([
    normalizeCountry(lead.country), normalizeCountry(c?.hqCountry ?? undefined),
    present(c?.usPresence) ? "US" : undefined, present(c?.indiaPresence) ? "India" : undefined,
  ].filter((x): x is string => !!x))];
  const title = research?.poc.confirmedTitle ?? lead.title;
  const company: EnrichedLeadInput["company"] = {
    name: lead.company?.trim() || c?.website || "unknown",
    countries,
  };
  const domain = companyDomain ?? normalizeDomain(c?.website ?? undefined);
  if (domain) company.domain = domain;
  const industry = lead.industry ?? c?.industry ?? undefined;
  if (industry) company.industry = industry;
  const emp = lead.employeeCount ?? employeeCountFromRange(c?.employeeRange);
  if (emp !== undefined) company.employeeCount = emp;
  const country = normalizeCountry(lead.country) ?? normalizeCountry(c?.hqCountry ?? undefined);
  if (country) company.country = country;
  const person: EnrichedLeadInput["person"] = { lastName: lead.lastName || "unknown" };
  if (lead.firstName) person.firstName = lead.firstName;
  if (title) person.title = title;
  if (lead.email) person.email = lead.email;
  if (lead.phone) person.phone = lead.phone;
  if (lead.linkedinUrl) person.linkedinUrl = lead.linkedinUrl;
  return { source: "legacy", sourceRecordId: lead.id, enrichedAt: now.toISOString(), person, company, signals: {} };
}

/** An explicit decision-maker title wins; research yes/likely upgrades; research "unlikely" downgrades. */
export function combineDm(titleDm: DmClass, research?: ResearchData): { dm: DmClass; source: GateResult["dmSource"] } {
  if (!research) return { dm: titleDm, source: "title" };
  const v = research.poc.decisionMaker;
  if (titleDm === "decision_maker") return { dm: "decision_maker", source: v === "yes" || v === "likely" ? "both" : "title" };
  if (v === "yes" || v === "likely") return { dm: "decision_maker", source: "research" };
  if (v === "unlikely") return { dm: "not_decision_maker", source: "research" };
  return { dm: titleDm, source: "title" };
}

/**
 * Names Zoho stored unreadably: lead forms (Instagram/Facebook/WhatsApp) turn Hindi and decorative letters into "?",
 * e.g. "?????? ????? ???????". True when there are 2+ "?" or under half the characters are letters.
 */
export function isUnreadableName(name: string | undefined): boolean {
  const s = (name ?? "").trim();
  if (!s) return false;
  if ((s.match(/\?/g) ?? []).length >= 2) return true;
  const letters = (s.match(/\p{L}/gu) ?? []).length;
  return letters / s.replace(/\s/g, "").length < 0.5;
}
/** "mrgauravchouhan01@gmail.com" -> "mrgauravchouhan": a hint to who the person is when the name is unreadable. */
export function emailNameHint(email: string | undefined): string | undefined {
  const local = email?.split("@")[0]?.toLowerCase().replace(/[^a-z._-]/g, "").replace(/[._-]+/g, " ").trim();
  return local && local.length >= 3 ? local : undefined;
}

/** P1/P2/P3 -> sales tier A/B/C. */
export const tierOfPriority = (p?: string | null): "A" | "B" | "C" | null => (p === "P1" ? "A" : p === "P2" ? "B" : p === "P3" ? "C" : null);

export const INACTIVE_COMPANY = /\b(struck|strike|dissolv|inactive|liquidat|wound|winding|closed|defunct|revoked|cancel)/i;

const GENERIC_MAILBOX = /^(info|contact|contactus|hello|hi|hr|careers?|jobs|sales|support|admin|office|enquir(y|ies)|inquir(y|ies)|reservations?|bookings?|accounts?|billing|team|mail|marketing|pr|media|help|service|services|noreply|no-reply|webmaster|director|ceo|founder)$/i;
/**
 * The contact writes from a personal mailbox on the company's own domain (arun@mygolftours.com, not info@ or gmail)
 * at a company of at most 200 people. At small Indian companies that person is almost always an owner or director,
 * even when the web shows no title, so an "unknown" decision-maker verdict should not hold them.
 */
export function ownDomainContact(lead: Lead | ListedLead, research: ResearchData | undefined, companyDomain: string | undefined): boolean {
  if (!research?.company.found || !companyDomain) return false;
  const [local, host] = (lead.email ?? "").trim().toLowerCase().split("@");
  if (!local || !host) return false;
  const d = normalizeDomain(host);
  const site = normalizeDomain(research.company.website ?? undefined);
  if (!d || (d !== companyDomain && d !== site)) return false;
  if (GENERIC_MAILBOX.test(local.replace(/[^a-z-]/g, ""))) return false;
  const size = lead.employeeCount ?? employeeCountFromRange(research.company.employeeRange);
  return size === undefined || size <= 200;
}

/** Bump when gate rules change: held leads are then re-checked once against the stored research (free). */
export const GATE_RULES_VERSION = "2026-11-20.us-rules-off";

export function decideGate(a: { lead: Lead | ListedLead; tier0: Tier0Result; research?: ResearchData; cfg: AppConfig; now: Date }): GateResult {
  const g = a.cfg.enrichment.gate;
  const reasons = [...a.tier0.holdReasons];
  let combined = combineDm(a.tier0.dm, a.research);
  // Apollo's free search title for this person is an independent second source: it settles "unknown",
  // and a junior Apollo title against a guessed ("likely") web verdict sends the lead to a person.
  const apolloDm = a.research?.apolloPoc?.title ? classifyTitle(a.research.apolloPoc.title, a.cfg.icp.decisionMaker) : "unknown";
  const apolloConfirms = apolloDm === "decision_maker" && (combined.dm === "decision_maker" || combined.dm === "unknown");
  if (combined.dm === "unknown" && apolloDm !== "unknown") combined = { dm: apolloDm, source: "research" };
  const apolloConflict = apolloDm === "not_decision_maker" && combined.dm === "decision_maker" && a.tier0.dm !== "decision_maker"
    && a.research?.poc.decisionMaker !== "yes";
  const ownDomain = combined.dm === "unknown" && ownDomainContact(a.lead, a.research, a.tier0.companyDomain);
  const { dm, source } = ownDomain ? { dm: "decision_maker" as const, source: "research" as const } : combined;
  if (g.requireDecisionMaker) {
    if (dm === "not_decision_maker") reasons.push("not_decision_maker");
    if (dm === "unknown" && g.treatUnknownDmAs === "hold") reasons.push("dm_unknown");
    if (dm === "influencer" && g.treatInfluencerAs === "hold") reasons.push("influencer");
  }
  const base = scoreIcp(buildPreScoreInput(a.lead, a.now, a.research, a.tier0.companyDomain), a.cfg.icp);
  // Buying triggers and a missing finance head raise the pre-score (and so the tier).
  const triggers = a.research?.triggers ?? [];
  const noHead = a.research?.financeTeam?.hasFinanceHead === "no";
  const knownSize = a.lead.employeeCount ?? employeeCountFromRange(a.research?.company.employeeRange);
  const sizeUnknown = knownSize === undefined && a.research?.company.found === true && g.unknownSizeCredit > 0;
  const bonus = Math.min(triggers.length * g.triggerBonus, g.maxTriggerBonus) + (noHead ? g.noFinanceHeadBonus : 0) + (sizeUnknown ? g.unknownSizeCredit : 0)
    + (triggers.some((t) => t.type === "us_expansion") ? g.usExpansionBonus : 0);
  const score = Math.min(100, base.score + bonus);
  const icp = {
    ...base, score, priority: bonus ? priorityFor(score, a.cfg.icp) : base.priority,
    matchedSignals: [...base.matchedSignals, ...[...new Set(triggers.map((t) => `trigger:${t.type}`))], ...(noHead ? ["no_finance_head"] : []), ...(sizeUnknown ? ["size_unknown"] : []), ...(ownDomain ? ["own_domain_email"] : []), ...(apolloConfirms ? ["apollo_title_confirms_dm"] : [])],
  };
  if (icp.score < g.minPreScore) reasons.push("pre_score_below_min");
  // A rule on a missing field is "failed" by scoreIcp; before enrichment missing data is normal, so only real failures hold.
  const pre = buildPreScoreInput(a.lead, a.now, a.research, a.tier0.companyDomain);
  for (const f of icp.failedGates) {
    const rule = a.cfg.icp.hardGates.find((h) => h.name === f.name);
    if (rule && getPath(pre, rule.field) === undefined) continue;
    if (g.holdOnFailedGates.includes(f.name)) reasons.push(`gate:${f.name}`);
  }
  // Research could not find the company: hold even when the lead gave a domain (a domain alone proves nothing).
  if (a.research && !a.research.company.found) reasons.push("company_not_found");
  const size = a.lead.employeeCount ?? employeeCountFromRange(a.research?.company.employeeRange);
  if (g.maxEmployees > 0 && size !== undefined && size > g.maxEmployees) reasons.push("too_large");
  if (g.holdPublicCompanies && a.research?.company.publiclyListed) reasons.push("public_company");
  if (g.requireUsPresence && a.research && normalizeCountry(a.lead.country) !== "US"
    && a.research.company.usPresence === "no") reasons.push("no_us_presence");
  // We sell US-India cross-border finance: a pass needs some US link (US lead, US presence yes/likely, or US-expansion signs).
  if (g.requireUsLink && a.research && normalizeCountry(a.lead.country) !== "US" && a.research.company.usPresence === "unknown"
    && !(a.research.triggers ?? []).some((t) => t.type === "us_expansion") && !(a.research.company.crossBorderEvidence ?? []).length) reasons.push("no_us_link");
  // Registry says the company is closed (India: "Strike Off"; US: dissolved/inactive): nobody to sell to.
  const reg = a.research?.verification?.registry;
  if (reg?.found === "yes" && reg.status && INACTIVE_COMPANY.test(reg.status)) reasons.push("company_inactive");
  // Unreadable name and the contact's role is not backed by 2 independent sources: a person must check who this is.
  if (a.research && isUnreadableName([a.lead.firstName, a.lead.lastName].filter(Boolean).join(" ")) && a.tier0.dm !== "decision_maker"
    && new Set(a.research.verification?.pocRoleSources ?? []).size < 2) reasons.push("name_unreadable");
  if (apolloConflict) reasons.push("apollo_title_conflict");
  // Strong company, only the contact's role is unknown: a person decides (seconds) instead of losing the lead.
  if (g.reviewUnknownRoleAtScore > 0 && icp.score >= g.reviewUnknownRoleAtScore && reasons.length === 1 && reasons[0] === "dm_unknown") reasons.push("needs_review");
  // Only when nothing else holds it: a would-be pass on unverified facts goes to a person instead of spending credits.
  if (!reasons.length && g.reviewLowConfidence && a.research?.check && a.research.confidence === "low") reasons.push("needs_review");
  const uniq = [...new Set(reasons)];
  return {
    outcome: uniq.length ? "hold" : "pass", reasons: uniq, dm, dmSource: source,
    preScore: icp.score, priority: icp.priority, matchedSignals: icp.matchedSignals,
    failedGates: icp.failedGates.map((f) => f.name),
    basis: a.research ? "research" : "tier0", evaluatedAt: a.now.toISOString(), gateVersion: a.cfg.icp.version,
  };
}
