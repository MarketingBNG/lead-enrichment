/**
 * Old-lead moves (core/old-leads.ts has the rules). Runs after the lead sync (not blocking it), at most every 10 minutes, only when
 * switched on in Allocation > Rules. Moves change the owner inside Sales OS only (OverlayCrm local patch): it refuses to run when Zoho
 * is writable. A move needs the receiving person's Zoho user (their Zoho id in Rules, or the same email as a Zoho user).
 *
 * Safe to run twice: one pass at a time per process, a short lease in kv across instances, and each move is saved the moment it is
 * made (merged into the latest state), so a crash or an overlapping run never moves a lead twice. One failing lead is skipped, never
 * the whole pass. Earlier moves count toward each person's month and daily load, so "fewest this month" and daily caps see them.
 */
import { randomUUID } from "node:crypto";
import type { Deps } from "../deps.js";
import type { ListedLead } from "../ports/index.js";
import { addLoad, isOpen, leadTypeOf, pickRep, repLoads, rowFor, type AllocConfig, type RepLoads, type Tier } from "../core/allocation.js";
import { bookedState, ownCalls } from "../core/booked-call.js";
import { tierOfPriority } from "../core/gate.js";
import { parseLeadForm } from "../core/lead-form.js";
import { contactActivityAt } from "../core/needs-action.js";
import { decide, rulesOf, sinceMs, type OldLeadFacts, type OldLeadRules, type OldMove, type OldRule } from "../core/old-leads.js";
import { effective, followOwnerMove, loadAll, loadConfig, pickable, protectedReps } from "./allocation.js";
import { repForOwner } from "./sales-report.js";
import { logActivity } from "./activity.js";
import { rawStatusesFor, statusGroup } from "../core/status-groups.js";

/** The rule in plain words, for the Activity log. */
const RULE_WORDS: Record<OldRule, string> = { untouched: "Untouched 24h", dead: "Dead", lost: "Lead Lost", followup: "Follow-up 90 days" };

export const OLD_STATE_KEY = "oldleads:state";
const LEASE_KEY = "oldleads:lease";
const INSTANCE = randomUUID();
const RUN_EVERY_MS = 10 * 60_000;
const LEASE_MS = 15 * 60_000;
const MOVES_PER_RUN = 25;
const TIMELINE_PER_RUN = 50;
const TIMELINE_PARALLEL = 5;
/** The status groups old-lead moves work on. The lead copy is queried with the CRM's words for each. */
const GROUPS = ["untouched", "dead", "lost", "followup"] as const;

export interface OldLeadsState {
  moves: Record<string, OldMove[]>;
  /** When a Dead / Lead Lost lead was marked (Zoho timeline), per lead; at = null: no change to that status found; readAt = when read. */
  marked: Record<string, { status: string; at: string | null; readAt?: string }>;
  /** Moves per destination rep and rule today (India day), for the daily caps. */
  day: { date: string; counts: Record<string, number> };
  /** Last India day each rep was told about moved leads (one message a day). */
  notified: Record<string, string>;
  lastRunAt?: string;
  lastError?: string;
}
type Counts = Record<OldRule, { due: number; waiting: number; checking: number; blocked: number }>;
export interface OldLeadsPreview {
  enabled: boolean;
  /** Moves need Zoho to be read-only in Sales OS (owner changes stay inside Sales OS). */
  readOnly: boolean;
  since: string;
  /** Receiving people and their Zoho user (null = not linked: nothing moves to them). */
  targets: Array<{ rep: string; name: string; zohoUserId: string | null }>;
  /** Per rule: can move now, waiting for their time, (Dead / Lost) still being checked in Zoho's history, and blocked (nobody left in
   *  the row, or the receiving person has no Zoho user). Follow-up "due" moves 5 a day. */
  counts: Counts;
  followUpPerDay: number;
  movedToday: number;
  movedTotal: number;
  /** The latest 100 moves. */
  recent: Array<OldMove & { leadId: string }>;
  lastRunAt: string | null;
  lastError: string | null;
}

