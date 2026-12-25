/**
 * Is a value we would put (or have put) in an empty CRM field really about this lead? Pure rules, used twice (services/crm-push.ts):
 *  - with `strictFill` on, a value with a problem is not filled;
 *  - the report of what was filled so far names the problem of each value, whatever the switch says.
 *
 * Why (25 Dec 2026): the contact lookup returned another person, or the lead's job at another company (bigtelecom.example for a small-shop founder,
 * Big Bank for a grocer, "Rohan Baskar" for Rohan Bhatia), and seven leads who typed "Na" got the revenue of na.com.
 */
import type { EnrichmentRecord, LeadPushFill, ListedLead } from "../ports/index.js";
import type { ResearchData } from "../schemas/research.js";
import type { Lead } from "../schemas/canonical.js";
import { companyDomainOf, companyNamesMatch, contactTiedToCompany, isJunkCompany, isPlatformDomain, nameOnSite, ownerLevelTitle } from "./gate.js";
import { normalizeDomain } from "./normalize.js";

export type FillKey = keyof LeadPushFill;
export type FillReason = "placeholder_company" | "other_company" | "other_person" | "title_conflict" | "title_note" | "no_size" | "size_conflict" | "revenue_estimate" | "revenue_doubted" | "revenue_misread";
/** contradicted: something we know speaks against the value. false: it is only not proven. */
export interface FillProblem { reason: FillReason; contradicted: boolean; note: string }
export interface FillContext {
  lead: Lead | ListedLead | null; data?: ResearchData; enrichments: EnrichmentRecord[]; freeMailDomains: string[];
}

/** A smaller "stated" yearly revenue (USD) is a misread figure. */
export const MIN_REVENUE = 10_000;
/** A bigger one is the giant employer of the contact, not a client's company. */
export const MAX_REVENUE = 1_000_000_000;

