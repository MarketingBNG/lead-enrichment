/**
 * Handler for "outreach.response" (spec §7): the prospect replied. Status -> engaged (only from
 * assigned/contacted), sequence tasks closed, a response task created, pending drafts superseded.
 * Nothing else is published: the rep decides the reply.
 */
import type { Handler } from "../deps.js";
import { Channel, type Lead, type RecordRef } from "../schemas/canonical.js";
import { responseTask } from "../core/index.js";
import { completeTaskAudited, createTaskAudited, updateLeadAudited, type WriteCtx } from "../services/writes.js";
import { isSequenceTask, managerId, mirrorLeadNextAction } from "../services/outreach.js";
import { ensureNextAction } from "../services/next-action.js";

export const handle: Handler = async (deps, event) => {
  const d = event.data as { channel?: unknown; note?: unknown; messageId?: unknown };
  const channel = Channel.catch("email").parse(d.channel);
  const ctx: WriteCtx = { actorType: "system", actorId: "sales-os", reason: `Prospect responded via ${channel}`, source: "handler:outreach.response" };
  if (event.object_type !== "lead" && event.object_type !== "opportunity") return;
  const ref: RecordRef = { type: event.object_type, id: event.object_id };
  const rec = ref.type === "lead" ? await deps.crm.getLead(ref.id) : await deps.crm.getOpportunity(ref.id);
  if (!rec) { deps.log.warn({ ref }, "outreach.response: record not found"); return; }
  if (!rec.salesOsManaged) { deps.log.info({ ref }, "outreach.response: unmanaged legacy record; no writes"); return; }

  let lead: Lead | null = ref.type === "lead" ? (rec as Lead) : null;
  if (lead) {
    const patch: Partial<Lead> = { lastContactedAt: deps.clock.now().toISOString() };
    if (lead.status === "assigned" || lead.status === "contacted") patch.status = "engaged";
    lead = await updateLeadAudited(deps, lead.id, patch, ctx, lead);
  }

  const open = await deps.crm.openTasks(ref);
  for (const t of open.filter(isSequenceTask)) await completeTaskAudited(deps, t, ctx);
  if (!open.some((t) => t.type === "response")) {
    const owner = rec.ownerId ?? (await managerId(deps));
    if (owner) await createTaskAudited(deps, responseTask(ref, owner, deps.clock.now(), channel), ctx);
  }

  const pending = await deps.stores.reviews.list({ kind: "outreach_draft", status: "pending", limit: 1000 });
  for (const r of pending) if (r.record.type === ref.type && r.record.id === ref.id) await deps.stores.reviews.supersede(r.id);

  if (lead) await mirrorLeadNextAction(deps, lead, ctx);
  await ensureNextAction(deps, ref, ctx);
};