const istDay = (t: number) => new Date(t + 330 * 60_000).toISOString().slice(0, 10);
const latest = (...xs: Array<string | null | undefined>) => xs.filter((x): x is string => !!x).sort().pop() ?? null;
const emptyState = (): OldLeadsState => ({ moves: {}, marked: {}, day: { date: "", counts: {} }, notified: {} });

export async function readOldState(deps: Pick<Deps, "stores">): Promise<OldLeadsState> {
  try {
    const s = JSON.parse((await deps.stores.kv.get(OLD_STATE_KEY)) ?? "{}") as Partial<OldLeadsState>;
    return { moves: s.moves ?? {}, marked: s.marked ?? {}, day: s.day ?? { date: "", counts: {} }, notified: s.notified ?? {}, ...(s.lastRunAt ? { lastRunAt: s.lastRunAt } : {}), ...(s.lastError ? { lastError: s.lastError } : {}) };
  } catch { return emptyState(); }
}
/** Read the latest state, change it, write it back (short read-modify-write, so moves saved meanwhile by another run are kept). */
async function updateState(deps: Pick<Deps, "stores">, f: (s: OldLeadsState) => void): Promise<OldLeadsState> {
  const s = await readOldState(deps);
  f(s);
  await deps.stores.kv.set(OLD_STATE_KEY, JSON.stringify(s));
  return s;
}

/** Zoho user id of a rep: set in Rules, or the Zoho user with the same email. */
function zohoIdOf(cfg: AllocConfig, users: Array<{ id: string; email?: string }>, repKey: string): string | null {
  const r = cfg.reps.find((x) => x.key === repKey);
  if (!r) return null;
  if (r.zohoUserId) return r.zohoUserId;
  const email = r.email?.trim().toLowerCase();
  return (email && users.find((u) => u.email?.trim().toLowerCase() === email)?.id) || null;
}

/** Every copied lead in the statuses the rules look at, with local owner / status changes applied. */
async function candidates(deps: Deps, sinceIso: string): Promise<ListedLead[]> {
  const store = deps.stores.leadMirror!;
  const out: ListedLead[] = [];
  for (const group of GROUPS) for (const status of rawStatusesFor(group)) {
    // Untouched: added since; Dead / Lost: changed in Zoho since (marking them changes them); Follow-up: all.
    const q = group === "untouched" ? { createdAfter: new Date(Date.parse(sinceIso) - 1000).toISOString() } : group === "followup" ? {} : { modifiedAfter: new Date(Date.parse(sinceIso) - 1000).toISOString() };
    let cursor: string | null = "0";
    while (cursor !== null) {
      const r = await store.query({ status, excludeConverted: true, order: "created_asc", limit: 2000, cursor, ...q });
      out.push(...r.items);
      cursor = r.nextCursor;
    }
  }
  const patches = await deps.crm.leadPatchSnapshot?.();
  return deps.crm.applyLeadPatches && patches?.size ? deps.crm.applyLeadPatches(out, patches) : out;
}

/** Earlier old-lead moves count toward each person's month / row / today load (leads with an allocation record are counted there). */
function addMovesToLoads(loads: RepLoads, state: OldLeadsState, hasRecord: (id: string) => boolean, now: Date) {
  const month = istDay(now.getTime()).slice(0, 7);
  for (const [leadId, ms] of Object.entries(state.moves)) {
    if (hasRecord(leadId)) continue;
    const seen = new Set<string>();
    for (const m of ms) {
      if (istDay(Date.parse(m.at)).slice(0, 7) !== month || seen.has(m.toRep)) continue;
      seen.add(m.toRep);
      loads.month[m.toRep] = (loads.month[m.toRep] ?? 0) + 1;
      if (m.rowId) (loads.byRow[m.rowId] ??= {})[m.toRep] = (loads.byRow[m.rowId]![m.toRep] ?? 0) + 1;
      if (istDay(Date.parse(m.at)) === loads.day) loads.today[m.toRep] = (loads.today[m.toRep] ?? 0) + 1;
    }
  }
}

