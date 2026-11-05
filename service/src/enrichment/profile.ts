/** Merged enriched profile: done results, Apollo first, Clay fills blanks, newest result per provider wins. */
import type { Deps } from "../deps.js";
import type { EnrichmentData, EnrichmentProvider, EnrichmentRecord } from "../ports/index.js";

export type ProfileField = Exclude<keyof EnrichmentData, "raw">;
export const PROFILE_FIELDS: ProfileField[] = [
  "title", "seniority", "linkedinUrl", "phone", "employeeCount", "industry",
  "companyDomain", "companyCountry", "companyRevenue", "technologies",
];
const PROVIDER_ORDER: EnrichmentProvider[] = ["apollo", "clay"];

export interface Provenanced<T = unknown> { value: T; source: EnrichmentProvider; at: string }
export type EnrichedProfile = {
  zohoLeadId: string;
  fields: Partial<{ [K in ProfileField]: Provenanced<NonNullable<EnrichmentData[K]>> }>;
  lastEnrichedAt: string | null;
};

const empty = (v: unknown) => v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);

export function mergeProfile(zohoLeadId: string, history: EnrichmentRecord[]): EnrichedProfile {
  const done = history.filter((r) => r.status === "done" && r.data)
    .sort((a, b) => (b.completedAt ?? b.requestedAt).localeCompare(a.completedAt ?? a.requestedAt));
  const fields: EnrichedProfile["fields"] = {};
  for (const provider of PROVIDER_ORDER) {
    for (const r of done.filter((x) => x.provider === provider)) {
      for (const f of PROFILE_FIELDS) {
        const v = r.data![f];
        if (empty(v) || fields[f]) continue;
        (fields as Record<string, Provenanced>)[f] = { value: v, source: provider, at: r.completedAt ?? r.requestedAt };
      }
    }
  }
  return { zohoLeadId, fields, lastEnrichedAt: done[0] ? (done[0].completedAt ?? done[0].requestedAt) : null };
}

export async function getEnrichedProfile(deps: Pick<Deps, "stores">, zohoLeadId: string): Promise<EnrichedProfile> {
  return mergeProfile(zohoLeadId, await deps.stores.enrichment.forLead(zohoLeadId, 100));
}

/** Plain values (no provenance) for prompts and briefs. */
export function profileValues(p: EnrichedProfile): Record<string, unknown> {
  return Object.fromEntries(Object.entries(p.fields).map(([k, v]) => [k, v!.value]));
}
