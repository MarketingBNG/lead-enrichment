import type { Lead, Opportunity } from "../schemas/canonical.js";
import type { SlaConfig } from "../config/schema.js";
import { isActiveLead, isActiveOpportunity } from "./nextAction.js";

export interface StaleResult<T> {
  record: T;
  /** null when the record has no activity or modification timestamp at all */
  daysSinceActivity: number | null;
  level: "owner" | "manager";
}

const DAY_H = 24;

function latest(...isos: (string | undefined)[]): number | null {
  const ts = isos.map((s) => (s ? Date.parse(s) : NaN)).filter((n) => !Number.isNaN(n));
  return ts.length ? Math.max(...ts) : null;
}

function evaluate<T>(record: T, last: number | null, staleDays: number, now: Date, sla: SlaConfig): StaleResult<T> | null {
  if (last === null) return { record, daysSinceActivity: null, level: "manager" };
  const hours = (now.getTime() - last) / 3_600_000;
  if (hours < staleDays * DAY_H) return null;
  const overdueHours = hours - staleDays * DAY_H;
  return {
    record,
    daysSinceActivity: Math.floor(hours / DAY_H),
    level: overdueHours > sla.escalation.managerAfterHours ? "manager" : "owner",
  };
}

/**
 * Last HUMAN activity: last contact / last activity time. Modified_Time is bumped by Sales OS's own
 * writes (next-action mirror, enrichment syncs), so it is only a fallback when nothing else exists.
 */
type ActivityStamps = { lastContactedAt?: string; lastActivityAt?: string; enrichedAt?: string; stageEnteredAt?: string; modifiedAt?: string };

/** Last human activity, else the stable entry time (enrichedAt / stageEnteredAt); null when neither exists. */
export function stableLastActivity(r: ActivityStamps): number | null {
  return latest(r.lastContactedAt, r.lastActivityAt) ?? latest(r.enrichedAt, r.stageEnteredAt);
}

/** Newest of several ISO times (e.g. Zoho Last_Activity_Time, lead.lastContactedAt, dialer call times); null when none is valid. */
export function latestIso(...isos: (string | null | undefined)[]): string | null {
  const t = latest(...isos.map((s) => s ?? undefined));
  return t === null ? null : new Date(t).toISOString();
}

export function lastHumanActivity(r: ActivityStamps): number | null {
  return stableLastActivity(r) ?? latest(r.modifiedAt);
}

/** Active Sales-OS leads with no human contact/activity within staleDays.lead. */
export function findStaleLeads(leads: Lead[], now: Date, sla: SlaConfig): StaleResult<Lead>[] {
  return leads
    .filter(isActiveLead)
    // Leads: Zoho Last_Activity_Time is NOT counted (Zoho may bump it for Sales OS's own tasks/calls); real contact is lastContactedAt (callers merge dialer + Zoho Calls into it).
    .map((l) => evaluate(l, lastHumanActivity({ ...l, lastActivityAt: undefined }), sla.staleDays.lead, now, sla))
    .filter((r): r is StaleResult<Lead> => r !== null);
}

export function isHighValue(o: Opportunity, sla: SlaConfig): boolean {
  return typeof o.amount === "number" && o.amount >= sla.highValueAmountUsd;
}

/** Active Sales-OS opportunities; high-value ones use the shorter highValueOpportunity window. */
export function findStaleOpportunities(opps: Opportunity[], now: Date, sla: SlaConfig): StaleResult<Opportunity>[] {
  return opps
    .filter(isActiveOpportunity)
    .map((o) => {
      const days = isHighValue(o, sla) ? sla.staleDays.highValueOpportunity : sla.staleDays.opportunity;
      return evaluate(o, lastHumanActivity(o), days, now, sla);
    })
    .filter((r): r is StaleResult<Opportunity> => r !== null);
}
