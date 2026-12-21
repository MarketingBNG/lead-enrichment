/**
 * GET /api/overview: the home dashboard. This month's research funnel, why leads were held, spend vs budget,
 * fact-check accuracy and the best leads ready for sales. Read-only; Zoho is only read for the ready list's names.
 */
import type { FastifyInstance } from "fastify";
import { monthRange, researchUsedThisMonth } from "../../research/orchestrator.js";
import { monthUsage, spendFigures, usageUsd, WARN_LEVELS } from "../../research/spend-guard.js";
import { getResearchPause } from "../../research/pause.js";
import { latestAudit } from "../../research/audit.js";
import { tierOfPriority } from "../../core/gate.js";
import { outdatedPassed, outdatedRoleUnknown, researchGaps } from "../../research/gaps.js";
import { enrichReady, readyWithoutEmail } from "../../enrichment/ready.js";
import { isSalesperson, user } from "./access.js";
import { requireRole } from "../auth.js";
import { HttpError } from "../types.js";
import type { RouteCtx } from "../types.js";
import { leadInScope, scopeOf } from "../../services/dept-scope.js";
import { loadAll } from "../../services/allocation.js";

export { usageUsd };

export function registerOverview(api: FastifyInstance, ctx: RouteCtx): void {
  const { deps } = ctx;

  api.post<{ Body: { limit?: number } | undefined }>("/enrichment/enrich-ready", async (req) => {
    if (isSalesperson(req)) throw new HttpError(403, "forbidden", { message: "Only managers and admins can see this." });
    return enrichReady(deps, user(req).id, Math.max(1, Math.min(200, Number(req.body?.limit ?? 200))));
  });
  // Company-wide numbers, spend and other owners' leads: managers and ops only (reps get their own scoped Leads tabs).
  api.get("/overview", { preHandler: requireRole("manager", "ops_admin") }, async (req) => {
    const scope = await scopeOf(deps, req);
    const allocs = scope.all ? {} : await loadAll(deps);
    const now = deps.clock.now();
    const [fromDay, toDay] = monthRange(now);
    const fromIso = `${fromDay}T00:00:00.000Z`, toIso = `${toDay}T00:00:00.000Z`;
    const [o, enrichedLeads, credits, audit, used, sample, ai] = await Promise.all([
      deps.stores.research.overview(fromIso, toIso, 8),
      deps.stores.enrichment.leadsEnrichedInRange(fromIso, toIso),
      deps.stores.enrichment.creditsUsedInRange(fromDay, toDay),
      latestAudit(deps),
      researchUsedThisMonth(deps),
      deps.stores.research.sampleDone(fromIso, 500),
      monthUsage(deps, now),
    ]);
    const readyAll = await Promise.all(o.topPassed.map(async (r) => {
      const lead = await deps.crm.getLead(r.zohoLeadId).catch(() => null);
      // A department manager sees only their department's ready leads (the funnel and spend numbers stay company-wide).
      if (!scope.all && !(lead && leadInScope(scope, lead.ownerId, allocs[r.zohoLeadId]))) return null;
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
    const ready = readyAll.filter((x) => x !== null);
    const r = deps.config.enrichment.research;
    const figures = spendFigures(ai.usage, used, r, now);
    return {
      month: fromDay.slice(0, 7),
      researched: o.passed + o.held + o.failed,
      passed: o.passed, passedFormOnly: o.passedFormOnly, held: o.held, heldFormOnly: o.heldFormOnly, failed: o.failed, researching: o.researching,
      enrichedLeads,
      reasons: Object.entries(o.reasons).map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
      spend: {
        aiUsd: figures.aiUsd,
        budgetUsd: r.monthlyBudgetUsd,
        researchCalls: used, researchCap: r.monthlyCap,
        /** Spend guard: where the month ends at this rate (null in its first two days), share of each limit used, warning level (0, 70 or 90). */
        projectedUsd: figures.projectedUsd, pctBudget: figures.pctBudget, pctCalls: figures.pctCalls, level: figures.level, warnLevels: WARN_LEVELS,
        /** Dollars per feature (research, batch, factcheck, brief, draft, callNotes, other), largest first. */
        byFeature: ai.byFeature,
        /** Set when the spend log started this month: days before it count research runs only. */
        logSince: ai.logSince,
        /** Pause switch for paid research (who, when, why). */
        pause: await getResearchPause(deps, { fresh: true }),
        apolloCredits: credits.find((c) => c.provider === "apollo")?.used ?? 0,
        clayCredits: credits.find((c) => c.provider === "clay")?.used ?? 0,
      },
      accuracy: audit && audit.pct !== null ? { pct: audit.pct, at: audit.at, sampled: audit.sampled, wrong: audit.contradicted, checked: audit.confirmed + audit.contradicted } : null,
      model: deps.env.RESEARCH_LLM_MODEL ?? deps.env.LLM_MODEL,
      // Counts stay company-wide; example lead ids only for people who see every department.
      gaps: ((g) => (scope.all ? g : { ...g, gaps: g.gaps.map((x) => ({ ...x, examples: [] })) }))(researchGaps(sample)),
      readyWithoutEmail: (await readyWithoutEmail(deps)).length,
      roleUnknownOutdated: outdatedRoleUnknown(await deps.stores.research.sampleDone(new Date(now.getTime() - 365 * 86_400_000).toISOString(), 20_000)).length,
      outdatedPassed: outdatedPassed(await deps.stores.research.sampleDone(new Date(now.getTime() - 120 * 86_400_000).toISOString(), 5000)).length,
      ready,
    };
  });
}
