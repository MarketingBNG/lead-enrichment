/**
 * Lead mirror: a local copy of the Zoho leads (table zoho_leads) so the Leads page lists, filters and counts from Postgres
 * (tens of ms) instead of reading Zoho live (about 0.5 s per 200 leads). Zoho stays read-only: this only READS it.
 *
 * leadMirrorSync (every 20 seconds, job of the same name):
 *  1. First run: full load, oldest lead first, in windows (resumable after a restart). The mirror is "ready" once it completes;
 *     until then the Leads page keeps reading Zoho live.
 *  2. After that: incremental. Leads modified since the newest Modified_Time already copied (minus a few minutes of overlap).
 *  3. Once a day (reconcileHours): a full pass that re-reads every lead and removes the copies that Zoho no longer has.
 *  Zoho COQL hides converted leads unless Converted__s is in the where clause, so every pass above is followed by a second read for
 *  Converted__s = true (paged by Modified_Time; incremental, and from the start in the full pass). It upserts them with converted=true,
 *  each with a snapshot of the Deal it became (Converted_Deal -> `deal`: stage, amount, closing date, owner).
 *  A Deal edited after conversion does not change its lead's Modified_Time, so a third read follows: Deals modified since dealCursor;
 *  the copied leads that became one of those Deals are upserted again with the new snapshot.
 *
 * Safe with two instances: upserts are idempotent, an older read never overwrites a newer one (modifiedAt guard), and a full
 * pass only removes a row that no sync touched since the pass began AND that Zoho no longer returns when asked for it by id
 * (a skipped or reordered read, or a clock difference between instances, can never delete a lead Zoho still has).
 * The copy holds leads exactly as Zoho returned them; local overlay patches are applied when reading (applyLeadPatches).
 * One exception: a Lead Status picked in Sales OS that Zoho does not have yet is kept in the copy's status (services/lead-status.ts),
 * so status filters and counts match what people see.
 */
import type { Deps } from "../deps.js";
import type { LeadMirrorQuery, ListLeadsOptions, ListLeadsResult, ListedLead, OverlayRecord, StatusChange } from "../ports/index.js";
import type { DealSnapshot } from "../schemas/canonical.js";
import { isFresh, isoOrNull } from "../store/lead-mirror-shared.js";
import { applyLocalStatuses } from "./lead-status.js";

export const MIRROR_STATE_KEY = "leadMirror:state";
/**
 * Bump when the copy needs a field it did not hold before: the next sync runs a full pass (once) to fill it.
 * 2 = Last_Activity_Time (lastActivityAt). 3 = converted Deal (dealId, convertedAt, deal snapshot). 4 = the same, re-run: 3 shipped before the Converted_Deal mapping.
 * 5 = loss reasons, qualification tags, segment, campaign / UTM / ad / form fields.
 */
export const MIRROR_DATA_VERSION = 5;

export interface MirrorState {
  /** When the first full load finished. Unset = the mirror is not usable yet. */
  fullLoadCompletedAt?: string;
  fullLoadStartedAt?: string;
  /** First full load only: Created_Time to resume from after a restart. */
  loadAfter?: string;
  /** Start of the last successful sync pass (the Leads page falls back to Zoho when this gets old). */
  lastSyncAt?: string;
  /** Newest Zoho Modified_Time copied so far. */
  modifiedCursor?: string;
  lastReconcileAt?: string;
  /** Last time a full pass was started (successful or not): a failing pass is retried after reconcileRetryMinutes, not every tick. */
  lastReconcileAttemptAt?: string;
  lastReconcileDeleted?: number;
  /** Version of the data in the copy (see MIRROR_DATA_VERSION). Unset = 1 (before lastActivityAt was copied). */
  dataVersion?: number;
  lastError?: string;
  /** Newest Modified_Time copied by the converted-leads pass (Zoho hides converted leads from the normal read). Unset = never run. */
  convertedCursor?: string;
  /** Set when the converted-leads pass failed last time; cleared by the next success. */
  convertedError?: string;
  /** Newest Deal Modified_Time handled by the deal refresh. Unset = start from now (the full pass copies every converted lead's Deal). */
  dealCursor?: string;
  /** Set when the deal refresh failed last time; cleared by the next success. */
  dealError?: string;
  /** Newest Task Modified_Time handled by the follow-up refresh. Unset = read every open task (then incremental). */
  taskCursor?: string;
  /** Last time every open task was read (daily, with the full pass). */
  lastTaskFullAt?: string;
  taskError?: string;
  /** Newest Call Modified_Time handled by the call refresh. Unset = read every call (then incremental). */
  callCursor?: string;
  /** Last time every call was read (daily, like tasks). */
  lastCallFullAt?: string;
  /** CALL_SUMMARY_VERSION of the last full call read: a newer version reads every call again on the next pass. */
  callSummaryVersion?: number;
  callError?: string;
  /**
   * Set when a read could not reach every lead (more leads than one window share one second): the copy may be missing leads, so the
   * Leads page reads Zoho live until a full pass completes without that problem.
   */
  incomplete?: string;
}

