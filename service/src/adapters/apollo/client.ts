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
import type { ApolloPort, Clock, LeadSourceBatch } from "../../ports/index.js";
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
}

export function createApollo(opts: ApolloOptions): ApolloPort {
  const base = opts.baseUrl.replace(/\/+$/, "");
  const perPage = Math.min(Math.max(opts.query.perPage ?? 100, 1), 100);
  return {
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
