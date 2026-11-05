/**
 * Approved-email sending through the send ledger (plan B6, spec §11, §14, AC9).
 * - One ledger attempt per approval id: a second call never sends again.
 * - 'unknown' or 'attempting' attempts return pending_confirmation and NEVER send.
 * - A timeout after the request was sent (OutcomeUnknownError) creates a send_unknown review.
 */
import type { Deps } from "../deps.js";
import type { Channel, Lead, RecordRef } from "../schemas/canonical.js";
import { OutreachDraftPayload, type ReviewItem } from "../schemas/review.js";
import type { SendAttempt } from "../ports/index.js";
import { followUpTask } from "../core/index.js";
import { appendAudit, logActivityAudited, updateLeadAudited } from "./writes.js";
import { errName, ReviewValidationError } from "../review/errors.js";
import { ensureTask, humanCtx } from "../review/common.js";

export type SendDeps = Pick<Deps, "crm" | "stores" | "env" | "clock" | "config" | "log">;

export type SendResult =
  | { status: "sent"; attemptId: string; messageId?: string; alreadySent?: boolean }
  | { status: "pending_confirmation"; attemptId: string; sendUnknownReviewId?: string }
  | { status: "failed_before_send"; attemptId: string; error?: string };

export type OutreachDraft = ReturnType<typeof OutreachDraftPayload.parse> & { riskFlags?: unknown };

