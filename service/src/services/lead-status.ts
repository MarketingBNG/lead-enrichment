/**
 * Lead status picked in Sales OS (the Zoho Lead Status list).
 *
 * Zoho writable: the status is written to Zoho at once.
 * Zoho read-only: the status is saved in Sales OS only and shown everywhere (lists, filters, counts, reports) as the lead's status.
 * It is remembered as "waiting for Zoho" with the status Zoho had at that time. When writing is switched on, the waiting
 * statuses are sent to Zoho (syncLocalStatuses, run after every lead sync).
 *
 * Zoho always wins a conflict: when Zoho's own status of the lead changes after the status was picked here (someone changed it in
 * Zoho), the status picked here is dropped and Zoho's is shown. Nothing is sent to Zoho for that lead.
 *
 * Where it is kept: the lead's local patch (overlay store), keys status / legacyStatus (so every read of the lead shows it) and
 * _localStatus (the waiting record). The copy of the Zoho leads holds the picked status in its status column, so filters and
 * counts match; applyLocalStatuses keeps it there when a sync reads the old status from Zoho again.
 */
import type { Deps } from "../deps.js";
import type { ListedLead, OverlayRecord } from "../ports/index.js";
import { leadStatusFromZoho } from "../adapters/zoho/mapper.js";
import { rawZohoStatus } from "../enrichment/normalize.js";
import { appendAudit } from "./writes.js";

export const LOCAL_STATUS_KEY = "_localStatus";
/** Patch keys a pick sets; their earlier values are put back when the waiting record is dropped. */
const PATCH_KEYS = ["status", "legacyStatus", "modifiedAt"] as const;
/** Statuses sent to Zoho per run once writing is on (one Zoho write each). */
const PUSH_PER_RUN = 25;
const MAX_PUSH_TRIES = 5;

export interface LocalStatus {
  /** The status picked in Sales OS. */
  to: string;
  /** Zoho's status when the first waiting status was picked (null = none). Zoho still showing it = nothing changed in Zoho. */
  baseline: string | null;
  /** Earlier picks of this waiting record (a lead can be changed more than once before Zoho is written). */
  was: string[];
  at: string;
  by: string;
  byName?: string;
  /** The patch's own status keys before the first pick (put back when the waiting record is dropped). */
  prev: Record<string, unknown>;
  /** Failed tries to write Zoho, the last error and when it happened. After 5 failures it is tried once a day. */
  tries?: number;
  error?: string;
  triedAt?: string;
}

type StatusDeps = Pick<Deps, "crm" | "stores" | "config" | "clock" | "log" | "env">;

export function localStatusOf(rec: OverlayRecord | null | undefined): LocalStatus | null {
  const v = rec && !rec.local ? rec.patch[LOCAL_STATUS_KEY] : null;
  if (!v || typeof v !== "object") return null;
  const p = v as Partial<LocalStatus>;
  if (typeof p.to !== "string" || !p.to) return null;
  return { to: p.to, baseline: typeof p.baseline === "string" ? p.baseline : null, was: Array.isArray(p.was) ? p.was.map(String) : [], at: String(p.at ?? ""), by: String(p.by ?? ""),
    ...(p.byName ? { byName: String(p.byName) } : {}), prev: p.prev && typeof p.prev === "object" ? p.prev : {},
    ...(typeof p.tries === "number" ? { tries: p.tries } : {}), ...(p.error ? { error: String(p.error) } : {}), ...(p.triedAt ? { triedAt: String(p.triedAt) } : {}) };
}

/** Zoho writable (no OverlayCrm snapshot): the waiting list is read from the store at most every 5 seconds. */
const pendingCache = new WeakMap<object, { at: number; map: Map<string, LocalStatus> }>();
function forget(deps: Pick<Deps, "crm" | "stores">): void {
  deps.crm.invalidateLeadPatches?.();
  if (deps.stores.overlay) pendingCache.delete(deps.stores.overlay);
}

/** Every lead with a status waiting for Zoho, by lead id. */
export async function pendingLocalStatuses(deps: Pick<Deps, "crm" | "stores">): Promise<Map<string, LocalStatus>> {
  const store = deps.stores.overlay;
  const pick = (recs: Iterable<OverlayRecord>) => {
    const out = new Map<string, LocalStatus>();
    for (const r of recs) { const p = localStatusOf(r); if (p) out.set(r.id, p); }
    return out;
  };
  if (deps.crm.leadPatchSnapshot) return pick((await deps.crm.leadPatchSnapshot()).values());
  if (!store) return new Map();
  const hit = pendingCache.get(store);
  if (hit && Date.now() - hit.at < 5_000) return hit.map;
  const map = pick(await store.listRecords("lead"));
  pendingCache.set(store, { at: Date.now(), map });
  return map;
}

