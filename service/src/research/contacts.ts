/**
 * Decision makers at a lead's company.
 *   find:   Claude's web contacts + Apollo People Search (FREE: no credits, no emails/phones), merged and ranked.
 *   reveal: Apollo People Enrichment for one chosen person (1 Apollo credit, on-demand cap). Stored in kv; Zoho untouched.
 */
import type { Deps } from "../deps.js";
import type { ApolloPersonHit, ApolloRevealed } from "../ports/index.js";
import type { DecisionMakerContact, ResearchData, ResearchLlmData } from "../schemas/research.js";
import type { DecisionMakerConfig } from "../config/schema.js";
import { classifyTitle, isFreeMail, isJunkCompany, isPlatformDomain, sameCompanyName } from "../core/gate.js";
import { normalizeDomain } from "../core/normalize.js";
import { utcDay } from "../enrichment/orchestrator.js";

const RANK: Record<DecisionMakerContact["decisionMaker"], number> = { yes: 0, likely: 1, unknown: 2, unlikely: 3 };
const norm = (s: string | undefined) => (s ?? "").toLowerCase().replace(/[*.]/g, "").replace(/[^a-z ]/g, " ").trim().split(/\s+/).filter(Boolean);

/** First name + first letter of the last name (Apollo masks last names, e.g. "Pi***e"). */
export function personKey(name: string): string {
  const parts = norm(name);
  if (!parts.length) return "";
  // Consonant skeleton of the first name tolerates transliteration (Bharti / Bharati, Jigisha / Jigeesha).
  const first = parts[0]!;
  const skeleton = first[0] + first.slice(1).replace(/[aeiouy]/g, "").replace(/(.)\1+/g, "$1");
  return `${skeleton}|${(parts.length > 1 ? parts[parts.length - 1]! : "")[0] ?? ""}`;
}

function titleVerdict(title: string | undefined, cfg: DecisionMakerConfig): DecisionMakerContact["decisionMaker"] {
  const c = classifyTitle(title, cfg);
  return c === "decision_maker" ? "yes" : c === "influencer" ? "likely" : c === "not_decision_maker" ? "unlikely" : "unknown";
}

export function mergeDecisionMakers(
  web: ResearchLlmData["contacts"], apollo: ApolloPersonHit[], pocName: string, cfg: DecisionMakerConfig,
): DecisionMakerContact[] {
  const poc = personKey(pocName);
  const out = new Map<string, DecisionMakerContact>();
  for (const c of web) {
    const k = personKey(c.name);
    if (!k || k === poc || out.has(k)) continue;
    out.set(k, { name: c.name, title: c.title, decisionMaker: c.decisionMaker, source: "web", linkedinUrl: c.linkedinUrl, evidence: c.evidence, sourceUrl: c.sourceUrl });
  }
  for (const h of apollo) {
    const name = [h.firstName, h.lastName].filter(Boolean).join(" ");
    const k = personKey(name);
    if (!k || k === poc) continue;
    const extra = { apolloId: h.apolloId, ...(h.hasEmail !== undefined ? { hasEmail: h.hasEmail } : {}), ...(h.hasDirectPhone !== undefined ? { hasDirectPhone: h.hasDirectPhone } : {}) };
    const cur = out.get(k);
    if (cur) {
      out.set(k, { ...cur, ...extra, source: cur.source === "web" ? "both" : cur.source, title: cur.title ?? h.title ?? null, linkedinUrl: cur.linkedinUrl ?? h.linkedinUrl ?? null });
    } else {
      out.set(k, { name, title: h.title ?? null, decisionMaker: titleVerdict(h.title, cfg), source: "apollo", linkedinUrl: h.linkedinUrl ?? null, ...extra });
    }
  }
  const sourceRank = { both: 0, web: 1, apollo: 2 } as const;
  return [...out.values()].sort((a, b) => RANK[a.decisionMaker] - RANK[b.decisionMaker] || sourceRank[a.source] - sourceRank[b.source]).slice(0, 12);
}

