/**
 * Allocation service: assigns Ready leads to reps by the rules in core/allocation.ts, runs the SLA sweep
 * (warnings, reassignment, misses), records calls and outcomes, and keeps an audit log per lead.
 * State lives in Sales OS (kv). Zoho is never written here except the manager-approved Owner sync.
 */
import { neverReallyCalled } from "../core/booked-call.js";
import { randomUUID } from "node:crypto";
import type { Deps } from "../deps.js";
import {
  defaultAllocConfig, fromOwnerReset, isOpen, leadTypeOf, OWNER_RESET_REASON, BULK_MOVE_REASON, istDayOf, standInsOf, addWorkMinutes, validWorkHours, addLoad, migrateAllocConfig, normalizeDialNumber, openCounts, pickRep, repLoads, rowFor, slaAction, isArmed, timerRuns, timers,
  type AllocConfig, type AllocRow, type RepLoads, type DeptOfRep, type AllocEvent, type Assignment, type CallOutcome, type Tier,
} from "../core/allocation.js";
import { GONE_MIN, officeMinutes, openingToday, WAIT_ALERT_MIN } from "../core/attendance.js";
import { addTrial, attendanceNow, clearTrial, loadWaiting, saveWaiting, type AttendanceNow, type TrialRow, type Waiting } from "./attendance.js";
import { tierOfPriority } from "../core/gate.js";
import { loadDepartments } from "./departments.js";
import { parseLeadForm } from "../core/lead-form.js";
import { rawZohoStatus } from "../enrichment/normalize.js";
import { CALL_SUMMARY_VERSION, mirrorReady, readMirrorState } from "./lead-mirror.js";
import { findResearchedDuplicate } from "./duplicates.js";
import { logActivity, type ActivityInput } from "./activity.js";
import { removedUsers } from "../http/auth.js";
import type { GateResult } from "../core/gate.js";
import { loadDialerLink, notifyDialer } from "./dialer-link.js";
import type { ListedLead, ResearchRecord } from "../ports/index.js";
import type { Lead } from "../schemas/canonical.js";

const CFG_KEY = "alloc:config";
const ALL_KEY = "alloc:assignments";
/** Only leads that passed recently are auto-assigned (old Ready leads are not flooded onto reps). */
const AUTO_WINDOW_MS = 2 * 86_400_000;

let chain: Promise<unknown> = Promise.resolve();
/** Ready leads that passed before the auto-assign window: checked once per process, never auto-assigned. */
const tooOld = new Set<string>();
/** Cleared every so often: a lead re-researched or approved since gets a fresh Ready time and must be seen again. */
let tooOldSince = 0;
const TOO_OLD_RECHECK_MS = 30 * 60_000;
/** Same rule as the Leads list: the newest finished row decides (a running/failed re-research does not). */
export const effective = (rows: ResearchRecord[] = []) => rows.find((x) => x.status !== "requested" && x.status !== "failed" && x.gate) ?? rows[0];
/**
 * One writer at a time: read-modify-write of the kv blobs. In this process a promise chain; across copies of the service (a deploy
 * runs the old and new one together for a moment) a lease in the database, renewed while held. No lease in time = nothing written.
 */
const LEASE_KEY = "alloc:lease";
const LEASE_TTL_MS = 2 * 60_000;
const LEASE_WAIT_MS = 45_000;
const leaseOwner = randomUUID();
async function withLease<T>(deps: Deps, fn: () => Promise<T>): Promise<T> {
  const kv = deps.stores.kv;
  if (!kv.tryLease || !kv.releaseLease) return fn();
  const until = Date.now() + LEASE_WAIT_MS;
  const take = () => kv.tryLease!(LEASE_KEY, leaseOwner, LEASE_TTL_MS).catch((err) => { deps.log.warn({ err: String(err) }, "allocation: lease read failed; going on with this copy's lock only"); return null; });
  let got: boolean | null;
  while (!(got = await take())) {
    if (got === null) return fn(); // the database lease itself failed: never block allocation on it
    if (Date.now() > until) throw Object.assign(new Error("allocation_busy"), { status: 503 });
    await new Promise((r) => setTimeout(r, 250));
  }
  let renewing: Promise<unknown> = Promise.resolve();
  const renew = setInterval(() => { renewing = kv.tryLease!(LEASE_KEY, leaseOwner, LEASE_TTL_MS).catch(() => undefined); }, LEASE_TTL_MS / 4);
  try { return await fn(); }
  finally { clearInterval(renew); await renewing; await kv.releaseLease(LEASE_KEY, leaseOwner).catch(() => undefined); } // a renew in flight never re-takes it after release
}
function locked<T>(deps: Deps, fn: () => Promise<T>): Promise<T> {
  const go = () => withLease(deps, fn);
  const run = chain.then(go, go);
  chain = run.catch(() => undefined);
  return run;
}
/** For routes that read-change-save the allocation config: the same lock, so a lead being given out never saves an older copy over theirs. */
export const withAllocLock = locked;

export async function loadConfig(deps: Deps): Promise<AllocConfig> {
  const raw = await deps.stores.kv.get(CFG_KEY);
  if (!raw) return defaultAllocConfig();
  // A config saved before the revised plan (Dec 2026) takes its rows once; reps' emails, statuses and limits are kept.
  // planVersion must come from the STORED config: the defaults carry the current plan's, so merging them first would hide an old config.
  const stored = JSON.parse(raw) as AllocConfig;
  const { planVersion: _p, ...defaults } = defaultAllocConfig();
  const { cfg, changed } = migrateAllocConfig({ ...defaults, ...stored });
  if (changed) {
    await saveConfig(deps, cfg);
    deps.log.info({ version: cfg.version }, "allocation: rules updated to the revised plan (fewest leads this month, daily caps, 60-minute move)");
  }
  return cfg;
}
export async function saveConfig(deps: Deps, cfg: AllocConfig): Promise<void> { await deps.stores.kv.set(CFG_KEY, JSON.stringify(cfg)); }
export async function loadAll(deps: Deps): Promise<Record<string, Assignment>> {
  const raw = await deps.stores.kv.get(ALL_KEY);
  return raw ? (JSON.parse(raw) as Record<string, Assignment>) : {};
}
/**
 * Every allocation change is saved here. With the dialer link on, the state before the save is compared with the new one
 * and each lead given, moved or closed is sent to the dialer (queued, not awaited: a failed send never blocks allocation).
 */
async function saveAll(deps: Deps, all: Record<string, Assignment>): Promise<void> {
  const link = await loadDialerLink(deps).catch(() => null);
  const prev = link?.enabled ? await deps.stores.kv.get(ALL_KEY).catch(() => undefined) : undefined;
  await deps.stores.kv.set(ALL_KEY, JSON.stringify(all));
  if (prev !== undefined) void notifyDialer(deps, prev, all);
}

const nowIso = (deps: Deps) => deps.clock.now().toISOString();
const ev = (deps: Deps, e: Omit<AllocEvent, "at">): AllocEvent => ({ at: nowIso(deps), ...e });
const repName = (cfg: AllocConfig, key?: string | null) => cfg.reps.find((r) => r.key === key)?.name ?? key ?? "manager queue";
const WHY: Record<string, string> = { inactive: "inactive", leave: "on leave", meeting: "in a meeting", at_limit: "at open-lead limit", at_daily_cap: "at today's lead cap", crm_only: "gets only Zoho's leads", away: "not at work now", unknown_rep: "not set up", missed: "already missed it" };

/** Activity log rows for what allocation does by itself (the person-made ones are logged by the request hook). Written after the lock is released. */
const sys = (a: { leadId: string; leadName?: string }, action: string, label: string, details?: Record<string, unknown>): ActivityInput => ({
  actorType: "system", actorId: "allocation", actorName: "Sales OS", action, label, recordType: "lead", recordId: a.leadId, recordName: a.leadName || null, ...(details ? { details } : {}),
});
/** Best effort and not awaited: logging never slows or fails allocation. */
const logActs = (deps: Deps, acts: ActivityInput[]) => { if (acts.length) void logActivity(deps, acts); };

/** Notifications are queued inside the lock and sent after it is released and the state is saved, so a stalled webhook never blocks Call / Outcome. */
export interface Note {
  repKey: string | null; msg: string; leadId: string;
  /** A managers' note about one rep: also sent to that rep's departments ("dept:<id>"), which their department managers read. */
  about?: string | null;
  /** Notes of one sweep with the same group and person are sent as one message when there are more than GROUP_OVER (`many` words it). */
  group?: string; many?: (n: number) => string;
  /** A call deadline, added to the message only when this lead's timer really runs (not while timers are paused or its department's are off). */
  due?: { a: Assignment; text: string };
}
const callWithin = (row: { firstCallMin?: number } | null | undefined) => ` Call within ${row?.firstCallMin ? `${row.firstCallMin} min` : "today"}.`;
/** More than this many same-kind notes to one person in one sweep become one message (a hand-out of 300 leads shares one deadline). */
const GROUP_OVER = 3;
export function groupNotes(q: Note[]): Note[] {
  const out: Note[] = [];
  const groups = new Map<string, Note[]>();
  for (const n of q) {
    if (!n.group || !n.many) { out.push(n); continue; }
    const k = `${n.group}|${n.repKey ?? ""}|${n.about ?? ""}`; // per rep it is about, so each department's managers still get their copy
    const g = groups.get(k);
    if (g) g.push(n); else groups.set(k, [n]);
  }
  for (const list of groups.values()) {
    if (list.length <= GROUP_OVER) out.push(...list);
    else out.push({ repKey: list[0]!.repKey, leadId: list[0]!.leadId, msg: list[0]!.many!(list.length), ...(list.every((n) => n.about === list[0]!.about) ? { about: list[0]!.about ?? null } : {}) });
  }
  return out;
}
const NOTIFY_WAIT_MS = 5_000;
/** Department timers: a lead first seen running within this long of being given out is new and starts its timer; older ones never do. */
const ARM_WINDOW_MS = 60 * 60_000; // wide enough to ride out a deploy or a few failed sweeps
/** How often the fallback (mirror not ready) may read the open leads live from Zoho. */
const LIVE_CHECK_EVERY_MS = 15 * 60_000;
const lastLiveCheck = new WeakMap<object, number>();
/** Leads that looked deleted in the last sweep: closed only when they still look deleted in the next one. */
const missingOnce = new WeakMap<object, Set<string>>();

/**
 * Closed in Zoho = converted, or a status in enrichment.excludedStatuses (Junk, Lost, Looking For Job, Dead Lead).
 * includedStatuses only scopes research/enrichment: a lead a rep moved to Contacted / Pre-Qualified is still open.
 */
export function closedInCrm(deps: Pick<Deps, "config">, lead: Lead | ListedLead): boolean {
  if (lead.converted) return true;
  const raw = rawZohoStatus(lead, deps.config.zoho);
  return raw !== undefined && deps.config.enrichment.excludedStatuses.includes(raw);
}
async function flush(deps: Deps, cfg: AllocConfig, q: Note[]) {
  // Department copies of managers' notes about one rep (read by that department's managers). Best effort: no board, no copies.
  const deptsOfRep: DeptOfRep = q.some((n) => (!n.repKey && n.about) || n.due) ? await repDepartments(deps, cfg).then(async (of) => Object.assign((k: string | null | undefined) => of(k), { keeps: await protectedReps(deps, cfg) })).catch(() => () => []) : () => [];
  q = q.map(({ due, ...n }) => (due && timerRuns(due.a, cfg, deptsOfRep) ? { ...n, msg: n.msg + due.text } : n));
  const sends = q.flatMap((n) => {
    const rep = cfg.reps.find((r) => r.key === n.repKey);
    const to = rep?.email ?? rep?.zohoUserId ?? n.repKey ?? "managers";
    return [{ ...n, to }, ...(!n.repKey && n.about ? deptsOfRep(n.about).map((id) => ({ ...n, to: `dept:${id}` })) : [])];
  });
  await Promise.all(sends.map(async ({ to, msg, leadId }) => {
    const link = `${deps.env.CONSOLE_BASE_URL}/leads?lead=${encodeURIComponent(leadId)}`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = new Promise<void>((res) => { timer = setTimeout(res, NOTIFY_WAIT_MS); });
    try { await Promise.race([Promise.resolve(deps.notifier.notify(to, msg, link)).then(() => undefined, () => undefined), wait]); }
    finally { clearTimeout(timer); }
  }));
}
/** Config for picking reps: anyone an admin removed from the app is treated as on leave (never saved). */
export async function pickable(deps: Deps, cfg: AllocConfig): Promise<AllocConfig> {
  const removed = await removedUsers(deps).catch(() => new Set<string>());
  if (!removed.size) return cfg;
  return { ...cfg, reps: cfg.reps.map((r) => (r.email && removed.has(r.email.toLowerCase()) ? { ...r, status: "leave" as const } : r)) };
}

/**
 * A tier change on an assignment nobody has called yet moves it to the new tier's row, rep and timers.
 * Called leads, closed ones and changes inside the same row are only relabelled.
 */
function applyTier(deps: Deps, cfg: AllocConfig, all: Record<string, Assignment>, a: Assignment, tier: Tier, tierReason: string | null | undefined, q: Note[], acts: ActivityInput[], keeps: ReadonlySet<string>) {
  const from = a.tier;
  const prevRep = a.rep;
  a.log.push(ev(deps, { kind: "tier_change", detail: `${from} → ${tier}`, ...(tierReason ? { reason: tierReason } : {}) }));
  a.tier = tier; if (tierReason) a.tierReason = tierReason;
  if (a.closed || a.firstCallAt || a.outcome) return; // worked (a call or an outcome): only relabelled
  // Placed by a person (a manager's override, a rep's hand-over, the reset to CRM owners, an old-lead move): only relabelled, never taken back.
  const lastPlace = [...a.log].reverse().find((e) => e.kind === "assigned" || e.kind === "reassigned" || e.kind === "override" || e.kind === "manager_queue");
  if (lastPlace?.kind === "override") return;
  if (a.rep && keeps.has(a.rep)) { a.rowId = rowFor(cfg, tier, a.leadType)?.id ?? a.rowId; return; } // a protected person's lead: only relabelled, never re-picked
  if (cfg.newLeadsFrom && (a.createdAt ?? "") < cfg.newLeadsFrom) return; // "new leads only": a lead from before never changes hands
  const row = rowFor(cfg, tier, a.leadType);
  if (!row || row.id === a.rowId) return;
  const counts = openCounts(Object.values(all).filter((x) => x !== a)); // every OTHER open lead under its own tier
  const now = deps.clock.now();
  const r = a.rep ? cfg.reps.find((x) => x.key === a.rep) : undefined;
  const lim = r?.limits[tier] ?? 0;
  // Between two rows that keep the CRM owner, the holder stays whatever the tier (unless on leave).
  // A stand-in's lead stays with them too: it is theirs because of whose lead it was, not because of the row.
  const via = lastPlace?.rep === a.rep ? lastPlace?.via : undefined;
  const stays = !!r && (!!r.crmLeadsOnly || !!via) && !a.missedBy.includes(r.key) || !!r && !!row.keepCrmOwner && !!cfg.rows.find((x) => x.id === a.rowId)?.keepCrmOwner && r.status !== "leave" && !a.missedBy.includes(r.key);
  const keep = stays || !!r && (row.reps.includes(r.key) || row.reps.some((k) => standInsOf(cfg, k, istDayOf(now))?.includes(r.key))) && r.status !== "leave" && r.status !== "meeting" && !a.missedBy.includes(r.key) && !(!row.noOpenLimit && lim > 0 && (counts[r.key]?.[tier] ?? 0) >= lim);
  const pick: ReturnType<typeof pickRep> = keep ? { rep: r!.key, skipped: [], ...(via ? { via } : {}) } : pickRep(cfg, { ...row, roundRobin: false }, tier, counts, a.missedBy, repLoads(Object.values(all).filter((x) => x !== a), now));
  // The same rep keeps it: not a hand-over, so assignedAt stays (a lead held from before a "new leads only" resume or a department's
  // switch-on must not gain a timer just because its tier changed).
  a.rowId = row.id; a.rep = pick.rep; if (!keep) delete a.zohoOwnerSynced; if (!keep) a.assignedAt = now.toISOString(); Object.assign(a, timers(row, now, cfg.workHours)); a.warned = {}; delete a.awaySince;
  a.log.push(ev(deps, { kind: pick.rep ? "reassigned" : "manager_queue", ...(pick.rep ? { rep: pick.rep } : {}), rowId: row.id, ...viaOf(pick), skipped: pick.skipped, reason: `tier ${from} → ${tier}` }));
  acts.push(pick.rep
    ? sys(a, "allocation.reassign", `Moved lead to ${repName(cfg, pick.rep)} (tier ${from} to ${tier})`, { from: prevRep ?? null, to: pick.rep, row: row.id, tier })
    : sys(a, "allocation.queue", `No one free for tier ${tier} lead: sent to manager queue`, { from: prevRep ?? null, row: row.id, tier, skipped: pick.skipped }));
  if (pick.rep) q.push({ repKey: pick.rep, msg: `Tier ${tier} lead moved to you: ${a.leadName} (was Tier ${from}).`, leadId: a.leadId, due: { a, text: callWithin(row) } });
  else q.push({ repKey: null, msg: `Tier ${tier} lead ${a.leadName} has nobody free in "${row.label}". Assign it in Allocation.`, leadId: a.leadId });
}

