/**
 * Old-lead moves (core/old-leads.ts has the rules). Runs after the lead sync, at most every 10 minutes, only when switched on in
 * Allocation > Rules. Moves change the owner inside Sales OS only (OverlayCrm local patch): it refuses to run when Zoho is writable.
 * A move needs the receiving person's Zoho user (their Zoho id in Rules, or the same email as a Zoho user).
 * At most MOVES_PER_RUN moves and TIMELINE_PER_RUN Zoho timeline reads (when a Dead / Lost lead was marked) per run.
 */
import type { Deps } from "../deps.js";
import type { ListedLead } from "../ports/index.js";
import { addLoad, isOpen, leadTypeOf, pickRep, repLoads, rowFor, type AllocConfig, type Tier } from "../core/allocation.js";
import { tierOfPriority } from "../core/gate.js";
import { parseLeadForm } from "../core/lead-form.js";
import { decide, rulesOf, sinceMs, type OldLeadFacts, type OldMove, type OldRule } from "../core/old-leads.js";
import { effective, loadAll, loadConfig, pickable } from "./allocation.js";
import { repForOwner } from "./sales-report.js";

export const OLD_STATE_KEY = "oldleads:state";
const RUN_EVERY_MS = 10 * 60_000;
const MOVES_PER_RUN = 25;
const TIMELINE_PER_RUN = 25;
const STATUSES = ["Untouched Lead", "Dead Lead", "Lead Lost", "Follow-up"] as const;

export interface OldLeadsState {
  moves: Record<string, OldMove[]>;
  /** When a Dead / Lead Lost lead was marked (from the Zoho timeline), per lead; at = null: no change to that status found. */
  marked: Record<string, { status: string; at: string | null }>;
  /** Moves per destination rep and rule today (India day), for the daily caps. */
  day: { date: string; counts: Record<string, number> };
  /** Last India day each rep was told about moved leads (one message a day). */
  notified: Record<string, string>;
  lastRunAt?: string;
  lastError?: string;
}
export interface OldLeadsPreview {
  enabled: boolean;
  /** Moves need Zoho to be read-only in Sales OS (owner changes stay inside Sales OS). */
  readOnly: boolean;
  since: string;
  /** Receiving people and their Zoho user (null = not linked: nothing moves to them). */
  targets: Array<{ rep: string; name: string; zohoUserId: string | null }>;
  /** Per rule: due now, waiting for their time, and (Dead / Lost) still being checked in Zoho's history. */
  counts: Record<OldRule, { due: number; waiting: number; checking: number }>;
  movedToday: number;
  recent: Array<OldMove & { leadId: string }>;
  lastRunAt: string | null;
  lastError: string | null;
}

const istDay = (t: number) => new Date(t + 330 * 60_000).toISOString().slice(0, 10);
const latest = (...xs: Array<string | null | undefined>) => xs.filter((x): x is string => !!x).sort().pop() ?? null;