/** Free Apollo search; never throws (research must not fail because Apollo did). */
/** The lead's own contact among the free Apollo search hits (names may be partly masked by Apollo). */
export function findPocHit(hits: ApolloPersonHit[], pocName: string): ApolloPersonHit | undefined {
  const k = personKey(pocName);
  return k ? hits.find((h) => personKey([h.firstName, h.lastName].filter(Boolean).join(" ")) === k) : undefined;
}

/**
 * Everything Apollo's FREE search adds to one lead's research (no credits, no AI):
 *   - decision makers at the company's website (the lead's own, else the one research found),
 *   - the contact's own Apollo title: by name at that website, else by LinkedIn profile when Apollo's employer is this company,
 *   - the company name Apollo has at that website,
 *   - a platform address (indiamart.com, facebook.com...) returned as the "website" is dropped.
 */
export async function applyApolloFacts(
  deps: Deps, lead: { company?: string | null; email?: string | null; linkedinUrl?: string | null }, companyDomain: string | undefined,
  data: ResearchData, web: ResearchLlmData["contacts"], pocName: string,
): Promise<ResearchData> {
  const cfg = deps.config;
  const site = normalizeDomain(data.company.website ?? undefined);
  const platform = !!site && isPlatformDomain(site);
  const siteOk = !!site && !platform && !isFreeMail(`x@${site}`, cfg.enrichment.gate.freeMailDomains) && data.company.found && data.company.identityMatch !== "mismatch";
  const domain = companyDomain ?? (siteOk ? site : undefined);
  // A failed lookup (Apollo busy / rate limited) is not "Apollo has nothing": apolloFactsOk stays false so the free refresh tries again.
  let failed = false;
  const hits = await apolloDecisionMakers(deps, domain, () => { failed = true; });
  let out: ResearchData = { ...data, apolloFactsAt: deps.clock.now().toISOString(),
    decisionMakers: cfg.enrichment.research.findDecisionMakers.enabled ? mergeDecisionMakers(web, hits, pocName, cfg.icp.decisionMaker) : [] };
  if (platform) out = { ...out, company: { ...out.company, website: null } };
  const org = hits.map((h) => h.orgName).find(Boolean);
  if (org) out = { ...out, apolloCompany: { name: org, people: hits.length } };
  let pocHit = findPocHit(hits, pocName);
  const url = lead.linkedinUrl?.trim() || data.poc.linkedinUrl?.trim();
  if (!pocHit && url && deps.apollo.searchPersonByLinkedin) {
    try {
      const h = await deps.apollo.searchPersonByLinkedin(url);
      // Only when it is the same person at the same employer: a senior title at another firm says nothing about this lead.
      const sameOrg = !!h && ((!!h.orgDomain && !!domain && (h.orgDomain === domain || h.orgDomain.endsWith(`.${domain}`) || domain.endsWith(`.${h.orgDomain}`))) || sameCompanyName(h.orgName, lead.company) || sameCompanyName(h.orgName, org));
      if (h && sameOrg && personKey([h.firstName, h.lastName].filter(Boolean).join(" ")) === personKey(pocName)) pocHit = h;
    } catch (err) {
      failed = true;
      deps.log.warn({ err: String(err) }, "apollo linkedin lookup failed; continuing without it");
    }
  }
  // No company domain to search (Gmail lead) or the person is not listed under it: search by their name and company name.
  // Only the same person (first name, last initial) at an employer with the lead's company name counts (Anjali Raikwar,
  // Co-Founder of Finearray & co., 6 Dec 2026: held as "company not found").
  if (!pocHit && deps.apollo.searchPersonByName && nameSearchable(lead.company, pocName)) {
    try {
      const hits = await deps.apollo.searchPersonByName({ name: pocName, company: lead.company!.trim() });
      // Strict, unlike a hit at the lead's own domain: one shared word ("business" / Orange Business) or a last initial is not enough.
      const h = hits.find((x) => sameNamedCompany(lead.company, x.orgName) && samePerson(pocName, x.firstName, x.lastName));
      if (h) {
        pocHit = h;
        if (!out.apolloCompany && h.orgName) out = { ...out, apolloCompany: { name: h.orgName, people: 1 } };
      }
      out = { ...out, apolloNameSearchedAt: deps.clock.now().toISOString(), apolloNameSearchVersion: NAME_SEARCH_VERSION };
    } catch (err) {
      failed = true;
      deps.log.warn({ err: String(err) }, "apollo name search failed; continuing without it");
    }
  }
  out = { ...out, apolloFactsOk: !failed };
  if (pocHit) out ={ ...out, apolloPoc: { apolloId: pocHit.apolloId, title: pocHit.title ?? null,
    ...(pocHit.hasEmail !== undefined ? { hasEmail: pocHit.hasEmail } : {}), ...(pocHit.hasDirectPhone !== undefined ? { hasDirectPhone: pocHit.hasDirectPhone } : {}) } };
  return out;
}

