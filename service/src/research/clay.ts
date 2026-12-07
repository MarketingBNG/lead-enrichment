/**
 * Clay's search as a free title and company source (7 Dec 2026). A held lead is looked up once (clayCheckedAt): the contact by
 * name at the lead's company (its own work domain, else the website research confirmed, else the company name), and the company
 * record at that domain. Searches spend no credits but count against the plan's result quota, which every run reports; the
 * lookups stop when it runs low (CLAY_MIN_QUOTA) and after CLAY_DAILY_LEADS leads a day. Never throws: research must not fail
 * because Clay did.
 *
 * The matching is strict. It comes from the same search run by hand over the 1,059 searchable held leads on 7 Dec 2026, where
 * loose rules attached unrelated companies:
 * - The person: same first name and last name, at the lead's company (the same domain, or the same company name). A company
 *   name typed as the person's name ("Aspirox Pvt. Ltd.") is never a person match.
 * - The company record at the domain counts when the person was found there, when it has the lead's company name, or when the
 *   lead's own work domain is named like it (strivien.com / Strivien Technologies). Free mail and its typos (gamil.com,
 *   gmil.com), placeholders (123.com, email.com), schools and alumni forwarding are never the lead's domain.
 * - By company name (Gmail leads): only one company may match ("amazon" gave Amazon, Amazon Seller, Amazon Virtual Assistant...;
 *   only the one with exactly the lead's name counts), and a placeholder name ("Multiple Organizations") never does.
 * The title releases a lead only when it is clearly a decision maker's (core/gate.ts): "Manager" or "Test Specialist" does not.
 */
import type { Deps } from "../deps.js";
import type { ClayCompany, ClayPerson, ClayQuota } from "../ports/clay.js";
import { ClayQuotaError, ClayRejectedError } from "../ports/clay.js";
import type { ResearchData } from "../schemas/research.js";
import { isFreeMail, isPlatformDomain } from "../core/gate.js";
import { normalizeDomain } from "../core/normalize.js";
import { nameSearchable, sameNamedCompany, samePerson } from "./contacts.js";

/** Hold reasons a Clay title or company record cannot change: no lookup for them. */
const HARD_HOLDS = new Set(["off_service", "duplicate_lead", "junk_lead", "manager_rejected", "fact_check_failed", "company_inactive", "insufficient_data", "job_seeker", "no_contact"]);
export function clayWorthAsking(reasons: string[]): boolean {
  return reasons.length > 0 && !reasons.some((r) => HARD_HOLDS.has(r));
}

const LEGAL_IN_NAME = /\b(pvt|private|ltd|limited|llp|inc|llc|solutions|technologies|enterprises?)\b/i;
// Also free mail the app's list lacks, seen in the 7 Dec run: rocketmail.com (Yahoo), gmil.com.
const NOT_COMPANY = /^(noways?|example|test|abc|xyz|none|na|nil|null|asdf|fake|email|mail|rocketmail|gmil|\d+\w*)\./i;
const SCHOOL_OR_RELAY = /(^|\.)(edu|ac)(\.[a-z]{2})?$|\.edu\.|alumni|privaterelay/i;
const PLACEHOLDER_COMPANY = /^(multiple|various|several|many)\b/i;
const KEY_SKIP = new Set("pvt private ltd limited llp inc llc corp co company and the of enterprises enterprise solutions services technologies technology tech group india international global consultancy consultants consulting industries traders trading business studio".split(" "));