type MirrorDeps = Pick<Deps, "stores" | "config" | "clock" | "log">;

export async function readMirrorState(deps: Pick<Deps, "stores">): Promise<MirrorState> {
  try { return JSON.parse((await deps.stores.kv.get(MIRROR_STATE_KEY)) ?? "{}") as MirrorState; } catch { return {}; }
}
const writeState = (deps: Pick<Deps, "stores">, s: MirrorState) => deps.stores.kv.set(MIRROR_STATE_KEY, JSON.stringify(s));

/** One "stale" warning per 5 minutes per process, not one per request. */
const lastStaleWarn = new WeakMap<object, number>();

/** The Leads page may use the mirror: enabled, first full load done, and the last sync is recent. */
export async function mirrorReady(deps: MirrorDeps): Promise<boolean> {
  const cfg = deps.config.enrichment.leadMirror;
  if (!cfg.enabled || !deps.stores.leadMirror) return false;
  const s = await readMirrorState(deps);
  if (!s.fullLoadCompletedAt || !s.lastSyncAt) return false;
  if (s.incomplete) {
    if (Date.now() - (lastStaleWarn.get(deps.log) ?? 0) > 300_000) {
      lastStaleWarn.set(deps.log, Date.now());
      deps.log.warn({ incomplete: s.incomplete }, "lead mirror may be missing leads: the Leads page reads Zoho live until a full pass completes");
    }
    return false;
  }
  const age = deps.clock.now().getTime() - Date.parse(s.lastSyncAt);
  if (age > cfg.maxStaleMinutes * 60_000) {
    if (Date.now() - (lastStaleWarn.get(deps.log) ?? 0) > 300_000) {
      lastStaleWarn.set(deps.log, Date.now());
      deps.log.warn({ lastSyncAt: s.lastSyncAt, lastError: s.lastError }, "lead mirror is stale: the Leads page reads Zoho live until the sync recovers");
    }
    return false;
  }
  return true;
}

/** Same options and result as CrmPort.listLeads, answered from the mirror, with local overlay patches applied (like OverlayCrm.listLeads). */
export async function mirrorList(deps: Pick<Deps, "stores" | "crm">, q: LeadMirrorQuery, patches?: Map<string, OverlayRecord>): Promise<ListLeadsResult> {
  const r = await deps.stores.leadMirror!.query(q);
  if (!deps.crm.applyLeadPatches) return r;
  let items = await deps.crm.applyLeadPatches(r.items, patches);
  if (q.ownerIds && patches?.size) { const set = new Set(q.ownerIds); items = items.filter((l) => !!l.ownerId && set.has(l.ownerId)); }
  if (q.ownerId && patches?.size) {
    // A reassignment saved locally (Zoho read-only) is not in the copy's owner column: filter on the patched owner instead.
    items = items.filter((l) => l.ownerId === q.ownerId);
    const unfiltered = !q.search && !q.status && !q.leadSource && !q.createdAfter && !q.createdBefore && !q.excludeStatuses?.length && !q.ids?.length;
    if (unfiltered && !q.cursor) {
      const have = new Set(items.map((l) => l.id));
      const extra: ListedLead[] = [];
      for (const [id, rec] of patches) {
        if (rec.patch.ownerId !== q.ownerId || have.has(id)) continue;
        const l = await deps.crm.getLead(id).catch(() => null);
        if (l) extra.push(l as unknown as ListedLead);
      }
      items = [...extra, ...items];
    }
  }
  return { ...r, items };
}

type Key = "created" | "modified";

/**
 * Reads leads from Zoho oldest first by Created_Time or Modified_Time, calling onBatch for each page. COQL offsets stop
 * working past a ceiling, so after `windowPages` pages the next window starts just before the last timestamp read
 * (rows on that second are read again; upserts are idempotent). Sequential on purpose: it must not compete with live requests.
 */
