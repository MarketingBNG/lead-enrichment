/**
 * Fills a missing company on a lead before the gate looks at it (in memory only; Zoho is never written):
 *   1. from the job title: "Head of Sales at Shalby Home Care" / "CFO @ Acme"
 *   2. from the LinkedIn profile: Apollo's FREE people search by profile URL gives the current employer
 * Without this, a lead with only a LinkedIn profile or "X at Company" title is held as "no company or domain".
 * The LinkedIn answer is cached in kv per lead, so a lead costs at most one free search.
 */
import type { Deps } from "../deps.js";
import type { ApolloPort, ListedLead } from "../ports/index.js";
import type { Lead } from "../schemas/canonical.js";
import { loadFreeFacts, withFreeFacts } from "../services/free-facts.js";

const TITLE_AT = /\s(?:at|@)\s+([A-Za-z0-9][\w&.,'()\- ]{1,60}?)\s*$/i;
const NOT_A_COMPANY = /^(home|work|present|self|freelance|self[\s-]*employed|n\/?a|none)$/i;

/** "Head of Sales at Shalby Home Care" -> "Shalby Home Care"; undefined when the title names no employer. */
export function companyFromTitle(title: string | undefined | null): string | undefined {
  const m = TITLE_AT.exec((title ?? "").trim());
  const c = m?.[1]?.trim();
  return c && !NOT_A_COMPANY.test(c) ? c : undefined;
}

type AnyLead = Lead | ListedLead;
interface Found { company?: string; domain?: string; title?: string; source: "title" | "linkedin" }

export async function withInferredCompany<T extends AnyLead>(deps: Pick<Deps, "stores" | "log"> & { apollo?: Partial<ApolloPort> }, lead: T): Promise<T> {
  // Free Apollo / Clay facts loaded from outside fill a blank title or company first (Zoho values always win).
  lead = withFreeFacts(lead, (await loadFreeFacts(deps).catch(() => ({} as Record<string, never>)))[lead.id]);
  if (lead.company?.trim() || lead.domain?.trim()) return lead;
  const fromTitle = companyFromTitle(lead.title);
  if (fromTitle) return { ...lead, company: fromTitle };
  const url = (lead as { linkedinUrl?: string }).linkedinUrl?.trim();
  if (!url || !deps.apollo?.searchPersonByLinkedin) return lead;
  const key = `identity:linkedin:${lead.id}`;
  let found: Found | null = null;
  const cached = await deps.stores.kv.get(key).catch(() => null);
  if (cached) {
    try { found = JSON.parse(cached) as Found | null; } catch { found = null; }
  } else {
    try {
      const hit = await deps.apollo.searchPersonByLinkedin!(url);
      found = hit && (hit.orgName || hit.orgDomain)
        ? { source: "linkedin", ...(hit.orgName ? { company: hit.orgName } : {}), ...(hit.orgDomain ? { domain: hit.orgDomain } : {}), ...(hit.title ? { title: hit.title } : {}) }
        : null;
      await deps.stores.kv.set(key, JSON.stringify(found)).catch(() => undefined);
    } catch (err) {
      deps.log.warn({ leadId: lead.id, err: err instanceof Error ? err.message : String(err) }, "apollo linkedin lookup failed");
      return lead;
    }
  }
  if (!found) return lead;
  return { ...lead, ...(found.company ? { company: found.company } : {}), ...(found.domain ? { domain: found.domain } : {}),
    ...(!lead.title?.trim() && found.title ? { title: found.title } : {}) };
}
