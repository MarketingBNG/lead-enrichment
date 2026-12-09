/**
 * Handler for "record.stale" (spec §7, §10, D8): notify the owner; at manager level also create a
 * stale_escalation review for a manager and a recovery task for the owner.
 */
import type { Handler } from "../deps.js";
import { RecordRef } from "../schemas/canonical.js";
import { recoveryTask } from "../core/index.js";
import { stableLastActivity } from "../core/stale.js";
import { createTaskAudited, type WriteCtx } from "../services/writes.js";
import { briefLink, managerId } from "../services/outreach.js";
import { ensureNextAction } from "../services/next-action.js";

export const handle: Handler = async (deps, event) => {
  const d = event.data as { ref?: unknown; daysSinceActivity?: unknown; level?: unknown };
  const parsedRef = RecordRef.safeParse(d.ref);
  const ref: RecordRef = parsedRef.success ? parsedRef.data : { type: event.object_type, id: event.object_id };
  const level = d.level === "manager" ? "manager" : "owner";
  const days = typeof d.daysSinceActivity === "number" ? d.daysSinceActivity : null;
  const ctx: WriteCtx = { actorType: "system", actorId: "sales-os", reason: `Stale record (${days ?? "no"} days since activity, ${level} level)`, source: "handler:record.stale" };

  const rec = ref.type === "lead" ? await deps.crm.getLead(ref.id) : ref.type === "opportunity" ? await deps.crm.getOpportunity(ref.id) : null;
  if (!rec) { deps.log.warn({ ref }, "record.stale: record not found"); return; }
  const label = "company" in rec ? `${[rec.firstName, rec.lastName].filter(Boolean).join(" ")} (${rec.company})` : rec.name;
  const mgr = await managerId(deps);
  const owner = rec.ownerId ?? mgr;
  if (owner) await deps.notifier.notify(owner, `${ref.type === "opportunity" ? "Deal" : ref.type === "lead" ? "Lead" : "Record"} with no recent activity: ${label} (${days != null ? `${days} days` : "no activity recorded"}). Please follow up.`, briefLink(deps, ref));

  if (level === "manager") {
    if (mgr) {
      await deps.stores.reviews.create({
        kind: "stale_escalation", record: ref, assigneeId: mgr,
        title: `Stale ${ref.type} escalated: ${label}`,
        payload: { daysSinceActivity: days ?? -1, level, ...(rec.ownerId ? { ownerId: rec.ownerId } : {}) },
        // One escalation per stale episode: a new episode (new last activity) gets a new review.
        idempotencyKey: `stale:${ref.type}:${ref.id}:${level}:${staleEpisode(rec)}`,
      });
    }
    const open = await deps.crm.openTasks(ref);
    if (owner && rec.salesOsManaged && !open.some((t) => t.type === "recovery")) {
      await createTaskAudited(deps, recoveryTask(ref, owner, deps.clock.now(), `stale for ${days ?? "unknown"} days; manager escalation`), ctx);
    }
  }
  if (ref.type === "lead" || ref.type === "opportunity") await ensureNextAction(deps, ref, ctx);
};

/**
 * Identifies a stale episode by the record's last human activity (or its stable entry time). Never
 * Modified_Time: Sales OS's own writes bump it and would start a fake new episode each time.
 */
function staleEpisode(rec: Parameters<typeof stableLastActivity>[0]): string {
  const t = stableLastActivity(rec);
  return t === null ? "never" : new Date(t).toISOString();
}
