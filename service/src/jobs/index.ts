/**
 * Scheduled jobs (plan B3/B5). Each job is a plain async function of deps that publishes
 * idempotently-keyed events; the dispatcher dedupes, so running a job twice is harmless.
 */
import type { Deps } from "../deps.js";
import type { RecordRef } from "../schemas/canonical.js";
import { findStaleLeads, findStaleOpportunities, latestIso } from "../core/index.js";
import { loadAll as loadAllocations } from "../services/allocation.js";
import { ensureNextAction, type EnsureNextActionResult } from "../services/next-action.js";
import { phoneKey } from "../services/duplicates.js";
import { sequenceStepOf } from "../services/outreach.js";
import { ownCalls } from "../core/booked-call.js";
import { makeEvent } from "../util/envelope.js";

export type JobDeps = Deps;
export const APOLLO_CURSOR_KEY = "apollo:cursor";
export const FIREFLIES_SINCE_KEY = "fireflies:since";
export const RECONCILIATION_KEY = "reconciliation:last";
/** Finished (done / skipped_duplicate) events and their idempotency keys are kept this long; errors and dead letters are kept. */
export const EVENT_RETENTION_DAYS = 180; // 6 months

/** Deletes old finished events + idempotency keys in bounded batches (no-op on stores without pruneFinished). */
export async function pruneEvents(deps: JobDeps): Promise<{ events: number; keys: number }> {
  const total = { events: 0, keys: 0 };
  const prune = deps.stores.events.pruneFinished?.bind(deps.stores.events);
  if (!prune) return total;
  const before = new Date(deps.clock.now().getTime() - EVENT_RETENTION_DAYS * 86_400_000);
  for (let i = 0; i < 20; i++) {
    const r = await prune(before);
    total.events += r.events; total.keys += r.keys;
    if (r.events === 0) break;
  }
  if (total.events) deps.log.info(total, "pruned old finished events");
  return total;
}

/** Pull Apollo pages (up to maxPages) and publish lead.enriched for each item. */
export async function apolloPoll(deps: JobDeps, opts: { maxPages?: number } = {}): Promise<{ published: number; cursor: string | null }> {
  let cursor = (await deps.stores.kv.get(APOLLO_CURSOR_KEY)) || null;
  let published = 0;
  for (let page = 0; page < (opts.maxPages ?? 5); page++) {
    const batch = await deps.apollo.pull(cursor);
    for (const { input } of batch.items) {
      await deps.bus.publish(makeEvent(deps, {
        type: "lead.enriched", source: "apollo", object: { type: "lead", id: input.sourceRecordId },
        key: `apollo:${input.sourceRecordId}:${input.enrichedAt}`, data: { input },
      }));
      published++;
    }
    cursor = batch.nextCursor;
    // Persist after each page so a crash resumes where it stopped. Empty = start over next run.
    await deps.stores.kv.set(APOLLO_CURSOR_KEY, cursor ?? "");
    if (!cursor) break;
  }
  return { published, cursor };
}

/** Poll fallback for Fireflies webhooks: publish call.completed for meetings completed since the last run. */
export async function firefliesPoll(deps: JobDeps, opts: { lookbackHours?: number } = {}): Promise<{ published: number }> {
  const now = deps.clock.now();
  const since = (await deps.stores.kv.get(FIREFLIES_SINCE_KEY))
    || new Date(now.getTime() - (opts.lookbackHours ?? 24) * 3_600_000).toISOString();
  const ids = await deps.fireflies.listCompletedSince(since);
  for (const id of ids) {
    await deps.bus.publish(makeEvent(deps, {
      type: "call.completed", source: "fireflies", object: { type: "conversation", id },
      key: `fireflies:${id}`, data: { meetingId: id, providerRef: id },
    }));
  }
  await deps.stores.kv.set(FIREFLIES_SINCE_KEY, now.toISOString());
  return { published: ids.length };
}

async function activeRefs(deps: JobDeps): Promise<RecordRef[]> {
  const [leads, opps] = await Promise.all([deps.crm.listActiveLeads(), deps.crm.listActiveOpportunities()]);
  return [...leads.map((l) => ({ type: "lead" as const, id: l.id })), ...opps.map((o) => ({ type: "opportunity" as const, id: o.id }))];
}

/** Due or overdue open tasks on active records -> followup.due (key fu:{taskId}:{dueAt}). */
export async function followupScan(deps: JobDeps): Promise<{ published: number }> {
  const now = deps.clock.now().getTime();
  let published = 0;
  for (const ref of await activeRefs(deps)) {
    for (const t of await deps.crm.openTasks(ref)) {
      if (t.status !== "open" || Date.parse(t.dueAt) > now) continue;
      const step = sequenceStepOf(t);
      await deps.bus.publish(makeEvent(deps, {
        type: "followup.due", source: "scheduler", object: ref, key: `fu:${t.id}:${t.dueAt}`,
        data: { taskId: t.id, ref, taskType: t.type, ...(step !== null ? { step } : {}) },
      }));
      published++;
    }
  }
  return { published };
}

/** Newest contact time: Last_Contacted_At, dialer calls and Zoho Calls; times after `nowMs` (scheduled) are ignored. */
export function mergeContactTimes(own: string | undefined, nowMs: number, ...lists: string[][]): string | null {
  return latestIso(own, ...lists.flat().filter((t) => Date.parse(t) <= nowMs));
}

