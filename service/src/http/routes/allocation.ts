/**
 * Lead allocation, call timers and dialer (developer brief §4–6).
 *   GET  /api/allocation/config                 rows, reps, limits, timers          manager, ops_admin
 *   PUT  /api/allocation/config                 replace them                        ops_admin, manager
 *   POST /api/allocation/reps/:key/status       active | leave | meeting            the rep, manager, ops_admin
 *   GET  /api/allocation/board                  live board: open leads per rep, at risk, at limit, manager queue
 *   GET  /api/allocation/mine                   the signed-in rep's queue (timer order) and callbacks
 *   GET  /api/allocation/lead/:id               assignment + log for the lead card
 *   POST /api/allocation/lead/:id/assign        manager override {rep, reason}
 *   POST /api/allocation/lead/:id/call          click-to-call (logs the call, returns the dial link)
 *   POST /api/allocation/lead/:id/outcome       {outcome, callbackAt?, callId?}
 *   POST /api/allocation/lead/:id/callback      {callbackAt | null}  move or clear a callback, no call logged
 *   POST /api/allocation/lead/:id/zoho-owner    write the rep as Zoho Lead Owner (manager-approved)
 *   GET  /api/allocation/report?days=30         speed-to-lead, SLA %, misses per week, outcomes by tier/rep
 *   POST /api/allocation/run                    run the sweep now                    ops_admin
 *   POST /api/allocation/move-held              {moves: [{from, to: [..], leadIds?}], apply} held leads to others, Sales OS only  manager, ops_admin
 *   GET  /api/allocation/queue/hand-out         what handing out the manager queue would do (changes nothing)   manager, ops_admin
 *   POST /api/allocation/queue/hand-out         hand it out (Sales OS only, up to 300 at a time)                manager, ops_admin
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { requireRole } from "../auth.js";
import { apiKeyFrom, checkApiKey } from "../api-key-auth.js";
import { allocationConfigChanges } from "../../services/activity.js";
import { HttpError, type RouteCtx } from "../types.js";
import { assertAllDepartments, loadOwnedRecord, user, viaApiKey } from "./access.js";
import { leadInScope, repInScope, reportScope, scopeOf } from "../../services/dept-scope.js";
import { anyTimersOn, capToday, isOpen, openCounts, timerRuns, type DeptOfRep, parseOutcome, repLoads, slaAction, speedReport, validWorkHours, type AllocConfig, type Assignment, type CallOutcome, type RepStatus, type Tier } from "../../core/allocation.js";
import {
  allocationSweep, assignTestLead, handOutQueue, handOverLead, moveHeldLeads, resetToCrmOwners, setTimersPaused, loadAll, loadConfig, overrideAssignment, releaseWaiting, protectedReps, setAttendance, recordDialerCallDetailed, repKeyFor, saveConfig, setOutcome, setOwnerSyncSkipDepts, startCall, syncZohoOwner,
} from "../../services/allocation.js";
import { completePeopleConnect, disconnectPeople, PeopleConnectError, startPeopleConnect } from "../../services/people-connect.js";
import { attendancePoll, attendanceView } from "../../services/attendance.js";
import { movedTo, oldLeadsPass, runOldLeadsNow } from "../../services/old-leads.js";
import { deptOfRepFor, repairZohoCallers, setCallback, setDeptTimers, setZohoOwnerSync, withAllocLock, withoutBookedCalls } from "../../services/allocation.js";
import { loadDepartments } from "../../services/departments.js";
import { mirrorList, mirrorReady } from "../../services/lead-mirror.js";

const OUTCOMES: CallOutcome[] = ["connected", "no_answer", "callback", "not_fit", "wrong_number"];
const STATUSES: RepStatus[] = ["active", "leave", "meeting"];
const TIERS: Tier[] = ["A", "B", "C"];
const fail = (e: unknown): never => {
  const st = (e as { status?: number }).status;
  if (st) throw new HttpError(st, (e as Error).message);
  throw e;
};
/** Constant-time compare (hashes first so lengths never leak). */
const safeEq = (a: unknown, b: string): boolean => typeof a === "string" && a !== "" && timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
const by = (req: FastifyRequest) => { const u = user(req); return u.name ?? u.email ?? u.id; };

/** null when the config is valid; otherwise what is wrong, naming the row or person, in plain words. */
function configProblem(c: unknown): string | null {
  const x = c as AllocConfig;
  if (!x || !Array.isArray(x.reps) || !Array.isArray(x.rows)) return "The rules are incomplete: reload the page and try again.";
  if (x.workHours !== undefined && !validWorkHours(x.workHours)) return "Working hours need days 0-6 and an end hour after the start hour.";
  const keys = new Set(x.reps.map((r) => r.key));
  for (const r of x.reps) {
    const who = typeof r.name === "string" && r.name ? r.name : String(r.key);
    if (typeof r.key !== "string" || !r.key || typeof r.name !== "string") return "Every person needs a name.";
    if (!STATUSES.includes(r.status)) return `${who}: pick a status.`;
    if (!TIERS.every((t) => Number.isFinite(r.limits?.[t]) && r.limits[t] >= 0)) return `${who}: limits must be 0 or more.`;
    if (r.dailyCap !== undefined && r.dailyCap !== null && !(Number.isFinite(r.dailyCap) && r.dailyCap >= 0)) return `${who}: the daily cap must be 0 (no cap) or more.`;
  }
  if (x.standIns !== undefined) {
    if (!x.standIns || typeof x.standIns !== "object" || Array.isArray(x.standIns)) return "Stand-ins are incomplete: reload the page and try again.";
    for (const [k, s] of Object.entries(x.standIns)) {
      if (!keys.has(k)) return `Stand-ins: "${k}" is not in People.`;
      if (!Array.isArray(s?.to) || !s.to.length || s.to.some((t) => !keys.has(t) || t === k)) return `Stand-ins for "${k}": name other people from People.`;
      if (typeof s.from !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s.from) || !Number.isFinite(Date.parse(s.from))) return `Stand-ins for "${k}": the start date must look like 2026-11-01.`;
    }
  }
  if (x.oldLeads) {
    const o = x.oldLeads;
    if (o.since !== undefined && !(typeof o.since === "string" && /^\d{4}-\d{2}-\d{2}$/.test(o.since) && Number.isFinite(Date.parse(o.since)))) return "Old leads: the start date must look like 2026-11-01.";
    for (const k of ["untouchedHours", "closedHours", "followUpDays", "followUpPerDay", "secondRoundDays"] as const) {
      if (o[k] !== undefined && !(Number.isFinite(o[k]) && (o[k] as number) >= 0)) return `Old leads: ${k} must be 0 or more.`;
    }
    for (const k of [o.closedTo, ...(o.followUpTo ?? [])]) if (k !== undefined && !keys.has(k)) return `Old leads: "${k}" is not in People.`;
  }
  for (const r of x.rows) {
    const row = typeof r.label === "string" && r.label ? `"${r.label}"` : "A row";
    if (typeof r.id !== "string" || !Array.isArray(r.reps) || !Array.isArray(r.tiers) || !r.tiers.every((t) => TIERS.includes(t))) return `${row} is incomplete: reload the page and try again.`;
    const unknown = r.reps.find((k) => !keys.has(k));
    if (unknown) return `${row}: "${unknown}" is not in People.`;
    const badOverflow = (r.overflow ?? []).find((k) => !keys.has(k));
    if (badOverflow) return `${row}: overflow person "${badOverflow}" is not in People.`;
    if (!Number.isFinite(r.firstCallMin) || !Number.isFinite(r.reassignMin) || r.firstCallMin < 0) return `${row}: minutes must be numbers, 0 or more.`;
    if (r.reassignMin < r.firstCallMin) return `${row}: "move to next rep" must be at least the first-call minutes.`;
  }
  return null;
}

