/**
 * Parses the Zoho lead-form answers (Services_Required, Description, Lead_Source, Client_Category) into tags the gate,
 * the research prompt and the console use. Pure; never throws. Meta forms concatenate answers WITHOUT separators
 * ("Company registration in U.S.Access to the US market"), so every match is a substring/word match, not a split.
 */
import type { Lead } from "../schemas/canonical.js";

export type ServiceTag = "incorporation" | "tax_accounting" | "virtual_office" | "compliance" | "bank_account" | "canada" | "cfo" | "all";
export type FormReason = "us_market" | "funding" | "credibility" | "expansion" | "other";
export type FormTimeline = "now" | "30d" | "3m" | "exploring";
export type FormSource = "meta" | "linkedin" | "google" | "website" | "landing_page" | "referral" | "calendly" | "event" | "call" | "other" | "unknown";

export interface LeadForm {
  services: ServiceTag[];
  reason?: FormReason;
  timeline?: FormTimeline;
  source: FormSource;
  referrer?: string;
  /** Website-form vendor spam (paid links, guest posts, directory listings, freelance writers). */
  spam: boolean;
  /** Client_Category says Individual. */
  individual: boolean;
}

type FormFields = Pick<Lead, "servicesRequired" | "description" | "leadSource" | "clientCategory">;

const SERVICE_RULES: Array<[ServiceTag, RegExp]> = [
  ["all", /\ball (of )?the above\b/i],
  // A state picked for the company ("Wyoming (Tax benefits)", "Delaware") is a US company ask too (Harjeet Singh, 6 Dec 2026).
  // No word boundary: Zoho joins the form answers with no space ("...attract investorsWyoming (Tax benefits)").
  ["incorporation", /registration|incorporat|c-?corp|\bllc\b|start (a |an )?us business|complete setup|company formation|form(ing)? (a |an )?(us )?company|wyoming|delaware/i],
  ["tax_accounting", /\btax|accounting|bookkeep/i],
  ["virtual_office", /virtual office/i],
  ["compliance", /complian/i],
  ["bank_account", /bank(ing)?\b|bank account/i],
  ["canada", /canad/i],
  ["cfo", /\bcfo\b/i],
];
const REASON_RULES: Array<[FormReason, RegExp]> = [
  ["us_market", /access to the us market|\bus market|american market/i],
  ["funding", /funding|investor|raise capital/i],
  ["credibility", /credibility/i],
  ["expansion", /expansion|expand|new company incorporation/i],
];
const TIMELINE_RULES: Array<[FormTimeline, RegExp]> = [
  ["exploring", /exploring|just looking|not sure/i],
  ["now", /immediately|asap|right away|urgent/i],
  ["30d", /within (30 days|a month|1 month|one month)|this month|next 30 days/i],
  ["3m", /within (3|three) months|1-3 months|next quarter/i],
];
const SPAM = /guest post|contextual link|link (placement|insertion)|\bplacement\b.*\blink|\blink\b.*\bplacement|sponsored (post|article)|backlinks?|do-?follow|claim your (free )?(listing|profile|business)|bookkeepersranked|freelance (content )?writer|content writ(er|ing) (service|for)|write (articles|content|blog posts) for (you|your)/i;

/** Text after "Ref by" / "Referred by" / "Reference:", e.g. "Ref by AA" -> "AA". */
function referrerOf(src: string): string | undefined {
  const m = src.match(/^(?:ref(?:erral)?|referred|reference)\b\s*(?:by|from|:|-)?\s*(.+)$/i);
  const r = m?.[1]?.trim();
  return r || undefined;
}

export function sourceOf(leadSource: string | undefined): { source: FormSource; referrer?: string } {
  const s = (leadSource ?? "").trim();
  if (!s) return { source: "unknown" };
  if (/^ref(erral)?\b|\breferred|\breference/i.test(s)) {
    const referrer = referrerOf(s);
    return { source: "referral", ...(referrer ? { referrer } : {}) };
  }
  if (/^(fb|ig)$|facebook|instagram|\bmeta\b/i.test(s)) return { source: "meta" };
  if (/linke?d ?in/i.test(s)) return { source: "linkedin" };
  if (/google/i.test(s)) return { source: "google" };
  if (/landing page/i.test(s)) return { source: "landing_page" };
  if (/\bsite\b|website|web form|contact form/i.test(s)) return { source: "website" };
  if (/calendly/i.test(s)) return { source: "calendly" };
  if (/event|webinar|podcast|conference|seminar|expo/i.test(s)) return { source: "event" };
  if (/^(cold )?call/i.test(s)) return { source: "call" };
  return { source: "other" };
}

export function parseLeadForm(lead: Partial<FormFields>): LeadForm {
  const services = (lead.servicesRequired ?? "").trim();
  const desc = (lead.description ?? "").trim();
  const text = `${services}\n${desc}`;
  // Website form: "Service: India CFO Services\r\nMessage: ...": only the Service line names a service.
  const svcLine = desc.match(/^service:\s*(.+)$/im)?.[1] ?? "";
  const svcText = services || svcLine ? `${services}\n${svcLine}\n${desc.replace(/^message:.*$/gim, "")}` : desc;
  const tags = SERVICE_RULES.filter(([, re]) => re.test(svcText)).map(([t]) => t);
  const reason = desc ? (REASON_RULES.find(([, re]) => re.test(desc))?.[0] ?? undefined) : undefined;
  const timeline = TIMELINE_RULES.find(([, re]) => re.test(text))?.[0];
  const src = sourceOf(lead.leadSource);
  return {
    services: [...new Set(tags)],
    ...(reason ? { reason } : {}),
    ...(timeline ? { timeline } : {}),
    ...src,
    spam: SPAM.test(desc),
    individual: /individual/i.test(lead.clientCategory ?? ""),
  };
}

/** The latest call is older than `days` (default 7) and nothing came after it: the rep owes a follow-up. Any number of calls. */
export function followUpDue(callTimes: string[], now: Date, days = 7): boolean {
  const ts = callTimes.map((t) => Date.parse(t)).filter((n) => Number.isFinite(n));
  if (ts.length === 0) return false;
  return now.getTime() - Math.max(...ts) > days * 86_400_000;
}