/** When each Dead / Lost lead was marked: status log first, then the cached Zoho timeline read (re-read when the lead changed since). */
async function markedTimes(deps: Deps, leads: ListedLead[], rules: OldLeadRules, state: OldLeadsState, read: boolean, now: Date): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  const logged = new Map<string, string>();
  for (const c of await deps.stores.statusLog?.between(new Date(sinceMs(rules)).toISOString(), new Date(now.getTime() + 60_000).toISOString(), 200_000).catch(() => []) ?? []) {
    const k = `${c.leadId}|${c.to}`;
    if (!logged.has(k)) logged.set(k, c.changedAt); // newest first
  }
  const toRead: ListedLead[] = [];
  for (const l of leads) {
    const status = l.rawStatus;
    const sg = statusGroup(status);
    if (sg !== "dead" && sg !== "lost") continue;
    const log = logged.get(`${l.id}|${status}`);
    if (log) { out.set(l.id, log); continue; }
    const known = state.marked[l.id];
    const fresh = known && known.status === status && (!known.readAt || !l.modifiedAt || Date.parse(l.touchedAt ?? l.modifiedAt) <= Date.parse(known.readAt));
    if (fresh) out.set(l.id, known.at);
    else if (read && deps.crm.statusHistory && toRead.length < TIMELINE_PER_RUN) toRead.push(l);
  }
  // A few at a time; a failed read is tried again next run.
  for (let i = 0; i < toRead.length; i += TIMELINE_PARALLEL) {
    await Promise.all(toRead.slice(i, i + TIMELINE_PARALLEL).map(async (l) => {
      try {
        const h = await deps.crm.statusHistory!(l.id);
        const at = h.find((e) => e.to === l.rawStatus)?.at ?? null; // newest first: the latest time it was set to this status
        state.marked[l.id] = { status: l.rawStatus!, at, readAt: now.toISOString() };
        out.set(l.id, at);
      } catch { /* next run */ }
    }));
  }
  return out;
}

const previewCache = new WeakMap<object, { at: number; data: OldLeadsPreview }>();

/**
 * One pass. apply=false: the Rules page preview (nothing read from Zoho or changed; kept 60 s). apply=true: when switched on and Zoho
 * is read-only, reads when Dead / Lost leads were marked and makes the due moves within the caps.
 */
