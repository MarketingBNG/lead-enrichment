/**
 * Lead allocation (developer brief §4–5): pure rules. Which row a lead uses, who in the row gets it (skipping reps who
 * are inactive, in a meeting or at their open-lead limit), the call timers, and what the SLA sweep should do next.
 * No Zoho writes here: assignment lives in Sales OS; the Zoho owner is only synced after a manager approves.
 */

export type Tier = "A" | "B" | "C";
export type LeadType = "direct" | "form" | "canada" | "us_tax" | "meta" | "linkedin" | "google" | "website" | "other";
export type RepStatus = "active" | "leave" | "meeting";
export type CallOutcome = "connected" | "no_answer" | "callback" | "not_fit" | "wrong_number";
export const CALL_OUTCOMES: readonly CallOutcome[] = ["connected", "no_answer", "callback", "not_fit", "wrong_number"];
/** The outcome words a dialer is likely to send, besides ours. Matched in lower case with spaces, dashes and underscores ignored. */
const OUTCOME_WORDS: Record<string, CallOutcome> = {
  connected: "connected", interested: "connected",
  noanswer: "no_answer", notanswered: "no_answer",
  callback: "callback",
  notfit: "not_fit", notinterested: "not_fit",
  wrongnumber: "wrong_number",
};
/** A call outcome from our word or a dialer's ("Interested", "Call back", "Not interested", "No answer"); null when it is neither. */
export function parseOutcome(word: unknown): CallOutcome | null {
  if (typeof word !== "string") return null;
  const k = word.toLowerCase().replace(/[\s_-]+/g, "");
  return Object.hasOwn(OUTCOME_WORDS, k) ? OUTCOME_WORDS[k]! : null; // not "constructor", "toString" ... from the prototype
}

export interface Rep {
  key: string;
  name: string;
  /** Matched to the signed-in user (email) and to Zoho users (id) for the Owner sync. */
  email?: string;
  zohoUserId?: string;
  status: RepStatus;
  /** Max open (not yet called) leads per tier; 0 = no limit. */
  limits: Record<Tier, number>;
  /** Most new leads a day (India day); unset or 0 = no daily cap. A fraction alternates (4.5 = 4, 5, 4, 5 ...: 4.5 a day on average). */
  dailyCap?: number;
  /** Gets exactly the new leads the CRM gives them, whatever their status or limits, and none from the rows. */
  crmLeadsOnly?: boolean;
}
export interface AllocRow {
  id: string;
  label: string;
  tiers: Tier[];
  types: LeadType[];
  reps: string[];
  /** Minutes to first call; reassign when no call by reassignMin. 0/0 = same day (end of the business day). */
  firstCallMin: number;
  reassignMin: number;
  /** Equal turns among the reps (Tier C) instead of first-in-row. */
  roundRobin?: boolean;
  /** The next lead goes to whoever has the fewest leads from this row this month (India month); a rep listed twice has a double share; ties by row order. */
  fewestThisMonth?: boolean;
  /** With fewestThisMonth: when the rep due next is at their daily cap, the lead goes to the fewest-this-month rep of this list instead. */
  overflow?: string[];
  /** Reps' open-lead limits do not apply in this row (leads keep going to the row's reps however many they hold). */
  noOpenLimit?: boolean;
  /** Leads of this row stay with the person they were given to: no call timer, so no reminder and never moved for "no call". */
  noReassign?: boolean;
  /** A new lead stays with its CRM owner when that person is in any row and not on leave (limits do not apply); otherwise picked as usual. */
  keepCrmOwner?: boolean;
}
/** Working time (IST) in which the call timers run. days: 0 = Sunday ... 6 = Saturday; hours are decimal hours of the day (10 = 10:00, 19 = 19:00). */
export interface WorkHours { days: number[]; startHour: number; endHour: number }
export interface AllocConfig {
  version: number; reps: Rep[]; rows: AllocRow[]; cursor: Record<string, number>; enabled: boolean; workHours?: WorkHours;
  /** Allocation plan the rows come from (2 = revised plan, Dec 2026). `version` counts saves, so it cannot tell. */
  planVersion?: number;
  /** Old-lead moves (core/old-leads.ts): off until switched on; unset = the defaults. */
  oldLeads?: Partial<import("./old-leads.js").OldLeadRules>;
  /** Call timers paused by a manager (POST /allocation/timers): no reminders or moves until resumed; resuming restarts every waiting lead's timers. */
  timersPaused?: { at: string; by: string };
  /** Set when timers were resumed for new leads only: leads given out before this time have no timer (see noTimer). */
  timersFrom?: string;
  /**
   * Call timers switched on for one department while the company-wide timers are paused (department id -> since when, by whom).
   * New leads only: a lead runs a timer when its holder is in the department and got it at or after `from`. Cleared by a company-wide resume.
   */
  deptTimers?: Record<string, { from: string; by: string }>;
  /**
   * Zoho owner sync, switched on in Allocation (absent = off). Only leads given out at or after `from` whose call timer runs get their
   * Zoho Lead Owner set to the rep holding them; past leads are never touched. Only the Owner field is written.
   */
  zohoOwnerSync?: { from: string; by: string };
  /** Departments (ids) whose people's leads never get their Zoho owner written. Kept while the sync is off, so switching it on again keeps it. */
  zohoOwnerSyncSkipDepts?: string[];
  /**
   * Stand-ins (rep key -> who takes their share of new leads, from which India day, YYYY-MM-DD). The rows stay as they are: the person's
   * turns, month count and daily cap still decide when a lead is theirs, then it goes to the stand-in with the fewest of their leads this
   * month. Works while the person is on leave. One step only (a stand-in's own stand-ins are not followed).
   */
  standIns?: Record<string, { to: string[]; from: string }>;
  /** Check-ins decide who gets new leads (services/attendance.ts). Absent = off; trial = only written down. */
  attendance?: { mode: "trial" | "on"; from: string; by: string };
  /** Never saved: who is away for this one pick. */
  away?: ReadonlySet<string>;
  /** When allocation was switched off: on switch-on, timers that ran out meanwhile restart (nobody is moved for the time it was off). */
  disabledAt?: string;
  /** Allocation switches itself on at this time (the first sweep after it). */
  enableAt?: string;
  /** Only leads that became Ready at or after this time are given out; earlier ones stay where they are (with their CRM owner). */
  newLeadsFrom?: string;
}