/** The draft as approved: the payload with the human's edits (subject, body, toEmail) applied. */
export function effectiveDraft(item: Pick<ReviewItem, "payload" | "edits">): OutreachDraft {
  const p = OutreachDraftPayload.parse(item.payload);
  const e = item.edits ?? {};
  const out: OutreachDraft = { ...p };
  for (const k of ["subject", "body", "toEmail"] as const) {
    const v = e[k];
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

/**
 * True when approved email is sent by the system (through the CRM). False in read-only mode
 * (ZOHO_READ_ONLY: the CRM is an overlay and email is copied and sent from the rep's mailbox).
 */
export function systemEmailEnabled(deps: Pick<Deps, "crm" | "config">): boolean {
  return deps.crm.readOnly !== true && deps.config.policy.connectedChannels.includes("email");
}

/** Shown on an approved email draft that the rep must send by hand. */
export const MANUAL_EMAIL_INSTRUCTIONS = "Copy and send from your mailbox, then click Mark sent.";

/** Throws ReviewValidationError when this draft must not be sent by the system. Call BEFORE deciding/beginning. */
export async function assertSendable(deps: Pick<Deps, "crm" | "config">, item: Pick<ReviewItem, "payload" | "edits" | "record">): Promise<{ draft: OutreachDraft; lead: Lead | null }> {
  const draft = effectiveDraft(item);
  if (draft.channel !== "email" || !systemEmailEnabled(deps)) {
    throw new ReviewValidationError(`channel ${draft.channel} is not a connected channel`);
  }
  return assertEmailRecipient(deps, item);
}

/**
 * Consent / recipient / body checks for any email draft, whether the system sends it or the rep sends it
 * by hand (read-only mode). Throws ReviewValidationError.
 */
export async function assertEmailRecipient(deps: Pick<Deps, "crm">, item: Pick<ReviewItem, "payload" | "edits" | "record">): Promise<{ draft: OutreachDraft; lead: Lead | null }> {
  const draft = effectiveDraft(item);
  const lead = item.record.type === "lead" ? await deps.crm.getLead(item.record.id) : null;
  if (lead?.consent?.emailOptOut) throw new ReviewValidationError("recipient has opted out of email");
  const to = draft.toEmail ?? lead?.email;
  if (!to) throw new ReviewValidationError("no recipient email address");
  if (!draft.body.trim()) throw new ReviewValidationError("email body is empty");
  // The consent that matters is the actual recipient's, not only the linked record's.
  if (to.trim().toLowerCase() !== (lead?.email ?? "").trim().toLowerCase()) {
    const found = await deps.crm.findByEmails([to]);
    if ([...found.leads, ...found.contacts].some((r) => r.consent?.emailOptOut)) {
      throw new ReviewValidationError("recipient has opted out of email");
    }
  }
  return { draft, lead };
}

function activityType(channel: Channel): "email" | "message" | "call" {
  return channel === "email" ? "email" : channel === "call" ? "call" : "message";
}

/**
 * Bookkeeping after a confirmed send (system or manual): activity log, lead lastContactedAt/status,
 * the next follow-up task, and the lead's mirrored next action.
 */
const recKey = (approvalId: string, step: "pending" | "activity" | "done") => `sendrec:${approvalId}:${step}`;

/** True once recordSent completed for this approval (bookkeeping is tracked separately from the send). */
export async function isSendRecorded(deps: Pick<Deps, "stores">, approvalId: string): Promise<boolean> {
  return (await deps.stores.kv.get(recKey(approvalId, "done"))) === "1";
}

/**
 * Re-runnable: the non-idempotent step (activity log) is marked in kv, the task step uses ensureTask
 * and the lead update is idempotent, so a failed run can simply run again.
 */
export async function recordSent(
  deps: SendDeps, draftItem: ReviewItem, channel: Channel, by: string, messageId?: string,
): Promise<void> {
  if (await isSendRecorded(deps, draftItem.id)) return;
  await deps.stores.kv.set(recKey(draftItem.id, "pending"), "1");
  const ctx = humanCtx(by, "review:outreach_draft", `approved ${channel} outreach sent (review ${draftItem.id})`);
  const now = deps.clock.now();
  const draft = effectiveDraft(draftItem);
  const ref: RecordRef = draftItem.record;
  const lead = ref.type === "lead" ? await deps.crm.getLead(ref.id) : null;
  const ownerId = lead?.ownerId ?? draftItem.assigneeId ?? by;
  if ((await deps.stores.kv.get(recKey(draftItem.id, "activity"))) !== "1") {
    await logActivityAudited(deps, {
      type: activityType(channel), channel, timestamp: now.toISOString(), ownerId,
      outcome: messageId ? `sent (${messageId})` : "sent", linked: ref,
      ...(draft.subject ? { subject: draft.subject } : {}),
    }, ctx);
    await deps.stores.kv.set(recKey(draftItem.id, "activity"), "1");
  }
  if (!lead) { await deps.stores.kv.set(recKey(draftItem.id, "done"), "1"); return; }

  const sla = deps.config.sla;
  const step = draft.sequenceStep + 1;
  let task;
  if (step <= sla.followUp.steps) {
    const next = sla.followUp.channels[step - 1] ?? "email";
    task = await ensureTask(deps, followUpTask(ref, ownerId, step, next, now, sla), ctx);
  }
  const promote = lead.status === "new_enriched" || lead.status === "qualified" || lead.status === "assigned";
  await updateLeadAudited(deps, lead.id, {
    lastContactedAt: now.toISOString(),
    ...(promote ? { status: "contacted" as const } : {}),
    ...(task ? { nextAction: task.subject, nextActionAt: task.dueAt } : {}),
  }, ctx, lead);
  await deps.stores.kv.set(recKey(draftItem.id, "done"), "1");
}

/** recordSent that never throws: a failure is logged and left for sweepSends to retry. */
async function recordSentSafely(deps: SendDeps, item: ReviewItem, channel: Channel, by: string, messageId?: string): Promise<boolean> {
  try {
    await recordSent(deps, item, channel, by, messageId);
    return true;
  } catch (err) {
    deps.log.error({ reviewId: item.id, err: err instanceof Error ? err.message : String(err) },
      "post-send bookkeeping failed; the email IS sent; sweepSends will retry the bookkeeping");
    return false;
  }
}

/**
 * Send an approved outreach_draft email exactly once.
 * `approvalId` defaults to the review item id (the ledger key).
 */
export async function sendApprovedEmail(deps: SendDeps, item: ReviewItem, by: string): Promise<SendResult> {
  if (item.kind !== "outreach_draft" || item.status !== "approved") {
    throw new ReviewValidationError(`review ${item.id} is not an approved outreach draft`);
  }
  const { draft, lead } = await assertSendable(deps, item);

  const { attempt, isNew } = await deps.stores.sends.begin(item.id);
  if (!isNew) return existingResult(deps, attempt);

  const to = (draft.toEmail ?? lead?.email)!;
  let res;
  try {
    res = await deps.crm.sendEmail({
      approvalId: item.id, to, subject: draft.subject ?? "", body: draft.body,
      fromUserId: lead?.ownerId ?? item.assigneeId ?? by, linked: item.record,
    });
  } catch (err) {
    const name = errName(err);
    const message = err instanceof Error ? err.message : String(err);
    if (name === "TransientError" || name === "ZohoValidationError" || name === "ReadOnlyError") {
      // Nothing left our side (or Zoho refused it): safe to resend through a new approval.
      await deps.stores.sends.finish(attempt.id, "failed_before_send", { error: message });
      throw err;
    }
    // OutcomeUnknownError, or anything else after the request may have left: never resend automatically.
    await deps.stores.sends.finish(attempt.id, "unknown", { error: message });
    const su = await createSendUnknownReview(deps, item, attempt.id, message);
    deps.log.warn({ reviewId: item.id, attemptId: attempt.id, err: message }, "send outcome unknown; created send_unknown review");
    return { status: "pending_confirmation", attemptId: attempt.id, sendUnknownReviewId: su.id };
  }
  // Zoho confirmed the send. From here on the result is 'sent' whatever happens in the bookkeeping.
  try {
    await deps.stores.kv.set(recKey(item.id, "pending"), "1"); // sweepSends retries only marked sends
  } catch { /* recordSent sets it again below */ }
  try {
    await deps.stores.sends.finish(attempt.id, "sent", { messageId: res.messageId });
  } catch (err) {
    deps.log.error({ reviewId: item.id, attemptId: attempt.id, messageId: res.messageId, err: err instanceof Error ? err.message : String(err) },
      "email sent but the ledger update failed");
  }
  await appendAudit(deps, item.record, "email.send", {
    approvalId: { after: item.id }, messageId: { after: res.messageId }, to: { after: to },
    ...(draft.subject ? { subject: { after: draft.subject } } : {}),
  }, humanCtx(by, "review:outreach_draft", `approved email sent (review ${item.id})`));
  await recordSentSafely(deps, item, "email", by, res.messageId);
  return { status: "sent", attemptId: attempt.id, messageId: res.messageId };
}

function createSendUnknownReview(deps: SendDeps, item: ReviewItem, attemptId: string, error: string): Promise<ReviewItem> {
  const draft = effectiveDraft(item);
  return deps.stores.reviews.create({
    kind: "send_unknown",
    record: item.record,
    ...(item.assigneeId ? { assigneeId: item.assigneeId } : {}),
    title: `Confirm whether the email "${draft.subject ?? "(no subject)"}" was sent`,
    payload: { draftReviewId: item.id, attemptId, error },
    idempotencyKey: `su:${item.id}`,
  });
}

export interface SendSweepResult { unknown: string[]; recorded: string[]; recordFailed: string[] }

/**
 * Recovery sweep (scheduled job "sendSweep"):
 * - email attempts stuck in 'attempting' longer than `attemptTimeoutMs` (the process died mid-send)
 *   become 'unknown' with a send_unknown review (key su:<approvalId>); never an automatic resend;
 * - 'sent' attempts whose bookkeeping did not complete get recordSent re-run.
 */
export async function sweepSends(deps: SendDeps, opts: { attemptTimeoutMs?: number } = {}): Promise<SendSweepResult> {
  const out: SendSweepResult = { unknown: [], recorded: [], recordFailed: [] };
  const cutoff = new Date(deps.clock.now().getTime() - (opts.attemptTimeoutMs ?? 10 * 60_000)).toISOString();
  for (const a of await deps.stores.sends.listByState("attempting", cutoff)) {
    const item = await deps.stores.reviews.get(a.approvalId);
    if (!item) { deps.log.error({ attemptId: a.id, approvalId: a.approvalId }, "stuck send attempt has no review item"); continue; }
    // manual channels (and every channel when the CRM is read-only): the rep confirms via markManualSent
    if (effectiveDraft(item).channel !== "email" || !systemEmailEnabled(deps)) continue;
    const error = "send interrupted (the process stopped while the send was in flight)";
    await deps.stores.sends.finish(a.id, "unknown", { error });
    await createSendUnknownReview(deps, item, a.id, error);
    out.unknown.push(a.approvalId);
  }
  // Newest first; only sends confirmed by this code path (pending marker) whose bookkeeping never finished.
  for (const a of await deps.stores.sends.listByState("sent", undefined, 1000)) {
    if ((await deps.stores.kv.get(recKey(a.approvalId, "pending"))) !== "1") continue;
    if (await isSendRecorded(deps, a.approvalId)) continue;
    const item = await deps.stores.reviews.get(a.approvalId);
    if (!item || item.kind !== "outreach_draft") continue;
    const messageId = a.messageId && !a.messageId.startsWith("manual:") ? a.messageId : undefined;
    const ok = await recordSentSafely(deps, item, effectiveDraft(item).channel, item.decidedBy ?? "sales-os", messageId);
    (ok ? out.recorded : out.recordFailed).push(a.approvalId);
  }
  return out;
}

function existingResult(deps: SendDeps, a: SendAttempt): SendResult {
  deps.log.info({ approvalId: a.approvalId, state: a.state }, "send ledger: attempt already exists; not sending again");
  if (a.state === "sent") return { status: "sent", attemptId: a.id, ...(a.messageId ? { messageId: a.messageId } : {}), alreadySent: true };
  if (a.state === "failed_before_send") return { status: "failed_before_send", attemptId: a.id, ...(a.error ? { error: a.error } : {}) };
  return { status: "pending_confirmation", attemptId: a.id };
}
