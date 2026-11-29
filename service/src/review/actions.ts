/**
 * Review decisions (spec §11): the only path by which drafts, extracted facts, stage suggestions,
 * conversions and handovers reach the CRM. Every guard runs BEFORE the compare-and-set decide.
 */
import type { Deps } from "../deps.js";
import { EnrichedLeadInput, OpportunityStage, type Channel, type Lead, type RecordRef } from "../schemas/canonical.js";
import { ConversionPayload, HandoverPayload, LeadQualityPayload, SendUnknownPayload, type ReviewItem } from "../schemas/review.js";
import type { LeadCreate, OpportunityPatch } from "../ports/index.js";
import { canonicalLeadStatus, fillBlanksPatch, firstTouchTask, isAllowedTransition } from "../core/index.js";
import { makeEvent } from "../util/envelope.js";
import { completeTaskAudited, createLeadAudited, transitionStageAudited, updateLeadAudited, updateOpportunityAudited } from "../services/writes.js";
import { ensureNextAction } from "../services/next-action.js";
import { applyApprovedDiscovery, convertOrFindOpportunity, resolveDiscoveryFacts } from "../services/discovery.js";
import {
  assertEmailRecipient, assertSendable, effectiveDraft, isSendRecorded, MANUAL_EMAIL_INSTRUCTIONS, recordSent, sendApprovedEmail, systemEmailEnabled,
} from "../services/send.js";
import { ConflictError, errName, EvidenceMissingError, ForbiddenError, missingEvidenceOf, NotFoundError, ReviewValidationError } from "./errors.js";
import { humanCtx } from "./common.js";

export { ConflictError, ForbiddenError, EvidenceMissingError, NotFoundError, ReviewValidationError } from "./errors.js";

export type Role = "salesperson" | "manager" | "ops_admin";
export interface ReviewDecision {
  status: "approved" | "rejected";
  by: string;
  role: Role;
  note?: string;
  edits?: Record<string, unknown>;
}
export type ReviewDeps = Deps;

const LEAD_QUALITY_ACTIONS = ["create_new", "merge_into", "adopt", "discard"] as const;
type LqAction = (typeof LEAD_QUALITY_ACTIONS)[number];

// ---------------------------------------------------------------- authorization
export function authorize(item: ReviewItem, d: Pick<ReviewDecision, "by" | "role">): void {
  const privileged = d.role === "manager" || d.role === "ops_admin";
  if (item.kind === "stale_escalation" && !privileged) throw new ForbiddenError("stale escalations need a manager");
  if (item.kind === "stage_suggestion") {
    const to = item.payload.to;
    if ((to === "won" || to === "lost") && !privileged) throw new ForbiddenError(`moving a deal to ${String(to)} needs a manager`);
  }
  if (d.role === "salesperson" && item.assigneeId !== d.by) throw new ForbiddenError("this item is assigned to someone else");
}

// ---------------------------------------------------------------- pre-decision validation
function checklistOf(item: ReviewItem, edits: Record<string, unknown> | undefined): { item: string; done: boolean }[] {
  const base = HandoverPayload.parse(item.payload).checklist;
  const e = edits?.checklist;
  if (!Array.isArray(e)) return base;
  const edited = e.map((x, i) => typeof x === "string"
    ? { item: x, done: true }
    : { item: String((x as { item?: unknown }).item ?? base[i]?.item ?? ""), done: (x as { done?: unknown }).done === true });
  // The policy checklist is the floor: an edit that omits an item must not drop it (AC8).
  const byItem = new Map(edited.map((c) => [c.item, c]));
  return [...base.map((b) => byItem.get(b.item) ?? b), ...edited.filter((c) => !base.some((b) => b.item === c.item))];
}