/** The CRM owner's rep key from the cached CRM users (a live read may just have failed). */
const ownerFromCache = (cfg: AllocConfig, id: string): string | undefined => {
  const u = crmUsersCache?.users.find((x) => x.id === id);
  return u ? repKeyFor(cfg, { ...(u.email ? { email: u.email.trim() } : {}), zohoUserId: id }) ?? undefined : undefined;
};
const KEPT_OWNER = "Kept the CRM owner";
/** Rows set to keep the CRM owner: the rep who owns the lead in the CRM, when they are in any row and not on leave; else null (pick as usual). */
const crmOwnerRep = (cfg: AllocConfig, row: AllocRow | null, tier: Tier, owner: string | undefined, loads: RepLoads, missedBy: string[] = [], ownDept = false): { rep: string; via?: string } | null => {
  // Someone who follows the CRM: their CRM leads are theirs in every row.
  if (owner && cfg.reps.some((r) => r.key === owner && r.crmLeadsOnly)) return { rep: owner };
  // The CRM gave it to someone with stand-ins: always one of them, in every row and past caps and limits (the CRM already chose). Someone
  // free first (not on leave or in a meeting), then the fewest of this person's leads this month. Never passed on to anyone else.
  const to = owner ? standInsOf(cfg, owner, loads.day) : null;
  if (row && owner && to) {
    const got = loads.byVia?.[owner] ?? {};
    const left = [...new Set(to)].filter((k) => !missedBy.includes(k));
    const people = (left.length ? left : [...new Set(to)]).map((k) => cfg.reps.find((r) => r.key === k)).filter((r) => !!r);
    const best = people.map((r, i) => ({ k: r.key, i, away: r.status === "active" && !cfg.away?.has(r.key) ? 0 : 1 })).sort((x, y) => x.away - y.away || (got[x.k] ?? 0) - (got[y.k] ?? 0) || x.i - y.i)[0];
    return best ? { rep: best.k, via: owner } : null;
  }
  // A person of a department left out of the owner sync: their CRM leads stay with them, never handed to another department.
  if (ownDept && owner && cfg.reps.some((r) => r.key === owner)) return { rep: owner };
  if (!row?.keepCrmOwner || !owner || !cfg.rows.some((x) => x.reps.includes(owner) || x.overflow?.includes(owner))) return null;
  const r = cfg.reps.find((x) => x.key === owner);
  return r && r.status !== "leave" && !missedBy.includes(owner) ? { rep: owner } : null;
};
const viaOf = (p: { via?: string }) => (p.via ? { via: p.via } : {});

/** Nobody can take it only because people have their number of leads for today. */
const CAPS = "everyone has today's number of leads";
const cappedOut = (p: ReturnType<typeof pickRep>) => !p.rep && p.skipped.some((x) => x.why === "at_daily_cap");
/**
 * The pick with attendance: only someone at work. `hold` = nobody who may take it is at work now (it waits, it never goes to the manager
 * queue for that). Before opening every lead waits. In the first minutes after opening the leads that waited are shared evenly over the
 * whole row, so the first person in does not get them all; people not in yet keep their part until the sharing time ends.
 */
type LeadPick = ReturnType<typeof pickRep>;
function attendancePick(cfg: AllocConfig, row: AllocRow, tier: Tier, open: ReturnType<typeof openCounts>, exclude: string[], loads: RepLoads, att: AttendanceNow, waiting: Record<string, Waiting>, all: Record<string, Assignment>, leadId: string): { pick: LeadPick } | { hold: string } {
  const usual = pickRep(cfg, row, tier, open, exclude, loads);
  // Everyone is done for today only because the leads of a whole night or weekend come at once: it keeps waiting, for tomorrow's caps.
  if (waiting[leadId] && cappedOut(usual)) return { hold: CAPS };
  if (!usual.rep) return { pick: usual }; // nobody could take it even with everyone in: the manager queue, as before
  if (att.phase === "before") return { hold: "before office hours" };
  if (att.phase === "after") {
    const p = pickRep({ ...cfg, away: new Set(cfg.reps.map((r) => r.key).filter((k) => !att.present.has(k))) }, row, tier, open, exclude, loads);
    return p.rep ? { pick: p } : { hold: "after office hours" };
  }
  let r = row;
  const opened = validWorkHours(cfg.workHours) ? openingToday(att.at, cfg.workHours) : null;
  if (att.phase === "morning" && opened !== null && waiting[leadId] && Date.parse(waiting[leadId]!.since) < opened) {
    const slots = [...new Set(row.reps)].filter((k) => pickRep(cfg, { ...row, reps: [k], overflow: [] }, tier, open, exclude, loads).rep);
    const got: Record<string, number> = {};
    for (const a of Object.values(all)) for (const e of a.log) {
      if (!e.waited || e.rowId !== row.id || !e.rep || Date.parse(e.at) < opened || Date.parse(e.waited) >= opened) continue;
      got[e.via ?? e.rep] = (got[e.via ?? e.rep] ?? 0) + 1;
    }
    // Shared among people who can still take one: what someone now done for the day already got is not counted again.
    const shared = slots.reduce((n, k) => n + (got[k] ?? 0), 0);
    const times = (k: string) => Math.max(1, row.reps.filter((x) => x === k).length); // listed twice = a double share
    const left = Object.entries(waiting).filter(([id, w]) => id === leadId || (w.rowId === row.id && Date.parse(w.since) < opened)).length;
    const part = Math.ceil((left + shared) / Math.max(1, slots.reduce((n, k) => n + times(k), 0)));
    r = { ...row, reps: row.reps.filter((k) => (got[k] ?? 0) < part * times(k)), overflow: (row.overflow ?? []).filter((k) => (got[k] ?? 0) < part) };
  }
  const p = pickRep({ ...cfg, away: att.away }, r, tier, open, exclude, loads);
  return p.rep ? { pick: p } : { hold: r === row ? "nobody at work" : "kept for people not in yet" };
}
/** Trial: what attendance would have done with this hand-out. */
const trialRow = (deps: Deps, a: { leadId: string; leadName?: string }, actual: string | null, d: { pick: LeadPick } | { hold: string }): TrialRow =>
  ({ at: nowIso(deps), leadId: a.leadId, ...(a.leadName ? { leadName: a.leadName } : {}), actual, ...("hold" in d ? { would: null, why: d.hold } : { would: d.pick.rep }) });
/** The timer moves on by the office minutes the holder was away, once. */
function shiftTimer(a: Assignment, minutes: number, hours?: AllocConfig["workHours"]): void {
  if (!(minutes > 0)) return;
  const by = (iso: string) => new Date(validWorkHours(hours) ? addWorkMinutes(Date.parse(iso), minutes, hours) : Date.parse(iso) + minutes * 60_000).toISOString();
  if (a.slaStartAt) a.slaStartAt = by(a.slaStartAt);
  a.slaDueAt = by(a.slaDueAt); a.reassignAt = by(a.reassignAt);
}

/** This lead is not to be given out any more: off the waiting list. */
async function stopWaiting(deps: Deps, leadId: string): Promise<void> {
  if (!(await loadWaiting(deps))[leadId]) return;
  await locked(deps, async () => { const w = await loadWaiting(deps); if (w[leadId]) { delete w[leadId]; await saveWaiting(deps, w); } });
}

/** This lead is not to be given out because the same person is already a lead that can be called (rules in allocateLead). Never true for a lead already given out or approved by a manager. */
export async function blockingDuplicate(deps: Deps, leadId: string, lead: { email?: string; phone?: string }, gate: Pick<GateResult, "review">, before: Record<string, Assignment>): Promise<boolean> {
  if (before[leadId] || gate.review?.at) return false;
  const dup = await findResearchedDuplicate(deps, { id: leadId, email: lead.email, phone: lead.phone }).catch(() => null);
  if (!dup) return false;
  const twin = before[dup.leadId];
  const twinReady = async () => effective((await deps.stores.research.forLeads([dup.leadId]).catch(() => ({} as Record<string, ResearchRecord[]>)))[dup.leadId])?.gate?.outcome === "pass";
  return twin ? !twin.closed : dup.leadId < leadId && await twinReady();
}

/** Assign a Ready lead (idempotent: an open assignment is kept; a tier change is logged). */
export async function allocateLead(deps: Deps, leadId: string, gate: GateResult | { priority?: string | null; tierReason?: string | null }, formOnly = false, opts: { ignoreAttendance?: boolean } = {}): Promise<Assignment | null> {
  const tier = tierOfPriority(gate.priority ?? null) as Tier | null;
  if (!tier) return null;
  let lead: Lead | null;
  try { lead = await deps.crm.getLead(leadId); } catch { return null; } // not read this time: the next sweep tries again
  if (!lead) { await stopWaiting(deps, leadId); return null; } // deleted in the CRM
  if (closedInCrm(deps, lead)) { await stopWaiting(deps, leadId); return null; } // converted / Junk / Lost in Zoho: nothing to call
  // Same person as an already researched open lead (services/duplicates.ts): never allocated twice. Best effort; a failed check allocates as before.
  // An already-assigned lead is never re-checked. Of two unassigned leads for one person (double form submit) the older one
  // (lower Zoho id) is allocated: they used to see each other as "already researched" and neither was ever assigned.
  const before = await loadAll(deps).catch(() => ({} as Awaited<ReturnType<typeof loadAll>>));
  // A manager's approval of this lead always wins. A twin blocks only while it can really be called: it is held open in Sales OS,
  // or it is unassigned, older and Ready itself (it will be given out). A held, not-Ready or closed twin never blocks this one.
  if (await blockingDuplicate(deps, leadId, lead, gate as GateResult, before)) { await stopWaiting(deps, leadId); return null; }
  // When the lead came in: Zoho's single-lead read does not carry it, the copy of Zoho does (calls logged before the lead was given out count from it).
  const copied = (await copyFactsFor(deps, [leadId])).facts.get(leadId);
  const createdAt = (lead as { createdAt?: string }).createdAt ?? copied?.createdAt;
  // The CRM owner as a rep, for rows that keep it (read before the lock: it may ask the CRM for its users).
  const cfg0 = await loadConfig(deps);
  const ownerMatters = cfg0.rows.some((r) => r.keepCrmOwner) || cfg0.reps.some((r) => r.crmLeadsOnly) || Object.keys(cfg0.standIns ?? {}).length > 0 || !!cfg0.zohoOwnerSyncSkipDepts?.length;
  // The CRM's users could not be read: whose lead this is cannot be told. Not given out now (a wrong hand-out would stick); the next sweep tries again.
  if (lead.ownerId && ownerMatters && (!before[leadId] || before[leadId]!.closed) && !(await crmUsersCached(deps)).length) {
    deps.log.warn({ leadId }, "allocation: CRM users could not be read; lead not given out yet");
    return null;
  }
  const owner = lead.ownerId && ownerMatters ? (await callerMap(deps, cfg0))(lead.ownerId) ?? ownerFromCache(cfg0, lead.ownerId) : undefined;
  // Protected people's leads stay with them (protectedReps). Unreadable departments = not given out now, the next sweep tries again.
  if (owner && cfg0.zohoOwnerSyncSkipDepts?.length && (!before[leadId] || before[leadId]!.closed)) {
    try { await ownerSyncDepts(deps, cfg0); } catch (err) { deps.log.warn({ leadId, err: String(err) }, "allocation: departments could not be read; lead not given out yet"); return null; }
  }
  const keeps = await protectedReps(deps, cfg0);
  const ownDept = !!owner && keeps.has(owner);
  // It waited for someone at work and was called meanwhile (the CRM had already told its own pick): it goes to whoever called.
  const waitedSince = (await loadWaiting(deps))[leadId]?.since;
  const call = waitedSince ? zohoCallFor({ ...(createdAt ? { createdAt } : {}), assignedAt: waitedSince, log: [] }, copied?.zohoCalls) : null;
  const calledBy = call?.by ? (await callerMap(deps, cfg0))(call.by) : undefined;
  const q: Note[] = [];
  const acts: ActivityInput[] = [];
  let cfgOut: AllocConfig | null = null;
  const result = await locked(deps, async () => {
    const [cfg, all, waiting] = await Promise.all([loadConfig(deps), loadAll(deps), loadWaiting(deps)]);
    cfgOut = cfg;
    if (!cfg.enabled) return null;
    const att = opts.ignoreAttendance ? null : await attendanceNow(deps, cfg, all);
    const on = att?.mode === "on" ? att : null;
    const caller = waiting[leadId] && calledBy && cfg.reps.some((x) => x.key === calledBy && x.status !== "leave") ? calledBy : null;
    /** Not given out yet: nobody who may take it is at work. */
    const hold = async (rowId: string, leadName: string, why: string) => {
      const w = waiting[leadId];
      if (!w || w.rowId !== rowId || w.tier !== tier || w.why !== why) { waiting[leadId] = { since: w?.since ?? nowIso(deps), rowId, tier, why, ...(leadName ? { leadName } : {}), ...(w?.told ? { told: w.told } : {}) }; await saveWaiting(deps, waiting); }
      return null;
    };
    const given = async () => { if (waiting[leadId]) { delete waiting[leadId]; await saveWaiting(deps, waiting); } };
    const waited = waiting[leadId] ? { waited: waiting[leadId]!.since } : {};
    const cur = all[leadId];
    // "New leads only": a lead that came in before newLeadsFrom is never given out or re-opened to someone (an open one only follows its tier).
    if (cfg.newLeadsFrom && (!cur || cur.closed) && (createdAt ?? cur?.createdAt ?? "") < cfg.newLeadsFrom) { await given(); return null; }
    const pcfg = await pickable(deps, cfg);
    const acfg: AllocConfig = on ? { ...pcfg, away: on.away } : pcfg; // a tier change (applyTier) never looks at attendance: a lunch must not take a lead away
    if (cur?.test) return cur; // a test lead stays with its tester
    if (cur && !cur.closed) {
      if (cur.tier !== tier) { applyTier(deps, pcfg, all, cur, tier, gate.tierReason, q, acts, keeps); await saveAll(deps, all); }
      return cur;
    }
    if (cur && cur.closedReason === "not_ready") {
      // The lead left Ready and came back: re-open the same row (calls, first call, misses and overrides are kept).
      const others = openCounts(Object.values(all).filter((x) => x !== cur));
      const row = rowFor(cfg, tier, cur.leadType);
      const loads = repLoads(Object.values(all).filter((x) => x !== cur), deps.clock.now());
      // Back with the protected person who had it; else whoever's CRM lead it is.
      const had = cur.rep && keeps.has(cur.rep) ? [...cur.log].reverse().find((e) => e.rep === cur.rep && (e.kind === "assigned" || e.kind === "reassigned" || e.kind === "override")) : undefined;
      const kept = had ? { rep: cur.rep!, ...(had.via ? { via: had.via } : {}) } : crmOwnerRep(acfg, row, tier, owner, loads, cur.missedBy, ownDept);
      const byAtt = att && row && !cur.firstCallAt && !kept && !caller ? attendancePick(pcfg, row, tier, others, cur.missedBy, loads, att, waiting, all, leadId) : null;
      if (on && byAtt && "hold" in byAtt) return hold(row!.id, cur.leadName ?? "", byAtt.hold);
      if (!on && waiting[leadId] && row && !kept && !caller && !cur.firstCallAt && cappedOut(pickRep(pcfg, row, tier, others, cur.missedBy, loads))) return hold(row.id, cur.leadName ?? "", CAPS);
      cur.closed = false; delete cur.closedReason; delete cur.formOnly;
      cur.tier = tier; if (gate.tierReason) cur.tierReason = gate.tierReason; if (formOnly) cur.formOnly = true;
      cur.log.push(ev(deps, { kind: "reopened", detail: "Ready again" }));
      if (!cur.firstCallAt) {
        const pick: LeadPick = kept ? { ...kept, skipped: [] } : caller ? { rep: caller, skipped: [] } : on && byAtt && "pick" in byAtt ? byAtt.pick : row ? pickRep(pcfg, row, tier, others, cur.missedBy, loads) : { rep: null, skipped: [] };
        const now = deps.clock.now();
        cur.rowId = row?.id ?? null; cur.rep = pick.rep; if (kept && !kept.via && kept.rep === owner) cur.zohoOwnerSynced = lead.ownerId!; else delete cur.zohoOwnerSynced; cur.assignedAt = now.toISOString(); Object.assign(cur, timers(row, now, cfg.workHours)); cur.warned = {}; delete cur.awaySince;
        if (att?.mode === "trial" && byAtt) await addTrial(deps, [trialRow(deps, cur, pick.rep, byAtt)]);
        cur.log.push(ev(deps, { kind: pick.rep ? "assigned" : "manager_queue", ...(pick.rep ? { rep: pick.rep } : {}), ...(row ? { rowId: row.id } : {}), ...waited, skipped: pick.skipped, ...viaOf(pick), ...(kept && !kept.via ? { reason: KEPT_OWNER } : {}) }));
        acts.push(pick.rep
          ? sys(cur, "allocation.assign", `Assigned lead to ${repName(cfg, pick.rep)} (ready again)`, { rep: pick.rep, row: row?.id ?? null, tier })
          : sys(cur, "allocation.queue", `No one free for tier ${tier} lead (ready again): sent to manager queue`, { row: row?.id ?? null, tier, skipped: pick.skipped }));
        if (pick.rep) q.push({ repKey: pick.rep, leadId, msg: `Tier ${tier} lead ready again: ${cur.leadName}${cur.company ? `, ${cur.company}` : ""}.`, due: { a: cur, text: callWithin(row) } });
        else q.push({ repKey: null, leadId, msg: `Tier ${tier} lead ${cur.leadName} has nobody free in "${row?.label ?? "no row"}". Assign it in Allocation.` });
      }
      await saveAll(deps, all);
      await given();
      return cur;
    }
    const form = parseLeadForm(lead);
    const type = leadTypeOf({ tier, source: lead.leadSource ?? form.source, services: form.services, text: `${lead.servicesRequired ?? ""} ${lead.description ?? ""} ${form.services.join(" ")}` });
    const row = rowFor(cfg, tier, type);
    const loads = repLoads(Object.values(all), deps.clock.now());
    const kept = crmOwnerRep(acfg, row, tier, owner, loads, [], ownDept);
    const name = [lead.firstName, lead.lastName].filter(Boolean).join(" ");
    const byAtt = att && row && !kept && !caller ? attendancePick(pcfg, row, tier, openCounts(Object.values(all)), [], loads, att, waiting, all, leadId) : null;
    if (on && byAtt && "hold" in byAtt) return hold(row!.id, name, byAtt.hold);
    if (!on && waiting[leadId] && row && !kept && !caller && cappedOut(pickRep(pcfg, row, tier, openCounts(Object.values(all)), [], loads))) return hold(row.id, name, CAPS); // it waited: tomorrow's caps, not the manager queue
    const pick: LeadPick = kept ? { ...kept, skipped: [] } : caller ? { rep: caller, skipped: [] } : on && byAtt && "pick" in byAtt ? byAtt.pick : row ? pickRep(pcfg, row, tier, openCounts(Object.values(all)), [], loads) : { rep: null, skipped: [] };
    if (att?.mode === "trial" && byAtt) await addTrial(deps, [trialRow(deps, { leadId, leadName: name }, pick.rep, byAtt)]);
    if (row && pick.cursor !== undefined) cfg.cursor[row.id] = pick.cursor;
    const now = deps.clock.now();
    const a: Assignment = {
      leadId, leadName: [lead.firstName, lead.lastName].filter(Boolean).join(" "), ...(lead.company ? { company: lead.company } : {}),
      tier, ...(gate.tierReason ? { tierReason: gate.tierReason } : {}), ...(formOnly ? { formOnly: true } : {}), leadType: type, rowId: row?.id ?? null, rep: pick.rep,
      ...(createdAt ? { createdAt } : {}),
      assignedAt: now.toISOString(), ...timers(row, now, cfg.workHours), missedBy: [], warned: {}, overrides: 0, calls: [],
      ...(kept && !kept.via ? { zohoOwnerSynced: lead.ownerId! } : {}), // already the CRM owner: the owner sync has nothing to write
      log: [ev(deps, { kind: pick.rep ? "assigned" : "manager_queue", ...(pick.rep ? { rep: pick.rep } : {}), ...(row ? { rowId: row.id } : {}), ...waited, skipped: pick.skipped, ...viaOf(pick), ...(kept && !kept.via ? { reason: KEPT_OWNER } : {}) })],
    };
    if (cur) a.log = [...cur.log, ...a.log];
    all[leadId] = a;
    // The config is saved only when the round-robin cursor moved: re-saving the copy read here could undo a change made meanwhile.
    await Promise.all([saveAll(deps, all), ...(row && pick.cursor !== undefined ? [saveConfig(deps, cfg)] : [])]);
    await given();
    const contact = [lead.phone, lead.email].filter(Boolean).join(" · ");
    acts.push(pick.rep
      ? sys(a, "allocation.assign", `Assigned new lead to ${repName(cfg, pick.rep)}`, { rep: pick.rep, row: row?.id ?? null, tier })
      : sys(a, "allocation.queue", `No one free for new tier ${tier} lead: sent to manager queue`, { row: row?.id ?? null, tier, skipped: pick.skipped }));
    if (pick.rep) {
      const why = a.tierReason ? ` (${a.tierReason})` : "";
      q.push({ repKey: pick.rep, leadId, msg: `New Tier ${tier} lead: ${a.leadName}${a.company ? `, ${a.company}` : ""}${why}. ${contact}.`, due: { a, text: callWithin(row) } });
    } else {
      q.push({ repKey: null, leadId, msg: `Tier ${tier} lead ${a.leadName} has nobody free in "${row?.label ?? "no row"}": ${pick.skipped.map((s) => `${repName(cfg, s.rep)} ${WHY[s.why]}`).join(", ")}. Assign it in Allocation.` });
    }
    return a;
  });
  logActs(deps, acts);
  if (cfgOut && q.length) await flush(deps, cfgOut, q);
  return result;
}