async function readAll(
  deps: MirrorDeps & Pick<Deps, "crm">, key: Key, after: string | undefined,
  onBatch: (items: ListedLead[]) => Promise<void>, onWindow?: (after: string) => Promise<void>, extra: Partial<ListLeadsOptions> = {},
): Promise<{ read: number; newestModified: string | null; forcedSteps: number }> {
  const cfg = deps.config.enrichment.leadMirror;
  const list = (o: ListLeadsOptions) => (deps.crm.listLeadsUnpatched ? deps.crm.listLeadsUnpatched(o) : deps.crm.listLeads(o));
  const stamp = (l: ListedLead) => isoOrNull(key === "created" ? l.createdAt : l.modifiedAt);
  // Offsets shift while a window is read (a lead edited or deleted in Zoho mid-scan moves every later row by one), so each page
  // starts a few rows before the previous one ended: a shifted row is read twice instead of never. Upserts are idempotent.
  const overlap = Math.floor(cfg.pageSize / 10);
  let read = 0;
  let newestModified: string | null = null;
  let forcedSteps = 0;
  for (;;) {
    let offset = 0;
    let last: string | null = null;
    let exhausted = false;
    for (let page = 0; page < cfg.windowPages; page++) {
      const r = await list({
        order: key === "created" ? "created_asc" : "modified_asc", cursor: String(offset), limit: cfg.pageSize,
        ...extra, ...(after ? (key === "created" ? { createdAfter: after } : { modifiedAfter: after }) : {}),
      });
      if (r.items.length) {
        await onBatch(r.items);
        read += r.items.length;
        for (const l of r.items) { const m = isoOrNull(l.modifiedAt); if (m && (!newestModified || m > newestModified)) newestModified = m; }
        last = stamp(r.items[r.items.length - 1]!) ?? last;
      }
      offset += r.items.length > overlap ? r.items.length - overlap : r.items.length;
      if (!r.nextCursor || r.items.length === 0) { exhausted = true; break; }
    }
    if (exhausted) return { read, newestModified, forcedSteps };
    if (!last) throw new Error(`lead mirror: Zoho returned leads without a ${key === "created" ? "Created_Time" : "Modified_Time"}; cannot page past ${offset} leads`);
    let next = new Date(Date.parse(last) - 1000).toISOString();
    if (after && Date.parse(next) <= Date.parse(after)) {
      // A whole window on one second: step past it. Leads on that second beyond the window are NOT read by this pass (only the
      // Modified_Time sync can still bring them in), so the caller must not treat "not seen" as "deleted in Zoho".
      next = last;
      forcedSteps++;
      deps.log.error({ key, at: last, window: cfg.windowPages * cfg.pageSize }, "lead mirror: more leads than one window share one second; leads on it may be skipped by this read");
    }
    after = next;
    await onWindow?.(after);
  }
}

/** Attaches the Deal snapshot (Zoho Converted_Deal) to each converted lead, 50 Deals per read. Leads without a Deal are left as they are. */
export async function attachDeals(deps: Pick<Deps, "crm" | "log">, items: ListedLead[]): Promise<ListedLead[]> {
  if (!deps.crm.dealsByIds) return items;
  const ids = [...new Set(items.map((l) => l.dealId).filter((v): v is string => !!v))];
  const byId = new Map<string, DealSnapshot>();
  try {
    for (let i = 0; i < ids.length; i += 50) for (const d of await deps.crm.dealsByIds(ids.slice(i, i + 50))) byId.set(d.id, d);
  } catch (err) {
    // A failing Deal read must not stop converted leads from being copied (they keep their last Deal snapshot).
    deps.log.error({ err: err instanceof Error ? err.message : String(err) }, "lead mirror: reading converted leads' Deals failed");
  }
  return items.map((l) => {
    const d = l.dealId ? byId.get(l.dealId) : undefined;
    return d ? { ...l, deal: d } : l;
  });
}

/** Most Deal pages read by one refresh (the cursor moves on, so the rest is read at the next tick). */
const DEAL_PAGES = 10;
const DEAL_PAGE = 200;

/**
 * Deals edited after conversion (stage, amount, ...) do not touch their lead's Modified_Time: reads the Deals modified since dealCursor
 * and upserts the copied leads that became one of them, with the new snapshot. Read-only. Failure is recorded in state.dealError.
 */
async function dealRefresh(deps: MirrorDeps & Pick<Deps, "crm">, state: MirrorState, upsert: (items: ListedLead[]) => Promise<void>): Promise<number> {
  const store = deps.stores.leadMirror;
  if (!deps.crm.dealsModifiedAfter || !store) return 0;
  const cfg = deps.config.enrichment.leadMirror;
  if (!state.dealCursor) { state.dealCursor = deps.clock.now().toISOString(); return 0; }
  try {
    const from = new Date(Date.parse(state.dealCursor) - cfg.overlapMinutes * 60_000).toISOString();
    const changed = new Map<string, DealSnapshot>();
    let cursor: string | null = null;
    let newest: string | null = null;
    for (let page = 0; page < DEAL_PAGES; page++) {
      const r = await deps.crm.dealsModifiedAfter(from, cursor, DEAL_PAGE);
      for (const d of r.items) { changed.set(d.id, d); if (d.modifiedAt && (!newest || d.modifiedAt > newest)) newest = d.modifiedAt; }
      cursor = r.nextCursor;
      if (!cursor) break;
    }
    let updated = 0;
    if (changed.size) {
      // Looked up by Deal id (500 per query), never by loading every converted lead. A lead whose stored Deal snapshot already has
      // the same modifiedAt is skipped, so the overlap window re-reading the same Deal costs no writes.
      const hits: ListedLead[] = [];
      const dealIds = [...changed.keys()];
      for (let i = 0; i < dealIds.length; i += 500) {
        const found = (await store.query({ onlyConverted: true, dealIds: dealIds.slice(i, i + 500), order: "created_asc", limit: 1_000_000 })).items;
        for (const l of found) {
          const d = l.dealId ? changed.get(l.dealId) : undefined;
          if (d && !(d.modifiedAt && l.deal?.modifiedAt === d.modifiedAt)) hits.push({ ...l, deal: d });
        }
      }
      if (hits.length) await upsert(hits);
      updated = hits.length;
    }
    if (newest && newest > state.dealCursor) state.dealCursor = newest;
    delete state.dealError;
    return updated;
  } catch (err) {
    state.dealError = err instanceof Error ? err.message : String(err);
    deps.log.error({ err: state.dealError }, "lead mirror: deal refresh failed");
    return 0;
  }
}

