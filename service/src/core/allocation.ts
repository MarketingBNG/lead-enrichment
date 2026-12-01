/**
 * Lead allocation (developer brief §4–5): pure rules. Which row a lead uses, who in the row gets it (skipping reps who
 * are inactive, in a meeting or at their open-lead limit), the call timers, and what the SLA sweep should do next.
 * No Zoho writes here: assignment lives in Sales OS; the Zoho owner is only synced after a manager approves.
 */

export type Tier = "A" | "B" | "C";
export type LeadType = "direct" | "form" | "canada" | "us_tax" | "meta" | "linkedin" | "website" | "other";
export type RepStatus = "active" | "leave" | "meeting";
export type CallOutcome = "connected" | "no_answer" | "callback" | "not_fit" | "wrong_number";

export interface Rep {
  key: string;
  name: string;
  /** Matched to the signed-in user (email) and to Zoho users (id) for the Owner sync. */
  email?: string;
  zohoUserId?: string;
  status: RepStatus;
  /** Max open (not yet called) leads per tier; 0 = no limit. */
  limits: Record<Tier, number>;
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
}
/** Working time (IST) in which the call timers run. days: 0 = Sunday ... 6 = Saturday; hours are decimal hours of the day (10 = 10:00, 19 = 19:00). */
export interface WorkHours { days: number[]; startHour: number; endHour: number }
export interface AllocConfig { version: number; reps: Rep[]; rows: AllocRow[]; cursor: Record<string, number>; enabled: boolean; workHours?: WorkHours }

export interface Skip { rep: string; why: "inactive" | "leave" | "meeting" | "at_limit" | "unknown_rep" | "missed" }
export interface AllocEvent {
  at: string;
  kind: "assigned" | "reassigned" | "manager_queue" | "override" | "call" | "outcome" | "warn_rep" | "warn_manager" | "miss" | "tier_change" | "zoho_sync" | "reopened";
  rep?: string;
  rowId?: string;
  skipped?: Skip[];
  by?: string;
  reason?: string;
  detail?: string;
}
export interface Assignment {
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
  log: AllocEvent[];
  calls: Array<{ id: string; /** The dialer's own call id, when it differs from the console id. */ dialerId?: string; at: string; rep?: string; durationSec?: number; recordingUrl?: string; outcome?: CallOutcome; source: "dialer" | "console" }>;
}

const R = (key: string, name: string): Rep => ({ key, name, status: "active", limits: { A: 15, B: 25, C: 40 } });
/** Defaults from the brief (CFO3 conversion report, Aug–Oct 2026). Editable from Ops; stored in Sales OS. */
export function defaultAllocConfig(): AllocConfig {
  return {
    version: 1, enabled: false, cursor: {}, workHours: { days: [1, 2, 3, 4, 5, 6], startHour: 10, endHour: 19 }, // Mon-Sat 10:00-19:00 IST // off until a manager fills in emails and switches it on
    reps: [R("sadhana", "Sadhana"), R("nafis", "Nafis Sir"), R("ravi", "Ravi"), R("prateek", "Prateek"), R("hardik", "Hardik"),
      R("kansingh", "KanSingh"), R("hemlata", "Hemlata"), R("madhu", "Madhu"), R("nikhil", "Nikhil")],
    rows: [
      { id: "a_direct", label: "Tier A direct enquiry / big deal", tiers: ["A"], types: ["direct"], reps: ["sadhana", "nafis", "prateek", "ravi"], firstCallMin: 5, reassignMin: 30 },
      { id: "ab_canada", label: "Canada", tiers: ["A", "B"], types: ["canada"], reps: ["ravi", "hardik"], firstCallMin: 5, reassignMin: 30 },
      { id: "ab_ustax", label: "US tax (ITIN, 5472, FBAR, 1120)", tiers: ["A", "B"], types: ["us_tax"], reps: ["ravi", "kansingh"], firstCallMin: 5, reassignMin: 30 },
      { id: "a_form", label: "Tier A form lead", tiers: ["A"], types: ["form", "meta", "linkedin", "website", "other"], reps: ["prateek", "madhu", "ravi", "kansingh"], firstCallMin: 5, reassignMin: 30 },
      { id: "b_meta", label: "Tier B Meta", tiers: ["B"], types: ["meta"], reps: ["ravi", "prateek", "madhu", "kansingh"], firstCallMin: 15, reassignMin: 45 },
      { id: "b_linkedin", label: "Tier B LinkedIn", tiers: ["B"], types: ["linkedin"], reps: ["madhu", "prateek", "hemlata"], firstCallMin: 15, reassignMin: 45 },
      { id: "b_website", label: "Tier B website / landing page", tiers: ["B"], types: ["website", "form", "direct", "other"], reps: ["sadhana", "madhu"], firstCallMin: 15, reassignMin: 45 },
      { id: "c_all", label: "Tier C", tiers: ["C"], types: ["direct", "form", "canada", "us_tax", "meta", "linkedin", "website", "other"], reps: ["hemlata", "hardik", "nikhil"], firstCallMin: 0, reassignMin: 0, roundRobin: true },
    ],
  };
}