export interface Skip { rep: string; why: "inactive" | "leave" | "meeting" | "at_limit" | "at_daily_cap" | "unknown_rep" | "missed" | "crm_only" | "away" }
export interface AllocEvent {
  at: string;
  kind: "assigned" | "reassigned" | "manager_queue" | "override" | "call" | "outcome" | "warn_rep" | "warn_manager" | "miss" | "tier_change" | "zoho_sync" | "reopened";
  rep?: string;
  rowId?: string;
  skipped?: Skip[];
  by?: string;
  reason?: string;
  detail?: string;
  /** The person whose share this lead came from, when `rep` got it as their stand-in. */
  via?: string;
  /** The lead had waited since then for someone at work. */
  waited?: string;
}
export interface Assignment {
  /** Attendance: the holder is away since then (the timer waits and is moved on when they are back). */
  awaySince?: string;
  /** Attendance: the managers were told that this hand-out was not called and nobody else is at work (its assignedAt). */
  stayTold?: string;
  /** Attendance: the managers were told that this hand-out's holder is away (its assignedAt). */
  awayTold?: string;
  /**
   * Department timers: when the sweep first saw this lead's timer running, it restarted the timer from then (so joining a department,
   * or a move that kept assignedAt, never brings already-past deadlines). Kept through a company-wide "new leads only" resume.
   */
  timerArmed?: string;
  /** Department timers: the assignedAt of a lead that was already held when its timer could first run (no timer until it changes hands). */
  timerSkip?: string;
  leadId: string;
  leadName?: string;
  company?: string;
  tier: Tier;
  tierReason?: string;
  /** Tier comes from the form alone: no AI research was run. */
  formOnly?: boolean;
  leadType: LeadType;
  rowId: string | null;
  /** null = manager queue (everyone in the row was skipped). */
  rep: string | null;
  createdAt?: string;
  assignedAt: string;
  /** When the SLA clock started: assignedAt, or the next working time when it was assigned outside working hours. */
  slaStartAt?: string;
  slaDueAt: string;
  reassignAt: string;
  firstCallAt?: string;
  /** A call was placed and the outcome has not been picked yet: the rep must pick one before the next lead. */
  outcomePending?: boolean;
  outcome?: CallOutcome;
  callbackAt?: string;
  closed?: boolean;
  /** Why it is closed: not_ready = the lead left Ready (re-opens when it passes again); crm = closed/converted in Zoho; rep = rep outcome (not_fit / wrong_number). */
  closedReason?: "not_ready" | "crm" | "rep";
  /** Reps who already missed this lead (never given it again). */
  missedBy: string[];
  warned: { rep?: boolean; manager?: boolean };
  overrides: number;
  zohoOwnerSynced?: string;
  /** A test lead given by hand to a tester (POST /allocation/test-lead): no timers, moves, tier changes or reports; only a Zoho close or an outcome ends it. */
  test?: boolean;
  log: AllocEvent[];
  calls: Array<{ id: string; /** The dialer's own call id, when it differs from the console id. */ dialerId?: string; at: string; rep?: string; durationSec?: number; recordingUrl?: string; outcome?: CallOutcome; source: "dialer" | "console" | "zoho" }>;
}

const R = (key: string, name: string, dailyCap?: number): Rep => ({ key, name, status: "active", limits: { A: 15, B: 25, C: 40 }, ...(dailyCap ? { dailyCap } : {}) });
/** Config version of the revised allocation plan (CFO3 Lead Allocation revised, Dec 2026). Stored configs below it get these rows. */
export const ALLOC_PLAN_VERSION = 3; // 3: also re-applies the plan where a buggy load marked old rows as version 2
const ALL_TYPES: LeadType[] = ["direct", "form", "canada", "us_tax", "meta", "linkedin", "google", "website", "other"];
/**
 * Defaults: the revised plan (CFO3 Lead Allocation revised, Dec 2026). Every row: the next lead goes to whoever has the fewest leads
 * from that row this month. Debesh, Narpat and Hemlata are capped at 4.5 a day; their overflow goes to Prateek and Ravi. A lead not called within
 * 60 working minutes moves to the next rep. Canada leads go to Nikhil. Editable from Allocation; stored in Sales OS.
 */
