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
import { parseLeadForm, type LeadForm } from "./lead-form.js";

export type DmClass = "decision_maker" | "influencer" | "not_decision_maker" | "unknown";
export type DmBasis = "title" | "research" | "both" | "apollo_title" | "pdl_title" | "clay_title" | "own_domain_email" | "owner_on_site" | "contact_on_site" | "individual" | "referral_partner" | "other_decision_maker" | "influencer" | "not_decision_maker" | "unverified";
export type GateOutcome = "pass" | "hold";
export interface GateResult {
  outcome: GateOutcome;
  /** Set when a person approved or rejected a held lead in the Held queue; regate never overrides it. */
  review?: { decision: "approve" | "reject"; by: string; at: string; note?: string; /** Hold reasons at the time of the decision. */ heldFor?: string[] };
  /** Machine codes, e.g. not_decision_maker, dm_unknown, insufficient_data, pre_score_below_min. Empty when pass. */
  reasons: string[];
  dm: DmClass;
  dmSource: "title" | "research" | "both";
  /** What the decision-maker verdict rests on (shown as "why it passed"). "unverified" = role still unknown. */
  dmBasis: DmBasis;
  preScore: number | null;
  priority?: Priority;
  /** Plain words for which tier rule was met (or why Tier A was capped). */
  tierReason?: string;
  matchedSignals: string[];
  failedGates: string[];
  basis: "tier0" | "research";
  evaluatedAt: string;
  gateVersion: string;
}
export interface Tier0Result {
  dm: DmClass; holdReasons: string[]; companyDomain?: string;
  /** Individual track: the form names a service but there is no real company (a person forming their own company / own tax need). */
  individual?: boolean;
  /** CA/CPA/accountant or lawyer: refers clients to us; never held for role reasons. */
  referralPartner?: boolean;
}

const JOB_SEEKER = /\b(student|intern|job ?seeker|looking for)\b/i;

function anyMatch(patterns: string[], s: string): boolean {
  return patterns.some((p) => { try { return new RegExp(p, "i").test(s); } catch { return false; } });
}

/** Owner / top-boss words. They beat soft junior words ("Founder & Sales Executive", "Associate Managing Director", "CEO & Executive Coach"). */
const OWNER_WORD = /\b(founder|co-?founder|owner|proprietor|ceo|managing director|chief executive)\b/i;
/** Hard junior words always win, and so does working FOR the owner ("Assistant to the CEO", "Founder's Office Associate"). */
const HARD_JUNIOR = /\b(intern|internship|trainee|student|fresher|apprentice|junior|jr\.?|clerk|receptionist|job ?seeker|looking for)\b/i;
const WORKS_FOR_OWNER = /\b(to|for|of)\s+(the\s+|our\s+)?(founder|co-?founder|owner|proprietor|ceo|md|managing director|chairman|director|president)\b|\bfounder'?s\s+office\b|\bchief of staff\b/i;

export function classifyTitle(title: string | undefined, cfg: DecisionMakerConfig): DmClass {
  const t = title?.trim();
  if (!t) return "unknown";
  if (OWNER_WORD.test(t) && !HARD_JUNIOR.test(t) && !WORKS_FOR_OWNER.test(t)) return "decision_maker";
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
  // A free-mail domain typed into Website (gmail.com) is not the company site.
  if (site && !isPlatformDomain(site) && !freeMailDomains.includes(site)) return site;
  const email = lead.email?.trim().toLowerCase();
  if (!email || !email.includes("@") || isFreeMail(email, freeMailDomains)) return undefined;
  return normalizeDomain(email.split("@")[1]);
}

const BUSINESS_WORDS = /\b(pvt|private limited|ltd|limited|llp|llc|inc|solutions|technologies|enterprises|services|mart|traders|industries|consultancy|infotech|hire|kart)\b/i;
const JUNK_COMPANY = /^(business\s*[-:–].*|self[\s-]*employed|freelanc\w*|independent|individual|personal|private|own business|business ?owner|student|unemployed|home ?maker|housewife|retired|na|n\/a|none|nil|null|test|not applicable|no company|company|[-.\s]*)$/i;
/** "Self-Employed", "NA", or the person's own name typed as the company (only matters when there is no company domain). */
export function isJunkCompany(lead: Pick<Lead, "company" | "firstName" | "lastName">): boolean {
  const c = lead.company?.trim() ?? "";
  if (JUNK_COMPANY.test(c)) return true;
  const sq = squash(c);
  const first = squash(lead.firstName), last = squash(lead.lastName);
  // A business name sitting in the name field ("Meena Infotech" / Meena Infotech) is the company's name, not a person's: not generic.
  if (BUSINESS_WORDS.test(`${lead.firstName ?? ""} ${lead.lastName ?? ""}`)) return false;
  return !!sq && (sq === first + last || sq === last + first || (!!first && sq === first) || (!!last && last.length > 2 && sq === last));
}