const picklistCache = new WeakMap<object, { at: number; statuses: string[] }>();
/** The statuses a lead can be given: Zoho's Lead Status list (read once an hour; the last good list is kept), plus any status leads already have. */
export async function allowedLeadStatuses(deps: Pick<Deps, "crm" | "stores">): Promise<string[]> {
  let hit = picklistCache.get(deps.crm);
  if (!hit || Date.now() - hit.at > 3_600_000) {
    const got = (await deps.crm.leadPicklists?.().catch(() => null))?.statuses;
    if (got?.length) { hit = { at: Date.now(), statuses: got }; picklistCache.set(deps.crm, hit); }
  }
  const picklist = hit?.statuses ?? [];
  const seen = ((await deps.stores.leadMirror?.statusOwnerCounts().catch(() => [])) ?? []).map((r) => r.status).filter((s): s is string => !!s);
  return [...new Set([...picklist, ...seen])];
}

/** Drops the waiting record and gives the patch its earlier status keys back: the lead shows Zoho's status again. */
async function dropPending(deps: Pick<Deps, "crm" | "stores">, id: string, p: LocalStatus): Promise<void> {
  const store = deps.stores.overlay;
  if (!store) return;
  // Only keys that still hold what the pick wrote: a later local change of one of them (another feature) is kept.
  const cur = (await store.getRecord("lead", id))?.patch ?? {};
  const mine = PATCH_KEYS.filter((k) => (k === "modifiedAt" ? cur.modifiedAt === p.at : cur.legacyStatus === p.to));
  const restore = Object.fromEntries(mine.filter((k) => p.prev[k] !== undefined).map((k) => [k, p.prev[k]]));
  await store.unpatch("lead", id, [LOCAL_STATUS_KEY, ...mine.filter((k) => !(k in restore))]);
  if (Object.keys(restore).length) await store.patch("lead", id, restore);
  forget(deps);
}

/** Sets the status of the lead's copy, and nothing else of the row (no-op when the lead is not in the copy). */
async function writeCopyStatus(deps: Pick<Deps, "stores">, id: string, status: string | null): Promise<void> {
  await deps.stores.leadMirror?.setStatus([id], status);
}

const systemCtx = (reason: string) => ({ actorType: "system" as const, actorId: "sales-os", reason, source: "job:leadStatusSync" });

export class LeadStatusError extends Error {
  constructor(public code: "not_found" | "converted" | "invalid_status" | "not_supported", message: string) { super(message); this.name = "LeadStatusError"; }
}

export interface SetStatusResult {
  from: string | null;
  to: string;
  changed: boolean;
  /** true: saved in Sales OS only; it is sent to Zoho when writing is switched on. */
  waitingForZoho: boolean;
}

