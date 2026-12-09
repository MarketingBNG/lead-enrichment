/**
 * Apollo pull adapter.
 * Docs: https://docs.apollo.io/reference/people-api-search  (POST /api/v1/mixed_people/api_search)
 *       https://docs.apollo.io/reference/search-for-contacts (POST /api/v1/contacts/search, for saved lists/labels)
 * Auth: header "x-api-key". // VERIFY
 *
 * CREDITS: People API Search does NOT reveal emails or phone numbers and (per Apollo docs) does not
 * consume credits. This search-pull adapter (off by default: enrichment.apollo.searchPullEnabled) never calls
 * /people/match (credit-consuming enrichment lives in ./enrich.ts behind daily caps) or bulk_match and never sets
 * reveal_personal_emails / reveal_phone_number. Email/phone reveal is out of scope unless a future
 * explicit `revealEmails` option is added and documented (see docs/apollo-setup.md).
 */
import type { ApolloPersonHit, ApolloPort, ApolloRevealed, Clock, LeadSourceBatch } from "../../ports/index.js";
import { TransientError } from "../../ports/index.js";
import { mapApolloPerson } from "./mapper.js";

export interface ApolloQuery {
  /** Apollo contact label (list) id; switches to the contacts search endpoint. */
  listId?: string;
  /** Saved-search filters as a raw JSON object merged into the request body. */
  savedSearch?: Record<string, unknown>;
  personTitles?: string[];
  organizationLocations?: string[];
  perPage?: number;
}
export interface ApolloOptions {
  apiKey: string;
  baseUrl: string;
  fetch: typeof fetch;
  clock: Clock;
  query: ApolloQuery;
  /** revealPerson: also reveal personal emails (still 1 credit). */
  revealPersonalEmails?: boolean;
}

