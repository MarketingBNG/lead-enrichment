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
import { digestTick } from "../services/digest.js";
import { attendancePoll } from "../services/attendance.js";
import { mailboxSync } from "../services/mail-log.js";
import { crmPushTick } from "../services/crm-push.js";
import { apiUsageTick } from "../services/api-usage.js";

export type JobName = "apolloPoll" | "firefliesPoll" | "followupScan" | "staleScan" | "reconciliation" | "sendSweep" | "newLeadsSync" | "enrichmentBackfill" | "researchAudit" | "allocationSweep" | "leadMirrorSync" | "creditRetry" | "apiLogPurge" | "spendGuard" | "managerDigest" | "mailboxSync" | "attendancePoll" | "crmPush" | "apiUsage";
/** Converted leads, Deals, Tasks and Calls in the copy: every 2 minutes (the leads themselves at every tick). Zoho counts every read. */
const MIRROR_EXTRAS_MS = 2 * 60_000;
const extrasAt = new WeakMap<object, number>();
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
    const t = d.clock.now().getTime(), extras = t - (extrasAt.get(d.stores) ?? 0) >= MIRROR_EXTRAS_MS - 1000;
    const r = await leadMirrorSync(d, { extras });
    if (extras) extrasAt.set(d.stores, t);
    // Statuses picked in Sales OS: kept in the copy while Zoho is read-only, written to Zoho once writing is on. Never fails the sync.
    await syncLocalStatuses(d).catch((err) => d.log.warn({ err: err instanceof Error ? err.message : String(err) }, "lead status sync failed"));
    return r;
  },
  creditRetry: (d) => retryCreditFailures(d),
  apiLogPurge: (d) => purgeApiLog(d),
  spendGuard: (d) => spendGuardCheck(d),
  managerDigest: (d) => digestTick(d),
  mailboxSync: (d) => mailboxSync(d),
  attendancePoll: (d) => attendancePoll(d),
  crmPush: (d) => crmPushTick(d),
  apiUsage: (d) => apiUsageTick(d),
};
export const DEFAULT_INTERVALS_MS: Record<JobName, number> = {
  apolloPoll: 15 * 60_000,
  firefliesPoll: 10 * 60_000,
  followupScan: 15 * 60_000,
  staleScan: 6 * 60 * 60_000,
  reconciliation: 24 * 60 * 60_000,
  sendSweep: 5 * 60_000,
  // Every 5 seconds (one small Zoho read; runs never overlap): Zoho allocates by our tier, so a new lead must be researched and sent back within a minute.
  newLeadsSync: 5_000,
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
  // Every 5 minutes: sends the manager digest once a day from 9:00 India time (off until a channel is saved in Admin).
  managerDigest: 5 * 60_000,
  // Every 10 minutes: email metadata from connected mailboxes (read-only). Off while no mailbox is connected.
  mailboxSync: 10 * 60_000,
  // Every 2 minutes: who is checked in (Zoho People, one small read a person). Off while not connected or not switched on.
  attendancePoll: 2 * 60_000,
  // Every minute: Sales OS data still waiting to go to the CRM's Sales OS fields (research itself is sent seconds after it is saved). Off until switched on.
  crmPush: 60_000,
  // Every minute: adds our Zoho and AI call counts to the day's total; warns when a limit is hit or near.
  apiUsage: 60_000,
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
  if (name === "mailboxSync" && !deps.mailbox) return 0;
  if (name === "attendancePoll" && !deps.attendance) return 0;
  if (name === "crmPush" && (!deps.stores.crmPush || !deps.crm.pushLeadData)) return 0;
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

export interface Scheduler {
  stop(): void;
  runNow(name: JobName): Promise<void>;
  /** One "due" check of a slow job (what its timer does): true when it ran. */
  checkDue(name: JobName): Promise<boolean>;
}

/**
 * Jobs this slow are run by "due" checks, not a bare timer. A timer starts again at every restart, and each push to main
 * restarts the app (5-22 times a day in Dec 2026), so a daily job never reached its 24 hours: the weekly research audit last
 * ran on 30 Nov. Each check reads the job's last run (kv, so it survives restarts):
 *   - never run, or its stamp is from the future (a clock or a hand edit gone wrong): run now;
 *   - last run finished: run once a full interval has passed since it started (less a little slack, so a check a few
 *     milliseconds early does not push the run to the next check);
 *   - last run started but never finished (killed by a deploy, failed, or still running in the other instance of a rolling
 *     deploy): run again after an hour (or the interval, if shorter), not a whole day later.
 */
export const DUE_CHECK_FROM_MS = 60 * 60_000;
export const DUE_CHECK_EVERY_MS = 5 * 60_000;
export const UNFINISHED_RETRY_MS = 60 * 60_000;
export const lastRunKey = (name: JobName) => `scheduler:last-run:${name}`;
interface RunStamp { startedAt: number; finishedAt?: number }

export function runIsDue(stamp: RunStamp | null, now: number, ms: number): boolean {
  if (!stamp || !Number.isFinite(stamp.startedAt) || stamp.startedAt > now + 60_000) return true;
  const since = now - stamp.startedAt;
  if (stamp.finishedAt === undefined) return since >= Math.min(UNFINISHED_RETRY_MS, ms);
  return since >= ms - Math.min(DUE_CHECK_EVERY_MS / 2, ms / 10);
}

function parseStamp(raw: string | null | undefined): RunStamp | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<RunStamp>;
    return typeof v.startedAt === "number" ? { startedAt: v.startedAt, ...(typeof v.finishedAt === "number" ? { finishedAt: v.finishedAt } : {}) } : null;
  } catch { return null; }
}

