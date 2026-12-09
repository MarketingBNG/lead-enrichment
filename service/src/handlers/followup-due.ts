/**
 * Handler for "followup.due" (spec §7, §10): notify the owner; advance the outreach sequence, or
 * when it is exhausted with no response move the lead to nurture with a reactivation task.
 * Sequence: steps 0..followUp.steps-1 (step 0 = first touch). After the last step: nurture.
 */
import type { Handler } from "../deps.js";
import { RecordRef, type Lead } from "../schemas/canonical.js";
import { reactivationTask } from "../core/index.js";
import { completeTaskAudited, createTaskAudited, updateLeadAudited, type WriteCtx } from "../services/writes.js";
import { briefLink, isSequenceTask, managerId, mirrorLeadNextAction, sequenceStepOf } from "../services/outreach.js";
import { ensureNextAction } from "../services/next-action.js";
import { makeEvent } from "../util/envelope.js";

const ctx: WriteCtx = { actorType: "system", actorId: "sales-os", reason: "Follow-up due", source: "handler:followup.due" };

export const handle: Handler = async (deps, event) => {
  const d = event.data as { taskId?: unknown; ref?: unknown; step?: unknown };
  const parsedRef = RecordRef.safeParse(d.ref);
  const ref: RecordRef = parsedRef.success ? parsedRef.data : { type: event.object_type, id: event.object_id };
  const taskId = typeof d.taskId === "string" ? d.taskId : undefined;
  const open = await deps.crm.openTasks(ref);
  const task = taskId ? open.find((t) => t.id === taskId) : undefined;
  if (taskId && !task) { deps.log.info({ ref, taskId }, "followup.due: task no longer open; nothing to do"); return; }

  const rec = ref.type === "lead" ? await deps.crm.getLead(ref.id) : ref.type === "opportunity" ? await deps.crm.getOpportunity(ref.id) : null;
  if (!rec) { deps.log.warn({ ref }, "followup.due: record not found"); return; }
  const owner = rec.ownerId ?? (await managerId(deps));
  if (owner) {
    await deps.notifier.notify(owner, `Follow-up due on a ${ref.type === "opportunity" ? "deal" : ref.type}: ${task?.subject ?? "next action"}`, briefLink(deps, ref));
  }

  const step = typeof d.step === "number" ? d.step : task ? sequenceStepOf(task) : null;
  if (ref.type !== "lead" || step === null) {
    if (ref.type === "lead" || ref.type === "opportunity") await ensureNextAction(deps, ref, ctx);
    return;
  }
  let lead = rec as Lead;
  if (!lead.salesOsManaged || lead.converted) return;
  if (lead.status === "engaged") { await ensureNextAction(deps, ref, ctx); return; } // response received: rep owns it

  const next = step + 1;
  if (next < deps.config.sla.followUp.steps) {
    await deps.bus.publish(makeEvent(deps, {
      type: "outreach.ready", source: "scheduler", object: ref, key: `outreach:${ref.id}:${next}`, data: { step: next },
    }));
    return;
  }
  // Sequence exhausted with no response (§10): nurture + reactivation.
  if (lead.status !== "assigned" && lead.status !== "contacted") return;
  const nurtureCtx: WriteCtx = { ...ctx, reason: "Outreach sequence exhausted with no response" };
  lead = await updateLeadAudited(deps, lead.id, { status: "nurture", nurtureReason: "no_response_after_sequence" }, nurtureCtx, lead);
  for (const t of open.filter(isSequenceTask)) await completeTaskAudited(deps, t, nurtureCtx);
  if (!open.some((t) => t.type === "reactivation") && owner) {
    await createTaskAudited(deps, reactivationTask(ref, owner, deps.clock.now(), deps.config.policy.nurtureReactivationDays), nurtureCtx);
  }
  await mirrorLeadNextAction(deps, lead, nurtureCtx);
};