/** Stale active records -> record.stale (key stale:{type}:{id}:{yyyy-mm-dd}). */
export async function staleScan(deps: JobDeps): Promise<{ published: number }> {
  const now = deps.clock.now();
  const day = now.toISOString().slice(0, 10);
  const [leads0, opps] = await Promise.all([deps.crm.listActiveLeads(), deps.crm.listActiveOpportunities()]);
  // Extra contact sources: dialer call logs and real Zoho Calls that already happened. Zoho Last_Activity_Time is not used
  // (it may move when Sales OS creates its own tasks). Merged into lastContactedAt; a failed read just means no extra data.
  const alloc = await loadAllocations(deps).catch(() => ({}) as Awaited<ReturnType<typeof loadAllocations>>);
  const zohoCalls: Record<string, string[]> = {};
  const read = new Set<string>(); // leads whose calls were read (one with no call made has no entry above)
  if (deps.crm.callTimesForLeads) {
    for (let i = 0; i < leads0.length; i += 50) {
      const ids = leads0.slice(i, i + 50).map((l) => l.id);
      try { Object.assign(zohoCalls, await deps.crm.callTimesForLeads(ids)); for (const id of ids) read.add(id); } catch { /* no call data for this chunk */ }
    }
  }
  const leads = leads0.map((l) => {
    const t = mergeContactTimes(l.lastContactedAt, now.getTime(), ownCalls(alloc[l.id]?.calls, read.has(l.id)).map((c) => c.at), zohoCalls[l.id] ?? []);
    return t ? { ...l, lastContactedAt: t } : l;
  });
  const items = [
    ...findStaleLeads(leads, now, deps.config.sla).map((r) => ({ ref: { type: "lead" as const, id: r.record.id }, r })),
    ...findStaleOpportunities(opps, now, deps.config.sla).map((r) => ({ ref: { type: "opportunity" as const, id: r.record.id }, r })),
  ];
  for (const { ref, r } of items) {
    await deps.bus.publish(makeEvent(deps, {
      type: "record.stale", source: "scheduler", object: ref, key: `stale:${ref.type}:${ref.id}:${day}`,
      data: { ref, daysSinceActivity: r.daysSinceActivity, level: r.level },
    }));
  }
  return { published: items.length };
}

export interface ReconciliationReport {
  at: string;
  activeLeads: number;
  activeOpportunities: number;
  missingOwner: RecordRef[];
  missingStatusOrStage: RecordRef[];
  missingNextAction: { ref: RecordRef; result: EnsureNextActionResult["action"] | "error"; error?: string }[];
  duplicateEmails: { email: string; leadIds: string[] }[];
  /** Open leads sharing a phone number (last 10 digits). Reported only; research and allocation skip the newer one via services/duplicates.ts. */
  duplicatePhones?: { phone: string; leadIds: string[] }[];
  deadLetters: number;
}

/** Daily reconciliation (§13/§14): reports gaps and repairs missing next actions via ensureNextAction. */
export async function reconciliation(deps: JobDeps): Promise<ReconciliationReport> {
  const now = deps.clock.now();
  try { await pruneEvents(deps); } catch (e) { deps.log.warn({ err: e instanceof Error ? e.message : String(e) }, "event pruning failed"); }
  const [leads, opps] = await Promise.all([deps.crm.listActiveLeads(), deps.crm.listActiveOpportunities()]);
  const report: ReconciliationReport = {
    at: now.toISOString(), activeLeads: leads.length, activeOpportunities: opps.length,
    missingOwner: [], missingStatusOrStage: [], missingNextAction: [], duplicateEmails: [], deadLetters: 0,
  };
  const ctx = { actorType: "system" as const, actorId: "sales-os", reason: "Reconciliation: active record without a next action", source: "job:reconciliation" };
  const recs: { ref: RecordRef; ownerId?: string; hasState: boolean; nextActionAt?: string }[] = [
    ...leads.map((l) => ({ ref: { type: "lead" as const, id: l.id }, ownerId: l.ownerId, hasState: l.status !== null, nextActionAt: l.nextActionAt })),
    ...opps.map((o) => ({ ref: { type: "opportunity" as const, id: o.id }, ownerId: o.ownerId, hasState: o.stage !== null, nextActionAt: o.nextActionAt })),
  ];
  for (const r of recs) {
    if (!r.ownerId) report.missingOwner.push(r.ref);
    if (!r.hasState) report.missingStatusOrStage.push(r.ref);
    const tasks = await deps.crm.openTasks(r.ref);
    if (!r.nextActionAt || !tasks.some((t) => t.status === "open")) {
      try {
        const res = await ensureNextAction(deps, r.ref, ctx);
        if (res.action !== "already_set") report.missingNextAction.push({ ref: r.ref, result: res.action });
      } catch (err) {
        report.missingNextAction.push({ ref: r.ref, result: "error", error: String(err) });
      }
    }
  }
  const byEmail = new Map<string, string[]>();
  for (const l of leads) {
    const e = l.email?.trim().toLowerCase();
    if (e) byEmail.set(e, [...(byEmail.get(e) ?? []), l.id]);
  }
  for (const [email, ids] of byEmail) if (ids.length > 1) report.duplicateEmails.push({ email, leadIds: ids });
  const byPhone = new Map<string, string[]>();
  for (const l of leads) {
    const p = phoneKey(l.phone);
    if (p.length === 10) byPhone.set(p, [...(byPhone.get(p) ?? []), l.id]);
  }
  report.duplicatePhones = [...byPhone].filter(([, ids]) => ids.length > 1).map(([phone, leadIds]) => ({ phone, leadIds }));
  report.deadLetters = await deps.stores.deadLetters.count({ pending: true });
  await deps.stores.kv.set(RECONCILIATION_KEY, JSON.stringify(report));
  if (report.missingOwner.length || report.duplicateEmails.length || report.duplicatePhones.length || report.deadLetters) {
    deps.log.warn({ missingOwner: report.missingOwner.length, duplicateEmails: report.duplicateEmails.length, duplicatePhones: report.duplicatePhones.length, deadLetters: report.deadLetters }, "reconciliation: issues found");
  }
  return report;
}
