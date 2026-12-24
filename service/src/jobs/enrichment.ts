import { copyNewLeads } from "../services/lead-mirror.js";
import type { ListLeadsOptions } from "../ports/index.js";
import { actionStatuses } from "../core/needs-action.js";
import { rawZohoStatus } from "../enrichment/normalize.js";
import { logActivity } from "../services/activity.js";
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
import { decideGate, failedResearchGate, triage } from "../core/gate.js";
import { recheckReadySites, regateHeld, retryNotFoundWithSite } from "../research/regate.js";
import { pdlDaily } from "../research/pdl-daily.js";
import { clayDaily } from "../research/clay-daily.js";
import { evaluateLead, recentlyResearched, researchCapFor, researchAvailable } from "../research/orchestrator.js";
import { aiKeyUsable } from "../research/credit-retry.js";
import { statusGroup } from "../core/status-groups.js";

export const NEW_LEADS_CURSOR_KEY = "enrichment:newLeads:cursor";
const PAGE = 100;
const MAX_PAGES = 50;

/**
 * Backfill scope in priority order: one group per includedStatuses entry (e.g. Untouched, then Not Reachable,
 * then Dead), each newest first; a later group is read only after the earlier ones have nothing left to do.
 * No includedStatuses: one group of everything but excludedStatuses.
 */
export function statusGroups(e: { includedStatuses: string[]; excludedStatuses: string[] }): Pick<ListLeadsOptions, "includeStatuses" | "excludeStatuses" | "status">[] {
  if (!e.includedStatuses.length) return [{ excludeStatuses: e.excludedStatuses }];
  // First, the leads reps must call (Needs action: Untouched, Not Reachable, Follow-up) together, newest first; this group also
  // takes leads with no status yet. Then every other researched status (Dead Lead...), one at a time.
  const action = e.includedStatuses.filter((s) => actionStatuses().includes(s));
  const rest = e.includedStatuses.filter((s) => !action.includes(s));
  return [...(action.length ? [{ includeStatuses: action }] : []), ...rest.map((s, i) => (i === 0 && !action.length ? { includeStatuses: [s] } : { status: s }))];
}