export function startScheduler(deps: Deps, bus: EventBus, opts: SchedulerOptions = {}): Scheduler {
  const d: Deps = { ...deps, bus };
  const set = opts.setInterval ?? ((fn, ms) => setInterval(fn, ms));
  const clear = opts.clearInterval ?? ((h) => clearInterval(h as ReturnType<typeof setInterval>));
  const running = new Set<JobName>();
  const handles: unknown[] = [];

  /** Runs a job once; false when it failed or was already running. */
  const run = async (name: JobName): Promise<boolean> => {
    if (running.has(name)) { d.log.warn({ job: name }, "scheduler: previous run still in progress; skipping"); return false; }
    running.add(name);
    const started = d.clock.now().getTime();
    try {
      const result = await JOBS[name](d);
      d.log.info({ job: name, result, ms: d.clock.now().getTime() - started }, "scheduler: job done");
      return true;
    } catch (err) {
      d.log.error({ job: name, err: String(err) }, "scheduler: job failed");
      return false;
    } finally {
      running.delete(name);
    }
  };

  // Each slow job's last run: kv (survives restarts), with this process's own memory as a fallback when kv fails.
  const stamps = new Map<JobName, RunStamp>();
  const writeStamp = async (name: JobName, s: RunStamp) => {
    stamps.set(name, s);
    try { await d.stores.kv.set(lastRunKey(name), JSON.stringify(s)); } catch { /* memory only */ }
  };
  const intervalOf = (name: JobName) => opts.intervals?.[name] ?? defaultInterval(d, name);
  const checkDue = async (name: JobName): Promise<boolean> => {
    const ms = intervalOf(name);
    if (!ms || ms <= 0 || running.has(name)) return false;
    const now = d.clock.now().getTime();
    let stamp = stamps.get(name) ?? null;
    try { stamp = parseStamp(await d.stores.kv.get(lastRunKey(name))) ?? stamp; } catch { /* memory only */ }
    if (!runIsDue(stamp, now, ms)) return false;
    // Claimed before the run (started, not finished): the other instance of a rolling deploy sees it as running.
    await writeStamp(name, { startedAt: now });
    const ok = await run(name);
    // Finished: due again a full interval after it started. Failed: stays "unfinished", so it is tried again within the hour.
    if (ok) await writeStamp(name, { startedAt: now, finishedAt: d.clock.now().getTime() });
    return ok;
  };

  for (const name of Object.keys(JOBS) as JobName[]) {
    const ms = intervalOf(name);
    if (!ms || ms <= 0) continue;
    if (ms >= DUE_CHECK_FROM_MS) handles.push(set(() => { void checkDue(name); }, Math.min(ms, DUE_CHECK_EVERY_MS)));
    else handles.push(set(() => { void run(name); }, ms));
    if (opts.runOnStart) void run(name);
  }
  return {
    stop: () => { for (const h of handles) clear(h); handles.length = 0; },
    runNow: async (name) => { await run(name); },
    checkDue,
  };
}
