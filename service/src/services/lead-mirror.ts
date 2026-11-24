/**
 * Lead mirror: a local copy of the Zoho leads (table zoho_leads) so the Leads page lists, filters and counts from Postgres
 * (tens of ms) instead of reading Zoho live (about 0.5 s per 200 leads). Zoho stays read-only: this only READS it.
 *
 * leadMirrorSync (every 5 minutes, job of the same name):
 *  1. First run: full load, oldest lead first, in windows (resumable after a restart). The mirror is "ready" once it completes;
 *     until then the Leads page keeps reading Zoho live.
 *  2. After that: incremental. Leads modified since the newest Modified_Time already copied (minus a few minutes of overlap).
 *  3. Once a day (reconcileHours): a full pass that re-reads every lead and removes the copies that Zoho no longer has.
 *
 * Safe with two instances: upserts are idempotent, an older read never overwrites a newer one (modifiedAt guard), and a full
 * pass only deletes rows that NO sync touched since that pass started (a concurrent run keeps its rows alive).
 * The copy holds leads exactly as Zoho returned them; local overlay patches are applied when reading (applyLeadPatches).
 */
import type { Deps } from "../deps.js";
import type { LeadMirrorQuery, ListLeadsOptions, ListLeadsResult, ListedLead } from "../ports/index.js";
import { isoOrNull } from "../store/lead-mirror-shared.js";

export const MIRROR_STATE_KEY = "leadMirror:state";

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
  lastReconcileDeleted?: number;
  lastError?: string;
}

type MirrorDeps = Pick<Deps, "stores" | "config" | "clock" | "log">;

export async function readMirrorState(deps: Pick<Deps, "stores">): Promise<MirrorState> {
  try { return JSON.parse((await deps.stores.kv.get(MIRROR_STATE_KEY)) ?? "{}") as MirrorState; } catch { return {}; }
}
const writeState = (deps: Pick<Deps, "stores">, s: MirrorState) => deps.stores.kv.set(MIRROR_STATE_KEY, JSON.stringify(s));

/** The Leads page may use the mirror: enabled, first full load done, and the last sync is recent. */
export async function mirrorReady(deps: MirrorDeps): Promise<boolean> {
  const cfg = deps.config.enrichment.leadMirror;
  if (!cfg.enabled || !deps.stores.leadMirror) return false;
  const s = await readMirrorState(deps);
  if (!s.fullLoadCompletedAt || !s.lastSyncAt) return false;
  const age = deps.clock.now().getTime() - Date.parse(s.lastSyncAt);
  if (age > cfg.maxStaleMinutes * 60_000) {
    deps.log.warn({ lastSyncAt: s.lastSyncAt, lastError: s.lastError }, "lead mirror is stale: the Leads page reads Zoho live until the sync recovers");
    return false;
  }
  return true;
}

/** Same options and result as CrmPort.listLeads, answered from the mirror, with local overlay patches applied (like OverlayCrm.listLeads). */
export async function mirrorList(deps: Pick<Deps, "stores" | "crm">, q: LeadMirrorQuery): Promise<ListLeadsResult> {
  const r = await deps.stores.leadMirror!.query(q);
  return deps.crm.applyLeadPatches ? { ...r, items: await deps.crm.applyLeadPatches(r.items) } : r;
}

type Key = "created" | "modified";

/**
 * Reads leads from Zoho oldest first by Created_Time or Modified_Time, calling onBatch for each page. COQL offsets stop
 * working past a ceiling, so after `windowPages` pages the next window starts just before the last timestamp read
 * (rows on that second are read again; upserts are idempotent). Sequential on purpose: it must not compete with live requests.
 */