type CallSummary = NonNullable<ListedLead["zohoCalls"]>;
const NO_CALLS: CallSummary = { count: 0, first: null, last: null };
const leadNameOf = (l: ListedLead) => [l.firstName, l.lastName].filter(Boolean).join(" ").trim() || l.company || undefined;

/**
 * Lead rows are replaced whole by each Zoho read, which carries neither the Deal snapshot, the follow-up date nor the call summary (those
 * come from the Deal, Task and Call reads). Keeps them from the current copy unless the incoming lead sets them. With `fillNew` (after the
 * first load): every lead is compared with its copy, so a changed Zoho Lead_Status is returned as a status change; and a lead copied for
 * the first time gets its follow-up date and calls read now (50 leads per read), not only at the next daily pass.
 */
async function keepCopiedExtras(deps: MirrorDeps & Pick<Deps, "crm">, items: ListedLead[], fillNew = false): Promise<{ items: ListedLead[]; changes: StatusChange[] }> {
  const store = deps.stores.leadMirror!;
  const need = fillNew ? items : items.filter((l) => l.followUpAt === undefined || l.zohoCalls === undefined || (l.dealId && !l.deal));
  if (!need.length) return { items, changes: [] };
  const prev = new Map<string, ListedLead>();
  for (let i = 0; i < need.length; i += 500) {
    const ids = need.slice(i, i + 500).map((l) => l.id);
    for (const l of (await store.query({ ids, limit: ids.length })).items) prev.set(l.id, l);
  }
  const fresh = fillNew ? need.filter((l) => !prev.has(l.id)).map((l) => l.id) : [];
  const due: Record<string, string | null> = {};
  const calls: Record<string, CallSummary> = {};
  for (let i = 0; i < fresh.length; i += 50) {
    const chunk = fresh.slice(i, i + 50);
    try {
      if (deps.crm.openTaskDueDates) { const got = await deps.crm.openTaskDueDates(chunk); for (const id of chunk) due[id] = got[id] ?? null; }
      if (deps.crm.callSummary) { const got = await deps.crm.callSummary(chunk); for (const id of chunk) calls[id] = got[id] ?? NO_CALLS; }
    } catch (err) {
      deps.log.warn({ err: err instanceof Error ? err.message : String(err) }, "lead mirror: follow-up dates / calls of new leads not read; the next pass fills them");
      break;
    }
  }
  const now = deps.clock.now().toISOString();
  const changes: StatusChange[] = [];
  const out = items.map((l) => {
    const p = prev.get(l.id);
    if (!p) {
      const o = { ...l };
      if (o.followUpAt === undefined && l.id in due) o.followUpAt = due[l.id];
      if (o.zohoCalls === undefined && calls[l.id]) o.zohoCalls = calls[l.id];
      return o;
    }
    // A Zoho status change: only from a read at least as new as the copy (an older read never counts as a change).
    const before = p.rawStatus ?? null, after = l.rawStatus ?? null;
    if (fillNew && before !== after && isFresh(isoOrNull(l.modifiedAt), isoOrNull(p.modifiedAt))) {
      changes.push({ leadId: l.id, from: before, to: after, changedAt: isoOrNull(l.modifiedAt) ?? now, detectedAt: now, ownerId: l.ownerId ?? null, ...(leadNameOf(l) ? { leadName: leadNameOf(l) } : {}) });
    }
    const o = { ...l };
    if (o.followUpAt === undefined && p.followUpAt !== undefined) o.followUpAt = p.followUpAt;
    if (o.zohoCalls === undefined && p.zohoCalls !== undefined) o.zohoCalls = p.zohoCalls;
    if (o.dealId && !o.deal && p.deal && p.deal.id === o.dealId) o.deal = p.deal;
    return o;
  });
  return { items: out, changes };
}

const CALL_PAGES = 10;
/** What a copied lead's zohoCalls holds. 2: missed calls kept apart, changedAt (10 Dec 2026). A bump re-reads every call on the next pass.
 * 3: booked calls nobody made and cancelled ones are no longer counted as calls; booked ones are kept apart (26 Dec 2026). */
export const CALL_SUMMARY_VERSION = 3;
const sameCalls = (a: CallSummary | undefined, b: CallSummary) => !!a && a.count === b.count && a.first === b.first && a.last === b.last && a.lastBy === b.lastBy
  && a.missed?.count === b.missed?.count && a.missed?.last === b.missed?.last && a.changedAt === b.changedAt
  && JSON.stringify((a.booked ?? []).map((x) => [x.at, x.madeAt])) === JSON.stringify((b.booked ?? []).map((x) => [x.at, x.madeAt]));