/** Throws (422/404) for decisions that cannot be applied, before anything is committed. */
async function precheck(deps: Deps, item: ReviewItem, d: ReviewDecision): Promise<void> {
  if (d.status !== "approved") return;
  const e = d.edits ?? {};
  switch (item.kind) {
    case "outreach_draft": {
      const draft = effectiveDraft({ payload: item.payload, edits: e });
      if (draft.channel === "email") {
        const target = { payload: item.payload, edits: e, record: item.record };
        // Manual email (read-only CRM) still gets the consent and recipient checks.
        if (systemEmailEnabled(deps)) await assertSendable(deps, target);
        else await assertEmailRecipient(deps, target);
      }
      return;
    }
    case "discovery_facts": {
      const r = resolveDiscoveryFacts(item, e);
      if (r.invalid.length) throw new ReviewValidationError(`invalid discovery values: ${r.invalid.join(", ")}`, { invalid: r.invalid });
      return;
    }
    case "stage_suggestion": {
      const to = OpportunityStage.parse(item.payload.to);
      const opp = await deps.crm.getOpportunity(item.record.id);
      if (!opp) throw new NotFoundError(`opportunity ${item.record.id} not found`);
      if (opp.stage !== to && !isAllowedTransition(opp.stage, to)) throw new ReviewValidationError(`transition ${opp.stage} -> ${to} is not allowed`);
      return;
    }
    case "handover": {
      const list = checklistOf(item, e);
      const open = list.filter((c) => !c.done).map((c) => c.item);
      const owner = (e.receivingOwnerId ?? item.payload.receivingOwnerId) as unknown;
      if (open.length || typeof owner !== "string" || !owner.trim()) {
        throw new ReviewValidationError("handover needs every checklist item done and a receiving owner", { openItems: open, receivingOwnerId: owner ?? null });
      }
      // The receiving owner must be a real, active CRM user (a typo or deactivated id would strand the deal).
      if (!(await deps.crm.listUsers()).some((u) => u.id === owner.trim() && u.active !== false)) {
        throw new ReviewValidationError("receivingOwnerId is not an active CRM user", { receivingOwnerId: owner });
      }
      // A stale item must not force a stage change: the deal must still be won right now.
      const oppId = HandoverPayload.parse(item.payload).opportunityId;
      const opp = await deps.crm.getOpportunity(oppId);
      if (!opp) throw new NotFoundError(`opportunity ${oppId} not found`);
      if (opp.stage !== "won" || !isAllowedTransition(opp.stage, "delivery_in_progress")) {
        throw new ReviewValidationError(`handover needs the deal at won; it is ${opp.stage ?? opp.legacyStage ?? "unknown"}`, { stage: opp.stage ?? null });
      }
      return;
    }
    case "send_unknown": {
      // Approve must state the outcome explicitly; a bare approve never means "not sent" (resend risk).
      if (typeof e.wasSent !== "boolean" && e.outcome !== "sent" && e.outcome !== "not_sent") {
        throw new ReviewValidationError("approving a send_unknown needs edits.outcome ('sent' or 'not_sent') or edits.wasSent");
      }
      return;
    }
    case "lead_quality": {
      const action = e.action as LqAction;
      if (!LEAD_QUALITY_ACTIONS.includes(action)) throw new ReviewValidationError(`edits.action must be one of ${LEAD_QUALITY_ACTIONS.join(", ")}`);
      if ((action === "merge_into" || action === "adopt") && typeof e.targetId !== "string") throw new ReviewValidationError(`${action} needs edits.targetId`);
      const privileged = d.role === "manager" || d.role === "ops_admin";
      if (action === "merge_into" || action === "adopt") {
        const targetId = e.targetId as string;
        const candidates = LeadQualityPayload.parse(item.payload).candidates;
        if (!candidates.some((c) => c.type === "lead" && c.id === targetId)) {
          throw new ReviewValidationError(`${action} target must be one of this item's candidate leads`, { targetId });
        }
        const target = await deps.crm.getLead(targetId);
        if (!target) throw new NotFoundError(`lead ${targetId} not found`);
        if (!privileged && target.ownerId !== d.by) throw new ForbiddenError(`${action} into a lead owned by someone else needs a manager`);
      }
      if (action === "create_new" && e.ownerId !== undefined && e.ownerId !== item.assigneeId) {
        if (!privileged) throw new ForbiddenError("choosing the owner of a new lead needs a manager");
        const ok = typeof e.ownerId === "string" && (await deps.crm.listUsers()).some((u) => u.id === e.ownerId && u.active !== false);
        if (!ok) throw new ReviewValidationError("edits.ownerId is not an active CRM user", { ownerId: e.ownerId ?? null });
      }
      if (action === "create_new" && !EnrichedLeadInput.safeParse(LeadQualityPayload.parse(item.payload).input).success) {
        throw new ReviewValidationError("this item has no valid enriched lead to create");
      }
      if (action === "merge_into" && !EnrichedLeadInput.safeParse(LeadQualityPayload.parse(item.payload).input).success) {
        throw new ReviewValidationError("this item has no enriched lead data to merge");
      }
      return;
    }
    default: return;
  }
}