const NAME_FILLER = new Set(["the", "and", "pvt", "private", "ltd", "limited", "llp", "llc", "inc", "corp", "co", "company", "group", "global", "india", "usa", "us", "international", "solutions", "services", "technologies", "tech", "consulting", "consultants", "enterprises", "industries"]);
/** The website domain shares no word, and not the initials, with the company name (e.g. "Sutherland Global" on start.com). */
export function domainMismatch(company: string | undefined, domain: string): boolean {
  const words = (company ?? "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const key = words.filter((w) => !NAME_FILLER.has(w));
  if (!key.length) return false;
  const host = domain.toLowerCase().replace(/^www\./, "").split(".")[0] ?? "";
  if (key.some((w) => w.length >= 3 && (host.includes(w) || w.includes(host)))) return false;
  const initials = words.map((w) => w[0]).join("");
  if (initials.length >= 2 && host.startsWith(initials)) return false;
  if (key.some((w) => w.length >= 4 && host.includes(w.slice(0, 4)))) return false;
  return true;
}

const squash = (s: string | undefined | null) => (s ?? "").toLowerCase().replace(/[^a-z]/g, "");
/** The company field says there is no company yet, or it is not given: no company (a form asking for a US company makes them an individual-track buyer). */
const NO_COMPANY_YET = /^(need to create|to be (created|formed|decided|updated)|will (create|disclose later)|not (yet|disclosed)|yet to (be )?(create|form|register)\w*|tbd|new company)$/i;
const JUNK_LEAD_COMPANY = /^(moradabad|gondal|bangalore|bengaluru|mumbai|delhi|new delhi|pune|hyderabad|chennai|kolkata|noida|gurgaon|gurugram|ahmedabad|jaipur|lucknow|indore|surat)$/i;
const FAKE_EMAIL_DOMAIN = /^(noways?|example|test|abc|xyz|none|na|nil|null|asdf|fake)\.[a-z.]+$/i;
/** Test records, a city or placeholder as the company, a fake email, or a business name where the person's name should be. */
export function isJunkLead(lead: Pick<Lead, "company" | "firstName" | "lastName" | "email">): boolean {
  const name = `${lead.firstName ?? ""} ${lead.lastName ?? ""}`.trim();
  if (/\btest\b/i.test(name)) return true;
  if (JUNK_LEAD_COMPANY.test(lead.company?.trim() ?? "")) return true;
  const dom = lead.email?.split("@")[1]?.trim().toLowerCase();
  if (dom && FAKE_EMAIL_DOMAIN.test(dom)) return true;
  if (!BUSINESS_WORDS.test(name)) return false;
  // The company's own name typed into the name field (Facebook forms) is a real business, not junk: "Meena Infotech" at Meena Infotech.
  const n = squash(name), c = squash(lead.company);
  return !(c.length > 4 && (n === c || n.includes(c) || c.includes(n)));
}

// Professional title (not in-house junior staff) or an accounting/law firm name. CA/CPA only as a credential in the
// title, never in the company (", CA" is a US state code).
const PARTNER_TITLE = /\b(chartered accountant|certified public accountant|lawyer|advocate|attorney|solicitor)s?\b/i;
const PARTNER_TITLE_ABBR = /^\s*(CA|CPA)\b|\b(CA|CPA)\s*$|[,|(]\s*(CA|CPA)\s*[,|)]/;
const PARTNER_FIRM = /\b(chartered accountants|accounting firm|law (firm|office|offices|chambers)|legal (services|associates|consultants)|advocates|solicitors)\b|(&|\band) associates\b/i;
const JUNIOR_TITLE = /\b(junior|jr\.?|assistant|associate|executive|clerk|intern|trainee|articled?)\b/i;
/** The contact is a CA/CPA or lawyer (by title) or at an accounting/law firm: a referral partner, not a buyer to qualify by role. */
export function isReferralPartner(lead: Pick<Lead, "title" | "company">): boolean {
  const title = lead.title ?? "";
  if (JUNIOR_TITLE.test(title)) return false;
  return PARTNER_TITLE.test(title) || PARTNER_TITLE_ABBR.test(title) || PARTNER_FIRM.test(lead.company ?? "");
}

/** Only bank-account help and no India link (not India, no .in domain): we cannot help. */
function bankAccountOnly(lead: Lead | ListedLead, form: LeadForm, companyDomain?: string): boolean {
  if (form.services.length !== 1 || form.services[0] !== "bank_account") return false;
  if (normalizeCountry(lead.country) === "IN") return false;
  const doms = [companyDomain, lead.email?.split("@")[1], normalizeDomain(lead.domain)].filter(Boolean) as string[];
  if (doms.some((d) => /\.in$/i.test(d.trim()))) return false;
  // Other India links Zoho already has: an Indian phone number, or an Indian company form in the name (EAG Softwares Private Limited, 6 Dec 2026).
  if ([lead.phone, (lead as { mobile?: string }).mobile].some((p) => /^(\+|00)?91\d{10}$/.test((p ?? "").replace(/[\s()-]/g, "")))) return false;
  return !/\b(pvt|private limited)\b/i.test(lead.company ?? "");
}
/** Only a visa / immigration ask, or only wealth management, and no company service tagged: not something we sell. */
const VISA_ASK = /\b(visa|immigration|green ?card|h-?1b|eb-?5|l-?1|citizenship|work permit|pr application)\b/i;
const WEALTH_ASK = /\b(wealth management|portfolio management|mutual funds?|investment advi[cs]\w*|stock (market|trading)|pms)\b/i;
function onlyAsk(lead: Lead | ListedLead, form: LeadForm, re: RegExp): boolean {
  return form.services.length === 0 && re.test(`${lead.servicesRequired ?? ""}\n${lead.description ?? ""}`);
}
/** NGOs, charities and coaching/course sellers (academy/institute/university/trust are deliberately NOT here). */
const NON_PROFIT_OR_COURSE = /\b(ngo|non[- ]?profit|not[- ]for[- ]profit|foundation|charitable|charity|coaching)\b|(?<!\bof )\bcourses?\b/i;
/**
 * Research's first sentence says the company itself is a members' body ("X is a New Delhi-based association for...", "is an industry
 * body"). Not "registered with the Chamber of Commerce" or "a member of the trade association" (a business that belongs to one).
 */
const ASSOCIATION_TEXT = /\b(?:is|as) (?:an?|the) (?:(?!member\b|part\b|registered\b)[\w-]+,? ){0,4}(?:association|federation|confederation|industry body|trade body|apex body|chamber of commerce)\b/i;
const firstSentence = (s: string) => s.split(/(?<=[.!?])\s+/)[0] ?? "";
/** A company name that is a members' body. Not "association" alone (tax practices are named that way). */
const ASSOCIATION_NAME = /\b(federation|confederation|chambers? of commerce)\b|\bsociety of\b/i;
const NON_PROFIT_IN_TEXT = /\b(ngo|non[- ]?profit|not[- ]for[- ]profit|charitable (trust|organi[sz]ation|society)|coaching (centre|center|institute|class(es)?))\b|\b(online|selling|sell|our) courses?\b/i;

const FAMILY_OFFICE = /\b(family office|hni|uhni|nri|investor|angel|wealth|private equity|venture)\b/i;

/** The lead came from a campaign for a service we do not sell (config gate.offServiceSources on Zoho Lead_Source). */
export function isOffService(lead: { leadSource?: string | null }, cfg: AppConfig): boolean {
  const src = (lead.leadSource ?? "").trim();
  if (!src) return false;
  return cfg.enrichment.gate.offServiceSources.some((p) => { try { return new RegExp(p, "i").test(src); } catch { return false; } });
}

/** "Not our service" no longer holds a lead a person asked to research, or one that already passed (someone judged it worth a call). */
export function waiveOffService(t: Tier0Result): Tier0Result {
  return t.holdReasons.includes("off_service") ? { ...t, holdReasons: t.holdReasons.filter((r) => r !== "off_service") } : t;
}
/** The lead's history has a finished pass (form-only or researched). */
export const everPassed = (rows: Array<{ status: string; gate?: { outcome: string } | null }>) =>
  rows.some((r) => r.status !== "requested" && r.status !== "failed" && r.gate?.outcome === "pass");

export function triage(lead: Lead | ListedLead, cfg: AppConfig): Tier0Result {
  const g = cfg.enrichment.gate;
  const holdReasons: string[] = [];
  const dm = classifyTitle(lead.title, cfg.icp.decisionMaker);
  const referralPartner = isReferralPartner(lead);
  const form = parseLeadForm(lead);
  if (lead.title && JOB_SEEKER.test(lead.title)) holdReasons.push("job_seeker");
  else if (dm === "not_decision_maker" && g.requireDecisionMaker && !referralPartner) holdReasons.push("not_decision_maker");
  let companyDomain = companyDomainOf(lead, g.freeMailDomains);
  // "Need to create" with a placeholder website ("nil.com"): no company yet, and no site either (Balaji, 6 Dec 2026).
  if (companyDomain && FAKE_EMAIL_DOMAIN.test(companyDomain) && (!lead.company?.trim() || NO_COMPANY_YET.test(lead.company.trim()))) companyDomain = undefined;
  // Individual track: the form states a service (incorporation, tax...) but there is no real company. The person is
  // forming their own company or has their own tax need: they are the buyer, so no company/role hold.
  let individual = false;
  const noCompany = (!lead.company?.trim() || NO_COMPANY_YET.test(lead.company.trim())) && !companyDomain;
  const junkCompany = !noCompany && !companyDomain && isJunkCompany(lead);
  if ((noCompany || junkCompany) && form.services.length > 0) individual = true;
  // Family-office / HNI leads often have no company: a person checks them instead of a silent "no data" hold.
  else if (noCompany) holdReasons.push(FAMILY_OFFICE.test(`${lead.title ?? ""} ${lead.company ?? ""}`) ? "needs_review" : "insufficient_data");
  else if (junkCompany) holdReasons.push("no_real_company");
  if (isJunkLead(lead) || form.spam) holdReasons.push("junk_lead");
  if (bankAccountOnly(lead, form, companyDomain)) holdReasons.push("bank_account_only");
  if (onlyAsk(lead, form, VISA_ASK)) holdReasons.push("visa_only");
  if (onlyAsk(lead, form, WEALTH_ASK)) holdReasons.push("wealth_management_only");
  if (isOffService(lead as { leadSource?: string }, cfg)) holdReasons.push("off_service");
  // Company name: any of the words. Free-text description: only clear phrases ("a strong foundation", "in due course" are not NGOs).
  if (NON_PROFIT_OR_COURSE.test(lead.company ?? "") || NON_PROFIT_IN_TEXT.test(lead.description ?? "")) holdReasons.push("non_profit_or_course");
  if (individual) { const i = holdReasons.indexOf("not_decision_maker"); if (i >= 0) holdReasons.splice(i, 1); }
  return {
    dm: individual ? "decision_maker" : dm, holdReasons, ...(companyDomain ? { companyDomain } : {}),
    ...(individual ? { individual: true } : {}), ...(referralPartner ? { referralPartner: true } : {}),
  };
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
  // Apollo's free people-search title fills a blank role (then People Data Labs', then Clay's).
  const title = research?.poc.confirmedTitle ?? lead.title ?? research?.apolloPoc?.title ?? research?.pdlPoc?.title ?? research?.clayPoc?.title ?? undefined;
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

/**
 * Research says "unlikely" but has nothing junior to show for it: its own title for the person is senior (CTO, Director...),
 * or it found no title and Zoho has no clear title either. (A Zoho "Finance Manager" plus "unlikely" agree: that is a finding.)
 */
export function roleDoubtOnly(research: ResearchData | undefined, titleDm: DmClass = "unknown"): boolean {
  if (research?.poc.decisionMaker !== "unlikely") return false;
  const t = research.poc.confirmedTitle?.trim();
  return t ? DM_TITLE_HINT.test(t) : titleDm === "unknown";
}
const DM_TITLE_HINT = /\b(ceo|cfo|coo|cto|cmo|cxo|chief\b.*\bofficer|founder|co-?founder|owner|proprietor|partner|president|chairman|managing director|director)\b/i;

/** An explicit decision-maker title wins; research yes/likely upgrades; research "unlikely" downgrades. */
export function combineDm(titleDm: DmClass, research?: ResearchData): { dm: DmClass; source: GateResult["dmSource"] } {
  if (!research) return { dm: titleDm, source: "title" };
  const v = research.poc.decisionMaker;
  if (titleDm === "decision_maker") return { dm: "decision_maker", source: v === "yes" || v === "likely" ? "both" : "title" };
  if (v === "yes" || v === "likely") return { dm: "decision_maker", source: "research" };
  // "Unlikely" while research's own title for the person is senior, or with no title found, is a doubt, not a finding: a person checks.
  if (v === "unlikely" && roleDoubtOnly(research, titleDm)) return { dm: "unknown", source: "research" };
  if (v === "unlikely") return { dm: "not_decision_maker", source: "research" };
  return { dm: titleDm, source: "title" };
}

/**
 * Names Zoho stored unreadably: lead forms (Instagram/Facebook/WhatsApp) turn Hindi and decorative letters into "?",
 * e.g. "?????? ????? ???????". True when there are 2+ "?" or under half the characters are letters.
 */
export function isUnreadableName(name: string | undefined): boolean {
  const raw = (name ?? "").trim();
  if (!raw) return false;
  // "░S░O░H░A░I░L░" or "Priya💖💖": decoration around a readable name (block/box characters, emoji, symbols) is dropped first.
  const s = raw.replace(/[\u2500-\u259F\uFE0F\u200D]|\p{Extended_Pictographic}|\p{So}/gu, "").trim();
  if (!s) return true;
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

/** A US/India filing gap named in research: ODI/FEMA, Form 5472/1120, overdue or unfiled returns, nexus, BE-13. */
// Bare "nexus" / "1120" matched "Nexus Venture Partners" and "1120 employees": they need tax context.
const COMPLIANCE_GAP = /\b(ODI|FEMA|5472|BE-?13|compliance gap)\b|\bform\s*1120|\b1120-?[fs]\b|\b(tax|state|economic|sales)\s+nexus\b|\bnexus\s+(study|issue|exposure|risk|rules?)\b|\b(overdue|unfiled|not filed|late)\b.{0,30}\b(return|filing|filings|tax)/i;

const INVESTOR = /\b(investors?|funding|venture|vc|raise|raising|seed round|series [a-d])\b/i;

export const INACTIVE_COMPANY = /\b(struck|strike|dissolv|inactive|liquidat|wound|winding|closed|defunct|revoked|cancel)/i;

/**
 * Research writes the registry status as prose. "Strike Off" is closed; "struck-off status not stated", "Active per X; Y lists
 * inactive for e-filing" or "conflicting: struck off / active" is not proof of a closed company: a person checks.
 */
export function registryState(status: string | null | undefined): "active" | "closed" | "unclear" {
  // Wording that is not a closure (hand check of the 14 leads held for this on 9 Dec 2026): "inactive for e-filing" (a filing flag),
  // an LLP "converted (and dissolved)" into a company (Erobern), "struck-off status not stated", and a bracketed note about another entity.
  const s = (status ?? "")
    .replace(/\([^)]*\)/g, " ")
    .replace(/\binactive for e-?filing\b|\be-?filing (is |listed |shown )?(as )?inactive\b/gi, " ")
    .replace(/\bconverted(\s+and\s+dissolved)?\b/gi, " ")
    .replace(/[\w/'-]*(struck[- ]off|active)[\w/'-]*\s+status\s+(is\s+)?not\s+(explicitly\s+)?(stated|shown|listed)/gi, " ")
    .trim();
  if (!s || !INACTIVE_COMPANY.test(s)) return "active";
  if (/not (stated|shown|listed|found|available|clear)|unknown|unclear|conflict|e-?filing|\bactive\b/i.test(s.replace(/\binactive\b/gi, ""))) return "unclear";
  return "closed";
}

const GENERIC_MAILBOX = /^(info|contact|contactus|hello|hi|hr|careers?|jobs|sales|support|admin|office|enquir(y|ies)|inquir(y|ies)|reservations?|bookings?|accounts?|billing|team|mail|marketing|pr|media|help|service|services|noreply|no-reply|webmaster|director|ceo|founder)$/i;
/**
 * The contact writes from a personal mailbox on the company's own domain (arun@mygolftours.com, not info@ or gmail)
 * at a company of at most 200 people (size known). At small Indian companies that person is almost always an owner or director,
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
  // Company size must be known: with no size the "small company" assumption is a guess, so a person checks instead.
  return size !== undefined && size <= 200;
}

/**
 * Bump when gate rules change: held leads are then re-checked once against the stored research (free), by the daily backfill.
 * test/core/gate-version.test.ts fails when this file changes without a bump, so a rule change always reaches old held leads.
 */
export const GATE_RULES_VERSION = "2026-12-09.registry-wording";

/** A US presence claim with no source URL behind it counts as unknown (also for research stored before this rule). */
export function withProvenUsPresence(r: ResearchData): ResearchData {
  const us = r.company.usPresence;
  if ((us === "yes" || us === "likely") && !(r.verification?.usPresenceSources ?? []).length) return { ...r, company: { ...r.company, usPresence: "unknown" } };
  return r;
}

const MISMATCH = /does not match|doesn't match|could not (confidently )?(identify|confirm|match)|placeholder|not the same (business|company)|unrelated (business|company)|appears unrelated|belongs to (a )?different/i;
/** Research found a different business than the lead's (or could not tell which one it is). */
export function companyMismatch(r: ResearchData | undefined): boolean {
  if (!r) return false;
  if (r.company.identityMatch) return r.company.identityMatch === "mismatch";
  return MISMATCH.test(r.company.summary ?? "");
}

/** Research found the company at the lead's own domain (their email or Website field): research is about the lead's company,
 *  so a Zoho company name that differs ("Merchant Navy", a job field) is a bad CRM name, not a different business. */
export function researchOnLeadDomain(r: ResearchData | undefined, companyDomain: string | undefined): boolean {
  if (!r?.company.found || !companyDomain) return false;
  const host = normalizeDomain(r.company.website ?? undefined);
  if (!host) return false;
  // A Website typed without its ending ("www.cargomatters") still names the site research found (cargomatters.in).
  if (!companyDomain.includes(".")) return companyDomain.length > 3 && host.split(".")[0] === companyDomain;
  return host === companyDomain || host.endsWith(`.${companyDomain}`) || companyDomain.endsWith(`.${host}`);
}

const OWNER_CONTEXT = /\b(founder|co-?founder|owner|proprietor|promoter|director|ceo|managing|partner|run by|runs|started by|established by)\b/i;
const NEGATED = /\b(not|no|never|unrelated|different|another|other)\b/i;

/**
 * The lead's own website is live, research looked at it, and the person's name is named there (or in research's sources) as its
 * founder / owner / director ("Arif Khan" in "founder Farah Arif Khan"). Then the website and the person agree: that business is the
 * lead's, whatever Zoho's company name says. Needs a first and last name (2+ words) to avoid one-word coincidences.
 */
export function ownerNamedOnOwnSite(lead: Pick<Lead, "firstName" | "lastName">, r: ResearchData | undefined, companyDomain: string | undefined): boolean {
  if (!r || r.siteCheck?.status !== "live" || !companyDomain) return false;
  const host = normalizeDomain(r.company.website ?? undefined);
  if (!host || !(host === companyDomain || host.endsWith(`.${companyDomain}`) || companyDomain.endsWith(`.${host}`))) return false;
  return personNamedAsOwner(lead, r);
}

/**
 * The lead's website is down for now (not for sale), but other sources still prove the company at that domain is theirs:
 * research found it at the lead's own domain and named the person as its founder/owner/director with 2+ web sources
 * (LinkedIn, RocketReach...), or Apollo's or Clay's free search knows the company. (expansivetek.com, 4 Dec 2026.)
 */
export function companyBackedWithoutSite(lead: Pick<Lead, "firstName" | "lastName">, r: ResearchData | undefined, companyDomain: string | undefined): boolean {
  if (!r || r.siteCheck?.status === "parked" || !researchOnLeadDomain(r, companyDomain)) return false;
  if (r.apolloCompany?.name || r.clayCompany?.name) return true;
  return (r.sources ?? []).length >= 2 && personNamedAsOwner(lead, r);
}

/** The person (first and last name, 2+ words) is named as the founder / owner / director in research's people, summary, signals or sources. */
export function personNamedAsOwner(lead: Pick<Lead, "firstName" | "lastName">, r: ResearchData): boolean {
  const words = [lead.firstName, lead.lastName].filter(Boolean).join(" ").toLowerCase().replace(/[^a-z\s]/g, " ").split(/\s+/).filter((w) => w.length >= 3);
  if (words.length < 2) return false;
  const name = new RegExp(`\\b${words.join("\\s+")}\\b`, "i");
  const people = [...(r.decisionMakers ?? []), ...((r as { contacts?: Array<{ name?: string; title?: string | null }> }).contacts ?? [])]
    .filter((p) => p.name && name.test(p.name) && OWNER_CONTEXT.test(p.title ?? "")).length > 0;
  if (people) return true;
  const texts = [r.company.summary ?? "", ...(r.company.signals ?? []), ...(r.sources ?? []).map((s) => s.note)];
  return texts.some((t) => t.split(/[.;\n]/).some((sentence) => name.test(sentence) && OWNER_CONTEXT.test(sentence) && !NEGATED.test(sentence)));
}

/** The registry lists an open company whose name is the lead's (Zoho company name, or the name in the lead's own domain). */
export function registryNamesLead(r: ResearchData | undefined, leadCompany: string | undefined, companyDomain: string | undefined): boolean {
  const reg = r?.verification?.registry;
  if (!r?.company.found || reg?.found !== "yes" || registryState(reg.status) !== "active" || !reg.legalName) return false;
  const host = companyDomain?.split(".")[0];
  return sameCompanyName(reg.legalName, leadCompany) || (!!host && host.length > 3 && sameCompanyName(reg.legalName, host));
}

/** Research found the lead's company and a second source backs it: the registry, or a live site at the lead's own domain. */
export function researchConfirmsLeadCompany(r: ResearchData | undefined, leadCompany: string | undefined, companyDomain: string | undefined,
  lead?: Pick<Lead, "firstName" | "lastName">): boolean {
  if (!r?.company.found) return false;
  const reg = r.verification?.registry;
  if (researchOnLeadDomain(r, companyDomain) && (r.siteCheck?.status === "live" || (reg?.found === "yes" && registryState(reg.status) === "active"))) return true;
  // Site down for now: the person named as its owner on the web, or Apollo/Clay knowing the company, backs it instead.
  if (lead && companyBackedWithoutSite(lead, r, companyDomain)) return true;
  return registryNamesLead(r, leadCompany, companyDomain);
}

/** Research described a different business than the lead's: not just another name for the business at the lead's own domain,
 *  and not the lead's own company confirmed by the registry while some domain on file belongs elsewhere. */
export function realCompanyMismatch(r: ResearchData | undefined, companyDomain: string | undefined, leadCompany?: string): boolean {
  return companyMismatch(r) && !researchOnLeadDomain(r, companyDomain) && !registryNamesLead(r, leadCompany, companyDomain);
}

/**
 * The revenue figure the score and Tier A may use. With statedOnly (R03), only a figure a source states counts: an AI estimate
 * (or research saved before the basis was recorded) adds no points and is not a "big company" reason.
 */
export function countedRevenue(research: ResearchData | undefined, statedOnly: boolean): number | undefined {
  const v = research?.details?.annualRevenueUsd;
  if (typeof v !== "number") return undefined;
  return statedOnly && research?.details?.revenueBasis !== "stated" ? undefined : v;
}

/**
 * A big employer: listed, bigEmployerEmployees+ staff, or bigEmployerRevenueUsd+ revenue (an estimate is enough to tell a
 * Tech Mahindra from a small firm). A contact there who is not a confirmed decision maker is an employee, not our buyer
 * (8 Dec 2026: Tech Mahindra, Amazon, RBL Bank staff scored like Tier A on their employer's revenue).
 */
export function isBigEmployer(lead: Pick<Lead, "employeeCount">, r: ResearchData | undefined, g: AppConfig["enrichment"]["gate"]): boolean {
  if (!r) return false;
  if (r.company.publiclyListed) return true;
  const staff = lead.employeeCount ?? r.clayCompany?.employees ?? employeeCountFromRange(r.company.employeeRange);
  if (typeof staff === "number" && staff >= g.bigEmployerEmployees) return true;
  const rev = r.details?.annualRevenueUsd;
  return typeof rev === "number" && rev >= g.bigEmployerRevenueUsd;
}

const hostOf = (u: string | null | undefined): string | undefined => {
  if (!u) return undefined;
  try { return new URL(/^https?:\/\//i.test(u) ? u : `https://${u}`).hostname.toLowerCase().replace(/^www\./, ""); } catch { return undefined; }
};
const onSite = (url: string | null | undefined, site: string | undefined) => {
  const h = hostOf(url), s = hostOf(site);
  return !!h && !!s && (h === s || h.endsWith(`.${s}`));
};

/**
 * Another decision maker at the lead's company that a second source places there: Apollo's free search at the company's website
 * (source apollo / both), or the company's own website. A name only the AI found elsewhere on the web does not count.
 * twoSources: found by both the web research and Apollo.
 */
export function confirmedOtherDm(r: ResearchData | undefined, companyDomain: string | undefined,
  contact?: Pick<Lead, "firstName" | "lastName"> & { company?: string | null }): { name: string; title: string | null; twoSources: boolean } | undefined {
  // Only at the lead's own domain: Apollo searches research's site when the lead has none, and that can be another company of the same name.
  if (!companyDomain || isPlatformDomain(companyDomain) || !researchOnLeadDomain(r, companyDomain)) return undefined;
  // Apollo's people belong to the company Apollo matched: when that is not the lead's (NetCore for a shop on a grexa.site page), they don't count.
  const apolloName = r?.apolloCompany?.name;
  // A name of generic words only ("Tech Solutions") ties only when the website's name holds it whole.
  const siteName = companyDomain.toLowerCase().replace(/^www\./, "").split(".")[0]?.replace(/[^a-z0-9]/g, "") ?? "";
  const apolloHere = !apolloName || companyNamesMatch(apolloName, contact?.company) || nameOnSite(apolloName, companyDomain)
    || (!keyWords(apolloName).length && squash(apolloName).length >= 4 && siteName.includes(squash(apolloName)));
  const p = (r?.decisionMakers ?? [])
    .filter((x) => x.decisionMaker === "yes" && ownerLevelTitle(x.title)
      && (x.source === "web" ? onSite(x.sourceUrl, companyDomain) : apolloHere || (x.source === "both" && onSite(x.sourceUrl, companyDomain)))
      && !samePerson(x.name, contact))
    .sort((x, y) => Number(y.source === "both") - Number(x.source === "both"))[0];
  return p ? { name: p.name, title: p.title, twoSources: p.source === "both" } : undefined;
}

// Who can buy for the company in place of the contact: an owner, founder, CEO, MD, chairman, president, partner, a board director, or the
// finance head. Not a functional head ("Sales Director", "Director of Business Development", "Chief Human Resources Officer", CTO, COO)
// and not a deputy, assistant or vice (live preview of 8 Dec 2026: such titles were counted as decision makers).
const TOP_ROLE = /\b(co-?founder|founder|owner|proprietor|promoter|ceo|chief executive|managing director|chairman|chairperson|managing partner|cfo|chief financial officer|finance director|director of finance|head of finance|finance head)\b/i;
// A bare "Director", "Partner" or "President" is a top role only on its own or next to other top roles: "Director, Sales",
// "Director (Technology)" and "President - Sales" are functional heads.
const BARE_ROLE = /^(?:(?:whole[- ]?time|executive|board|company)\s+)?director$|^(?:senior\s+|founding\s+|equity\s+)?partner$|^president$|^md$/i;
const NOT_TOP = /\b(vice|vp|assistant|asst|associate|deputy|advisory|advisor|former|ex|board member|chief of staff|office|secretary|to|pa|regional|zonal|area|country|emea|apac|americas|latam|(?:product|process|account|data|service)\s+owner)\b/i;
// A region or unit after the role ("Managing Director, Quantum, EMEA"): a big firm's regional head, not the owner.
const OWNER_ROLE_WORD = /\b(co-?founder|founder|owner|proprietor|promoter|ceo|chief executive|chairman|chairperson)\b/i;
const REGION_PART = /^(?:emea|apac|apj|americas|latam|asia|asia pacific|europe|middle east|africa|india|us|usa|uk|north america|south asia|global|international|worldwide|[a-z ]*\b(?:region|zone))$/i;
// Notes research adds to a title ("Director (DIN 00392737)", "CEO (per company About page)"): not part of the role.
const TITLE_NOTE = /^(?:din|cin|since)\b|^\d|\bper\b|\blisted\b|\bwebsite\b|\bmca\b/i;
export function ownerLevelTitle(title: string | null | undefined): boolean {
  if (!title) return false;
  const parts = title.split(/[,;/&|()@·–]|\s-\s|\b(?:and|cum)\b/i).map((p) => p.replace(/[^\p{L}\p{N}\s-]/gu, " ").replace(/\s+/g, " ").trim())
    .filter((p) => p && !TITLE_NOTE.test(p));
  // The owner stays the owner wherever the title says they sit ("Founder, India"); an MD or director with a region is a regional head.
  if (parts.some((p) => REGION_PART.test(p)) && !parts.some((p) => !NOT_TOP.test(p) && OWNER_ROLE_WORD.test(p))) return false;
  const top = (p: string) => !NOT_TOP.test(p) && TOP_ROLE.test(p);
  const bare = (p: string) => !NOT_TOP.test(p) && BARE_ROLE.test(p);
  return parts.some(top) || (parts.some(bare) && parts.every((p) => top(p) || bare(p)));
}

/** The decision maker listed is the contact themself (Apollo masks last names: same first name and last initial). */
function samePerson(name: string, contact: Pick<Lead, "firstName" | "lastName"> | undefined): boolean {
  if (!contact) return false;
  // Apollo's masked last names ("M***a") keep their first letter: drop the stars and dots before splitting.
  const words = (s: string | null | undefined) => (s ?? "").toLowerCase().replace(/[*.]/g, "").replace(/[^a-z\s]/g, " ").split(/\s+/).filter(Boolean);
  const them = words(name), lead = words([contact.firstName, contact.lastName].filter(Boolean).join(" "));
  if (!them.length || lead.length < 2) return false;
  return them[0] === lead[0] && (them[them.length - 1]?.[0] ?? "") === (lead[lead.length - 1]?.[0] ?? "");
}

/** Research that contradicts itself: a person checks it (consistencyCheck). Only a summary that opens by saying the business itself was not identified. */
const SAYS_NOT_FOUND = /^(?:could not|couldn't|unable to|we could not|research could not)\s+(?:confidently\s+|clearly\s+|reliably\s+)?(?:identify|find|locate|confirm|verify)\s+(?:a|any|the|an operating|a real)\s+(?:business|company|operating company|organi[sz]ation)\b|^no (?:business|company|operating company) (?:could be|was|is) (?:identified|found|located)\b/i;
export function researchContradiction(r: ResearchData | undefined, cfg: DecisionMakerConfig): string | undefined {
  if (!r) return undefined;
  if (r.company.found && SAYS_NOT_FOUND.test((r.company.summary ?? "").trim())) return "company marked found, but the summary says it was not";
  const confirmed = r.poc?.confirmedTitle;
  if (r.poc?.decisionMaker === "yes" && confirmed && classifyTitle(confirmed, cfg) === "not_decision_maker") return "contact marked a decision maker, but the confirmed title is junior";
  return undefined;
}

type Trigger = NonNullable<ResearchData["triggers"]>[number];
// A problem that stands until fixed (a filing gap), not news that goes stale.
const STANDING_TRIGGER = new Set<string>(["compliance_gap", "compliance_issue"]);
// Research sometimes files a trigger and says in the same breath that it is not one ("Not a US expansion; ...").
const DENIED_TRIGGER = /^\s*(?:not\s+(?:a|an|really|actually|related)\b|no\s+(?:evidence|sign|indication)\b)/i;
// A US trigger that says there is no US link ("role is India-based, not US", "No US-based roles found", "no US expansion
// found"). "No US entity record found" is only a caveat: it comes with real US facts too (a New York office on the
// careers page, an Ohio LLC "officially coming"), so it does not deny the trigger.
const DENIED_US = /\bnot\s+(?:in\s+(?:the\s+)?)?(?:us|u\.s\.|usa)(?:-based)?(?=\s*(?:[.;,)]|$))|\bno\s+(?:us|u\.s\.|usa)[\s-]*(?:based|expansion|roles?|links?|presence|hiring|jobs?|connection)\b/i;
const deniedTrigger = (t: Trigger) => DENIED_TRIGGER.test(t.detail) || ((t.type === "us_expansion" || t.type === "us_hiring") && DENIED_US.test(t.detail));
// "Finance leadership change": a new CFO or finance head, not any new board director.
const FINANCE_ROLE = /\b(cfo|chief financial officer|finance (?:head|director|manager|controller|lead|officer)|head of finance|director of finance|vp,? finance|financial controller|controller|accounts (?:head|manager)|accountant|treasurer)\b/i;
/** Months from a trigger's date ("2025-08", or a year alone, read as its December) to now; undefined when it has no date. */
export function triggerAgeMonths(date: string | null | undefined, now: Date): number | undefined {
  const m = /^(\d{4})(?:-(\d{1,2}))?/.exec(date?.trim() ?? "");
  if (!m) return undefined;
  const month = m[2] ? Number(m[2]) : 12;
  return (now.getUTCFullYear() - Number(m[1])) * 12 + (now.getUTCMonth() + 1 - month);
}

export function decideGate(a: { lead: Lead | ListedLead; tier0: Tier0Result; research?: ResearchData; cfg: AppConfig; now: Date }): GateResult {
  if (a.research) a = { ...a, research: withProvenUsPresence(a.research) };
  const g = a.cfg.enrichment.gate;
  const reasons = [...a.tier0.holdReasons];
  // No company in Zoho, but research found a company that the registry lists as open: a person checks it (it was found
  // from the person's name, so it could be a namesake) instead of a silent "missing company" hold.
  const noDataIdx = reasons.indexOf("insufficient_data");
  const foundReg = a.research?.verification?.registry;
  if (noDataIdx >= 0 && a.research?.company.found && foundReg?.found === "yes" && registryState(foundReg.status) === "active") reasons.splice(noDataIdx, 1, "company_found_by_name", "needs_review");
  const form = parseLeadForm(a.lead);
  // Incorporation track: the lead asked us for a US company or US market access (what we sell). A small or brand-new
  // business, or one research cannot find yet, is still a buyer: no score or company-not-found hold, and no automatic
  // Apollo/Clay lookup (reps call from the form details; Enrich stays available).
  const usAsk = a.cfg.enrichment.gate.incorporationTrack
    && (form.services.includes("incorporation") || form.services.includes("all") || form.reason === "us_market");
  const individual = !!a.tier0.individual;
  const partner = a.tier0.referralPartner ?? isReferralPartner(a.lead);
  let combined = combineDm(a.tier0.dm, a.research);
  const roleDoubt = roleDoubtOnly(a.research, a.tier0.dm);
  // The website the lead gave us and the person agree (named as its founder/owner): the lead's company is that business.
  const ownerSite = ownerNamedOnOwnSite(a.lead, a.research, a.tier0.companyDomain);
  // Apollo's free search title for this person is an independent second source: it settles "unknown",
  // and a junior Apollo title against a guessed ("likely") web verdict sends the lead to a person.
  const apolloDm = a.research?.apolloPoc?.title ? classifyTitle(a.research.apolloPoc.title, a.cfg.icp.decisionMaker) : "unknown";
  const apolloConfirms = apolloDm === "decision_maker" && (combined.dm === "decision_maker" || combined.dm === "unknown");
  const fromApollo = combined.dm === "unknown" && apolloDm !== "unknown";
  if (fromApollo) combined = { dm: apolloDm, source: "research" };
  // People Data Labs' title (same person at the lead's company, research/pdl.ts) settles a role that is still unknown, nothing more.
  // Only a clear title settles it: a decision-maker title releases, a junior one holds. An in-between one ("Manager", "Test Specialist"
  // at a 10,000-person firm) would pass as an influencer on a third party's word, so the role stays unknown and a person decides.
  const settles = (dm: DmClass) => dm === "decision_maker" || dm === "not_decision_maker";
  // Apollo's title wins when it says something (fromApollo above leaves the role unknown otherwise): an Apollo title the app cannot
  // read ("Chief Marketing Strategist") no longer blocks PDL's or Clay's (Shweta Pokhriyal, Founder of Sitashya in Clay, 7 Dec 2026).
  const pdlDm = a.research?.pdlPoc?.title ? classifyTitle(a.research.pdlPoc.title, a.cfg.icp.decisionMaker) : "unknown";
  const fromPdl = combined.dm === "unknown" && settles(pdlDm);
  if (fromPdl) combined = { dm: pdlDm, source: "research" };
  // Clay's title (the same person found at the lead's company by Clay's free search) does the same, when Apollo and PDL settle nothing.
  const clayDm = a.research?.clayPoc?.title ? classifyTitle(a.research.clayPoc.title, a.cfg.icp.decisionMaker) : "unknown";
  const fromClay = combined.dm === "unknown" && settles(clayDm);
  if (fromClay) combined = { dm: clayDm, source: "research" };
  const apolloConflict = apolloDm === "not_decision_maker" && combined.dm === "decision_maker" && a.tier0.dm !== "decision_maker"
    && a.research?.poc.decisionMaker !== "yes";
  // The other way round: we would hold this person as "not a decision maker" but Apollo lists a founder / CEO / director title
  // at the same company (same person, same employer: research/contacts.ts). Apollo's current title wins at once, no review wait.
  const clayKnows = !!a.research?.clayCompany?.name && sameCompanyName(a.research.clayCompany.name, a.lead.company);
  const apolloKnows = clayKnows || (!!a.research?.apolloCompany?.name && sameCompanyName(a.research.apolloCompany.name, a.lead.company));
  // Also when research's doubtful "unlikely" was already settled by Apollo's senior title (fromApollo above).
  const apolloSenior = apolloDm === "decision_maker" && (combined.dm === "not_decision_maker" || (fromApollo && roleDoubt));
  if (apolloSenior) {
    combined = { dm: "decision_maker", source: "research" };
    const i = reasons.indexOf("not_decision_maker"); if (i >= 0) reasons.splice(i, 1);
  }
  // Research doubted the role ("unlikely" with a senior or no title): the own-domain shortcut does not settle that, a person does.
  // Their own phone (or their own, not info@-style, email) is on the website they gave us: they are that business's contact.
  // A personal number as a business's public line means an owner-run business (Furniture Port: the lead's mobile is the site's
  // "Call Us" number). Only settles an unknown role; a junior title from Zoho or research still wins.
  const siteEmailLocal = (a.lead.email ?? "").split("@")[0]?.toLowerCase().replace(/[^a-z-]/g, "") ?? "";
  const contactSite = !!a.research?.contactOnSite && (a.research.contactOnSite.phone || (a.research.contactOnSite.email && !GENERIC_MAILBOX.test(siteEmailLocal)));
  const ownDomain = combined.dm === "unknown" && ((!roleDoubt && ownDomainContact(a.lead, a.research, a.tier0.companyDomain)) || ownerSite || contactSite);
  const { dm, source } = individual ? { dm: "decision_maker" as const, source: "title" as const }
    : ownDomain ? { dm: "decision_maker" as const, source: "research" as const } : combined;
  // 8 Dec 2026 rules (each behind a switch, see config): a contact at a big employer who is not a confirmed decision maker is an
  // employee, not our buyer; otherwise another decision maker that a second source places at the company stands in for the contact.
  // At a big firm only a decision maker backed by more than research's own word counts: a Zoho title, an outside title, their own
  // domain, or 2 role sources ("likely" from research alone is not enough).
  const confirmedContactDm = dm === "decision_maker" && (a.tier0.dm === "decision_maker" || ownDomain || fromApollo || apolloSenior || fromPdl || fromClay
    || new Set(a.research?.verification?.pocRoleSources ?? []).size >= 2);
  const bigFirm = !individual && !partner && !confirmedContactDm && isBigEmployer(a.lead, a.research, g);
  const big = g.bigEmployerGuard && bigFirm;
  // Someone else (or "find the decision maker") stands in for the contact only when the contact is at that company.
  const tied = contactTiedToCompany(a.lead, a.research, a.tier0.companyDomain, g.freeMailDomains);
  const otherDm = g.otherDmRelease && !bigFirm && !individual && !partner && dm !== "decision_maker" && !!a.research && !isJunkCompany(a.lead) && tied
    && researchConfirmsLeadCompany(a.research, a.lead.company, a.tier0.companyDomain, a.lead) && !realCompanyMismatch(a.research, a.tier0.companyDomain, a.lead.company)
    ? confirmedOtherDm(a.research, a.tier0.companyDomain, a.lead) : undefined;
  // otherDm first: an outside title that made the contact junior must not show as "a decision-maker title".
  const dmBasis: DmBasis = individual ? "individual" : otherDm ? "other_decision_maker" : ownDomain ? (ownerSite ? "owner_on_site" : contactSite ? "contact_on_site" : "own_domain_email") : fromApollo || apolloSenior ? "apollo_title" : fromPdl ? "pdl_title" : fromClay ? "clay_title"
    : partner ? "referral_partner" : dm === "decision_maker" ? source
    : dm === "influencer" ? "influencer" : dm === "not_decision_maker" ? "not_decision_maker" : "unverified";
  if (partner || otherDm) for (const r of ["not_decision_maker", "dm_unknown", "influencer"]) { const i = reasons.indexOf(r); if (i >= 0) reasons.splice(i, 1); }
  if (g.requireDecisionMaker && !partner && !otherDm) {
    if (dm === "not_decision_maker") reasons.push("not_decision_maker");
    if (dm === "unknown" && g.treatUnknownDmAs === "hold") reasons.push("dm_unknown");
    // Research said "unlikely" without a junior title to show for it: never an automatic pass, never a silent hold either.
    if (dm === "unknown" && roleDoubt) reasons.push("dm_unknown", "needs_review");
    if (dm === "influencer" && g.treatInfluencerAs === "hold") reasons.push("influencer");
  }
  const base = scoreIcp(buildPreScoreInput(a.lead, a.now, a.research, a.tier0.companyDomain), a.cfg.icp);
  // Buying triggers and a missing finance head raise the pre-score (and so the tier).
  // freshTriggersOnly: a trigger whose own text denies it counts for nothing, nor does old news (dated over 12 months ago).
  // An undated one still counts: research before 9 Dec 2026 left current website facts ("lists a New York office") undated,
  // and research since then dates every event. A compliance gap stands until fixed, whatever its date.
  const fresh = g.freshTriggersOnly;
  const named = (a.research?.triggers ?? []).filter((t) => !fresh || !deniedTrigger(t));
  const triggers = fresh ? named.filter((t) => STANDING_TRIGGER.has(t.type) || !((triggerAgeMonths(t.date, a.now) ?? 0) > 12)) : named;
  const financeChange = (t: Trigger) => t.type === "finance_hiring" || (t.type === "leadership_change" && (!fresh || FINANCE_ROLE.test(t.detail)));
  const noHead = a.research?.financeTeam?.hasFinanceHead === "no";
  const knownSize = a.lead.employeeCount ?? employeeCountFromRange(a.research?.company.employeeRange);
  const sizeUnknown = knownSize === undefined && a.research?.company.found === true && g.unknownSizeCredit > 0;
  // Form answers and research facts that predict conversion (docs/lead-conversion-signals.md).
  const soon = form.timeline === "now" || form.timeline === "30d";
  const exploring = form.timeline === "exploring";
  const referral = form.source === "referral";
  const complianceGap = named.some((t) => t.type === "compliance_gap" || COMPLIANCE_GAP.test(t.detail))
    || (a.research?.company.signals ?? []).some((x) => COMPLIANCE_GAP.test(x));
  // A big employer's revenue says nothing about an employee who wrote to us (bigEmployerGuard).
  const bandFor = (v: number | undefined) => typeof v === "number" ? [...g.revenueBands].sort((x, y) => y.minUsd - x.minUsd).find((b) => v >= b.minUsd) : undefined;
  const revenue = big ? undefined : countedRevenue(a.research, g.revenueStatedOnly);
  const band = bandFor(revenue);
  const revenuePoints = band?.points ?? 0;
  // The guard only adds holds: the points it takes away still count toward sending an unknown role to a person (Equitas / Mi Lifestyle).
  const hiddenRevenuePoints = big ? bandFor(countedRevenue(a.research, g.revenueStatedOnly))?.points ?? 0 : 0;
  const revenueSignal = band ? (band.minUsd >= 5_000_000 ? "revenue_5m" : band.minUsd >= 1_000_000 ? "revenue_1m" : "revenue_over_min") : undefined;
  const usHiring = triggers.some((t) => t.type === "us_hiring");
  const stage = a.research?.details?.businessStage;
  const ideaStage = !!a.research && !a.tier0.companyDomain && (stage === "idea" || stage === "pre_revenue" || !a.research.company.website);
  // Bundled / multi-service ask is the strongest convert sign (Canada is a geography, not a second service).
  const svc = form.services.filter((x) => x !== "canada");
  const bundled = svc.includes("all") || svc.length >= 2;
  // Investor or funding requirement driving the structure (research), weaker when only the form reason says funding.
  const investorResearch = triggers.some((t) => t.type === "funding") || !!a.research?.details?.funding
    || (a.research?.company.signals ?? []).some((x) => INVESTOR.test(x));
  const investorForm = !investorResearch && form.reason === "funding";
  const src = (a.lead.leadSource ?? "").trim();
  const srcRule = src ? g.leadSourcePoints.find((r) => new RegExp(r.pattern, "i").test(src)) : undefined;
  const sourcePoints = referral ? 0 : srcRule?.points ?? 0; // referrals already get referralBonus
  const corporateEmail = !!a.lead.email && a.lead.email.includes("@") && !isFreeMail(a.lead.email, g.freeMailDomains);
  const formBonus = sourcePoints + (corporateEmail ? g.corporateEmailBonus : 0) + (bundled ? g.bundledAskBonus : 0) + (investorResearch ? g.investorBonus : 0) + (investorForm ? g.fundingReasonBonus : 0)
    + (soon ? g.timelineSoonBonus : 0) + (referral ? g.referralBonus : 0) + (complianceGap ? g.complianceGapBonus : 0)
    + revenuePoints + (usHiring ? g.usHiringBonus : 0) - (exploring ? g.exploringPenalty : 0) - (ideaStage ? g.ideaStagePenalty : 0);
  const bonus = Math.min(triggers.length * g.triggerBonus, g.maxTriggerBonus) + (noHead ? g.noFinanceHeadBonus : 0) + (sizeUnknown ? g.unknownSizeCredit : 0)
    + (triggers.some((t) => t.type === "us_expansion") ? g.usExpansionBonus : 0) + formBonus;
  const score = Math.max(0, Math.min(100, base.score + bonus));
  // freshTriggersOnly only lowers tiers: the points of the triggers it drops still count toward sending an unknown role to a person.
  const investorOther = !!a.research?.details?.funding || (a.research?.company.signals ?? []).some((x) => INVESTOR.test(x));
  const triggerPoints = (ts: Trigger[]) => Math.min(ts.length * g.triggerBonus, g.maxTriggerBonus)
    + (ts.some((t) => t.type === "us_expansion") ? g.usExpansionBonus : 0) + (ts.some((t) => t.type === "us_hiring") ? g.usHiringBonus : 0)
    + (ts.some((t) => t.type === "funding") || investorOther ? g.investorBonus : form.reason === "funding" ? g.fundingReasonBonus : 0);
  const droppedTriggerPoints = fresh ? Math.max(0, triggerPoints(a.research?.triggers ?? []) - triggerPoints(triggers)) : 0;
  // Individual track: tier from the form, not the company score (there is no company to score).
  // Personal cross-border tax converts better than incorporation-only: tax_accounting is P2 at minimum.
  const rawPriority: Priority = individual ? (soon || referral ? "P1" : exploring && !form.services.includes("tax_accounting") ? "P3" : "P2") : bonus ? priorityFor(score, a.cfg.icp) : base.priority;
  // Tier A needs all three: confirmed decision maker, a phone or email, and a strong reason (developer brief §3).
  // "Good fit" / "other trigger" alone stops at B. No real company (or a junk one) is at most C.
  const hasContact = !!a.lead.phone?.replace(/\D/g, "") || (!!a.lead.email && /@[^@\s]+\.[a-z]{2,}$/i.test(a.lead.email.trim()));
  const direct = /\b(call|phone|calendly|e-?mail|referr)/i.test(src);
  const strongTypes = ["us_expansion", "us_hiring", "compliance_gap", "compliance_issue", "leadership_change", "finance_hiring", "funding"];
  // Revenue is a strong reason only for a big company (tier rules: Rs 10 Cr+ / about $1.2M), not any estimated revenue.
  const bigRevenue = typeof revenue === "number" && revenue >= g.strongRevenueUsd;
  // Strong signals (tier rules doc), named so the reason line says which one. Investor interest alone is not on the list.
  const strongNames = [
    ...(direct ? ["direct enquiry"] : []), ...(referral ? ["referral"] : []), ...(soon ? ["wants to start now"] : []),
    ...(triggers.some((t) => t.type === "us_expansion") ? ["US expansion"] : []), ...(triggers.some((t) => t.type === "us_hiring") ? ["hiring in the US"] : []),
    ...(complianceGap ? ["compliance gap"] : []), ...(triggers.some(financeChange) ? ["finance leadership change"] : []),
    ...(bigRevenue ? ["big company (revenue)"] : []), ...(triggers.some((t) => t.type === "funding") ? ["new funding"] : []),
  ];
  const strong = strongNames.length > 0;
  const noRealCompany = !a.tier0.companyDomain && (!a.lead.company?.trim() || isJunkCompany(a.lead));
  // Tier A basic checks: the contact's role backed by 2 independent sources, and the company proven real (registry or live site).
  const roleSources = new Set(a.research?.verification?.pocRoleSources ?? []).size;
  // roleOneSolidSource: one solid source is enough (own-domain email, owner on own site, an owner-level outside title, Zoho title + research agree).
  // An outside title only when it names an owner (founder, CEO, MD...): "Chief Research Officer" or "Head of Operations" stays Tier B.
  const outsideTitle = dmBasis === "apollo_title" ? a.research?.apolloPoc?.title : dmBasis === "pdl_title" ? a.research?.pdlPoc?.title
    : dmBasis === "clay_title" ? a.research?.clayPoc?.title : undefined;
  const solidRole = g.roleOneSolidSource && dm === "decision_maker" && !roleDoubt
    && (["own_domain_email", "owner_on_site"].includes(dmBasis) || ownerLevelTitle(outsideTitle) || (dmBasis === "both" && roleSources >= 1));
  const roleChecked = roleSources >= 2 || a.tier0.dm === "decision_maker" && roleSources >= 1 || solidRole;
  // Tier A's decision maker: the contact, or (otherDmRelease) another decision maker at the company found by 2 sources, when the
  // contact's own work email shows they are there (a free-mail contact tied only by the company name they typed stops at Tier B).
  const workEmail = workEmailAtCompany(a.lead, a.research, a.tier0.companyDomain, g.freeMailDomains);
  const dmForA = dm === "decision_maker" || (!!otherDm?.twoSources && workEmail);
  const registered = a.research?.verification?.registry?.found === "yes";
  const siteLive = a.research?.siteCheck?.status === "live";
  const companyReal = registered || siteLive;
  const contactWord = a.lead.phone?.replace(/\D/g, "") ? "phone found" : "email found";
  const dmWord = dm === "decision_maker" ? (roleSources >= 2 ? `decision maker confirmed (${roleSources} sources)` : "decision maker")
    : otherDm ? `decision maker at the company: ${otherDm.name}${otherDm.title ? ` (${otherDm.title})` : ""}${otherDm.twoSources ? ", 2 sources" : ""}` : "";
  const missingA = [
    ...(!dmForA ? [otherDm?.twoSources ? "contact's own email is not at the company" : "decision maker not confirmed"]
      : dm === "decision_maker" && !roleChecked ? ["role not backed by 2 sources"] : []),
    ...(!hasContact ? ["no phone or email"] : []), ...(!strong ? ["no strong signal (good fit only)"] : []),
    ...(!companyReal && !individual ? ["company not proven (no registry match or live site)"] : []),
  ];
  let tier: Priority = rawPriority;
  if (tier === "P1" && missingA.length) tier = "P2";
  if (noRealCompany && tier !== "P3") tier = "P3";
  const passed = [dmWord, ...strongNames, ...(hasContact ? [contactWord] : []), ...(registered ? ["registered company"] : siteLive ? ["live website"] : [])].filter(Boolean);
  const missingB = [...(noRealCompany ? ["no real company"] : []), ...(!hasContact ? ["no phone or email"] : []), ...(rawPriority === "P3" && !noRealCompany ? ["low fit score"] : [])];
  let tierReason = tier === "P1" ? `Tier A: ${passed.join(" · ")}`
    : tier === "P2" ? `Tier B: ${passed.length ? passed.join(" · ") : "clear service need"} · Not A because: ${(missingA.length ? missingA : ["fit score below Tier A"]).join(", ")}`
    : `Tier C: ${passed.length ? passed.join(" · ") : "still contactable"} · Not B because: ${(missingB.length ? missingB : ["weak fit"]).join(", ")}`;
  const priority = tier;
  const icp = {
    ...base, score, priority,
    matchedSignals: [...base.matchedSignals, ...[...new Set(triggers.map((t) => `trigger:${t.type}`))], ...(noHead ? ["no_finance_head"] : []), ...(sizeUnknown ? ["size_unknown"] : []), ...(ownDomain && !ownerSite ? [contactSite ? "contact_on_own_site" : "own_domain_email"] : []), ...(apolloConfirms ? ["apollo_title_confirms_dm"] : []), ...(apolloSenior ? ["apollo_title_overrides"] : []), ...(fromPdl ? ["pdl_title"] : []), ...(fromClay ? ["clay_title"] : []), ...(a.research && !a.research.company.found && apolloKnows ? [clayKnows ? "clay_knows_company" : "apollo_knows_company"] : []),
      ...(bundled ? ["bundled_ask"] : []), ...(investorResearch || investorForm ? ["investor_driven"] : []),
      ...(soon ? ["timeline_soon"] : []), ...(exploring ? ["timeline_exploring"] : []), ...(referral ? ["referral"] : []), ...(complianceGap ? ["compliance_gap"] : []),
      ...(revenueSignal ? [revenueSignal] : []), ...(sourcePoints > 0 ? ["source_converts"] : sourcePoints < 0 ? ["source_weak"] : []), ...(corporateEmail ? ["corporate_email"] : []), ...(usHiring ? ["us_hiring"] : []), ...(ideaStage ? ["idea_stage_no_site"] : []),
      ...(individual ? ["individual_track"] : []), ...(otherDm ? ["other_decision_maker"] : []), ...(big ? ["big_employer"] : []), ...(usAsk ? ["incorporation_track"] : []), ...(a.research?.siteCheck?.status === "dead" || a.research?.siteCheck?.status === "parked" ? ["website_not_live"] : []), ...(a.research?.siteCheck?.status === "coming_soon" ? ["website_coming_soon"] : []), ...(!ownerSite && realCompanyMismatch(a.research, a.tier0.companyDomain, a.lead.company) ? ["company_mismatch"] : []), ...(ownerSite ? ["owner_named_on_site"] : []), ...(partner ? ["referral_partner"] : [])],
  };
  if (icp.score < g.minPreScore && !individual && !usAsk) reasons.push("pre_score_below_min");
  // A rule on a missing field is "failed" by scoreIcp; before enrichment missing data is normal, so only real failures hold.
  const pre = buildPreScoreInput(a.lead, a.now, a.research, a.tier0.companyDomain);
  for (const f of icp.failedGates) {
    const rule = a.cfg.icp.hardGates.find((h) => h.name === f.name);
    if (rule && getPath(pre, rule.field) === undefined) continue;
    if (g.holdOnFailedGates.includes(f.name)) reasons.push(`gate:${f.name}`);
  }
  // Research could not find the company: hold even when the lead gave a domain (a domain alone proves nothing).
  // ...unless Apollo lists that very company (same name) at the website: then it exists, and the "not found" is dropped at once.
  if (a.research && !a.research.company.found && !individual && !usAsk && !ownerSite) { if (!apolloKnows) reasons.push("company_not_found"); }
  const size = a.lead.employeeCount ?? employeeCountFromRange(a.research?.company.employeeRange);
  if (g.maxEmployees > 0 && size !== undefined && size > g.maxEmployees) reasons.push("too_large");
  if (g.holdPublicCompanies && a.research?.company.publiclyListed) reasons.push("public_company");
  if (g.requireUsPresence && a.research && normalizeCountry(a.lead.country) !== "US"
    && a.research.company.usPresence === "no") reasons.push("no_us_presence");
  // We sell US-India cross-border finance: a pass needs some US link (US lead, US presence yes/likely, or US-expansion signs).
  if (g.requireUsLink && a.research && normalizeCountry(a.lead.country) !== "US" && a.research.company.usPresence === "unknown"
    && !triggers.some((t) => t.type === "us_expansion") && !(a.research.company.crossBorderEvidence ?? []).length) reasons.push("no_us_link");
  // Trust / NGO / society / temple by legal form (the Zoho name often does not say so).
  const d = a.research?.details;
  const charity = /\b(temple|religious|charitable|ngo|non[- ]?profit|not[- ]for[- ]profit|80g)\b/i.test(a.research?.company.summary ?? "");
  // Industry bodies, trade associations, chambers of commerce: a members' body, not a business that buys our services
  // (Charge Point Operators Society of India, 5 Dec 2026). "Association" alone in a name is not enough ("Yogiraj Tax Association" is a tax practice).
  // Referral partners (CA, law, tax firms) often belong to professional bodies: never held for it.
  const association = !partner && (ASSOCIATION_TEXT.test(firstSentence(a.research?.company.summary ?? "")) || ASSOCIATION_NAME.test(a.lead.company ?? ""));
  if ((d?.legalForm === "trust_or_society" || charity || association) && !reasons.includes("non_profit_or_course")) reasons.push("non_profit_or_course");
  // Small local India-only business: sole owner or partnership, customers only in India, no US presence, no US plans.
  if (g.holdLocalIndiaOnly && a.research && normalizeCountry(a.lead.country) !== "US"
    && (d?.legalForm === "proprietorship" || d?.legalForm === "partnership") && d?.revenueGeography === "india_only"
    && a.research.company.usPresence !== "yes" && a.research.company.usPresence !== "likely"
    && !triggers.some((t) => t.type === "us_expansion" || t.type === "us_hiring")
    // Asking us for a US company or US market access is the US link: that is what we sell.
    // A Canada ask is cross-border too (we set up Canadian companies).
    && !form.services.includes("incorporation") && !form.services.includes("all") && !form.services.includes("canada") && form.reason !== "us_market") reasons.push("local_india_only");
  // The website does not work or is not theirs (for sale / parked): the company facts cannot be trusted.
  // Incorporation-track leads are still called (the person asked us for a US company), so it is only flagged there.
  const site = a.research?.siteCheck?.status;
  const siteDown = site === "dead" || site === "parked";
  // A dead (not parked) site does not matter when the registry lists the lead's company as open, or other sources back it
  // (the person named as its owner on the web, Apollo/Clay know it): the facts come from those.
  if (siteDown && !usAsk && !(site === "dead" && (registryNamesLead(a.research, a.lead.company, a.tier0.companyDomain)
    || companyBackedWithoutSite(a.lead, a.research, a.tier0.companyDomain)))) reasons.push("website_not_live");
  // Research described a different business than the lead's: a person checks before anyone relies on it.
  const mismatch = !ownerSite && realCompanyMismatch(a.research, a.tier0.companyDomain, a.lead.company);
  if (mismatch && !usAsk && !individual) reasons.push("company_mismatch");
  // Registry says the company is closed (India: "Strike Off"; US: dissolved/inactive): nobody to sell to.
  const reg = a.research?.verification?.registry;
  // Status prose that mentions closing but is not clear ("not stated", "inactive for e-filing", conflicting sources): a person checks.
  const regState = reg?.found === "yes" ? registryState(reg.status) : "active";
  // Struck off, but the business's website is live: the brand may trade through another entity (Tantra T-Shirts, 6 Dec 2026). A person checks.
  const closedButTrading = regState === "closed" && a.research?.company.found === true && a.research.siteCheck?.status === "live";
  if (regState === "closed" && !closedButTrading) reasons.push("company_inactive");
  else if (regState === "unclear" || closedButTrading) reasons.push("company_status_unclear", "needs_review");
  // Unreadable name and the contact's role is not backed by 2 independent sources: a person must check who this is.
  if (a.research && isUnreadableName([a.lead.firstName, a.lead.lastName].filter(Boolean).join(" ")) && a.tier0.dm !== "decision_maker"
    && new Set(a.research.verification?.pocRoleSources ?? []).size < 2) reasons.push("name_unreadable");
  if (apolloConflict && !partner) reasons.push("apollo_title_conflict");
  // No phone and no email: nobody can call it, so it cannot be Ready.
  if (!hasContact) reasons.push("no_contact");
  // A generic company name ("Self Employed") next to a real domain, or a website that does not match the company: a person checks.
  // A generic name is fine when research found the company at the lead's own domain and a second source backs it.
  const emailDomain = a.lead.email && !isFreeMail(a.lead.email, g.freeMailDomains) ? normalizeDomain(a.lead.email.split("@")[1]) : undefined;
  if (a.tier0.companyDomain && a.lead.company?.trim() && isJunkCompany(a.lead)) {
    if (!ownerSite && !researchConfirmsLeadCompany(a.research, undefined, a.tier0.companyDomain, a.lead)) reasons.push("generic_company", "needs_review");
  }
  // Brand vs legal name (or a junk Zoho name) is fine when research found the company on a live site that matches.
  else if (a.tier0.companyDomain && a.lead.domain && !ownerSite && domainMismatch(a.lead.company, a.tier0.companyDomain)
    && !(a.research?.company.found === true && a.research.siteCheck?.status === "live" && !realCompanyMismatch(a.research, a.tier0.companyDomain, a.lead.company))
    // Research found the company at the lead's own domain and the registry lists it: the Zoho name is just wrong.
    && !(researchOnLeadDomain(a.research, a.tier0.companyDomain) && a.research?.verification?.registry?.found === "yes")
    // The person's own work email matches the company name (ceo@ntpl.world for "NTPL world"): the Website field is the odd one out.
    && !(emailDomain && emailDomain !== a.tier0.companyDomain && !domainMismatch(a.lead.company, emailDomain))) reasons.push("domain_mismatch", "needs_review");
  // No Website field: research went by the email domain, whose company is not the one named in Zoho, and the contact's role is
  // unknown. Nothing shows this person can buy for the business research found: a person checks
  // (Equitas Small Finance Bank / milifestylemarketing.com, Seton Hall University / exceptionaire.com, 5 Dec 2026).
  else if (dm === "unknown" && a.tier0.companyDomain && !a.lead.domain && !ownerSite && !individual && !usAsk && !partner
    && a.lead.company?.trim() && !isJunkCompany(a.lead) && domainMismatch(a.lead.company, a.tier0.companyDomain)) reasons.push("domain_mismatch", "needs_review");
  // Strong company, role still unknown (whether the setting holds it or would pass it): a person decides (seconds)
  // instead of the lead passing on an unverified contact. Needs no dm_unknown reason; skipped when anything else holds it.
  // strongCompanyFindDm: unless the lead is Tier A on everything but the role (and nobody else was found): then it passes at the top
  // of Tier B for the rep to find the decision maker, instead of waiting for a person's check.
  const dmOnlyMissing = missingA.length > 0 && missingA.every((m) => m === "decision maker not confirmed" || m === "role not backed by 2 sources");
  const findDm = g.strongCompanyFindDm && dm === "unknown" && !otherDm && !bigFirm && !roleDoubt && !partner && !individual && !noRealCompany && tied
    && rawPriority === "P1" && dmOnlyMissing && !reasons.some((r) => r !== "dm_unknown");
  if (findDm) {
    tierReason = `Tier B: strong company, find the decision maker · ${tierReason.replace(/^Tier B: /, "")}`;
    icp.matchedSignals.push("find_decision_maker");
    const i = reasons.indexOf("dm_unknown"); if (i >= 0) reasons.splice(i, 1);
  }
  if (g.requireDecisionMaker && g.reviewUnknownRoleAtScore > 0 && dm === "unknown" && !partner && !otherDm && !findDm
    && Math.min(100, icp.score + hiddenRevenuePoints + droppedTriggerPoints) >= g.reviewUnknownRoleAtScore
    && !reasons.some((r) => r !== "dm_unknown")) reasons.push("dm_unknown", "needs_review");
  // bigEmployerGuard: an employee of a big firm (not a confirmed decision maker there) is checked by a person; asking us for a
  // US company is still their own ask.
  if (big && !usAsk) reasons.push("big_company_employee", "needs_review");
  // consistencyCheck: research that contradicts itself, or a Tier A with nothing behind it.
  const contradiction = g.consistencyCheck ? researchContradiction(a.research, a.cfg.icp.decisionMaker)
    ?? (tier === "P1" && !!a.research && !(a.research.sources ?? []).length && !registered && !siteLive && !individual ? "Tier A with no source" : undefined) : undefined;
  if (contradiction) reasons.push("research_inconsistent", "needs_review");
  // Only when nothing else holds it: a would-be pass on unverified facts goes to a person instead of spending credits.
  // Incorporation track spends no credits automatically, so low confidence does not need a person first.
  // (Not when the person is named as the owner on the website they gave us: research was only unsure about the Zoho name.)
  // Nor when a second source proves the company (live site or registry at the lead's own domain, Apollo/Clay) and the contact is a
  // decision maker: the facts that decide the call are checked (ASI Solutions: own-domain site live, Apollo title Managing Director, 6 Dec 2026).
  const companyProven = researchConfirmsLeadCompany(a.research, a.lead.company, a.tier0.companyDomain, a.lead);
  if (!reasons.length && g.reviewLowConfidence && !usAsk && !ownerSite && !(companyProven && dm === "decision_maker")
    && a.research?.check && a.research.confidence === "low") reasons.push("needs_review");
  const uniq = [...new Set(reasons)];
  return {
    outcome: uniq.length ? "hold" : "pass", reasons: uniq, dm, dmSource: source, dmBasis,
    preScore: icp.score, priority: icp.priority, tierReason, matchedSignals: icp.matchedSignals,
    failedGates: icp.failedGates.map((f) => f.name),
    basis: a.research ? "research" : "tier0", evaluatedAt: a.now.toISOString(), gateVersion: a.cfg.icp.version,
  };
}

/** Gate stored when research FAILS: held as research_failed, with no tier: the lead shows 'Research failed' instead. A failed run used to show the
 *  no-research fallback ("Tier C: low fit score"), which salespeople read as a verdict on the lead. */
export function failedResearchGate<G extends { reasons: string[]; priority?: unknown; tierReason?: string }>(base: G, holdReasons: readonly string[]) {
  const { priority: _p, ...rest } = base;
  return { ...rest, outcome: "hold" as const, reasons: [...new Set([...holdReasons, "research_failed"])],
    tierReason: "Research failed (retried automatically); no tier until it works" };
}

const NAME_STOP = new Set(["pvt", "ltd", "private", "limited", "llp", "llc", "inc", "the", "and", "company", "solutions", "services", "technologies", "technology", "india", "group", "global", "corp", "corporation", "enterprises", "international", "consultancy", "consulting"]);
const nameTokens = (s: string | undefined | null): string[] => (s ?? "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((t) => t.length > 2 && !NAME_STOP.has(t));
/** Two company names share a distinctive word ("Finex private consultancy" / "Finex"). Generic words (Pvt, Solutions, India...) do not count. */
export function sameCompanyName(a: string | undefined | null, b: string | undefined | null): boolean {
  const A = nameTokens(a), B = new Set(nameTokens(b));
  return A.some((t) => B.has(t));
}

// Words that name no company on their own ("Tech", "Digital", "Healthcare") and placeholders typed into the company field ("Xyz", "Self").
const GENERIC_NAME_WORDS = new Set([...NAME_STOP, ...NAME_FILLER, "tech", "info", "infotech", "soft", "software", "system", "systems", "digital", "media",
  "marketing", "healthcare", "health", "care", "trading", "traders", "exports", "export", "imports", "import", "associates", "ventures", "labs", "infra",
  "engineering", "works", "business", "bussiness", "businessman", "man", "self", "employed", "any", "xyz", "abc", "none", "nil", "test"]);
const keyWords = (s: string | undefined | null): string[] => (s ?? "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((t) => t.length > 2 && !GENERIC_NAME_WORDS.has(t));
/** Two company names share a distinctive word; generic words and placeholders do not count. */
export function companyNamesMatch(a: string | undefined | null, b: string | undefined | null): boolean {
  const B = new Set(keyWords(b));
  return keyWords(a).some((t) => B.has(t));
}

/** The contact's own (not free) email is at the company's domain or at the website research found. */
export function workEmailAtCompany(lead: Pick<Lead, "email">, r: ResearchData | undefined, companyDomain: string | undefined, freeMailDomains: string[]): boolean {
  const sites = [companyDomain, normalizeDomain(r?.company.website ?? undefined)].filter((s): s is string => !!s);
  const email = lead.email?.trim().toLowerCase();
  if (!email?.includes("@") || isFreeMail(email, freeMailDomains)) return false;
  const d = normalizeDomain(email.split("@")[1]);
  return !!d && sites.some((s) => d === s || d.endsWith(`.${s}`) || s.endsWith(`.${d}`));
}

/**
 * The contact belongs to the company research found: their own (not free) email is at its domain, or the Zoho company name names it
 * (Apollo's, Clay's or the registry's name, or the website's own name). Another decision maker there, or "find the decision maker", only
 * stands in for the contact then: a free-mail contact who typed "Tech Mahidnra", "Studying" or "No" next to someone's website may not work there.
 */
export function contactTiedToCompany(lead: Pick<Lead, "company" | "email">, r: ResearchData | undefined, companyDomain: string | undefined, freeMailDomains: string[]): boolean {
  if (workEmailAtCompany(lead, r, companyDomain, freeMailDomains)) return true;
  const sites = [companyDomain, normalizeDomain(r?.company.website ?? undefined)].filter((s): s is string => !!s);
  if (!keyWords(lead.company).length) return false;
  if ([r?.apolloCompany?.name, r?.clayCompany?.name, r?.verification?.registry?.legalName].some((n) => companyNamesMatch(lead.company, n))) return true;
  return sites.some((s) => nameOnSite(lead.company, s));
}

/**
 * The website's own name carries a distinctive word of the company name ("Pay your taxes" on payurtaxes.com). A 3-letter word or the
 * initials only count as the whole name, or followed by a hyphen or digits ("ram" is inside programmers.com, "sai" inside saitech.in).
 */
export function nameOnSite(name: string | undefined | null, site: string): boolean {
  const key = keyWords(name);
  if (!key.length) return false;
  const h = site.toLowerCase().replace(/^www\./, "").split(".")[0] ?? "";
  const whole = (w: string) => h === w || (h.startsWith(w) && /^(?:-.*|\d+)$/.test(h.slice(w.length))) || h.endsWith(`-${w}`);
  const initials = (name ?? "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map((w) => w[0]).join("");
  return key.some((w) => w.length >= 4 ? h.includes(w) || (h.length >= 4 && w.includes(h)) : whole(w)) || (initials.length >= 3 && whole(initials));
}