export function defaultAllocConfig(): AllocConfig {
  const row = (id: string, label: string, tiers: Tier[], types: LeadType[], reps: string[], firstCallMin: number, overflow?: string[]): AllocRow =>
    ({ id, label, tiers, types, reps, firstCallMin, reassignMin: 60, fewestThisMonth: true, ...(overflow ? { overflow } : {}) });
  return {
    version: 1, planVersion: ALLOC_PLAN_VERSION, enabled: false, cursor: {}, workHours: { days: [1, 2, 3, 4, 5, 6], startHour: 10, endHour: 19 }, // Mon-Sat 10:00-19:00 IST // off until a manager fills in emails and switches it on
    reps: [R("sadhana", "Sadhana"), R("nafis", "Nafis Sir"), R("ravi", "Ravi"), R("prateek", "Prateek"), R("hardik", "Hardik"),
      R("kansingh", "KanSingh"), R("hemlata", "Hemlata", 4.5), R("madhu", "Madhu"), R("nikhil", "Nikhil"),
      R("debesh", "Debesh", 4.5), R("narpat", "Narpat", 4.5), R("amit", "Amit Sir")],
    rows: [
      row("canada", "Canada", ["A", "B", "C"], ["canada"], ["nikhil"], 5),
      row("a_meta", "Tier A Meta (ig, fb, WhatsApp, no source)", ["A"], ["meta", "form"], ["prateek", "ravi"], 5),
      row("b_meta", "Tier B Meta (ig, fb, WhatsApp, no source)", ["B"], ["meta", "form"], ["prateek", "ravi", "debesh", "narpat", "hemlata", "madhu"], 15, ["prateek", "ravi"]),
      row("c_meta", "Tier C Meta (ig, fb, WhatsApp, no source)", ["C"], ["meta", "form"], ["prateek", "ravi", "madhu", "debesh", "narpat", "hemlata"], 30, ["prateek", "ravi"]),
      row("ab_linkedin", "Tier A/B LinkedIn", ["A", "B"], ["linkedin"], ["amit", "sadhana"], 5),
      row("c_linkedin", "Tier C LinkedIn", ["C"], ["linkedin"], ["sadhana", "amit", "sadhana", "ravi"], 30), // Sadhana twice in the plan: a double share
      row("ab_google", "Tier A/B Google Ads", ["A", "B"], ["google"], ["ravi"], 5),
      row("c_google", "Tier C Google Ads", ["C"], ["google"], ["kansingh"], 30),
      row("website", "Landing page / website", ["A", "B", "C"], ["website", "other", "us_tax"], ["hardik"], 15),
      row("direct", "Calendly / referral (manual)", ["A", "B", "C"], ["direct"], ["sadhana"], 5),
    ],
  };
}
/** Every tier x type has its own row in the plan; ALL_TYPES is kept for callers that list them. */
export const LEAD_TYPES = ALL_TYPES;

/**
 * A stored config from before the revised plan: takes the plan's rows, adds the new reps (Debesh, Narpat, Amit Sir) and the daily caps,
 * and keeps everything a manager set on existing reps (email, Zoho user, status, limits) and the on/off switch and working hours.
 * Reps no longer in any row are kept (they may still hold open leads).
 */
export function migrateAllocConfig(cfg: AllocConfig): { cfg: AllocConfig; changed: boolean } {
  if ((cfg.planVersion ?? 0) >= ALLOC_PLAN_VERSION) return { cfg, changed: false };
  const d = defaultAllocConfig();
  // Plan 2 rows (first release of the plan) that a manager may have edited since: keep them, only give Tier C LinkedIn the plan's
  // double share for Sadhana if that row is still exactly as released. Old rows (no fewest-this-month) are replaced below.
  if (cfg.planVersion === 2 && cfg.rows.some((r) => r.fewestThisMonth)) {
    const rows = cfg.rows.map((r) => (r.id === "c_linkedin" && r.reps.join(",") === "sadhana,amit,ravi" ? { ...r, reps: ["sadhana", "amit", "sadhana", "ravi"] } : r));
    return { cfg: { ...cfg, version: (cfg.version ?? 0) + 1, planVersion: ALLOC_PLAN_VERSION, rows }, changed: true };
  }
  const reps = cfg.reps.map((r) => {
    const def = d.reps.find((x) => x.key === r.key);
    return def?.dailyCap && r.dailyCap === undefined ? { ...r, dailyCap: def.dailyCap } : r;
  });
  for (const r of d.reps) if (!reps.some((x) => x.key === r.key)) reps.push(r);
  return { cfg: { ...cfg, version: (cfg.version ?? 0) + 1, planVersion: ALLOC_PLAN_VERSION, reps, rows: d.rows, cursor: {} }, changed: true };
}

