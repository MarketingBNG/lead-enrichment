/**
 * Lead tracker for department heads (read-only; managers and ops admins only, scoped to the manager's department).
 * GET /api/lead-tracker?days=30&department=  : every lead created in the window, per salesperson: called, speed, emails / WhatsApp
 *   marked sent, follow-ups, quotes, status. Unknowns are listed in `gaps`.
 * GET /api/lead-tracker/:id : one lead's full flow (calls with notes, email after call, follow-ups, WhatsApp, Fireflies, quote, status).
 */
import type { FastifyInstance } from "fastify";
import { requireRole } from "../auth.js";
import { HttpError, type RouteCtx } from "../types.js";
import { leadInScope, reportScope } from "../../services/dept-scope.js";
import { loadAll } from "../../services/allocation.js";
import { leadTrack, trackerOverview } from "../../services/lead-tracker.js";

export function registerLeadTracker(api: FastifyInstance, ctx: RouteCtx): void {
  const { deps } = ctx;
  api.get<{ Querystring: { days?: string; department?: string } }>("/lead-tracker", { preHandler: requireRole("manager", "ops_admin") }, async (req) => {
    const scope = await reportScope(deps, req, req.query.department);
    const r = await trackerOverview(deps, Number(req.query.days ?? 30), (ownerId, alloc) => leadInScope(scope, ownerId, alloc ?? null));
    return scope.all ? r : { ...r, department: { id: scope.departmentId, name: scope.departmentName } };
  });
  api.get<{ Params: { id: string }; Querystring: { department?: string } }>("/lead-tracker/:id", { preHandler: requireRole("manager", "ops_admin") }, async (req) => {
    const scope = await reportScope(deps, req, req.query.department);
    const t = await leadTrack(deps, req.params.id);
    if (!t) throw new HttpError(404, "not_found");
    if (!scope.all) {
      const lead = await deps.crm.getLead(req.params.id);
      const alloc = (await loadAll(deps).catch(() => ({})) as Record<string, Parameters<typeof leadInScope>[2]>)[req.params.id];
      if (!leadInScope(scope, lead?.ownerId, alloc ?? null)) throw new HttpError(403, "forbidden");
    }
    return t;
  });
}
