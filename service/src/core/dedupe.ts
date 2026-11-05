import type { EnrichedLeadInput, Lead, RecordRef } from "../schemas/canonical.js";
import type { CrmMatches, LeadPatch } from "../ports/index.js";
import { normalizeDomain, normalizeLinkedin } from "./normalize.js";

export type MatchDecision =
  | { kind: "new"; accountId?: string }
  | { kind: "update_managed"; leadId: string }
  | { kind: "adopt_legacy"; leadId: string; ownerId?: string }
  | { kind: "existing_contact"; contactId: string; accountId?: string; hasOpenOpportunity: boolean }
  | { kind: "ambiguous"; candidates: RecordRef[]; reason: string };

const eqCi = (a?: string, b?: string): boolean => !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();
const sameLinkedin = (a?: string, b?: string): boolean => !!a && !!b && normalizeLinkedin(a) === normalizeLinkedin(b);

function isStrong(input: EnrichedLeadInput, rec: { email?: string; linkedinUrl?: string }): boolean {
  return eqCi(input.person.email, rec.email) || sameLinkedin(input.person.linkedinUrl, rec.linkedinUrl);
}

function dedupeById<T extends { id: string }>(xs: T[]): T[] {
  const seen = new Set<string>();
  return xs.filter((x) => (seen.has(x.id) ? false : (seen.add(x.id), true)));
}

/**
 * Classify CRM matches for a NORMALIZED enriched lead. Pure; it only decides,
 * it never overwrites. Strong = exact email or exact LinkedIn. Weak = same last
 * name at the same domain.
 */
export function classifyMatch(input: EnrichedLeadInput, matches: CrmMatches, openOppAccountIds: Set<string>): MatchDecision {
  const domain = normalizeDomain(input.company.domain);
  const strongContacts = dedupeById(matches.contacts.filter((c) => isStrong(input, c)));
  const strongLeads = dedupeById(matches.leads.filter((l) => isStrong(input, l)));

  if (strongContacts.length > 1) {
    return {
      kind: "ambiguous",
      candidates: [...strongContacts.map((c) => ({ type: "contact" as const, id: c.id })), ...strongLeads.map((l) => ({ type: "lead" as const, id: l.id }))],
      reason: "multiple_strong_contact_matches",
    };
  }
  if (strongContacts.length === 1) {
    const c = strongContacts[0]!;
    return {
      kind: "existing_contact",
      contactId: c.id,
      ...(c.accountId ? { accountId: c.accountId } : {}),
      hasOpenOpportunity: !!c.accountId && openOppAccountIds.has(c.accountId),
    };
  }
  if (strongLeads.length > 1) {
    return { kind: "ambiguous", candidates: strongLeads.map((l) => ({ type: "lead" as const, id: l.id })), reason: "multiple_strong_lead_matches" };
  }
  if (strongLeads.length === 1) {
    const l = strongLeads[0]!;
    if (l.salesOsManaged) return { kind: "update_managed", leadId: l.id };
    return { kind: "adopt_legacy", leadId: l.id, ...(l.ownerId ? { ownerId: l.ownerId } : {}) };
  }

  const isWeak = (rec: { lastName?: string; email?: string; domain?: string }): boolean => {
    if (!domain || !eqCi(rec.lastName, input.person.lastName)) return false;
    const recDomain = normalizeDomain(rec.domain) ?? normalizeDomain(rec.email?.split("@")[1]);
    return recDomain === domain;
  };
  const weak: RecordRef[] = [
    ...dedupeById(matches.leads.filter(isWeak)).map((l) => ({ type: "lead" as const, id: l.id })),
    ...dedupeById(matches.contacts.filter(isWeak)).map((c) => ({ type: "contact" as const, id: c.id })),
  ];
  if (weak.length > 0) return { kind: "ambiguous", candidates: weak, reason: "weak_name_domain_match" };

  const acct = domain ? matches.accounts.find((a) => normalizeDomain(a.domain) === domain) : undefined;
  return acct ? { kind: "new", accountId: acct.id } : { kind: "new" };
}

const PROTECTED: ReadonlySet<string> = new Set(["id", "ownerId", "status", "legacyStatus"]);
const isBlank = (v: unknown): boolean => v === undefined || v === null || (typeof v === "string" && v.trim() === "");

/** Policy D13: copy only fields that are blank on the existing lead; never touch owner or status. */
export function fillBlanksPatch(existing: Lead, incoming: Partial<Lead>): LeadPatch {
  const patch: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(incoming)) {
    if (PROTECTED.has(k) || isBlank(v)) continue;
    if (isBlank((existing as Record<string, unknown>)[k])) patch[k] = v;
  }
  return patch as LeadPatch;
}