export interface LeadFacts { tier: Tier; source?: string; services: string[]; text: string }
/**
 * Lead type from the Zoho Lead Source (revised plan, Dec 2026): Canada (service or a Canada campaign), Calendly / referral / call /
 * email (manual), Google Ads, LinkedIn, Meta (ig, fb, WhatsApp), landing page / website; no source = "form" (Meta row); else "other"
 * (events, Excel imports, Smartlead...: the landing page / website row).
 */
export function leadTypeOf(f: LeadFacts): LeadType {
  const src = (f.source ?? "").trim().toLowerCase();
  if (f.services.includes("canada") || /canada/.test(src)) return "canada";
  if (/calendly|zoho bookings|referr|\bref\b|reference|^partner$|associate|existing client|(^|\b)(cold |phone )?call$|e-?mail|mail alias/.test(src)) return "direct";
  if (/google|adwords/.test(src)) return "google";
  // Zoho's source list has several spellings ("Incorporation LinkdIn", "LinkediIn").
  if (/link\w{0,3}in\b/.test(src)) return "linkedin";
  // "meta" also after an underscore or hyphen ("Trademark_Meta", "Meta-VCFO"), but not inside another word.
  if (/^(ig|fb)$|(^|[^a-z])meta($|[^a-z])|facebook|instagram|whats ?app/.test(src)) return "meta";
  if (/landing ?page|website|\bsite\b|web ?chat|seo/.test(src)) return "website";
  // No Zoho source (the form parser calls it "unknown") = the Meta rows, as the plan says ("no source").
  return src && src !== "-none-" && src !== "unknown" ? "other" : "form";
}

/**
 * Leads given to each rep this India month (in total and per row) and today. Every time a rep was given a lead counts (assigned,
 * moved to them after a miss, tier move, manager override), once per lead and rep: a lead moved away after a miss still counts for
 * the rep who missed it, so ignoring leads never makes a rep look less loaded.
 */
export interface RepLoads { month: Record<string, number>; today: Record<string, number>; byRow: Record<string, Record<string, number>>; day: string;
  /** Leads per share today (a stand-in's lead counts for the person they stand in for, as in byRow), and per share who got them this month. */
  shareToday?: Record<string, number>; byVia?: Record<string, Record<string, number>> }
const istIso = (t: number) => new Date(t + 330 * 60_000).toISOString();
export function repLoads(all: Assignment[], now: Date): RepLoads {
  const day = istIso(now.getTime()).slice(0, 10), month = day.slice(0, 7);
  const out: RepLoads = { month: {}, today: {}, byRow: {}, day, shareToday: {}, byVia: {} };
  // An assignment last given before this India month started has no event in it: skipped without reading its log.
  const monthStart = new Date(Date.parse(`${month}-01T00:00:00+05:30`)).toISOString();
  for (const a of all) {
    if (a.assignedAt < monthStart && !a.log.some((e) => e.at >= monthStart)) continue;
    const repMonth = new Set<string>(), repRow = new Set<string>(), repToday = new Set<string>(), shareToday = new Set<string>(), viaSeen = new Set<string>();
    // Placements before this one, to tell a bulk move that was handed straight back (nobody was given a lead).
    let last: AllocEvent | undefined, before: AllocEvent | undefined;
    for (const e of a.log) {
      const undone = e.kind === "override" && last?.reason === BULK_MOVE_REASON && before?.rep === e.rep;
      if (e.kind === "assigned" || e.kind === "reassigned" || e.kind === "override" || e.kind === "manager_queue") { before = last; last = e; }
      if (undone) continue;
      if (!e.rep || (e.kind !== "assigned" && e.kind !== "reassigned" && e.kind !== "override")) continue;
      // Not a lead given out: handed back to its CRM owner, a bulk move, an old-lead move, or a dialer test lead.
      if (e.kind === "override" && (e.reason === OWNER_RESET_REASON || e.reason === BULK_MOVE_REASON || e.by === "Old-lead move" || e.reason === "Test lead")) continue;
      const ms = Date.parse(e.at);
      if (!Number.isFinite(ms)) continue;
      const d = istIso(ms).slice(0, 10);
      if (d.slice(0, 7) !== month) continue;
      const row = e.rowId ?? a.rowId ?? "";
      if (!repMonth.has(e.rep)) { repMonth.add(e.rep); out.month[e.rep] = (out.month[e.rep] ?? 0) + 1; }
      const share = e.via ?? e.rep;
      if (row && !repRow.has(`${share}|${row}`)) { repRow.add(`${share}|${row}`); (out.byRow[row] ??= {})[share] = (out.byRow[row]![share] ?? 0) + 1; }
      if (e.via && !viaSeen.has(`${e.via}|${e.rep}`)) { viaSeen.add(`${e.via}|${e.rep}`); (out.byVia![e.via] ??= {})[e.rep] = (out.byVia![e.via]![e.rep] ?? 0) + 1; }
      if (d === day && !shareToday.has(share)) { shareToday.add(share); out.shareToday![share] = (out.shareToday![share] ?? 0) + 1; }
      if (d === day && !repToday.has(e.rep)) { repToday.add(e.rep); out.today[e.rep] = (out.today[e.rep] ?? 0) + 1; }
    }
  }
  return out;
}
/** Record one more lead given to `rep` in `rowId` (callers that pick several leads in one pass). */
export function addLoad(loads: RepLoads, rep: string, rowId: string | null, via?: string): void {
  loads.month[rep] = (loads.month[rep] ?? 0) + 1;
  loads.today[rep] = (loads.today[rep] ?? 0) + 1;
  const share = via ?? rep;
  if (rowId) (loads.byRow[rowId] ??= {})[share] = (loads.byRow[rowId]![share] ?? 0) + 1;
  const st = (loads.shareToday ??= {}); st[share] = (st[share] ?? 0) + 1;
  if (via) { const v = ((loads.byVia ??= {})[via] ??= {}); v[rep] = (v[rep] ?? 0) + 1; }
}
/** Who takes this person's share on that India day; null = themselves. */
export function standInsOf(cfg: Pick<AllocConfig, "standIns">, key: string, istDay: string | undefined): string[] | null {
  const s = cfg.standIns?.[key];
  return s?.to.length && istDay && istDay >= s.from ? s.to : null;
}
/** The India day of a time (YYYY-MM-DD). */
export const istDayOf = (t: Date): string => istIso(t.getTime()).slice(0, 10);
/**
 * Leads allowed today under a daily cap. A whole cap is used as is; a fractional one alternates so the month averages it
 * (4.5 = 4 on the 1st, 5 on the 2nd, 4 on the 3rd ...: about 117 in 26 working days).
 */