export async function readOldState(deps: Pick<Deps, "stores">): Promise<OldLeadsState> {
  try {
    const s = JSON.parse((await deps.stores.kv.get(OLD_STATE_KEY)) ?? "{}") as Partial<OldLeadsState>;
    return { moves: s.moves ?? {}, marked: s.marked ?? {}, day: s.day ?? { date: "", counts: {} }, notified: s.notified ?? {}, ...(s.lastRunAt ? { lastRunAt: s.lastRunAt } : {}), ...(s.lastError ? { lastError: s.lastError } : {}) };
  } catch { return { moves: {}, marked: {}, day: { date: "", counts: {} }, notified: {} }; }
}
const saveState = (deps: Pick<Deps, "stores">, s: OldLeadsState) => deps.stores.kv.set(OLD_STATE_KEY, JSON.stringify(s));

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
  for (const status of STATUSES) {
    // Untouched: added since; Dead / Lost: changed in Zoho since (marking them changes them); Follow-up: all.
    const q = status === "Untouched Lead" ? { createdAfter: new Date(Date.parse(sinceIso) - 1000).toISOString() } : status === "Follow-up" ? {} : { modifiedAfter: new Date(Date.parse(sinceIso) - 1000).toISOString() };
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

/**
 * One pass. apply=false: nothing is read from Zoho or changed, only counted (the Rules page preview). apply=true (the job): when
 * switched on, Zoho read-only and due, reads when Dead / Lost leads were marked and makes the due moves within the caps.
 */
export async function oldLeadsPass(deps: Deps, apply: boolean): Promise<OldLeadsPreview> {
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
  const counts = { untouched: { due: 0, waiting: 0, checking: 0 }, dead: { due: 0, waiting: 0, checking: 0 }, lost: { due: 0, waiting: 0, checking: 0 }, followup: { due: 0, waiting: 0, checking: 0 } };
  const preview = (): OldLeadsPreview => ({
    enabled: rules.enabled, readOnly, since: rules.since, targets, counts,
    movedToday: Object.values(state.day.counts).reduce((a, b) => a + b, 0),
    recent: Object.entries(state.moves).flatMap(([leadId, ms]) => ms.map((m) => ({ ...m, leadId }))).sort((a, b) => b.at.localeCompare(a.at)).slice(0, 100),
    lastRunAt: state.lastRunAt ?? null, lastError: state.lastError ?? null,
  });
  if (!deps.stores.leadMirror) return preview();
  const doMoves = apply && rules.enabled && readOnly;
  try {
    const leads = await candidates(deps, new Date(sinceMs(rules)).toISOString());
    const all = await loadAll(deps);
    const loads = repLoads(Object.values(all), now);
    const pcfg = await pickable(deps, cfg);
    let timelineReads = 0, moved = 0;
    const movedTo = new Map<string, number>();
    // Research tiers, for the Untouched row (no research = Tier C's row).
    const untouchedIds = leads.filter((l) => l.rawStatus === "Untouched Lead").map((l) => l.id);
    const tierOf = new Map<string, Tier>();
    for (let i = 0; i < untouchedIds.length; i += 200) {
      for (const [id, rows] of Object.entries(await deps.stores.research.forLeads(untouchedIds.slice(i, i + 200)))) {
        const t = tierOfPriority(effective(rows)?.gate?.priority ?? null) as Tier | null;
        if (t) tierOf.set(id, t);
      }
    }
    // When leads were marked Dead / Lost, from the status changes the sync logged since `since` (newest first): one read.
    const loggedMark = new Map<string, string>();
    for (const c of await deps.stores.statusLog?.between(new Date(sinceMs(rules)).toISOString(), new Date(now.getTime() + 60_000).toISOString(), 200_000).catch(() => []) ?? []) {
      const k = `${c.leadId}|${c.to}`;
      if (!loggedMark.has(k)) loggedMark.set(k, c.changedAt);
    }
    // Oldest first: Dead / Lost by when marked, Untouched by age, Follow-up by last contact.
    const facts: Array<{ l: ListedLead; f: OldLeadFacts }> = [];
    for (const l of leads) {
      const status = l.rawStatus ?? null;
      let markedAt: string | null = null;
      if (status === "Dead Lead" || status === "Lead Lost") {
        const logged = loggedMark.get(`${l.id}|${status}`);
        const known = state.marked[l.id];
        if (logged) markedAt = logged;
        else if (known && known.status === status) markedAt = known.at;
        else if (doMoves && deps.crm.statusHistory && timelineReads < TIMELINE_PER_RUN) {
          timelineReads++;
          try {
            const h = await deps.crm.statusHistory(l.id);
            const at = h.find((e) => e.to === status)?.at ?? null; // newest first: the latest time it was set to this status
            state.marked[l.id] = { status, at };
            markedAt = at;
          } catch { /* read again next run */ }
        }
        if (markedAt === null && !(state.marked[l.id]?.status === status)) { counts[status === "Dead Lead" ? "dead" : "lost"].checking++; continue; }
      }
      const a = all[l.id];
      const sales = (a?.calls ?? []).map((c) => c.at);
      const since = l.createdAt ? Date.parse(l.createdAt) : -Infinity;
      const zLast = l.zohoCalls?.last && Date.parse(l.zohoCalls.last) >= since ? l.zohoCalls.last : null;
      facts.push({ l, f: {
        id: l.id, status, createdAt: l.createdAt ?? null, markedAt,
        lastContactAt: latest(l.lastActivityAt, zLast, ...sales),
        called: !!zLast || sales.some((s) => Date.parse(s) >= since),
        followUpAt: l.followUpAt, ownerRep: repForOwner(cfg.reps, users, l.ownerId)?.key ?? null,
        allocated: !!a && !a.closed && isOpen(a),
      } });
    }
    const key = (x: { f: OldLeadFacts }) => (x.f.markedAt ?? x.f.createdAt ?? x.f.lastContactAt ?? "");
    facts.sort((x, y) => key(x).localeCompare(key(y)));
    for (const { l, f } of facts) {
      const moves = state.moves[l.id] ?? [];
      const d = decide(f, rules, moves, now, today);
      if (!d.move) { if (d.rule && d.why === "not_yet") counts[d.rule].waiting++; continue; }
      counts[d.rule].due++;
      if (!doMoves || moved >= MOVES_PER_RUN) continue;
      // Who gets it
      let toRep: string | null = d.to === "next_in_row" ? null : d.to;
      if (d.to === "next_in_row") {
        const form = parseLeadForm(l);
        const tier: Tier = tierOf.get(l.id) ?? "C";
        const row = rowFor(cfg, tier, leadTypeOf({ tier, source: l.leadSource ?? form.source, services: form.services, text: `${l.servicesRequired ?? ""} ${l.description ?? ""}` }));
        const exclude = [...new Set([f.ownerRep, ...moves.filter((m) => m.rule === "untouched").map((m) => m.toRep)].filter((x): x is string => !!x))];
        toRep = row ? pickRep(pcfg, row, tier, {}, exclude, loads).rep : null;
        if (toRep && row) addLoad(loads, toRep, row.id);
      }
      if (!toRep) continue; // nobody left in the row: stays where it is
      if (d.rule === "followup") {
        const k = `${toRep}|followup`;
        if ((state.day.counts[k] ?? 0) >= rules.followUpPerDay) continue;
      }
      const zid = zohoIdOf(cfg, users, toRep);
      if (!zid) continue; // that person is not linked to a Zoho user
      await deps.crm.updateLead(l.id, { ownerId: zid });
      const leadName = [l.firstName, l.lastName].filter(Boolean).join(" ").trim() || l.company || undefined;
      (state.moves[l.id] ??= []).push({ rule: d.rule, round: d.round, from: l.ownerId ?? null, to: zid, toRep, at: now.toISOString(), ...(leadName ? { leadName } : {}) });
      const k = `${toRep}|${d.rule}`;
      state.day.counts[k] = (state.day.counts[k] ?? 0) + 1;
      movedTo.set(toRep, (movedTo.get(toRep) ?? 0) + 1);
      moved++;
    }
    // One message a day per person who got old leads.
    for (const [rep, n] of movedTo) {
      if (state.notified[rep] === today) continue;
      state.notified[rep] = today;
      const r = cfg.reps.find((x) => x.key === rep);
      await Promise.resolve(deps.notifier.notify(r?.email ?? r?.zohoUserId ?? rep, `Old leads moved to you today: ${n} (Dead / Lost / Untouched / Follow-up). See your Today page.`, `${deps.env.CONSOLE_BASE_URL}/today`)).catch(() => undefined);
    }
    if (apply) { state.lastRunAt = now.toISOString(); delete state.lastError; }
    if (apply && (moved || timelineReads)) deps.log.info({ moved, timelineReads }, "old leads: pass done");
  } catch (err) {
    state.lastError = err instanceof Error ? err.message : String(err);
    deps.log.error({ err: state.lastError }, "old leads: pass failed");
  }
  if (apply) await saveState(deps, state);
  return preview();
}

/** Called after each lead sync: runs the moves at most every 10 minutes, and only when switched on. Never throws. */
export async function maybeRunOldLeads(deps: Deps): Promise<void> {
  try {
    const cfg = await loadConfig(deps);
    if (!rulesOf(cfg.oldLeads).enabled) return;
    const s = await readOldState(deps);
    if (s.lastRunAt && deps.clock.now().getTime() - Date.parse(s.lastRunAt) < RUN_EVERY_MS) return;
    await oldLeadsPass(deps, true);
  } catch (err) {
    deps.log.warn({ err: err instanceof Error ? err.message : String(err) }, "old leads: not run");
  }
}

/** Leads moved to this rep in the last `days` days (for their Today page). */
export async function movedTo(deps: Deps, rep: string, days = 14): Promise<Array<OldMove & { leadId: string }>> {
  const s = await readOldState(deps);
  const from = new Date(deps.clock.now().getTime() - days * 86_400_000).toISOString();
  return Object.entries(s.moves).flatMap(([leadId, ms]) => ms.filter((m) => m.toRep === rep && m.at >= from).map((m) => ({ ...m, leadId })))
    .sort((a, b) => b.at.localeCompare(a.at));
}
