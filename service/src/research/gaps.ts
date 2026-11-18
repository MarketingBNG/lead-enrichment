/**
 * Research gaps: for this month's researched leads, how often each fact is missing. Shown on Reports so a gap seen on
 * one lead (e.g. "no LinkedIn found") is visible across all leads, not discovered one lead at a time.
 */
import type { ResearchRecord } from "../ports/index.js";
import { RESEARCH_PROMPT_VERSION } from "../adapters/llm/prompts.js";

export interface Gap { key: string; label: string; missing: number; ofPassed: number; examples: string[] }
export interface GapReport { checked: number; passed: number; gaps: Gap[] }

const CHECKS: Array<{ key: string; label: string; miss: (r: ResearchRecord) => boolean }> = [
  { key: "linkedin", label: "Contact's LinkedIn not found", miss: (r) => !r.data?.poc.linkedinUrl },
  { key: "title", label: "Contact's current title not confirmed", miss: (r) => !r.data?.poc.confirmedTitle },
  { key: "dm", label: "Could not tell if the contact is a decision maker", miss: (r) => r.data?.poc.decisionMaker === "unknown" },
  { key: "pocSources", label: "Contact's role backed by fewer than 2 websites", miss: (r) => new Set(r.data?.verification?.pocRoleSources ?? []).size < 2 },
  { key: "company", label: "Company not identified", miss: (r) => !r.data?.company.found },
  { key: "website", label: "Company website not found", miss: (r) => !r.data?.company.website },
  { key: "size", label: "Company size unknown", miss: (r) => !r.data || r.data.company.employeeRange === "unknown" },
  { key: "registry", label: "Not matched in a company registry", miss: (r) => r.data?.verification?.registry?.found !== "yes" },
  { key: "makers", label: "No other decision makers found", miss: (r) => !r.data?.decisionMakers?.length },
  { key: "financeHead", label: "Unknown whether they have a finance head", miss: (r) => (r.data?.financeTeam?.hasFinanceHead ?? "unknown") === "unknown" },
  { key: "triggers", label: "No buying trigger found", miss: (r) => !r.data?.triggers?.length },
  { key: "companyLinkedin", label: "Company LinkedIn page not found", miss: (r) => !r.data?.details?.companyLinkedinUrl },
  { key: "registryId", label: "Registration number (CIN/GST/state ID) not found", miss: (r) => !r.data?.details?.registryId },
  { key: "address", label: "Office address not found", miss: (r) => !r.data?.details?.hqAddress && !r.data?.details?.usOffice && !r.data?.details?.indiaOffice },
  { key: "companyContact", label: "Company phone or email not found", miss: (r) => !r.data?.details?.publicPhone && !r.data?.details?.publicEmail },
  { key: "founded", label: "Founding year not found", miss: (r) => !r.data?.details?.foundedYear },
  { key: "pocBackground", label: "Contact's background not found", miss: (r) => !r.data?.details?.pocBackground },
  { key: "outdated", label: "Researched before the latest checks (refresh to update)", miss: (r) => r.promptVersion !== RESEARCH_PROMPT_VERSION },
  { key: "lowConfidence", label: "Low confidence overall", miss: (r) => r.data?.confidence === "low" },
];

export function researchGaps(records: ResearchRecord[]): GapReport {
  // One row per lead: its latest completed research.
  const latest = new Map<string, ResearchRecord>();
  for (const r of records) {
    if (r.status !== "done" || !r.data) continue;
    const cur = latest.get(r.zohoLeadId);
    if (!cur || (r.completedAt ?? "") > (cur.completedAt ?? "")) latest.set(r.zohoLeadId, r);
  }
  const done = [...latest.values()];
  const passed = done.filter((r) => r.gate?.outcome === "pass");
  const gaps = CHECKS.map((c) => {
    const hit = done.filter(c.miss);
    return { key: c.key, label: c.label, missing: hit.length, ofPassed: passed.filter(c.miss).length, examples: hit.slice(0, 5).map((r) => r.zohoLeadId) };
  }).filter((g) => g.missing > 0).sort((a, b) => b.missing - a.missing);
  return { checked: done.length, passed: passed.length, gaps };
}

/** Leads whose latest completed research passed but predates the current research checks. Newest first. */
/** Held only because the role is unknown (company found), researched before the current checks (website, Apollo title). */
export function outdatedRoleUnknown(records: ResearchRecord[]): string[] {
  const latest = new Map<string, ResearchRecord>();
  for (const r of records) {
    if (r.status !== "done" || !r.data) continue;
    const cur = latest.get(r.zohoLeadId);
    if (!cur || (r.completedAt ?? "") > (cur.completedAt ?? "")) latest.set(r.zohoLeadId, r);
  }
  return [...latest.values()]
    .filter((r) => r.gate?.outcome === "hold" && r.data!.company.found && (r.gate.reasons ?? []).includes("dm_unknown") && r.promptVersion !== RESEARCH_PROMPT_VERSION)
    .sort((a, b) => (b.completedAt ?? "").localeCompare(a.completedAt ?? ""))
    .map((r) => r.zohoLeadId);
}

export function outdatedPassed(records: ResearchRecord[]): string[] {
  const latest = new Map<string, ResearchRecord>();
  for (const r of records) {
    if (r.status !== "done" || !r.data) continue;
    const cur = latest.get(r.zohoLeadId);
    if (!cur || (r.completedAt ?? "") > (cur.completedAt ?? "")) latest.set(r.zohoLeadId, r);
  }
  return [...latest.values()]
    .filter((r) => r.gate?.outcome === "pass" && r.promptVersion !== RESEARCH_PROMPT_VERSION)
    .sort((a, b) => (b.completedAt ?? "").localeCompare(a.completedAt ?? ""))
    .map((r) => r.zohoLeadId);
}
