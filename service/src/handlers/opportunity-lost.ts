/**
 * Handler for "opportunity.lost" (spec §7; AC8).
 * Missing loss reason: a task for the owner to record it (Blueprint should already block this).
 * Nurture-eligible reason: a reactivation task after policy.nurtureReactivationDays.
 */
import type { Handler } from "../deps.js";
import { reactivationTask, recoveryTask } from "../core/index.js";
import { ensureTask, firstManagerId, notifySafe, systemCtx } from "../review/common.js";

export const LOSS_REASON_TASK_TYPE = "loss_reason";

export const handle: Handler = async (deps, event) => {
  const oppId = String(event.data.opportunityId ?? event.object_id);
  const opp = await deps.crm.getOpportunity(oppId);
  if (!opp) { deps.log.warn({ oppId }, "opportunity.lost: not found"); return; }
  const owner = opp.ownerId ?? (await firstManagerId(deps));
  if (!owner) { deps.log.warn({ oppId }, "opportunity.lost: no owner or manager"); return; }
  const ref = { type: "opportunity" as const, id: oppId };
  const ctx = systemCtx("handler:opportunity.lost", "lost deal follow-up");
  const now = deps.clock.now();

  if (!opp.lossReason || !opp.lossReason.trim()) {
    const t = recoveryTask(ref, owner, now, "lost deal has no loss reason");
    await ensureTask(deps, { ...t, subject: `Record the loss reason for "${opp.name}"`, type: LOSS_REASON_TASK_TYPE }, ctx);
    await notifySafe(deps, owner, `"${opp.name}" was marked lost without a loss reason: please record it`);
    return;
  }
  const eligible = deps.config.policy.nurtureEligibleLossReasons.map((r) => r.toLowerCase());
  if (eligible.includes(opp.lossReason.trim().toLowerCase())) {
    await ensureTask(deps, reactivationTask(ref, owner, now, deps.config.policy.nurtureReactivationDays), ctx);
  }
};
