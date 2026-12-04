/**
 * Canonical <-> Zoho record conversion, driven ENTIRELY by ZohoMapping (config/zoho-mapping.yaml, spec §5).
 * No Zoho field API name appears in this file.
 */
import type { ZohoMapping } from "../../config/schema.js";
import type { Account, Contact, Lead, LeadStatus, Opportunity, OpportunityStage } from "../../schemas/canonical.js";
import type { LeadPatch, OpportunityPatch } from "../../ports/index.js";

export type ZohoRecord = Record<string, unknown> & { id?: string };
type Kind = "lead" | "contact" | "account" | "opportunity" | "conversation";

/** canonical keys whose Zoho field is a lookup / user lookup ({id}) */
const LOOKUP_KEYS = new Set(["accountId", "contactId", "ownerId", "handoverOwnerId", "opportunityId", "leadId", "dealId"]);
/** canonical keys stored under `consent.*` on Lead/Contact */
const CONSENT_KEYS = new Set(["emailOptOut", "whatsappConsent"]);
/** system-maintained fields: read, never written */
const READ_ONLY_KEYS = new Set(["modifiedAt", "stageEnteredAt", "lastActivityAt", "converted", "dealId", "convertedAt", "servicesRequired", "description", "leadSource", "clientCategory", "lostReason", "conversionFailureReason", "qualificationTags", "leadSegment", "utmSource", "utmMedium", "utmCampaign", "adCampaign", "adSet", "formName", "campaignName"]);
const DATETIME_KEYS = new Set(["enrichedAt", "lastContactedAt", "nextActionAt", "meetingTime", "discovery.nextActionAt", "stageEnteredAt", "modifiedAt", "lastActivityAt", "convertedAt"]);
/** canonical key -> enumValues group name when it differs from the key's last segment */
const ENUM_ALIASES: Record<string, string> = { discoveryConfidence: "confidence" };

function fieldMap(m: ZohoMapping, kind: Kind): Record<string, string> {
  switch (kind) {
    case "lead": return m.leadFields;
    case "contact": return m.contactFields;
    case "account": return m.accountFields;
    case "opportunity": return m.opportunityFields;
    case "conversation": return m.conversationFields;
  }
}

function enumGroup(m: ZohoMapping, key: string): Record<string, string> | undefined {
  const name = ENUM_ALIASES[key] ?? key.split(".").pop()!;
  return m.enumValues[name];
}

function invert(r: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(r).map(([k, v]) => [v, k]));
}

/** Zoho datetime format: yyyy-MM-ddTHH:mm:ss±HH:mm (no millis, no "Z"). */
export function toZohoDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  if (/[+-]\d\d:\d\d$/.test(iso)) return iso.replace(/\.\d+(?=[+-])/, "");
  return d.toISOString().replace(/\.\d{3}Z$/, "+00:00");
}

function readPath(obj: Record<string, unknown>, key: string, kind: Kind): unknown {
  if ((kind === "lead" || kind === "contact") && CONSENT_KEYS.has(key)) {
    return (obj.consent as Record<string, unknown> | undefined)?.[key];
  }
  if (key.includes(".")) {
    const [head, tail] = key.split(".", 2) as [string, string];
    return (obj[head] as Record<string, unknown> | undefined)?.[tail];
  }
  return obj[key];
}

function writePath(obj: Record<string, unknown>, key: string, kind: Kind, value: unknown): void {
  if ((kind === "lead" || kind === "contact") && CONSENT_KEYS.has(key)) {
    const c = (obj.consent ??= {}) as Record<string, unknown>;
    c[key] = value;
    return;
  }
  if (key.includes(".")) {
    const [head, tail] = key.split(".", 2) as [string, string];
    const nested = (obj[head] ??= {}) as Record<string, unknown>;
    nested[tail] = value;
    return;
  }
  obj[key] = value;
}