/** A job title with a remark in it (where it was found, a doubt) is a research note, not a title. */
const TITLE_NOTE = /\b(per|not|no|none|unknown|unclear|unverified|unconfirmed|likely|possibly|probably|listed|according|registry|linkedin|website|snapshot|formerly|former|ex|n\/a|mr|mrs|ms|dr)\b/i;
const ROLE_WORD = /\b(co-?founder|founder|co-?owner|owner|proprietor|proprietress|promoter|partner|director|president|chair(?:man|woman|person)?|chief|ceo|cto|coo|cfo|cmo|cio|cpo|md|vp|avp|svp|evp|head|manager|lead|leader|officer|principal|executive|administrator|coordinator|supervisor|controller|treasurer|secretary|accountant|auditor|analyst|consultant|advisor|adviser|advocate|lawyer|attorney|architect|engineer|developer|designer|scientist|specialist|associate|entrepreneur|investor|trader|doctor|dentist|physician|professor|teacher|trainer|editor|producer|freelancer)\b/i;
export function cleanTitle(v: unknown): string | undefined {
  const x = typeof v === "string" ? v.trim() : "";
  return x.length >= 2 && x.length <= 60 && /^[\p{L}][\p{L}\s.,&/'’-]*$/u.test(x) && !TITLE_NOTE.test(x) && ROLE_WORD.test(x.replace(/\./g, "")) ? x : undefined;
}

/** Typed only to get past the form: names no company. (core/gate.ts has its own list for the verdict; this one must never change a verdict.) */
const PLACEHOLDER_NAME = /^(?:n\.?\s*a\.?|n\/a|no|nope|not? (?:any|company|yet|applicable|available)|none|nil|null|nothing|abcd?|xyz|xx+|aa+|asdf|test(?:ing)?|demo|dummy|sample|example|company(?: name)?|my company|[-._\s\d]*)$/i;
const PLACEHOLDER_HOST = /^(?:na|no|nope|none|nil|null|nothing|abcd?|xyz|xx+|aa+|asdf|test|testing|demo|dummy|sample|example|company|mycompany|website|domain)$/;
const hostName = (d: string | undefined) => (d ?? "").toLowerCase().replace(/^www\./, "").split(".")[0] ?? "";
export function isPlaceholderCompany(lead: Lead | ListedLead, freeMailDomains: string[], researchedSite?: string): boolean {
  const name = lead.company?.trim() ?? "", domain = companyDomainOf(lead, freeMailDomains);
  if (domain && PLACEHOLDER_HOST.test(hostName(domain))) return true;
  const mailAt = normalizeDomain(lead.email?.split("@")[1]);
  if (mailAt && !freeMailDomains.includes(mailAt) && !PLACEHOLDER_HOST.test(hostName(mailAt))) return false; // "NA", but the email is at a real company
  if (name && PLACEHOLDER_NAME.test(name)) return true;
  // "Self-employed" next to a website of their own is a business, and so is one named after its owner whose site carries that name.
  return !!name && !domain && isJunkCompany(lead) && !(researchedSite && nameOnSite(name, researchedSite));
}

const HONORIFIC = new Set(["mr", "mrs", "ms", "miss", "dr", "prof", "ca", "cs", "cma", "er", "ar", "adv", "shri", "smt", "sir", "md", "mba", "phd", "cpa", "the"]);
const NO_NAME = new Set(["na", "nil", "none", "null", "no", "name", "surname", "lastname", "unknown", "test", "xyz", "abc"]);
const SHORT_FOR: Record<string, string> = { mike: "michael", bill: "william", will: "william", bob: "robert", rob: "robert", jim: "james", dave: "david", steve: "steven", stephen: "steven", tom: "thomas", tony: "anthony", dan: "daniel", nick: "nicholas", joe: "joseph", matt: "matthew", alex: "alexander", sam: "samuel", liz: "elizabeth", kate: "katherine", mohd: "mohammed", mohammad: "mohammed", muhammad: "mohammed", mohamed: "mohammed", muhammed: "mohammed" };
/** One spelling for the usual ways an Indian name is written ("Deepak" / "Dipak", "Laxmi" / "Lakshmi", "Pooja" / "Puja"). */
const spelled = (w: string) => w.replace(/x/g, "ksh").replace(/ee|ea/g, "i").replace(/oo|ou/g, "u").replace(/ph/g, "f").replace(/w/g, "v").replace(/y$/, "i").replace(/(.)\1+/g, "$1");
const nameParts = (s: string): string[] => [...new Set(s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z\s]/g, " ").split(/\s+/).filter((w) => w && !HONORIFIC.has(w) && !NO_NAME.has(w)).map((w) => SHORT_FOR[w] ?? w))];
/** Letters added, dropped or one vowel for another. A consonant for another makes another name ("Ramesh" / "Rakesh"). */
function distance(a: string, b: string): number {
  const vowel = (c: string) => "aeiouy".includes(c);
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) { const row = [i]; for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : vowel(a[i - 1]!) && vowel(b[j - 1]!) ? 1 : 3)); prev = row; }
  return prev[b.length]!;
}
/** The same word, one or two initials ("AK" for Ayan), its beginning, or another spelling ("Mohapatra" / "Mohapathra"). */
function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  const n = Math.min(a.length, b.length);
  if (n <= 2) return a[0] === b[0];
  if (n >= 4 && (a.startsWith(b) || b.startsWith(a))) return true;
  const x = spelled(a), y = spelled(b);
  return x === y || (n >= 5 && distance(x, y) <= (n >= 8 ? 2 : 1) && Math.abs(x.length - y.length) + (x.length === y.length ? 1 : 0) <= 2);
}
/** Two full names that cannot be one person: no word in common, or the same first name with another surname. Names of one word prove little. */
export function namesConflict(a: string, b: string): boolean {
  const A = nameParts(a), B = nameParts(b);
  if (!A.length || !B.length) return false;
  const ja = A.join(""), jb = B.join("");
  if (ja === jb || (ja.length >= 6 && jb.startsWith(ja)) || (jb.length >= 6 && ja.startsWith(jb))) return false; // "AnandNambiar", "Rajkumar"
  const [short, long] = A.length <= B.length ? [A, B] : [B, A], used = new Set<number>();
  let hits = 0;
  for (const w of short) { const i = long.findIndex((x, k) => !used.has(k) && sameWord(w, x)); if (i >= 0) { used.add(i); hits++; } }
  if (!hits) return ja.length >= 3 && jb.length >= 3;
  return short.length >= 2 && hits < 2;
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
/** The person and company a lookup returned (Apollo's person, or the columns Clay sends). */
export function matchedIn(r: EnrichmentRecord): { name: string; company: string; domain?: string; title: string } {
  const p = obj(r.data?.raw), org = obj(p.organization);
  const domain = normalizeDomain(r.data?.companyDomain);
  return { name: [text(p.first_name), text(p.last_name)].filter(Boolean).join(" ") || text(p.full_name) || text(p.name), company: text(org.name) || text(p.organization_name) || text(p.company_name) || text(p.company), ...(domain ? { domain } : {}), title: text(r.data?.title) };
}
/** One company under two addresses: the same name before the ending (tavara.com, tavara.in), or one inside the other (mail.tavara.com). */
const sameSite = (a: string, b: string) => a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`) || (hostName(a).length >= 3 && hostName(a) === hostName(b));

function sizeRange(range: string | null | undefined): [number, number] | undefined {
  const m = /^(\d+)(?:\s*[-–]\s*(\d+)|\+)$/.exec((range ?? "").replace(/,/g, "").trim());
  return m ? [Number(m[1]), m[2] ? Number(m[2]) : Infinity] : undefined;
}
const roleWords = (t: string) => new Set(t.toLowerCase().replace(/\./g, "").replace(/\bfounder'?s\s+office\b/g, "").replace(/co-?founder/g, "founder").replace(/\bvice[\s-]+president\b/g, "vp").replace(/\bmanaging director\b/g, "md").replace(/\bchief executive(?: officer)?\b/g, "ceo").match(new RegExp(ROLE_WORD.source, "gi")) ?? []);
/** What someone is by trade says nothing against owning the business. */
const TRADE = /^(?:an?\s+)?(?:[a-z]+\s+){0,2}(?:doctor|dentist|physician|surgeon|chartered accountant|ca|cpa|lawyer|advocate|attorney|architect|entrepreneur|investor|trader|designer|consultant|freelancer|self[- ]employed)$/i;
/** One says owner or top boss, the other does not, and they share no role word. */
export function titlesConflict(a: string, b: string): boolean {
  if (!a || !b || ownerLevelTitle(a) === ownerLevelTitle(b) || TRADE.test(a.trim()) || TRADE.test(b.trim())) return false;
  const B = roleWords(b);
  return ![...roleWords(a)].some((w) => B.has(w));
}
const DOUBTED = /\b(?:looks?|seems?|appears?|likely|probably|implausibly|unusually) (?:too |very |far too )?(?:high|low|wrong|inflated|off)\b|\blow confidence\b/i;
/** The doubt is about the figure itself, not about margins, growth or the like. */
const doubted = (basis: string) => basis.split(/[;.()]\s*/).some((part) => { const m = DOUBTED.exec(part); return !!m && !/\b(?:margins?|growth|valuation|headcount|employees?|profits?)\b/i.test(part.slice(0, m.index)); });
const ESTIMATE = /\bestimat|\bzoominfo\b|\brocketreach\b|\bdatanyze\b|\bgrowjo\b|\bowler\b|\bapollo\b|\bconflict|\bnot confirmed\b|\bunconfirmed\b|\buncertain\b|\bthird[- ]party\b/i;

/** What is wrong with each value. A field that is not in the answer has no problem. */
export function fillProblems(fill: LeadPushFill, x: FillContext): Partial<Record<FillKey, FillProblem>> {
  const out: Partial<Record<FillKey, FillProblem>> = {};
  const set = (k: FillKey, reason: FillReason, contradicted: boolean, note: string) => { if (fill[k] !== undefined && !out[k]) out[k] = { reason, contradicted, note }; };
  const lead = x.lead, c = x.data?.company, t = x.data?.details ?? undefined, confirmed = text(x.data?.poc.confirmedTitle);
  const leadName = [lead?.firstName, lead?.lastName].filter(Boolean).join(" ");
  const own = lead ? companyDomainOf(lead, x.freeMailDomains) : undefined;
  const found = normalizeDomain(c?.website ?? undefined), sites = [own, found && !isPlatformDomain(found) ? found : undefined].filter((s): s is string => !!s); // a directory page is not the company's site

  // ---- the company behind the size and the revenue
  if (lead && isPlaceholderCompany(lead, x.freeMailDomains, sites[0])) for (const k of ["annualRevenue", "employeeCount"] as const) set(k, "placeholder_company", true, `the lead typed no real company ("${lead.company?.trim() || own || ""}")`);

  // ---- each value next to the lookup it came from
  const done = x.enrichments.filter((r) => r.status === "done" && r.data);
  const holders = (k: FillKey): EnrichmentRecord[] => {
    const v = fill[k];
    if (v === undefined || k === "annualRevenue") return [];
    const same = (y: unknown) => (typeof v === "number" ? typeof y === "number" && Math.round(y) === v : text(y).toLowerCase() === v.trim().toLowerCase());
    return done.filter((r) => (k === "secondaryEmail" ? same(r.data!.personalEmail) || same(r.data!.email) : same(r.data![k])));
  };
  const plain = (s: string | null | undefined) => (s ?? "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const companies = [lead?.company, x.data?.apolloCompany?.name, x.data?.verification?.registry?.legalName].filter((n): n is string => !!n?.trim());
  const against = (k: FillKey, r: EnrichmentRecord): FillProblem | undefined => {
    const m = matchedIn(r), atTheirs = !!m.domain && sites.some((s) => sameSite(s, m.domain!));
    // The size belongs to the company: someone else who works there gives it just as well.
    if (!(k === "employeeCount" && atTheirs) && leadName && m.name && namesConflict(leadName, m.name)) return { reason: "other_person", contradicted: true, note: `the lookup returned ${m.name}` };
    const sameName = !!m.company && companies.some((n) => companyNamesMatch(n, m.company) || (!!plain(n) && plain(n) === plain(m.company)));
    // The person may be the right one with a second job: their size and title there are wrong for this lead, their profile is only not proven.
    if (m.domain && sites.length && !atTheirs && !sameName) return { reason: "other_company", contradicted: k === "employeeCount" || k === "title", note: `the lookup's company is ${m.company || m.domain}${m.company ? ` (${m.domain})` : ""}, not ${sites[0]}` };
    if (!m.domain && m.company && companyNamesMatch(m.company, m.company) && companies.some((n) => companyNamesMatch(n, n)) && !sameName && !sites.some((s) => nameOnSite(m.company, s))) return { reason: "other_company", contradicted: false, note: `the lookup's company is ${m.company}` };
    if (k !== "employeeCount" && titlesConflict(m.title, confirmed)) return { reason: "title_conflict", contradicted: k === "title", note: `the lookup says "${m.title}", our research says "${confirmed}"` };
    return undefined;
  };
  for (const k of ["title", "linkedinUrl", "secondaryEmail", "employeeCount"] as const) {
    if (k === "title" && confirmed && text(fill.title).toLowerCase() === confirmed.toLowerCase()) continue; // our research says the same
    const said = holders(k).map((r) => against(k, r));
    if (said.length && said.every((p) => p)) set(k, said[0]!.reason, said[0]!.contradicted, said[0]!.note); // one lookup of the right person is enough
  }
  if (typeof fill.title === "string") {
    if (!cleanTitle(fill.title)) set("title", "title_note", true, "a research note, not a title");
    if (titlesConflict(fill.title, confirmed)) set("title", "title_conflict", true, `our research says "${confirmed}"`);
  }

  // ---- size and revenue
  const n = fill.employeeCount, range = sizeRange(c?.employeeRange);
  if (n !== undefined) {
    if (!range) set("employeeCount", "no_size", false, "our research has no company size to compare with");
    else if (n < range[0] || n > range[1]) set("employeeCount", "size_conflict", n * 2 < range[0] || n > range[1] * 2, `our research says ${c?.employeeRange}`);
  }
  const rev = fill.annualRevenue, basis = text(t?.revenueRange);
  if (rev !== undefined) {
    if (rev < MIN_REVENUE) set("annualRevenue", "revenue_misread", true, "far too small for a yearly revenue");
    if (doubted(basis)) set("annualRevenue", "revenue_doubted", true, `our research doubts it: ${basis.slice(0, 160)}`);
    if (ESTIMATE.test(basis) || (t && t.revenueBasis !== "stated")) set("annualRevenue", "revenue_estimate", false, `an estimate: ${basis.slice(0, 160)}`);
  }
  // The company found may be someone else's: the lead's own company name is not on it anywhere (a name of generic words only, "SK Traders", proves nothing).
  if (lead?.company?.trim() && companyNamesMatch(lead.company, lead.company) && x.data && !contactTiedToCompany(lead, x.data, own, x.freeMailDomains)) for (const k of ["annualRevenue", "employeeCount"] as const) set(k, "other_company", false, `"${lead.company.trim()}" is not named by ${sites[0] ?? "the company found"}`);
  return out;
}