// ---------------------------------------------------------------- main entry
export async function applyReviewDecision(deps: Deps, reviewId: string, d: ReviewDecision): Promise<{ item: ReviewItem; result: unknown }> {
  const current = await deps.stores.reviews.get(reviewId);
  if (!current) throw new NotFoundError(`review ${reviewId} not found`);
  if (current.status !== "pending") throw new ConflictError(`review ${reviewId} is already ${current.status}`);
  authorize(current, d);
  await precheck(deps, current, d);

  const item = await deps.stores.reviews.decide(reviewId, {
    status: d.status, by: d.by, ...(d.note !== undefined ? { note: d.note } : {}), ...(d.edits !== undefined ? { edits: d.edits } : {}),
  });
  if (!item) throw new ConflictError(`review ${reviewId} was decided concurrently`);

  let result: unknown;
  try {
    result = d.status === "approved" ? await onApproved(deps, item, d) : await onRejected(deps, item, d);
  } catch (err) {
    throw await reopenAfterFailure(deps, item, d, err);
  }
  await deps.bus.publish(makeEvent(deps, {
    type: d.status === "approved" ? "review.approved" : "review.rejected",
    source: "console", object: item.record, key: `review:${item.id}:${d.status}`,
    data: { reviewId: item.id, kind: item.kind, by: d.by, ...(d.note ? { note: d.note } : {}) },
  }));
  return { item, result };
}

/**
 * The decision was committed but its effects failed (CRM 429/5xx, validation, store error). Keep the
 * decision actionable: a fresh pending copy of the item (same payload, the decided item's edits
 * carried as payload.retryEdits) so it can be approved again; all effects are idempotent. Outreach
 * drafts handle their own failures (send ledger), and missing stage evidence already reopened.
 */
async function reopenAfterFailure(deps: Deps, item: ReviewItem, d: ReviewDecision, err: unknown): Promise<unknown> {
  if (item.kind === "outreach_draft" || err instanceof EvidenceMissingError) return err;
  const message = err instanceof Error ? err.message : String(err);
  try {
    const reopened = await deps.stores.reviews.create({
      kind: item.kind, record: item.record, ...(item.assigneeId ? { assigneeId: item.assigneeId } : {}),
      title: item.title,
      payload: { ...item.payload, reopenedFrom: item.id, applyError: message, ...(d.edits ? { retryEdits: d.edits } : {}) },
      idempotencyKey: `${item.idempotencyKey}:retry:${item.id}`,
    });
    deps.log.error({ reviewId: item.id, reopenedId: reopened.id, err: message }, "review decision committed but its effects failed; reopened for retry");
    if (err instanceof Error) Object.assign(err, { reopenedReviewId: reopened.id });
  } catch (e) {
    deps.log.error({ reviewId: item.id, err: message, reopenErr: e instanceof Error ? e.message : String(e) }, "review effects failed and the item could not be reopened");
  }
  return err;
}

async function onRejected(deps: Deps, item: ReviewItem, d: ReviewDecision): Promise<unknown> {
  if (item.kind === "send_unknown") return resolveSendUnknown(deps, item, false, d.by);
  // Outreach drafts: the lead keeps its next action (nothing to undo). Other kinds: note recorded only.
  return { rejected: true };
}

async function onApproved(deps: Deps, item: ReviewItem, d: ReviewDecision): Promise<unknown> {
  const e = d.edits ?? {};
  switch (item.kind) {
    case "outreach_draft": return approveOutreach(deps, item, d.by);
    case "discovery_facts": return applyApprovedDiscovery(deps, item, e, d.by);
    case "stage_suggestion": return approveStage(deps, item, e, d.by);
    case "lead_conversion": {
      const p = ConversionPayload.parse(item.payload);
      const dealName = typeof e.dealName === "string" && e.dealName.trim() ? e.dealName : p.dealName;
      const r = await convertOrFindOpportunity(deps, p.leadId, dealName, d.by, `conversion approved (review ${item.id})`, item.id);
      const ctx = humanCtx(d.by, "review:lead_conversion", `conversion approved (review ${item.id})`);
      await ensureNextAction(deps, { type: "opportunity", id: r.opportunityId }, ctx);
      await publishCrmUpdated(deps, { type: "opportunity", id: r.opportunityId }, item, "lead_converted");
      return r;
    }
    case "handover": return approveHandover(deps, item, e, d.by);
    case "lead_quality": return approveLeadQuality(deps, item, e, d.by);
    case "send_unknown": {
      const sent = typeof e.wasSent === "boolean" ? e.wasSent : e.outcome === "sent";
      return resolveSendUnknown(deps, item, sent, d.by);
    }
    case "stale_escalation": return { acknowledged: true };
  }
}