// ---------------------------------------------------------------- picklists
export function leadStatusToZoho(m: ZohoMapping, s: LeadStatus): string {
  const v = m.leadStatusValues[s];
  if (!v) throw new Error(`zoho-mapping: no leadStatusValues entry for "${s}"`);
  return v;
}
export function leadStatusFromZoho(m: ZohoMapping, raw: string | null | undefined): { status: LeadStatus | null; legacyStatus?: string } {
  if (!raw) return { status: null };
  const canon = invert(m.leadStatusValues)[raw];
  if (canon) return { status: canon as LeadStatus };
  const legacy = m.legacyLeadStatusMap[raw];
  // Legacy values are a READ-path interpretation only; the raw value is preserved (plan B7).
  return { status: (legacy ?? null) as LeadStatus | null, legacyStatus: raw };
}
export function stageToZoho(m: ZohoMapping, s: OpportunityStage): string {
  const v = m.stageValues[s];
  if (!v) throw new Error(`zoho-mapping: no stageValues entry for "${s}"`);
  return v;
}
export function stageFromZoho(m: ZohoMapping, raw: string | null | undefined): { stage: OpportunityStage | null; legacyStage?: string } {
  if (!raw) return { stage: null };
  const canon = invert(m.stageValues)[raw];
  if (canon) return { stage: canon as OpportunityStage };
  const legacy = m.legacyStageMap[raw];
  return { stage: (legacy ?? null) as OpportunityStage | null, legacyStage: raw };
}

// ---------------------------------------------------------------- generic engine
function valueToZoho(m: ZohoMapping, kind: Kind, key: string, v: unknown): unknown {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (key === "status" && kind === "lead") return leadStatusToZoho(m, v as LeadStatus);
  if (key === "stage" && kind === "opportunity") return stageToZoho(m, v as OpportunityStage);
  if (LOOKUP_KEYS.has(key)) return { id: String(v) };
  if (key === "discovery.stakeholders") return (v as string[]).join("\n");
  if (key === "discovery.objections") return [...(v as string[])]; // multiselect: array of values
  if (DATETIME_KEYS.has(key) && typeof v === "string") return toZohoDateTime(v);
  const group = typeof v === "string" ? enumGroup(m, key) : undefined;
  if (group) {
    const z = group[v as string];
    if (z === undefined) throw new Error(`zoho-mapping: enumValues has no value for ${key}="${String(v)}"`);
    return z;
  }
  return v;
}

function valueFromZoho(m: ZohoMapping, key: string, raw: unknown): unknown {
  if (raw === null || raw === undefined || raw === "") return undefined;
  if (LOOKUP_KEYS.has(key)) {
    return typeof raw === "object" ? (raw as { id?: string }).id : String(raw);
  }
  if (key === "discovery.stakeholders") {
    return String(raw).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  }
  if (key === "discovery.objections") {
    return Array.isArray(raw) ? raw.map(String) : String(raw).split(";").map((s) => s.trim()).filter(Boolean);
  }
  if (key === "servicesRequired" && Array.isArray(raw)) return raw.map(String).join("; ") || undefined;
  if (key === "employeeCount" || key === "amount" || key === "icpFit") {
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  }
  const group = typeof raw === "string" ? enumGroup(m, key) : undefined;
  if (group) return invert(group)[raw as string] ?? undefined;
  return raw;
}

/** Canonical (partial) object -> Zoho record body. Only mapped, writable, defined keys are emitted. */
export function toZoho(m: ZohoMapping, kind: Kind, obj: Record<string, unknown>): ZohoRecord {
  const out: ZohoRecord = {};
  for (const [key, field] of Object.entries(fieldMap(m, kind))) {
    if (READ_ONLY_KEYS.has(key)) continue;
    const v = valueToZoho(m, kind, key, readPath(obj, key, kind));
    if (v !== undefined) out[field] = v;
  }
  return out;
}