export async function oldLeadsPass(deps: Deps, apply: boolean): Promise<OldLeadsPreview> {
  if (!apply) {
    const hit = previewCache.get(deps.stores);
    if (hit && Date.now() - hit.at < 60_000) return hit.data;
  }
  const cfg = await loadConfig(deps);
  const rules = rulesOf(cfg.oldLeads);
  const state = await readOldState(deps);
  const now = deps.clock.now();
  const today = istDay(now.getTime());
  if (state.day.date !== today) state.day = { date: today, counts: {} };
  const users = await deps.crm.listUsers().catch(() => []);
  const readOnly = deps.crm.readOnly === true;
  const targetKeys = [...new Set([rules.closedTo, ...rules.followUpTo])];
  const targets = targetKeys.map((rep) => ({ rep, name: cfg.reps.find((r) => r.key === rep)?.name ?? rep, zohoUserId: zohoIdOf(cfg, users, rep) }));
  const zid = (rep: string) => zohoIdOf(cfg, users, rep);
  const counts: Counts = { untouched: { due: 0, waiting: 0, checking: 0, blocked: 0 }, dead: { due: 0, waiting: 0, checking: 0, blocked: 0 }, lost: { due: 0, waiting: 0, checking: 0, blocked: 0 }, followup: { due: 0, waiting: 0, checking: 0, blocked: 0 } };
  const doMoves = apply && rules.enabled && readOnly;
  let error: string | null = null;
  const movedTo = new Map<string, number>();
  if (deps.stores.leadMirror) {
    try {
      const leads = await candidates(deps, new Date(sinceMs(rules)).toISOString());
      const all = await loadAll(deps);
      const loads = repLoads(Object.values(all), now);
      addMovesToLoads(loads, state, (id) => !!all[id], now);
      const pcfg = await pickable(deps, cfg);
      const marked = await markedTimes(deps, leads, rules, state, doMoves, now);
      // Research tiers, for the Untouched row (no research = Tier C's row).
      const untouchedIds = leads.filter((l) => statusGroup(l.rawStatus) === "untouched").map((l) => l.id);
      const tierOf = new Map<string, Tier>();
      for (let i = 0; i < untouchedIds.length; i += 200) {
        for (const [id, rows] of Object.entries(await deps.stores.research.forLeads(untouchedIds.slice(i, i + 200)))) {
          const t = tierOfPriority(effective(rows)?.gate?.priority ?? null) as Tier | null;
          if (t) tierOf.set(id, t);
        }
      }
      const facts: Array<{ l: ListedLead; f: OldLeadFacts }> = [];
      const keeps = await protectedReps(deps, cfg);
      for (const l of leads) {
        // A protected person's lead (CFO 2, IPR) is never moved, nor is one they hold here.
        const ownerKey = repForOwner(cfg.reps, users, l.ownerId)?.key, holder = all[l.id]?.rep;
        if ((ownerKey && keeps.has(ownerKey)) || (holder && !all[l.id]!.closed && keeps.has(holder))) continue;
        const status = l.rawStatus ?? null;
        const sg = statusGroup(status);
        const closedStatus = sg === "dead" || sg === "lost";
        if (closedStatus && !marked.has(l.id)) { counts[sg].checking++; continue; }
        const a = all[l.id];
        const sales = ownCalls(a?.calls, !!l.zohoCalls).map((c) => c.at);
        const since = l.createdAt ? Date.parse(l.createdAt) : -Infinity;
        const zLast = l.zohoCalls?.last && Date.parse(l.zohoCalls.last) >= since ? l.zohoCalls.last : null;
        const booked = bookedState(l.zohoCalls?.booked, latest(zLast, ...sales), now);
        facts.push({ l, f: {
          id: l.id, status, createdAt: l.createdAt ?? null, markedAt: closedStatus ? marked.get(l.id) ?? null : null,
          lastContactAt: latest(contactActivityAt(l.lastActivityAt, l.zohoCalls?.changedAt), zLast, ...sales), // a call logged or edited is not contact
          called: !!zLast || sales.some((s) => Date.parse(s) >= since),
          // A call booked in the CRM for later protects the lead like a dated task does.
          followUpAt: booked && booked.state !== "missed" ? "9999-12-31" : l.followUpAt, ownerRep: repForOwner(cfg.reps, users, l.ownerId)?.key ?? null,
          allocated: !!a && !a.closed && (isOpen(a) || (!a.rep && !a.firstCallAt)), // in the manager queue: given out from there, never by an old-lead move
        } });
      }
      // Oldest first: Dead / Lost by when marked, Untouched by age, Follow-up by last contact.
      const key = (x: { f: OldLeadFacts }) => (x.f.markedAt ?? x.f.createdAt ?? x.f.lastContactAt ?? "");
      facts.sort((x, y) => key(x).localeCompare(key(y)));
      let moved = 0;
      for (const { l, f } of facts) {
        const moves = state.moves[l.id] ?? [];
        const d = decide(f, rules, moves, now, today);
        if (!d.move) { if (d.rule && d.why === "not_yet") counts[d.rule].waiting++; continue; }
        // Who gets it; people without a Zoho user are skipped (they could never receive it).
        let toRep: string | null = d.to === "next_in_row" ? null : d.to;
        let rowId: string | undefined;
        if (d.to === "next_in_row") {
          const form = parseLeadForm(l);
          const tier: Tier = tierOf.get(l.id) ?? "C";
          const row = rowFor(cfg, tier, leadTypeOf({ tier, source: l.leadSource ?? "", services: form.services, text: `${l.servicesRequired ?? ""} ${l.description ?? ""}` }));
          const unlinked = (row?.reps ?? []).filter((k) => !zid(k));
          const exclude = [...new Set([f.ownerRep, ...moves.filter((m) => m.rule === "untouched").map((m) => m.toRep), ...unlinked].filter((x): x is string => !!x))];
          toRep = row ? pickRep(pcfg, row, tier, {}, exclude, loads).rep : null;
          rowId = row?.id;
        }
        const to = toRep ? zid(toRep) : null;
        if (!toRep || !to) { counts[d.rule].blocked++; continue; }
        counts[d.rule].due++;
        if (!doMoves || moved >= MOVES_PER_RUN) continue;
        if (d.rule === "followup" && (state.day.counts[`${toRep}|followup`] ?? 0) >= rules.followUpPerDay) continue;
        const leadName = [l.firstName, l.lastName].filter(Boolean).join(" ").trim() || l.company || undefined;
        const move: OldMove = { rule: d.rule, round: d.round, from: l.ownerId ?? null, to, toRep, at: now.toISOString(), ...(rowId ? { rowId } : {}), ...(leadName ? { leadName } : {}) };
        try {
          // Fresh check right before moving: another run may have moved it, or used up today's cap, a moment ago.
          const fresh = await readOldState(deps);
          if ((fresh.moves[l.id] ?? []).length > moves.length) continue;
          if (d.rule === "followup" && fresh.day.date === today && (fresh.day.counts[`${toRep}|followup`] ?? 0) >= rules.followUpPerDay) continue;
          await deps.crm.updateLead(l.id, { ownerId: to });
          await updateState(deps, (s) => {
            (s.moves[l.id] ??= []).push(move);
            if (s.day.date !== today) s.day = { date: today, counts: {} };
            s.day.counts[`${toRep}|${d.rule}`] = (s.day.counts[`${toRep}|${d.rule}`] ?? 0) + 1;
          });
          (state.moves[l.id] ??= []).push(move);
          state.day.counts[`${toRep}|${d.rule}`] = (state.day.counts[`${toRep}|${d.rule}`] ?? 0) + 1;
          if (rowId) addLoad(loads, toRep, rowId);
          await followOwnerMove(deps, l.id, toRep, `Old lead: ${d.rule}`).catch(() => undefined);
          movedTo.set(toRep, (movedTo.get(toRep) ?? 0) + 1);
          moved++;
          // Not awaited: logging never slows or fails a move.
          void logActivity(deps, {
            actorType: "system", actorId: "old-lead-moves", actorName: "Sales OS", action: "oldleads.move",
            label: `Moved old lead to ${cfg.reps.find((r) => r.key === toRep)?.name ?? toRep} (${RULE_WORDS[d.rule]})`,
            recordType: "lead", recordId: l.id, recordName: leadName ?? null,
            details: { rule: d.rule, round: d.round, from: f.ownerRep ?? l.ownerId ?? null, to: toRep, ...(rowId ? { row: rowId } : {}) },
          });
        } catch (err) {
          deps.log.warn({ lead: l.id, err: err instanceof Error ? err.message : String(err) }, "old leads: one lead not moved; the others go on");
        }
      }
      if (apply && moved) deps.log.info({ moved }, "old leads: moves made");
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      deps.log.error({ err: error }, "old leads: pass failed");
    }
  }
  // Save what this pass learned (marked times, last run, notifications) into the latest state; moves were saved one by one.
  const saved = apply ? await updateState(deps, (s) => {
    s.marked = { ...s.marked, ...state.marked };
    s.lastRunAt = now.toISOString();
    if (error) s.lastError = error; else delete s.lastError;
    for (const rep of movedTo.keys()) s.notified[rep] = s.notified[rep] === today ? today : `pending:${today}`;
  }) : state;
  // One message a day per person who got old leads.
  for (const [rep, n] of movedTo) {
    if (saved.notified[rep] !== `pending:${today}`) continue;
    const r = cfg.reps.find((x) => x.key === rep);
    await Promise.resolve(deps.notifier.notify(r?.email ?? r?.zohoUserId ?? rep, `Old leads moved to you today: ${n} or more (Dead / Lost / Untouched / Follow-up). See your Today page.`, `${deps.env.CONSOLE_BASE_URL}/today`)).catch(() => undefined);
    await updateState(deps, (s) => { s.notified[rep] = today; });
  }
  const final = apply ? await readOldState(deps) : state;
  const allMoves = Object.entries(final.moves).flatMap(([leadId, ms]) => ms.map((m) => ({ ...m, leadId })));
  const data: OldLeadsPreview = {
    enabled: rules.enabled, readOnly, since: rules.since, targets, counts, followUpPerDay: rules.followUpPerDay,
    movedToday: final.day.date === today ? Object.values(final.day.counts).reduce((a, b) => a + b, 0) : 0,
    movedTotal: allMoves.length,
    recent: allMoves.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 100),
    lastRunAt: final.lastRunAt ?? null, lastError: error ?? final.lastError ?? null,
  };
  if (!apply) previewCache.set(deps.stores, { at: Date.now(), data });
  return data;
}

