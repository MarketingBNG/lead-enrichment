/** Clay Public API search (adapters/clay/search.ts): records only, no contact data. */

/** One job of the person: Clay returns only the jobs that matched the query (matched_experiences). */
export interface ClayExperience { company: string | null; companyDomain: string | null; title: string | null; isCurrent: boolean }
export interface ClayPerson { name: string | null; firstName: string | null; lastName: string | null; linkedinUrl: string | null; experiences: ClayExperience[] }
export interface ClayCompany { name: string | null; domain: string | null; size: string | null; country: string | null; industry: string | null; linkedinUrl: string | null }
/** The plan's search-result allowance for the current period, as Clay reports it on every run. */
export interface ClayQuota { limit: number; used: number; remaining: number; resetsAt: string | null }

export interface ClaySearchPort {
  /** A Clay search query that starts "select from people". Each result counts against the plan's result quota. */
  people(query: string, limit: number): Promise<{ people: ClayPerson[]; quota: ClayQuota | null }>;
  /** A Clay search query that starts "select from companies". */
  companies(query: string, limit: number): Promise<{ companies: ClayCompany[]; quota: ClayQuota | null }>;
}

/** HTTP 402: the plan's search-result quota for the period is used up. */
export class ClayQuotaError extends Error {
  constructor(message: string) { super(message); this.name = "ClayQuotaError"; }
}
/** HTTP 400 / 404 / 422: Clay refused this query (asking again will not help). A bad key (401 / 403) is not this. */
export class ClayRejectedError extends Error {
  constructor(message: string) { super(message); this.name = "ClayRejectedError"; }
}
