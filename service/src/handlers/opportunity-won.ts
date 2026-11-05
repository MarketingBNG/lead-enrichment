/**
 * Handler for "opportunity.won" (spec §7, §12 handover; AC8).
 * Creates the handover review (checklist from policy), handover tasks, and sets handoverStatus=pending.
 * Does NOT move the deal to delivery_in_progress: that happens only when the handover is approved.
 */
import type { Handler } from "../deps.js";
import { handoverTasks } from "../core/index.js";
import { updateOpportunityAudited } from "../services/writes.js";
import { ensureTask, firstManagerId, notifySafe, reviewUrl, systemCtx } from "../review/common.js";

export const handle: Handler = async (deps, event) => {
  const oppId = String(event.data.opportunityId ?? event.object_id);
  const opp = await deps.crm.getOpportunity(oppId);
  if (!opp) { deps.log.warn({ oppId }, "opportunity.won: not found"); return; }
  if (opp.handoverStatus === "confirmed" || (opp.stage !== null && opp.stage.startsWith("delivery"))) return;
  const ctx = systemCtx("handler:opportunity.won", "won deal: start handover");
  const owner = opp.ownerId ?? (await firstManagerId(deps));
  const checklist = deps.config.policy.handoverChecklist;

  const item = await deps.stores.reviews.create({
    kind: "handover",
    record: { type: "opportunity", id: oppId },
    ...(owner ? { assigneeId: owner } : {}),
    title: `Handover "${opp.name}" to delivery`,
    payload: { opportunityId: oppId, checklist: checklist.map((i) => ({ item: i, done: false })) },
    idempotencyKey: `ho:${oppId}`,
  });

  if (owner) {
    const open = await deps.crm.openTasks({ type: "opportunity", id: oppId });
    for (const t of handoverTasks(oppId, owner, checklist, deps.clock.now())) await ensureTask(deps, t, ctx, open);
  }
  if (opp.handoverStatus !== "pending") {
    await updateOpportunityAudited(deps, oppId, { handoverStatus: "pending" }, ctx, opp);
  }
  await notifySafe(deps, owner, `"${opp.name}" is won: complete the handover checklist`, reviewUrl(deps, item.id));
};
