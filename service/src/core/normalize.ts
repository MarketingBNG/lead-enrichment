import type { EnrichedLeadInput } from "../schemas/canonical.js";
import { getPath, isMissingValue } from "./rules.js";

export const FREE_EMAIL_PROVIDERS: ReadonlySet<string> = new Set([
  "gmail.com", "googlemail.com", "yahoo.com", "yahoo.co.in", "ymail.com", "outlook.com", "hotmail.com",
  "live.com", "msn.com", "icloud.com", "me.com", "aol.com", "proton.me", "protonmail.com", "rediffmail.com",
  "gmx.com", "mail.com",
]);

/** Strip protocol, "www.", port and path; lowercase. */
export function normalizeDomain(s: string | undefined | null): string | undefined {
  if (!s) return undefined;
  let d = s.trim().toLowerCase();
  d = d.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  d = (d.split(/[/?#]/)[0] ?? "").trim();
  d = d.replace(/:\d+$/, "").replace(/^www\./, "").replace(/\.$/, "");
  // Hand-typed website typos: "wwwname.com" (no dot), "ww." / "wwe." / "wwww.", ".cpm" / ".con" / ".coms" / ".comm", "name,com".
  d = d.replace(/,/g, ".").replace(/^(ww|wwe|wwww)\.(?=[a-z0-9-]+\.[a-z])/, "").replace(/^www(?=[a-z0-9-]+\.[a-z]{2,})/, "");
  d = d.replace(/\.(cpm|con|coms|comm|cmo|ocm)$/, ".com");
  return d || undefined;
}

/** Company domain from a work email; undefined for free providers. */
export function domainFromEmail(email: string | undefined): string | undefined {
  if (!email) return undefined;
  const at = email.lastIndexOf("@");
  if (at < 0) return undefined;
  const d = normalizeDomain(email.slice(at + 1));
  return d && !FREE_EMAIL_PROVIDERS.has(d) ? d : undefined;
}

/** Canonical https://www.linkedin.com/in/<slug>; non-LinkedIn input is returned trimmed. */
export function normalizeLinkedin(s: string | undefined | null): string | undefined {
  if (!s) return undefined;
  const t = s.trim();
  const m = t.match(/linkedin\.com\/(?:in|pub)\/([^/?#\s]+)/i);
  if (!m || !m[1]) return t || undefined;
  let slug = m[1];
  try { slug = decodeURIComponent(slug); } catch { /* keep raw */ }
  return `https://www.linkedin.com/in/${slug.toLowerCase()}`;
}

const COUNTRY_ALIASES: Record<string, string> = {
  us: "US", usa: "US", "u.s.": "US", "u.s.a.": "US", "united states": "US", "united states of america": "US",
  in: "IN", ind: "IN", india: "IN",
};
export function normalizeCountry(s: string | undefined | null): string | undefined {
  if (s === undefined || s === null) return undefined;
  const t = s.trim();
  if (!t) return undefined;
  return COUNTRY_ALIASES[t.toLowerCase()] ?? t;
}

const trimOpt = (s: string | undefined): string | undefined => {
  if (s === undefined) return undefined;
  const t = s.trim();
  return t === "" ? undefined : t;
};

function stripUndefined<T extends object>(o: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out as T;
}

export function normalizeEnrichedLead(input: EnrichedLeadInput): EnrichedLeadInput {
  const email = trimOpt(input.person.email)?.toLowerCase();
  const domain = normalizeDomain(input.company.domain) ?? domainFromEmail(email);
  const countries = [
    ...new Set((input.company.countries ?? []).map((c) => normalizeCountry(c)).filter((c): c is string => !!c)),
  ];
  const signals: EnrichedLeadInput["signals"] = {};
  for (const [k, v] of Object.entries(input.signals ?? {})) signals[k] = typeof v === "string" ? v.trim() : v;
  return {
    source: input.source,
    sourceRecordId: input.sourceRecordId.trim(),
    enrichedAt: input.enrichedAt,
    person: stripUndefined({
      firstName: trimOpt(input.person.firstName),
      lastName: input.person.lastName.trim(),
      title: trimOpt(input.person.title),
      email,
      phone: trimOpt(input.person.phone),
      linkedinUrl: normalizeLinkedin(input.person.linkedinUrl),
      seniority: trimOpt(input.person.seniority),
    }),
    company: stripUndefined({
      name: input.company.name.trim(),
      domain,
      industry: trimOpt(input.company.industry),
      employeeCount: input.company.employeeCount,
      country: normalizeCountry(input.company.country),
      countries,
      annualRevenueUsd: input.company.annualRevenueUsd,
    }),
    signals,
  };
}

/** Returns the dotted paths that are missing (undefined, null, blank string or empty array). */
export function validateRequired(input: unknown, paths: string[]): string[] {
  return paths.filter((p) => isMissingValue(getPath(input, p)));
}
