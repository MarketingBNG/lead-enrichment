/** Normalizes provider payloads to EnrichmentData (the fields Sales OS shows; raw kept for audit). */
import type { EnrichmentData, ListedLead } from "../ports/index.js";
import type { Lead } from "../schemas/canonical.js";
import type { ZohoMapping } from "../config/schema.js";

type Raw = Record<string, unknown>;
export const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);
export const num = (v: unknown): number | undefined => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v.replace(/[, ]/g, "")))) return Number(v.replace(/[, ]/g, ""));
  return undefined;
};
const obj = (v: unknown): Raw => (v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : {});
function strList(v: unknown): string[] | undefined {
  const arr = Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : [];
  const out = arr.map((x) => (typeof x === "string" ? x.trim() : str(obj(x).name))).filter((x): x is string => !!x);
  return out.length ? [...new Set(out)] : undefined;
}
export function cleanDomain(v: unknown): string | undefined {
  const s = str(v);
  return s ? s.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "") || undefined : undefined;
}
function compact(d: EnrichmentData): EnrichmentData {
  for (const k of Object.keys(d) as (keyof EnrichmentData)[]) if (d[k] === undefined) delete d[k];
  return d;
}
/** True when at least one normalized (non-raw) field is present. */
export function hasFields(d: EnrichmentData): boolean {
  return Object.entries(d).some(([k, v]) => k !== "raw" && v !== undefined);
}

/**
 * Apollo People Enrichment (`POST /api/v1/people/match`) `person` object.
 * Docs: https://docs.apollo.io/reference/people-enrichment  // VERIFY against a live sample
 */
/** Apollo returns "email_not_unlocked@domain.com" when the plan/credits do not reveal it. */
const realEmail = (e: string | undefined): string | undefined =>
  e && /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(e) && !/not_unlocked|@domain\.com$/i.test(e) ? e.toLowerCase() : undefined;

export function normalizeApolloPerson(person: unknown): EnrichmentData {
  const p = obj(person);
  const org = obj(p.organization);
  const phones = Array.isArray(p.phone_numbers) ? p.phone_numbers : Array.isArray(obj(p.contact).phone_numbers) ? (obj(p.contact).phone_numbers as unknown[]) : [];
  const firstPhone = obj(phones[0]);
  return compact({
    email: realEmail(str(p.email)),
    personalEmail: realEmail(Array.isArray(p.personal_emails) ? str(p.personal_emails[0]) : undefined),
    title: str(p.title),
    seniority: str(p.seniority),
    linkedinUrl: str(p.linkedin_url),
    phone: str(firstPhone.sanitized_number) ?? str(firstPhone.raw_number),
    employeeCount: num(org.estimated_num_employees),
    industry: str(org.industry),
    companyDomain: cleanDomain(org.primary_domain) ?? cleanDomain(org.website_url),
    companyCountry: str(org.country),
    companyRevenue: num(org.annual_revenue),
    technologies: strList(org.technology_names) ?? strList(org.current_technologies),
    raw: person,
  });
}

/** Clay HTTP API column callback body (column names documented in docs/clay-setup.md). */
export function normalizeClayPayload(body: unknown): EnrichmentData {
  const b = obj(body);
  const raw = { ...b };
  delete raw.request_id;
  return compact({
    email: realEmail(str(b.work_email) ?? str(b.email)),
    personalEmail: realEmail(str(b.personal_email)),
    title: str(b.title) ?? str(b.job_title),
    seniority: str(b.seniority),
    linkedinUrl: str(b.linkedin_url),
    phone: str(b.phone) ?? str(b.mobile_phone),
    employeeCount: num(b.employee_count) ?? num(b.company_size),
    industry: str(b.industry),
    companyDomain: cleanDomain(b.company_domain) ?? cleanDomain(b.domain),
    companyCountry: str(b.company_country) ?? str(b.country),
    companyRevenue: num(b.company_revenue) ?? num(b.annual_revenue),
    technologies: strList(b.technologies),
    raw,
  });
}

/** Raw Zoho Lead_Status value of a lead (legacy values are preserved by the Zoho mapper). */
export function rawZohoStatus(lead: Lead | ListedLead, m: ZohoMapping): string | undefined {
  const l = lead as ListedLead;
  return l.rawStatus ?? l.legacyStatus ?? (l.status ? m.leadStatusValues[l.status] : undefined);
}
