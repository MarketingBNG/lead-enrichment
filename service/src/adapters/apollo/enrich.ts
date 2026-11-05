/**
 * Apollo People Enrichment (CONSUMES CREDITS).
 * Docs (checked 2026-11): https://docs.apollo.io/reference/people-enrichment
 *   POST {base}/api/v1/people/match, header x-api-key. Identifiers: email, linkedin_url, first_name+last_name
 *   with domain or organization_name. reveal_personal_emails / reveal_phone_number default false; phone reveal
 *   REQUIRES webhook_url (or poll_only) and costs ~8 credits per mobile, so it stays off here.  // VERIFY
 * Credits: 1 credit for demographics/email; 0 if no credit-consuming data is found (=> not_found, charged=false).
 * Lookup order: email, else LinkedIn URL, else name + domain/company. Nothing is written to Zoho.
 */
import type { Enricher, EnricherResult } from "../../ports/index.js";
import type { Lead } from "../../schemas/canonical.js";
import { TransientError } from "../../ports/index.js";
import { cleanDomain, hasFields, normalizeApolloPerson } from "../../enrichment/normalize.js";

export interface ApolloEnricherOptions {
  apiKey: string;
  baseUrl: string;
  fetch: typeof fetch;
  revealPersonalEmails?: boolean;
  revealPhone?: boolean;
  /** Required by Apollo when revealPhone is true. */
  phoneWebhookUrl?: string;
}

/** Builds the match parameters; null when the lead has nothing Apollo can match on. */
export function apolloMatchParams(lead: Lead): Record<string, string> | null {
  if (lead.email?.trim()) return { email: lead.email.trim() };
  if (lead.linkedinUrl?.trim()) return { linkedin_url: lead.linkedinUrl.trim() };
  const domain = cleanDomain(lead.domain);
  if (lead.lastName?.trim() && (domain || lead.company?.trim())) {
    return {
      ...(lead.firstName ? { first_name: lead.firstName.trim() } : {}),
      last_name: lead.lastName.trim(),
      ...(domain ? { domain } : { organization_name: lead.company.trim() }),
    };
  }
  return null;
}

export function createApolloEnricher(opts: ApolloEnricherOptions): Enricher {
  const base = opts.baseUrl.replace(/\/+$/, "");
  return {
    provider: "apollo",
    enabled: () => !!opts.apiKey,
    async enrich({ lead }): Promise<EnricherResult> {
      const params = apolloMatchParams(lead);
      if (!params) return { status: "not_found", charged: false };
      const revealPhone = !!opts.revealPhone && !!opts.phoneWebhookUrl;
      const body: Record<string, unknown> = {
        ...params,
        reveal_personal_emails: !!opts.revealPersonalEmails,
        reveal_phone_number: revealPhone,
        ...(revealPhone ? { webhook_url: opts.phoneWebhookUrl } : {}),
      };
      // Apollo documents these as query params; the JSON body is also accepted.  // VERIFY
      const res = await opts.fetch(`${base}/api/v1/people/match`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", "cache-control": "no-cache", "x-api-key": opts.apiKey },
        body: JSON.stringify(body),
      });
      if (res.status === 429 || res.status >= 500) {
        const ra = Number(res.headers.get("retry-after"));
        throw new TransientError(`apollo match ${res.status}`, Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined, res.status);
      }
      if (res.status === 404) return { status: "not_found", charged: false };
      if (!res.ok) throw new Error(`apollo match ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const json = (await res.json()) as Record<string, unknown>;
      const person = json.person;
      if (!person || typeof person !== "object") return { status: "not_found", charged: false };
      const conf = (person as Record<string, unknown>).match_confidence;
      const data = normalizeApolloPerson(person);
      if (conf === "none" || !hasFields(data)) return { status: "not_found", charged: false };
      return { status: "done", data };
    },
  };
}
