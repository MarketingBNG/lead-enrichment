/**
 * Decision makers at a lead's company.
 *   find:   Claude's web contacts + Apollo People Search (FREE: no credits, no emails/phones), merged and ranked.
 *   reveal: Apollo People Enrichment for one chosen person (1 Apollo credit, on-demand cap). Stored in kv; Zoho untouched.
 */
import type { Deps } from "../deps.js";
import type { ApolloPersonHit, ApolloRevealed } from "../ports/index.js";
import type { DecisionMakerContact, ResearchLlmData } from "../schemas/research.js";
import type { DecisionMakerConfig } from "../config/schema.js";
import { classifyTitle } from "../core/gate.js";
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

export async function apolloDecisionMakers(deps: Deps, domain: string | undefined): Promise<ApolloPersonHit[]> {
  const f = deps.config.enrichment.research.findDecisionMakers;
  if (!f.enabled || !domain || !deps.apollo.searchPeople || f.maxApolloResults === 0) return [];
  try {
    return await deps.apollo.searchPeople({ domain, seniorities: f.apolloSeniorities, perPage: f.maxApolloResults });
  } catch (err) {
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
