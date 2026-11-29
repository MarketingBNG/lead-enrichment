/**
 * Enrichment orchestrator. Gradual and credit-capped:
 *   1. skip leads attempted within enrichment.refreshDays (force: manager/ops only; still needs forceMinHours since the
 *      last attempt and still honours exclusions unless includeExcluded is also set),
 *   1b. on_demand: per-user daily cap (onDemandPerUserDailyCap, per provider),
 *   2. per provider: reserve a credit (atomic, per provider / UTC day / reason) -> capped => nothing is called,
 *   3. create the request row (request_key UNIQUE per provider, lead and day; duplicate => credit released),
 *   4. publish enrichment.requested (idempotency key enrich:<provider>:<leadId>:<day>).
 * Nothing is ever written to Zoho.
 */
import type { Deps } from "../deps.js";
import type {
  EnrichmentProvider, EnrichmentReason, EnrichmentRecord, Enricher, ListedLead,
} from "../ports/index.js";
import type { Lead } from "../schemas/canonical.js";
import { makeEvent } from "../util/envelope.js";
import { rawZohoStatus } from "./normalize.js";
import { mergeProfile } from "./profile.js";

export type EnqueueStatus = "queued" | "capped" | "user_capped" | "too_soon" | "skipped_recent" | "already_requested" | "excluded" | "no_providers" | "not_found";
export interface EnqueueResult {
  status: EnqueueStatus;
  providers: { provider: EnrichmentProvider; status: "queued" | "capped" | "user_capped" | "already_requested" | "disabled"; enrichmentId?: string }[];
}
export interface EnqueueOptions {
  reason: EnrichmentReason;
  requestedBy?: string;
  /** Re-enrich even if attempted within refreshDays. Callers must restrict this to manager/ops. */
  force?: boolean;
  /** With force: also enrich excluded / converted leads. Callers must restrict this to manager/ops. */
  includeExcluded?: boolean;
  /** Already-loaded lead (saves a Zoho read). */
  lead?: Lead | ListedLead;
  /** Restrict to these providers (waterfall follow-up). */
  providers?: EnrichmentProvider[];
  /** Internal: id of the completed request this waterfall step follows (skips the recency check). */
  followUpOf?: string;
}

export type EnrichDeps = Pick<Deps, "config" | "stores" | "clock" | "ids" | "bus" | "crm" | "log" | "enrichers">;

export const utcDay = (d: Date): string => d.toISOString().slice(0, 10);
export const requestKey = (provider: EnrichmentProvider, leadId: string, day: string): string => `${provider}:${leadId}:${day}`;
export const enrichEventKey = (provider: EnrichmentProvider, leadId: string, day: string): string => `enrich:${provider}:${leadId}:${day}`;
/** How long a Clay request may stay "requested" before it no longer blocks a re-request. */
export const IN_FLIGHT_TTL_MS = 3 * 24 * 3_600_000;

export function capFor(deps: Pick<Deps, "config">, reason: EnrichmentReason): number {
  const e = deps.config.enrichment;
  return reason === "new" ? e.newLeadDailyCap : reason === "backfill" ? e.backfillDailyCap : e.onDemandDailyCap;
}

/** Providers listed in config, present and enabled. */
export function activeEnrichers(deps: Pick<Deps, "config" | "enrichers">): Enricher[] {
  const out: Enricher[] = [];
  for (const p of deps.config.enrichment.providers) {
    if (p === "clay" && !deps.config.enrichment.clay.enabled) continue;
    const e = deps.enrichers?.[p];
    if (e && e.enabled()) out.push(e);
  }
  return out;
}

/** Marker at the start of a failed row's error when the provider refused before doing any work (nothing charged); recentlyAttempted() ignores such rows. */
export const UNCHARGED_PREFIX = "uncharged: ";

/**
 * True if the lead was attempted recently: a final result (done / not_found / failed) within refreshDays,
 * or a request still in flight (younger than IN_FLIGHT_TTL_MS). Counting not_found/failed as attempted
 * stops the backfill from re-picking the same unmatched leads every day.
 */
export function recentlyAttempted(history: EnrichmentRecord[], now: Date, refreshDays: number): boolean {
  const t = now.getTime();
  return history.some((r) => {
    if (r.status === "requested") return t - Date.parse(r.requestedAt) < IN_FLIGHT_TTL_MS;
    if (r.status === "failed" && r.error?.startsWith(UNCHARGED_PREFIX)) return false; // refused before any work (bad key, no credit): safe to retry
    const at = Date.parse(r.completedAt ?? r.requestedAt);
    return t - at < refreshDays * 86_400_000;
  });
}

export function isExcluded(deps: Pick<Deps, "config">, lead: Lead | ListedLead): boolean {
  if (lead.converted) return true;
  const raw = rawZohoStatus(lead, deps.config.zoho);
  if (raw === undefined) return false;
  const inc = deps.config.enrichment.includedStatuses;
  if (inc.length) return !inc.includes(raw);
  return deps.config.enrichment.excludedStatuses.includes(raw);
}

