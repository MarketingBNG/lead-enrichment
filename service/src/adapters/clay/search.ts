/**
 * Clay Public API search (https://developers.clay.com, read 7 Dec 2026). Auth: header clay-api-key. Base https://api.clay.com/public/v0.
 * A search is two calls: POST /search/query-mode {query} -> {search_id}, then POST /search/query-mode/{search_id}/run {limit,
 * clamp_to_search_limit} -> {data, has_more, period_quota}. Results count against the plan's result quota (free 100 / 30 days,
 * paid 1,000,000 / 30 days; HTTP 402 when used up). Rate limit: 300 requests a minute per workspace (429 + Retry-After).
 * Only search is used: enrichment functions (/routines/...) spend credits and are never called. No contact data is asked for.
 */
import type { ClayCompany, ClayExperience, ClayPerson, ClayQuota, ClaySearchPort } from "../../ports/clay.js";
import { ClayQuotaError, ClayRejectedError } from "../../ports/clay.js";
import { TransientError } from "../../ports/index.js";

export interface ClaySearchOptions { apiKey: string; baseUrl?: string; fetch: typeof fetch; timeoutMs?: number }

type Raw = Record<string, unknown>;
const s_ = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
const n_ = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function quota(j: Raw): ClayQuota | null {
  const q = j.period_quota as Raw | undefined;
  if (!q || typeof q !== "object") return null;
  return { limit: n_(q.limit), used: n_(q.used), remaining: n_(q.remaining), resetsAt: s_(q.resets_at) };
}
function person(r: Raw): ClayPerson {
  const exps = Array.isArray(r.matched_experiences) ? (r.matched_experiences as Raw[]) : [];
  return {
    name: s_(r.name), firstName: s_(r.first_name), lastName: s_(r.last_name), linkedinUrl: s_(r.linkedin_url),
    experiences: exps.map((e): ClayExperience => ({ company: s_(e.company), companyDomain: s_(e.company_domain)?.toLowerCase() ?? null, title: s_(e.title), isCurrent: e.is_current === true })),
  };
}
function company(r: Raw): ClayCompany {
  return { name: s_(r.name), domain: s_(r.domain)?.toLowerCase() ?? null, size: s_(r.size), country: s_(r.country), industry: s_(r.industry), linkedinUrl: s_(r.linkedin_url) };
}

export function createClaySearch(opts: ClaySearchOptions): ClaySearchPort {
  const base = (opts.baseUrl ?? "https://api.clay.com/public/v0").replace(/\/+$/, "");
  const post = async (path: string, body: unknown): Promise<Raw> => {
    // Lookups run one at a time (research/clay.ts): a hung request must not hold up every lookup and the research waiting on it.
    const res = await opts.fetch(base + path, { method: "POST", headers: { "clay-api-key": opts.apiKey, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000) });
    if (res.status === 402) throw new ClayQuotaError(`clay 402: ${(await res.text()).slice(0, 300)}`);
    if (res.status === 429 || res.status >= 500) {
      const ra = Number(res.headers.get("retry-after"));
      throw new TransientError(`clay ${res.status}`, Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined, res.status);
    }
    if (res.status === 400 || res.status === 404 || res.status === 422) throw new ClayRejectedError(`clay ${res.status}: ${(await res.text()).slice(0, 300)}`);
    if (!res.ok) throw new Error(`clay ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return (await res.json()) as Raw;
  };
  const search = async (query: string, limit: number): Promise<Raw> => {
    const created = await post("/search/query-mode", { query });
    const id = s_(created.search_id);
    if (!id) throw new Error("clay: no search_id");
    return post(`/search/query-mode/${encodeURIComponent(id)}/run`, { limit: Math.max(1, Math.min(500, Math.floor(limit))), clamp_to_search_limit: true });
  };
  return {
    async people(query, limit) {
      const j = await search(query, limit);
      return { people: (Array.isArray(j.data) ? (j.data as Raw[]) : []).map(person), quota: quota(j) };
    },
    async companies(query, limit) {
      const j = await search(query, limit);
      return { companies: (Array.isArray(j.data) ? (j.data as Raw[]) : []).map(company), quota: quota(j) };
    },
  };
}
