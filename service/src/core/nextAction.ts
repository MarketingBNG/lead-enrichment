import {
  ACTIVE_LEAD_STATUSES, ACTIVE_STAGES,
  type Channel, type Lead, type NextAction, type Opportunity, type RecordRef,
} from "../schemas/canonical.js";
import type { SlaConfig } from "../config/schema.js";
import type { TaskCreate } from "../ports/index.js";
import { addBusinessDays, addHours, hoursBetween } from "./businessTime.js";

export function isActiveLead(l: Lead): boolean {
  return !!l.salesOsManaged && l.status !== null && ACTIVE_LEAD_STATUSES.includes(l.status) && !l.converted;
}

export function isActiveOpportunity(o: Opportunity): boolean {
  return !!o.salesOsManaged && o.stage !== null && ACTIVE_STAGES.includes(o.stage);
}

export type NextActionCheck = { ok: true } | { ok: false; violation: "missing" | "overdue"; overdueHours?: number };

/**
 * §10: every active record has exactly one future next action. Open tasks win;
 * the mirrored nextActionAt is the fallback when no open task is known.
 */
export function checkNextAction(
  record: { nextActionAt?: string },
  openTasks: NextAction[],
  now: Date,
  _sla?: SlaConfig,
): NextActionCheck {
  const dues = openTasks.filter((t) => t.status === "open").map((t) => Date.parse(t.dueAt)).filter((n) => !Number.isNaN(n));
  if (dues.length === 0 && record.nextActionAt) {
    const n = Date.parse(record.nextActionAt);
    if (!Number.isNaN(n)) dues.push(n);
  }
  if (dues.length === 0) return { ok: false, violation: "missing" };
  // Overdue when ANY open task is past due: a later task must not hide an overdue follow-up.
  const earliest = Math.min(...dues);
  if (earliest >= now.getTime()) return { ok: true };
  return { ok: false, violation: "overdue", overdueHours: round1(hoursBetween(new Date(earliest), now)) };
}

const round1 = (n: number): number => Math.round(n * 10) / 10;
const iso = (d: Date): string => d.toISOString();

export function firstTouchTask(lead: Pick<Lead, "id" | "firstName" | "lastName" | "company">, ownerId: string, now: Date, sla: SlaConfig): TaskCreate {
  const name = [lead.firstName, lead.lastName].filter(Boolean).join(" ");
  return {
    subject: `First touch: ${name} (${lead.company})`,
    type: "first_touch",
    dueAt: iso(addBusinessDays(now, sla.firstTouchBusinessDays, sla)),
    ownerId,
    linked: { type: "lead", id: lead.id },
    source: "system",
    rationale: `New assigned lead: first touch due within ${sla.firstTouchBusinessDays} business day(s) (SLA).`,
  };
}

export function followUpTask(ref: RecordRef, ownerId: string, step: number, channel: Channel, now: Date, sla: SlaConfig): TaskCreate {
  return {
    subject: `Follow-up ${step}/${sla.followUp.steps} via ${channel}`,
    type: `follow_up_${channel}`,
    dueAt: iso(addBusinessDays(now, sla.followUp.intervalBusinessDays, sla)),
    ownerId,
    linked: ref,
    source: "system",
    rationale: `Sequence step ${step} of ${sla.followUp.steps}, ${sla.followUp.intervalBusinessDays} business day(s) after the previous touch.`,
  };
}

export function discoveryFollowUpTask(ref: RecordRef, ownerId: string, now: Date, sla: SlaConfig): TaskCreate {
  return {
    subject: "Send discovery call follow-up",
    type: "discovery_follow_up",
    dueAt: iso(addHours(now, sla.discoveryFollowUpHours)),
    ownerId,
    linked: ref,
    source: "system",
    rationale: `Discovery call completed: follow-up due within ${sla.discoveryFollowUpHours} hours.`,
  };
}

export function proposalFollowUpTask(ref: RecordRef, ownerId: string, now: Date, sla: SlaConfig): TaskCreate {
  return {
    subject: "Follow up on proposal",
    type: "proposal_follow_up",
    dueAt: iso(addBusinessDays(now, sla.proposalFollowUpBusinessDays, sla)),
    ownerId,
    linked: ref,
    source: "system",
    rationale: `Proposal sent: follow up within ${sla.proposalFollowUpBusinessDays} business day(s).`,
  };
}

/** One task per handover checklist item, due 2 days after the won date. */
export function handoverTasks(oppId: string, ownerId: string, checklist: string[], now: Date, dueInHours = 48): TaskCreate[] {
  return checklist.map((item) => ({
    subject: `Handover: ${item}`,
    type: "handover",
    dueAt: iso(addHours(now, dueInHours)),
    ownerId,
    linked: { type: "opportunity", id: oppId },
    source: "system",
    rationale: "Won deal handover checklist item (§12).",
  }));
}

export function reactivationTask(ref: RecordRef, ownerId: string, now: Date, days: number): TaskCreate {
  return {
    subject: "Nurture reactivation check-in",
    type: "reactivation",
    dueAt: iso(addHours(now, days * 24)),
    ownerId,
    linked: ref,
    source: "system",
    rationale: `Moved to nurture: reactivate after ${days} days.`,
  };
}

export function recoveryTask(ref: RecordRef, ownerId: string, now: Date, reason: string, dueInHours = 4): TaskCreate {
  return {
    subject: "Set the next action for this record",
    type: "recovery",
    dueAt: iso(addHours(now, dueInHours)),
    ownerId,
    linked: ref,
    source: "system",
    rationale: `Recovery task: ${reason}`,
  };
}

export function responseTask(ref: RecordRef, ownerId: string, now: Date, channel: Channel, dueInHours = 4): TaskCreate {
  return {
    subject: `Reply to inbound ${channel} response`,
    type: "response",
    dueAt: iso(addHours(now, dueInHours)),
    ownerId,
    linked: ref,
    source: "system",
    rationale: `Prospect replied via ${channel}: respond promptly.`,
  };
}