export async function setLeadStatus(deps: StatusDeps, id: string, status: string, actor: { id: string; name?: string; source: string }): Promise<SetStatusResult> {
  const to = status.trim();
  if (!to || !(await allowedLeadStatuses(deps)).includes(to)) throw new LeadStatusError("invalid_status", "Pick a status from the Zoho Lead Status list");
  const lead = await deps.crm.getLead(id);
  if (!lead) throw new LeadStatusError("not_found", "Lead not found");
  if (lead.converted) throw new LeadStatusError("converted", "This lead is converted: its status cannot be changed");
  const rec = (await deps.stores.overlay?.getRecord("lead", id)) ?? null;
  const pend = localStatusOf(rec);
  const copyRow = (await deps.stores.leadMirror?.query({ ids: [id], limit: 1 }).catch(() => null))?.items[0];
  const readOnly = deps.crm.readOnly === true;
  // What the lead shows now: the waiting status; else what Zoho has right now (this live read; the copy can be one sync behind,
  // and a status that Zoho changed a moment ago must not be taken for "changed after the pick"). An older local patch of the
  // status keys hides Zoho's value in the live read: then the copy.
  const patched = !!rec && !rec.local && ("status" in rec.patch || "legacyStatus" in rec.patch);
  const live = rawZohoStatus(lead, deps.config.zoho) ?? null;
  const from = pend?.to ?? (patched ? copyRow?.rawStatus ?? live : live);
  if (from === to) {
    // Zoho already has it and the copy is behind: show it now.
    if (!pend) await writeCopyStatus(deps, id, to).catch(() => undefined);
    return { from, to, changed: false, waitingForZoho: readOnly && !!pend };
  }
  const now = deps.clock.now().toISOString();
  let waiting = false;
  if (readOnly) {
    const store = deps.stores.overlay;
    if (!store) throw new LeadStatusError("not_supported", "Status changes need the local store");
    const baseline = pend ? pend.baseline : from;
    if (pend && to === baseline) await dropPending(deps, id, pend); // back to what Zoho has: nothing left to send
    else {
      const prev = pend ? pend.prev : Object.fromEntries(PATCH_KEYS.filter((k) => rec?.patch[k] !== undefined).map((k) => [k, rec!.patch[k]]));
      const next: LocalStatus = { to, baseline, was: pend ? [...new Set([...pend.was, pend.to])].filter((s) => s !== to) : [], at: now, by: actor.id, ...(actor.name ? { byName: actor.name } : {}), prev };
      await store.patch("lead", id, { status: leadStatusFromZoho(deps.config.zoho, to).status, legacyStatus: to, modifiedAt: now, [LOCAL_STATUS_KEY]: next });
      forget(deps);
      waiting = true;
    }
  } else {
    if (!deps.crm.setLeadRawStatus) throw new LeadStatusError("not_supported", "This CRM cannot change the lead status");
    await deps.crm.setLeadRawStatus(id, to);
    if (pend) await dropPending(deps, id, pend);
  }
  await writeCopyStatus(deps, id, to).catch((err) => deps.log.warn({ err: err instanceof Error ? err.message : String(err), leadId: id }, "lead status: copy not updated; the next sync repairs it"));
  const leadName = [lead.firstName, lead.lastName].filter(Boolean).join(" ").trim() || lead.company || undefined;
  await deps.stores.statusLog?.append([{ leadId: id, from, to, changedAt: now, detectedAt: now, ownerId: lead.ownerId ?? null, ...(leadName ? { leadName } : {}) }])
    .catch((err) => deps.log.warn({ err: err instanceof Error ? err.message : String(err), leadId: id }, "lead status: change not logged"));
  await appendAudit(deps, { type: "lead", id }, "lead.status", { leadStatus: { before: from, after: to, ...(actor.name ? { by: actor.name } : {}) } as { before: unknown; after: unknown } },
    { actorType: "human", actorId: actor.id, reason: waiting ? "Lead status set in Sales OS (Zoho is read-only: sent to Zoho when writing is switched on)" : "Lead status set in Sales OS", source: actor.source });
  return { from, to, changed: true, waitingForZoho: waiting };
}

/**
 * For leads about to be written to the copy.
 * Read from Zoho (fromCopy false): a lead whose status waits for Zoho keeps the picked status while Zoho still shows the status it
 * had. Zoho showing the picked status = Zoho has it: nothing is left to send, the waiting record is dropped quietly. Any other
 * status = Zoho changed it since: Zoho wins, the waiting record is dropped. Converted leads drop it too.
 * Read back from the copy (fromCopy true; a pass that adds calls, tasks or deals to stored rows): the row may be older than the
 * pick, so the picked status is put on it; nothing is ever dropped from such a row (it says nothing about Zoho).
 */
export async function applyLocalStatuses(deps: StatusDeps, items: ListedLead[], fromCopy = false): Promise<ListedLead[]> {
  if (!items.length || !deps.stores.overlay) return items;
  const pending = await pendingLocalStatuses(deps);
  if (!pending.size) return items;
  const out: ListedLead[] = [];
  for (const l of items) {
    const p = pending.get(l.id);
    const s = l.rawStatus ?? null;
    if (!p) { out.push(l); continue; }
    if (fromCopy) { out.push(!l.converted && s !== p.to && (s === p.baseline || p.was.includes(s ?? "")) ? { ...l, rawStatus: p.to } : l); continue; }
    if (!l.converted && s === p.baseline && s !== p.to) { out.push({ ...l, rawStatus: p.to }); continue; }
    if (!l.converted && s === p.to) { await dropPending(deps, l.id, p); out.push(l); continue; } // Zoho has it
    await dropPending(deps, l.id, p);
    await appendAudit(deps, { type: "lead", id: l.id }, "lead.status_sync", { leadStatus: { before: p.to, after: s } },
      systemCtx(l.converted ? "Lead converted in Zoho: the status picked in Sales OS is dropped" : "Zoho's status changed after one was picked in Sales OS: Zoho's status is kept"));
    deps.log.info({ leadId: l.id, picked: p.to, zoho: s, converted: !!l.converted }, "lead status: Zoho changed, the Sales OS pick is dropped");
    out.push(l);
  }
  return out;
}

