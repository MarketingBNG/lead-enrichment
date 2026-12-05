/**
 * Research-first enrichment entry point. Jobs and the console call evaluateLead instead of enqueueEnrichment:
 *   1. excluded / converted leads are skipped (as before);
 *   2. gate disabled => straight to enqueueEnrichment (legacy behaviour);
 *   3. recently researched => skipped (refreshDays; failed retries after a day; in-flight requests block for a day);
 *   4. Tier 0 (free): a clear hold (junior title, job seeker, no company) is stored as a "skipped" row, no LLM, no credit.
 *      On demand, a junior-title hold is not applied (a person asked for research; titles can be wrong);
 *   5. research unavailable (no API key / research.enabled=false) => Tier-0-only gate, enqueue on pass (never blocks);
 *   6. research paused by a manager (research/pause.ts), or the monthly / daily research cap reached (credits provider
 *      "research") => research_capped, nothing stored (retried later);
 *   7. "requested" row + research.requested event; the handler researches, decides the gate and enqueues on pass.
 * Nothing is ever written to Zoho.
 */
import { withInferredCompany } from "./identity.js";
import type { Deps } from "../deps.js";
import type { EnrichmentReason, ListedLead, ResearchRecord } from "../ports/index.js";
import type { Lead } from "../schemas/canonical.js";
import { decideGate, triage, type GateResult, everPassed, waiveOffService } from "../core/gate.js";
import { enqueueEnrichment, isExcluded, utcDay, type EnqueueResult, type EnrichDeps } from "../enrichment/orchestrator.js";
import { findResearchedDuplicate } from "../services/duplicates.js";
import { makeEvent } from "../util/envelope.js";
import { researchPaused } from "./pause.js";

export type EvaluateStatus = "queued" | "held" | "passed" | "research_capped" | "skipped_recent" | "already_requested" | "excluded" | "not_found";
export interface EvaluateResult { status: EvaluateStatus; researchId?: string; gate?: GateResult; enrichment?: EnqueueResult;
  /** With research_capped: a manager paused research (not a daily or monthly limit). */
  paused?: boolean }
export interface EvaluateOptions {
  reason: EnrichmentReason;
  requestedBy?: string;
  /** Re-research even if done within refreshDays (manager/ops only; still one request per lead and day). */
  force?: boolean;
  includeExcluded?: boolean;
  /** Re-run a lead whose latest research failed for lack of AI credit: skips only the "failed within the hour" wait (no force, no forced Apollo spend). */
  retryCreditFailure?: boolean;
  lead?: Lead | ListedLead;
  /** Refresh only: update the research but never spend Apollo/Clay credits again. */
  noEnrich?: boolean;
  /** One-off bulk runs (manager/ops): use this daily cap instead of the reason's cap. The monthly cap still applies. */
  dailyCapOverride?: number;
}
export type ResearchDeps = EnrichDeps & Pick<Deps, "llm">;

export const researchKey = (leadId: string, day: string): string => `research:${leadId}:${day}`;
export const RESEARCH_IN_FLIGHT_TTL_MS = 24 * 3_600_000;
/** A failed research (usually a malformed AI answer) is retried after an hour, at most MAX_RESEARCH_FAILURES times in 3 days. */
export const RESEARCH_FAILED_RETRY_MS = 3_600_000;
export const MAX_RESEARCH_FAILURES = 3;
/** Most research requests per lead per day, counting runs cut off by restarts. */
export const MAX_RESEARCH_KEYS = 8;

export function researchCapFor(deps: Pick<Deps, "config">, reason: EnrichmentReason): number {
  const r = deps.config.enrichment.research;
  return reason === "new" ? r.newLeadDailyCap : reason === "backfill" ? r.backfillDailyCap : r.onDemandDailyCap;
}

export function researchAvailable(deps: Pick<Deps, "config" | "llm">): boolean {
  return deps.config.enrichment.research.enabled && deps.llm.available !== false;
}

/** Error text of research cut off by a server restart (deploy): not the lead's fault, so it never counts as a failed try. */
export const INTERRUPTED_ERROR = "interrupted by a server restart; run Research again";
/** Error text of research stopped because a manager paused research before it reached the AI: not the lead's fault either. */
export const PAUSED_ERROR = "research was paused before it started; run Research again";
/** Stopped by a pause before it reached the AI: the credit-retry job re-queues it once research is resumed. */
export const isPausedFailure = (r: Pick<ResearchRecord, "status" | "error">): boolean => r.status === "failed" && (r.error ?? "").startsWith(PAUSED_ERROR);
export const isInterrupted = (r: Pick<ResearchRecord, "status" | "error">): boolean =>
  r.status === "failed" && ((r.error ?? "").startsWith("interrupted by a server restart") || (r.error ?? "").startsWith(PAUSED_ERROR));

