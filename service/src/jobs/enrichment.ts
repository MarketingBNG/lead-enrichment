/**
 * Gradual enrichment jobs (read Zoho, never write it):
 *  - newLeadsSync: leads created after the kv cursor -> enqueue reason "new" (cap enrichment.newLeadDailyCap).
 *    First run with no cursor starts at "now", so the existing leads are not treated as new.
 *  - enrichmentBackfill: active existing leads newest first, excluding enrichment.excludedStatuses and converted
 *    leads, skipping those attempted within refreshDays, until today's backfill budget is used up.
 *    Safe to run hourly: it only spends what is left of the daily cap.
 */
import type { Deps } from "../deps.js";
import { activeEnrichers, capFor, enqueueEnrichment, isExcluded, recentlyAttempted, utcDay } from "../enrichment/orchestrator.js";

export const NEW_LEADS_CURSOR_KEY = "enrichment:newLeads:cursor";
const PAGE = 100;
const MAX_PAGES = 50;

export async function newLeadsSync(deps: Deps): Promise<{ seen: number; queued: number; capped: number; cursor: string }> {
  const now = deps.clock.now().toISOString();
  const cursor = await deps.stores.kv.get(NEW_LEADS_CURSOR_KEY);
  if (!cursor) { await deps.stores.kv.set(NEW_LEADS_CURSOR_KEY, now); return { seen: 0, queued: 0, capped: 0, cursor: now }; }
  let seen = 0, queued = 0, capped = 0, maxCreated = cursor, page: string | null = null;
  for (let i = 0; i < MAX_PAGES; i++) {
    const r = await deps.crm.listLeads({ createdAfter: cursor, order: "created_asc", cursor: page, limit: PAGE });
    for (const lead of r.items) {
      seen++;
      if (lead.createdAt && lead.createdAt > maxCreated) maxCreated = lead.createdAt;
      const res = await enqueueEnrichment(deps, lead.id, { reason: "new", lead });
      if (res.status === "queued") queued++;
      if (res.status === "capped") capped++;
    }
    page = r.nextCursor;
    if (!page) break;
  }
  // Capped new leads are not lost: they are older than the cursor afterwards and the backfill picks them up.
  await deps.stores.kv.set(NEW_LEADS_CURSOR_KEY, maxCreated);
  return { seen, queued, capped, cursor: maxCreated };
}

export async function enrichmentBackfill(deps: Deps): Promise<{ scanned: number; queued: number; remaining: number }> {
  const e = deps.config.enrichment;
  const providers = activeEnrichers(deps).map((x) => x.provider);
  if (providers.length === 0) return { scanned: 0, queued: 0, remaining: 0 };
  const day = utcDay(deps.clock.now());
  const cap = capFor(deps, "backfill");
  const remainingBudget = async () => {
    const used = await deps.stores.enrichment.creditsUsed(day);
    // Leads still affordable for at least one provider.
    return Math.max(0, ...providers.map((p) => cap - (used.find((u) => u.provider === p && u.bucket === "backfill")?.used ?? 0)));
  };
  let remaining = await remainingBudget();
  let scanned = 0, queued = 0, page: string | null = null;
  for (let i = 0; i < MAX_PAGES && remaining > 0; i++) {
    const r = await deps.crm.listLeads({ excludeStatuses: e.excludedStatuses, excludeConverted: true, order: "created_desc", cursor: page, limit: PAGE });
    const hist = await deps.stores.enrichment.forLeads(r.items.map((l) => l.id));
    for (const lead of r.items) {
      if (remaining <= 0) break;
      scanned++;
      if (isExcluded(deps, lead) || recentlyAttempted(hist[lead.id] ?? [], deps.clock.now(), e.refreshDays)) continue;
      const res = await enqueueEnrichment(deps, lead.id, { reason: "backfill", lead });
      if (res.status === "queued") queued++;
      if (res.status === "capped") { remaining = 0; break; }
      remaining = await remainingBudget();
    }
    page = r.nextCursor;
    if (!page) break;
  }
  return { scanned, queued, remaining };
}
