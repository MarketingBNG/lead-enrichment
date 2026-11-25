/** Shared by the memory and Postgres lead mirror: the indexed columns derived from a listed lead, and the search term rule. */
import type { ListedLead } from "../ports/index.js";

/** Separates the searched fields, so a term can never match across two of them. */
export const SEARCH_SEP = "\u0001";

/** Parses a Zoho datetime to canonical UTC ISO; null when missing or invalid. */
export function isoOrNull(v: unknown): string | null {
  if (typeof v !== "string" || !v) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

export interface MirrorColumns {
  id: string;
  createdAt: string | null;
  modifiedAt: string | null;
  /** Raw Zoho Lead_Status (null = none). */
  status: string | null;
  ownerId: string | null;
  /** Lowercased last name, first name, company and email joined with SEARCH_SEP (the fields Zoho search covers). */
  search: string;
  converted: boolean;
}

export function mirrorColumns(l: ListedLead): MirrorColumns {
  return {
    id: l.id,
    createdAt: isoOrNull(l.createdAt),
    modifiedAt: isoOrNull(l.modifiedAt),
    status: l.rawStatus ? l.rawStatus : null,
    ownerId: l.ownerId ? l.ownerId : null,
    search: [l.lastName, l.firstName, l.company, l.email].map((v) => (v ?? "").toLowerCase()).join(SEARCH_SEP),
    converted: l.converted === true,
  };
}

/**
 * The search term as the Zoho adapter sends it (LIKE wildcards % and _ become spaces, trimmed), lowercased.
 * null = no search. Matching is a substring test inside one of the searched fields.
 */
export function searchTerm(search: string | undefined): string | null {
  const s = search?.replace(/[%_]/g, " ").replace(/\u0001/g, " ").trim().toLowerCase();
  return s ? s : null;
}

/** The search term as separate words: a lead matches when EVERY word is found in one of its fields ("Monil Porwal" = first + last name). */
export function searchWords(search: string | undefined): string[] {
  return (searchTerm(search) ?? "").split(/\s+/).filter(Boolean);
}

/** Newer-or-equal wins; a missing timestamp on either side means "replace". */
export const isFresh = (incoming: string | null, existing: string | null): boolean =>
  incoming === null || existing === null || incoming >= existing;