export function capToday(cap: number, istDay: string): number {
  if (Number.isInteger(cap)) return cap;
  const d = Number(istDay.slice(8, 10)) || 1;
  return Math.floor(cap * d) - Math.floor(cap * (d - 1));
}

export function rowFor(cfg: AllocConfig, tier: Tier, type: LeadType): AllocRow | null {
  return cfg.rows.find((r) => r.tiers.includes(tier) && r.types.includes(type)) ?? cfg.rows.find((r) => r.tiers.includes(tier)) ?? null;
}

/**
 * Pick the rep, with every skipped rep and why. Rows are tried in row order, in equal turns (roundRobin), or by fewest leads this
 * month (fewestThisMonth, needs `loads`): the rep with the fewest leads from THIS row this month gets the next one. A rep listed
 * twice in a row has a double share (count / times listed); ties go to the earlier name. A rep on leave, in a meeting, at an
 * open-lead limit or at the daily cap is skipped; a fewestThisMonth row with `overflow` gives a capped rep's lead to the overflow
 * reps (fewest first).
 */
export function pickRep(cfg: AllocConfig, row: AllocRow, tier: Tier, open: Record<string, Record<Tier, number>>, exclude: string[] = [], loads?: RepLoads):
  { rep: string | null; skipped: Skip[]; cursor?: number; via?: string } {
  const skipped: Skip[] = [];
  const reps = new Map(cfg.reps.map((r) => [r.key, r]));
  /** Why this person cannot take a lead themselves (their daily cap is checked per share, in `why`). */
  const personal = (key: string): Skip["why"] | null => {
    const r = reps.get(key);
    if (!r) return "unknown_rep";
    if (exclude.includes(key)) return "missed";
    if (r.crmLeadsOnly) return "crm_only";
    if (r.status === "leave") return "leave";
    if (r.status === "meeting") return "meeting";
    if (cfg.away?.has(key)) return "away";
    const lim = r.limits[tier] ?? 0;
    if (!row.noOpenLimit && lim > 0 && (open[key]?.[tier] ?? 0) >= lim) return "at_limit";
    return null;
  };
  /** Who gets a lead of this person's share: themselves, or the free stand-in with the fewest of their leads this month. */
  const taker = (key: string): string | null => {
    const to = standInsOf(cfg, key, loads?.day);
    if (!to) return key;
    const got = loads?.byVia?.[key] ?? {};
    return [...new Set(to)].filter((k) => !personal(k)).map((k, i) => ({ k, i })).sort((x, y) => (got[x.k] ?? 0) - (got[y.k] ?? 0) || x.i - y.i)[0]?.k ?? null;
  };
  const why = (key: string): Skip["why"] | null => {
    const to = standInsOf(cfg, key, loads?.day);
    const r0 = reps.get(key);
    const capped = !!loads && (r0?.dailyCap ?? 0) > 0 && ((loads.shareToday ?? loads.today)[key] ?? 0) >= capToday(r0!.dailyCap!, loads.day);
    // Done for today and gone home: still "done for today", so the row's overflow opens.
    if (!to) { const w = personal(key); if (w) return w === "away" && capped ? "at_daily_cap" : w; }
    // They already missed this lead: their own share is out too, so it never reaches their stand-ins.
    else if (exclude.includes(key)) return "missed";
    else if (!taker(key)) { const w = personal(to[0]!); return w === "away" && capped ? "at_daily_cap" : w; }
    return capped ? "at_daily_cap" : null;
  };
  const give = (key: string): { rep: string; via?: string } => { const t = taker(key)!; return t === key ? { rep: key } : { rep: t, via: key }; };
  if (row.fewestThisMonth && loads) {
    const counts = loads.byRow[row.id] ?? {};
    const share = (k: string) => Math.max(1, row.reps.filter((x) => x === k).length);
    const byFewest = (keys: string[]) => [...new Set(keys)].map((k, i) => ({ k, i, v: (counts[k] ?? 0) / share(k) }))
      .sort((x, y) => x.v - y.v || x.i - y.i).map((x) => x.k);
    for (const key of byFewest(row.reps)) {
      if (skipped.some((s) => s.rep === key)) continue;
      const w = why(key);
      if (!w) return { ...give(key), skipped };
      skipped.push({ rep: key, why: w });
      if (w === "at_daily_cap" && row.overflow?.length) {
        // The capped rep's lead goes to the overflow reps (e.g. Prateek and Ravi), fewest first.
        for (const o of byFewest(row.overflow)) {
          if (skipped.some((s) => s.rep === o)) continue;
          const wo = why(o);
          if (!wo) return { ...give(o), skipped };
          skipped.push({ rep: o, why: wo });
        }
      }
    }
    return { rep: null, skipped };
  }
  const n = row.reps.length;
  const start = row.roundRobin ? (cfg.cursor[row.id] ?? 0) % Math.max(n, 1) : 0;
  for (let i = 0; i < n; i++) {
    const idx = (start + i) % n;
    const key = row.reps[idx]!;
    if (skipped.some((s) => s.rep === key)) continue;
    const w = why(key);
    if (w) { skipped.push({ rep: key, why: w }); continue; }
    return { ...give(key), skipped, ...(row.roundRobin ? { cursor: (idx + 1) % n } : {}) };
  }
  return { rep: null, skipped };
}

