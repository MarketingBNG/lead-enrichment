/**
 * Zoho leads (read-only) with Sales OS enrichment.
 *   GET  /api/leads?search=&status=&enriched=yes|no&cursor=   salesperson: own leads only
 *   GET  /api/leads/:id                                         lead + merged profile (provenance) + history
 *   POST /api/leads/:id/enrich {force?, includeExcluded?}       queue on_demand (per-user daily cap); force/includeExcluded: manager/ops only
 *   GET  /api/enrichment/usage                                  today's credits, caps, queue counts
 */
import type { FastifyInstance } from "fastify";
import type { RouteCtx } from "../types.js";
import { HttpError } from "../types.js";
import { isSalesperson, loadOwnedRecord, ownerKey, user } from "./access.js";
import { activeEnrichers, enqueueEnrichment, utcDay } from "../../enrichment/orchestrator.js";
import { getEnrichedProfile } from "../../enrichment/profile.js";
import type { EnrichmentRecord } from "../../ports/index.js";

const PAGE = 50;
const lastDone = (h: EnrichmentRecord[]) => h.find((r) => r.status === "done");

export function registerLeads(api: FastifyInstance, ctx: RouteCtx): void {
  const { deps } = ctx;

  api.get<{ Querystring: { search?: string; status?: string; enriched?: string; cursor?: string } }>("/leads", async (req) => {
    const q = req.query;
    const r = await deps.crm.listLeads({
      ...(q.search ? { search: String(q.search).slice(0, 100) } : {}),
      ...(q.status ? { status: String(q.status) } : {}),
      ...(isSalesperson(req) ? { ownerId: ownerKey(user(req)) } : {}),
      cursor: q.cursor ?? null, limit: PAGE, order: "created_desc",
    });
    const hist = await deps.stores.enrichment.forLeads(r.items.map((l) => l.id));
    let items = r.items.map((l) => {
      const h = hist[l.id] ?? [];
      const done = lastDone(h);
      return {
        ...l,
        enrichment: {
          status: h[0]?.status ?? "none",
          lastEnrichedAt: done ? (done.completedAt ?? done.requestedAt) : null,
          providers: [...new Set(h.filter((x) => x.status === "done").map((x) => x.provider))],
        },
      };
    });
    // Applied to the current page only (enrichment lives in Sales OS, not in Zoho).
    if (q.enriched === "yes") items = items.filter((i) => i.enrichment.lastEnrichedAt !== null);
    if (q.enriched === "no") items = items.filter((i) => i.enrichment.lastEnrichedAt === null);
    return { items, nextCursor: r.nextCursor };
  });

  api.get<{ Params: { id: string } }>("/leads/:id", async (req) => {
    const lead = await loadOwnedRecord(deps, req, { type: "lead", id: req.params.id });
    const [profile, history] = await Promise.all([
      getEnrichedProfile(deps, req.params.id),
      deps.stores.enrichment.forLead(req.params.id, 50),
    ]);
    // raw provider payloads stay server-side
    return { lead, profile, history: history.map(({ data: _d, ...h }) => h) };
  });

  api.post<{ Params: { id: string }; Body: { force?: boolean; includeExcluded?: boolean } | undefined }>("/leads/:id/enrich", async (req, reply) => {
    const force = req.body?.force === true;
    const includeExcluded = force && req.body?.includeExcluded === true;
    if ((force || req.body?.includeExcluded === true) && isSalesperson(req)) throw new HttpError(403, "forbidden", { message: "force is manager or ops only" });
    const lead = await loadOwnedRecord(deps, req, { type: "lead", id: req.params.id });
    const res = await enqueueEnrichment(deps, req.params.id, {
      reason: "on_demand", requestedBy: user(req).id, force, includeExcluded, lead: lead as never,
    });
    const code = res.status === "queued" ? 202 : res.status === "capped" || res.status === "user_capped" || res.status === "too_soon" ? 429 : 200;
    return reply.code(code).send(res);
  });

  api.get("/enrichment/usage", async () => {
    const e = deps.config.enrichment;
    const day = utcDay(deps.clock.now());
    return {
      day,
      providers: activeEnrichers(deps).map((x) => x.provider),
      caps: { new: e.newLeadDailyCap, backfill: e.backfillDailyCap, on_demand: e.onDemandDailyCap, on_demand_per_user: e.onDemandPerUserDailyCap },
      used: await deps.stores.enrichment.creditsUsed(day),
      queue: await deps.stores.enrichment.countByStatus(),
      refreshDays: e.refreshDays,
    };
  });
}