export function registerAllocation(api: FastifyInstance, ctx: RouteCtx): void {
  const { deps } = ctx;
  const mgr = { preHandler: requireRole("manager", "ops_admin") };
  /** Managers placed in a department: actions that change every department (rules, timers, the queue) are for admins and managers in no department. */
  const allDepartments = { preHandler: [requireRole("manager", "ops_admin"), (req: FastifyRequest) => assertAllDepartments(deps, req)] };
  /** A department manager may only give leads to, or change, people in their department. */
  async function repAllowed(req: FastifyRequest, repKeyOrEmail: string): Promise<void> {
    const s = await scopeOf(deps, req);
    if (s.all) return;
    const cfg = await loadConfig(deps);
    const k = repKeyOrEmail.trim().toLowerCase();
    const r = cfg.reps.find((x) => x.key === repKeyOrEmail || x.email?.trim().toLowerCase() === k);
    if (!r || !repInScope(s, r.key)) throw new HttpError(403, "forbidden", { message: `That person is not in your department (${s.departmentName}).` });
  }

  const skipNames = async (ids: string[] | undefined): Promise<string[]> =>
    ids?.length ? loadDepartments(deps).then((d) => ids.map((id) => d.departments.find((x) => x.id === id)?.name ?? "a deleted department")) : [];

  /** Once Sales OS has allocated a lead to a rep, only that rep (or a manager / ops admin) may call it or set its outcome: the Zoho owner alone may not. */
  async function onlyAllocatedRep(req: FastifyRequest, leadId: string, key: string | null): Promise<void> {
    const u = user(req);
    if (u.role === "manager" || u.role === "ops_admin") return;
    const a = (await loadAll(deps))[leadId];
    if (a?.rep && key !== a.rep) throw new HttpError(403, "forbidden", { message: "This lead is allocated to another rep." });
  }

  api.get("/allocation/config", mgr, async () => loadConfig(deps));
  api.put<{ Body: AllocConfig }>("/allocation/config", allDepartments, async (req) => withAllocLock(deps, async () => {
    const cur = await loadConfig(deps);
    // Saved by someone else (rules, or a rep's leave / meeting) since this page loaded: saving would undo it. Reload first.
    if (typeof req.body?.version === "number" && req.body.version !== (cur.version ?? 0)) {
      req.activity = { details: { refused: "stale_config" } };
      throw new HttpError(409, "stale_config", { message: "The allocation rules or a rep's status changed since this page was opened. Reload the page, then make your change again." });
    }
    // A page opened before the rules were upgraded to a newer plan would put the old rows back: refuse, the manager reloads first.
    if ((req.body?.planVersion ?? 0) < (cur.planVersion ?? 0)) {
      req.activity = { details: { refused: "stale_config" } }; // activity log: nothing was saved
      throw new HttpError(409, "stale_config", { message: "The allocation rules were updated since this page was opened. Reload the page, then make your change again." });
    }
    const next = { ...req.body, planVersion: cur.planVersion, workHours: req.body?.workHours ?? cur.workHours, cursor: cur.cursor, timersPaused: cur.timersPaused, timersFrom: cur.timersFrom, deptTimers: cur.deptTimers, zohoOwnerSync: cur.zohoOwnerSync, zohoOwnerSyncSkipDepts: cur.zohoOwnerSyncSkipDepts, attendance: cur.attendance, away: undefined, version: (cur.version ?? 0) + 1, enabled: req.body?.enabled !== false }; // the timer pause has its own switch
    // Off: remember when. Kept until the first sweep after switch-on restarts the timers that ran out meanwhile (switched off before
    // this was kept: every running timer that ran out restarts).
    const disabledAt = cur.enabled && !next.enabled ? deps.clock.now().toISOString() : !cur.enabled ? (cur.disabledAt ?? "1970-01-01T00:00:00.000Z") : cur.disabledAt;
    if (disabledAt) next.disabledAt = disabledAt; else delete next.disabledAt;
    // Server-kept: "new leads only from" is never changed by a page save; a scheduled switch-on is kept only while allocation stays off.
    if (cur.newLeadsFrom) next.newLeadsFrom = cur.newLeadsFrom; else delete next.newLeadsFrom;
    if (cur.enableAt && !next.enabled) next.enableAt = cur.enableAt; else delete next.enableAt;
    const problem = configProblem(next);
    if (problem) {
      req.activity = { details: { refused: "invalid_config" } };
      throw new HttpError(400, "invalid_config", { message: problem });
    }
    await saveConfig(deps, next);
    // Activity log: what this save changed, written only now that it is saved.
    const changed = allocationConfigChanges(cur, next);
    req.activity = changed.length ? { details: { changed } } : { label: "Saved allocation rules (no change)", details: { changed: [] } };
    return next;
  }));

  api.post<{ Params: { key: string }; Body: { status: RepStatus } }>("/allocation/reps/:key/status", async (req) => {
    const u = user(req);
    const self0 = repKeyFor(await loadConfig(deps), { ...(u.email ? { email: u.email } : {}), ...(u.zohoUserId ? { zohoUserId: u.zohoUserId } : {}) });
    if (self0 !== req.params.key && u.role !== "manager" && u.role !== "ops_admin") throw new HttpError(403, "forbidden");
    if (!STATUSES.includes(req.body?.status)) throw new HttpError(400, "invalid_status");
    if (self0 !== req.params.key) await repAllowed(req, req.params.key);
    return withAllocLock(deps, async () => {
      const cfg = await loadConfig(deps); // read inside the lock: nothing saved meanwhile is undone
      const r = cfg.reps.find((x) => x.key === req.params.key);
      if (!r) throw new HttpError(404, "unknown_rep");
      const was = r.status;
      r.status = req.body.status;
      cfg.version = (cfg.version ?? 0) + 1; // an open Rules page saved after this is refused instead of undoing it
      await saveConfig(deps, cfg);
      req.activity = { details: { status: r.status, was } };
      return r;
    });
  });

  api.get<{ Querystring: { department?: string } }>("/allocation/board", mgr, async (req) => {
    const [cfg, all] = await Promise.all([loadConfig(deps), loadAll(deps)]);
    const scope = await reportScope(deps, req, req.query.department);
    const board = { ...boardOf(cfg, Object.values(all), await deptOfRepFor(deps, cfg)), zohoOwnerSyncSkips: await skipNames(cfg.zohoOwnerSyncSkipDepts) };
    if (scope.all) return board;
    // Department: its people, the leads they hold, and queued leads whose CRM owner is in it.
    const queued = board.managerQueue.map((a) => a.leadId);
    // CRM owners of the queued leads: from the local copy when it is ready (one read per 200), else live Zoho (50 per read).
    // A failed read is an error, not a silently shorter queue.
    const owners = new Map<string, string | undefined>();
    const useMirror = queued.length > 0 && await mirrorReady(deps);
    const patches = useMirror ? await deps.crm.leadPatchSnapshot?.() : undefined;
    const step = useMirror ? 200 : 50;
    for (let i = 0; i < queued.length; i += step) {
      const ids = queued.slice(i, i + step);
      const r = useMirror ? await mirrorList(deps, { ids, limit: step }, patches) : await deps.crm.listLeads({ ids, limit: step });
      for (const l of r.items) owners.set(l.id, l.ownerId);
    }
    const mine = (a: Assignment) => repInScope(scope, a.rep);
    return {
      ...board,
      reps: board.reps.filter((r) => repInScope(scope, r.key)),
      atRisk: board.atRisk.filter(mine), open: board.open.filter(mine),
      managerQueue: board.managerQueue.filter((a) => leadInScope(scope, owners.get(a.leadId), a)),
      overrides: board.overrides.filter((o) => mine(all[o.leadId]!)),
      department: { id: scope.departmentId, name: scope.departmentName },
    };
  });
  function boardOf(cfg: AllocConfig, list: Assignment[], deptOf: DeptOfRep) {
    const now = deps.clock.now();
    const counts = openCounts(list, "all");
    const limitCounts = openCounts(list);
    const loads = repLoads(list, now);
    const runs = (a: Assignment) => timerRuns(a, cfg, deptOf);
    return {
      timersPaused: cfg.timersPaused ?? null,
      timersFrom: cfg.timersFrom ?? null,
      /** Departments with their own call timers on while the company-wide timers are paused. */
      deptTimers: cfg.deptTimers ?? {},
      /** Zoho owner sync: on since `from` (only leads given out from then, with a running timer), or null when off. */
      zohoOwnerSync: cfg.zohoOwnerSync ?? null,
      // today = new leads given today (India day); todayCap = the daily cap's allowance for today (4.5 alternates 4 and 5).
      reps: cfg.reps.map((r) => ({ key: r.key, name: r.name, status: r.status, open: counts[r.key] ?? { A: 0, B: 0, C: 0 }, limits: r.limits,
        atLimit: TIERS.filter((t) => r.limits[t] > 0 && (limitCounts[r.key]?.[t] ?? 0) >= r.limits[t]),
        today: loads.today[r.key] ?? 0, month: loads.month[r.key] ?? 0,
        ...(r.dailyCap ? { dailyCap: r.dailyCap, todayCap: capToday(r.dailyCap, loads.day) } : {}),
        rows: cfg.rows.filter((x) => x.reps.includes(r.key)).map((x) => x.label) })),
      atRisk: list.filter((a) => isOpen(a) && !a.test && runs(a) && (slaAction(a, now, cfg.workHours, null) !== "none" || a.warned.rep || a.warned.manager)).sort((a, b) => a.reassignAt.localeCompare(b.reassignAt)),
      // Nobody holds it, not closed, and not already called (a call logged in Zoho takes a lead off the queue).
      managerQueue: list.filter((a) => !a.rep && !a.closed && !a.firstCallAt),
      open: list.filter(isOpen).sort((a, b) => Number(!runs(a)) - Number(!runs(b)) || a.reassignAt.localeCompare(b.reassignAt)).map(tagNoTimer(cfg, deptOf)), // running timers first
      overrides: list.filter((a) => a.overrides > 0).map((a) => ({ leadId: a.leadId, leadName: a.leadName, overrides: a.log.filter((e) => e.kind === "override") })),
    };
  }

  /** An open lead whose call timer is not running (timers paused, held from before a resume, or its department's timers off): noTimer: true. */
  const tagNoTimer = (cfg: AllocConfig, deptOf: DeptOfRep) => <A extends Assignment>(a: A): A & { noTimer?: true } => (isOpen(a) && !timerRuns(a, cfg, deptOf) ? { ...a, noTimer: true as const } : a);
  /**
   * For other apps (the dialer): a lead with no timer also has no deadlines, the same as while timers are paused, so an app that
   * only reads slaDueAt / reassignAt shows no countdown, no "late" and no reminder for it.
   */
  const forApp = (req: FastifyRequest) => <A extends Assignment & { noTimer?: true }>(a: A): A =>
    (a.noTimer && viaApiKey(req) ? { ...a, slaDueAt: null, reassignAt: null } as unknown as A : a);
  /**
   * "Timers paused" as one app or person should read it. Another app (the dialer) blanks every countdown when it reads true, so it gets
   * true only while no timer runs anywhere (per-lead blanks via forApp cover the rest). In the console: whether this rep's own timers are off.
   */
  const timersPausedFor = (req: FastifyRequest, cfg: AllocConfig, deptOf: DeptOfRep, repKey: string | null | undefined): boolean => {
    if (viaApiKey(req)) return !anyTimersOn(cfg);
    if (!cfg.timersPaused) return false;
    return !deptOf(repKey).some((d) => cfg.deptTimers?.[d]);
  };
  api.get("/allocation/mine", async (req) => {
    const [cfg, all] = await Promise.all([loadConfig(deps), loadAll(deps)]);
    const u = user(req);
    const key = repKeyFor(cfg, { ...(u.email ? { email: u.email } : {}), ...(u.zohoUserId ? { zohoUserId: u.zohoUserId } : {}) });
    if (!key) return { rep: null, status: null, open: [], callbacks: [], outcomePending: [] };
    const mine = Object.values(all).filter((a) => a.rep === key && !a.closed);
    const deptOf = await deptOfRepFor(deps, cfg);
    return {
      rep: key, status: cfg.reps.find((r) => r.key === key)?.status ?? null, timersPaused: timersPausedFor(req, cfg, deptOf, key),
      // Soonest deadline first; leads with the same deadline (a hand-out gives them all one) Tier A first.
      open: mine.filter(isOpen).sort((a, b) => a.reassignAt.localeCompare(b.reassignAt) || a.tier.localeCompare(b.tier)).map(tagNoTimer(cfg, deptOf))
        .sort((a, b) => Number(!!a.noTimer) - Number(!!b.noTimer)) // leads with a running timer first (stable: deadline order kept)
        .map(forApp(req)),
      outcomePending: mine.filter((a) => a.outcomePending),
      callbacks: mine.filter((a) => a.outcome === "callback" && a.callbackAt).sort((a, b) => a.callbackAt!.localeCompare(b.callbackAt!)),
    };
  });

  api.get<{ Params: { id: string } }>("/allocation/lead/:id", async (req) => {
    await loadOwnedRecord(deps, req, { type: "lead", id: req.params.id }); // reps only see their own leads
    const [cfg, all] = await Promise.all([loadConfig(deps), loadAll(deps)]);
    const a = all[req.params.id];
    const deptOf = await deptOfRepFor(deps, cfg);
    return a ? { ...forApp(req)(tagNoTimer(cfg, deptOf)(a)), repName: cfg.reps.find((r) => r.key === a.rep)?.name ?? null, row: cfg.rows.find((r) => r.id === a.rowId)?.label ?? null, timersPaused: timersPausedFor(req, cfg, deptOf, a.rep) } : null;
  });

  api.post<{ Params: { id: string }; Body: { rep: string; reason: string } }>("/allocation/lead/:id/assign", mgr, async (req) => {
    const reason = String(req.body?.reason ?? "").trim();
    if (reason.length < 3) throw new HttpError(400, "reason_required", { message: "Say why you are reassigning this lead." });
    await repAllowed(req, String(req.body?.rep ?? ""));
    // Another app never moves a protected person's lead (CFO 2, IPR), whoever it acts for: only a signed-in manager does.
    if (viaApiKey(req)) { const h = (await loadAll(deps))[req.params.id]?.rep; if (h && h !== req.body?.rep && (await protectedReps(deps, await loadConfig(deps))).has(h)) throw new HttpError(409, "protected_lead", { message: "This lead stays with the person who has it." }); }
    return overrideAssignment(deps, req.params.id, String(req.body?.rep ?? ""), by(req), reason.slice(0, 500)).catch(fail);
  });

  /**
   * The rep holding the lead passes it to another rep, e.g. a dialer where that number already belongs to someone else (the dialer's key
   * acting as the holder). Body {rep: key or email, reason}. 200 = the assignment; 400 unknown_rep / reason_required; 403 not_your_lead;
   * 404 not_assigned; 409 closed, or moved_by_manager (an API key cannot pass on a lead a manager moved in bulk). Managers may pass any lead. Sending it again changes nothing.
   */
  api.post<{ Params: { id: string }; Body: { rep?: unknown; reason?: unknown } }>("/allocation/lead/:id/handover", async (req) => {
    const reason = String(req.body?.reason ?? "").trim();
    if (reason.length < 3) throw new HttpError(400, "reason_required", { message: "Say why the lead is passed on." });
    const to = String(req.body?.rep ?? "").trim();
    if (!to) throw new HttpError(400, "unknown_rep", { message: "rep must be a rep key or email" });
    const u = user(req);
    const cfg = await loadConfig(deps);
    const self = repKeyFor(cfg, { ...(u.email ? { email: u.email } : {}), ...(u.zohoUserId ? { zohoUserId: u.zohoUserId } : {}) });
    const boss = u.role === "manager" || u.role === "ops_admin";
    if (!boss && !self) throw new HttpError(403, "not_your_lead", { message: "Only the rep holding this lead, or a manager, can pass it on." });
    if (boss) await repAllowed(req, to);
    return handOverLead(deps, req.params.id, to, boss ? null : self, by(req), reason.slice(0, 500), viaApiKey(req)).catch(fail);
  });

  api.post<{ Params: { id: string } }>("/allocation/lead/:id/call", async (req, reply) => {
    await loadOwnedRecord(deps, req, { type: "lead", id: req.params.id }); // 403 for another rep's lead, before any phone/SLA side effect
    const cfg = await loadConfig(deps);
    const u = user(req);
    const key = repKeyFor(cfg, { ...(u.email ? { email: u.email } : {}), ...(u.zohoUserId ? { zohoUserId: u.zohoUserId } : {}) });
    await onlyAllocatedRep(req, req.params.id, key);
    const r = await startCall(deps, req.params.id, key);
    if (r.status === "outcome_pending") return reply.code(409).send({ ...r, message: "Pick the outcome of your last call first." });
    return r;
  });

  api.post<{ Params: { id: string }; Body: { outcome: CallOutcome; callbackAt?: string; callId?: string } }>("/allocation/lead/:id/outcome", async (req) => {
    if (!OUTCOMES.includes(req.body?.outcome)) throw new HttpError(400, "invalid_outcome");
    // The same id the call log sent (a number is read as text, as the call log does).
    const rawId: unknown = req.body.callId;
    const callId = typeof rawId === "number" && Number.isFinite(rawId) ? String(rawId) : rawId;
    if (callId !== undefined && !(typeof callId === "string" && callId.trim())) throw new HttpError(400, "invalid_call_id", { message: "callId must be the id of a call on this lead" });
    if (req.body.callbackAt !== undefined && typeof req.body.callbackAt !== "string") throw new HttpError(400, "callback_time_required", { message: "callbackAt must be a time with its zone, e.g. 2026-12-10T11:00:00+05:30" });
    await loadOwnedRecord(deps, req, { type: "lead", id: req.params.id });
    const cfg = await loadConfig(deps);
    const u = user(req);
    await onlyAllocatedRep(req, req.params.id, repKeyFor(cfg, { ...(u.email ? { email: u.email } : {}), ...(u.zohoUserId ? { zohoUserId: u.zohoUserId } : {}) }));
    return setOutcome(deps, req.params.id, req.body.outcome, by(req), req.body.callbackAt, callId as string | undefined).catch(fail);
  });

  // Move or clear a callback without logging a call (the dialer's Done / Snooze): {callbackAt: "<time with zone>"} or {callbackAt: null}.
  api.post<{ Params: { id: string }; Body: { callbackAt?: string | null } }>("/allocation/lead/:id/callback", async (req) => {
    const at = req.body?.callbackAt;
    if (!(at === null || typeof at === "string")) throw new HttpError(400, "invalid_callback_time", { message: "Send callbackAt: a time with its zone, or null to clear it" });
    await loadOwnedRecord(deps, req, { type: "lead", id: req.params.id });
    const cfg = await loadConfig(deps);
    const u = user(req);
    await onlyAllocatedRep(req, req.params.id, repKeyFor(cfg, { ...(u.email ? { email: u.email } : {}), ...(u.zohoUserId ? { zohoUserId: u.zohoUserId } : {}) }));
    return setCallback(deps, req.params.id, at, by(req)).catch(fail);
  });

  api.post<{ Params: { id: string } }>("/allocation/lead/:id/zoho-owner", mgr, async (req) => {
    const a = await syncZohoOwner(deps, req.params.id, by(req)).catch(fail);
    // Activity log: with Zoho read-only the owner is saved in Sales OS only.
    const name = (await loadConfig(deps)).reps.find((r) => r.key === a.rep)?.name ?? a.rep ?? null;
    const reached = !!deps.crm.writeLeadOwner || deps.crm.readOnly !== true;
    req.activity = { details: { owner: name, zoho: reached ? "written to Zoho" : "saved in Sales OS only (Zoho is read-only)" } };
    return a;
  });

  api.get<{ Querystring: { days?: string; department?: string } }>("/allocation/report", mgr, async (req) => {
    const days = Math.min(365, Math.max(1, parseInt(req.query.days ?? "30", 10) || 30));
    const since = new Date(deps.clock.now().getTime() - days * 86_400_000).toISOString();
    const scope = await reportScope(deps, req, req.query.department);
    // test leads are not in the reports; a department sees the leads its people were given
    const list = Object.values(await loadAll(deps)).filter((a) => !a.test && (scope.all || repInScope(scope, a.rep)));
    const outcomes: Record<string, Record<string, number>> = {};
    for (const a of list) if (a.assignedAt >= since && a.outcome) { const k = `${a.rep ?? "-"}|${a.tier}`; (outcomes[k] ??= {})[a.outcome] = ((outcomes[k] ??= {})[a.outcome] ?? 0) + 1; }
    return { days, ...speedReport(await withoutBookedCalls(deps, list), since), outcomes: Object.entries(outcomes).map(([k, v]) => { const [rep, tier] = k.split("|"); return { rep, tier, ...v }; }) };
  });

  api.post("/allocation/run", { preHandler: requireRole("ops_admin") }, async () => allocationSweep(deps));
  /** Pause ({paused: true}) or resume ({paused: false}) every call timer; resuming restarts waiting leads' timers from now. */
  /** {paused: true} pauses. {paused: false, newOnly: true} resumes for new leads only (leads already held keep no timer); {paused: false} restarts every timer. */
  api.post<{ Body: { paused?: unknown; newOnly?: unknown } }>("/allocation/timers", allDepartments, async (req) => {
    if (typeof req.body?.paused !== "boolean") throw new HttpError(400, "invalid", { message: "paused must be true or false" });
    const r = await setTimersPaused(deps, req.body.paused, by(req), { newOnly: req.body.newOnly === true });
    if (!r.paused) req.activity = { label: req.body.newOnly === true ? "Resumed call timers for new leads only" : "Resumed every call timer", details: { restarted: r.restarted, withoutTimer: r.withoutTimer } };
    return r;
  });
  /**
   * One department's call timers, while the company-wide timers are paused: {departmentId, on}. On = new leads only (leads its people
   * already hold keep no timer). Admins and managers in no department: any department; a department manager: their own only.
   */
  api.post<{ Body: { departmentId?: unknown; on?: unknown } }>("/allocation/timers/department", mgr, async (req) => {
    const id = req.body?.departmentId, on = req.body?.on;
    if (typeof id !== "string" || !id || typeof on !== "boolean") throw new HttpError(400, "invalid", { message: "Send departmentId and on (true or false)" });
    const s = await scopeOf(deps, req);
    // A deleted department's switch can still be turned off (by an admin or a manager in no department).
    const d = (await loadDepartments(deps)).departments.find((x) => x.id === id) ?? (!on && s.all ? { id, name: "a deleted department" } : null);
    if (!d) throw new HttpError(404, "unknown_department", { message: "That department no longer exists. Refresh the page." });
    if (!s.all && !s.departmentIds.includes(id)) throw new HttpError(403, "forbidden", { message: `You can switch timers only for your own department (${s.departmentName}).` });
    const r = await setDeptTimers(deps, id, on, by(req)).catch((e: { status?: number; message?: string }) => {
      if (e?.message === "timers_running") throw new HttpError(409, "timers_running", { message: "Call timers already run for every department. Pause them first to run them for one department." });
      throw e;
    });
    req.activity = { label: on ? `Started call timers for ${d.name} (new leads only)` : `Paused call timers for ${d.name}`, details: { departmentId: id } };
    return { deptTimers: r };
  });
  /**
   * Zoho owner sync on/off: {on}. On = from now, leads given out with a running call timer get their Zoho Lead Owner set to the rep.
   * Past leads are never changed. Every department at once, so admins and managers in no department only.
   */
  api.post<{ Body: { on?: unknown; from?: unknown } }>("/allocation/zoho-owner-sync", allDepartments, async (req) => {
    if (typeof req.body?.on !== "boolean") throw new HttpError(400, "invalid", { message: "on must be true or false" });
    // Optional earlier start (ISO time, within the last 7 days, not in the future): leads first given out since then sync too.
    const fromRaw = req.body.from;
    let from: string | undefined;
    if (fromRaw !== undefined) {
      const t = typeof fromRaw === "string" ? Date.parse(fromRaw) : NaN;
      const now = deps.clock.now().getTime();
      if (!req.body.on || !Number.isFinite(t) || t > now || now - t > 7 * 86_400_000) throw new HttpError(400, "invalid", { message: "from must be a time in the last 7 days, with on: true" });
      from = new Date(t).toISOString();
    }
    if (req.body.on && !deps.crm.writeLeadOwner) throw new HttpError(409, "not_supported", { message: "This CRM connection cannot change lead owners." });
    const r = await setZohoOwnerSync(deps, req.body.on, by(req), from);
    req.activity = { label: req.body.on ? "Started Zoho owner sync (new leads with a timer)" : "Paused Zoho owner sync", details: null };
    return { zohoOwnerSync: r };
  });
  /** Attendance (Zoho People check-ins, read only): GET = who is in, waiting leads, trial notes; POST {mode: off | trial | on}. */
  api.get("/allocation/attendance", allDepartments, async () => attendanceView(deps));
  api.post<{ Body: { mode?: unknown } }>("/allocation/attendance", allDepartments, async (req) => {
    const mode = req.body?.mode;
    if (mode !== "off" && mode !== "trial" && mode !== "on") throw new HttpError(400, "invalid", { message: "mode must be off, trial or on" });
    if (mode !== "off" && !(deps.attendance && (await deps.attendance.connected?.() ?? true))) throw new HttpError(409, "not_connected", { message: "Zoho People is not connected yet, so check-ins cannot be read." });
    // Never switched on blind: at least one person's day must be readable now.
    if (mode !== "off" && !(await attendancePoll(deps, { force: true }).catch(() => null))?.read) throw new HttpError(502, "people_unreadable", { message: "Zoho People answered, but nobody's check-ins could be read. Nothing was changed. Check the Zoho People connection." });
    await setAttendance(deps, mode, by(req));
    req.activity = { label: mode === "off" ? "Switched attendance off for allocation" : mode === "trial" ? "Started the attendance trial (allocation unchanged)" : "Switched attendance on for allocation", details: null };
    return attendanceView(deps);
  });
  /** Connect Zoho People (admins only): start -> Zoho's consent page; callback from the console's own callback route; delete = disconnect. Codes and states are never logged. */
  const admin = { preHandler: [requireRole("ops_admin"), (req: FastifyRequest) => { if (viaApiKey(req)) throw new HttpError(403, "forbidden"); return assertAllDepartments(deps, req); }] };
  const connect = () => { if (!deps.peopleConnect) throw new HttpError(404, "not_enabled", { message: "The Zoho People client is not set up on this server." }); return deps.peopleConnect; };
  const wrapPeople = async <T>(f: () => Promise<T>): Promise<T> => { try { return await f(); } catch (e) { if (e instanceof PeopleConnectError) throw new HttpError(e.code === "not_connected" ? 404 : 400, e.code, { message: e.message }); throw e; } };
  api.post("/allocation/attendance/connect", admin, async (req) => { req.activity = { details: null }; const c = connect(); return startPeopleConnect(deps, c, user(req).id); });
  api.post<{ Body: { code?: unknown; state?: unknown; accountsServer?: unknown } | undefined }>("/allocation/attendance/oauth/callback", admin, async (req) => {
    req.activity = { details: null };
    const c = connect(), s = (x: unknown) => (typeof x === "string" ? x : "");
    return wrapPeople(() => completePeopleConnect(deps, c, { id: user(req).id, name: by(req) }, { code: s(req.body?.code), state: s(req.body?.state), accountsServer: s(req.body?.accountsServer) }));
  });
  api.delete("/allocation/attendance/connection", admin, async (req) => { req.activity = { details: null }; const c = connect(); return wrapPeople(() => disconnectPeople(deps, c, by(req))); });
  /** Give out the leads that wait for someone at work, now. */
  api.post("/allocation/attendance/give-now", allDepartments, async (req) => {
    const r = await releaseWaiting(deps);
    req.activity = { label: `Gave out ${r.given} waiting lead${r.given === 1 ? "" : "s"} without waiting for check-ins`, details: r };
    return r;
  });
  /** Departments left out of the owner sync: {departmentIds: [...]} replaces the list ([] = none left out). */
  api.post<{ Body: { departmentIds?: unknown } }>("/allocation/zoho-owner-sync/skip", allDepartments, async (req) => {
    const ids = req.body?.departmentIds;
    if (!Array.isArray(ids) || ids.some((x) => typeof x !== "string" || !x)) throw new HttpError(400, "invalid", { message: "departmentIds must be a list of department ids" });
    const skip = await setOwnerSyncSkipDepts(deps, ids as string[]).catch(fail);
    const names = await skipNames(skip);
    req.activity = { label: names.length ? `Left ${names.join(", ")} out of the Zoho owner sync` : "Zoho owner sync covers every department again", details: null };
    return { departmentIds: skip, departments: names };
  });
  /** Every open lead back to its CRM owner: GET = what would change, POST = do it (ops admins). */
  /** One-off: re-credit calls logged in Zoho to the person Zoho says made them. GET = report, POST = fix (admins). */
  api.get("/allocation/repair-zoho-callers", { preHandler: requireRole("ops_admin") }, async () => repairZohoCallers(deps, false).catch(fail));
  api.post("/allocation/repair-zoho-callers", { preHandler: requireRole("ops_admin") }, async () => repairZohoCallers(deps, true).catch(fail));
  api.get("/allocation/reset-to-crm-owners", allDepartments, async () => resetToCrmOwners(deps, { apply: false, by: "" }).catch(fail));
  api.post("/allocation/reset-to-crm-owners", { preHandler: requireRole("ops_admin") }, async (req) => resetToCrmOwners(deps, { apply: true, by: by(req) }).catch(fail));
  /**
   * Only the manager queue: each queued lead goes to the person who owns it in the CRM (Sales OS only; Zoho is not changed).
   * Owners who are not Sales OS reps keep their leads in the queue. GET = what would change, POST = do it (managers).
   */
  api.get("/allocation/queue/to-crm-owners", allDepartments, async () => resetToCrmOwners(deps, { apply: false, by: "", queueOnly: true }).catch(fail));
  api.post("/allocation/queue/to-crm-owners", allDepartments, async (req) => {
    const r = await resetToCrmOwners(deps, { apply: true, by: by(req), queueOnly: true }).catch(fail);
    req.activity = { details: { moved: r.moved, notARep: r.notARep.map((x) => `${x.owner} ${x.count}`).join(", "), byRep: r.moves.map((m) => `${m.to} ${m.count}`).join(", ") } };
    return r;
  });
  /** A test lead given straight to a tester (dialer tests): see assignTestLead. */
  api.post<{ Body: { leadId: string; rep: string } }>("/allocation/test-lead", { preHandler: requireRole("ops_admin") }, async (req) =>
    assignTestLead(deps, String(req.body?.leadId ?? ""), String(req.body?.rep ?? ""), by(req)).catch(fail));

  /** Move everyone's held leads as listed (equal shares). Only {apply: true} changes anything; the Zoho owner is never written. */
  api.post<{ Body: { moves?: unknown; apply?: unknown } }>("/allocation/move-held", allDepartments, async (req) => {
    const raw = Array.isArray(req.body?.moves) ? (req.body.moves as Array<{ from?: unknown; to?: unknown; leadIds?: unknown } | null>) : [];
    // A wrong lead list must never turn into "all of them".
    if (raw.some((m) => m?.leadIds !== undefined && (!Array.isArray(m.leadIds) || !m.leadIds.length || m.leadIds.some((x) => typeof x !== "string" || !x)))) throw new HttpError(400, "invalid", { message: "leadIds must be a list of lead ids" });
    const moves = raw.map((m) => ({ from: String(m?.from ?? ""), to: Array.isArray(m?.to) ? m.to.map(String) : [], ...(m?.leadIds !== undefined ? { leadIds: m.leadIds as string[] } : {}) }));
    const apply = req.body?.apply === true;
    const { leads, ...done } = await moveHeldLeads(deps, moves, { apply, by: by(req) }).catch(fail);
    const names = new Map((await loadConfig(deps)).reps.map((r) => [r.key, r.name]));
    const nm = (k: string) => names.get(k) ?? k;
    req.activity = apply
      ? { details: { moved: done.moved, skipped: done.skipped, moves: done.moves.map((m) => `${nm(m.from)} to ${nm(m.to)} ${m.total}`).join(", ") },
          records: leads.map((l) => ({ id: l.leadId, label: `Moved a held lead from ${nm(l.from)} to ${nm(l.to)}`, ok: true, ...(l.leadName ? { recordName: l.leadName } : {}), outcome: "moved" })) }
      : { label: "Previewed moving held leads (nothing changed)", details: { moved: 0 } };
    return done;
  });

  /**
   * The manager queue (leads nobody in their row could take). GET = what a hand-out would do, nothing is changed. POST = do it: people get the
   * leads by the usual rules (earlier misses ignored), up to 300 at a time; leads already called in Zoho leave the queue. Sales OS only: no Zoho owner is written.
   */
  api.get("/allocation/queue/hand-out", allDepartments, async (req) => {
    const { leads: _leads, ...preview } = await handOutQueue(deps, { apply: false, by: by(req) });
    return preview;
  });
  api.post("/allocation/queue/hand-out", allDepartments, async (req) => {
    const { leads, ...done } = await handOutQueue(deps, { apply: true, by: by(req) }).catch((e: unknown) => {
      const code = (e as Error).message;
      if (code === "allocation_off") throw new HttpError(409, code, { message: "Allocation is off. Turn it on in Rules first." });
      if (code === "calls_unchecked") throw new HttpError(409, code, { message: "Calls logged in Zoho could not be read just now, so nothing was given out (a lead someone already called would be handed out again). Try again in a minute." });
      return fail(e);
    });
    const names = new Map((await loadConfig(deps)).reps.map((r) => [r.key, r.name]));
    req.activity = {
      details: { handedOut: done.handedOut, alreadyCalled: done.alreadyCalled, stillWaiting: done.stillWaiting, capped: done.capped, byRep: done.byRep.map((r) => `${r.name} ${r.total}`).join(", ") },
      records: leads.map((l) => ({ id: l.leadId, label: `Gave a lead to ${names.get(l.rep) ?? l.rep} from the manager queue`, ok: true, ...(l.leadName ? { recordName: l.leadName } : {}), outcome: "handed_out" })),
    };
    return done;
  });

  /** Old-lead moves: what would move now (nothing is changed or read from Zoho), the receiving people, and the latest moves. */
  api.get("/allocation/old-leads", allDepartments, async () => oldLeadsPass(deps, false));
  /** Run the old-lead moves now (they also run after the lead sync, every 10 minutes, when switched on). */
  api.post("/allocation/old-leads/run", { preHandler: requireRole("ops_admin") }, async () => runOldLeadsNow(deps));
  /** Old leads moved to the signed-in rep in the last 14 days (their Today page). */
  api.get("/allocation/old-leads/mine", async (req) => {
    const cfg = await loadConfig(deps);
    const u = user(req);
    const rep = repKeyFor(cfg, { ...(u.email ? { email: u.email } : {}), ...(u.zohoUserId ? { zohoUserId: u.zohoUserId } : {}) });
    return rep ? movedTo(deps, rep) : [];
  });
}

