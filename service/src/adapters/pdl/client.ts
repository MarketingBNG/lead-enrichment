/**
 * People Data Labs Person Enrichment: the person's current job title from their name and company (website or name).
 * Docs: https://docs.peopledatalabs.com/docs/reference-person-enrichment-api  (GET /v5/person/enrich, header X-Api-Key)
 * CREDITS: 1 credit per match; no match (404) is not charged (https://docs.peopledatalabs.com/support/billing/how-credits-work.md).
 * The free plan has about 100 matches a month, so callers cap their use (research/pdl.ts). Contact data is never asked for.
 */
import type { PdlPerson, PdlPort } from "../../ports/index.js";
import { TransientError } from "../../ports/index.js";

export interface PdlOptions { apiKey: string; baseUrl?: string; fetch: typeof fetch }

type Raw = Record<string, unknown>;
const s_ = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);
const bare = (site: string | undefined) => site?.toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/^www\./, "").split(/[/?#]/)[0] || undefined;

export function createPdl(opts: PdlOptions): PdlPort {
  const base = (opts.baseUrl ?? "https://api.peopledatalabs.com").replace(/\/+$/, "");
  return {
    async findPerson(q): Promise<PdlPerson | null> {
      const u = new URL(base + "/v5/person/enrich");
      u.searchParams.set("name", q.name.trim().slice(0, 120));
      u.searchParams.set("company", q.company.trim().slice(0, 200));
      const res = await opts.fetch(u, { headers: { "X-Api-Key": opts.apiKey, accept: "application/json" } });
      if (res.status === 404) return null; // no match: not charged
      // 402: out of credits for the month; 429 / 5xx: busy. Either way nothing is saved and it is tried again later.
      if (res.status === 402 || res.status === 429 || res.status >= 500) throw new TransientError(`pdl ${res.status}`, undefined, res.status);
      if (!res.ok) throw new Error(`pdl ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const j = (await res.json()) as Raw;
      const d = (j.data && typeof j.data === "object" ? j.data : {}) as Raw;
      const out: PdlPerson = { likelihood: typeof j.likelihood === "number" ? j.likelihood : 0 };
      const set = (k: keyof PdlPerson, v: string | undefined) => { if (v) (out as unknown as Raw)[k] = v; };
      set("fullName", s_(d.full_name)); set("firstName", s_(d.first_name)); set("lastName", s_(d.last_name));
      set("title", s_(d.job_title)); set("companyName", s_(d.job_company_name)); set("companyDomain", bare(s_(d.job_company_website))); set("linkedinUrl", s_(d.linkedin_url));
      // Job history (free plan returns it, 7 Dec 2026): which companies, which titles, start and end month when PDL knows them.
      const exp = (Array.isArray(d.experience) ? (d.experience as Raw[]) : []).slice(0, 15).map((e) => {
        const co = (e.company && typeof e.company === "object" ? e.company : {}) as Raw, t = (e.title && typeof e.title === "object" ? e.title : {}) as Raw;
        const x: NonNullable<PdlPerson["experience"]>[number] = {};
        const put = (k: keyof typeof x, v: string | undefined) => { if (v) (x as Raw)[k] = v; };
        put("company", s_(co.name)); put("companyDomain", bare(s_(co.website))); put("title", s_(t.name)); put("start", s_(e.start_date)); put("end", s_(e.end_date));
        return x;
      }).filter((x) => x.company || x.companyDomain);
      if (exp.length) out.experience = exp;
      return out;
    },
  };
}