/**
 * An old-lead move gave the lead to another person (services/old-leads.ts): its allocation record, open or closed, follows, so the
 * new owner can call it and set outcomes, and the previous rep no longer has it. Logged as an override by "Old-lead move".
 */
export async function followOwnerMove(deps: Deps, leadId: string, rep: string, reason: string): Promise<void> {
  await locked(deps, async () => {
    const all = await loadAll(deps);
    const a = all[leadId];
    if (!a || a.rep === rep || a.test) return; // a test lead stays with its tester
    a.log.push(ev(deps, { kind: "override", rep, by: "Old-lead move", reason, detail: `${a.rep ?? "nobody"} → ${rep}` }));
    a.rep = rep; delete a.zohoOwnerSynced; delete a.awaySince; delete a.awayTold; delete a.stayTold;
    await saveAll(deps, all);
  });
}

/** What the copy of Zoho (lead mirror) holds about a lead that allocation needs: when it was created, and its Zoho Calls. */
interface CopyFacts { ownerId?: string; createdAt?: string; converted?: boolean; zohoCalls?: NonNullable<ListedLead["zohoCalls"]> }
/**
 * Created time and Zoho call summaries (copied by the lead mirror) for these leads; empty when the copy is off. Never fails the sweep.
 * A single live read of a lead (crm.getLead) does not carry its created time, so the copy is the place to get it.
 */
async function copyFactsFor(deps: Deps, ids: string[]): Promise<{ facts: Map<string, CopyFacts>; ok: boolean; callsCurrent: boolean }> {
  const out = new Map<string, CopyFacts>();
  const store = deps.stores.leadMirror;
  if (!ids.length) return { facts: out, ok: true, callsCurrent: true };
  if (!store) return { facts: out, ok: false, callsCurrent: false };
  let ok = true;
  // Call summaries made under older rules (before missed calls stopped counting) are not trusted until a full call read under the current rules.
  let callsCurrent = false;
  try { callsCurrent = (await readMirrorState(deps)).callSummaryVersion === CALL_SUMMARY_VERSION; } catch { callsCurrent = false; }
  try {
    for (let i = 0; i < ids.length; i += 500) {
      // The big text fields are not needed here: the manager queue can hold a thousand leads, read every minute.
      for (const l of (await store.query({ ids: ids.slice(i, i + 500), limit: 500, omit: ["description", "servicesRequired", "clientCategory", "consent"] })).items) {
        const zc = callsCurrent ? l.zohoCalls : undefined;
        if (l.createdAt || zc || l.ownerId) out.set(l.id, { ...(l.ownerId ? { ownerId: l.ownerId } : {}), ...(l.createdAt ? { createdAt: l.createdAt } : {}), ...(zc ? { zohoCalls: zc } : {}), ...(l.converted ? { converted: true } : {}) });
      }
    }
  } catch (err) {
    ok = false;
    deps.log.warn({ err: err instanceof Error ? err.message : String(err) }, "allocation: Zoho created time and calls not read from the copy; timers use Sales OS calls only this time");
  }
  return { facts: out, ok, callsCurrent };
}
/** For reports: allocations marked called only by a booked or cancelled Zoho call read as not called. Copies; nothing stored changes. */
export async function withoutBookedCalls(deps: Deps, list: Assignment[]): Promise<Assignment[]> {
  const check = list.filter((a) => a.firstCallAt && a.calls.length && a.calls.every((c) => c.source === "zoho"));
  if (!check.length) return list;
  const { facts } = await copyFactsFor(deps, check.map((a) => a.leadId));
  return list.map((a) => { if (!neverReallyCalled(a, facts.get(a.leadId))) return a; const { firstCallAt: _never, ...rest } = a; return { ...rest, calls: [] }; });
}
/** Marked called only by a Zoho call summary while nobody held it (no Sales OS or dialer call, no rep). */
const zohoOnlyQueueCall = (a: Assignment) => !a.rep && !a.closed && !!a.firstCallAt && a.calls.length > 0 && a.calls.every((c) => c.source === "zoho");

/**
 * From when a call logged in Zoho counts for an assignment: from when the lead came in (its created time; the time it was given out
 * when that is not known), but never from before the window leads are auto-assigned in. An old lead brought back by new research is
 * not "already called" because of a call made months ago.
 */
export function zohoCallsSince(a: Pick<Assignment, "createdAt" | "assignedAt" | "log">): number {
  const created = Date.parse(a.createdAt ?? a.assignedAt);
  // The window is counted from when the lead last (re-)entered allocation: its first assignment, or the latest time it became Ready again.
  const entered = [...a.log].reverse().find((e) => e.kind === "reopened") ?? a.log[0];
  // A lead that waited for someone at work entered when it began to wait.
  const waited = a.log.find((e) => e.waited && e.at >= (entered?.at ?? ""))?.waited;
  const first = Date.parse(waited ?? entered?.at ?? a.assignedAt);
  return Math.max(Number.isFinite(created) ? created : -Infinity, Number.isFinite(first) ? first - AUTO_WINDOW_MS : -Infinity);
}
/** The first Zoho call that counts for this assignment (the earliest one since `zohoCallsSince`; the latest when only that is known), or null. */
function zohoCallFor(a: Pick<Assignment, "createdAt" | "assignedAt" | "log">, zc: CopyFacts["zohoCalls"]): { at: string; last: string; by?: string } | null {
  const since = zohoCallsSince(a);
  if (!zc?.last || !(Date.parse(zc.last) >= since)) return null;
  return { at: zc.first && Date.parse(zc.first) >= since ? zc.first : zc.last, last: zc.last, ...(zc.lastBy ? { by: zc.lastBy } : {}) };
}
/** A call logged in Zoho counts as the lead's first call: its timers stop and it is never moved for "no call". */
/** Zoho user id -> rep key, matched by the rep's saved Zoho id or by email (reps usually have only an email). Former users too. */
type CallerOf = (zohoUserId: string | undefined) => string | undefined;
async function callerMap(deps: Deps, cfg: AllocConfig): Promise<CallerOf> {
  const users = [...(deps.crm.usersAll ? await deps.crm.usersAll().catch(() => []) : []), ...(await deps.crm.listUsers().catch(() => []))];
  const byId = new Map<string, string>();
  for (const u of users) { const k = repKeyFor(cfg, { ...(u.email ? { email: u.email.trim() } : {}), zohoUserId: u.id }); if (k) byId.set(u.id, k); }
  return (id) => (id ? byId.get(id) ?? repKeyFor(cfg, { zohoUserId: id }) ?? undefined : undefined);
}
function markCalledInZoho(deps: Deps, callerOf: CallerOf, a: Assignment, call: { at: string; last: string; by?: string }): void {
  // Credit the person Zoho says made the call, never simply whoever holds the lead (the CRM owner may call a lead Sales OS gave
  // someone else). Unknown caller: no one is credited.
  // Named even when made before the lead was given out; speed numbers leave such calls out by time (calledBeforeGiven).
  const rep = callerOf(call.by);
  a.firstCallAt = call.at;
  a.calls.push({ id: `zoho:${call.last}`, at: call.at, ...(rep ? { rep } : {}), source: "zoho" });
  a.log.push(ev(deps, { kind: "call", ...(rep ? { rep } : {}), detail: "Call logged in Zoho" }));
}

/**
 * Open leads that are closed in Zoho (id -> log text). Reads the lead mirror (one batched query per 50 leads, no Zoho calls).
 * A lead missing from the mirror may be deleted or merged in Zoho: it is confirmed with one live read (null, not an error) and
 * closed only when it looks gone in two sweeps in a row. When the mirror is not ready, open leads are read live, at most every
 * 15 minutes. A failed read never closes anything.
 */
/** Leads Sales OS closed because Zoho closed them, that the copy of Zoho now shows open again (a Lost lead back, a Junk by mistake). Copy only, never live. */
async function crmReopenedIds(deps: Deps, ids: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (!ids.length || !deps.stores.leadMirror) return out;
  try {
    if (!(await mirrorReady(deps))) return out;
    const patches = await deps.crm.leadPatchSnapshot?.().catch(() => undefined);
    for (let i = 0; i < ids.length; i += 50) {
      const r = await deps.stores.leadMirror.query({ ids: ids.slice(i, i + 50), limit: 50 });
      const items = deps.crm.applyLeadPatches ? await deps.crm.applyLeadPatches(r.items, patches) : r.items;
      for (const l of items) {
        const p = patches?.get(l.id)?.patch as Record<string, unknown> | undefined;
        const lead = p && ("legacyStatus" in p || "status" in p) ? { ...l, rawStatus: undefined } : l;
        if (!closedInCrm(deps, lead)) out.add(l.id);
      }
    }
  } catch (e) { deps.log.warn({ err: (e as Error).message }, "allocation: reopen check failed"); return new Set(); }
  return out;
}
const REOPEN_WINDOW_MS = 30 * 86_400_000;

async function crmClosedIds(deps: Deps, openIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!openIds.length) return out;
  const gone = new Set<string>();
  const seen = missingOnce.get(deps.stores) ?? new Set<string>();
  const nowMs = deps.clock.now().getTime();
  let useMirror = false;
  try { useMirror = !!deps.stores.leadMirror && await mirrorReady(deps); } catch { useMirror = false; }
  let checked = false;
  if (useMirror) {
    checked = true;
    try {
      const byId = new Map<string, ListedLead>();
      // The mirror holds leads as Zoho sent them: local overlay patches (Junk / Lost / converted saved in Sales OS) are merged in here.
      const patches = await deps.crm.leadPatchSnapshot?.().catch(() => undefined);
      for (let i = 0; i < openIds.length; i += 50) {
        const r = await deps.stores.leadMirror!.query({ ids: openIds.slice(i, i + 50), limit: 50 });
        const items = deps.crm.applyLeadPatches ? await deps.crm.applyLeadPatches(r.items, patches) : r.items;
        for (const l of items) {
          // The mirror's rawStatus wins over a patched status in rawZohoStatus: drop it when a local patch set the status.
          const p = patches?.get(l.id)?.patch as Record<string, unknown> | undefined;
          byId.set(l.id, p && ("legacyStatus" in p || "status" in p) ? { ...l, rawStatus: undefined } : l);
        }
      }
      for (const id of openIds) {
        const l = byId.get(id);
        if (!l) { try { if ((await deps.crm.getLead(id)) === null) gone.add(id); } catch { /* read failed: unknown, leave it open */ } }
        else if (closedInCrm(deps, l)) out.set(id, "lead closed in CRM (converted, junk or lost)");
      }
    } catch (e) { deps.log.warn({ err: (e as Error).message }, "allocation: mirror check failed, leaving open leads as they are"); }
  } else if (nowMs - (lastLiveCheck.get(deps.stores) ?? 0) >= LIVE_CHECK_EVERY_MS) {
    checked = true;
    lastLiveCheck.set(deps.stores, nowMs);
    let failed = 0;
    for (let i = 0; i < openIds.length; i += 10) {
      await Promise.all(openIds.slice(i, i + 10).map(async (id) => {
        try { const l = await deps.crm.getLead(id); if (l === null) gone.add(id); else if (closedInCrm(deps, l)) out.set(id, "lead closed in CRM (converted, junk or lost)"); } catch { failed++; }
      }));
    }
    if (failed) deps.log.warn({ failed }, "allocation: some open leads could not be read from the CRM; left open");
  }
  if (!checked) return out; // throttled: nothing new learned, pending marks stay as they are
  const next = new Set<string>();
  for (const id of gone) { if (seen.has(id)) out.set(id, "lead deleted or merged in CRM"); else next.add(id); }
  missingOnce.set(deps.stores, next);
  return out;
}

