/**
 * Allocation service: assigns Ready leads to reps by the rules in core/allocation.ts, runs the SLA sweep
 * (warnings, reassignment, misses), records calls and outcomes, and keeps an audit log per lead.
 * State lives in Sales OS (kv). Zoho is never written here except the manager-approved Owner sync.
 */
import { randomUUID } from "node:crypto";
import type { Deps } from "../deps.js";
import {
  defaultAllocConfig, isOpen, leadTypeOf, openCounts, pickRep, rowFor, slaAction, timers,
  type AllocConfig, type AllocEvent, type Assignment, type CallOutcome, type Tier,
} from "../core/allocation.js";
import { tierOfPriority } from "../core/gate.js";
import { parseLeadForm } from "../core/lead-form.js";
import type { GateResult } from "../core/gate.js";
import type { ResearchRecord } from "../ports/index.js";

const CFG_KEY = "alloc:config";
const ALL_KEY = "alloc:assignments";
/** Only leads that passed recently are auto-assigned (old Ready leads are not flooded onto reps). */
const AUTO_WINDOW_MS = 2 * 86_400_000;

let chain: Promise<unknown> = Promise.resolve();
/** Ready leads that passed before the auto-assign window: checked once per process, never auto-assigned. */
const tooOld = new Set<string>();
/** Same rule as the Leads list: the newest finished row decides (a running/failed re-research does not). */
export const effective = (rows: ResearchRecord[] = []) => rows.find((x) => x.status !== "requested" && x.status !== "failed" && x.gate) ?? rows[0];
/** One writer at a time (single service instance): read-modify-write of the kv blobs. */
function locked<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.catch(() => undefined);
  return run;
}

export async function loadConfig(deps: Deps): Promise<AllocConfig> {
  const raw = await deps.stores.kv.get(CFG_KEY);
  return raw ? { ...defaultAllocConfig(), ...(JSON.parse(raw) as AllocConfig) } : defaultAllocConfig();
}
export async function saveConfig(deps: Deps, cfg: AllocConfig): Promise<void> { await deps.stores.kv.set(CFG_KEY, JSON.stringify(cfg)); }
export async function loadAll(deps: Deps): Promise<Record<string, Assignment>> {
  const raw = await deps.stores.kv.get(ALL_KEY);
  return raw ? (JSON.parse(raw) as Record<string, Assignment>) : {};
}
const saveAll = (deps: Deps, all: Record<string, Assignment>) => deps.stores.kv.set(ALL_KEY, JSON.stringify(all));

const nowIso = (deps: Deps) => deps.clock.now().toISOString();
const ev = (deps: Deps, e: Omit<AllocEvent, "at">): AllocEvent => ({ at: nowIso(deps), ...e });
const repName = (cfg: AllocConfig, key?: string | null) => cfg.reps.find((r) => r.key === key)?.name ?? key ?? "manager queue";
const WHY: Record<string, string> = { inactive: "inactive", leave: "on leave", meeting: "in a meeting", at_limit: "at open-lead limit", unknown_rep: "not set up", missed: "already missed it" };

async function tell(deps: Deps, cfg: AllocConfig, repKey: string | null, msg: string, leadId: string) {
  const link = `${deps.env.CONSOLE_BASE_URL}/leads?lead=${encodeURIComponent(leadId)}`;
  const rep = cfg.reps.find((r) => r.key === repKey);
  await deps.notifier.notify(rep?.email ?? rep?.zohoUserId ?? repKey ?? "managers", msg, link).catch(() => undefined);
}

