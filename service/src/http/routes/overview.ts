/**
 * GET /api/overview: the home dashboard. This month's research funnel, why leads were held, spend vs budget,
 * fact-check accuracy and the best leads ready for sales. Read-only; Zoho is only read for the ready list's names.
 */
import type { FastifyInstance } from "fastify";
import type { LlmUsage } from "../../ports/index.js";
import { monthRange, researchUsedThisMonth } from "../../research/orchestrator.js";
import { latestAudit } from "../../research/audit.js";
import { tierOfPriority } from "../../core/gate.js";
import { outdatedPassed, outdatedRoleUnknown, researchGaps } from "../../research/gaps.js";
import { enrichReady, readyWithoutEmail } from "../../enrichment/ready.js";
import { isSalesperson, user } from "./access.js";
import { requireRole } from "../auth.js";
import { HttpError } from "../types.js";
import type { RouteCtx } from "../types.js";

/** List prices, $ per million tokens (cache write 1.25x input, cache read 0.1x input) + $10 per 1,000 web searches. */
const PRICES: Array<[RegExp, { in: number; out: number }]> = [
  [/haiku-5-5/, { in: 0.1, out: 0.5 }],
  [/sonnet-5/, { in: 2, out: 10 }],
  [/opus-5-5/, { in: 4, out: 20 }],
  [/opus/, { in: 5, out: 25 }],
  [/fable/, { in: 10, out: 50 }],
];
export function usageUsd(u: LlmUsage & { model: string }): number {
  const p = PRICES.find(([re]) => re.test(u.model))?.[1] ?? { in: 2, out: 10 };
  return (u.inputTokens * p.in + u.cacheWriteTokens * p.in * 1.25 + u.cacheReadTokens * p.in * 0.1 + u.outputTokens * p.out) / 1e6 + u.webSearches * 0.01;
}

export function registerOverview(api: FastifyInstance, ctx: RouteCtx): void {
  const { deps } = ctx;

  api.post<{ Body: { limit?: number } | undefined }>("/enrichment/enrich-ready", async (req) => {
    if (isSalesperson(req)) throw new HttpError(403, "forbidden", { message: "managers and ops only" });
    return enrichReady(deps, user(req).id, Math.max(1, Math.min(200, Number(req.body?.limit ?? 200))));
  });
  // Company-wide numbers, spend and other owners' leads: managers and ops only (reps get their own scoped Leads tabs).
  api.get("/overview", { preHandler: requireRole("manager", "ops_admin") }, async () => {
    const now = deps.clock.now();
    const [fromDay, toDay] = monthRange(now);
    const fromIso = `${fromDay}T00:00:00.000Z`, toIso = `${toDay}T00:00:00.000Z`;
    const [o, enrichedLeads, credits, audit, used, sample] = await Promise.all([
      deps.stores.research.overview(fromIso, toIso, 8),
      deps.stores.enrichment.leadsEnrichedInRange(fromIso, toIso),
      deps.stores.enrichment.creditsUsedInRange(fromDay, toDay),
      latestAudit(deps),
      researchUsedThisMonth(deps),
      deps.stores.research.sampleDone(fromIso, 500),
    ]);
    const ready = await Promise.all(o.topPassed.map(async (r) => {
      const lead = await deps.crm.getLead(r.zohoLeadId).catch(() => null);
      const dm = r.data?.decisionMakers?.find((c) => c.decisionMaker === "yes") ?? r.data?.decisionMakers?.[0];
      const t = r.data?.triggers?.[0];
      return {
        leadId: r.zohoLeadId,
        name: lead ? [lead.firstName, lead.lastName].filter(Boolean).join(" ") : null,
        title: lead?.title ?? r.data?.poc.confirmedTitle ?? null,
        company: lead?.company ?? null,
        tier: tierOfPriority(r.gate?.priority),
        preScore: r.gate?.preScore ?? null,
        trigger: t ? { type: t.type, detail: t.detail } : null,
        noFinanceHead: r.data?.financeTeam?.hasFinanceHead === "no",
        decisionMaker: dm ? { name: dm.name, title: dm.title } : null,
        researchedAt: r.completedAt ?? r.requestedAt,
      };
    }));
    const r = deps.config.enrichment.research;
    return {
      month: fromDay.slice(0, 7),
      researched: o.passed + o.held + o.failed,
      passed: o.passed, passedFormOnly: o.passedFormOnly, held: o.held, heldFormOnly: o.heldFormOnly, failed: o.failed, researching: o.researching,
      enrichedLeads,
      reasons: Object.entries(o.reasons).map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
      spend: {
        aiUsd: Math.round(o.usage.reduce((s, u) => s + usageUsd(u), 0) * 100) / 100,
        budgetUsd: r.monthlyBudgetUsd,
        researchCalls: used, researchCap: r.monthlyCap,
        apolloCredits: credits.find((c) => c.provider === "apollo")?.used ?? 0,
        clayCredits: credits.find((c) => c.provider === "clay")?.used ?? 0,
      },
      accuracy: audit && audit.pct !== null ? { pct: audit.pct, at: audit.at, sampled: audit.sampled, wrong: audit.contradicted, checked: audit.confirmed + audit.contradicted } : null,
      model: deps.env.RESEARCH_LLM_MODEL ?? deps.env.LLM_MODEL,
      gaps: researchGaps(sample),
      readyWithoutEmail: (await readyWithoutEmail(deps)).length,
      roleUnknownOutdated: outdatedRoleUnknown(await deps.stores.research.sampleDone(new Date(now.getTime() - 365 * 86_400_000).toISOString(), 20_000)).length,
      outdatedPassed: outdatedPassed(await deps.stores.research.sampleDone(new Date(now.getTime() - 120 * 86_400_000).toISOString(), 5000)).length,
      ready,
    };
  });
}