export async function newLeadsSync(deps: Deps): Promise<{ seen: number; queued: number; capped: number; cursor: string }> {
  const now = deps.clock.now().toISOString();
  const cursor = await deps.stores.kv.get(NEW_LEADS_CURSOR_KEY);
  if (!cursor) { await deps.stores.kv.set(NEW_LEADS_CURSOR_KEY, now); return { seen: 0, queued: 0, capped: 0, cursor: now }; }
  // Every AI key is out of credit: researching would only create failed rows. Leave the cursor so these leads are picked up later.
  if (deps.config.enrichment.gate.enabled && researchAvailable(deps) && !(await aiKeyUsable(deps))) {
    deps.log.warn("new-lead sync paused: no AI key can serve a call");
    return { seen: 0, queued: 0, capped: 0, cursor };
  }
  let seen = 0, queued = 0, capped = 0, maxCreated = cursor, page: string | null = null, stop = false;
  for (let i = 0; i < MAX_PAGES && !stop; i++) {
    const r = await deps.crm.listLeads({ createdAfter: cursor, order: "created_asc", cursor: page, limit: PAGE });
    await copyNewLeads(deps, r.items);
    for (const lead of r.items) {
      seen++;
      if (deps.config.enrichment.gate.enabled) {
        const res = await evaluateLead(deps, lead.id, { reason: "new", lead });
        if (res.status === "research_capped") {
          // Daily/monthly cap hit: keep the cursor just before this lead (not past it) so the next run retries it and the
          // newer ones. Leads already done are skipped by the recent-research check. The backfill would reach them only after weeks.
          capped++;
          const t = lead.createdAt ? Date.parse(lead.createdAt) : NaN;
          // Always before the capped lead, even when an earlier lead shares its second (Created_Time > cursor is strict).
          if (Number.isFinite(t)) maxCreated = new Date(t - 1000).toISOString();
          stop = true;
          break;
        }
        if (lead.createdAt && lead.createdAt > maxCreated) maxCreated = lead.createdAt;
        if (res.status === "queued" || res.status === "passed") queued++;
        continue;
      }
      if (lead.createdAt && lead.createdAt > maxCreated) maxCreated = lead.createdAt;
      const res = await enqueueEnrichment(deps, lead.id, { reason: "new", lead });
      if (res.status === "queued") queued++;
      if (res.status === "capped") capped++;
    }
    page = r.nextCursor;
    if (!page) break;
  }
  // Capped new leads are not lost: the cursor stops just before the first capped lead, so the next run retries it.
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
 * leaves "Researching". new/backfill leads are re-queued at once (up to STUCK_REQUEUE_MAX per run; opts.requeue, default on),
 * since nothing else would reach them again: the new-lead cursor has moved on and the backfill cursor takes weeks to wrap.
 * A row that never reached the AI (no dispatch marker, e.g. rate-limited and dead-lettered) gets its reserved credit back.
 */
const STUCK_REQUEUE_MAX = 50;
export async function failStuckResearch(deps: Deps, opts: { before?: string; onDemandOnly?: boolean; why?: string; requeue?: boolean; skipDispatchedAfter?: string } = {}): Promise<number> {
  const before = opts.before ?? new Date(deps.clock.now().getTime() - 3_600_000).toISOString();
  const stuck = (await deps.stores.research.stuckRequested(before)).filter((r) => !opts.onDemandOnly || r.reason === "on_demand")
    // skipDispatchedAfter: rows sent to the AI, or still queued (never sent) and asked for, after this time are left alone.
    .filter((r) => !(opts.skipDispatchedAfter && (r.dispatchedAt ?? r.requestedAt) > opts.skipDispatchedAfter));
  let n = 0;
  const requeue: { id: string; reason: "new" | "backfill" }[] = [];
  for (const rec of stuck) {
    const lead = await deps.crm.getLead(rec.zohoLeadId).catch(() => null);
    const tier0 = lead ? triage(lead, deps.config) : { dm: "unknown" as const, holdReasons: [] };
    const base = lead ? decideGate({ lead, tier0, cfg: deps.config, now: deps.clock.now() }) : undefined;
    const gate = base ? failedResearchGate(base, tier0.holdReasons) : undefined;
    if (await deps.stores.research.complete(rec.id, { status: "failed", ...(gate ? { gate } : {}), error: opts.why ?? "timed out (no result within an hour); re-queued automatically" })) {
      n++;
      void logActivity(deps, { actorType: "system", actorId: "research", actorName: "Sales OS", action: "research.failed", label: "Research failed: no result within an hour", recordType: "lead", recordId: rec.zohoLeadId, recordName: lead ? [lead.firstName, lead.lastName].filter(Boolean).join(" ").trim() || lead.company || null : null, details: { reason: rec.reason, why: opts.why ?? "timed out" } });
      // No dispatch marker: the AI was never called, so nothing was billed.
      if (!rec.dispatchedAt && !rec.requestKey.startsWith("import:")) await deps.stores.enrichment.releaseCredit("research", rec.day, rec.reason);
      if ((rec.reason === "new" || rec.reason === "backfill") && opts.requeue !== false) requeue.push({ id: rec.zohoLeadId, reason: rec.reason });
    }
  }
  let requeued = 0;
  if (deps.config.enrichment.gate.enabled && researchAvailable(deps) && requeue.length && await aiKeyUsable(deps)) {
    for (const q of requeue.slice(0, STUCK_REQUEUE_MAX)) {
      // retryCreditFailure: the row was failed a moment ago, so the "recently researched" wait would skip the re-queue.
      const res = await evaluateLead(deps, q.id, { reason: q.reason, retryCreditFailure: true }).catch(() => null);
      if (res?.status === "research_capped") break;
      if (res?.status === "queued" || res?.status === "passed") requeued++;
    }
  }
  if (requeued) deps.log.info({ requeued }, "stuck research re-queued");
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
  // Free, once a day: ready leads' websites checked again after 30 days; a site now for sale or down is held again.
  await recheckReadySites(deps, 100).catch((err) => deps.log.warn({ err: String(err) }, "website re-check of ready leads failed"));
  // Once a day: held leads never looked up in Clay get its free search (title and company; CLAY_DAILY_LEADS a day, while the
  // plan's quota lasts). Before PDL, so a Clay title settles a role before a PDL match is spent on it.
  await clayDaily(deps).catch((err) => deps.log.warn({ err: String(err) }, "daily Clay step failed"));
  // Once a day: a few leads held only for the unknown role are looked up in People Data Labs (free plan) and, when PDL has the
  // contact at another employer, checked by a short AI job check (capped per day).
  await pdlDaily(deps).catch((err) => deps.log.warn({ err: String(err) }, "daily PDL step failed"));
  const e = deps.config.enrichment;
  // Every AI key out of credit: researching only creates failed rows (and re-requests them hourly). Skip the scan.
  if (researchAvailable(deps) && !(await aiKeyUsable(deps))) { deps.log.warn("backfill paused: no AI key can serve a call"); return { scanned: 0, queued: 0, remaining: 0 }; }
  const day = utcDay(deps.clock.now());
  const cap = researchCapFor(deps, "backfill");
  const remainingBudget = async () =>
    Math.max(0, cap - ((await deps.stores.enrichment.creditsUsed(day)).find((u) => u.provider === "research" && u.bucket === "backfill")?.used ?? 0));
  let remaining = await remainingBudget();
  let scanned = 0, queued = 0;
  for (const [gi, group] of statusGroups(e).entries()) {
  if (remaining <= 0) break;
  // Resume where the last run stopped, so leads past the first MAX_PAGES x PAGE are reached too; "" = a pass finished, start over.
  // (v2: the groups changed on 4 Dec 2026, so cursors saved for the old groups are not reused.)
  const cursorKey = `enrichment:backfill:cursor:v2:${gi}`;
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
      // Follow-up leads are already in conversation with a rep: research them (tier, opener, who decides) but buy no Apollo/Clay contact.
      const followUp = statusGroup(rawZohoStatus(lead, deps.config.zoho)) === "followup";
      const res = await evaluateLead(deps, lead.id, { reason: "backfill", lead, ...(followUp ? { noEnrich: true } : {}) });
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