/** Assign a Ready lead (idempotent: an open assignment is kept; a tier change is logged). */
export async function allocateLead(deps: Deps, leadId: string, gate: GateResult | { priority?: string | null; tierReason?: string | null }, formOnly = false): Promise<Assignment | null> {
  const tier = tierOfPriority(gate.priority ?? null) as Tier | null;
  if (!tier) return null;
  const lead = await deps.crm.getLead(leadId).catch(() => null);
  if (!lead) return null;
  return locked(async () => {
    const [cfg, all] = await Promise.all([loadConfig(deps), loadAll(deps)]);
    if (!cfg.enabled) return null;
    const cur = all[leadId];
    if (cur && !cur.closed) {
      if (cur.tier !== tier) { cur.log.push(ev(deps, { kind: "tier_change", detail: `${cur.tier} → ${tier}`, ...(gate.tierReason ? { reason: gate.tierReason } : {}) })); cur.tier = tier; if (gate.tierReason) cur.tierReason = gate.tierReason; await saveAll(deps, all); }
      return cur;
    }
    const form = parseLeadForm(lead);
    const type = leadTypeOf({ tier, source: lead.leadSource ?? form.source, services: form.services, text: `${lead.servicesRequired ?? ""} ${lead.description ?? ""} ${form.services.join(" ")}` });
    const row = rowFor(cfg, tier, type);
    const pick = row ? pickRep(cfg, row, tier, openCounts(Object.values(all))) : { rep: null, skipped: [] };
    if (row && pick.cursor !== undefined) cfg.cursor[row.id] = pick.cursor;
    const now = deps.clock.now();
    const a: Assignment = {
      leadId, leadName: [lead.firstName, lead.lastName].filter(Boolean).join(" "), ...(lead.company ? { company: lead.company } : {}),
      tier, ...(gate.tierReason ? { tierReason: gate.tierReason } : {}), ...(formOnly ? { formOnly: true } : {}), leadType: type, rowId: row?.id ?? null, rep: pick.rep,
      ...((lead as { createdAt?: string }).createdAt ? { createdAt: (lead as { createdAt?: string }).createdAt } : {}),
      assignedAt: now.toISOString(), ...timers(row, now), missedBy: [], warned: {}, overrides: 0, calls: [],
      log: [ev(deps, { kind: pick.rep ? "assigned" : "manager_queue", ...(pick.rep ? { rep: pick.rep } : {}), ...(row ? { rowId: row.id } : {}), skipped: pick.skipped })],
    };
    if (cur) a.log = [...cur.log, ...a.log];
    all[leadId] = a;
    await Promise.all([saveAll(deps, all), saveConfig(deps, cfg)]);
    const contact = [lead.phone, lead.email].filter(Boolean).join(" · ");
    if (pick.rep) {
      const why = a.tierReason ? ` (${a.tierReason})` : "";
      await tell(deps, cfg, pick.rep, `New Tier ${tier} lead: ${a.leadName}${a.company ? `, ${a.company}` : ""}${why}. ${contact}. Call within ${row?.firstCallMin ? `${row.firstCallMin} min` : "today"}.`, leadId);
    } else {
      await tell(deps, cfg, null, `Tier ${tier} lead ${a.leadName} has nobody free in "${row?.label ?? "no row"}": ${pick.skipped.map((s) => `${repName(cfg, s.rep)} ${WHY[s.why]}`).join(", ")}. Assign it in Allocation.`, leadId);
    }
    return a;
  });
}