const IST_MS = 330 * 60_000, DAY_MS = 86_400_000, HOUR_MS = 3_600_000;
/** Working hours are only applied when they make sense (at least one day, end after start); otherwise the clock runs around the clock. */
export const validWorkHours = (h?: WorkHours | null): h is WorkHours =>
  !!h && Array.isArray(h.days) && h.days.length > 0 && h.days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)
  && Number.isFinite(h.startHour) && Number.isFinite(h.endHour) && h.startHour >= 0 && h.endHour <= 24 && h.endHour > h.startHour;
const istDayStart = (t: number) => Math.floor((t + IST_MS) / DAY_MS) * DAY_MS; // local-day start as a "local ms" value
const dayWindow = (ds: number, h: WorkHours): [number, number] | null => (h.days.includes(new Date(ds).getUTCDay()) ? [ds + h.startHour * HOUR_MS, ds + h.endHour * HOUR_MS] : null);
/** Earliest working instant at or after t (epoch ms). */
export function nextWorkInstant(t: number, h: WorkHours): number {
  const l = t + IST_MS;
  let ds = istDayStart(t);
  for (let i = 0; i < 9; i++, ds += DAY_MS) {
    const w = dayWindow(ds, h);
    if (!w) continue;
    if (l < w[0]) return w[0] - IST_MS;
    if (l < w[1]) return t;
  }
  return t;
}
const workEnd = (t: number, h: WorkHours) => istDayStart(t) + h.endHour * HOUR_MS - IST_MS; // end of the working day that contains t
/** t plus `minutes` of working time. */
export function addWorkMinutes(t: number, minutes: number, h: WorkHours): number {
  let cur = nextWorkInstant(t, h), rem = minutes * 60_000;
  for (let i = 0; i < 4000; i++) {
    const we = workEnd(cur, h), avail = we - cur;
    if (rem <= avail) return cur + rem;
    rem -= avail; cur = nextWorkInstant(we, h);
  }
  return cur;
}
/** Working minutes between a and b (0 when b <= a). */
export function workMinutesBetween(a: number, b: number, h: WorkHours): number {
  let cur = nextWorkInstant(a, h), sum = 0;
  for (let i = 0; i < 4000 && cur < b; i++) {
    const we = workEnd(cur, h);
    sum += Math.min(we, b) - cur;
    cur = nextWorkInstant(we, h);
  }
  return sum / 60_000;
}

/**
 * Call timers. With working hours (default Mon-Sat 10:00-19:00 IST) the clock only runs inside them: a lead assigned at night or
 * on a Sunday starts its clock at the next opening. Same-day rows are due at the end of the working day (the next one when assigned
 * in the last hour). Without working hours: wall-clock minutes; same-day rows are due at 7 pm IST.
 */