export async function enqueueEnrichment(deps: EnrichDeps, zohoLeadId: string, opts: EnqueueOptions): Promise<EnqueueResult> {
  const now = deps.clock.now();
  const day = utcDay(now);
  let enrichers = activeEnrichers(deps).filter((e) => !opts.providers || opts.providers.includes(e.provider));
  // Waterfall: only the first active provider (config order); continueWaterfall adds the next one when needed.
  if (deps.config.enrichment.providerStrategy === "waterfall" && !opts.providers) enrichers = enrichers.slice(0, 1);
  if (enrichers.length === 0) return { status: "no_providers", providers: [] };

  const lead = opts.lead ?? (await deps.crm.getLead(zohoLeadId));
  if (!lead) return { status: "not_found", providers: [] };
  const force = !!opts.force;
  if (!opts.includeExcluded && isExcluded(deps, lead)) return { status: "excluded", providers: [] };
  const history = await deps.stores.enrichment.forLead(zohoLeadId, 20);
  if (opts.followUpOf) {
    // Waterfall step: the primary just completed, so the recency check would always say "recent".
  } else if (!force) {
    if (recentlyAttempted(history, now, deps.config.enrichment.refreshDays)) return { status: "skipped_recent", providers: [] };
  } else {
    // Force skips refreshDays but never allows paying for the same lead more often than forceMinHours.
    if (recentlyAttempted(history, now, deps.config.enrichment.forceMinHours / 24)) return { status: "too_soon", providers: [] };
    deps.log.info({ zohoLeadId, requestedBy: opts.requestedBy, includeExcluded: !!opts.includeExcluded }, "forced enrichment requested");
  }
  const perUserCap = deps.config.enrichment.onDemandPerUserDailyCap;
  const userUsed = opts.reason === "on_demand" && opts.requestedBy
    ? await deps.stores.enrichment.countRequestedBy(opts.requestedBy, day, "on_demand") : null;

  const cap = capFor(deps, opts.reason);
  const providers: EnqueueResult["providers"] = [];
  for (const e of enrichers) {
    const key = requestKey(e.provider, zohoLeadId, day);
    // Force never bypasses per-day idempotency: one lookup per provider, lead and day.
    if (await deps.stores.enrichment.byRequestKey(key)) { providers.push({ provider: e.provider, status: "already_requested" }); continue; }
    if (userUsed && (userUsed[e.provider] ?? 0) >= perUserCap) { providers.push({ provider: e.provider, status: "user_capped" }); continue; }
    if (!(await deps.stores.enrichment.reserveCredit(e.provider, day, opts.reason, cap))) {
      providers.push({ provider: e.provider, status: "capped" });
      continue;
    }
    const { record, created } = await deps.stores.enrichment.createRequest({
      zohoLeadId, provider: e.provider, requestKey: key, reason: opts.reason, day,
      ...(opts.requestedBy ? { requestedBy: opts.requestedBy } : {}),
    });
    if (!created) {
      await deps.stores.enrichment.releaseCredit(e.provider, day, opts.reason); // lost a race: no double charge
      providers.push({ provider: e.provider, status: "already_requested", enrichmentId: record.id });
      continue;
    }
    await deps.bus.publish(makeEvent(deps, {
      type: "enrichment.requested", source: opts.reason === "on_demand" ? "console" : "scheduler",
      object: { type: "lead", id: zohoLeadId }, key: enrichEventKey(e.provider, zohoLeadId, day),
      data: { enrichmentId: record.id, provider: e.provider, zohoLeadId, reason: opts.reason },
    }));
    providers.push({ provider: e.provider, status: "queued", enrichmentId: record.id });
  }
  const has = (s: string) => providers.some((p) => p.status === s);
  const status: EnqueueStatus = has("queued") ? "queued" : has("capped") ? "capped" : has("user_capped") ? "user_capped" : "already_requested";
  return { status, providers };
}

/**
 * Waterfall: after a provider completes, enqueue the next active provider (config order) when this one found nothing,
 * or when the merged profile still lacks a clayIfMissing field. failed => no fallback (visible in history).
 * Same reason / requestedBy, so daily caps, per-user caps, request keys and markDispatched all still apply.
 */
export async function continueWaterfall(deps: EnrichDeps, rec: EnrichmentRecord): Promise<EnqueueResult | null> {
  const cfg = deps.config.enrichment;
  if (cfg.providerStrategy !== "waterfall") return null;
  const order = activeEnrichers(deps).map((e) => e.provider);
  const i = order.indexOf(rec.provider);
  const next = i >= 0 ? order[i + 1] : undefined;
  if (!next) return null;
  if (rec.status === "done") {
    const profile = mergeProfile(rec.zohoLeadId, await deps.stores.enrichment.forLead(rec.zohoLeadId, 100));
    if (!cfg.clayIfMissing.some((f) => profile.fields[f] === undefined)) return null;
  } else if (rec.status !== "not_found") return null;
  const res = await enqueueEnrichment(deps, rec.zohoLeadId, {
    reason: rec.reason, providers: [next], followUpOf: rec.id, includeExcluded: true, ...(rec.requestedBy ? { requestedBy: rec.requestedBy } : {}),
  });
  deps.log.info({ zohoLeadId: rec.zohoLeadId, from: rec.provider, to: next, status: res.status }, "enrichment waterfall step");
  return res;
}
