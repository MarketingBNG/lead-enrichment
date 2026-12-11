/**
 * Spending (ops_admin, console only: API keys cannot reach /api/admin/*). See services/spending.ts.
 *   GET /api/admin/spending?month=yyyy-mm   both apps' lines and the totals for that month (default: this month)
 */
import type { FastifyInstance } from "fastify";
import { requireRole } from "../auth.js";
import { HttpError, type RouteCtx } from "../types.js";
import { isMonth, monthOf, spendingView } from "../../services/spending.js";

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
}
