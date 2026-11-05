/** GET /api/queue: open next actions for the current user across their active leads and opportunities. */
import type { FastifyInstance } from "fastify";
import type { NextAction, RecordRef } from "../../schemas/canonical.js";
import type { RouteCtx } from "../types.js";
import { ownerKey, user } from "./access.js";

export function registerQueue(api: FastifyInstance, ctx: RouteCtx): void {
  const { deps } = ctx;
  api.get("/queue", async (req) => {
    const me = ownerKey(user(req));
    const [leads, opps] = await Promise.all([deps.crm.listActiveLeads(), deps.crm.listActiveOpportunities()]);
    const records: { ref: RecordRef; title: string }[] = [
      ...leads.filter((l) => l.ownerId === me).map((l) => ({
        ref: { type: "lead" as const, id: l.id },
        title: [[l.firstName, l.lastName].filter(Boolean).join(" "), l.company].filter(Boolean).join(" - "),
      })),
      ...opps.filter((o) => o.ownerId === me).map((o) => ({ ref: { type: "opportunity" as const, id: o.id }, title: o.name })),
    ];
    const now = deps.clock.now().getTime();
    const items: (NextAction & { recordTitle: string; overdue: boolean })[] = [];
    for (const r of records) {
      for (const t of await deps.crm.openTasks(r.ref)) {
        if (t.status !== "open" || t.ownerId !== me) continue;
        items.push({ ...t, recordTitle: r.title, overdue: Date.parse(t.dueAt) < now });
      }
    }
    items.sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt));
    return { items };
  });
}
