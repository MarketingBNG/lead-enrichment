import { ACTIVE_STAGES, type Lead, type NextAction, type Opportunity, type OpportunityStage, type RecordRef } from "../schemas/canonical.js";
import type { SlaConfig } from "../config/schema.js";
import { checkNextAction, isActiveLead, isActiveOpportunity } from "./nextAction.js";
import type { LeadSummary } from "./lead-summary.js";
import { findStaleLeads, findStaleOpportunities } from "./stale.js";

/** Safe ratio: 0 when the denominator is 0. Rounded to 4 decimals. */
export function rate(numerator: number, denominator: number): number {
  if (!denominator) return 0;
  return Math.round((numerator / denominator) * 10_000) / 10_000;
}

/** Coverage-style ratio: 1 when there is nothing to cover. */
export function coverage(covered: number, total: number): number {
  return total === 0 ? 1 : rate(covered, total);
}

export interface StaleItem { record: RecordRef; name: string; ownerId?: string; daysSinceActivity: number | null; level: "owner" | "manager" }
export interface OverdueItem { record: RecordRef; name: string; ownerId?: string; violation: "missing" | "overdue"; overdueHours?: number }
export interface StageAging { stage: OpportunityStage; count: number; avgDays: number }
export interface Funnel { enriched: number; qualified: number; contacted: number; engaged: number; discovery: number; won: number; lost: number }
export interface ManagerOverview {
  stale: StaleItem[];
  overdue: OverdueItem[];
  stageAging: StageAging[];
  nextActionCoverage: { leads: number; opportunities: number };
  /** How many records the coverage above was measured on (covered of active). 0 of 0 = nothing to measure: show "not measured", never 100%. */
  nextActionMeasured: { leads: { covered: number; of: number }; opportunities: { covered: number; of: number } };
  funnel: Funnel;
  /** Real lead numbers from the lead mirror (open, untouched, unassigned, per owner). Null = the mirror is not ready. Set by the route. */
  leads: LeadSummary | null;
}

export interface OverviewInput {
  leads: Lead[];
  opportunities: Opportunity[];
  /** keyed by `${type}:${id}`, e.g. "lead:123" */
  tasksByRecord: Record<string, NextAction[]>;
  now: Date;
  sla: SlaConfig;
}

export const recordKey = (r: RecordRef): string => `${r.type}:${r.id}`;
const leadName = (l: Lead): string => {
  const n = [l.firstName, l.lastName].filter(Boolean).join(" ").trim() || l.company?.trim() || l.email?.trim() || l.id;
  const c = l.company?.trim();
  return c && c !== n ? `${n} (${c})` : n;
};

const WON_OR_LATER: readonly OpportunityStage[] = ["won", "delivery_in_progress", "delivery_completed", "deal_complete"];

/** /api/manager/overview payload (docs/api-contract.md). */
export function computeOverview(input: OverviewInput): ManagerOverview {
  const { leads, opportunities, tasksByRecord, now, sla } = input;
  const activeLeads = leads.filter(isActiveLead);
  const activeOpps = opportunities.filter(isActiveOpportunity);

  const stale: StaleItem[] = [
    ...findStaleLeads(leads, now, sla).map((s) => ({
      record: { type: "lead" as const, id: s.record.id }, name: leadName(s.record), ownerId: s.record.ownerId,
      daysSinceActivity: s.daysSinceActivity, level: s.level,
    })),
    ...findStaleOpportunities(opportunities, now, sla).map((s) => ({
      record: { type: "opportunity" as const, id: s.record.id }, name: s.record.name, ownerId: s.record.ownerId,
      daysSinceActivity: s.daysSinceActivity, level: s.level,
    })),
  ];

  const overdue: OverdueItem[] = [];
  let leadsCovered = 0;
  for (const l of activeLeads) {
    const ref: RecordRef = { type: "lead", id: l.id };
    const c = checkNextAction(l, tasksByRecord[recordKey(ref)] ?? [], now, sla);
    if (c.ok || c.violation !== "missing") leadsCovered++;
    if (!c.ok) overdue.push({ record: ref, name: leadName(l), ownerId: l.ownerId, violation: c.violation, ...(c.overdueHours !== undefined ? { overdueHours: c.overdueHours } : {}) });
  }
  let oppsCovered = 0;
  for (const o of activeOpps) {
    const ref: RecordRef = { type: "opportunity", id: o.id };
    const c = checkNextAction(o, tasksByRecord[recordKey(ref)] ?? [], now, sla);
    if (c.ok || c.violation !== "missing") oppsCovered++;
    if (!c.ok) overdue.push({ record: ref, name: o.name, ownerId: o.ownerId, violation: c.violation, ...(c.overdueHours !== undefined ? { overdueHours: c.overdueHours } : {}) });
  }

  const stageAging: StageAging[] = ACTIVE_STAGES.map((stage) => {
    const inStage = activeOpps.filter((o) => o.stage === stage);
    const ages = inStage
      .map((o) => (o.stageEnteredAt ? (now.getTime() - Date.parse(o.stageEnteredAt)) / 86_400_000 : NaN))
      .filter((n) => !Number.isNaN(n));
    const avg = ages.length ? ages.reduce((a, b) => a + b, 0) / ages.length : 0;
    return { stage, count: inStage.length, avgDays: Math.round(avg * 10) / 10 };
  });

  const managedLeads = leads.filter((l) => l.salesOsManaged);
  const managedOpps = opportunities.filter((o) => o.salesOsManaged);
  const st = (l: Lead) => l.status;
  const funnel: Funnel = {
    enriched: managedLeads.length,
    qualified: managedLeads.filter((l) => l.converted || ["qualified", "assigned", "contacted", "engaged"].includes(st(l) ?? "")).length,
    contacted: managedLeads.filter((l) => l.converted || ["contacted", "engaged"].includes(st(l) ?? "")).length,
    engaged: managedLeads.filter((l) => l.converted || st(l) === "engaged").length,
    discovery: managedOpps.filter((o) => o.stage !== null).length,
    won: managedOpps.filter((o) => o.stage !== null && WON_OR_LATER.includes(o.stage)).length,
    lost: managedOpps.filter((o) => o.stage === "lost").length,
  };

  return {
    stale,
    overdue,
    stageAging,
    nextActionCoverage: { leads: coverage(leadsCovered, activeLeads.length), opportunities: coverage(oppsCovered, activeOpps.length) },
    nextActionMeasured: { leads: { covered: leadsCovered, of: activeLeads.length }, opportunities: { covered: oppsCovered, of: activeOpps.length } },
    funnel,
    leads: null,
  };
}