type Raw = Record<string, unknown>;
const s_ = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);
/** A search hit's current employer: name and bare domain (from primary_domain or website_url). */
function orgOf(raw: Raw): { name?: string; domain?: string } {
  const o = (raw.organization && typeof raw.organization === "object" ? raw.organization : {}) as Raw;
  const site = s_(o.primary_domain) ?? s_(o.website_url);
  const domain = site?.toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/^www\./, "").split(/[/?#]/)[0];
  const name = s_(o.name) ?? s_(raw.organization_name);
  return { ...(name ? { name } : {}), ...(domain ? { domain } : {}) };
}

export function createApollo(opts: ApolloOptions): ApolloPort {
  const base = opts.baseUrl.replace(/\/+$/, "");
  const perPage = Math.min(Math.max(opts.query.perPage ?? 100, 1), 100);
  const post = async (path: string, body: unknown): Promise<Response> => {
    const res = await opts.fetch(base + path, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", "cache-control": "no-cache", "x-api-key": opts.apiKey },
      body: JSON.stringify(body),
    });
    if (res.status === 429 || res.status >= 500) {
      const ra = Number(res.headers.get("retry-after"));
      throw new TransientError(`apollo ${res.status}`, Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined, res.status);
    }
    return res;
  };
  return {
    async searchPeople(q): Promise<ApolloPersonHit[]> {
      // FREE: People API Search never reveals email/phone and does not consume credits.
      // A junk domain ("no", "na") makes Apollo drop the company filter and return famous people from anywhere.
      const want = q.domain.trim().toLowerCase().replace(/^www\./, "");
      if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(want)) return [];
      const res = await post("/api/v1/mixed_people/api_search", {
        q_organization_domains_list: [want], person_seniorities: q.seniorities, page: 1, per_page: Math.min(q.perPage ?? 10, 25),
      });
      if (!res.ok) throw new Error(`apollo search ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const json = (await res.json()) as Raw;
      const out: ApolloPersonHit[] = [];
      for (const raw of Array.isArray(json.people) ? (json.people as Raw[]) : []) {
        const id = s_(raw.id), first = s_(raw.first_name);
        if (!id || !first) continue;
        const last = s_(raw.last_name) ?? s_(raw.last_name_obfuscated);
        const title = s_(raw.title), li = s_(raw.linkedin_url);
        // Keep only people whose employer is that domain, when Apollo says which employer it is.
        const org = orgOf(raw);
        if (org.domain && org.domain !== want && !org.domain.endsWith("." + want) && !want.endsWith("." + org.domain)) continue;
        out.push({
          apolloId: id, firstName: first, ...(last ? { lastName: last } : {}), ...(title ? { title } : {}), ...(li ? { linkedinUrl: li } : {}),
          ...(typeof raw.has_email === "boolean" ? { hasEmail: raw.has_email } : {}),
          ...(raw.has_direct_phone !== undefined ? { hasDirectPhone: raw.has_direct_phone === true || raw.has_direct_phone === "Yes" } : {}),
          ...(org.name ? { orgName: org.name } : {}),
        });
      }
      return out;
    },
    async searchPersonByLinkedin(linkedinUrl): Promise<ApolloPersonHit | null> {
      // FREE: People API Search by profile URL (no credits, never reveals email/phone).
      const url = linkedinUrl.trim();
      if (!/linkedin\.com\/in\//i.test(url)) return null;
      const res = await post("/api/v1/mixed_people/api_search", { person_linkedin_urls: [url], page: 1, per_page: 1 });
      if (!res.ok) throw new Error(`apollo search ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const raw = ((((await res.json()) as Raw).people as Raw[] | undefined) ?? [])[0];
      const id = raw ? s_(raw.id) : undefined, first = raw ? s_(raw.first_name) : undefined;
      if (!raw || !id || !first) return null;
      const org = orgOf(raw), title = s_(raw.title), last = s_(raw.last_name) ?? s_(raw.last_name_obfuscated);
      return { apolloId: id, firstName: first, ...(last ? { lastName: last } : {}), ...(title ? { title } : {}), linkedinUrl: url,
        ...(org.name ? { orgName: org.name } : {}), ...(org.domain ? { orgDomain: org.domain } : {}) };
    },
    async searchPersonByName(q): Promise<ApolloPersonHit[]> {
      // FREE: People API Search by keywords (no credits, never reveals email/phone). The caller checks name and employer.
      // Apollo rejects some characters in keywords with a 422 ("invalid character: [" for "Acme [India]", "Unclosed quotation
      // mark" for a lone quote or apostrophe): keep letters, digits, ". & -" only.
      const keywords = `${q.name} ${q.company}`.replace(/[^\p{L}\p{M}\p{N}\s.&-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 200);
      if (!keywords) return [];
      const res = await post("/api/v1/mixed_people/api_search", { q_keywords: keywords, page: 1, per_page: 5 });
      if (!res.ok) throw new Error(`apollo search ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const out: ApolloPersonHit[] = [];
      for (const raw of ((((await res.json()) as Raw).people as Raw[] | undefined) ?? [])) {
        const id = s_(raw.id), first = s_(raw.first_name);
        if (!id || !first) continue;
        const org = orgOf(raw), title = s_(raw.title), last = s_(raw.last_name) ?? s_(raw.last_name_obfuscated), li = s_(raw.linkedin_url);
        out.push({ apolloId: id, firstName: first, ...(last ? { lastName: last } : {}), ...(title ? { title } : {}), ...(li ? { linkedinUrl: li } : {}),
          ...(org.name ? { orgName: org.name } : {}), ...(org.domain ? { orgDomain: org.domain } : {}) });
      }
      return out;
    },
    async revealPerson(q): Promise<ApolloRevealed | null> {
      // CONSUMES 1 credit when a person is found (People Enrichment). Phone reveal stays off (needs a webhook; ~8 credits).
      const params: Raw = q.apolloId ? { id: q.apolloId }
        : q.linkedinUrl ? { linkedin_url: q.linkedinUrl }
        : { first_name: q.firstName, last_name: q.lastName, domain: q.domain };
      const res = await post("/api/v1/people/match", { ...params, reveal_personal_emails: !!opts.revealPersonalEmails, reveal_phone_number: false });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`apollo match ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const p = ((await res.json()) as Raw).person as Raw | undefined;
      if (!p || typeof p !== "object") return null;
      const email = s_(p.email);
      const phones = Array.isArray(p.phone_numbers) ? (p.phone_numbers as Raw[]) : [];
      const phone = s_(phones[0]?.sanitized_number) ?? s_(phones[0]?.raw_number);
      const name = [s_(p.first_name), s_(p.last_name)].filter(Boolean).join(" ") || s_(p.name) || "Unknown";
      const r: ApolloRevealed = { name };
      const set = (k: keyof ApolloRevealed, v: string | undefined) => { if (v) (r as unknown as Raw)[k] = v; };
      set("apolloId", s_(p.id)); set("title", s_(p.title)); set("linkedinUrl", s_(p.linkedin_url)); set("seniority", s_(p.seniority));
      set("email", email && !email.includes("email_not_unlocked") ? email : undefined); set("emailStatus", s_(p.email_status)); set("phone", phone);
      return r;
    },
    async pull(cursor: string | null): Promise<LeadSourceBatch> {
      const page = cursor ? Math.max(parseInt(cursor, 10) || 1, 1) : 1;
      const useList = !!opts.query.listId;
      const path = useList ? "/api/v1/contacts/search" : "/api/v1/mixed_people/api_search";
      const body: Record<string, unknown> = { ...(opts.query.savedSearch ?? {}), page, per_page: perPage };
      if (useList) body.contact_label_ids = [opts.query.listId]; // VERIFY param name
      if (opts.query.personTitles?.length) body.person_titles = opts.query.personTitles;
      if (opts.query.organizationLocations?.length) body.organization_locations = opts.query.organizationLocations;

      const res = await opts.fetch(base + path, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", "cache-control": "no-cache", "x-api-key": opts.apiKey },
        body: JSON.stringify(body),
      });
      if (res.status === 429 || res.status >= 500) {
        const ra = Number(res.headers.get("retry-after"));
        throw new TransientError(`apollo ${res.status}`, Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined);
      }
      if (!res.ok) throw new Error(`apollo ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const json = (await res.json()) as Record<string, unknown>;
      const people = (useList ? json.contacts : json.people) as unknown[] | undefined;
      const list = Array.isArray(people) ? people : [];
      const now = opts.clock.now();
      const items: LeadSourceBatch["items"] = [];
      for (const raw of list) {
        const input = mapApolloPerson(raw, now);
        if (input) items.push({ raw, input });
      }
      const pg = (json.pagination ?? {}) as Record<string, unknown>;
      const totalPages = typeof pg.total_pages === "number" ? pg.total_pages : undefined;
      const hasMore = totalPages !== undefined ? page < totalPages : list.length >= perPage;
      return { items, nextCursor: hasMore ? String(page + 1) : null };
    },
  };
}