/**
 * The allocated lead a dialer call to this number belongs to (dialers like UIC Dialer know only the number).
 * Among leads with the same last 10 digits that Sales OS allocated: open ones first, then the caller's rep, then the newest assignment.
 */
export async function allocatedLeadForPhone(deps: RouteCtx["deps"], phone: string, rep?: string): Promise<string | null> {
  const found = (await deps.stores.leadMirror?.byPhoneDigits([phone])) ?? [];
  if (!found.length) return null;
  const all = await loadAll(deps);
  const cands = found.map((l) => all[l.id]).filter((a): a is NonNullable<typeof a> => !!a);
  cands.sort((x, y) => Number(!!x.closed) - Number(!!y.closed) || Number(!!rep && y.rep === rep) - Number(!!rep && x.rep === rep) || y.assignedAt.localeCompare(x.assignedAt));
  return cands[0]?.leadId ?? null;
}

/**
 * Dialer call-log webhook (any provider): header x-dialer-secret, or an API key (x-api-key / Bearer) that acts for any
 * person or has a manager / admin role (logged in the API log like any key call);
 * body {leadId | phone, callId, startedAt?, durationSec?, recordingUrl?, rep?, outcome?, callbackAt?}. With only a phone number, the call goes to the
 * allocated lead with that number (see allocatedLeadForPhone); 404 {ok:false, error:"no_allocated_lead"} when there is none.
 * `outcome` (connected / no_answer / callback / not_fit / wrong_number, or "Interested", "Call back", "Not interested", "No answer") sets the
 * outcome in the same step; a callback needs callbackAt (a time with its zone, e.g. 2026-12-10T11:00:00+05:30). A bad outcome never loses the
 * call: it is logged and the answer says {outcomeError: "unknown_outcome" | "callback_time_required"}. A call's outcome is set once: a log
 * that comes again with another outcome keeps the first and answers {outcome: <the one kept>, outcomeError: "outcome_already_set"}.
 */