export function timers(row: AllocRow | null, now: Date, hours?: WorkHours | null): { slaStartAt: string; slaDueAt: string; reassignAt: string } {
  const sameDay = !row || (row.firstCallMin === 0 && row.reassignMin === 0);
  if (!validWorkHours(hours)) {
    if (sameDay) {
      const ist = new Date(now.getTime() + 5.5 * 3600_000);
      const end = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate(), 19, 0) - 5.5 * 3600_000;
      const due = new Date(now.getTime() > end - 3600_000 ? end + 86_400_000 : end).toISOString();
      return { slaStartAt: now.toISOString(), slaDueAt: due, reassignAt: due };
    }
    return { slaStartAt: now.toISOString(), slaDueAt: new Date(now.getTime() + row!.firstCallMin * 60_000).toISOString(), reassignAt: new Date(now.getTime() + row!.reassignMin * 60_000).toISOString() };
  }
  const start = nextWorkInstant(now.getTime(), hours);
  if (sameDay) {
    let end = workEnd(start, hours);
    if (start > end - HOUR_MS) end = workEnd(nextWorkInstant(end, hours), hours);
    const due = new Date(end).toISOString();
    return { slaStartAt: new Date(start).toISOString(), slaDueAt: due, reassignAt: due };
  }
  return { slaStartAt: new Date(start).toISOString(), slaDueAt: new Date(addWorkMinutes(start, row!.firstCallMin, hours)).toISOString(), reassignAt: new Date(addWorkMinutes(start, row!.reassignMin, hours)).toISOString() };
}

/** A phone field may hold several numbers or an extension: the first valid number (7-15 digits, optional leading +), or "" when none is. */
export function normalizeDialNumber(raw: string | null | undefined): string {
  for (const part of String(raw ?? "").split(/[\/;,|&]|\s+(?:or|and)\s+/i)) {
    // "Mob: 98765 43210", "9876543210 (WhatsApp)": drop a leading label and a trailing note before the letter test.
    const s = part.replace(/^\s*[A-Za-z][A-Za-z .]*[:\-]?\s*(?=\+?\d)/, "").replace(/\s*\([A-Za-z][^)]*\)\s*$/, "").replace(/\(\s*0\s*\)/g, "").replace(/\s*(?:ext\.?|extn\.?|extension|x)\s*\d+.*$/i, "").trim();
    const plus = s.startsWith("+") || /^00(?!0)/.test(s);
    const digits = s.replace(/\D/g, "").replace(/^00/, "");
    if (/[A-Za-z]/.test(s)) continue; // "N/A 12": not a number
    if (digits.length >= 7 && digits.length <= 15) return (plus ? "+" : "") + digits;
  }
  return "";
}

/** Open = assigned, not closed, no call yet (what counts toward a rep's limit and the SLA). */
export const isOpen = (a: Assignment) => !a.closed && !a.firstCallAt && !!a.rep;
/** Already called in Zoho before anyone was given it (nobody's call: no rep on it, and earlier than the time it was given out). Not in a person's speed or SLA numbers. */
export const calledBeforeGiven = (a: Pick<Assignment, "firstCallAt" | "assignedAt" | "calls">): boolean =>
  !!a.firstCallAt && a.firstCallAt < a.assignedAt && a.calls.length > 0 && a.calls.every((c) => c.source === "zoho" && c.at < a.assignedAt); // by time, not by name: a Zoho call now names who made it
/** Reason logged when "Reset to CRM owners" hands a lead back to its CRM owner. */
export const OWNER_RESET_REASON = "Reset to the CRM owner";
/** Reason logged when a manager moves one person's held leads to others in one go (moveHeldLeads). Not new leads: outside limits and lead counts. */
export const BULK_MOVE_REASON = "Held leads moved to another person";
/** The rep holds this lead only because of the reset to CRM owners or a bulk move of held leads (no hand-out, move or override since). */
export function fromOwnerReset(a: Pick<Assignment, "rep" | "log">): boolean {
  for (let i = a.log.length - 1; i >= 0; i--) {
    const e = a.log[i]!;
    if (e.kind === "assigned" || e.kind === "reassigned" || e.kind === "override" || e.kind === "manager_queue")
      return e.kind === "override" && (e.reason === OWNER_RESET_REASON || e.reason === BULK_MOVE_REASON) && e.rep === a.rep;
  }
  return false;
}
/**
 * Open leads per rep and tier. mode "limit" (default) is what counts toward the open-lead limit: leads a rep holds only
 * because of the reset to CRM owners are left out, so that backlog does not block every new lead. "all" counts every open lead.
 */
export function openCounts(all: Assignment[], mode: "limit" | "all" = "limit"): Record<string, Record<Tier, number>> {
  const out: Record<string, Record<Tier, number>> = {};
  for (const a of all) if (isOpen(a) && (mode === "all" || !fromOwnerReset(a))) { const c = (out[a.rep!] ??= { A: 0, B: 0, C: 0 }); c[a.tier]++; }
  return out;
}

/**
 * Timers resumed for new leads only (cfg.timersFrom): a lead given to its holder before that moment has no timer
 * until it changes hands (handed out, moved, reassigned: those set assignedAt to now).
 */
export const noTimer = (a: Pick<Assignment, "assignedAt">, timersFrom?: string | null): boolean => !!timersFrom && a.assignedAt < timersFrom;