/**
 * Research that failed because the AI account had no credit (a timed-out run is re-run too). Not the lead's fault: it never
 * counts as a failed try, and the credit-retry job re-runs it once a key works again (research/credit-retry.ts).
 */
/** The failure message may end with " | raw: <the AI's answer>"; that part is the model's text, never an error to classify. */
export const RAW_SEP = " | raw: ";
export const CREDIT_ERROR_RE = /out of credit|credit balance|no credit|billing|usage limits?/i;
export const isCreditFailure = (r: Pick<ResearchRecord, "status" | "error">): boolean => r.status === "failed" && CREDIT_ERROR_RE.test((r.error ?? "").split(RAW_SEP)[0] ?? "");
/** Failures the credit-retry job re-runs: no credit, or a run that timed out waiting for a result. */
export const isRerunnableFailure = (r: Pick<ResearchRecord, "status" | "error">): boolean => isCreditFailure(r) || (r.status === "failed" && /^timed out/i.test(r.error ?? ""));
/** Failures that count against the lead (not restarts, not missing credit). */
const countsAsFailure = (r: Pick<ResearchRecord, "status" | "error">): boolean => r.status === "failed" && !isInterrupted(r) && !isCreditFailure(r);

export function recentlyResearched(history: ResearchRecord[], now: Date, refreshDays: number): boolean {
  const t = now.getTime();
  const recentFailures = history.filter((r) => countsAsFailure(r) && t - Date.parse(r.completedAt ?? r.requestedAt) < 3 * 86_400_000).length;
  if (recentFailures >= MAX_RESEARCH_FAILURES) return true;
  return history.some((r) => {
    if (r.status === "requested") return t - Date.parse(r.requestedAt) < RESEARCH_IN_FLIGHT_TTL_MS;
    const at = Date.parse(r.completedAt ?? r.requestedAt);
    if (r.status === "failed") return !isInterrupted(r) && t - at < RESEARCH_FAILED_RETRY_MS;
    return t - at < refreshDays * 86_400_000;
  });
}

/** [first day of this UTC month, first day of next month). */
export function monthRange(now: Date): [string, string] {
  const y = now.getUTCFullYear(), m = now.getUTCMonth();
  const d = (yy: number, mm: number) => new Date(Date.UTC(yy, mm, 1)).toISOString().slice(0, 10);
  return [d(y, m), d(y, m + 1)];
}

export async function researchUsedThisMonth(deps: Pick<Deps, "stores" | "clock">): Promise<number> {
  const [from, to] = monthRange(deps.clock.now());
  const rows = await deps.stores.enrichment.creditsUsedInRange(from, to);
  return rows.find((r) => r.provider === "research")?.used ?? 0;
}