/**
 * Calls logged in Zoho per lead (zohoCalls: count, first and last call that already happened, who made the last), kept on the copied lead.
 * A lead called from a phone and logged in Zoho is "called" even when its status still says Untouched. Incremental: leads whose Calls
 * changed since callCursor are re-read; full (first run, then daily): every call is read. Read-only; failure is recorded in state.callError.
 */
async function callRefresh(deps: MirrorDeps & Pick<Deps, "crm">, state: MirrorState, upsert: (items: ListedLead[]) => Promise<void>, forceFull: boolean): Promise<number> {
  const store = deps.stores.leadMirror;
  const crm = deps.crm;
  if (!crm.callSummary || !crm.callsChangedAfter || !store) return 0;
  const cfg = deps.config.enrichment.leadMirror;
  const startedAt = deps.clock.now().toISOString();
  try {
    let updated = 0;
    if (forceFull || !state.callCursor) {
      const all = await crm.callSummary();
      let cursor: string | null = "0";
      while (cursor !== null) {
        const r: ListLeadsResult = await store.query({ order: "created_asc", limit: 2000, cursor });
        cursor = r.nextCursor;
        const changed = r.items.filter((l) => !sameCalls(l.zohoCalls, all[l.id] ?? NO_CALLS)).map((l) => ({ ...l, zohoCalls: all[l.id] ?? NO_CALLS }));
        if (changed.length) { await upsert(changed); updated += changed.length; }
      }
      state.callCursor = startedAt;
      state.lastCallFullAt = startedAt;
      state.callSummaryVersion = CALL_SUMMARY_VERSION;
    } else {
      const from = new Date(Date.parse(state.callCursor) - cfg.overlapMinutes * 60_000).toISOString();
      const ids = new Set<string>();
      let cursor: string | null = null;
      let newest: string | null = null;
      for (let page = 0; page < CALL_PAGES; page++) {
        const r = await crm.callsChangedAfter(from, cursor, 200);
        for (const t of r.items) { ids.add(t.recordId); if (t.modifiedAt && (!newest || t.modifiedAt > newest)) newest = t.modifiedAt; }
        cursor = r.nextCursor;
        if (!cursor) break;
      }
      if (cursor) deps.log.info({ calls: ids.size }, "lead mirror: more call changes than one pass reads; the rest are read next pass");
      const list = [...ids];
      for (let i = 0; i < list.length; i += 50) {
        const chunk = list.slice(i, i + 50);
        const leads = (await store.query({ ids: chunk, limit: chunk.length })).items; // Calls on Deals / Contacts match no lead
        if (!leads.length) continue;
        const got = await crm.callSummary(leads.map((l) => l.id));
        const changed = leads.filter((l) => !sameCalls(l.zohoCalls, got[l.id] ?? NO_CALLS)).map((l) => ({ ...l, zohoCalls: got[l.id] ?? NO_CALLS }));
        if (changed.length) { await upsert(changed); updated += changed.length; }
      }
      if (newest && newest > state.callCursor) state.callCursor = newest;
    }
    delete state.callError;
    return updated;
  } catch (err) {
    state.callError = err instanceof Error ? err.message : String(err);
    deps.log.error({ err: state.callError }, "lead mirror: call refresh failed");
    return 0;
  }
}

const TASK_PAGES = 10;

/**
 * Follow-up dates: the earliest due date of each lead's open Zoho Tasks, kept on the copied lead (followUpAt; null = none open).
 * Incremental: leads whose Tasks changed since taskCursor get their date re-read. Full (first run, then daily): every open task is read
 * and every copied lead whose date differs is updated. Read-only. Failure is recorded in state.taskError.
 */
async function taskRefresh(deps: MirrorDeps & Pick<Deps, "crm">, state: MirrorState, upsert: (items: ListedLead[]) => Promise<void>, forceFull: boolean): Promise<number> {
  const store = deps.stores.leadMirror;
  const crm = deps.crm;
  if (!crm.openTaskDueDates || !crm.tasksModifiedAfter || !store) return 0;
  const cfg = deps.config.enrichment.leadMirror;
  const startedAt = deps.clock.now().toISOString();
  try {
    let updated = 0;
    if (forceFull || !state.taskCursor) {
      const due = await crm.openTaskDueDates();
      let cursor: string | null = "0";
      while (cursor !== null) {
        const r: ListLeadsResult = await store.query({ order: "created_asc", limit: 2000, cursor });
        cursor = r.nextCursor;
        const changed = r.items.filter((l) => l.followUpAt !== (due[l.id] ?? null)).map((l) => ({ ...l, followUpAt: due[l.id] ?? null }));
        if (changed.length) { await upsert(changed); updated += changed.length; }
      }
      state.taskCursor = startedAt;
      state.lastTaskFullAt = startedAt;
    } else {
      const from = new Date(Date.parse(state.taskCursor) - cfg.overlapMinutes * 60_000).toISOString();
      const ids = new Set<string>();
      let cursor: string | null = null;
      let newest: string | null = null;
      for (let page = 0; page < TASK_PAGES; page++) {
        const r = await crm.tasksModifiedAfter(from, cursor, 200);
        for (const t of r.items) { ids.add(t.recordId); if (t.modifiedAt && (!newest || t.modifiedAt > newest)) newest = t.modifiedAt; }
        cursor = r.nextCursor;
        if (!cursor) break;
      }
      if (cursor) deps.log.info({ tasks: ids.size }, "lead mirror: more task changes than one pass reads; the rest are read next pass");
      const all = [...ids];
      for (let i = 0; i < all.length; i += 50) {
        const chunk = all.slice(i, i + 50);
        const leads = (await store.query({ ids: chunk, limit: chunk.length })).items; // Tasks on Deals / Contacts match no lead
        if (!leads.length) continue;
        const due = await crm.openTaskDueDates(leads.map((l) => l.id));
        const changed = leads.filter((l) => l.followUpAt !== (due[l.id] ?? null)).map((l) => ({ ...l, followUpAt: due[l.id] ?? null }));
        if (changed.length) { await upsert(changed); updated += changed.length; }
      }
      if (newest && newest > state.taskCursor) state.taskCursor = newest;
    }
    delete state.taskError;
    return updated;
  } catch (err) {
    state.taskError = err instanceof Error ? err.message : String(err);
    deps.log.error({ err: state.taskError }, "lead mirror: follow-up (task) refresh failed");
    return 0;
  }
}

