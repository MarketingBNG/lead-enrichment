/**
 * Audited CRM writes (spec §13). Every CRM mutation made by handlers or review actions goes
 * through these helpers so each one leaves an AuditEntry with actor, reason, source, workflow
 * version and a before/after field diff. The CRM write happens first; the audit entry is
 * appended only when the write succeeded.
 */
import type { Deps } from "../deps.js";
import type { Activity, Lead, NextAction, Opportunity, OpportunityStage, RecordRef } from "../schemas/canonical.js";
import type { AuditEntry, ConvertLeadResult, LeadCreate, LeadPatch, OpportunityPatch, TaskCreate } from "../ports/index.js";

export interface WriteCtx {
  actorType: "human" | "system";
  actorId: string;
  reason: string;
  /** e.g. "handler:lead.enriched", "review:outreach_draft", "job:stale" */
  source: string;
}

type WriteDeps = Pick<Deps, "crm" | "stores" | "env"> & { log?: Deps["log"] };

/** AuditEntry.source for every write made while the CRM is read-only (local overlay). */
export const OVERLAY_AUDIT_SOURCE = "overlay";

/** kv prefix for audit entries that could not be appended after their CRM write succeeded. */
export const AUDIT_FALLBACK_PREFIX = "audit:fallback:";
const AUDIT_APPEND_TRIES = 3;
type FieldDiff = AuditEntry["fields"];

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a === null || b === null) return false;
  if (typeof a === "object" || typeof b === "object") return JSON.stringify(a) === JSON.stringify(b);
  return false;
}

/** Diff of the patched keys only: fields whose value actually changes. Nested `discovery` is flattened. */
export function diffFields(before: Record<string, unknown> | null | undefined, patch: Record<string, unknown>): FieldDiff {
  const out: FieldDiff = {};
  for (const [k, after] of Object.entries(patch)) {
    if (after === undefined) continue;
    const prev = before?.[k];
    if (k === "discovery" && after && typeof after === "object" && !Array.isArray(after)) {
      const prevObj = (prev && typeof prev === "object" ? prev : {}) as Record<string, unknown>;
      for (const [dk, dv] of Object.entries(after as Record<string, unknown>)) {
        if (dv === undefined || same(prevObj[dk], dv)) continue;
        out[`discovery.${dk}`] = { before: prevObj[dk], after: dv };
      }
      continue;
    }
    if (same(prev, after)) continue;
    out[k] = { before: prev, after };
  }
  return out;
}

/**
 * Appends the audit entry for a CRM write that already happened. The CRM change cannot be undone and a
 * retry of the caller usually takes an idempotent path that would never re-audit it, so a failed append
 * is retried and, as a last resort, the entry is kept in kv and logged at error level; it never throws
 * (the write is not lost from the audit trail and the caller does not retry a committed write).
 */
export async function appendAudit(deps: WriteDeps, record: RecordRef, action: string, fields: FieldDiff, ctx: WriteCtx): Promise<AuditEntry | null> {
  // Read-only mode: the write landed in the local overlay, not Zoho. Source is 'overlay'; the caller's
  // own source is kept at the front of the reason.
  const overlay = deps.crm.readOnly === true;
  const entry: Omit<AuditEntry, "id" | "at"> = {
    record,
    action,
    fields,
    source: overlay ? OVERLAY_AUDIT_SOURCE : ctx.source,
    workflowVersion: deps.env.WORKFLOW_VERSION,
    actorType: ctx.actorType,
    actorId: ctx.actorId,
    reason: overlay ? `[${ctx.source}] ${ctx.reason}` : ctx.reason,
  };
  let lastErr: unknown;
  for (let i = 0; i < AUDIT_APPEND_TRIES; i++) {
    try {
      return await deps.stores.audit.append(entry);
    } catch (e) {
      lastErr = e;
    }
  }
  const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
  deps.log?.error({ audit: entry, err: msg }, "audit append failed after CRM write; stored in fallback");
  try {
    await deps.stores.kv.set(`${AUDIT_FALLBACK_PREFIX}${record.type}:${record.id}:${action}:${Math.random().toString(36).slice(2)}`, JSON.stringify(entry));
  } catch (e) {
    deps.log?.error({ audit: entry, err: e instanceof Error ? e.message : String(e) }, "audit fallback store failed");
  }
  return null;
}
const audit = appendAudit;

function asFields(obj: Record<string, unknown>): FieldDiff {
  const out: FieldDiff = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && k !== "id") out[k] = { after: v };
  return out;
}

export async function createLeadAudited(deps: WriteDeps, lead: LeadCreate, ctx: WriteCtx): Promise<Lead> {
  const created = await deps.crm.createLead(lead);
  await audit(deps, { type: "lead", id: created.id }, "lead.create", asFields(lead as Record<string, unknown>), ctx);
  return created;
}

