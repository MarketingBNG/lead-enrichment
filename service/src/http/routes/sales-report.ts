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
import { keyInScope, reportScope } from "../../services/dept-scope.js";
import { setSpend, spendProblem, type SpendKind } from "../../services/ad-spend.js";
import { currentMonthIst, monthBounds, ownerWorkload, salesReport, statusChanges } from "../../services/sales-report.js";

export function registerSalesReport(api: FastifyInstance, ctx: RouteCtx): void {
  const { deps } = ctx;
  api.get<{ Querystring: { month?: string; fresh?: string; department?: string } }>("/sales-report", { preHandler: requireRole("manager", "ops_admin") }, async (req) => {
    const month = req.query.month ?? currentMonthIst(deps.clock.now());
    if (!monthBounds(month)) throw new HttpError(400, "invalid_month", { message: "Month must look like 2026-11." });
    const scope = await reportScope(deps, req, req.query.department);
    const r = await salesReport(deps, month, req.query.fresh === "1");
    if (scope.all) return r;
    // Department: only its people in the rep ranking and skill matrix. Tiers, campaigns, sources and deals stay company-wide.
    return { ...r, reps: r.reps.filter((x) => keyInScope(scope, x.rep)), department: { id: scope.departmentId, name: scope.departmentName } };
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
  api.get<{ Querystring: { fresh?: string; department?: string } }>("/owner-workload", { preHandler: requireRole("manager", "ops_admin") }, async (req) => {
    const scope = await reportScope(deps, req, req.query.department);
    const w = await ownerWorkload(deps, req.query.fresh === "1");
    if (scope.all) return w;
    const rows = w.rows.filter((x) => keyInScope(scope, x.owner) || keyInScope(scope, x.zohoId));
    const totals = rows.reduce((t, x) => ({ open: t.open + x.open, untouched: t.untouched + x.untouched, untouchedOver7d: t.untouchedOver7d + x.untouchedOver7d, calledUntouched: t.calledUntouched + x.calledUntouched, followUpsDue: t.followUpsDue + x.followUpsDue }),
      { open: 0, untouched: 0, untouchedOver7d: 0, calledUntouched: 0, followUpsDue: 0 });
    return { ...w, rows, totals, department: { id: scope.departmentId, name: scope.departmentName } };
  });
  /** Lead status changes seen in Zoho, last N days (default 7, at most 92): per owner, per new status, and the latest ones. */
  api.get<{ Querystring: { days?: string; department?: string } }>("/status-changes", { preHandler: requireRole("manager", "ops_admin") }, async (req) => {
    const scope = await reportScope(deps, req, req.query.department);
    const s = await statusChanges(deps, Number(req.query.days ?? 7), (k) => keyInScope(scope, k));
    if (scope.all) return s;
    const byOwner = s.byOwner.filter((x) => keyInScope(scope, x.owner));
    const byStatus = new Map<string, number>();
    for (const o of byOwner) for (const [st, n] of Object.entries(o.toStatus)) byStatus.set(st, (byStatus.get(st) ?? 0) + n);
    return { ...s, byOwner, total: byOwner.reduce((n, o) => n + o.changes, 0), byStatus: [...byStatus].map(([status, n]) => ({ status, n })).sort((a, b) => b.n - a.n),
      recent: s.recent.filter((x) => keyInScope(scope, x.owner)), department: { id: scope.departmentId, name: scope.departmentName } };
  });
}
