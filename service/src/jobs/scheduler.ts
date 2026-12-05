/**
 * In-process scheduler: setInterval per job, never overlapping a job with itself, every run
 * wrapped in try/catch and logged. An interval of 0 (or omitted with no default) disables a job.
 */
import type { Deps } from "../deps.js";
import type { EventBus } from "../ports/index.js";
import { apolloPoll, firefliesPoll, followupScan, reconciliation, staleScan } from "./index.js";
import { sweepSends } from "../services/send.js";
import { enrichmentBackfill, newLeadsSync } from "./enrichment.js";
import { retryCreditFailures } from "../research/credit-retry.js";
import { activeEnrichers } from "../enrichment/orchestrator.js";
import { researchAudit } from "../research/audit.js";
import { allocationSweep } from "../services/allocation.js";
import { leadMirrorSync } from "../services/lead-mirror.js";
import { syncLocalStatuses } from "../services/lead-status.js";
import { purgeApiLog } from "../http/api-key-auth.js";
import { spendGuardCheck } from "../research/spend-guard.js";

export type JobName = "apolloPoll" | "firefliesPoll" | "followupScan" | "staleScan" | "reconciliation" | "sendSweep" | "newLeadsSync" | "enrichmentBackfill" | "researchAudit" | "allocationSweep" | "leadMirrorSync" | "creditRetry" | "apiLogPurge" | "spendGuard";
export const JOBS: Record<JobName, (deps: Deps) => Promise<unknown>> = {
  apolloPoll: (d) => apolloPoll(d),
  firefliesPoll: (d) => firefliesPoll(d),
  followupScan,
  staleScan,
  reconciliation,
  sendSweep: (d) => sweepSends(d),
  newLeadsSync,
  enrichmentBackfill,
  researchAudit: (d) => researchAudit(d),
  allocationSweep: (d) => allocationSweep(d),
  leadMirrorSync: async (d) => {
    const r = await leadMirrorSync(d);
    // Statuses picked in Sales OS: kept in the copy while Zoho is read-only, written to Zoho once writing is on. Never fails the sync.
    await syncLocalStatuses(d).catch((err) => d.log.warn({ err: err instanceof Error ? err.message : String(err) }, "lead status sync failed"));
    return r;
  },
  creditRetry: (d) => retryCreditFailures(d),
  apiLogPurge: (d) => purgeApiLog(d),
  spendGuard: (d) => spendGuardCheck(d),
};
export const DEFAULT_INTERVALS_MS: Record<JobName, number> = {
  apolloPoll: 15 * 60_000,
  firefliesPoll: 10 * 60_000,
  followupScan: 15 * 60_000,
  staleScan: 6 * 60 * 60_000,
  reconciliation: 24 * 60 * 60_000,
  sendSweep: 5 * 60_000,
  // Every 20 seconds (one small Zoho read; runs never overlap) so research on a new lead starts within ~20 s of it reaching Zoho.
  newLeadsSync: 20_000,
  // Hourly, spending only what is left of the daily backfill cap.
  enrichmentBackfill: 60 * 60_000,
  // Checked daily; acts at most once a week (see research/audit.ts).
  researchAudit: 24 * 60 * 60_000,
  // Every minute: assign new Ready leads and run the call timers (Tier A first call is 5 minutes).
  allocationSweep: 60_000,
  // Local copy of the Zoho leads (read-only): first run loads everything, then only what changed; a full pass daily.
  // Every 20 seconds (one cheap read when nothing changed; runs never overlap) so a new Zoho lead shows on the Leads page within ~20 s.
  leadMirrorSync: 20_000,
  // Every 10 minutes: re-run research that failed for lack of AI credit once a key works again (cheap check when nothing waits).
  creditRetry: 10 * 60_000,
  // Daily: API log rows older than 90 days are deleted.
  apiLogPurge: 24 * 60 * 60_000,
  // Hourly: warn once when this month's AI research reaches 70% and 90% of its budget or call limit.
  spendGuard: 60 * 60_000,
};

/** Default interval, honouring config: legacy Apollo pull off unless enabled; enrichment jobs off with no provider. */
export function defaultInterval(deps: Deps, name: JobName): number {
  if (name === "apolloPoll" && !deps.config.enrichment.apollo.searchPullEnabled) return 0;
  // With the research gate on, research needs no Apollo/Clay provider (only the spend after a pass does), so keep these jobs on.
  if ((name === "newLeadsSync" || name === "enrichmentBackfill") && activeEnrichers(deps).length === 0
    && !(deps.config.enrichment.gate.enabled && deps.config.enrichment.research.enabled && deps.llm.available !== false)) return 0;
  if (name === "leadMirrorSync" && (!deps.config.enrichment.leadMirror.enabled || !deps.stores.leadMirror)) return 0;
  if (name === "researchAudit" && (!deps.config.enrichment.research.enabled || deps.llm.available === false
    || deps.config.enrichment.research.factCheck.weeklyAuditSample === 0)) return 0;
  if (name === "apiLogPurge" && !deps.stores.apiKeys) return 0;
  if (name === "creditRetry" && (!deps.config.enrichment.research.enabled || deps.llm.available === false)) return 0;
  if (name === "spendGuard" && (!deps.config.enrichment.research.enabled || deps.llm.available === false)) return 0;
  return DEFAULT_INTERVALS_MS[name];
}

export interface SchedulerOptions {
  intervals?: Partial<Record<JobName, number>>;
  /** Run every enabled job once immediately (default false). */
  runOnStart?: boolean;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (h: unknown) => void;
}

export interface Scheduler { stop(): void; runNow(name: JobName): Promise<void> }

export function startScheduler(deps: Deps, bus: EventBus, opts: SchedulerOptions = {}): Scheduler {
  const d: Deps = { ...deps, bus };
  const set = opts.setInterval ?? ((fn, ms) => setInterval(fn, ms));
  const clear = opts.clearInterval ?? ((h) => clearInterval(h as ReturnType<typeof setInterval>));
  const running = new Set<JobName>();
  const handles: unknown[] = [];

  const run = async (name: JobName): Promise<void> => {
    if (running.has(name)) { d.log.warn({ job: name }, "scheduler: previous run still in progress; skipping"); return; }
    running.add(name);
    const started = d.clock.now().getTime();
    try {
      const result = await JOBS[name](d);
      d.log.info({ job: name, result, ms: d.clock.now().getTime() - started }, "scheduler: job done");
    } catch (err) {
      d.log.error({ job: name, err: String(err) }, "scheduler: job failed");
    } finally {
      running.delete(name);
    }
  };

  for (const name of Object.keys(JOBS) as JobName[]) {
    const ms = opts.intervals?.[name] ?? defaultInterval(d, name);
    if (!ms || ms <= 0) continue;
    handles.push(set(() => { void run(name); }, ms));
    if (opts.runOnStart) void run(name);
  }
  return {
    stop: () => { for (const h of handles) clear(h); handles.length = 0; },
    runNow: run,
  };
}