/**
 * Brings converted leads into the copy (read-only: a COQL read with Converted__s = true). Incremental from convertedCursor, or from
 * the start when `full` or when it has never run. Returns false when it failed (recorded in state.convertedError; the caller decides
 * what that blocks).
 */
async function convertedPass(
  deps: MirrorDeps & Pick<Deps, "crm">, state: MirrorState, upsert: (items: ListedLead[]) => Promise<void>, full: boolean,
): Promise<{ ok: boolean; read: number; forcedSteps: number }> {
  const cfg = deps.config.enrichment.leadMirror;
  try {
    const from = !full && state.convertedCursor
      ? new Date(Date.parse(state.convertedCursor) - cfg.overlapMinutes * 60_000).toISOString() : undefined;
    const r = await readAll(deps, "modified", from, async (items) => upsert(await attachDeals(deps, items)), undefined, { onlyConverted: true });
    if (r.newestModified && (!state.convertedCursor || r.newestModified > state.convertedCursor)) state.convertedCursor = r.newestModified;
    // Nothing converted at all: still mark the pass as done (an empty cursor would re-read from the start every tick).
    state.convertedCursor ??= deps.clock.now().toISOString();
    delete state.convertedError;
    return { ok: true, read: r.read, forcedSteps: r.forcedSteps };
  } catch (err) {
    state.convertedError = err instanceof Error ? err.message : String(err);
    deps.log.error({ err: state.convertedError }, "lead mirror: converted-leads pass failed");
    return { ok: false, read: 0, forcedSteps: 0 };
  }
}

export interface ConvertedCheck { ok: boolean; mirrorReady: boolean; converted: number; total: number; message: string | null }

/** Ops check: the lead mirror is in use but holds no converted lead, so conversion numbers cannot be trusted. */
export async function convertedMirrorCheck(deps: MirrorDeps): Promise<ConvertedCheck> {
  const store = deps.stores.leadMirror;
  if (!deps.config.enrichment.leadMirror.enabled || !store) return { ok: true, mirrorReady: false, converted: 0, total: 0, message: null };
  const s = await readMirrorState(deps);
  const [converted, total] = [await store.countConverted(), await store.count()];
  if (!s.fullLoadCompletedAt || total === 0) return { ok: true, mirrorReady: false, converted, total, message: null };
  if (converted === 0) {
    return { ok: false, mirrorReady: true, converted, total, message: `No converted leads have been copied from Zoho yet (0 of ${total} copied leads), so deal and conversion numbers may be wrong${s.convertedError ? `. Zoho said: ${s.convertedError}` : ""}.` };
  }
  return { ok: !s.convertedError, mirrorReady: true, converted, total, message: s.convertedError ? `Converted leads could not be copied from Zoho, so deal numbers may be out of date. Zoho said: ${s.convertedError}` : null };
}

export interface MirrorSyncResult { mode: "disabled" | "initial" | "incremental"; read: number; reconciled: boolean; deleted: number }

const FORCED = (n: number) => `${n} window(s) of leads share one second, so the copy may be missing leads`;

/** extras: also the converted leads, Deals, Tasks and Calls (most of the Zoho reads; the scheduler asks for them every 2 minutes, not at every tick). */
/**
 * A lead just seen by the new-lead check goes into the copy at once (its created time and owner are needed to send its tier within the
 * minute). Only one that is not there yet; the regular sync keeps it up to date from then on. Never throws.
 */