/** Every minute: auto-assign new Ready leads, warn at 50% / 80%, reassign at the reassign time. */
export async function allocationSweep(deps: Deps): Promise<{ assigned: number; warned: number; reassigned: number }> {
  const out = { assigned: 0, warned: 0, reassigned: 0 };
  const cfg = await loadConfig(deps);
  if (!cfg.enabled) return out;
  const cutoff = deps.clock.now().getTime() - AUTO_WINDOW_MS;
  const all0 = await loadAll(deps);
  // Every lead whose current state is Ready (researched, form-only or approved), not yet assigned and not known-old.
  const fresh = (await deps.stores.research.leadIdsByGate({ gate: "pass" })).filter((id) => !all0[id] && !tooOld.has(id));
  for (let i = 0; i < fresh.length; i += 200) {
    const hist = await deps.stores.research.forLeads(fresh.slice(i, i + 200));
    for (const [id, rows] of Object.entries(hist)) {
      const r = effective(rows);
      if (r?.gate?.outcome !== "pass") continue;
      const at = Date.parse(r.gate.review?.at ?? r.completedAt ?? r.requestedAt);
      if (at < cutoff) { tooOld.add(id); continue; }
      if (await allocateLead(deps, id, r.gate, r.status === "skipped")) out.assigned++;
    }
  }
  // Open assignments follow the lead: new tier is applied, and a lead that is no longer Ready leaves the queue.
  const openIds = Object.values(await loadAll(deps)).filter((a) => !a.closed).map((a) => a.leadId);
  const states = new Map<string, ReturnType<typeof effective>>();
  for (let i = 0; i < openIds.length; i += 200) for (const [id, rows] of Object.entries(await deps.stores.research.forLeads(openIds.slice(i, i + 200)))) states.set(id, effective(rows));
  await locked(async () => {
    const all = await loadAll(deps);
    const now = deps.clock.now();
    for (const a of Object.values(all)) {
      if (a.closed || !states.has(a.leadId)) continue;
      const g = states.get(a.leadId)?.gate;
      if (g?.outcome !== "pass") { a.closed = true; a.log.push(ev(deps, { kind: "tier_change", detail: "no longer Ready", ...(g?.reasons?.length ? { reason: g.reasons.join(", ") } : {}) })); continue; }
      if (states.get(a.leadId)?.status === "skipped") a.formOnly = true; else delete a.formOnly;
      const tier = tierOfPriority(g.priority ?? null) as Tier | null;
      if (tier && tier !== a.tier) { a.log.push(ev(deps, { kind: "tier_change", detail: `${a.tier} → ${tier}`, ...(g.tierReason ? { reason: g.tierReason } : {}) })); a.tier = tier; if (g.tierReason) a.tierReason = g.tierReason; }
    }
    const counts = openCounts(Object.values(all));
    for (const a of Object.values(all)) {
      const act = slaAction(a, now);
      if (act === "warn_rep") { a.warned.rep = true; a.log.push(ev(deps, { kind: "warn_rep", rep: a.rep! })); await tell(deps, cfg, a.rep, `Reminder: call ${a.leadName} (Tier ${a.tier}) now. Reassigned at ${new Date(a.reassignAt).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" })} IST.`, a.leadId); out.warned++; }
      else if (act === "warn_manager") { a.warned.manager = true; a.log.push(ev(deps, { kind: "warn_manager", rep: a.rep! })); await tell(deps, cfg, null, `At risk: ${repName(cfg, a.rep)} has not called ${a.leadName} (Tier ${a.tier}).`, a.leadId); out.warned++; }
      else if (act === "reassign") {
        const missed = a.rep!;
        a.missedBy.push(missed);
        a.log.push(ev(deps, { kind: "miss", rep: missed }));
        counts[missed] && counts[missed]![a.tier]--;
        const row = cfg.rows.find((r) => r.id === a.rowId) ?? null;
        const pick = row ? pickRep({ ...cfg, rows: cfg.rows }, { ...row, roundRobin: false }, a.tier, counts, a.missedBy) : { rep: null, skipped: [] };
        a.rep = pick.rep; delete a.zohoOwnerSynced; a.assignedAt = now.toISOString(); Object.assign(a, timers(row, now)); a.warned = {};
        a.log.push(ev(deps, { kind: pick.rep ? "reassigned" : "manager_queue", ...(pick.rep ? { rep: pick.rep } : {}), ...(row ? { rowId: row.id } : {}), skipped: pick.skipped, reason: `no call by ${repName(cfg, missed)}` }));
        if (pick.rep) { (counts[pick.rep] ??= { A: 0, B: 0, C: 0 })[a.tier]++; await tell(deps, cfg, pick.rep, `Reassigned to you: ${a.leadName} (Tier ${a.tier}). Call now.`, a.leadId); }
        else await tell(deps, cfg, null, `${a.leadName} (Tier ${a.tier}): nobody left in the row after ${repName(cfg, missed)} missed it. Assign it in Allocation.`, a.leadId);
        out.reassigned++;
      }
    }
    await saveAll(deps, all);
  });
  return out;
}