async function publishCrmUpdated(deps: Deps, ref: RecordRef, item: ReviewItem, reason: string): Promise<void> {
  await deps.bus.publish(makeEvent(deps, {
    type: "crm.updated", source: "console", object: ref, key: `crm:${item.kind}:${item.id}`, data: { reason, reviewId: item.id },
  }));
}

// ---------------------------------------------------------------- outreach
async function approveOutreach(deps: Deps, item: ReviewItem, by: string): Promise<unknown> {
  const draft = effectiveDraft(item);
  if (draft.channel !== "email" || !systemEmailEnabled(deps)) {
    // Never calls crm.sendEmail: the rep sends it by hand, then "Mark sent" logs the activity.
    return { awaitingManualSend: true, channel: draft.channel, ...(draft.channel === "email" ? { instructions: MANUAL_EMAIL_INSTRUCTIONS } : {}) };
  }
  try {
    return await sendApprovedEmail(deps, item, by);
  } catch (err) {
    if (errName(err) === "TransientError" || errName(err) === "ZohoValidationError" || errName(err) === "ReadOnlyError") {
      // Not sent: reopen as a fresh draft so the rep can approve a new attempt.
      const retry = await reopenOutreach(deps, item, `retry:${item.id}`);
      return { status: "failed_before_send", error: err instanceof Error ? err.message : String(err), retryReviewId: retry.id };
    }
    throw err;
  }
}

/** New pending outreach_draft with the approved content; its new id is a new send-ledger key. */
async function reopenOutreach(deps: Deps, draftItem: ReviewItem, suffix: string): Promise<ReviewItem> {
  const draft = effectiveDraft(draftItem);
  return deps.stores.reviews.create({
    kind: "outreach_draft", record: draftItem.record,
    ...(draftItem.assigneeId ? { assigneeId: draftItem.assigneeId } : {}),
    title: `${draftItem.title} (resend)`,
    payload: { ...draftItem.payload, ...draft, resendOf: draftItem.id },
    idempotencyKey: `${draftItem.idempotencyKey}:${suffix}`,
  });
}

async function resolveSendUnknown(deps: Deps, item: ReviewItem, wasSent: boolean, by: string): Promise<unknown> {
  const p = SendUnknownPayload.parse(item.payload);
  const draftItem = await deps.stores.reviews.get(p.draftReviewId);
  if (!draftItem) throw new NotFoundError(`draft review ${p.draftReviewId} not found`);
  const draft = effectiveDraft(draftItem);
  if (wasSent) {
    await deps.stores.sends.finish(p.attemptId, "sent");
    await recordSent(deps, draftItem, draft.channel, by);
    return { status: "sent", attemptId: p.attemptId };
  }
  await deps.stores.sends.finish(p.attemptId, "failed_before_send", { error: `confirmed not sent by ${by}` });
  const retry = await reopenOutreach(deps, draftItem, `retry:${item.id}`);
  return { status: "failed_before_send", attemptId: p.attemptId, retryReviewId: retry.id };
}