export async function copyNewLeads(deps: Deps, leads: ListedLead[]): Promise<void> {
  const store = deps.stores.leadMirror;
  if (!store || !leads.length) return;
  try {
    if (!(await mirrorReady(deps))) return;
    const have = new Set((await store.query({ ids: leads.map((l) => l.id), limit: leads.length })).items.map((l) => l.id));
    const rows = leads.filter((l) => !have.has(l.id)).map((l) => ({ ...l, followUpAt: null, zohoCalls: NO_CALLS }));
    if (rows.length) await store.upsertMany(rows as ListedLead[], deps.clock.now().toISOString());
  } catch (err) { deps.log.warn({ err: err instanceof Error ? err.message : String(err) }, "lead mirror: new leads not copied at once; the next sync brings them"); }
}

export async function leadMirrorSync(deps: Deps, opts: { extras?: boolean } = {}): Promise<MirrorSyncResult> {
  const extras = opts.extras !== false;
  const cfg = deps.config.enrichment.leadMirror;
  const store = deps.stores.leadMirror;
  if (!cfg.enabled || !store) return { mode: "disabled", read: 0, reconciled: false, deleted: 0 };
  const nowIso = () => deps.clock.now().toISOString();
  // New leads get their follow-up date at once only after the first load (the first task pass covers the whole first load).
  let fillNew = false;
  const write = async (read: ListedLead[], fromCopy: boolean) => {
    // A status picked in Sales OS and not in Zoho yet stays the lead's status (Zoho wins when its own status changed since).
    const items = await applyLocalStatuses(deps, read, fromCopy);
    const { items: rows, changes } = await keepCopiedExtras(deps, items, fillNew);
    await store.upsertMany(rows, nowIso());
    // Status changes are logged after the copy is written; a failure to log never stops the sync.
    if (changes.length && deps.stores.statusLog) await deps.stores.statusLog.append(changes).catch((err) => deps.log.warn({ err: err instanceof Error ? err.message : String(err), n: changes.length }, "lead mirror: status changes not logged"));
  };
  /** Leads just read from Zoho. */
  const upsert = (read: ListedLead[]) => write(read, false);
  /** Stored rows written again with calls, tasks or a Deal added: their status is the copy's own, not a fresh Zoho read. */
  const upsertCopy = (read: ListedLead[]) => write(read, true);
  const list = (o: ListLeadsOptions) => (deps.crm.listLeadsUnpatched ? deps.crm.listLeadsUnpatched(o) : deps.crm.listLeads(o));
  const state = await readMirrorState(deps);
  const startedAt = nowIso();
  const ageMs = (iso: string) => deps.clock.now().getTime() - Date.parse(iso);
  try {
    if (!state.fullLoadCompletedAt) {
      state.fullLoadStartedAt ??= startedAt;
      await writeState(deps, state);
      const r = await readAll(deps, "created", state.loadAfter, upsert, async (a) => { state.loadAfter = a; await writeState(deps, state); });
      delete state.loadAfter;
      state.fullLoadCompletedAt = nowIso();
      state.lastSyncAt = startedAt;
      state.modifiedCursor = state.fullLoadStartedAt;
      state.dataVersion = MIRROR_DATA_VERSION;
      // The first verification pass runs soon (not a day later): leads that shared a page boundary with others on one second, or
      // that moved while the load ran, are read again, and anything Zoho no longer has is removed.
      const firstPassHours = Math.min(1, cfg.reconcileHours);
      state.lastReconcileAt = new Date(deps.clock.now().getTime() - (cfg.reconcileHours - firstPassHours) * 3_600_000).toISOString();
      if (r.forcedSteps > 0) state.incomplete = FORCED(r.forcedSteps); else delete state.incomplete;
      delete state.lastError;
      // Converted leads right away (not at the next tick), so the Ops check does not flag a mirror that is simply new.
      const conv = await convertedPass(deps, state, upsert, true);
      if (conv.forcedSteps > 0) state.incomplete = FORCED(conv.forcedSteps);
      await writeState(deps, state);
      deps.log.info({ leads: r.read, converted: conv.read }, "lead mirror: first full load complete");
      return { mode: "initial", read: r.read + conv.read, reconciled: false, deleted: 0 };
    }

    fillNew = true;
    // Incremental: everything modified since the newest Modified_Time copied (minus the overlap).
    const from = new Date(Date.parse(state.modifiedCursor ?? state.fullLoadStartedAt ?? state.fullLoadCompletedAt) - cfg.overlapMinutes * 60_000).toISOString();
    const inc = await readAll(deps, "modified", from, upsert);
    // Everything changed up to the start of this read is copied, so the next one starts there (minus the overlap), not at the newest change:
    // after a big load that would read the same leads again at every tick until something else changed.
    const upTo = inc.newestModified && inc.newestModified > startedAt ? inc.newestModified : inc.forcedSteps > 0 ? inc.newestModified : startedAt;
    if (upTo && (!state.modifiedCursor || upTo > state.modifiedCursor)) state.modifiedCursor = upTo;
    state.lastSyncAt = startedAt;
    delete state.lastError;
    // A Modified_Time window that could not be read completely: the next full pass repairs it (and clears this).
    if (inc.forcedSteps > 0) state.incomplete = FORCED(inc.forcedSteps);
    await writeState(deps, state);
    let read = inc.read, deleted = 0, reconciled = false;
    // Converted leads (hidden from the reads above). A failure here is recorded but does not stop the rest of the sync.
    if (extras) {
    const conv = await convertedPass(deps, state, upsert, false);
    read += conv.read;
    if (conv.forcedSteps > 0) state.incomplete = FORCED(conv.forcedSteps);
    // Deals changed in Zoho after conversion (won, amount, ...). A failure is recorded but does not stop the sync.
    read += await dealRefresh(deps, state, upsertCopy);
    // Follow-up dates from open Zoho Tasks: every open task once a day (and the first time), else only leads whose Tasks changed.
    const taskFullDue = !state.lastTaskFullAt || ageMs(state.lastTaskFullAt) >= cfg.reconcileHours * 3_600_000;
    read += await taskRefresh(deps, state, upsertCopy, taskFullDue);
    // Calls logged in Zoho (a called lead is "called" even when its status still says Untouched): same pattern as tasks.
    const callFullDue = !state.lastCallFullAt || ageMs(state.lastCallFullAt) >= cfg.reconcileHours * 3_600_000 || state.callSummaryVersion !== CALL_SUMMARY_VERSION;
    read += await callRefresh(deps, state, upsertCopy, callFullDue);
    }
    // Old-lead moves (off unless switched on; at most every 10 minutes) run on the freshest copy. Loaded here, not imported at the
    // top: old-leads uses the allocation and report services, which use this module.
    // Not awaited: the moves (Zoho timeline reads, owner changes) must not hold up the 20-second sync.
    void import("./old-leads.js").then((m) => m.maybeRunOldLeads(deps)).catch(() => undefined);
    await writeState(deps, state);

    // Full pass: refresh everything and drop the copies Zoho no longer has. Due daily (or soon, while the copy is flagged incomplete);
    // a pass that fails is retried after reconcileRetryMinutes, not at every tick (it re-reads every lead).
    const due = !state.lastReconcileAt || ageMs(state.lastReconcileAt) >= cfg.reconcileHours * 3_600_000 || !!state.incomplete || (state.dataVersion ?? 1) < MIRROR_DATA_VERSION;
    const retryOk = !state.lastReconcileAttemptAt || ageMs(state.lastReconcileAttemptAt) >= cfg.reconcileRetryMinutes * 60_000;
    if (due && retryOk) {
      const passStart = nowIso();
      state.lastReconcileAttemptAt = passStart;
      await writeState(deps, state);
      const full = await readAll(deps, "created", undefined, upsert);
      read += full.read;
      // Converted leads too, from the start: they are never returned by the read above, so without this they would look "stale" here.
      const convFull = await convertedPass(deps, state, upsert, true);
      read += convFull.read;
      if (!convFull.ok) throw new Error(`full pass stopped before removing anything: converted-leads read failed (${state.convertedError})`);
      full.forcedSteps += convFull.forcedSteps;
      const stale = await store.countStale(passStart);
      const total = await store.count();
      if (stale > Math.max(25, total * cfg.maxDeleteShare)) {
        deps.log.error({ stale, total }, "lead mirror: full pass would remove too many leads; nothing removed (check that Zoho returned every lead)");
        state.lastError = `full pass skipped removing ${stale} of ${total} leads`;
      } else if (stale > 0) {
        // Not seen by this pass is only a candidate: ask Zoho for each one by id. Still there = refreshed and kept; gone = removed.
        const candidates = await store.staleIds(passStart, stale + 100);
        const gone: string[] = [];
        for (let i = 0; i < candidates.length; i += 50) {
          const chunk = candidates.slice(i, i + 50);
          const r = await list({ ids: chunk, limit: 50 });
          await upsert(r.items);
          const found = new Set(r.items.map((l) => l.id));
          for (const id of chunk) if (!found.has(id)) gone.push(id);
        }
        deleted = await store.deleteStaleIds(gone, passStart);
        if (deleted) deps.log.info({ deleted }, "lead mirror: removed leads deleted in Zoho");
      }
      if (full.forcedSteps > 0) {
        // This pass could not reach every lead either: keep the page on Zoho until a pass can.
        state.incomplete = FORCED(full.forcedSteps);
        state.lastError = `full pass: ${state.incomplete}`;
        deps.log.error({ forcedSteps: full.forcedSteps }, "lead mirror: the Leads page reads Zoho live because some leads cannot be read in time order (too many on one second)");
      } else delete state.incomplete;
      if (await store.countConverted() === 0) deps.log.warn({ total }, "lead mirror: no converted leads after a full pass (conversion numbers are not available)");
      state.lastReconcileAt = nowIso();
      state.dataVersion = MIRROR_DATA_VERSION;
      state.lastReconcileDeleted = deleted;
      reconciled = true;
      await writeState(deps, state);
    }
    return { mode: "incremental", read, reconciled, deleted };
  } catch (err) {
    state.lastError = err instanceof Error ? err.message : String(err);
    await writeState(deps, state).catch(() => undefined);
    throw err;
  }
}