/** Manager override (reason required). */
export async function overrideAssignment(deps: Deps, leadId: string, rep: string, by: string, reason: string): Promise<Assignment> {
  return locked(async () => {
    const [cfg, all] = await Promise.all([loadConfig(deps), loadAll(deps)]);
    const a = all[leadId];
    if (!a) throw Object.assign(new Error("not_assigned"), { status: 404 });
    if (!cfg.reps.some((r) => r.key === rep)) throw Object.assign(new Error("unknown_rep"), { status: 400 });
    const now = deps.clock.now();
    const row = cfg.rows.find((r) => r.id === a.rowId) ?? null;
    a.log.push(ev(deps, { kind: "override", rep, by, reason, detail: `${repName(cfg, a.rep)} → ${repName(cfg, rep)}` }));
    a.rep = rep; delete a.zohoOwnerSynced; a.overrides++; a.assignedAt = now.toISOString(); a.warned = {}; a.closed = false;
    if (!a.firstCallAt) Object.assign(a, timers(row, now));
    await saveAll(deps, all);
    await tell(deps, cfg, rep, `Assigned to you by ${by}: ${a.leadName} (Tier ${a.tier}).`, leadId);
    return a;
  });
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
  const phone = lead?.phone?.replace(/[^\d+]/g, "") ?? "";
  return locked(async () => {
    const all = await loadAll(deps);
    if (rep) {
      const pending = Object.values(all).find((x) => x.rep === rep && x.outcomePending && x.leadId !== leadId);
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
    const dialUrl = tpl ? tpl.replace("{phone}", encodeURIComponent(phone)).replace("{rep}", encodeURIComponent(rep ?? "")).replace("{lead}", encodeURIComponent(leadId)) : `tel:${phone}`;
    return { status: "ok" as const, dialUrl, callId };
  });
}

/** Call log from the dialer webhook (duration / recording). The first call stops the SLA timer. */
export async function recordDialerCall(deps: Deps, c: { leadId: string; callId: string; startedAt?: string; durationSec?: number; recordingUrl?: string; rep?: string }): Promise<boolean> {
  return locked(async () => {
    const all = await loadAll(deps);
    const a = all[c.leadId];
    if (!a) return false;
    const at = c.startedAt ?? nowIso(deps);
    const existing = a.calls.find((x) => x.id === c.callId);
    if (existing) Object.assign(existing, { ...(c.durationSec !== undefined ? { durationSec: c.durationSec } : {}), ...(c.recordingUrl ? { recordingUrl: c.recordingUrl } : {}), source: "dialer" });
    else a.calls.push({ id: c.callId, at, ...(c.rep ?? a.rep ? { rep: (c.rep ?? a.rep)! } : {}), ...(c.durationSec !== undefined ? { durationSec: c.durationSec } : {}), ...(c.recordingUrl ? { recordingUrl: c.recordingUrl } : {}), source: "dialer" });
    if (!a.firstCallAt || at < a.firstCallAt) a.firstCallAt = at;
    a.outcomePending = true;
    a.log.push(ev(deps, { kind: "call", ...(a.rep ? { rep: a.rep } : {}), detail: `dialer${c.durationSec !== undefined ? `, ${c.durationSec}s` : ""}` }));
    await saveAll(deps, all);
    return true;
  });
}

export async function setOutcome(deps: Deps, leadId: string, outcome: CallOutcome, by: string, callbackAt?: string): Promise<Assignment> {
  return locked(async () => {
    const all = await loadAll(deps);
    const a = all[leadId];
    if (!a) throw Object.assign(new Error("not_assigned"), { status: 404 });
    if (outcome === "callback" && !(callbackAt && !Number.isNaN(Date.parse(callbackAt)))) throw Object.assign(new Error("callback_time_required"), { status: 400 });
    a.outcome = outcome; a.outcomePending = false;
    const last = a.calls[a.calls.length - 1]; if (last) last.outcome = outcome;
    if (outcome === "callback") a.callbackAt = new Date(callbackAt!).toISOString(); else delete a.callbackAt;
    if (outcome === "not_fit" || outcome === "wrong_number") a.closed = true;
    a.log.push(ev(deps, { kind: "outcome", by, detail: outcome + (a.callbackAt ? ` ${a.callbackAt}` : "") }));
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
    const name = repName(cfg, a.rep).toLowerCase().replace(/\s+sir$/, "");
    zid = (await deps.crm.listUsers()).find((u) => (u.name ?? "").toLowerCase().startsWith(name))?.id;
  }
  if (!zid) throw Object.assign(new Error("zoho_user_not_found"), { status: 409 });
  await deps.crm.updateLead(leadId, { ownerId: zid } as never);
  return locked(async () => {
    const fresh = await loadAll(deps);
    const x = fresh[leadId]!;
    x.zohoOwnerSynced = zid; x.log.push(ev(deps, { kind: "zoho_sync", by, detail: zid }));
    await saveAll(deps, fresh);
    return x;
  });
}

export const allocIsOpen = isOpen;
