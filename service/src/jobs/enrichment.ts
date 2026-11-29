import type { ListLeadsOptions } from "../ports/index.js";
/**
 * Gradual enrichment jobs (read Zoho, never write it). With enrichment.gate.enabled (default) both jobs call
 * evaluateLead (research first; credits only on a pass) and the backfill budget is the research backfill cap.
 *  - newLeadsSync: leads created after the kv cursor -> enqueue reason "new" (cap enrichment.newLeadDailyCap).
 *    First run with no cursor starts at "now", so the existing leads are not treated as new.
 *  - enrichmentBackfill: active existing leads newest first, excluding enrichment.excludedStatuses and converted
 *    leads, skipping those attempted within refreshDays, until today's backfill budget is used up.
 *    Safe to run hourly: it only spends what is left of the daily cap.
 */
import { collectBatch } from "../research/batch.js";
import type { Deps } from "../deps.js";
import { activeEnrichers, capFor, enqueueEnrichment, isExcluded, recentlyAttempted, utcDay } from "../enrichment/orchestrator.js";
import { decideGate, triage } from "../core/gate.js";
import { regateHeld, retryNotFoundWithSite } from "../research/regate.js";
import { evaluateLead, recentlyResearched, researchCapFor } from "../research/orchestrator.js";

export const NEW_LEADS_CURSOR_KEY = "enrichment:newLeads:cursor";
const PAGE = 100;
const MAX_PAGES = 50;

/**
 * Backfill scope in priority order: one group per includedStatuses entry (e.g. Untouched, then Not Reachable,
 * then Dead), each newest first; a later group is read only after the earlier ones have nothing left to do.
 * No includedStatuses: one group of everything but excludedStatuses.
 */
function statusGroups(e: { includedStatuses: string[]; excludedStatuses: string[] }): Pick<ListLeadsOptions, "includeStatuses" | "excludeStatuses" | "status">[] {
  if (!e.includedStatuses.length) return [{ excludeStatuses: e.excludedStatuses }];
  // The first group also takes leads with no status yet.
  return e.includedStatuses.map((s, i) => (i === 0 ? { includeStatuses: [s] } : { status: s }));
}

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
      if (deps.config.enrichment.gate.enabled) {
        const res = await evaluateLead(deps, lead.id, { reason: "new", lead });
        if (res.status === "queued" || res.status === "passed") queued++;
        if (res.status === "research_capped") capped++;
        continue;
      }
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
  if (deps.config.enrichment.gate.enabled) return gatedBackfill(deps);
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
  let scanned = 0, queued = 0;
  for (const group of statusGroups(e)) {
  if (remaining <= 0) break;
  let page: string | null = null;
  for (let i = 0; i < MAX_PAGES && remaining > 0; i++) {
    const r = await deps.crm.listLeads({ ...group, excludeConverted: true, order: "created_desc", cursor: page, limit: PAGE });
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
  }
  return { scanned, queued, remaining };
}

/**
 * Research stuck in "requested" for over an hour (the service restarted mid-call): mark it failed so the lead
 * leaves "Researching" and is retried automatically (the usual failed-research retry).
 */
export async function failStuckResearch(deps: Deps, opts: { before?: string; onDemandOnly?: boolean; why?: string } = {}): Promise<number> {
  const before = opts.before ?? new Date(deps.clock.now().getTime() - 3_600_000).toISOString();
  const stuck = (await deps.stores.research.stuckRequested(before)).filter((r) => !opts.onDemandOnly || r.reason === "on_demand");
  let n = 0;
  for (const rec of stuck) {
    const lead = await deps.crm.getLead(rec.zohoLeadId).catch(() => null);
    const tier0 = lead ? triage(lead, deps.config) : { dm: "unknown" as const, holdReasons: [] };
    const base = lead ? decideGate({ lead, tier0, cfg: deps.config, now: deps.clock.now() }) : undefined;
    const gate = base ? { ...base, outcome: "hold" as const, reasons: [...new Set([...tier0.holdReasons, "research_failed"])] } : undefined;
    if (await deps.stores.research.complete(rec.id, { status: "failed", ...(gate ? { gate } : {}), error: opts.why ?? "timed out (no result within an hour); retried automatically" })) n++;
  }
  if (n) deps.log.warn({ count: n }, "stuck research marked failed");
  return n;
}

/** Backfill with the research gate: spends what is left of today's research backfill cap. */
async function gatedBackfill(deps: Deps): Promise<{ scanned: number; queued: number; remaining: number }> {
  await failStuckResearch(deps).catch((err) => deps.log.warn({ err: String(err) }, "stuck research sweep failed"));
  // A finished Batch API research run (half price) is imported here.
  await collectBatch(deps).catch((err) => deps.log.warn({ err: String(err) }, "research batch collect failed"));
  // Free: after a gate-rule change, re-check held leads against their stored research (once per rules version).
  await regateHeld(deps).catch((err) => deps.log.warn({ err: String(err) }, "re-check of held leads failed"));
  // Up to half of today's backfill research: "company not found" holds whose website actually loads.
  await retryNotFoundWithSite(deps, Math.ceil(researchCapFor(deps, "backfill") / 2))
    .catch((err) => deps.log.warn({ err: String(err) }, "retry of not-found leads failed"));
  const e = deps.config.enrichment;
  const day = utcDay(deps.clock.now());
  const cap = researchCapFor(deps, "backfill");
  const remainingBudget = async () =>
    Math.max(0, cap - ((await deps.stores.enrichment.creditsUsed(day)).find((u) => u.provider === "research" && u.bucket === "backfill")?.used ?? 0));
  let remaining = await remainingBudget();
  let scanned = 0, queued = 0;
  for (const [gi, group] of statusGroups(e).entries()) {
  if (remaining <= 0) break;
  // Resume where the last run stopped, so leads past the first MAX_PAGES x PAGE are reached too; "" = a pass finished, start over.
  const cursorKey = `enrichment:backfill:cursor:${gi}`;
  let page: string | null = (await deps.stores.kv.get(cursorKey)) || null;
  for (let i = 0; i < MAX_PAGES && remaining > 0; i++) {
    const pageStart: string | null = page;
    const r = await deps.crm.listLeads({ ...group, excludeConverted: true, order: "created_desc", cursor: page, limit: PAGE });
    const ids = r.items.map((l) => l.id);
    const [rhist, ehist] = await Promise.all([deps.stores.research.forLeads(ids), deps.stores.enrichment.forLeads(ids)]);
    const now = deps.clock.now();
    for (const lead of r.items) {
      if (remaining <= 0) break;
      scanned++;
      if (isExcluded(deps, lead) || recentlyResearched(rhist[lead.id] ?? [], now, e.research.refreshDays)
        || recentlyAttempted(ehist[lead.id] ?? [], now, e.refreshDays)) continue;
      const res = await evaluateLead(deps, lead.id, { reason: "backfill", lead });
      if (res.status === "queued" || res.status === "passed") queued++;
      if (res.status === "research_capped") { remaining = 0; break; }
      remaining = await remainingBudget();
    }
    page = r.nextCursor;
    // Budget used up mid-page: rescan that page next time (its done leads are skipped cheaply).
    await deps.stores.kv.set(cursorKey, remaining <= 0 ? (pageStart ?? "") : (page ?? ""));
    if (!page) break;
  }
  }
  return { scanned, queued, remaining };
}
