/**
 * Handler for "outreach.ready" (spec §7, §11): drafts the message for the sequence step as an
 * outreach_draft review item. Never sends. For steps >= 1 it also schedules the follow-up task.
 */
import type { Handler } from "../deps.js";
import { Channel, type RecordRef } from "../schemas/canonical.js";
import { followUpTask, isActiveLead } from "../core/index.js";
import { createTaskAudited, type WriteCtx } from "../services/writes.js";
import { channelForStep, draftOutreach, mirrorLeadNextAction, sequenceStepOf } from "../services/outreach.js";
import { ensureNextAction } from "../services/next-action.js";

const ctx: WriteCtx = { actorType: "system", actorId: "sales-os", reason: "Outreach sequence step", source: "handler:outreach.ready" };

export const handle: Handler = async (deps, event) => {
  if (event.object_type !== "lead") {
    deps.log.info({ object: event.object_type }, "outreach.ready: only leads are sequenced; skipping");
    return;
  }
  const d = event.data as { step?: unknown; channel?: unknown };
  const step = typeof d.step === "number" && d.step >= 0 ? Math.floor(d.step) : 0;
  const requested = Channel.safeParse(d.channel);
  const ref: RecordRef = { type: "lead", id: event.object_id };
  let lead = await deps.crm.getLead(ref.id);
  if (!lead || !isActiveLead(lead) || !lead.ownerId) {
    deps.log.info({ ref, step }, "outreach.ready: lead missing, inactive or unowned; skipping");
    return;
  }
  if (lead.status === "engaged" && step > 0) {
    deps.log.info({ ref, step }, "outreach.ready: lead already engaged; sequence stops, rep decides");
    return;
  }
  const channel = channelForStep(lead, step, deps, requested.success ? requested.data : undefined);
  await draftOutreach(deps, lead, step, channel);

  if (step > 0) {
    const open = await deps.crm.openTasks(ref);
    if (!open.some((t) => sequenceStepOf(t) === step)) {
      await createTaskAudited(deps, followUpTask(ref, lead.ownerId, step, channel, deps.clock.now(), deps.config.sla), ctx);
    }
    lead = await mirrorLeadNextAction(deps, lead, ctx);
  }
  await ensureNextAction(deps, ref, ctx);
};
