/**
 * GET /api/sales-report?month=YYYY-MM (IST month, default this month): conversion by tier, rep ranking, skill matrix. Managers and ops admins only.
 * PUT /api/ad-spend {month, kind: "campaign" | "source" | "utm", key, amount | null}: ad spend for one row of the report's Campaigns,
 * Lead sources or UTM table (null clears it). The report then shows cost per lead, per deal and per won deal (G27). Answers {ok, month, kind, key, before, amount};
 * the report itself is read again with GET. Managers and ops admins only.
 */
import type { FastifyInstance } from "fastify";
import { requireRole } from "../auth.js";
import { HttpError, type RouteCtx } from "../types.js";
import type { RecordRef } from "../../schemas/canonical.js";
import { auditSource, user } from "./access.js";
import { setSpend, spendProblem, type SpendKind } from "../../services/ad-spend.js";
import { currentMonthIst, monthBounds, ownerWorkload, salesReport, statusChanges } from "../../services/sales-report.js";

export function registerSalesReport(api: FastifyInstance, ctx: RouteCtx): void {
  const { deps } = ctx;
  api.get<{ Querystring: { month?: string; fresh?: string } }>("/sales-report", { preHandler: requireRole("manager", "ops_admin") }, async (req) => {
    const month = req.query.month ?? currentMonthIst(deps.clock.now());
    if (!monthBounds(month)) throw new HttpError(400, "invalid_month", { message: "Month must look like 2026-11." });
    return salesReport(deps, month, req.query.fresh === "1");
  });
  api.put<{ Body: { month?: unknown; kind?: unknown; key?: unknown; amount?: unknown } | undefined }>("/ad-spend", { preHandler: requireRole("manager", "ops_admin") }, async (req) => {
    const b = req.body ?? {};
    const month = typeof b.month === "string" ? b.month : "";
    if (!monthBounds(month) || month > currentMonthIst(deps.clock.now())) throw new HttpError(400, "invalid_month", { message: "Month must look like 2026-11 and not be in the future." });
    const amount = b.amount === undefined ? undefined : b.amount;
    if (amount === undefined) throw new HttpError(400, "invalid", { message: "amount is required (a number, or null to clear it)" });
    const problem = spendProblem(b.kind, b.key, amount);
    if (problem) throw new HttpError(400, "invalid", { message: problem });
    const kind = b.kind as SpendKind, key = (b.key as string).trim();
    const by = user(req).id;
    const r = await setSpend(deps, month, kind, key, amount as number | null, by);
    await deps.stores.audit.append({
      record: { type: "ad_spend", id: month } as unknown as RecordRef, action: r.after === null ? "ad_spend_cleared" : "ad_spend_set",
      fields: { [`${kind}: ${key}`.slice(0, 120)]: { before: r.before === null ? null : String(r.before), after: r.after === null ? null : String(r.after) } },
      source: auditSource(req), workflowVersion: deps.env.WORKFLOW_VERSION, actorType: "human", actorId: by,
      reason: `Ad spend for ${kind} "${key}" in ${month}: ${r.before ?? "none"} -> ${r.after ?? "cleared"}`,
    });
    req.activity = { label: `Set ad spend for ${key} in ${month}`, details: { month, kind, key, amount: r.after } };
    return { ok: true, month, kind, key, before: r.before, amount: r.after };
  });
  /** Open leads per owner from the lead mirror (managers and ops admins only). */
  api.get<{ Querystring: { fresh?: string } }>("/owner-workload", { preHandler: requireRole("manager", "ops_admin") }, async (req) => ownerWorkload(deps, req.query.fresh === "1"));
  /** Lead status changes seen in Zoho, last N days (default 7, at most 92): per owner, per new status, and the latest ones. */
  api.get<{ Querystring: { days?: string } }>("/status-changes", { preHandler: requireRole("manager", "ops_admin") }, async (req) => statusChanges(deps, Number(req.query.days ?? 7)));
}