/** 2: strict name and company match (6 Dec 2026). Version 1 matched on one shared company word and the last initial; its titles are redone. */
export const NAME_SEARCH_VERSION = 2;

const LEGAL_WORDS = new Set(["pvt", "private", "ltd", "limited", "llp", "llc", "inc", "co", "company", "corp", "corporation", "the", "and", "of", "india", "group"]);
const GENERIC_WORDS = new Set(["business", "self", "farmer", "digital", "marketing", "services", "service", "solutions", "solution", "enterprise", "enterprises",
  "traders", "trading", "consultancy", "consulting", "consultant", "technologies", "technology", "tech", "global", "international", "industries", "works", "store", "shop", "official", "support"]);
const words = (s: string | null | undefined) => (s ?? "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter(Boolean);
/** Apollo's employer is the lead's company: the same name once legal words go, or the lead's name (5+ letters) followed by more
 *  ("Marktine Technology" / "Marktine Technology Solutions Pvt Ltd"). A name of only generic words ("digital marketing") never matches. */
export function sameNamedCompany(leadCompany: string | null | undefined, org: string | null | undefined): boolean {
  const a = words(leadCompany).filter((w) => !LEGAL_WORDS.has(w)), b = words(org).filter((w) => !LEGAL_WORDS.has(w));
  if (!a.length || !b.length || !a.some((w) => w.length >= 3 && !GENERIC_WORDS.has(w))) return false;
  if (a.join(" ") === b.join(" ")) return true;
  return a.join("").length >= 5 && a.every((w, i) => b[i] === w);
}
/** Same first name, and the last name fits Apollo's (often masked: "Ra***r" = starts "ra", ends "r"). */
export function samePerson(pocName: string, first: string | undefined, last: string | undefined): boolean {
  const p = words(pocName);
  if (p.length < 2 || !first || !last || words(first)[0] !== p[0]) return false;
  const ln = p[p.length - 1]!, l = last.toLowerCase();
  if (l.includes("*")) {
    const pre = l.split("*")[0]!.replace(/[^a-z]/g, ""), suf = l.split("*").pop()!.replace(/[^a-z]/g, "");
    return !!pre && ln.startsWith(pre) && ln.endsWith(suf);
  }
  return words(l).pop() === ln;
}

/** A name search can only find the right person with a full name (2+ words) and a real company name (not "Self employed"). */
export function nameSearchable(company: string | null | undefined, pocName: string): boolean {
  const c = company?.trim() ?? "";
  return pocName.trim().split(/\s+/).filter((w) => w.length >= 2).length >= 2 && c.length >= 3
    && !isJunkCompany({ company: c, firstName: pocName.split(/\s+/)[0], lastName: pocName.split(/\s+/).slice(1).join(" ") });
}

export async function apolloDecisionMakers(deps: Deps, domain: string | undefined, onError?: () => void): Promise<ApolloPersonHit[]> {
  const f = deps.config.enrichment.research.findDecisionMakers;
  if (!f.enabled || !domain || !deps.apollo.searchPeople || f.maxApolloResults === 0) return [];
  try {
    return await deps.apollo.searchPeople({ domain, seniorities: f.apolloSeniorities, perPage: f.maxApolloResults });
  } catch (err) {
    onError?.();
    deps.log.warn({ domain, err: String(err) }, "apollo people search failed; continuing with web contacts only");
    return [];
  }
}

export interface RevealedContact extends ApolloRevealed { revealedAt: string; revealedBy: string }
const kvKey = (leadId: string) => `contacts:lead:${leadId}`;

export async function revealedContacts(deps: Deps, leadId: string): Promise<RevealedContact[]> {
  const raw = await deps.stores.kv.get(kvKey(leadId));
  if (!raw) return [];
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v : []; } catch { return []; }
}