/** One pass at a time in this process, and a lease in kv so two instances do not run together (re-read after writing). */
let running: Promise<void> | null = null;
async function withLease(deps: Deps, f: () => Promise<void>): Promise<void> {
  const now = deps.clock.now().getTime();
  const cur = JSON.parse((await deps.stores.kv.get(LEASE_KEY)) ?? "null") as { id: string; until: string } | null;
  if (cur && cur.id !== INSTANCE && Date.parse(cur.until) > now) return;
  await deps.stores.kv.set(LEASE_KEY, JSON.stringify({ id: INSTANCE, until: new Date(now + LEASE_MS).toISOString() }));
  const back = JSON.parse((await deps.stores.kv.get(LEASE_KEY)) ?? "null") as { id: string } | null;
  if (back?.id !== INSTANCE) return;
  try { await f(); }
  finally { await deps.stores.kv.set(LEASE_KEY, JSON.stringify({ id: INSTANCE, until: new Date(0).toISOString() })).catch(() => undefined); }
}

/** Called after each lead sync (not awaited by it): runs the moves at most every 10 minutes, and only when switched on. Never throws. */
export function maybeRunOldLeads(deps: Deps): Promise<void> {
  if (running) return running;
  running = (async () => {
    try {
      const cfg = await loadConfig(deps);
      if (!rulesOf(cfg.oldLeads).enabled) return;
      const s = await readOldState(deps);
      if (s.lastRunAt && deps.clock.now().getTime() - Date.parse(s.lastRunAt) < RUN_EVERY_MS) return;
      await withLease(deps, async () => { await oldLeadsPass(deps, true); });
    } catch (err) {
      deps.log.warn({ err: err instanceof Error ? err.message : String(err) }, "old leads: not run");
    } finally { running = null; }
  })();
  return running;
}
/** For tests and the "run now" button: wait for a pass that is already running. */
export const oldLeadsIdle = (): Promise<void> => running ?? Promise.resolve();

