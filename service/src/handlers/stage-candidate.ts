/**
 * Handler for "opportunity.stage_candidate" (spec §7, §6.2; AC7).
 * data: { opportunityId, to, evidence }. Creates a stage_suggestion review plus an owner task.
 * NEVER changes the stage: that happens only when a human approves the suggestion.
 */
import type { Handler } from "../deps.js";
import { OpportunityStage } from "../schemas/canonical.js";
import { addBusinessDays, isAllowedTransition } from "../core/index.js";
import { ensureTask, firstManagerId, notifySafe, reviewUrl, shortHash, systemCtx } from "../review/common.js";

export const handle: Handler = async (deps, event) => {
  const oppId = String(event.data.opportunityId ?? event.object_id);
  const to = OpportunityStage.parse(event.data.to);
  const evidence = String(event.data.evidence ?? "");
  const opp = await deps.crm.getOpportunity(oppId);
  if (!opp) { deps.log.warn({ oppId }, "stage_candidate: opportunity not found"); return; }
  if (opp.stage === to) return;
  if (!isAllowedTransition(opp.stage, to)) {
    deps.log.warn({ oppId, from: opp.stage, to }, "stage_candidate: transition not allowed; ignored");
    return;
  }

  const closing = to === "won" || to === "lost";
  const assignee = opp.ownerId ?? (await firstManagerId(deps));
  const item = await deps.stores.reviews.create({
    kind: "stage_suggestion",
    record: { type: "opportunity", id: oppId },
    ...(assignee ? { assigneeId: assignee } : {}),
    title: `Move "${opp.name}" to ${to}?`,
    payload: { from: opp.stage, to, evidence, ...(closing ? { requiresManager: true } : {}) },
    idempotencyKey: `stg:${oppId}:${to}:${shortHash(evidence)}`,
  });
  if (item.status !== "pending") return;

  if (assignee) {
    const now = deps.clock.now();
    await ensureTask(deps, {
      subject: `Review stage suggestion: ${to}`, type: "stage_review",
      dueAt: addBusinessDays(now, 1, deps.config.sla).toISOString(), ownerId: assignee,
      linked: { type: "opportunity", id: oppId }, source: "system", rationale: evidence || "Stage candidate detected",
    }, systemCtx("handler:opportunity.stage_candidate", `stage suggestion ${item.id}`));
  }
  await notifySafe(deps, assignee, `Please confirm: move "${opp.name}" from ${opp.stage ?? opp.legacyStage ?? "no stage"} to ${to}?`, reviewUrl(deps, item.id));
  if (closing) {
    const mgr = await firstManagerId(deps);
    if (mgr && mgr !== assignee) await notifySafe(deps, mgr, `Manager approval needed: move "${opp.name}" to ${to}`, reviewUrl(deps, item.id));
  }
};