export type RevealResult =
  | { status: "done"; contact: RevealedContact }
  | { status: "already_revealed"; contact: RevealedContact }
  | { status: "not_found" | "capped" | "unavailable" | "invalid" };

/** One reveal per lead at a time: a double click must not buy the same person twice, and two reveals must not overwrite each other. */
const revealLocks = new Map<string, Promise<unknown>>();
export async function revealContact(
  deps: Deps, leadId: string, q: { apolloId?: string; linkedinUrl?: string; name?: string; domain?: string }, userId: string,
): Promise<RevealResult> {
  const prev = revealLocks.get(leadId) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(() => revealContactInner(deps, leadId, q, userId));
  revealLocks.set(leadId, run);
  try { return await run; } finally { if (revealLocks.get(leadId) === run) revealLocks.delete(leadId); }
}
async function revealContactInner(
  deps: Deps, leadId: string, q: { apolloId?: string; linkedinUrl?: string; name?: string; domain?: string }, userId: string,
): Promise<RevealResult> {
  if (!deps.apollo.revealPerson) return { status: "unavailable" };
  const existing = await revealedContacts(deps, leadId);
  const prior = existing.find((c) => (q.apolloId && c.apolloId === q.apolloId) || (q.linkedinUrl && c.linkedinUrl === q.linkedinUrl));
  if (prior) return { status: "already_revealed", contact: prior };
  const parts = norm(q.name);
  const query = q.apolloId ? { apolloId: q.apolloId }
    : q.linkedinUrl ? { linkedinUrl: q.linkedinUrl }
    : parts.length >= 2 && q.domain ? { firstName: parts[0]!, lastName: parts[parts.length - 1]!, domain: q.domain } : null;
  if (!query) return { status: "invalid" };

  const day = utcDay(deps.clock.now());
  if (!(await deps.stores.enrichment.reserveCredit("apollo", day, "on_demand", deps.config.enrichment.onDemandDailyCap))) return { status: "capped" };
  let person: ApolloRevealed | null;
  try { person = await deps.apollo.revealPerson(query); }
  catch (err) { await deps.stores.enrichment.releaseCredit("apollo", day, "on_demand"); throw err; }
  if (!person || (!person.email && !person.phone && !person.linkedinUrl)) {
    await deps.stores.enrichment.releaseCredit("apollo", day, "on_demand");
    return { status: "not_found" };
  }
  const contact: RevealedContact = { ...person, revealedAt: deps.clock.now().toISOString(), revealedBy: userId };
  await deps.stores.kv.set(kvKey(leadId), JSON.stringify([...existing, contact]));
  await deps.stores.audit.append({
    record: { type: "lead", id: leadId }, action: "contact.reveal", fields: { contact: { before: null, after: contact.name } },
    source: "console", workflowVersion: deps.env.WORKFLOW_VERSION, actorType: "human", actorId: userId,
    reason: `Revealed ${contact.name}${contact.title ? ` (${contact.title})` : ""} via Apollo (1 credit)`,
  });
  return { status: "done", contact };
}
