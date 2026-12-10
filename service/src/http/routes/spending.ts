/**
 * Spending (ops_admin, console only: API keys cannot reach /api/admin/*). See services/spending.ts.
 *   GET /api/admin/spending?month=yyyy-mm   both apps' lines, the fixed bills and the totals for that month (default: this month)
 *   PUT /api/admin/spending/fixed           {costs: FixedCost[]}  replaces the list of fixed monthly bills -> {fixed}
 */
import type { FastifyInstance } from "fastify";
import { requireRole } from "../auth.js";
import { HttpError, type RouteCtx } from "../types.js";
import { user } from "./access.js";
import { fixedListSchema, isMonth, loadFixedCosts, monthOf, saveFixedCosts, spendingView } from "../../services/spending.js";

/** The oldest month that can be asked for: the AI spend log keeps about 13 months. */
export const SPENDING_MONTHS_BACK = 13;

export function registerSpending(api: FastifyInstance, ctx: RouteCtx): void {
  const { deps } = ctx;
  const admin = { preHandler: requireRole("ops_admin") };

  api.get<{ Querystring: { month?: string } }>("/admin/spending", admin, async (req) => {
    const now = deps.clock.now();
    const month = req.query.month ?? monthOf(now);
    if (!isMonth(month)) throw new HttpError(400, "invalid", { message: "month must look like 2026-12" });
    const oldest = monthOf(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - SPENDING_MONTHS_BACK, 1)));
    if (month > monthOf(now)) throw new HttpError(400, "invalid", { message: "That month has not started yet" });
    if (month < oldest) throw new HttpError(400, "invalid", { message: `Spending is kept back to ${oldest}` });
    return spendingView(deps, month);
  });

  api.put<{ Body: { costs?: unknown } | undefined }>("/admin/spending/fixed", admin, async (req) => {
    const parsed = fixedListSchema.safeParse(req.body?.costs);
    if (!parsed.success) {
      const i = parsed.error.issues[0];
      throw new HttpError(400, "invalid", { message: i ? `${i.path.join(".") || "costs"}: ${i.message}` : "costs must be a list of bills" });
    }
    const ids = new Set<string>();
    for (const c of parsed.data) {
      if (ids.has(c.id)) throw new HttpError(400, "invalid", { message: "Two bills have the same id" });
      ids.add(c.id);
    }
    const before = await loadFixedCosts(deps);
    await saveFixedCosts(deps, parsed.data);
    const total = (l: typeof before) => Math.round(l.reduce((s, c) => s + (c.to ? 0 : c.usdPerMonth), 0) * 100) / 100;
    req.activity = { label: `Fixed monthly bills saved: ${parsed.data.length} bill${parsed.data.length === 1 ? "" : "s"}, $${total(parsed.data)} a month still paid (was $${total(before)})` };
    deps.log.info({ event: "spending_fixed_saved", by: user(req).id, bills: parsed.data.length }, "fixed monthly bills saved");
    return { fixed: parsed.data };
  });
}