/** Rep confirms a manual-channel draft (LinkedIn, WhatsApp, call) was sent. Idempotent via the ledger. */
export async function markManualSent(deps: Deps, reviewId: string, channel: Channel, by: string, role?: Role): Promise<{ status: "sent"; alreadyRecorded: boolean }> {
  const item = await deps.stores.reviews.get(reviewId);
  if (!item) throw new NotFoundError(`review ${reviewId} not found`);
  if (item.kind !== "outreach_draft" || item.status !== "approved") throw new ReviewValidationError("only an approved outreach draft can be marked sent");
  if (item.assigneeId && item.assigneeId !== by) {
    // The session role (config/users.yaml) wins; fall back to the CRM user's role when the caller gives none.
    const effRole = role ?? (await deps.crm.listUsers()).find((u) => u.id === by)?.role;
    if (!effRole || effRole === "salesperson") throw new ForbiddenError("this item is assigned to someone else");
  }
  const draftChannel = effectiveDraft(item).channel;
  const systemEmail = draftChannel === "email" && systemEmailEnabled(deps);
  const { attempt, isNew } = await deps.stores.sends.begin(item.id);
  if (!isNew && attempt.state === "sent") {
    // Sent, but the bookkeeping may have failed earlier: finish it now (re-runnable).
    if (await isSendRecorded(deps, item.id)) return { status: "sent", alreadyRecorded: true };
    await recordSent(deps, item, channel, by);
    return { status: "sent", alreadyRecorded: false };
  }
  // An 'attempting' system email may still be in flight (or crashed mid-send): never mark it sent without evidence.
  if (!isNew && (attempt.state !== "attempting" || systemEmail)) throw new ConflictError(`send attempt is ${attempt.state}`);
  await deps.stores.sends.finish(attempt.id, "sent", { messageId: `manual:${channel}` });
  await recordSent(deps, item, channel, by);
  return { status: "sent", alreadyRecorded: false };
}

/** Rep records a reply received on any channel; publishes outreach.response. */
export async function markReplied(deps: Deps, ref: RecordRef, channel: Channel, by: string, note?: string): Promise<{ eventId: string }> {
  const ev = makeEvent(deps, {
    type: "outreach.response", source: "console", object: ref,
    key: `reply:${ref.type}:${ref.id}:${channel}:${deps.clock.now().getTime()}`,
    data: { ref, channel, by, ...(note ? { note } : {}), receivedAt: deps.clock.now().toISOString(), manual: true },
  });
  await deps.bus.publish(ev);
  return { eventId: ev.event_id };
}

// ---------------------------------------------------------------- stage
async function approveStage(deps: Deps, item: ReviewItem, e: Record<string, unknown>, by: string): Promise<unknown> {
  const to = OpportunityStage.parse(item.payload.to);
  const oppId = item.record.id;
  const evidence: OpportunityPatch = {};
  const ev = typeof e.stageEvidence === "string" ? e.stageEvidence : typeof item.payload.evidence === "string" ? item.payload.evidence : undefined;
  if (ev && ev.trim()) evidence.stageEvidence = ev;
  if (typeof e.amount === "number") evidence.amount = e.amount;
  if (typeof e.lossReason === "string" && e.lossReason.trim()) evidence.lossReason = e.lossReason;
  if (typeof e.closeTarget === "string") evidence.closeTarget = e.closeTarget;
  if (typeof e.nextActionAt === "string") evidence.nextActionAt = e.nextActionAt;
  const ctx = humanCtx(by, "review:stage_suggestion", `stage change to ${to} approved (review ${item.id})`);
  let opp = await deps.crm.getOpportunity(oppId);
  try {
    // A retried (reopened) approval whose transition already happened does not transition again.
    if (!opp || opp.stage !== to) opp = await transitionStageAudited(deps, oppId, to, evidence, ctx, opp);
  } catch (err) {
    const missing = missingEvidenceOf(err);
    if (missing === null) throw err;
    // Keep the suggestion actionable: a fresh pending copy for this decided item.
    const reopened = await deps.stores.reviews.create({
      kind: item.kind, record: item.record, ...(item.assigneeId ? { assigneeId: item.assigneeId } : {}),
      title: item.title, payload: { ...item.payload, missingEvidence: missing, reopenedFrom: item.id },
      idempotencyKey: `${item.idempotencyKey}:reopen:${item.id}`,
    });
    throw new EvidenceMissingError(missing, reopened.id);
  }
  // Close the review task(s) for this suggestion.
  for (const t of await deps.crm.openTasks({ type: "opportunity", id: oppId })) {
    if (t.type === "stage_review" && t.subject.endsWith(`: ${to}`)) await completeTaskAudited(deps, t, ctx);
  }
  if (to === "won" || to === "lost") {
    await deps.bus.publish(makeEvent(deps, {
      type: to === "won" ? "opportunity.won" : "opportunity.lost", source: "console",
      object: { type: "opportunity", id: oppId }, key: `${to}:${oppId}`, data: { opportunityId: oppId, reviewId: item.id },
    }));
  } else {
    await ensureNextAction(deps, { type: "opportunity", id: oppId }, ctx);
  }
  await publishCrmUpdated(deps, { type: "opportunity", id: oppId }, item, `stage_${to}`);
  return { opportunityId: oppId, stage: opp.stage };
}