/** Every minute: auto-assign new Ready leads, warn at 50% / 80%, reassign at the reassign time. */
/** Waiting leads: last try per lead (in memory: a restart just tries again). */
const waitTried = new Map<string, { at: number; sig: string }>();
/** Drops waiting records of leads that were given out or are not Ready any more, and tells the managers once about a long wait. */
async function tidyWaiting(deps: Deps, cfg: AllocConfig, ready: Set<string>, quiet: boolean): Promise<void> {
  if (!Object.keys(await loadWaiting(deps)).length) { waitTried.clear(); return; }
  const q: Note[] = [];
  await locked(deps, async () => {
    const [w, all] = await Promise.all([loadWaiting(deps), loadAll(deps)]);
    const now = deps.clock.now().getTime();
    let changed = false;
    for (const [id, x] of Object.entries(w)) {
      if (!ready.has(id) || (all[id] && !all[id]!.closed)) { delete w[id]; waitTried.delete(id); changed = true; continue; }
      const today = istDayOf(deps.clock.now());
      if (quiet || x.told === today || officeMinutes(Date.parse(x.since), now, cfg.workHours) < WAIT_ALERT_MIN) continue;
      x.told = today; changed = true; // once a day while it waits
      const row = cfg.rows.find((r) => r.id === x.rowId)?.label ?? "its row", caps = x.why === CAPS;
      q.push({ repKey: null, leadId: id, msg: `Tier ${x.tier} lead ${x.leadName ?? ""} is waiting: ${caps ? `everyone in "${row}" has today's number of leads` : `nobody who can take it in "${row}" is at work`}.`, group: caps ? "waiting-caps" : "waiting",
        many: (n) => caps ? `${n} leads are waiting because everyone in their rows has today's number of leads. They go out tomorrow, or raise the daily caps in Allocation.` : `${n} leads are waiting because nobody who can take them is at work. Open Allocation to give them out now.` });
    }
    if (changed) await saveWaiting(deps, w);
  });
  if (q.length) await flush(deps, cfg, groupNotes(q));
}
/** Give out every waiting lead now, whoever is checked in (a manager's click). */
export async function releaseWaiting(deps: Deps): Promise<{ given: number; stillWaiting: number }> {
  let given = 0;
  for (const id of Object.entries(await loadWaiting(deps)).sort((x, y) => x[1].since.localeCompare(y[1].since)).map(([k]) => k)) {
    const r = effective((await deps.stores.research.forLeads([id]))[id]);
    if (r?.gate?.outcome === "pass" && await allocateLead(deps, id, r.gate, r.status === "skipped", { ignoreAttendance: true }).then((a) => !!a?.rep)) given++;
  }
  return { given, stillWaiting: Object.keys(await loadWaiting(deps)).length };
}
/** Attendance off / trial / on. Off or trial: waiting leads are given out by the next sweep as before. */
export async function setAttendance(deps: Deps, mode: "off" | "trial" | "on", by: string): Promise<AllocConfig["attendance"] | null> {
  return locked(deps, async () => {
    const cfg = await loadConfig(deps);
    if (mode === "off") delete cfg.attendance;
    else if (cfg.attendance?.mode !== mode) cfg.attendance = { mode, from: nowIso(deps), by };
    await saveConfig(deps, cfg);
    waitTried.clear();
    if (mode === "trial" && cfg.attendance?.from === nowIso(deps)) await clearTrial(deps); // a new trial starts empty
    return cfg.attendance ?? null;
  });
}

/** Ready leads allocateLead would turn away anyway: in before newLeadsFrom (remembered), or closed in the CRM. From the copy only; anything not known there is asked live as before. */
async function notForHandOut(deps: Deps, cfg: AllocConfig, ids: string[]): Promise<Set<string>> {
  const out = new Set<string>(), store = deps.stores.leadMirror;
  if (!store || !ids.length) return out;
  try {
    if (!(await mirrorReady(deps))) return out;
    const patches = await deps.crm.leadPatchSnapshot?.();
    for (let i = 0; i < ids.length; i += 500) {
      for (const l of (await store.query({ ids: ids.slice(i, i + 500), limit: 500, omit: ["description", "servicesRequired", "clientCategory", "consent"] })).items) {
        if (cfg.newLeadsFrom && l.createdAt && l.createdAt < cfg.newLeadsFrom) { tooOld.add(l.id); out.add(l.id); }
        else if (!patches?.has(l.id) && closedInCrm(deps, l)) out.add(l.id);
      }
    }
  } catch (err) { deps.log.warn({ err: err instanceof Error ? err.message : String(err) }, "allocation: old leads not told from the copy; asked live this time"); }
  return out;
}