const alnum = (s: string | null | undefined) => String(s ?? "").toLowerCase().replace(/\b(the|pvt|private|ltd|limited|llp|inc|llc|co|company)\b|[^a-z0-9]/g, "");
const sameSite = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && (a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`));
/** Safe inside a Clay query string, and short (a 300-letter "name" is not one). */
const q = (s: string, max = 60) => s.replace(/["\\]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

/** Not a company's own domain: free mail and its typos (app config), placeholders, schools, alumni forwarding, Apple's relay. */
export function notCompanyDomain(deps: Pick<Deps, "config">, domain: string): boolean {
  const d = domain.toLowerCase();
  return isFreeMail(`x@${d}`, deps.config.enrichment.gate.freeMailDomains) || NOT_COMPANY.test(d) || SCHOOL_OR_RELAY.test(d) || isPlatformDomain(d);
}
/** The company's name is the domain's name (strivien.com / Strivien Technologies), 5+ letters, and not just the person's own name. */
export function domainNamedLike(domain: string, companyName: string, pocName: string): boolean {
  const label = domain.replace(/^www\./, "").split(".")[0]!.replace(/[^a-z0-9]/gi, "").toLowerCase(), n = alnum(companyName);
  const p = pocName.toLowerCase().split(/\s+/).map((w) => w.replace(/[^a-z]/g, ""));
  if (label.length < 5 || p.includes(label) || p.join("") === label) return false;
  return n === label || n.startsWith(label) || (n.length >= 5 && label.startsWith(n));
}
/** The longest distinctive word of the company name (not a legal or generic word), 4+ letters. */
export function companyKeyword(company: string | null | undefined): string | undefined {
  return q(company ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !KEY_SKIP.has(w)).sort((a, b) => b.length - a.length)[0];
}

export type ClayTarget = { kind: "domain"; domain: string; own: boolean } | { kind: "name"; keyword: string };
/** Where to look the person up: the lead's own work domain, else the website research confirmed, else the company name. */
export function clayTarget(deps: Pick<Deps, "config">, lead: { company?: string | null }, companyDomain: string | undefined, data: ResearchData, pocName: string): ClayTarget | null {
  if (companyDomain && !notCompanyDomain(deps, companyDomain)) return { kind: "domain", domain: companyDomain.toLowerCase(), own: true };
  const site = normalizeDomain(data.company.website ?? undefined);
  if (site && !notCompanyDomain(deps, site) && data.company.found && data.company.identityMatch !== "mismatch") return { kind: "domain", domain: site.toLowerCase(), own: false };
  const keyword = nameSearchable(lead.company, pocName) && !PLACEHOLDER_COMPANY.test(lead.company!.trim()) ? companyKeyword(lead.company) : undefined;
  return keyword ? { kind: "name", keyword } : null;
}

/** The people query: the person's first and last name, with a current job at the target (Clay returns titles only for matched jobs). */
export function clayPeopleQuery(pocName: string, t: ClayTarget): string | null {
  const w = q(pocName, 120).split(" ").filter((x) => x.replace(/\W/g, "").length >= 2).map((x) => x.slice(0, 40));
  if (w.length < 2) return null;
  const job = t.kind === "domain" ? `company.domain = "${q(t.domain, 120)}"` : `company_name contains "${q(t.keyword, 40)}"`;
  return `select from people where full_name contains "${w[0]}" and full_name contains "${w[w.length - 1]}" and experiences.any(is_current = true and ${job})`;
}

/** The lead's contact among Clay's people: same person, current job at the lead's company. null when none, or two companies. */
export function pickClayPerson(people: ClayPerson[], pocName: string, leadCompany: string | null | undefined, t: ClayTarget): { title: string; company: string | null; companyDomain: string | null; linkedinUrl: string | null } | null {
  if (LEGAL_IN_NAME.test(pocName)) return null;
  const hits: Array<{ title: string; company: string | null; companyDomain: string | null; linkedinUrl: string | null }> = [];
  for (const p of people) {
    const parts = (p.name ?? "").split(/\s+/).filter(Boolean);
    if (!samePerson(pocName, p.firstName ?? parts[0], p.lastName ?? parts[parts.length - 1])) continue;
    const job = p.experiences.find((e) => e.isCurrent && !!e.title && (t.kind === "domain" ? sameSite(e.companyDomain, t.domain) || sameNamedCompany(leadCompany, e.company) : sameNamedCompany(leadCompany, e.company)));
    if (job) hits.push({ title: job.title!, company: job.company, companyDomain: job.companyDomain, linkedinUrl: p.linkedinUrl });
  }
  const companies = [...new Set(hits.map((h) => alnum(h.company)))];
  const pick = companies.length <= 1 ? hits : hits.filter((h) => alnum(h.company) === alnum(leadCompany));
  if (!pick.length || new Set(pick.map((h) => alnum(h.company))).size !== 1) return null;
  // Two people of the same name at one company (two "Amit Kumar"s at a big firm): we cannot tell which is the lead.
  const profiles = new Set(pick.map((h) => h.linkedinUrl ?? `title:${h.title.toLowerCase()}`));
  return profiles.size === 1 ? pick[0]! : null;
}

/** The company record at the domain is the lead's company. */
export function clayCompanyCounts(c: ClayCompany, t: Extract<ClayTarget, { kind: "domain" }>, leadCompany: string | null | undefined, pocName: string, personFound: boolean): boolean {
  if (!c.name || !sameSite(c.domain, t.domain)) return false;
  return personFound || sameNamedCompany(leadCompany, c.name) || (t.own && domainNamedLike(t.domain, c.name, pocName));
}

const QUOTA_KEY = "clay:quota";
const dayKey = (d: Date) => `clay:lookups:${d.toISOString().slice(0, 10)}`;
let queue: Promise<unknown> = Promise.resolve();

/** Room left: today's lookups under CLAY_DAILY_LEADS and the plan's results above CLAY_MIN_QUOTA (until the period resets). */
export async function clayRoom(deps: Pick<Deps, "stores" | "env" | "clock">): Promise<boolean> {
  const daily = deps.env.CLAY_DAILY_LEADS ?? 200;
  if (daily <= 0) return false;
  try {
    if ((Number(await deps.stores.kv.get(dayKey(deps.clock.now()))) || 0) >= daily) return false;
    const raw = await deps.stores.kv.get(QUOTA_KEY);
    if (raw) {
      const qt = JSON.parse(raw) as ClayQuota & { at?: string };
      // Low until the period resets; with no reset date known, for a day after Clay last reported it.
      const reset = qt.resetsAt ? Date.parse(qt.resetsAt) : NaN;
      const until = Number.isFinite(reset) ? reset : (qt.at ? Date.parse(qt.at) : 0) + 86_400_000;
      if (qt.remaining < (deps.env.CLAY_MIN_QUOTA ?? 50) && deps.clock.now().getTime() < until) return false;
    }
    return true;
  } catch { return false; }
}

/**
 * Looks the contact and the company up in Clay once (clayCheckedAt) and stores what matches. Returns the data unchanged when
 * Clay is not set up, there is no room (daily cap, quota), the lead cannot be searched, or Clay failed (tried again next time).
 */
export async function applyClayFacts(deps: Deps, lead: { company?: string | null }, companyDomain: string | undefined, data: ResearchData, pocName: string): Promise<ResearchData> {
  const clay = deps.claySearch;
  // Looked up already, or a Clay title loaded from outside (POST /research/import): no second search.
  if (!clay || data.clayCheckedAt || data.clayPoc) return data;
  const t = clayTarget(deps, lead, companyDomain, data, pocName);
  const query = t ? clayPeopleQuery(pocName, t) : null;
  // Nothing to search with (a one-word name, a Gmail address and no company): checked, so the daily step does not pick it again.
  if (!t || !query) return { ...data, clayCheckedAt: deps.clock.now().toISOString() };
  const run = queue.then(async (): Promise<ResearchData> => {
    if (!(await clayRoom(deps))) return data;
    const now = deps.clock.now();
    const at = now.toISOString();
    const saveQuota = async (qt: ClayQuota | null) => { if (qt) await deps.stores.kv.set(QUOTA_KEY, JSON.stringify({ ...qt, at })).catch(() => undefined); };
    const countLookup = async () => { const k = dayKey(now); await deps.stores.kv.set(k, String((Number(await deps.stores.kv.get(k).catch(() => null)) || 0) + 1)).catch(() => undefined); };
    let people: ClayPerson[], companies: ClayCompany[] = [];
    try {
      const p = await clay.people(query, t.kind === "domain" ? 3 : 5);
      people = p.people; await saveQuota(p.quota);
      if (t.kind === "domain") {
        const c = await clay.companies(`select from companies where domain = "${q(t.domain, 120)}"`, 1);
        companies = c.companies; await saveQuota(c.quota);
      }
    } catch (err) {
      if (err instanceof ClayQuotaError) await saveQuota({ limit: 0, used: 0, remaining: 0, resetsAt: new Date(now.getTime() + 86_400_000).toISOString() });
      deps.log.warn({ err: String(err) }, "clay search failed; continuing without it");
      // Clay refused this lead's query: asking again will not help. Checked (nothing found) and counted, so it is not picked
      // first every day. Anything else (busy, down, a bad key, quota) is tried again later.
      if (err instanceof ClayRejectedError) { await countLookup(); return { ...data, clayCheckedAt: at }; }
      return data;
    }
    await countLookup();
    const person = pickClayPerson(people, pocName, lead.company, t);
    let company: { name: string; size: string | null; employees: number | null; country: string | null; industry: string | null; linkedin: string | null; at: string } | null = null;
    if (t.kind === "domain") {
      const c = companies.find((x) => clayCompanyCounts(x, t, lead.company, pocName, !!person));
      if (c) company = { name: c.name!, size: c.size?.replace(/\s*employees?$/i, "") ?? null, employees: null, country: c.country, industry: c.industry, linkedin: c.linkedinUrl, at };
    }
    if (!company && person?.company) company = { name: person.company, size: null, employees: null, country: null, industry: null, linkedin: null, at };
    deps.log.info({ target: t.kind, person: !!person, company: !!company }, "clay lookup");
    return { ...data, clayCheckedAt: at,
      ...(person ? { clayPoc: { title: person.title, company: person.company, linkedinUrl: person.linkedinUrl, at } } : {}),
      ...(company ? { clayCompany: company } : {}) };
  });
  queue = run.catch(() => undefined);
  return run.catch(() => data);
}
