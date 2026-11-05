/**
 * Handler for "lead.assigned" (spec §7, plan B3): first-touch task due per SLA, mirrored
 * next action, brief warmed (best effort), then outreach.ready for step 0. Idempotent.
 */
import type { Handler } from "../deps.js";
import type { RecordRef } from "../schemas/canonical.js";
import { firstTouchTask, isActiveLead } from "../core/index.js";
import { createTaskAudited, type WriteCtx } from "../services/writes.js";
import { mirrorLeadNextAction } from "../services/outreach.js";
import { buildPreCallBrief } from "../services/brief.js";
import { ensureNextAction } from "../services/next-action.js";
import { makeEvent } from "../util/envelope.js";

const ctx: WriteCtx = { actorType: "system", actorId: "sales-os", reason: "Lead assigned: first touch per SLA", source: "handler:lead.assigned" };

export const handle: Handler = async (deps, event) => {
  const ref: RecordRef = { type: "lead", id: event.object_id };
  let lead = await deps.crm.getLead(ref.id);
  if (!lead || !isActiveLead(lead) || !lead.ownerId) {
    deps.log.info({ ref, status: lead?.status }, "lead.assigned: lead missing, inactive or unowned; skipping");
    return;
  }
  const open = await deps.crm.openTasks(ref);
  if (!open.some((t) => t.type === "first_touch")) {
    await createTaskAudited(deps, firstTouchTask(lead, lead.ownerId, deps.clock.now(), deps.config.sla), ctx);
  }
  lead = await mirrorLeadNextAction(deps, lead, ctx);
  try {
    await buildPreCallBrief(deps, ref);
  } catch (err) {
    deps.log.warn({ err: String(err), ref }, "lead.assigned: brief warm-up failed (best effort)");
  }
  await deps.bus.publish(makeEvent(deps, {
    type: "outreach.ready", source: "system", object: ref, key: `outreach:${ref.id}:0`, data: { step: 0 },
  }));
  await ensureNextAction(deps, ref, ctx);
};