export async function allocationSweep(deps: Deps): Promise<{ assigned: number; warned: number; reassigned: number }> {
  const out = { assigned: 0, warned: 0, reassigned: 0 };
  const steps: Record<string, number> = {}; let t0 = Date.now(); const took = (k: string) => { const n = Date.now(); steps[k] = n - t0; t0 = n; };
  let cfg = await loadConfig(deps);
  // Scheduled switch-on: the first sweep at or after enableAt turns allocation on (disabledAt is kept, so timers that ran out restart).
  if (!cfg.enabled && cfg.enableAt && Date.parse(cfg.enableAt) <= deps.clock.now().getTime()) {
    cfg = await locked(deps, async () => {
      const c = await loadConfig(deps);
      if (c.enabled || !c.enableAt || Date.parse(c.enableAt) > deps.clock.now().getTime()) return c;
      c.enabled = true; delete c.enableAt; c.version = (c.version ?? 0) + 1;
      if (!c.disabledAt) c.disabledAt = "1970-01-01T00:00:00.000Z";
      await saveConfig(deps, c);
      deps.log.info({ newLeadsFrom: c.newLeadsFrom }, "allocation: switched on at the scheduled time");
      return c;
    });
  }
  if (!cfg.enabled) return out;
  const cutoff = Math.max(deps.clock.now().getTime() - AUTO_WINDOW_MS, cfg.newLeadsFrom ? Date.parse(cfg.newLeadsFrom) : 0); // never a lead Ready before "new leads from"
  const all0 = await loadAll(deps);
  if (deps.clock.now().getTime() - tooOldSince > TOO_OLD_RECHECK_MS) { tooOld.clear(); tooOldSince = deps.clock.now().getTime(); }
  // Every lead whose current state is Ready (researched, form-only or approved), not yet assigned and not known-old.
  const waiting0 = await loadWaiting(deps);
  const ready = await deps.stores.research.leadIdsByGate({ gate: "pass" });
  // A lead waiting for someone at work is not asked about every minute (each try reads the CRM): only when who is in changed, or after a while.
  const att0 = await attendanceNow(deps, cfg, all0);
  const inSig = att0 ? `${att0.phase}|${[...att0.away].sort().join()}|${att0.phase === "after" ? [...att0.present].sort().join() : ""}` : "off";
  const retryMs = att0 && (att0.phase === "before" || att0.phase === "after") ? 30 * 60_000 : 5 * 60_000;
  const nowTry = deps.clock.now().getTime();
  const notYet = (id: string) => { const t = waitTried.get(id); return !!waiting0[id] && !!t && t.sig === inSig && nowTry - t.at < retryMs; };
  const fresh = ready.filter((id) => (!all0[id] || (all0[id]!.closed && all0[id]!.closedReason === "not_ready")) && (!!waiting0[id] || !tooOld.has(id)) && !notYet(id));
  took("ready");
  // The longest-waiting leads first, or newer ones would take each day's places for ever.
  const sinceOf = (id: string) => waiting0[id]?.since ?? "~";
  if (Object.keys(waiting0).length) fresh.sort((x, y) => (sinceOf(x) < sinceOf(y) ? -1 : sinceOf(x) > sinceOf(y) ? 1 : 0));
  // Leads that can never be given out (came in before "new leads only") or are closed are told from the copy, not read live from Zoho every minute.
  const skip = await notForHandOut(deps, cfg, fresh.filter((id) => !waiting0[id]));
  for (let i = 0; i < fresh.length; i += 200) {
    const hist = await deps.stores.research.forLeads(fresh.slice(i, i + 200), { slim: true });
    const found = Object.entries(hist);
    if (Object.keys(waiting0).length) found.sort((x, y) => (sinceOf(x[0]) < sinceOf(y[0]) ? -1 : sinceOf(x[0]) > sinceOf(y[0]) ? 1 : 0));
    for (const [id, rows] of found) {
      const r = effective(rows);
      if (r?.gate?.outcome !== "pass" || skip.has(id)) continue;
      const at = Date.parse(r.gate.review?.at ?? r.completedAt ?? r.requestedAt);
      if (at < cutoff && !waiting0[id]) { tooOld.add(id); continue; } // one that waited (a long weekend) is never dropped for its age
      if (att0?.mode === "on") waitTried.set(id, { at: nowTry, sig: inSig });
      if (await allocateLead(deps, id, r.gate, r.status === "skipped")) out.assigned++;
    }
  }
  took("newLeads");
  await tidyWaiting(deps, cfg, new Set(ready), att0?.phase !== "open"); // while the morning share runs a lead may only be kept for someone on their way in
  // Open assignments follow the lead: new tier is applied, and a lead that is no longer Ready leaves the queue.
  const openIds = Object.values(await loadAll(deps)).filter((a) => !a.closed).map((a) => a.leadId);
  const states = new Map<string, ReturnType<typeof effective>>();
  const closedInCrmIds = await crmClosedIds(deps, openIds);
  took("closed");
  const nowMs0 = deps.clock.now().getTime();
  const reopened = await crmReopenedIds(deps, Object.values(all0).filter((a) => a.closed && a.closedReason === "crm" && !a.test
    && nowMs0 - Date.parse(a.log[a.log.length - 1]?.at ?? a.assignedAt) < REOPEN_WINDOW_MS).map((a) => a.leadId));
  for (let i = 0; i < openIds.length; i += 200) for (const [id, rows] of Object.entries(await deps.stores.research.forLeads(openIds.slice(i, i + 200)))) states.set(id, effective(rows));
  took("research");
  const q: Note[] = [];
  const acts: ActivityInput[] = [];
  const pcfg = await pickable(deps, cfg);
  let callers: Promise<CallerOf> | undefined;
  const callerOf = () => (callers ??= callerMap(deps, cfg));
  // Calls logged in Zoho (a rep who calls from the phone and logs it in Zoho) and when each lead came in: read from the copy of Zoho, never live.
  // Every lead still waiting for a first call is checked, the ones in the manager queue too (nobody holds them, but they may already have been called).
  const { facts, ok: factsOk, callsCurrent } = await copyFactsFor(deps, Object.values(all0).filter((a) => !a.closed && (!a.firstCallAt || !a.createdAt || zohoOnlyQueueCall(a))).map((a) => a.leadId));
  took("calls");
  let calledInQueue = 0;
  let backInQueue = 0;
  await locked(deps, async () => {
    const all = await loadAll(deps);
    const before = JSON.stringify(all);
    const lockedCfg = await loadConfig(deps); // read inside the lock: a pause or resume made while this sweep was reading Zoho counts
    const deptOf = await deptOfRepFor(deps, lockedCfg);
    const now = deps.clock.now();
    const keeps = deptOf.keeps ?? new Set<string>();
    // A lead that is a protected person's in the CRM but waits in the queue or sits with someone else here (its owner was changed in the CRM
    // later): it goes to that person or their stand-ins, before any tier change, timer or hand-out can move it. A manager's own move stays.
    if (keeps.size && lockedCfg.enabled && (!lockedCfg.zohoOwnerSyncSkipDepts?.length || lastProtected)) { // never while it is not known who they are
      const who = await callerOf(), loads0 = repLoads(Object.values(all), now);
      for (const a of Object.values(all)) {
        if (a.closed || a.test || a.firstCallAt || a.outcome || (a.rep && keeps.has(a.rep))) continue;
        const ownerId = facts.get(a.leadId)?.ownerId, owner = ownerId ? who(ownerId) : undefined;
        if (!owner || !keeps.has(owner)) continue;
        const last = [...a.log].reverse().find((e) => e.kind === "assigned" || e.kind === "reassigned" || e.kind === "override" || e.kind === "manager_queue");
        if (last?.kind === "override" && a.rep) continue;
        const row = cfg.rows.find((x) => x.id === a.rowId) ?? rowFor(cfg, a.tier, a.leadType);
        const to = crmOwnerRep(pcfg, row, a.tier, owner, loads0, [], true);
        if (!to || to.rep === a.rep) continue;
        const was = a.rep;
        addLoad(loads0, to.rep, row?.id ?? null, to.via);
        a.rep = to.rep; a.assignedAt = now.toISOString(); Object.assign(a, timers(row, now, cfg.workHours)); a.warned = {}; delete a.awaySince;
        if (!to.via) a.zohoOwnerSynced = ownerId!; else delete a.zohoOwnerSynced;
        a.log.push(ev(deps, { kind: was ? "reassigned" : "assigned", rep: to.rep, ...(row ? { rowId: row.id } : {}), ...viaOf(to), reason: KEPT_OWNER }));
        acts.push(sys(a, "allocation.reassign", `Gave lead to ${repName(cfg, to.rep)}: it is ${repName(cfg, owner)}'s in the CRM`, { from: was ?? null, to: to.rep }));
        q.push({ repKey: to.rep, leadId: a.leadId, msg: `Lead for you: ${a.leadName} (Tier ${a.tier}).`, group: "own", many: (n) => `${n} leads for you. Open your queue.` });
      }
    }
    // First sweep after allocation was switched back on: a running timer that ran out while it was off starts again from now,
    // so nobody is moved or reminded for the time allocation was off.
    if (lockedCfg.enabled && lockedCfg.disabledAt) {
      let restarted = 0;
      for (const a of Object.values(all)) {
        if (!isOpen(a) || a.test || !timerRuns(a, lockedCfg, deptOf) || Date.parse(a.reassignAt) > now.getTime()) continue;
        Object.assign(a, timers(cfg.rows.find((r) => r.id === a.rowId) ?? null, now, cfg.workHours)); a.warned = {}; delete a.awaySince;
        restarted++;
      }
      delete lockedCfg.disabledAt;
      await saveConfig(deps, lockedCfg);
      deps.log.info({ restarted }, "allocation: switched back on; timers that ran out while it was off restart from now");
    }
    for (const a of Object.values(all)) {
      // Open again in Zoho: back with the same holder; an uncalled lead gets its timers again from now (never instantly late).
      if (a.closed && a.closedReason === "crm" && reopened.has(a.leadId)) {
        a.closed = false; delete a.closedReason;
        if (!a.firstCallAt) { Object.assign(a, timers(cfg.rows.find((r) => r.id === a.rowId) ?? null, now, cfg.workHours)); a.warned = {}; }
        a.log.push(ev(deps, { kind: "reopened", detail: "Open again in CRM" }));
        acts.push(sys(a, "allocation.reopen", "Lead back in the queue: open again in the CRM", { rep: a.rep ?? null }));
        continue;
      }
      if (a.closed) continue;
      const f = facts.get(a.leadId);
      if (!a.createdAt && f?.createdAt) a.createdAt = f.createdAt;
      // Repair: a queued lead marked called only from a Zoho summary that, read under the current rules, shows no real call (e.g. only a missed
      // call from the lead) goes back to the queue. Only with a good read of current-rule summaries. One marked from a booked or cancelled call
      // stays as stored (core/booked-call.ts, neverReallyCalled): un-marking it could hand it to someone.
      if (factsOk && callsCurrent && zohoOnlyQueueCall(a) && f?.zohoCalls?.missed && !f.zohoCalls.booked?.length && !zohoCallFor(a, f.zohoCalls)) {
        delete a.firstCallAt; a.calls = [];
        a.log.push(ev(deps, { kind: "manager_queue", detail: "Back in the queue: the Zoho call was not a call made (missed call or no call)" }));
        backInQueue++;
      }
      // Called (logged in Zoho) since the lead came in: the call counts, timers stop and the lead is never moved for "no call".
      const call = a.firstCallAt || a.test ? null : zohoCallFor(a, f?.zohoCalls); // a test lead's calls come from the dialer (an old test's Zoho call must not count)
      if (call) {
        if (!a.rep) calledInQueue++;
        markCalledInZoho(deps, await callerOf(), a, call);
      }
      if (closedInCrmIds.has(a.leadId)) { a.closed = true; a.closedReason = "crm"; a.log.push(ev(deps, { kind: "tier_change", detail: closedInCrmIds.get(a.leadId)! })); acts.push(sys(a, "allocation.close", `Took lead out of the queue: ${closedInCrmIds.get(a.leadId)}`, { reason: "crm" })); continue; }
      if (a.test) continue; // a test lead: only a Zoho close (above) ends it, research and tier never move it
      if (!states.has(a.leadId)) continue;
      const g = states.get(a.leadId)?.gate;
      if (g?.outcome !== "pass") { a.closed = true; a.closedReason = "not_ready"; a.log.push(ev(deps, { kind: "tier_change", detail: "no longer Ready", ...(g?.reasons?.length ? { reason: g.reasons.join(", ") } : {}) })); acts.push(sys(a, "allocation.close", "Took lead out of the queue: no longer Ready", { reason: "not_ready", ...(g?.reasons?.length ? { held: g.reasons } : {}) })); continue; }
      if (states.get(a.leadId)?.status === "skipped") a.formOnly = true; else delete a.formOnly;
      const tier = tierOfPriority(g.priority ?? null) as Tier | null;
      if (tier && tier !== a.tier) applyTier(deps, pcfg, all, a, tier, g.tierReason, q, acts, keeps);
    }
    const counts = openCounts(Object.values(all));
    const loads = repLoads(Object.values(all), now);
    const att = await attendanceNow(deps, lockedCfg, all);
    const on = att?.mode === "on" ? att : null;
    const trials: TrialRow[] = [];
    /** Managers hear once per hand-out that its holder is away and it was not called. */
    const tellAway = (a: Assignment, tail: string) => {
      if (a.awayTold === a.assignedAt) return;
      a.awayTold = a.assignedAt;
      q.push({ repKey: null, about: a.rep, leadId: a.leadId, msg: `${a.leadName} (Tier ${a.tier}) is with ${repName(cfg, a.rep)}, who is not checked in. ${tail}`, group: `away:${a.rep}`, many: (n) => `${n} uncalled leads are with ${repName(cfg, a.rep)}, who is not checked in.` });
    };
    /** A lead that is one person's (their CRM lead, a stand-in's, someone who follows the CRM): an absence never moves it. */
    const pinned = (a: Assignment) => {
      const last = [...a.log].reverse().find((e) => e.kind === "assigned" || e.kind === "reassigned" || e.kind === "override" || e.kind === "manager_queue");
      return !!last?.via || last?.reason === KEPT_OWNER || !!cfg.reps.find((x) => x.key === a.rep)?.crmLeadsOnly || !!cfg.rows.find((x) => x.id === a.rowId)?.keepCrmOwner;
    };
    for (const a of Object.values(all)) {
      // Called (or closed) right after the holder came back, before a sweep saw them back: the first-call deadline still moves on by their absence.
      if (a.awaySince && !isOpen(a)) {
        if (a.firstCallAt && a.awaySince >= a.assignedAt) shiftTimer(a, officeMinutes(Date.parse(a.awaySince), Date.parse(a.firstCallAt), cfg.workHours), cfg.workHours);
        delete a.awaySince;
      }
      // No reminders or moves for a test lead, or a lead whose timer is not running (timers paused, held from before a resume, or its department's timers off).
      if (a.test) continue;
      // An outcome is recorded (connected, callback, no answer...): the lead was worked, so it is never moved for "no call",
      // even when no call was logged for it.
      // (Only an outcome from this hand-out: an older holder's outcome does not stop the new holder's timer.)
      if (a.outcome && a.log.some((e) => e.kind === "outcome" && e.at >= a.assignedAt)) continue;
      // Not running now (timers paused, holder out of a timed department for a moment, a CRM read failed): the timer waits. An armed
      // timer is kept (isArmed ties it to this hand-out), so a short board edit or outage never drops it.
      if (!timerRuns(a, lockedCfg, deptOf)) {
        // A lead that never moves (LinkedIn, a department without timers): it stays with its holder; the managers hear when they are not in.
        if (on && isOpen(a) && a.assignedAt >= on.from && on.away.has(a.rep!)) {
          if (!a.awaySince || a.awaySince < a.assignedAt) a.awaySince = now.toISOString();
          if (officeMinutes(Date.parse(a.awaySince), now.getTime(), cfg.workHours) >= GONE_MIN) tellAway(a, "It stays with them.");
        } else if (a.awaySince && !on?.unsure.has(a.rep!)) delete a.awaySince;
        continue;
      }
      // Department timers: the first time this lead's timer runs, it starts fresh from now (a full timer, no instant reminder or move).
      if (lockedCfg.timersPaused && !isArmed(a)) {
        if (!isOpen(a)) continue;
        // Only a lead given out just now is new to the department. One its holder already had (they joined the department later, or an
        // old-lead move kept its time) gets no timer until it changes hands: never a backlog of reminders and moves at once.
        if (now.getTime() - Date.parse(a.assignedAt) > ARM_WINDOW_MS) {
          a.timerSkip = a.assignedAt;
          deps.log.info({ leadId: a.leadId, rep: a.rep, assignedAt: a.assignedAt }, "allocation: department timer not started (lead was already held); none until it changes hands");
          continue;
        }
        const r = cfg.rows.find((x) => x.id === a.rowId) ?? null;
        const sameDay = a.slaDueAt === a.reassignAt;
        Object.assign(a, timers(r && sameDay ? { ...r, firstCallMin: 0, reassignMin: 0 } : r, now, cfg.workHours)); a.warned = {};
        a.timerArmed = now.toISOString();
        continue;
      }
      // Attendance: while the holder is away (lunch, a break) the timer waits; back again, it goes on from where it was. Away too long: the lead moves.
      let gone = false;
      if (a.awaySince && a.awaySince < a.assignedAt) delete a.awaySince;
      if (on && isOpen(a) && on.away.has(a.rep!)) {
        a.awaySince ??= now.toISOString();
        if (officeMinutes(Date.parse(a.awaySince), now.getTime(), cfg.workHours) < GONE_MIN) continue;
        if (on.phase === "before" || on.phase === "after") continue; // moved in office hours only
        if (pinned(a)) { tellAway(a, "It stays with them."); continue; }
        gone = true;
      } else if (a.awaySince && on?.unsure.has(a.rep!)) continue; // no fresh answer yet (night, Zoho People down for a moment): not taken as back
      else if (a.awaySince) { shiftTimer(a, officeMinutes(Date.parse(a.awaySince), now.getTime(), cfg.workHours), cfg.workHours); delete a.awaySince; }
      const act = gone ? "reassign" : slaAction(a, now, cfg.workHours, null);
      if (act === "warn_rep") { a.warned.rep = true; a.log.push(ev(deps, { kind: "warn_rep", rep: a.rep! })); acts.push(sys(a, "allocation.warn", `Reminded ${repName(cfg, a.rep)} to call this lead`, { rep: a.rep, tier: a.tier })); q.push({ repKey: a.rep, leadId: a.leadId, msg: `Reminder: call ${a.leadName} (Tier ${a.tier}) now. Reassigned at ${new Date(a.reassignAt).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" })} IST.`, group: "remind", many: (n) => `Reminder: ${n} leads still need a call. Open your queue; they move on at ${new Date(a.reassignAt).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" })} IST.` }); out.warned++; }
      else if (act === "warn_manager") { a.warned.manager = true; a.log.push(ev(deps, { kind: "warn_manager", rep: a.rep! })); acts.push(sys(a, "allocation.warn", `Warned managers: ${repName(cfg, a.rep)} has not called this lead`, { rep: a.rep, tier: a.tier })); q.push({ repKey: null, about: a.rep, leadId: a.leadId, msg: `At risk: ${repName(cfg, a.rep)} has not called ${a.leadName} (Tier ${a.tier}).`, group: `atrisk:${a.rep}`, many: (n) => `At risk: ${repName(cfg, a.rep)} has not called ${n} leads.` }); out.warned++; }
      else if (act === "reassign") {
        const missed = a.rep!;
        const baseRow = cfg.rows.find((r) => r.id === a.rowId) ?? null;
        // Department timers (company-wide paused): the lead moves only to someone in a department of the missed rep whose timers are on,
        // so it keeps a running timer; nobody there = manager queue. Company-wide timers: the row as it is.
        const timedDepts = lockedCfg.timersPaused ? deptOf(missed).filter((d) => lockedCfg.deptTimers?.[d]) : [];
        const inTimed = (k: string) => deptOf(k).some((d) => timedDepts.includes(d));
        const row = baseRow && timedDepts.length ? { ...baseRow, reps: baseRow.reps.filter(inTimed), ...(baseRow.overflow ? { overflow: baseRow.overflow.filter(inTimed) } : {}) } : baseRow;
        const without = [...a.missedBy, missed];
        const choose = (away?: ReadonlySet<string>): LeadPick => row ? pickRep({ ...pcfg, rows: cfg.rows, ...(away ? { away } : {}) }, { ...row, roundRobin: false }, a.tier, counts, without, loads) : { rep: null, skipped: [] };
        const pick = choose(on?.away);
        // Nobody else is at work (or the holder is only away and nobody else may take it): it stays, nobody is marked as having missed it.
        if (on && !pick.rep && (gone || choose().rep)) {
          if (gone) tellAway(a, "Nobody else in the row is at work, so it stays there for now.");
          else if (a.stayTold !== a.assignedAt) {
            a.stayTold = a.assignedAt;
            q.push({ repKey: null, about: missed, leadId: a.leadId, msg: `${a.leadName} (Tier ${a.tier}) was not called by ${repName(cfg, missed)} in time. Nobody else in the row is at work, so it stays there for now.`, group: `stay:${missed}`, many: (n) => `${n} leads were not called by ${repName(cfg, missed)} in time. Nobody else in their rows is at work, so they stay there for now.` });
          }
          continue;
        }
        if (att?.mode === "trial") { const w = choose(att.away); trials.push(trialRow(deps, a, pick.rep, w.rep || !pick.rep ? { pick: w } : { hold: "nobody else at work" })); }
        if (!gone) { a.missedBy.push(missed); a.log.push(ev(deps, { kind: "miss", rep: missed })); }
        delete a.awaySince;
        if (!fromOwnerReset(a)) counts[missed] && counts[missed]![a.tier]--; // a reset lead was never in the limit count
        if (pick.rep) addLoad(loads, pick.rep, row?.id ?? null, pick.via);
        a.rep = pick.rep; delete a.zohoOwnerSynced; a.assignedAt = now.toISOString(); Object.assign(a, timers(row, now, cfg.workHours)); a.warned = {};
        if (timedDepts.length) a.timerArmed = now.toISOString(); // moved inside the timed department with a fresh timer: still armed
        a.log.push(ev(deps, { kind: pick.rep ? "reassigned" : "manager_queue", ...(pick.rep ? { rep: pick.rep } : {}), ...(row ? { rowId: row.id } : {}), ...viaOf(pick), skipped: pick.skipped, reason: gone ? `${repName(cfg, missed)} not at work` : `no call by ${repName(cfg, missed)}` }));
        const mins = row?.reassignMin;
        acts.push(pick.rep
          ? sys(a, "allocation.reassign", `Moved lead to ${repName(cfg, pick.rep)} (${gone ? `${repName(cfg, missed)} is not at work` : mins ? `not called within ${mins} min` : "not called the same day"})`, { from: missed, to: pick.rep, row: row?.id ?? null, tier: a.tier })
          : sys(a, "allocation.queue", `Lead sent to manager queue: nobody left in the row after ${repName(cfg, missed)} missed it`, { from: missed, row: row?.id ?? null, tier: a.tier, skipped: pick.skipped }));
        if (pick.rep) { (counts[pick.rep] ??= { A: 0, B: 0, C: 0 })[a.tier]++; q.push({ repKey: pick.rep, leadId: a.leadId, msg: `Reassigned to you: ${a.leadName} (Tier ${a.tier}). Call now.`, group: "moved", many: (n) => `${n} leads were reassigned to you. Open your queue and call now.` }); }
        else q.push({ repKey: null, about: missed, leadId: a.leadId, msg: `${a.leadName} (Tier ${a.tier}): nobody left in the row after ${repName(cfg, missed)} missed it. Assign it in Allocation.`, group: "queue", many: (n) => `${n} leads have nobody left in their row. Open Allocation and give them out.` });
        out.reassigned++;
      }
    }
    await addTrial(deps, trials);
    if (JSON.stringify(all) !== before) await saveAll(deps, all); // unchanged: no rewrite of the whole blob. Saved before anything is sent: a crash mid-notify never repeats the reminders
  });
  took("locked");
  if (backInQueue) deps.log.info({ backInQueue }, "allocation: leads wrongly marked called from Zoho are back in the manager queue");
  if (calledInQueue) deps.log.info({ calledInQueue }, "allocation: leads in the manager queue that were already called in Zoho are off the queue");
  logActs(deps, acts);
  await flush(deps, cfg, groupNotes(q));
  const sync = await zohoOwnerSyncPass(deps).catch((err) => { deps.log.warn({ err: String(err) }, "allocation: Zoho owner sync pass failed"); return null; });
  if (sync?.written || sync?.failed) deps.log.info(sync, "allocation: Zoho owner sync");
  took("ownerSync");
  if (Object.values(steps).reduce((x, y) => x + y, 0) > 10_000) deps.log.info({ steps, fresh: fresh.length, open: openIds.length }, "allocation: a slow run (ms per step)");
  return out;
}

/**
 * Give a lead straight to a tester, for a dialer test (ops admins only): no research gate, row or timers; kept out of reminders, moves,
 * tier changes, old-lead moves and reports. The lead must be open in the CRM and have no open assignment. Ends with a closing outcome
 * (not_fit / wrong_number) or when closed in the CRM.
 */
export async function assignTestLead(deps: Deps, leadId: string, rep: string, by: string): Promise<Assignment> {
  if (!/^\w+$/.test(leadId)) throw Object.assign(new Error("invalid_lead_id"), { status: 400 });
  const lead = await deps.crm.getLead(leadId);
  if (!lead) throw Object.assign(new Error("not_found"), { status: 404 });
  if (closedInCrm(deps, lead)) throw Object.assign(new Error("closed_in_crm"), { status: 409 }); // Junk / Lost / converted: the sweep would close it at once
  let cfgOut: AllocConfig | null = null;
  const result = await locked(deps, async () => {
    const [cfg, all] = await Promise.all([loadConfig(deps), loadAll(deps)]);
    if (!cfg.reps.some((r) => r.key === rep)) throw Object.assign(new Error("unknown_rep"), { status: 400 });
    const cur = all[leadId];
    if (cur && !cur.closed && !cur.test) throw Object.assign(new Error("already_assigned"), { status: 409 });
    const now = deps.clock.now();
    const far = new Date(now.getTime() + 3650 * 86_400_000).toISOString(); // never due: the sweep skips test leads anyway
    const a: Assignment = {
      leadId, leadName: [lead.firstName, lead.lastName].filter(Boolean).join(" "), ...(lead.company ? { company: lead.company } : {}),
      tier: "C", tierReason: "Test lead", leadType: "other", rowId: null, rep, test: true,
      assignedAt: now.toISOString(), slaStartAt: now.toISOString(), slaDueAt: far, reassignAt: far, missedBy: [], warned: {}, overrides: 0, calls: [],
      log: [...(cur?.log ?? []), ev(deps, { kind: "override", rep, by, reason: "Test lead", detail: `test lead → ${repName(cfg, rep)}` })],
    };
    all[leadId] = a;
    await saveAll(deps, all);
    cfgOut = cfg;
    return a;
  });
  if (cfgOut) await flush(deps, cfgOut, [{ repKey: rep, leadId, msg: `Test lead assigned to you by ${by}: ${result.leadName}.` }]);
  return result;
}

/**
 * The rep holding a lead passes it on (a dialer: the number already belongs to another rep there, so two reps never chase one person).
 * `to` is a rep key or email. Only an open lead held by `from` (null = a manager, any holder) moves; the new rep gets fresh timers
 * when nobody has called yet. Logged as an override with the reason, so managers see it.
 */
