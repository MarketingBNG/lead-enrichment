/** GET /api/sales-report?month=YYYY-MM (IST month, default this month): conversion by tier, rep ranking, skill matrix. Managers and ops admins only. */
import type { FastifyInstance } from "fastify";
import { requireRole } from "../auth.js";
import { HttpError, type RouteCtx } from "../types.js";
import { currentMonthIst, monthBounds, ownerWorkload, salesReport, statusChanges } from "../../services/sales-report.js";

export function registerSalesReport(api: FastifyInstance, ctx: RouteCtx): void {
  const { deps } = ctx;
  api.get<{ Querystring: { month?: string; fresh?: string } }>("/sales-report", { preHandler: requireRole("manager", "ops_admin") }, async (req) => {
    const month = req.query.month ?? currentMonthIst(deps.clock.now());
    if (!monthBounds(month)) throw new HttpError(400, "invalid_month", { message: "Month must look like 2026-11." });
    return salesReport(deps, month, req.query.fresh === "1");
  });
  /** Open leads per owner from the lead mirror (managers and ops admins only). */
  api.get<{ Querystring: { fresh?: string } }>("/owner-workload", { preHandler: requireRole("manager", "ops_admin") }, async (req) => ownerWorkload(deps, req.query.fresh === "1"));
  /** Lead status changes seen in Zoho, last N days (default 7, at most 92): per owner, per new status, and the latest ones. */
  api.get<{ Querystring: { days?: string } }>("/status-changes", { preHandler: requireRole("manager", "ops_admin") }, async (req) => statusChanges(deps, Number(req.query.days ?? 7)));
}