export function registerDialerWebhook(app: FastifyInstance, deps: RouteCtx["deps"]): void {
  app.post<{ Body: Record<string, unknown> }>("/dialer", async (req, reply) => {
    // An API key (x-api-key / Bearer) works instead of the secret: one that acts for any person, or a manager / admin key.
    const key = apiKeyFrom(req);
    if (key !== undefined) {
      const row = await checkApiKey(deps, req, reply, key, { rateLimit: false });
      if (!row) return reply;
      if (!row.actsForAny && row.role === "salesperson") {
        return reply.code(403).send({ error: "forbidden", message: "This API key acts for one person only; use a key that can act for any person, or a manager key" });
      }
    } else {
      const secret = deps.env.DIALER_WEBHOOK_SECRET;
      if (!secret || !safeEq(req.headers["x-dialer-secret"], secret)) return reply.code(401).send({ error: "unauthorized" });
    }
    const b = req.body ?? {};
    let leadId = String(b.leadId ?? b.lead_id ?? b.CustomField ?? "");
    const callId = String(b.callId ?? b.call_id ?? b.CallSid ?? "");
    const phone = String(b.phone ?? b.number ?? b.To ?? "").replace(/\D/g, "");
    if (!callId || (!leadId && phone.length < 10)) return reply.code(400).send({ error: "leadId_and_callId_required", message: "Send callId and either leadId or a phone number (at least 10 digits)" });
    if (!leadId) {
      leadId = (await allocatedLeadForPhone(deps, phone, typeof b.rep === "string" ? b.rep : undefined)) ?? "";
      if (!leadId) return reply.code(404).send({ ok: false, error: "no_allocated_lead", message: "No lead allocated in Sales OS has this phone number" });
    }
    const dur = Number(b.durationSec ?? b.duration ?? b.DialCallDuration);
    // The outcome is optional and never costs the call log: a word we don't know, or a callback without a time, is reported back and left out.
    const word = b.outcome;
    const outcome = word === undefined || word === null || word === "" ? undefined : parseOutcome(word);
    const callbackAt = typeof (b.callbackAt ?? b.callback_at) === "string" ? String(b.callbackAt ?? b.callback_at) : undefined;
    const callbackOk = !!callbackAt && !Number.isNaN(Date.parse(callbackAt));
    const outcomeError = outcome === null ? "unknown_outcome" : outcome === "callback" && !callbackOk ? "callback_time_required" : undefined;
    const applied = outcome && !outcomeError ? outcome : undefined;
    const done = await recordDialerCallDetailed(deps, {
      leadId, callId,
      ...(applied ? { outcome: applied, ...(applied === "callback" ? { callbackAt: callbackAt! } : {}) } : {}),
      ...(typeof b.startedAt === "string" && !Number.isNaN(Date.parse(b.startedAt)) ? { startedAt: new Date(b.startedAt).toISOString() } : {}),
      ...(Number.isFinite(dur) ? { durationSec: dur } : {}),
      ...(typeof (b.recordingUrl ?? b.RecordingUrl) === "string" ? { recordingUrl: String(b.recordingUrl ?? b.RecordingUrl) } : {}),
      ...(typeof b.rep === "string" ? { rep: b.rep } : {}),
    });
    const problem = outcomeError ?? (done.kept ? "outcome_already_set" : undefined);
    if (problem) deps.log.warn({ event: "dialer_outcome_ignored", leadId, callId, problem }, "the dialer's call log came with an outcome Sales OS could not use");
    return reply.code(done.ok ? 200 : 404).send({ ok: done.ok, leadId, ...(done.ok && done.outcome ? { outcome: done.outcome } : {}), ...(done.ok && problem ? { outcomeError: problem } : {}) });
  });
}