export async function handOverLead(deps: Deps, leadId: string, to: string, from: string | null, by: string, reason: string, viaKey = false): Promise<Assignment> {
  let note: Note | null = null;
  let cfgOut: AllocConfig | null = null;
  const result = await locked(deps, async () => {
    const [cfg, all] = await Promise.all([loadConfig(deps), loadAll(deps)]);
    const a = all[leadId];
    if (!a) throw Object.assign(new Error("not_assigned"), { status: 404 });
    const t = to.trim().toLowerCase();
    const rep = cfg.reps.find((r) => r.key === to || (!!t && r.email?.toLowerCase() === t));
    if (!rep) throw Object.assign(new Error("unknown_rep"), { status: 400 });
    if (a.rep === rep.key && !a.closed) return a; // already there (a retried call): nothing changes
    if (from !== null && a.rep !== from) throw Object.assign(new Error("not_your_lead"), { status: 403 });
    if (a.closed) throw Object.assign(new Error("closed"), { status: 409 });
    // A manager moved this lead to its holder in one go: another app (the dialer, which keeps its own owner per number) cannot hand it back.
    const placed = [...a.log].reverse().find((e) => e.kind === "assigned" || e.kind === "reassigned" || e.kind === "override" || e.kind === "manager_queue");
    // Another app never takes a protected person's lead away.
    if (viaKey && a.rep && (await protectedReps(deps, cfg)).has(a.rep)) throw Object.assign(new Error("protected_lead"), { status: 409 });
    if (viaKey && placed?.reason === BULK_MOVE_REASON) throw Object.assign(new Error("moved_by_manager"), { status: 409 });
    // A rep passes on only a lead nobody has called yet (a manager uses the override for the rest): the call and its outcome stay with who made it.
    if (from !== null && (a.firstCallAt || a.outcomePending)) throw Object.assign(new Error("already_called"), { status: 409 });
    const now = deps.clock.now();
    const row = cfg.rows.find((r) => r.id === a.rowId) ?? null;
    a.log.push(ev(deps, { kind: "override", rep: rep.key, by, reason, detail: `${repName(cfg, a.rep)} → ${repName(cfg, rep.key)}` }));
    a.rep = rep.key; delete a.zohoOwnerSynced; a.overrides++; a.assignedAt = now.toISOString(); a.warned = {};
    if (!a.firstCallAt) Object.assign(a, timers(row, now, cfg.workHours));
    await saveAll(deps, all);
    cfgOut = cfg;
    note = { repKey: rep.key, leadId, msg: `Passed to you: ${a.leadName}${a.company ? `, ${a.company}` : ""} (Tier ${a.tier}). ${reason}` };
    return a;
  });
  if (cfgOut && note) await flush(deps, cfgOut, [note]);
  return result;
}

/**
 * Pause or resume every lead's call timer. Paused: no reminders or moves (new leads are still given out). Resuming restarts the timers of every
 * open lead nobody has called yet from now, in working hours, so nobody is warned or moved for the paused time. Returns the leads restarted.
 */
export async function setTimersPaused(deps: Deps, paused: boolean, by: string, opts: { newOnly?: boolean } = {}): Promise<{ paused: boolean; at: string | null; restarted: number; withoutTimer: number }> {
  return locked(deps, async () => {
    const cfg = await loadConfig(deps);
    const now = deps.clock.now();
    if (paused) {
      if (!cfg.timersPaused) { cfg.timersPaused = { at: now.toISOString(), by }; await saveConfig(deps, cfg); }
      return { paused: true, at: cfg.timersPaused.at, restarted: 0, withoutTimer: 0 };
    }
    let restarted = 0;
    if (cfg.timersPaused && opts.newOnly) {
      // New leads only: every lead someone already holds keeps no timer (no reminder, never moved) until it changes hands.
      const all = await loadAll(deps);
      const withoutTimer = Object.values(all).filter((a) => !a.closed && !a.firstCallAt && !a.test && !!a.rep).length;
      cfg.timersFrom = now.toISOString();
      delete cfg.timersPaused;
      delete cfg.deptTimers; // company-wide now: the department switches no longer apply
      await saveConfig(deps, cfg);
      return { paused: false, at: null, restarted: 0, withoutTimer };
    }
    if (cfg.timersPaused) {
      delete cfg.timersFrom;
      const all = await loadAll(deps);
      for (const a of Object.values(all)) {
        if (a.closed || a.firstCallAt || a.test || !a.rep) continue;
        const row = cfg.rows.find((r) => r.id === a.rowId) ?? null;
        // A same-day lead (handed out from the queue, a callback, a row with no minutes) stays same-day: the row's minutes would move it within the hour.
        const sameDay = a.slaDueAt === a.reassignAt;
        Object.assign(a, timers(row && sameDay ? { ...row, firstCallMin: 0, reassignMin: 0 } : row, now, cfg.workHours)); delete a.awaySince; a.warned = {};
        a.log.push(ev(deps, { kind: "tier_change", detail: "Call timer restarted (timers resumed)", by }));
        restarted++;
      }
      await saveAll(deps, all);
      delete cfg.timersPaused;
      delete cfg.deptTimers;
      await saveConfig(deps, cfg);
    }
    return { paused: false, at: null, restarted, withoutTimer: 0 };
  });
}

/** Rep key -> department ids, for department call timers. No lookup at all while no department's timers are on. */
export async function deptOfRepFor(deps: Deps, cfg: AllocConfig): Promise<DeptOfRep> {
  const keeps = await protectedReps(deps, cfg);
  const of: DeptOfRep = !cfg.timersPaused || !Object.keys(cfg.deptTimers ?? {}).length ? () => [] : await repDepartments(deps, cfg);
  return Object.assign((k: string | null | undefined) => of(k), { keeps });
}
let lastProtected: { depts: string; keys: string[] } | null = null;
/**
 * People whose leads stay with them: everyone in a department left out of the owner sync (CFO 2) and everyone who follows the CRM
 * (crmLeadsOnly: Vidhi for IPR ads, Debesh). Their leads run no timer, are never moved by Sales OS or another app, and their name in
 * the CRM is never replaced. A signed-in manager can still move a lead. Departments unreadable: the last known people; none known: everyone
 * (nothing moves until it can be told).
 */
export async function protectedReps(deps: Deps, cfg: AllocConfig): Promise<Set<string>> {
  const out = new Set(cfg.reps.filter((r) => r.crmLeadsOnly).map((r) => r.key));
  const skip = cfg.zohoOwnerSyncSkipDepts ?? [];
  if (!skip.length) return out;
  const depts = [...skip].sort().join();
  try {
    const of = await ownerSyncDepts(deps, cfg);
    lastProtected = { depts, keys: cfg.reps.filter((r) => of(r.key).some((d) => skip.includes(d))).map((r) => r.key) };
  } catch (err) {
    deps.log.warn({ err: String(err) }, "allocation: departments could not be read; protected people as last known");
    if (lastProtected?.depts !== depts) return new Set(cfg.reps.map((r) => r.key));
  }
  for (const k of lastProtected!.keys) out.add(k);
  return out;
}
/** CRM users for matching reps by CRM id: cached 5 minutes; on a failed read the last good list (or none). */
const CRM_USERS_TTL = 5 * 60_000;
let crmUsersCache: { at: number; users: Awaited<ReturnType<Deps["crm"]["listUsers"]>> } | null = null;
async function crmUsersCached(deps: Deps) {
  const now = deps.clock.now().getTime();
  if (crmUsersCache && now - crmUsersCache.at < CRM_USERS_TTL) return crmUsersCache.users;
  try { crmUsersCache = { at: now, users: await deps.crm.listUsers() }; } catch { return crmUsersCache?.users ?? []; }
  return crmUsersCache.users;
}
/** Tests: forget the cached CRM users. */
export function resetRepDepartmentsCache(): void { crmUsersCache = null; lastProtected = null; }
/** Rep key -> every department they are in (by email, or by CRM user id as dept-scope does). Used by timers and department alerts. */
export async function repDepartments(deps: Deps, cfg: AllocConfig): Promise<DeptOfRep> {
  const doc = await loadDepartments(deps);
  const byEmail = new Map<string, string[]>();
  for (const d of doc.departments) for (const e of new Set([d.head, ...d.managers, ...d.members])) if (e) byEmail.set(e, [...(byEmail.get(e) ?? []), d.id]);
  if (!byEmail.size) return () => [];
  // A rep is matched by email, or by their CRM user id (their allocation email may differ from their sign-in email), as dept-scope does.
  const crmUsers = cfg.reps.some((r) => r.zohoUserId) ? await crmUsersCached(deps) : [];
  const byZohoId = new Map<string, string[]>();
  for (const u of crmUsers) { const ds = u.email ? byEmail.get(u.email.trim().toLowerCase()) : undefined; if (ds) byZohoId.set(u.id, ds); }
  const byKey = new Map<string, string[]>(cfg.reps.map((r) => [r.key, [...new Set([...(r.email ? byEmail.get(r.email.trim().toLowerCase()) ?? [] : []), ...(r.zohoUserId ? byZohoId.get(r.zohoUserId) ?? [] : [])])]]));
  return (k) => (k ? byKey.get(k) ?? [] : []);
}

/**
 * Switch call timers on or off for one department while the company-wide timers are paused. On = new leads only: leads its people
 * already hold keep no timer until they change hands. Returns the department's switches after the change.
 */
export async function setDeptTimers(deps: Deps, departmentId: string, on: boolean, by: string): Promise<Record<string, { from: string; by: string }>> {
  return locked(deps, async () => {
    const cfg = await loadConfig(deps);
    if (!cfg.timersPaused) throw Object.assign(new Error("timers_running"), { status: 409 });
    const next = { ...(cfg.deptTimers ?? {}) };
    if (on) next[departmentId] ??= { from: deps.clock.now().toISOString(), by };
    else delete next[departmentId];
    if (Object.keys(next).length) cfg.deptTimers = next; else delete cfg.deptTimers;
    await saveConfig(deps, cfg);
    return next;
  });
}

/** Switch Zoho owner sync on (from now: only leads given out from now on) or off. */
export async function setZohoOwnerSync(deps: Deps, on: boolean, by: string, from?: string): Promise<AllocConfig["zohoOwnerSync"] | null> {
  return locked(deps, async () => {
    const cfg = await loadConfig(deps);
    if (on && from) cfg.zohoOwnerSync = { from, by }; // an earlier start (e.g. today's office open): leads first given out since then sync too
    else if (on) cfg.zohoOwnerSync ??= { from: deps.clock.now().toISOString(), by };
    else delete cfg.zohoOwnerSync;
    await saveConfig(deps, cfg);
    return cfg.zohoOwnerSync ?? null;
  });
}

/**
 * May this lead's Zoho owner be written? Sync on; the lead was FIRST given out (its first log entry) at or after the switch-on, and
 * this hand-out too; open, not a test; its call timer runs (department mode: armed). A lead held from before (a past lead) never
 * qualifies, even when a manager moves it, hands it out from the queue or resets it after the switch-on.
 */
export function ownerSyncEligible(a: Assignment, cfg: AllocConfig, deptOf: DeptOfRep, s: { from: string }): boolean {
  // Zoho owner follows the allocation: whoever holds the lead now, when it was given to them at or after the sync start.
  // Never for a holder in a department left out of the sync.
  if (cfg.zohoOwnerSyncSkipDepts?.length && deptOf(a.rep).some((d) => cfg.zohoOwnerSyncSkipDepts!.includes(d))) return false;
  return !a.closed && !a.test && !!a.rep && a.assignedAt >= s.from;
}
/** Rep -> departments for the owner sync. Departments that cannot be read throw: no owner is written rather than a left-out department's. */
async function ownerSyncDepts(deps: Deps, cfg: AllocConfig): Promise<DeptOfRep> {
  if (!cfg.zohoOwnerSyncSkipDepts?.length) return () => [];
  if ((await loadDepartments(deps)).unreadable) throw new Error("departments_unreadable");
  // Some people are matched to their department by CRM user: without the users they would look like nobody's.
  if (cfg.reps.some((r) => r.zohoUserId) && !(await crmUsersCached(deps)).length) throw new Error("crm_users_unreadable");
  return repDepartments(deps, cfg);
}
/** Leave departments out of the Zoho owner sync (their people's leads never get the Zoho owner written). */
export async function setOwnerSyncSkipDepts(deps: Deps, ids: string[]): Promise<string[]> {
  const known = new Set((await loadDepartments(deps)).departments.map((d) => d.id));
  if (ids.some((id) => !known.has(id))) throw Object.assign(new Error("unknown_department"), { status: 400 });
  return locked(deps, async () => {
    const cfg = await loadConfig(deps);
    if (ids.length) cfg.zohoOwnerSyncSkipDepts = [...new Set(ids)]; else delete cfg.zohoOwnerSyncSkipDepts;
    await saveConfig(deps, cfg);
    return cfg.zohoOwnerSyncSkipDepts ?? [];
  });
}
const OWNER_SYNC_PER_SWEEP = 25;
const OWNER_SYNC_RETRY_MS = 30 * 60_000;
/** Leads whose owner write failed (in memory: a restart just tries them again). */
const ownerSyncFails = new Map<string, { at: number; n: number }>();
/**
 * Zoho owner sync (each sweep, when switched on): a lead given out at or after the switch-on, whose call timer runs, gets its Zoho
 * Lead Owner set to the rep holding it. Never a lead held from before (no timer, or given out earlier). At most 25 writes a sweep;
 * a failed write is tried again next sweep. Only the Owner field is written.
 */
/** Last check on the live lead before its CRM owner is written: a protected person's name is never replaced, whoever holds the lead here. */
async function mayWriteOwner(deps: Deps, cfg: AllocConfig, users: Awaited<ReturnType<typeof crmUsersCached>>, a: Assignment, zid: string): Promise<"write" | "same" | "leave"> {
  const live = await deps.crm.getLead(a.leadId);
  if (!live) return "leave";
  if (!live.ownerId) return "write";
  if (live.ownerId === zid) return "same";
  const keeps = await protectedReps(deps, cfg);
  if (!keeps.size) return "write";
  if (!users.length) return "leave"; // whose it is cannot be told
  const u = users.find((x) => x.id === live.ownerId);
  const was = repKeyFor(cfg, { ...(u?.email ? { email: u.email.trim() } : {}), zohoUserId: live.ownerId });
  if (!was || was === a.rep || !keeps.has(was)) return "write";
  deps.log.info({ leadId: a.leadId, holder: a.rep, owner: was }, "allocation: CRM owner left as it is (a protected person's lead)");
  return "leave";
}
export async function zohoOwnerSyncPass(deps: Deps): Promise<{ written: number; failed: number }> {
  const cfg = await loadConfig(deps);
  const s = cfg.zohoOwnerSync;
  if (!s || !deps.crm.writeLeadOwner) return { written: 0, failed: 0 };
  const now = deps.clock.now().getTime();
  const [all, deptOf, users] = await Promise.all([loadAll(deps), ownerSyncDepts(deps, cfg), crmUsersCached(deps)]);
  const zidOf = (key: string): string | undefined => {
    const r = cfg.reps.find((x) => x.key === key);
    if (r?.zohoUserId) return r.zohoUserId;
    const email = r?.email?.trim().toLowerCase();
    return email ? users.find((u) => u.active !== false && u.email?.trim().toLowerCase() === email)?.id : undefined;
  };
  const failKey = (leadId: string, zid: string) => `${leadId}|${zid}`; // a move to a new holder is a new try
  const due = Object.values(all)
    .filter((a) => ownerSyncEligible(a, cfg, deptOf, s))
    .map((a) => ({ a, zid: zidOf(a.rep!) }))
    .filter((x): x is { a: Assignment; zid: string } => !!x.zid && x.a.zohoOwnerSynced !== x.zid)
    // A lead that failed lately waits 30 minutes, and fewest failures go first: one lead Zoho keeps refusing never blocks the rest.
    .filter((x) => { const f = ownerSyncFails.get(failKey(x.a.leadId, x.zid)); return !f || now - f.at > OWNER_SYNC_RETRY_MS; })
    .sort((x, y) => (ownerSyncFails.get(failKey(x.a.leadId, x.zid))?.n ?? 0) - (ownerSyncFails.get(failKey(y.a.leadId, y.zid))?.n ?? 0))
    .slice(0, OWNER_SYNC_PER_SWEEP);
  const done: Array<{ leadId: string; rep: string; zid: string }> = [];
  let failed = 0;
  for (const { a, zid } of due) {
    const k = failKey(a.leadId, zid);
    try {
      const may = await mayWriteOwner(deps, cfg, users, a, zid);
      if (may === "leave") { ownerSyncFails.set(k, { at: now, n: (ownerSyncFails.get(k)?.n ?? 0) + 1 }); continue; } // looked at again in half an hour
      if (may === "same") { done.push({ leadId: a.leadId, rep: a.rep!, zid }); ownerSyncFails.delete(k); continue; } // already so in the CRM: nothing is written
      await deps.crm.writeLeadOwner(a.leadId, zid); done.push({ leadId: a.leadId, rep: a.rep!, zid }); ownerSyncFails.delete(k); }
    catch (err) {
      failed++; ownerSyncFails.set(k, { at: now, n: (ownerSyncFails.get(k)?.n ?? 0) + 1 });
      deps.log.warn({ leadId: a.leadId, err: err instanceof Error ? err.message : String(err) }, "allocation: Zoho owner sync failed (tried again later)");
      break; // Zoho slow or refusing: stop this pass so the minute sweep is never held up
    }
  }
  if (done.length) {
    await locked(deps, async () => {
      const fresh = await loadAll(deps);
      for (const d of done) {
        const x = fresh[d.leadId];
        if (!x || x.rep !== d.rep) continue; // moved meanwhile: the next sweep writes the new holder
        x.zohoOwnerSynced = d.zid; x.log.push(ev(deps, { kind: "zoho_sync", by: "owner sync", detail: d.zid }));
      }
      await saveAll(deps, fresh);
    });
  }
  return { written: done.length, failed };
}