async function readAll(
  deps: MirrorDeps & Pick<Deps, "crm">, key: Key, after: string | undefined,
  onBatch: (items: ListedLead[]) => Promise<void>, onWindow?: (after: string) => Promise<void>,
): Promise<{ read: number; newestModified: string | null }> {
  const cfg = deps.config.enrichment.leadMirror;
  const list = (o: ListLeadsOptions) => (deps.crm.listLeadsUnpatched ? deps.crm.listLeadsUnpatched(o) : deps.crm.listLeads(o));
  const stamp = (l: ListedLead) => isoOrNull(key === "created" ? l.createdAt : l.modifiedAt);
  let read = 0;
  let newestModified: string | null = null;
  for (;;) {
    let offset = 0;
    let last: string | null = null;
    let exhausted = false;
    for (let page = 0; page < cfg.windowPages; page++) {
      const r = await list({
        order: key === "created" ? "created_asc" : "modified_asc", cursor: String(offset), limit: cfg.pageSize,
        ...(after ? (key === "created" ? { createdAfter: after } : { modifiedAfter: after }) : {}),
      });
      if (r.items.length) {
        await onBatch(r.items);
        read += r.items.length;
        for (const l of r.items) { const m = isoOrNull(l.modifiedAt); if (m && (!newestModified || m > newestModified)) newestModified = m; }
        last = stamp(r.items[r.items.length - 1]!) ?? last;
      }
      offset += r.items.length;
      if (!r.nextCursor || r.items.length === 0) { exhausted = true; break; }
    }
    if (exhausted) return { read, newestModified };
    if (!last) throw new Error(`lead mirror: Zoho returned leads without a ${key === "created" ? "Created_Time" : "Modified_Time"}; cannot page past ${offset} leads`);
    let next = new Date(Date.parse(last) - 1000).toISOString();
    if (after && Date.parse(next) <= Date.parse(after)) next = last; // a whole window on one second: step past it
    after = next;
    await onWindow?.(after);
  }
}

export interface MirrorSyncResult { mode: "disabled" | "initial" | "incremental"; read: number; reconciled: boolean; deleted: number }

export async function leadMirrorSync(deps: Deps): Promise<MirrorSyncResult> {
  const cfg = deps.config.enrichment.leadMirror;
  const store = deps.stores.leadMirror;
  if (!cfg.enabled || !store) return { mode: "disabled", read: 0, reconciled: false, deleted: 0 };
  const nowIso = () => deps.clock.now().toISOString();
  const upsert = (items: ListedLead[]) => store.upsertMany(items, nowIso()).then(() => undefined);
  const state = await readMirrorState(deps);
  const startedAt = nowIso();
  try {
    if (!state.fullLoadCompletedAt) {
      state.fullLoadStartedAt ??= startedAt;
      await writeState(deps, state);
      const r = await readAll(deps, "created", state.loadAfter, upsert, async (a) => { state.loadAfter = a; await writeState(deps, state); });
      delete state.loadAfter;
      state.fullLoadCompletedAt = nowIso();
      state.lastSyncAt = startedAt;
      state.modifiedCursor = state.fullLoadStartedAt;
      state.lastReconcileAt = state.fullLoadCompletedAt;
      delete state.lastError;
      await writeState(deps, state);
      deps.log.info({ leads: r.read }, "lead mirror: first full load complete");
      return { mode: "initial", read: r.read, reconciled: false, deleted: 0 };
    }

    // Incremental: everything modified since the newest Modified_Time copied (minus the overlap).
    const from = new Date(Date.parse(state.modifiedCursor ?? state.fullLoadStartedAt ?? state.fullLoadCompletedAt) - cfg.overlapMinutes * 60_000).toISOString();
    const inc = await readAll(deps, "modified", from, upsert);
    if (inc.newestModified && (!state.modifiedCursor || inc.newestModified > state.modifiedCursor)) state.modifiedCursor = inc.newestModified;
    state.lastSyncAt = startedAt;
    delete state.lastError;
    await writeState(deps, state);
    let read = inc.read, deleted = 0, reconciled = false;

    // Daily full pass: refresh everything and drop the copies Zoho no longer has.
    if (!state.lastReconcileAt || deps.clock.now().getTime() - Date.parse(state.lastReconcileAt) >= cfg.reconcileHours * 3_600_000) {
      const passStart = nowIso();
      const full = await readAll(deps, "created", undefined, upsert);
      read += full.read;
      const stale = await store.countStale(passStart);
      const total = await store.count();
      if (stale > Math.max(25, total * cfg.maxDeleteShare)) {
        deps.log.error({ stale, total }, "lead mirror: full pass would remove too many leads; nothing removed (check that Zoho returned every lead)");
        state.lastError = `full pass skipped removing ${stale} of ${total} leads`;
      } else {
        deleted = await store.deleteStale(passStart);
        if (deleted) deps.log.info({ deleted }, "lead mirror: removed leads deleted in Zoho");
      }
      state.lastReconcileAt = nowIso();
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