export async function updateLeadAudited(deps: WriteDeps, id: string, patch: LeadPatch, ctx: WriteCtx, before?: Lead | null): Promise<Lead> {
  const prev = before ?? (await deps.crm.getLead(id));
  const fields = diffFields(prev as Record<string, unknown> | null, patch as Record<string, unknown>);
  const updated = await deps.crm.updateLead(id, patch);
  await audit(deps, { type: "lead", id }, "lead.update", fields, ctx);
  return updated;
}

export async function updateOpportunityAudited(
  deps: WriteDeps, id: string, patch: OpportunityPatch, ctx: WriteCtx, before?: Opportunity | null,
): Promise<Opportunity> {
  if (patch.stage !== undefined) throw new Error("updateOpportunityAudited: stage changes must use transitionStageAudited");
  const prev = before ?? (await deps.crm.getOpportunity(id));
  const fields = diffFields(prev as Record<string, unknown> | null, patch as Record<string, unknown>);
  const updated = await deps.crm.updateOpportunity(id, patch);
  await audit(deps, { type: "opportunity", id }, "opportunity.update", fields, ctx);
  return updated;
}

/** Stage changes only via an explicit transition (never silently forced). Missing evidence errors propagate. */
export async function transitionStageAudited(
  deps: WriteDeps, id: string, to: OpportunityStage, evidence: OpportunityPatch, ctx: WriteCtx, before?: Opportunity | null,
): Promise<Opportunity> {
  const prev = before ?? (await deps.crm.getOpportunity(id));
  const { stage: _ignored, ...rest } = evidence;
  const fields = diffFields(prev as Record<string, unknown> | null, rest as Record<string, unknown>);
  fields.stage = { before: prev?.stage ?? prev?.legacyStage ?? null, after: to };
  const updated = await deps.crm.transitionStage(id, to, rest);
  await audit(deps, { type: "opportunity", id }, "opportunity.transition_stage", fields, ctx);
  return updated;
}

export async function createTaskAudited(deps: WriteDeps, t: TaskCreate, ctx: WriteCtx): Promise<NextAction> {
  const task = await deps.crm.createTask(t);
  await audit(deps, t.linked, "task.create", {
    taskId: { after: task.id }, subject: { after: t.subject }, type: { after: t.type },
    dueAt: { after: t.dueAt }, ownerId: { after: t.ownerId },
  }, ctx);
  return task;
}

export async function completeTaskAudited(deps: WriteDeps, task: Pick<NextAction, "id" | "linked">, ctx: WriteCtx): Promise<void> {
  await deps.crm.completeTask(task.id);
  await audit(deps, task.linked, "task.complete", { taskId: { after: task.id }, status: { before: "open", after: "done" } }, ctx);
}

export async function convertLeadAudited(deps: WriteDeps, leadId: string, dealName: string, ctx: WriteCtx): Promise<ConvertLeadResult> {
  const r = await deps.crm.convertLead(leadId, dealName);
  await audit(deps, { type: "lead", id: leadId }, "lead.convert", {
    converted: { before: false, after: true },
    accountId: { after: r.accountId }, contactId: { after: r.contactId }, opportunityId: { after: r.opportunityId },
  }, ctx);
  await audit(deps, { type: "opportunity", id: r.opportunityId }, "opportunity.create_from_conversion", {
    name: { after: dealName }, fromLeadId: { after: leadId },
  }, ctx);
  return r;
}

export async function addNoteAudited(deps: WriteDeps, linked: RecordRef, title: string, body: string, ctx: WriteCtx): Promise<void> {
  await deps.crm.addNote(linked, title, body);
  await audit(deps, linked, "note.add", { title: { after: title }, bodyLength: { after: body.length } }, ctx);
}

export async function logActivityAudited(deps: WriteDeps, a: Omit<Activity, "id">, ctx: WriteCtx): Promise<Activity> {
  const act = await deps.crm.logActivity(a);
  await audit(deps, a.linked, "activity.log", {
    activityId: { after: act.id }, type: { after: a.type }, channel: { after: a.channel },
    timestamp: { after: a.timestamp }, outcome: { after: a.outcome },
  }, ctx);
  return act;
}

/** Upsert a call-intelligence Conversation record in the CRM and audit it (§13). */
export async function upsertConversationAudited(
  deps: WriteDeps,
  record: RecordRef,
  c: Parameters<WriteDeps["crm"]["upsertConversation"]>[0],
  ctx: WriteCtx,
): Promise<{ id: string }> {
  const conv = await deps.crm.upsertConversation(c);
  await audit(deps, record, "conversation.upsert", { conversationId: { after: conv.id }, providerRef: { after: c.providerRef } } as FieldDiff, ctx);
  return conv;
}