export async function evaluateLead(deps: ResearchDeps, zohoLeadId: string, opts: EvaluateOptions): Promise<EvaluateResult> {
  const cfg = deps.config.enrichment;
  const now = deps.clock.now();
  const day = utcDay(now);
  const rawLead = opts.lead ?? (await deps.crm.getLead(zohoLeadId));
  if (!rawLead) return { status: "not_found" };
  // Company from the job title or the LinkedIn profile (free Apollo search) when Zoho has none; in memory only.
  const lead = await withInferredCompany(deps, rawLead);
  const force = !!opts.force;
  if (!opts.includeExcluded && isExcluded(deps, lead)) return { status: "excluded" };
  if (!cfg.gate.enabled) return { status: "passed", enrichment: await enqueueEnrichment(deps, zohoLeadId, { ...opts, lead }) };

  const history = await deps.stores.research.forLead(zohoLeadId, 10);
  // A title-only hold ("skipped") never blocks an on-demand request: the person wants real research.
  const blocking = opts.reason === "on_demand" ? history.filter((r) => !(r.status === "skipped" && r.gate?.outcome === "hold")) : history;
  if (!force && !opts.retryCreditFailure && recentlyResearched(blocking, now, cfg.research.refreshDays)) {
    const latest = history[0];
    return { status: "skipped_recent", ...(latest?.gate ? { gate: latest.gate } : {}) };
  }
  const key = researchKey(zohoLeadId, day);
  let existing = await deps.stores.research.byRequestKey(key);
  // Same-day title-only hold, now requested on demand: real research runs on its own key chain (`:od`, `:od:retryN`).
  let chain = key;
  if (existing && opts.reason === "on_demand" && existing.status === "skipped" && existing.gate?.outcome === "hold") {
    chain = `${key}:od`;
    existing = await deps.stores.research.byRequestKey(chain);
  }
  // Today's request failed: retry under the next numbered key. Real failures are capped at MAX_RESEARCH_FAILURES a day;
  // runs cut off by a restart do not count (bounded by MAX_RESEARCH_KEYS so a restart loop cannot run up costs).
  let slot = 0, realFailures = 0;
  while (existing?.status === "failed" && slot < MAX_RESEARCH_KEYS) {
    if (countsAsFailure(existing)) realFailures++;
    if (realFailures >= MAX_RESEARCH_FAILURES) break;
    slot++;
    existing = await deps.stores.research.byRequestKey(`${chain}:retry${slot}`);
  }
  if (existing) return { status: "already_requested", researchId: existing.id, ...(existing.gate ? { gate: existing.gate } : {}) };

  const requestKey = slot ? `${chain}:retry${slot}` : chain;
  const base = { zohoLeadId, requestKey, reason: opts.reason, day, ...(opts.requestedBy ? { requestedBy: opts.requestedBy } : {}) };
  const tier0Raw = triage(lead, deps.config);
  const tier0 = opts.reason === "on_demand" || everPassed(history) ? waiveOffService(tier0Raw) : tier0Raw;
  // A person asking for research overrides a title-only "not decision maker" hold (titles can be wrong);
  // so does "not our service" (trademark / hiring campaign). No company/domain and job seekers stay held.
  const holds = opts.reason === "on_demand" ? tier0.holdReasons.filter((r) => r !== "not_decision_maker" && r !== "off_service") : tier0.holdReasons;
  // Individual track (form names a service, no real company): decided here from the form, no paid research and no
  // automatic Apollo/Clay lookup (the person is the buyer; reps call them from the form details).
  if (tier0.individual || holds.length > 0 || !researchAvailable(deps)) {
    const gate = decideGate({ lead, tier0, cfg: deps.config, now });
    const { record } = await deps.stores.research.create({ ...base, status: "skipped", gate });
    if (gate.outcome === "hold") return { status: "held", researchId: record.id, gate };
    if (tier0.individual) return { status: "passed", researchId: record.id, gate };
    return { status: "passed", researchId: record.id, gate, enrichment: await enqueueEnrichment(deps, zohoLeadId, { ...opts, lead }) };
  }

  // Same person already researched under another open lead: no second paid research (a person asking on demand, or force, overrides).
  if (!force && opts.reason !== "on_demand") {
    const dup = await findResearchedDuplicate(deps, { id: zohoLeadId, email: lead.email, phone: lead.phone });
    if (dup) {
      const g = decideGate({ lead, tier0, cfg: deps.config, now });
      const gate: GateResult = { ...g, outcome: "hold", reasons: ["duplicate_lead"], tierReason: dup.reason };
      const { record } = await deps.stores.research.create({ ...base, status: "skipped", gate });
      return { status: "held", researchId: record.id, gate };
    }
  }
  // Paused by a manager: handled like a cap everywhere (nothing stored, nothing spent, the lead is tried again later).
  if (await researchPaused(deps)) return { status: "research_capped", paused: true };
  // Backfill stops monthlyReserveForNew short of the ceiling; that last slice is for new and on-demand leads only.
  const monthlyLimit = opts.reason === "backfill" ? Math.max(cfg.research.monthlyCap - cfg.research.monthlyReserveForNew, 0) : cfg.research.monthlyCap;
  if (await researchUsedThisMonth(deps) >= monthlyLimit) return { status: "research_capped" };
  if (!(await deps.stores.enrichment.reserveCredit("research", day, opts.reason, opts.dailyCapOverride ?? researchCapFor(deps, opts.reason)))) {
    return { status: "research_capped" };
  }
  const { record, created } = await deps.stores.research.create({ ...base, status: "requested" });
  if (!created) {
    await deps.stores.enrichment.releaseCredit("research", day, opts.reason);
    return { status: "already_requested", researchId: record.id };
  }
  await deps.bus.publish(makeEvent(deps, {
    type: "research.requested", source: opts.reason === "on_demand" ? "console" : "scheduler",
    object: { type: "lead", id: zohoLeadId }, key: requestKey,
    data: { researchId: record.id, zohoLeadId, reason: opts.reason, force, includeExcluded: !!opts.includeExcluded, ...(opts.noEnrich ? { noEnrich: true } : {}) },
  }));
  return { status: "queued", researchId: record.id };
}
