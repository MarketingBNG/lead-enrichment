/**
 * Clay pushes rows via its "HTTP API" action with a JSON body WE define (docs/clay-setup.md).
 * Clay docs: https://university.clay.com/docs/http-api-integration-overview // VERIFY
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { EnrichedLeadInput } from "../../schemas/canonical.js";

const optStr = z.preprocess((v) => (typeof v === "string" && v.trim() === "") || v === null ? undefined : typeof v === "string" ? v.trim() : v, z.string().optional());
const optNum = z.preprocess((v) => {
  if (v === null || v === undefined || v === "") return undefined;
  if (typeof v === "string") { const n = Number(v.replace(/[,\s$]/g, "")); return Number.isFinite(n) ? n : v; }
  return v;
}, z.number().nonnegative().optional());

export const ClayRowBody = z.object({
  table: z.string().min(1),
  row_id: optStr,
  first_name: optStr,
  last_name: z.string().trim().min(1, "last_name is required"),
  title: optStr,
  email: z.preprocess((v) => (v === "" || v === null ? undefined : v), z.string().trim().email().optional()),
  phone: optStr,
  linkedin_url: z.preprocess((v) => (v === "" || v === null ? undefined : v), z.string().trim().url().optional()),
  seniority: optStr,
  company_name: z.string().trim().min(1, "company_name is required"),
  company_domain: optStr,
  industry: optStr,
  employee_count: optNum,
  country: optStr,
  countries: z.preprocess((v) => typeof v === "string" ? v.split(",").map((s) => s.trim()).filter(Boolean) : v ?? [], z.array(z.string())),
  annual_revenue_usd: optNum,
  enriched_at: z.preprocess((v) => (v === "" || v === null ? undefined : v), z.string().datetime({ offset: true }).optional()),
  signals: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
}).refine((b) => b.row_id || b.email || b.linkedin_url, { message: "one of row_id, email or linkedin_url is required" });

export type ClayParseResult = { ok: true; input: EnrichedLeadInput } | { ok: false; errors: string[] };

function stableId(table: string, email?: string, linkedin?: string): string {
  const key = email ? `email:${email.toLowerCase()}` : `li:${(linkedin ?? "").toLowerCase().replace(/\/+$/, "")}`;
  return "h_" + createHash("sha256").update(`${table}|${key}`).digest("hex").slice(0, 32);
}

export function parseClayRow(body: unknown, now: Date): ClayParseResult {
  const r = ClayRowBody.safeParse(body);
  if (!r.success) return { ok: false, errors: r.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`) };
  const b = r.data;
  const sourceRecordId = b.row_id ? `${b.table}:${b.row_id}` : `${b.table}:${stableId(b.table, b.email, b.linkedin_url)}`;
  const countries = b.countries.length ? b.countries : b.country ? [b.country] : [];
  const out = EnrichedLeadInput.safeParse({
    source: "clay",
    sourceRecordId,
    enrichedAt: b.enriched_at ? new Date(b.enriched_at).toISOString() : now.toISOString(),
    person: { firstName: b.first_name, lastName: b.last_name, title: b.title, email: b.email, phone: b.phone, linkedinUrl: b.linkedin_url, seniority: b.seniority },
    company: {
      name: b.company_name,
      domain: b.company_domain?.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, ""),
      industry: b.industry,
      employeeCount: b.employee_count !== undefined ? Math.round(b.employee_count) : undefined,
      country: b.country,
      countries,
      annualRevenueUsd: b.annual_revenue_usd,
    },
    signals: b.signals ?? {},
  });
  if (!out.success) return { ok: false, errors: out.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) };
  return { ok: true, input: out.data };
}