/** Zoho record -> canonical-shaped plain object (not yet defaulted). */
export function fromZoho(m: ZohoMapping, kind: Kind, rec: ZohoRecord): Record<string, unknown> {
  const out: Record<string, unknown> = { id: rec.id === undefined ? undefined : String(rec.id) };
  for (const [key, field] of Object.entries(fieldMap(m, kind))) {
    if (key === "status" && kind === "lead") {
      const s = leadStatusFromZoho(m, rec[field] as string | undefined);
      out.status = s.status;
      if (s.legacyStatus) out.legacyStatus = s.legacyStatus;
      continue;
    }
    if (key === "stage" && kind === "opportunity") {
      const s = stageFromZoho(m, rec[field] as string | undefined);
      out.stage = s.stage;
      if (s.legacyStage) out.legacyStage = s.legacyStage;
      continue;
    }
    const v = valueFromZoho(m, key, rec[field]);
    if (v !== undefined) writePath(out, key, kind, v);
  }
  return out;
}

/** Names Zoho needs in `fields=` to return everything the mapping knows about. */
export function zohoFieldList(m: ZohoMapping, kind: Kind): string[] {
  return [...new Set(Object.values(fieldMap(m, kind)))];
}

// ---------------------------------------------------------------- typed helpers
function stripUndef<T extends Record<string, unknown>>(o: T): T {
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o;
}

export function fromZohoLead(m: ZohoMapping, rec: ZohoRecord): Lead {
  const o = fromZoho(m, "lead", rec);
  const consent = (o.consent ?? {}) as { emailOptOut?: boolean; whatsappConsent?: boolean };
  const { mobile, ...rest } = o as Record<string, unknown>;
  return stripUndef({
    ...rest,
    // Lead forms fill Mobile; Phone is often empty.
    phone: (typeof o.phone === "string" && o.phone.trim()) ? o.phone : (typeof mobile === "string" && mobile.trim() ? mobile : undefined),
    // Both filled and different: keep the mobile too (it is often the number on the lead's own website).
    ...(typeof o.phone === "string" && o.phone.trim() && typeof mobile === "string" && mobile.trim() && mobile.replace(/\D/g, "").slice(-10) !== o.phone.replace(/\D/g, "").slice(-10) ? { mobile } : {}),
    id: String(rec.id),
    source: (o.source as Lead["source"] | undefined) ?? "legacy",
    company: (o.company as string | undefined) ?? "",
    lastName: (o.lastName as string | undefined) ?? "",
    status: (o.status as LeadStatus | null | undefined) ?? null,
    salesOsManaged: o.salesOsManaged === true,
    converted: o.converted === true,
    consent: { emailOptOut: consent.emailOptOut === true, whatsappConsent: consent.whatsappConsent === true },
  }) as Lead;
}
export function toZohoLead(m: ZohoMapping, lead: LeadPatch): ZohoRecord {
  return toZoho(m, "lead", lead as Record<string, unknown>);
}

export function fromZohoContact(m: ZohoMapping, rec: ZohoRecord): Contact {
  const o = fromZoho(m, "contact", rec);
  const consent = (o.consent ?? {}) as { emailOptOut?: boolean; whatsappConsent?: boolean };
  return stripUndef({
    ...o,
    id: String(rec.id),
    lastName: (o.lastName as string | undefined) ?? "",
    consent: { emailOptOut: consent.emailOptOut === true, whatsappConsent: consent.whatsappConsent === true },
  }) as Contact;
}

export function fromZohoAccount(m: ZohoMapping, rec: ZohoRecord): Account {
  const o = fromZoho(m, "account", rec);
  return stripUndef({ ...o, id: String(rec.id), name: (o.name as string | undefined) ?? "" }) as Account;
}

export function fromZohoOpportunity(m: ZohoMapping, rec: ZohoRecord): Opportunity {
  const o = fromZoho(m, "opportunity", rec);
  return stripUndef({
    ...o,
    id: String(rec.id),
    name: (o.name as string | undefined) ?? "",
    stage: (o.stage as OpportunityStage | null | undefined) ?? null,
    salesOsManaged: o.salesOsManaged === true,
    discovery: (o.discovery as Opportunity["discovery"] | undefined) ?? {},
  }) as Opportunity;
}
export function toZohoOpportunity(m: ZohoMapping, patch: OpportunityPatch): ZohoRecord {
  return toZoho(m, "opportunity", patch as Record<string, unknown>);
}

export function toZohoConversation(m: ZohoMapping, c: Record<string, unknown>): ZohoRecord {
  return toZoho(m, "conversation", c);
}