export interface StatusSyncResult { waiting: number; sent: number; dropped: number; failed: number; repaired: number }
/** Zoho read-only: the copy is re-checked at most every 10 minutes (the sync itself keeps it right; this is the safety net). */
const REPAIR_EVERY_MS = 600_000;
const lastRepair = new WeakMap<object, number>();

/**
 * Runs after every lead sync.
 * Zoho read-only: repairs the copy (a waiting status must show there; checked every 10 minutes) and writes nothing to Zoho.
 * Zoho writable: sends the waiting statuses to Zoho, at most 25 per run. Each lead is read from Zoho first: still the status it
 * had = written; already the picked status = nothing to do; anything else (or the lead is gone or converted) = Zoho wins.
 */
export async function syncLocalStatuses(deps: StatusDeps, o: { force?: boolean } = {}): Promise<StatusSyncResult> {
  const res: StatusSyncResult = { waiting: 0, sent: 0, dropped: 0, failed: 0, repaired: 0 };
  if (!deps.stores.overlay) return res;
  const pending = await pendingLocalStatuses(deps);
  res.waiting = pending.size;
  if (!pending.size) return res;
  const mirror = deps.stores.leadMirror;
  if (deps.crm.readOnly === true) {
    if (!mirror) return res;
    if (!o.force && Date.now() - (lastRepair.get(mirror) ?? 0) < REPAIR_EVERY_MS) return res;
    lastRepair.set(mirror, Date.now());
    const ids = [...pending.keys()];
    for (let i = 0; i < ids.length; i += 500) {
      const rows = (await mirror.query({ ids: ids.slice(i, i + 500), limit: 500 })).items;
      const fix = rows.filter((l) => { const p = pending.get(l.id)!; const s = l.rawStatus ?? null; return !l.converted && s !== p.to && (s === p.baseline || p.was.includes(s ?? "")); });
      for (const l of fix) res.repaired += await mirror.setStatus([l.id], pending.get(l.id)!.to);
    }
    return res;
  }
  if (!deps.crm.setLeadRawStatus) return res;
  const nowMs = deps.clock.now().getTime();
  const batch = [...pending].filter(([, p]) => (p.tries ?? 0) < MAX_PUSH_TRIES || !p.triedAt || nowMs - Date.parse(p.triedAt) > 86_400_000).slice(0, PUSH_PER_RUN);
  if (!batch.length) return res;
  const live = new Map((await deps.crm.listLeads({ ids: batch.map(([id]) => id), limit: 50 })).items.map((l) => [l.id, l] as const));
  for (const [id, p] of batch) {
    const z = live.get(id);
    const cur = z ? z.rawStatus ?? null : null;
    try {
      if (z && !z.converted && cur === p.baseline && cur !== p.to) {
        await deps.crm.setLeadRawStatus(id, p.to);
        await dropPending(deps, id, p);
        await appendAudit(deps, { type: "lead", id }, "lead.status_sync", { leadStatus: { before: cur, after: p.to } }, systemCtx(`Status picked in Sales OS by ${p.byName ?? p.by} on ${p.at.slice(0, 10)} written to Zoho`));
        res.sent++;
      } else {
        // Already the picked status, changed in Zoho since, converted, or no longer in Zoho: nothing is written.
        await dropPending(deps, id, p);
        if (z && cur !== p.to) {
          await writeCopyStatus(deps, id, cur).catch(() => undefined);
          await appendAudit(deps, { type: "lead", id }, "lead.status_sync", { leadStatus: { before: p.to, after: cur } }, systemCtx("Zoho's status changed after one was picked in Sales OS: Zoho's status is kept"));
        }
        res.dropped++;
      }
    } catch (err) {
      const error = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      res.failed++;
      const tries = (p.tries ?? 0) + 1;
      if (tries >= MAX_PUSH_TRIES) deps.log.error({ err: error, leadId: id, status: p.to, tries }, "lead status: Zoho keeps refusing this status; it is tried once a day");
      else deps.log.warn({ err: error, leadId: id, status: p.to }, "lead status: not written to Zoho; tried again on the next sync");
      await deps.stores.overlay.patch("lead", id, { [LOCAL_STATUS_KEY]: { ...p, tries, error, triedAt: deps.clock.now().toISOString() } }).catch(() => undefined);
      forget(deps);
    }
  }
  if (res.sent || res.dropped || res.failed) deps.log.info(res, "lead status: waiting statuses sent to Zoho");
  return res;
}