export interface LeadFacts { tier: Tier; source?: string; services: string[]; text: string; bigDeal?: boolean; bigCompanyLinkedin?: boolean }
const US_TAX = /\b(itin|5472|fbar|1120|1040|us tax|irs)\b/i;
/** Lead type from the source and form (direct enquiry beats channel; Canada and US tax are specialist rows). */
export function leadTypeOf(f: LeadFacts): LeadType {
  const src = (f.source ?? "").toLowerCase();
  if (f.services.includes("canada")) return "canada";
  if (US_TAX.test(f.text) && !f.services.includes("incorporation")) return "us_tax";
  if (/call|phone|calendly|e-?mail|referr/.test(src) || f.bigDeal || f.bigCompanyLinkedin) return "direct";
  if (/meta|facebook|instagram/.test(src)) return "meta";
  if (/linkedin/.test(src)) return "linkedin";
  if (/website|landing|google|seo/.test(src)) return "website";
  return src ? "other" : "form";
}

export function rowFor(cfg: AllocConfig, tier: Tier, type: LeadType): AllocRow | null {
  return cfg.rows.find((r) => r.tiers.includes(tier) && r.types.includes(type)) ?? cfg.rows.find((r) => r.tiers.includes(tier)) ?? null;
}

/** Pick the rep: first eligible in row order (or next in equal turns), with every skipped rep and why. */
export function pickRep(cfg: AllocConfig, row: AllocRow, tier: Tier, open: Record<string, Record<Tier, number>>, exclude: string[] = []):
  { rep: string | null; skipped: Skip[]; cursor?: number } {
  const skipped: Skip[] = [];
  const reps = new Map(cfg.reps.map((r) => [r.key, r]));
  const n = row.reps.length;
  const start = row.roundRobin ? (cfg.cursor[row.id] ?? 0) % Math.max(n, 1) : 0;
  for (let i = 0; i < n; i++) {
    const idx = (start + i) % n;
    const key = row.reps[idx]!;
    const r = reps.get(key);
    if (!r) { skipped.push({ rep: key, why: "unknown_rep" }); continue; }
    if (exclude.includes(key)) { skipped.push({ rep: key, why: "missed" }); continue; }
    if (r.status === "leave") { skipped.push({ rep: key, why: "leave" }); continue; }
    if (r.status === "meeting") { skipped.push({ rep: key, why: "meeting" }); continue; }
    const lim = r.limits[tier] ?? 0;
    if (lim > 0 && (open[key]?.[tier] ?? 0) >= lim) { skipped.push({ rep: key, why: "at_limit" }); continue; }
    return { rep: key, skipped, ...(row.roundRobin ? { cursor: (idx + 1) % n } : {}) };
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
export function openCounts(all: Assignment[]): Record<string, Record<Tier, number>> {
  const out: Record<string, Record<Tier, number>> = {};
  for (const a of all) if (isOpen(a)) { const c = (out[a.rep!] ??= { A: 0, B: 0, C: 0 }); c[a.tier]++; }
  return out;
}

/** What the sweep must do for one assignment right now. */
export function slaAction(a: Assignment, now: Date, hours?: WorkHours | null): "none" | "warn_rep" | "warn_manager" | "reassign" {
  if (!isOpen(a)) return "none";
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
    if (!a.rep) continue;
    const r = get(a.rep, a.tier);
    r.leads++; r.overrides += a.log.filter((e) => e.kind === "override").length;
    if (a.firstCallAt) {
      r.called++;
      const start = Date.parse(a.createdAt ?? a.assignedAt);
      r.totalMin += Math.max(0, (Date.parse(a.firstCallAt) - start) / 60_000);
      if (a.firstCallAt <= a.slaDueAt) r.withinSla++;
    }
  }
  return {
    byRepTier: [...rows.values()].map((r) => ({ ...r, avgMinToFirstCall: r.called ? Math.round(r.totalMin / r.called) : null, pctWithinSla: r.leads ? Math.round((r.withinSla / r.leads) * 100) : null })),
    missesByWeek: [...weekly.entries()].sort(([a], [b]) => b.localeCompare(a)).map(([week, byRep]) => ({ week, byRep })),
  };
}