// ---------------------------------------------------------------- handover
async function approveHandover(deps: Deps, item: ReviewItem, e: Record<string, unknown>, by: string): Promise<unknown> {
  const oppId = HandoverPayload.parse(item.payload).opportunityId;
  const receivingOwnerId = String(e.receivingOwnerId ?? item.payload.receivingOwnerId).trim();
  const ctx = humanCtx(by, "review:handover", `handover approved (review ${item.id})`);
  await updateOpportunityAudited(deps, oppId, { handoverStatus: "confirmed", handoverOwnerId: receivingOwnerId }, ctx);
  const opp = await transitionStageAudited(deps, oppId, "delivery_in_progress", {}, ctx);
  for (const t of await deps.crm.openTasks({ type: "opportunity", id: oppId })) {
    if (t.type === "handover") await completeTaskAudited(deps, t, ctx);
  }
  await publishCrmUpdated(deps, { type: "opportunity", id: oppId }, item, "handover_confirmed");
  return { opportunityId: oppId, stage: opp.stage, handoverOwnerId: receivingOwnerId };
}

// ---------------------------------------------------------------- lead quality
function leadFieldsFromInput(input: EnrichedLeadInput): Partial<Lead> {
  const p = input.person;
  const c = input.company;
  const out: Partial<Lead> = {
    company: c.name, lastName: p.lastName, firstName: p.firstName, title: p.title, email: p.email, phone: p.phone,
    linkedinUrl: p.linkedinUrl, domain: c.domain, industry: c.industry, employeeCount: c.employeeCount, country: c.country,
  };
  for (const k of Object.keys(out) as (keyof Lead)[]) if (out[k] === undefined) delete out[k];
  return out;
}

async function approveLeadQuality(deps: Deps, item: ReviewItem, e: Record<string, unknown>, by: string): Promise<unknown> {
  const p = LeadQualityPayload.parse(item.payload);
  const action = e.action as LqAction;
  const ctx = humanCtx(by, "review:lead_quality", `lead quality: ${action} (review ${item.id})`);
  switch (action) {
    case "discard": return { action };
    case "create_new": {
      const input = EnrichedLeadInput.parse(p.input);
      const ownerId = typeof e.ownerId === "string" ? e.ownerId : item.assigneeId ?? by;
      const create: LeadCreate = {
        ...(leadFieldsFromInput(input) as Pick<Lead, "company" | "lastName">),
        source: input.source, sourceRecordId: input.sourceRecordId, enrichedAt: input.enrichedAt,
        status: "assigned", ownerId, salesOsManaged: true, converted: false,
        consent: { emailOptOut: false, whatsappConsent: false },
      };
      const lead = await createLeadAudited(deps, create, ctx);
      await ensureNextAction(deps, { type: "lead", id: lead.id }, ctx,
        () => firstTouchTask(lead, ownerId, deps.clock.now(), deps.config.sla));
      await publishCrmUpdated(deps, { type: "lead", id: lead.id }, item, "lead_created_from_review");
      return { action, leadId: lead.id, ownerId };
    }
    case "merge_into": {
      const targetId = String(e.targetId);
      const existing = await deps.crm.getLead(targetId);
      if (!existing) throw new NotFoundError(`lead ${targetId} not found`);
      const patch = fillBlanksPatch(existing, leadFieldsFromInput(EnrichedLeadInput.parse(p.input)));
      if (Object.keys(patch).length) await updateLeadAudited(deps, targetId, patch, ctx, existing);
      return { action, leadId: targetId, filled: Object.keys(patch) };
    }
    case "adopt": {
      const targetId = String(e.targetId);
      const lead = await deps.crm.getLead(targetId);
      if (!lead) throw new NotFoundError(`lead ${targetId} not found`);
      const status = lead.status ?? canonicalLeadStatus(lead.legacyStatus, deps.config.zoho);
      await updateLeadAudited(deps, targetId, { salesOsManaged: true, ...(status ? { status } : {}) }, ctx, lead);
      const na = await ensureNextAction(deps, { type: "lead", id: targetId }, ctx);
      await publishCrmUpdated(deps, { type: "lead", id: targetId }, item, "legacy_lead_adopted");
      return { action, leadId: targetId, status, ownerId: lead.ownerId, nextAction: na.action };
    }
  }
}