/** Armed for this hand-out: armed at or after it was given to its current holder (a later hand-over needs arming again). */
export const isArmed = (a: Pick<Assignment, "assignedAt" | "timerArmed">): boolean => !!a.timerArmed && a.timerArmed >= a.assignedAt;
/** The departments of a rep (by rep key); empty when in none. */
/** `keeps`: people whose leads never run a timer and are never moved automatically (services/allocation.ts protectedReps). */
export type DeptOfRep = ((repKey: string | null | undefined) => string[]) & { keeps?: ReadonlySet<string> };
/**
 * Whether this lead's call timer runs (reminders and moves).
 * - A lead of a row set to never move (noReassign): no timer at all.
 * - Company-wide timers running: every lead, except ones held from before a "new leads only" resume (noTimer).
 * - Company-wide timers paused: only a lead whose holder is in a department with its own timers on (cfg.deptTimers),
 *   given to them at or after that department's switch-on time.
 */
export function timerRuns(a: Pick<Assignment, "assignedAt" | "rep" | "timerArmed" | "timerSkip"> & Partial<Pick<Assignment, "rowId">>, cfg: Pick<AllocConfig, "timersPaused" | "timersFrom" | "deptTimers"> & Partial<Pick<AllocConfig, "rows">>, deptOf: DeptOfRep): boolean {
  if (a.rep && deptOf.keeps?.has(a.rep)) return false;
  if (a.rowId && cfg.rows?.some((r) => r.id === a.rowId && r.noReassign)) return false;
  // A lead a department's timer was already running for keeps it when timers resume company-wide for new leads only.
  if (!cfg.timersPaused) return isArmed(a) || !noTimer(a, cfg.timersFrom);
  if (a.timerSkip && a.timerSkip === a.assignedAt) return false; // held from before it could be timed: none until it changes hands
  // In several departments: runs when any of them has timers on and the lead came after that switch-on.
  return deptOf(a.rep).some((d) => { const on = cfg.deptTimers?.[d]; return !!on && a.assignedAt >= on.from; });
}
/** True while any lead could run a timer: company-wide timers running, or at least one department's switched on. */
export const anyTimersOn = (cfg: Pick<AllocConfig, "timersPaused" | "deptTimers">): boolean => !cfg.timersPaused || Object.keys(cfg.deptTimers ?? {}).length > 0;

/** What the sweep must do for one assignment right now. */
export function slaAction(a: Assignment, now: Date, hours?: WorkHours | null, timersFrom?: string | null): "none" | "warn_rep" | "warn_manager" | "reassign" {
  if (!isOpen(a) || noTimer(a, timersFrom)) return "none";
  const t0 = Date.parse(a.slaStartAt ?? a.assignedAt), t1 = Date.parse(a.reassignAt), t = now.getTime();
  if (t >= t1) return "reassign";
  const frac = validWorkHours(hours) ? workMinutesBetween(t0, t, hours) / Math.max(1 / 60, workMinutesBetween(t0, t1, hours)) : (t - t0) / Math.max(1, t1 - t0);
  if (frac >= 0.8 && !a.warned.manager) return "warn_manager";
  if (frac >= 0.5 && !a.warned.rep) return "warn_rep";
  return "none";
}

/** Speed-to-lead and misses per rep and tier (phase 4 reports). */
export function speedReport(all: Assignment[], sinceIso: string) {
  const rows = new Map<string, { rep: string; tier: Tier; leads: number; called: number; withinSla: number; totalMin: number; misses: number; overrides: number }>();
  const get = (rep: string, tier: Tier) => { const k = `${rep}|${tier}`; let r = rows.get(k); if (!r) rows.set(k, r = { rep, tier, leads: 0, called: 0, withinSla: 0, totalMin: 0, misses: 0, overrides: 0 }); return r; };
  const weekly = new Map<string, Record<string, number>>();
  for (const a of all) {
    if (a.assignedAt < sinceIso) continue;
    for (const e of a.log) {
      if (e.kind === "miss" && e.rep) {
        get(e.rep, a.tier).misses++;
        const d = new Date(Date.parse(e.at) + 330 * 60_000); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
        const wk = d.toISOString().slice(0, 10); const w = weekly.get(wk) ?? {}; w[e.rep] = (w[e.rep] ?? 0) + 1; weekly.set(wk, w);
      }
    }
    if (!a.rep || calledBeforeGiven(a)) continue;
    const r = get(a.rep, a.tier);
    r.leads++; r.overrides += a.log.filter((e) => e.kind === "override").length;
    if (a.firstCallAt) {
      r.called++;
      // From when the person was given the lead (not from when it was created: a lead handed out days later would show days to first call).
      const start = Date.parse(a.assignedAt);
      r.totalMin += Math.max(0, (Date.parse(a.firstCallAt) - start) / 60_000);
      if (a.firstCallAt <= a.slaDueAt) r.withinSla++;
    }
  }
  return {
    byRepTier: [...rows.values()].map((r) => ({ ...r, avgMinToFirstCall: r.called ? Math.round(r.totalMin / r.called) : null, pctWithinSla: r.leads ? Math.round((r.withinSla / r.leads) * 100) : null })),
    missesByWeek: [...weekly.entries()].sort(([a], [b]) => b.localeCompare(a)).map(([week, byRep]) => ({ week, byRep })),
  };
}
