/**
 * Maps an Apollo person (People API Search result) to EnrichedLeadInput.
 * Docs: https://docs.apollo.io/reference/people-api-search
 * Field names below follow the documented person object. // VERIFY against a live sample.
 */
import { EnrichedLeadInput } from "../../schemas/canonical.js";

type Raw = Record<string, unknown>;
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

function isoOrUndefined(v: unknown): string | undefined {
  const s = str(v);
  if (!s) return undefined;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

export function mapApolloPerson(raw: unknown, now: Date): EnrichedLeadInput | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Raw;
  const org = (p.organization && typeof p.organization === "object" ? p.organization : {}) as Raw;
  const id = str(p.id);
  // api_search may obfuscate last names (e.g. last_name_obfuscated). // VERIFY
  const lastName = str(p.last_name) ?? str(p.last_name_obfuscated);
  const companyName = str(org.name) ?? str(p.organization_name);
  if (!id || !lastName || !companyName) return null;

  const email = str(p.email);
  const emailOk = email && !email.includes("email_not_unlocked") ? email : undefined;
  const phone = Array.isArray(p.phone_numbers)
    ? str((p.phone_numbers[0] as Raw | undefined)?.sanitized_number ?? (p.phone_numbers[0] as Raw | undefined)?.raw_number)
    : undefined;

  const signals: Record<string, string | number | boolean> = {};
  if (Array.isArray(p.departments) && p.departments.length) signals.departments = (p.departments as unknown[]).filter((x) => typeof x === "string").join(",");
  if (typeof p.has_email === "boolean") signals.hasEmail = p.has_email;
  if (str(p.email_status)) signals.emailStatus = str(p.email_status)!;

  const candidate = {
    source: "apollo" as const,
    sourceRecordId: id,
    enrichedAt: isoOrUndefined(p.updated_at) ?? now.toISOString(),
    person: {
      firstName: str(p.first_name),
      lastName,
      title: str(p.title),
      email: emailOk,
      phone,
      linkedinUrl: str(p.linkedin_url),
      seniority: str(p.seniority),
    },
    company: {
      name: companyName,
      domain: str(org.primary_domain) ?? str(org.website_url)?.replace(/^https?:\/\//, "").replace(/\/.*$/, ""),
      industry: str(org.industry),
      employeeCount: num(org.estimated_num_employees),
      country: str(org.country) ?? str(p.country),
      countries: [str(org.country) ?? str(p.country)].filter((x): x is string => !!x),
      annualRevenueUsd: num(org.annual_revenue),
    },
    signals,
  };
  const parsed = EnrichedLeadInput.safeParse(candidate);
  if (parsed.success) return parsed.data;
  // Drop invalid optional fields (bad email/url) rather than the whole person.
  const issues = new Set(parsed.error.issues.map((i) => i.path.join(".")));
  if (issues.has("person.email")) candidate.person.email = undefined;
  if (issues.has("person.linkedinUrl")) candidate.person.linkedinUrl = undefined;
  const retry = EnrichedLeadInput.safeParse(candidate);
  return retry.success ? retry.data : null;
}