/** Run now (ops admin button): waits for a running pass, then runs one under the same lease. */
export async function runOldLeadsNow(deps: Deps): Promise<OldLeadsPreview> {
  await oldLeadsIdle();
  let out: OldLeadsPreview | null = null;
  await withLease(deps, async () => { out = await oldLeadsPass(deps, true); });
  return out ?? oldLeadsPass(deps, false);
}

/** Leads moved to this rep in the last `days` days that are still theirs (their latest move, and Zoho owner = them) - their Today page. */
export async function movedTo(deps: Deps, rep: string, days = 14): Promise<Array<OldMove & { leadId: string }>> {
  const s = await readOldState(deps);
  const from = new Date(deps.clock.now().getTime() - days * 86_400_000).toISOString();
  const mine = Object.entries(s.moves).map(([leadId, ms]) => ({ ...ms[ms.length - 1]!, leadId })).filter((m) => m.toRep === rep && m.at >= from);
  if (!mine.length || !deps.stores.leadMirror) return mine.sort((a, b) => b.at.localeCompare(a.at));
  const store = deps.stores.leadMirror;
  const owners = new Map<string, string | undefined>();
  for (let i = 0; i < mine.length; i += 500) {
    let rows = (await store.query({ ids: mine.slice(i, i + 500).map((m) => m.leadId), limit: 500 })).items;
    const patches = await deps.crm.leadPatchSnapshot?.();
    if (deps.crm.applyLeadPatches && patches?.size) rows = await deps.crm.applyLeadPatches(rows, patches);
    for (const l of rows) owners.set(l.id, l.ownerId);
  }
  return mine.filter((m) => owners.get(m.leadId) === m.to).sort((a, b) => b.at.localeCompare(a.at));
}