/** What a reset to the CRM owners would do (or did). */
export interface OwnerReset {
  applied: boolean;
  /** Open leads looked at (manager queue included; test leads and closed ones left out). */
  open: number;
  unchanged: number;
  moved: number;
  /** from → to (rep names), largest first. */
  moves: Array<{ from: string; to: string; count: number }>;
  /** CRM owners who are not a Sales OS rep: their leads stay where they are. */
  notARep: Array<{ owner: string; count: number }>;
  /** Not in the copy of the CRM: left as they are. */
  notInCopy: number;
}
/**
 * Every open lead goes back to the person who owns it in the CRM (read from the copy of the CRM, never live). A lead whose owner is not a
 * Sales OS rep stays where it is (listed). Leads nobody has called get a same-day timer (end of the working day) so nobody is moved at once.
 * Logged on each lead as an override. apply=false only counts.
 */
export async function resetToCrmOwners(deps: Deps, opts: { apply: boolean; by: string; queueOnly?: boolean }): Promise<OwnerReset> {
  if (!deps.stores.leadMirror || !(await mirrorReady(deps).catch(() => false))) throw Object.assign(new Error("crm_copy_not_ready"), { status: 503 });
  const [cfg, all0, users] = await Promise.all([loadConfig(deps), loadAll(deps), deps.crm.listUsers().catch(() => [])]);
  // queueOnly: just the manager queue (nobody holds it, never called); everything else is left alone.
  const inScope = (a: Assignment) => !a.closed && !a.test && (!opts.queueOnly || (!a.rep && !a.firstCallAt));
  const ids = Object.values(all0).filter(inScope).map((a) => a.leadId);
  const owner = new Map<string, string | undefined>();
  for (let i = 0; i < ids.length; i += 50) {
    const r = await deps.stores.leadMirror.query({ ids: ids.slice(i, i + 50), limit: 50 });
    for (const l of r.items) owner.set(l.id, l.ownerId || undefined);
  }
  const userEmail = new Map(users.map((u) => [u.id, u.email?.trim().toLowerCase()]));
  const userName = new Map(users.map((u) => [u.id, u.name]));
  const repOf = (ownerId: string) => cfg.reps.find((r) => r.zohoUserId && r.zohoUserId === ownerId)
    ?? (userEmail.get(ownerId) ? cfg.reps.find((r) => r.email && r.email.trim().toLowerCase() === userEmail.get(ownerId)) : undefined);
  const keepsNow = await protectedReps(deps, cfg);
  const plan = new Map<string, string>(); // leadId -> rep key
  const notARep = new Map<string, number>();
  let notInCopy = 0, unchanged = 0;
  for (const id of ids) {
    if (!owner.has(id)) { notInCopy++; continue; }
    const o = owner.get(id);
    const rep = o ? repOf(o) : undefined;
    if (!rep) { const k = o ? userName.get(o) ?? o : "no owner"; notARep.set(k, (notARep.get(k) ?? 0) + 1); continue; }
    if (all0[id]!.rep === rep.key || (all0[id]!.rep && keepsNow.has(all0[id]!.rep!))) { unchanged++; continue; } // a protected person's lead stays
    plan.set(id, rep.key);
  }
  const moves = new Map<string, number>();
  let moved = 0;
  const count = (all: Record<string, Assignment>) => {
    moves.clear(); moved = 0;
    for (const [id, key] of plan) {
      const a = all[id];
      if (!a || !inScope(a) || a.rep === key) continue;
      const k = `${repName(cfg, a.rep)} ${repName(cfg, key)}`; moves.set(k, (moves.get(k) ?? 0) + 1); moved++;
    }
  };
  if (!opts.apply) count(all0);
  else {
    await locked(deps, async () => {
      const all = await loadAll(deps);
      count(all);
      const now = deps.clock.now();
      for (const [id, key] of plan) {
        const a = all[id];
        if (!a || !inScope(a) || a.rep === key) continue;
        const row = cfg.rows.find((r) => r.id === a.rowId) ?? null;
        a.log.push(ev(deps, { kind: "override", rep: key, by: opts.by, reason: OWNER_RESET_REASON, detail: `${repName(cfg, a.rep)} → ${repName(cfg, key)}` }));
        a.rep = key; delete a.zohoOwnerSynced; a.overrides++; a.assignedAt = now.toISOString(); a.warned = {};
        if (!a.firstCallAt) Object.assign(a, timers(row ? { ...row, firstCallMin: 0, reassignMin: 0 } : null, now, cfg.workHours));
      }
      await saveAll(deps, all);
    });
  }
  return {
    applied: opts.apply, open: ids.length, unchanged, moved,
    moves: [...moves].map(([k, n]) => { const [from, to] = k.split(" "); return { from: from!, to: to!, count: n }; }).sort((x, y) => y.count - x.count),
    notARep: [...notARep].map(([o, n]) => ({ owner: o, count: n })).sort((x, y) => y.count - x.count),
    notInCopy,
  };
}

/** Manager override (reason required). */
export async function overrideAssignment(deps: Deps, leadId: string, rep: string, by: string, reason: string): Promise<Assignment> {
  let cfgOut: AllocConfig | null = null;
  const result = await locked(deps, async () => {
    const [cfg, all] = await Promise.all([loadConfig(deps), loadAll(deps)]);
    const a = all[leadId];
    if (!a) throw Object.assign(new Error("not_assigned"), { status: 404 });
    if (!cfg.reps.some((r) => r.key === rep)) throw Object.assign(new Error("unknown_rep"), { status: 400 });
    const now = deps.clock.now();
    const row = cfg.rows.find((r) => r.id === a.rowId) ?? null;
    a.log.push(ev(deps, { kind: "override", rep, by, reason, detail: `${repName(cfg, a.rep)} → ${repName(cfg, rep)}` }));
    a.rep = rep; delete a.zohoOwnerSynced; a.overrides++; a.assignedAt = now.toISOString(); a.warned = {}; a.closed = false; delete a.closedReason;
    if (!a.firstCallAt) Object.assign(a, timers(row, now, cfg.workHours));
    await saveAll(deps, all);
    cfgOut = cfg;
    return a;
  });
  if (cfgOut) await flush(deps, cfgOut, [{ repKey: rep, leadId, msg: `Assigned to you by ${by}: ${result.leadName} (Tier ${result.tier}).` }]);
  return result;
}

/** At most this many leads are handed out from the manager queue in one go (the dialer and the people get them one by one). */
/**
 * Move the leads people hold now (not closed, test leads left out) to others, in equal shares per tier and lead type. Every move is worked
 * out from who holds what at the start, so A -> B, C and D -> A in one call never passes D's leads on. Sales OS only: the hand-out time is
 * kept, so the Zoho owner sync (leads given out since its start) and the call timers never pick these leads up; a lead that the sync
 * would write is not moved (`skipped`). Nobody is notified.
 */
/** `leadIds`: only these of the leads `from` holds (all of them when left out). */
export interface HeldMove { from: string; to: string[]; leadIds?: string[] }
export async function moveHeldLeads(deps: Deps, moves: HeldMove[], opts: { apply: boolean; by: string }) {
  return locked(deps, async () => {
    const [cfg, all] = await Promise.all([loadConfig(deps), loadAll(deps)]);
    const known = new Set(cfg.reps.map((r) => r.key));
    const froms = moves.map((m) => m.from);
    if (!moves.length || new Set(froms).size !== froms.length || moves.some((m) => !m.to.length || new Set(m.to).size !== m.to.length || m.to.includes(m.from) || [m.from, ...m.to].some((k) => !known.has(k))))
      throw Object.assign(new Error("unknown_rep"), { status: 400 });
    const plan: Array<{ a: Assignment; to: string }> = [];
    let skipped = 0;
    const s = cfg.zohoOwnerSync;
    const deptOf = await ownerSyncDepts(deps, cfg);
    for (const m of moves) {
      const only = m.leadIds ? new Set(m.leadIds) : null;
      const held = Object.values(all).filter((a) => a.rep === m.from && !a.closed && !a.test && (!only || only.has(a.leadId)));
      const free = held.filter((a) => !s || !m.to.some((k) => ownerSyncEligible({ ...a, rep: k }, cfg, deptOf, s)));
      skipped += held.length - free.length;
      free.sort((x, y) => x.tier.localeCompare(y.tier) || x.leadType.localeCompare(y.leadType) || Number(!!x.firstCallAt) - Number(!!y.firstCallAt) || x.assignedAt.localeCompare(y.assignedAt) || x.leadId.localeCompare(y.leadId));
      free.forEach((a, i) => plan.push({ a, to: m.to[i % m.to.length]! }));
    }
    const sum = new Map<string, { from: string; to: string; A: number; B: number; C: number; called: number; total: number }>();
    for (const { a, to } of plan) {
      const k = `${a.rep}|${to}`;
      const x = sum.get(k) ?? { from: a.rep!, to, A: 0, B: 0, C: 0, called: 0, total: 0 };
      x[a.tier]++; x.total++; if (a.firstCallAt) x.called++;
      sum.set(k, x);
    }
    const leads = plan.map(({ a, to }) => ({ leadId: a.leadId, ...(a.leadName ? { leadName: a.leadName } : {}), from: a.rep!, to }));
    if (opts.apply && plan.length) {
      for (const { a, to } of plan) {
        a.log.push(ev(deps, { kind: "override", rep: to, by: opts.by, reason: BULK_MOVE_REASON, detail: `${repName(cfg, a.rep)} → ${repName(cfg, to)}` }));
        a.rep = to; delete a.zohoOwnerSynced; a.overrides++; a.warned = {}; delete a.awaySince; delete a.awayTold; delete a.stayTold;
      }
      await saveAll(deps, all);
    }
    return { applied: opts.apply, moved: plan.length, skipped, moves: [...sum.values()], leads };
  });
}

export const HAND_OUT_MAX = 300;
export interface QueueHandOut {
  applied: boolean;
  /** The copy of Zoho was read, so calls logged in Zoho are known. false = nothing is given out (a lead a person already called would be handed out again). */
  callsChecked: boolean;
  /** In the manager queue and not called. */
  waiting: number;
  /** Already called in Zoho: nobody needs to call them, they leave the queue. */
  alreadyCalled: number;
  /** Given to people (preview: would be). */
  handedOut: number;
  /** Still in the queue afterwards: nobody free in their row (limits, daily caps, leave), or past the per-go maximum. */
  stillWaiting: number;
  /** Stopped at the per-go maximum: another go hands out more. */
  capped: boolean;
  max: number;
  byRep: Array<{ rep: string; name: string; A: number; B: number; C: number; total: number }>;
  /** Which lead went to whom (applied only; for the activity log). */
  leads: Array<{ leadId: string; leadName?: string; rep: string }>;
}
const inQueue = (a: Assignment) => !a.rep && !a.closed && !a.firstCallAt;

/**
 * Manager hands out the manager queue (Sales OS only: no Zoho owner is written). preview = apply false: the same pick, nothing saved.
 *  - A lead already called in Zoho (read from the copy of Zoho) is not handed out: it leaves the queue as called.
 *  - Tier A first, newest first. The usual rules pick the person (the row's people, fewest leads this month, open limits, daily caps,
 *    leave / meeting), except that earlier misses are ignored: those were mostly calls Sales OS could not see.
 *  - The call timer is the same-day one (due at the end of the working day), not the 60-minute move that would send an old
 *    backlog straight back to the queue.
 *  - One message per person, not one per lead.
 */
export async function handOutQueue(deps: Deps, opts: { apply: boolean; by: string }): Promise<QueueHandOut> {
  const ids = Object.values(await loadAll(deps)).filter(inQueue).map((a) => a.leadId);
  const { facts, ok, callsCurrent } = await copyFactsFor(deps, ids);
  // Without the copy of Zoho (off, still loading, or the read failed) every lead looks uncalled: that is exactly what must not be handed out.
  const callsChecked = !ids.length || (ok && callsCurrent && await mirrorReady(deps).then((r) => !!r, () => false));
  const notes: Note[] = [];
  let cfgOut: AllocConfig | null = null;
  const result = await locked(deps, async () => {
    const [cfg, all] = await Promise.all([loadConfig(deps), loadAll(deps)]);
    cfgOut = cfg;
    if (opts.apply && !cfg.enabled) throw Object.assign(new Error("allocation_off"), { status: 409 });
    const pcfg = await pickable(deps, cfg);
    let callers: Promise<CallerOf> | undefined;
    const callerOf = () => (callers ??= callerMap(deps, cfg));
    const now = deps.clock.now();
    const out: QueueHandOut = { applied: opts.apply, callsChecked, waiting: 0, alreadyCalled: 0, handedOut: 0, stillWaiting: 0, capped: false, max: HAND_OUT_MAX, byRep: [], leads: [] };
    const queue = Object.values(all).filter(inQueue);
    out.waiting = queue.length;
    if (!callsChecked && queue.length) {
      if (opts.apply) throw Object.assign(new Error("calls_unchecked"), { status: 409 });
      out.stillWaiting = out.waiting;
      return out;
    }
    let changed = false;
    const todo: Assignment[] = [];
    const keeps = await protectedReps(deps, cfg);
    for (const a of queue) {
      const f = facts.get(a.leadId);
      // A protected person's lead in the CRM is never handed out to others: the next sweep gives it to them.
      if (keeps.size && f?.ownerId) { const own = (await callerOf())(f.ownerId); if (own && keeps.has(own)) continue; }
      if (opts.apply && !a.createdAt && f?.createdAt) { a.createdAt = f.createdAt; changed = true; }
      const call = zohoCallFor({ ...a, createdAt: a.createdAt ?? f?.createdAt }, f?.zohoCalls);
      if (call) { out.alreadyCalled++; if (opts.apply) { markCalledInZoho(deps, await callerOf(), a, call); changed = true; } continue; }
      todo.push(a);
    }
    const TIER_RANK: Record<Tier, number> = { A: 0, B: 1, C: 2 };
    const came = (a: Assignment) => Date.parse(a.createdAt ?? facts.get(a.leadId)?.createdAt ?? a.assignedAt) || 0;
    todo.sort((x, y) => TIER_RANK[x.tier] - TIER_RANK[y.tier] || came(y) - came(x));
    const counts = openCounts(Object.values(all));
    const loads = repLoads(Object.values(all), now);
    const per = new Map<string, { A: number; B: number; C: number; total: number; first: string }>();
    for (const a of todo) {
      if (out.handedOut >= HAND_OUT_MAX) { out.capped = true; break; }
      const row = cfg.rows.find((r) => r.id === a.rowId) ?? rowFor(cfg, a.tier, a.leadType);
      const pick: ReturnType<typeof pickRep> = row ? pickRep({ ...pcfg, rows: cfg.rows }, { ...row, roundRobin: false }, a.tier, counts, [], loads) : { rep: null, skipped: [] };
      if (!pick.rep || !row) continue;
      (counts[pick.rep] ??= { A: 0, B: 0, C: 0 })[a.tier]++;
      addLoad(loads, pick.rep, row.id, pick.via);
      out.handedOut++;
      const p = per.get(pick.rep) ?? { A: 0, B: 0, C: 0, total: 0, first: a.leadId };
      p[a.tier]++; p.total++; per.set(pick.rep, p);
      if (!opts.apply) continue;
      a.log.push(ev(deps, { kind: "assigned", rep: pick.rep, rowId: row.id, by: opts.by, reason: "Handed out from the manager queue", ...viaOf(pick), skipped: pick.skipped }));
      a.rowId = row.id; a.rep = pick.rep; delete a.zohoOwnerSynced; a.assignedAt = now.toISOString(); a.warned = {};
      Object.assign(a, timers({ ...row, firstCallMin: 0, reassignMin: 0 }, now, cfg.workHours));
      out.leads.push({ leadId: a.leadId, ...(a.leadName ? { leadName: a.leadName } : {}), rep: pick.rep });
      changed = true;
    }
    out.stillWaiting = out.waiting - out.alreadyCalled - out.handedOut;
    out.byRep = [...per.entries()].map(([rep, p]) => ({ rep, name: repName(cfg, rep), A: p.A, B: p.B, C: p.C, total: p.total })).sort((x, y) => y.total - x.total || x.name.localeCompare(y.name));
    if (opts.apply) {
      if (changed) await saveAll(deps, all);
      for (const r of out.byRep) notes.push({ repKey: r.rep, leadId: per.get(r.rep)!.first, msg: `${r.total} older leads handed to you from the manager queue (${(["A", "B", "C"] as const).filter((t) => r[t]).map((t) => `Tier ${t}: ${r[t]}`).join(", ")}). Open your queue and call Tier A first.`, due: { a: all[per.get(r.rep)!.first]!, text: " Due by the end of the working day." } });
    }
    return out;
  });
  if (opts.apply && cfgOut && notes.length) await flush(deps, cfgOut, notes);
  return result;
}

