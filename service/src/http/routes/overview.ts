/**
 * GET /api/overview: the home dashboard. This month's research funnel, why leads were held, spend vs budget,
 * fact-check accuracy and the best leads ready for sales. Read-only; Zoho is only read for the ready list's names.
 */
import { saveFreeFacts } from "../../services/free-facts.js";
import type { FastifyInstance } from "fastify";
import type { LlmUsage } from "../../ports/index.js";
import { monthRange, researchUsedThisMonth } from "../../research/orchestrator.js";
import { latestAudit } from "../../research/audit.js";
import { tierOfPriority } from "../../core/gate.js";
import { outdatedPassed, outdatedRoleUnknown, researchGaps } from "../../research/gaps.js";
import { enrichReady, readyWithoutEmail } from "../../enrichment/ready.js";
import { evaluateLead } from "../../research/orchestrator.js";
import { isSalesperson, user } from "./access.js";
import { requireRole } from "../auth.js";
import { HttpError } from "../types.js";
import type { RouteCtx } from "../types.js";
import { RESEARCH_PROMPT_VERSION } from "../../adapters/llm/prompts.js";
import { regateHeld } from "../../research/regate.js";
import { researchPromptFor } from "../../research/handler.js";
import { importResearch } from "../../research/import.js";
import { batchStatus, collectBatch, offServiceIds, submitHeldBatch } from "../../research/batch.js";
import { ResearchLlmOutput } from "../../schemas/research.js";
import { zodToJsonSchema } from "../../adapters/llm/zod-to-json.js";
import { utcDay } from "../../enrichment/orchestrator.js";
import { makeEvent } from "../../util/envelope.js";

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

  /**
   * Re-research leads that passed before the latest research checks (LinkedIn search, public details). Counts against the
   * daily backfill research cap; stops when the cap is hit (click again tomorrow). Never spends Apollo/Clay credits again.
   */
  api.post<{ Body: { limit?: number } | undefined }>("/research/refresh-passed", async (req) => {
    if (isSalesperson(req)) throw new HttpError(403, "forbidden", { message: "managers and ops only" });
    const limit = Math.max(1, Math.min(200, Number(req.body?.limit ?? 100)));
    const since = new Date(deps.clock.now().getTime() - 120 * 86_400_000).toISOString();
    const ids = outdatedPassed(await deps.stores.research.sampleDone(since, 5000));
    const out = { outdated: ids.length, queued: 0, skipped: 0, capped: false };
    for (const id of ids.slice(0, limit)) {
      const r = await evaluateLead(deps, id, { reason: "backfill", requestedBy: user(req).id, force: true, noEnrich: true });
      if (r.status === "research_capped") { out.capped = true; break; }
      if (r.status === "queued") out.queued++; else out.skipped++;
    }
    return out;
  });
  api.post<{ Body: { limit?: number } | undefined }>("/enrichment/enrich-ready", async (req) => {
    if (isSalesperson(req)) throw new HttpError(403, "forbidden", { message: "managers and ops only" });
    return enrichReady(deps, user(req).id, Math.max(1, Math.min(200, Number(req.body?.limit ?? 200))));
  });
  api.post("/research/refresh-role-unknown", async (req) => {
    if (isSalesperson(req)) throw new HttpError(403, "forbidden", { message: "managers and ops only" });
    const since = new Date(deps.clock.now().getTime() - 365 * 86_400_000).toISOString();
    const ids = outdatedRoleUnknown(await deps.stores.research.sampleDone(since, 20_000));
    const out = { outdated: ids.length, queued: 0, skipped: 0, capped: false };
    for (const id of ids) {
      const r = await evaluateLead(deps, id, { reason: "backfill", requestedBy: user(req).id, force: true });
      if (r.status === "research_capped") { out.capped = true; break; }
      if (r.status === "queued") out.queued++; else out.skipped++;
    }
    return out;
  });
  /** Held leads that /research/rerun-held would run: latest research is a hold on an older prompt, past year, off-service leads left out. */
  async function rerunHeldIds(): Promise<string[]> {
    const since = new Date(deps.clock.now().getTime() - 365 * 86_400_000).toISOString();
    const latest = new Map<string, { id: string; at: string; hold: boolean; v: string }>();
    for (const r of await deps.stores.research.sampleDone(since, 20_000)) {
      const cur = latest.get(r.zohoLeadId);
      if (!cur || r.requestedAt > cur.at) latest.set(r.zohoLeadId, { id: r.id, at: r.requestedAt, hold: r.gate?.outcome === "hold", v: r.promptVersion ?? "" });
    }
    const off = await offServiceIds(deps, [...latest].filter(([, r]) => r.hold).map(([id]) => id));
    return [...latest].filter(([id, r]) => r.hold && r.v < RESEARCH_PROMPT_VERSION && !off.has(id)).map(([id]) => id);
  }
  /** Count only (no AI call, no spend): how many leads the re-research would run, so the dialog can quote the real number. */
  api.get<{ Querystring: { limit?: string } }>("/research/rerun-held/preview", async (req) => {
    if (isSalesperson(req)) throw new HttpError(403, "forbidden", { message: "managers and ops only" });
    const limit = Math.min(Math.max(Number(req.query?.limit ?? 500) || 500, 1), 1000);
    const eligible = (await rerunHeldIds()).length;
    return { eligible, willRun: Math.min(eligible, limit), limit };
  });
  /** One-off: research again every held lead whose research predates the current prompt (site reading + Apollo title). */
  api.post<{ Body: { limit?: number } | undefined }>("/research/rerun-held", async (req) => {
    if (isSalesperson(req)) throw new HttpError(403, "forbidden", { message: "managers and ops only" });
    const limit = Math.min(Math.max(Number(req.body?.limit ?? 500), 1), 1000);
    const ids = (await rerunHeldIds()).slice(0, limit);
    const out = { eligible: ids.length, queued: 0, skipped: 0, capped: false };
    for (const id of ids) {
      const r = await evaluateLead(deps, id, { reason: "backfill", requestedBy: user(req).id, force: true, noEnrich: false, dailyCapOverride: 10_000 });
      if (r.status === "research_capped") { out.capped = true; break; }
      if (r.status === "queued") out.queued++; else out.skipped++;
    }
    deps.log.info(out, "re-research of held leads queued");
    return out;
  });
  // ---- Research run outside the app (on a Claude subscription), imported through the normal gate. Managers/ops only. ----
  /** Held leads (latest research is a hold, incl. Tier 0), best score first. */
  api.get("/research/held-ids", async (req) => {
    if (isSalesperson(req)) throw new HttpError(403, "forbidden", { message: "managers and ops only" });
    const held = await deps.stores.research.leadIdsByGate({ gate: "hold" });
    const off = await offServiceIds(deps, held);
    return { ids: held.filter((id) => !off.has(id)) };
  });
  /** The exact prompt the app would send for each lead, plus the answer schema. Reads Zoho and the lead's site; no AI call. */
  api.post<{ Body: { ids?: string[] } }>("/research/import-prep", async (req) => {
    if (isSalesperson(req)) throw new HttpError(403, "forbidden", { message: "managers and ops only" });
    const ids = (req.body?.ids ?? []).map(String).slice(0, 100);
    const leads = await Promise.all(ids.map(async (id) => {
      const lead = await deps.crm.getLead(id).catch(() => null);
      if (!lead) return { id, missing: true };
      const { p } = await researchPromptFor(deps, lead);
      return { id, system: p.system, prompt: p.prompt };
    }));
    return { schema: zodToJsonSchema(ResearchLlmOutput), leads };
  });
  /** Store one externally researched lead: same validation, free Apollo search and gate as app research; no fact check, no enrichment. */
  api.post<{ Body: { zohoLeadId?: string; output?: unknown; model?: string } }>("/research/import", async (req) => {
    if (isSalesperson(req)) throw new HttpError(403, "forbidden", { message: "managers and ops only" });
    const zohoLeadId = String(req.body?.zohoLeadId ?? "");
    if (!zohoLeadId || req.body?.output === undefined) throw new HttpError(400, "invalid", { message: "zohoLeadId and output are required" });
    return importResearch(deps, zohoLeadId, req.body.output, String(req.body.model ?? "subscription"), user(req).id);
  });
  /** Batch API research (half price, results within 24h; imported by the hourly job or the collect call). */
  api.post<{ Body: { limit?: number; ids?: string[] } | undefined }>("/research/batch-held", async (req) => {
    if (isSalesperson(req)) throw new HttpError(403, "forbidden", { message: "managers and ops only" });
    return submitHeldBatch(deps, Number(req.body?.limit ?? 1000), (req.body?.ids ?? []).map(String));
  });
  api.post("/research/batch-collect", async (req) => {
    if (isSalesperson(req)) throw new HttpError(403, "forbidden", { message: "managers and ops only" });
    return collectBatch(deps);
  });
  api.get("/research/batch", async (req) => {
    if (isSalesperson(req)) throw new HttpError(403, "forbidden", { message: "managers and ops only" });
    const s = await batchStatus(deps);
    return s ? { batchId: s.batchId, model: s.model, leads: s.ids.length, submittedAt: s.submittedAt } : null;
  });
  api.post<{ Body: { noEnrich?: boolean } | undefined }>("/research/recheck-held", async (req) => {
    if (isSalesperson(req)) throw new HttpError(403, "forbidden", { message: "managers and ops only" });
    const r = await regateHeld(deps, { force: true, noEnrich: req.body?.noEnrich === true });
    return { checked: r.checked, nowPass: r.nowPass.length };
  });
  // Free Apollo / Clay search facts for leads the app has not researched (title, employer, senior people, Clay company).
  // They fill blank Zoho fields in memory for tiering and for later research. No credits, no AI, Zoho untouched.
  api.post<{ Body: { items?: { zohoLeadId?: string; title?: string; org?: string; seniorPeople?: number; clay?: { name?: string; size?: string | null; country?: string | null; industry?: string | null; linkedin?: string | null } }[] } | undefined }>("/research/free-facts", async (req) => {
    if (isSalesperson(req)) throw new HttpError(403, "forbidden", { message: "managers and ops only" });
    const str = (v: unknown, max = 200) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
    const items = (req.body?.items ?? []).slice(0, 10_000).flatMap((it) => {
      const id = str(it.zohoLeadId, 40); if (!id) return [];
      const title = str(it.title), org = str(it.org), cn = str(it.clay?.name);
      if (!title && !org && !cn) return [];
      return [{ id, ...(title ? { title } : {}), ...(org ? { org } : {}), ...(typeof it.seniorPeople === "number" && it.seniorPeople > 0 ? { seniorPeople: Math.min(it.seniorPeople, 999) } : {}),
        ...(cn ? { clay: { name: cn, size: str(it.clay?.size, 40) ?? null, country: str(it.clay?.country, 80) ?? null, industry: str(it.clay?.industry, 120) ?? null, linkedin: str(it.clay?.linkedin, 300) ?? null } } : {}) }];
    });
    return { stored: await saveFreeFacts(deps, items, deps.clock.now().toISOString()) };
  });
  // Company matches from Clay's FREE company search (looked up outside the app, no credits): stored on the lead's latest
  // research so the gate can use them ("company not found" is dropped when Clay lists the same company). Re-check held leads after.
  api.post<{ Body: { items?: { zohoLeadId?: string; name?: string; size?: string | null; employees?: number | null; country?: string | null; industry?: string | null; linkedin?: string | null }[] } | undefined }>("/research/clay-facts", async (req) => {
    if (isSalesperson(req)) throw new HttpError(403, "forbidden", { message: "managers and ops only" });
    const items = (req.body?.items ?? []).slice(0, 1000);
    const str = (v: unknown, max = 200) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
    let stored = 0, noResearch = 0;
    for (const it of items) {
      const id = str(it.zohoLeadId, 40), name = str(it.name);
      if (!id || !name) continue;
      const rec = (await deps.stores.research.forLead(id, 5)).find((r) => r.status === "done" && r.data);
      if (!rec?.data) { noResearch++; continue; }
      await deps.stores.research.setData(rec.id, { ...rec.data, clayCompany: { name, size: str(it.size, 40), employees: typeof it.employees === "number" ? it.employees : null,
        country: str(it.country, 80), industry: str(it.industry, 120), linkedin: str(it.linkedin, 300), at: deps.clock.now().toISOString() } });
      stored++;
    }
    return { stored, noResearch };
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