/** The rep's own key from the signed-in user (email, then Zoho user id). */
export function repKeyFor(cfg: AllocConfig, u: { email?: string; zohoUserId?: string; name?: string }): string | null {
  const email = u.email?.toLowerCase();
  const r = cfg.reps.find((x) => (email && x.email?.toLowerCase() === email) || (u.zohoUserId && x.zohoUserId === u.zohoUserId));
  return r?.key ?? null;
}

/** A rep starts a call from the console. Refused while another call still needs its outcome. */
export async function startCall(deps: Deps, leadId: string, rep: string | null): Promise<{ status: "ok" | "outcome_pending" | "no_phone"; pendingLeadId?: string; dialUrl: string | null; callId?: string }> {
  const lead = await deps.crm.getLead(leadId).catch(() => null);
  const phone = normalizeDialNumber(lead?.phone);
  return locked(deps, async () => {
    const all = await loadAll(deps);
    if (rep) {
      const pending = Object.values(all).find((x) => x.rep === rep && x.outcomePending && !x.closed && x.leadId !== leadId);
      if (pending) return { status: "outcome_pending" as const, pendingLeadId: pending.leadId, dialUrl: null };
    }
    if (!phone) return { status: "no_phone" as const, dialUrl: null }; // nothing to dial: no call logged, SLA timer and outcome prompt untouched
    const a = all[leadId];
    const callId = randomUUID();
    if (a) {
      a.calls.push({ id: callId, at: nowIso(deps), ...(rep ? { rep } : {}), source: "console" });
      a.firstCallAt ??= nowIso(deps);
      a.outcomePending = true;
      a.log.push(ev(deps, { kind: "call", ...(rep ? { rep } : {}), detail: "click-to-call" }));
      await saveAll(deps, all);
    }
    const tpl = deps.env.DIALER_CLICK_TO_CALL_URL;
    const dialUrl = tpl ? tpl.replace("{phone}", encodeURIComponent(phone)).replace("{rep}", encodeURIComponent(rep ?? "")).replace("{lead}", encodeURIComponent(leadId)).replace("{callId}", encodeURIComponent(callId)) : `tel:${phone}`;
    return { status: "ok" as const, dialUrl, callId };
  });
}

/**
 * Call log from the dialer webhook (duration / recording). The first call stops the SLA timer.
 * With `outcome` (and `callbackAt` for a callback), the call log also sets the outcome in one step: on the call, and on the lead when this is
 * its newest call (a late log of an older call never overwrites a newer outcome). A call's outcome is set once: the same log sent again, or
 * with another outcome, changes nothing (an outcome is changed from Sales OS or the dialer's /outcome call, never by a retried call log).
 */
export async function recordDialerCall(deps: Deps, c: DialerCallLog): Promise<boolean> {
  return (await recordDialerCallDetailed(deps, c)).ok;
}
export interface DialerCallLog { leadId: string; callId: string; startedAt?: string; durationSec?: number; recordingUrl?: string; rep?: string; outcome?: CallOutcome; callbackAt?: string }
/** What happened to the call and, when the log carried an outcome, the outcome the call now has (kept: it already had a different one). */
export async function recordDialerCallDetailed(deps: Deps, c: DialerCallLog): Promise<{ ok: boolean; outcome?: CallOutcome; kept?: boolean }> {
  return locked(deps, async () => {
    const all = await loadAll(deps);
    const a = all[c.leadId];
    if (!a) return { ok: false };
    // A start time in the future (a dialer sending its local time without a zone) counts as now: it must never make this look like the newest call.
    const now = nowIso(deps);
    const at = c.startedAt && Date.parse(c.startedAt) <= Date.parse(now) ? c.startedAt : now;
    let existing = a.calls.find((x) => x.id === c.callId || x.dialerId === c.callId);
    // The dialer's own call id is not the console id: match it to the console call just placed on this lead (same rep, within 10 min) instead of counting two calls.
    if (!existing) {
      const t = Date.parse(at);
      const cand = [...a.calls].reverse().find((x) => x.source === "console" && !x.dialerId && (!c.rep || !x.rep || x.rep === c.rep) && Math.abs(t - Date.parse(x.at)) <= 10 * 60_000);
      if (cand) { cand.dialerId = c.callId; existing = cand; }
    }
    const isNew = !existing;
    // A callback without a usable time is not applied (the caller says so); the call itself is still kept.
    const wanted = c.outcome === "callback" && !(c.callbackAt && !Number.isNaN(Date.parse(c.callbackAt))) ? undefined : c.outcome;
    // A call that already has an outcome keeps it: a retried log must not undo a newer change made in Sales OS.
    const outcome = existing?.outcome ? undefined : wanted;
    if (existing) Object.assign(existing, { ...(c.durationSec !== undefined ? { durationSec: c.durationSec } : {}), ...(c.recordingUrl ? { recordingUrl: c.recordingUrl } : {}) });
    else a.calls.push({ id: c.callId, at, ...(c.rep ?? a.rep ? { rep: (c.rep ?? a.rep)! } : {}), ...(c.durationSec !== undefined ? { durationSec: c.durationSec } : {}), ...(c.recordingUrl ? { recordingUrl: c.recordingUrl } : {}), source: "dialer" });
    const call = existing ?? a.calls[a.calls.length - 1]!;
    if (!a.firstCallAt || at < a.firstCallAt) a.firstCallAt = at;
    // An update to a known call, a call on a closed lead, or a call that arrives with its outcome never re-arms the prompt.
    if (isNew && !a.closed && !outcome) a.outcomePending = true;
    if (isNew) a.log.push(ev(deps, { kind: "call", ...(c.rep ?? a.rep ? { rep: (c.rep ?? a.rep)! } : {}), detail: `dialer${c.durationSec !== undefined ? `, ${c.durationSec}s` : ""}` }));
    if (outcome) {
      call.outcome = outcome;
      const newest = a.calls.every((x) => x === call || x.at <= call.at);
      if (newest) applyOutcome(deps, a, outcome, c.rep ?? a.rep ?? "dialer", c.callbackAt, call);
    }
    await saveAll(deps, all);
    return { ok: true, ...(wanted && call.outcome ? { outcome: call.outcome, kept: call.outcome !== wanted } : {}) };
  });
}

/** Sets the lead's outcome (on `call`, default its newest call) and closes it for "not fit" / "wrong number". The caller saves; a callback needs a valid callbackAt. */
function applyOutcome(deps: Deps, a: Assignment, outcome: CallOutcome, by: string, callbackAt?: string, call?: Assignment["calls"][number]): void {
  a.outcome = outcome; a.outcomePending = false;
  const target = call ?? a.calls[a.calls.length - 1]; if (target) target.outcome = outcome;
  if (outcome === "callback") a.callbackAt = new Date(callbackAt!).toISOString(); else delete a.callbackAt;
  if (outcome === "not_fit" || outcome === "wrong_number") { a.closed = true; a.closedReason = "rep"; }
  // A rep's own "not fit" / "wrong number" changed to another outcome opens the lead again (other closes stay).
  else if (a.closed && a.closedReason === "rep") { a.closed = false; delete a.closedReason; }
  a.log.push(ev(deps, { kind: "outcome", by, detail: outcome + (a.callbackAt ? ` ${a.callbackAt}` : "") }));
}

/** A callback time must be a full date and time with its zone ("Z" or +05:30): a time without one would be read in the server's zone. */
const CALLBACK_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;
export const isCallbackTime = (x: unknown): x is string => typeof x === "string" && CALLBACK_TIME.test(x.trim()) && !Number.isNaN(Date.parse(x.trim()));

/**
 * Sets a call's outcome. Without `callId`: on the lead and its newest call. With `callId` (the Sales OS call id, or the dialer's own id it
 * sent with the call log): on that exact call, and on the lead only when that call is the lead's newest; sending it again overwrites.
 * 409 unknown_call when the lead has no such call yet (the dialer sends the call log first, then tries again).
 */
export async function setOutcome(deps: Deps, leadId: string, outcome: CallOutcome, by: string, callbackAt?: string, callId?: string): Promise<Assignment> {
  return locked(deps, async () => {
    const all = await loadAll(deps);
    const a = all[leadId];
    if (!a) throw Object.assign(new Error("not_assigned"), { status: 404 });
    if (outcome === "callback" && !isCallbackTime(callbackAt)) throw Object.assign(new Error("callback_time_required"), { status: 400 });
    const call = callId ? a.calls.find((x) => x.id === callId || x.dialerId === callId) : undefined;
    if (callId && !call) throw Object.assign(new Error("unknown_call"), { status: 409 });
    // Without a callId: the newest call by time (a late log of an older call is added at the end of the list).
    const newest = a.calls.reduce<Assignment["calls"][number] | undefined>((m, x) => (!m || x.at > m.at ? x : m), undefined);
    if (!call || call === newest || a.calls.every((x) => x === call || x.at <= call.at)) applyOutcome(deps, a, outcome, by, callbackAt, call ?? newest);
    else {
      // An earlier call: its own outcome changes, the lead keeps the outcome of its newest call.
      call.outcome = outcome;
      // A late log of this older call asked for an outcome: once the newest call has one too, nothing is waiting any more.
      if (newest?.outcome) a.outcomePending = false;
      a.log.push(ev(deps, { kind: "outcome", by, detail: `${outcome} (earlier call ${call.at})` }));
    }
    await saveAll(deps, all);
    return a;
  });
}

/**
 * Moves or clears the callback of a lead whose outcome is "callback", without logging a call (the dialer's Done / Snooze).
 * 404 not_assigned, 409 lead_closed or not_a_callback, 400 invalid_callback_time.
 */
export async function setCallback(deps: Deps, leadId: string, callbackAt: string | null, by: string): Promise<Assignment> {
  return locked(deps, async () => {
    const all = await loadAll(deps);
    const a = all[leadId];
    if (!a) throw Object.assign(new Error("not_assigned"), { status: 404 });
    if (a.closed) throw Object.assign(new Error("lead_closed"), { status: 409 });
    if (a.outcome !== "callback") throw Object.assign(new Error("not_a_callback"), { status: 409 });
    if (callbackAt === null) {
      if (a.callbackAt === undefined) return a;
      delete a.callbackAt;
      a.log.push(ev(deps, { kind: "outcome", by, detail: "callback cleared" }));
    } else {
      if (!isCallbackTime(callbackAt)) throw Object.assign(new Error("invalid_callback_time"), { status: 400 });
      const at = new Date(callbackAt).toISOString();
      if (a.callbackAt === at) return a;
      a.callbackAt = at;
      a.log.push(ev(deps, { kind: "outcome", by, detail: `callback moved to ${at}` }));
    }
    await saveAll(deps, all);
    return a;
  });
}

/** Manager-approved: write the assigned rep as Lead Owner in Zoho (the only Zoho write; overlay when read-only). */
export async function syncZohoOwner(deps: Deps, leadId: string, by: string): Promise<Assignment> {
  const [cfg, all] = await Promise.all([loadConfig(deps), loadAll(deps)]);
  const a = all[leadId];
  if (!a?.rep) throw Object.assign(new Error("not_assigned"), { status: 404 });
  let zid = cfg.reps.find((r) => r.key === a.rep)?.zohoUserId;
  if (!zid) {
    // By email only (a name match could pick a different person's Zoho user).
    const rp = cfg.reps.find((r) => r.key === a.rep);
    const users = (await deps.crm.listUsers()).filter((u) => u.active !== false);
    const m = rp?.email ? users.filter((u) => u.email?.toLowerCase() === rp.email!.toLowerCase()) : [];
    if (m.length > 1) throw Object.assign(new Error("zoho_user_ambiguous"), { status: 409 });
    zid = m[0]?.id;
  }
  if (!zid) throw Object.assign(new Error("zoho_user_not_found"), { status: 409 });
  if (deps.crm.writeLeadOwner) {
    // A real Zoho write: the same rule as the automatic sync (switched on, a lead first given out after that, with a running timer).
    // Past leads are never changed in Zoho, by hand or automatically.
    const deptOf = await ownerSyncDepts(deps, cfg);
    if (!cfg.zohoOwnerSync || !ownerSyncEligible(a, cfg, deptOf, cfg.zohoOwnerSync)) {
      throw Object.assign(new Error("not_eligible"), { status: 409 });
    }
    const may = await mayWriteOwner(deps, cfg, await crmUsersCached(deps), a, zid);
    if (may === "leave") throw Object.assign(new Error("protected_lead"), { status: 409 });
    if (may === "write") await deps.crm.writeLeadOwner(leadId, zid);
  } else await deps.crm.updateLead(leadId, { ownerId: zid } as never);
  return locked(deps, async () => {
    const fresh = await loadAll(deps);
    const x = fresh[leadId]!;
    x.zohoOwnerSynced = zid; x.log.push(ev(deps, { kind: "zoho_sync", by, detail: zid }));
    await saveAll(deps, fresh);
    return x;
  });
}

export const allocIsOpen = isOpen;

/**
 * One-off repair (21 Dec 2026): calls logged in Zoho used to be credited to whoever held the lead in Sales OS, not to the person
 * Zoho says made them. Re-credits each such call from the copy of Zoho (the caller of the lead's last Zoho call, when that is the
 * call recorded). apply=false: only report.
 */
export async function repairZohoCallers(deps: Deps, apply: boolean): Promise<{ applied: boolean; checked: number; wrong: number; fixed: number; unknown: number; samples: Array<{ leadId: string; leadName?: string; was: string | null; now: string | null }> }> {
  const ids = Object.values(await loadAll(deps)).filter((a) => a.calls.some((c) => c.source === "zoho")).map((a) => a.leadId);
  const { facts, ok, callsCurrent } = await copyFactsFor(deps, ids);
  if (!ok || !callsCurrent) throw Object.assign(new Error("calls_unchecked"), { status: 409 });
  const cfg = await loadConfig(deps);
  const callerOf = await callerMap(deps, cfg);
  return locked(deps, async () => {
    const all = await loadAll(deps);
    const out = { applied: apply, checked: 0, wrong: 0, fixed: 0, unknown: 0, samples: [] as Array<{ leadId: string; leadName?: string; was: string | null; now: string | null }> };
    for (const id of ids) {
      const a = all[id]; const zc = facts.get(id)?.zohoCalls;
      if (!a || !zc?.last) continue;
      const c = a.calls.find((x) => x.source === "zoho" && x.id === `zoho:${zc.last}`);
      if (!c) continue; // a newer Zoho call since: who made the recorded one is not known
      out.checked++;
      if (!zc.lastBy) { out.unknown++; continue; }
      const caller = callerOf(zc.lastBy);
      const right = caller;
      if ((c.rep ?? undefined) === right) continue;
      out.wrong++;
      if (out.samples.length < 30) out.samples.push({ leadId: id, ...(a.leadName ? { leadName: a.leadName } : {}), was: c.rep ?? null, now: right ?? null });
      if (!apply) continue;
      const was = c.rep;
      if (right) c.rep = right; else delete c.rep;
      const line = a.log.find((e) => e.kind === "call" && e.detail === "Call logged in Zoho" && e.rep === was);
      if (line) { if (right) line.rep = right; else delete line.rep; }
      out.fixed++;
    }
    if (apply && out.fixed) await saveAll(deps, all);
    return out;
  });
}
