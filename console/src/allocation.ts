/** Client + types for lead allocation, call timers and the dialer (service routes/allocation.ts). */
import { request } from "./api";
import { deptParam } from "./department";

export type Tier = "A" | "B" | "C";
export type RepStatus = "active" | "leave" | "meeting";
export type CallOutcome = "connected" | "no_answer" | "callback" | "not_fit" | "wrong_number";
export interface Rep { key: string; name: string; email?: string; zohoUserId?: string; status: RepStatus; limits: Record<Tier, number>; /** Most new leads a day; 4.5 = at most 5. */ dailyCap?: number; /** Gets exactly the new leads Zoho gives them, none from the rows. */ crmLeadsOnly?: boolean }
export interface AllocRow { id: string; label: string; tiers: Tier[]; types: string[]; reps: string[]; firstCallMin: number; reassignMin: number; roundRobin?: boolean; fewestThisMonth?: boolean; overflow?: string[]; /** Leads stay with the person they were given to: no call timer. */ noReassign?: boolean; /** New leads stay with their CRM owner. */ keepCrmOwner?: boolean }
export interface OldLeadRules { enabled: boolean; since: string; untouchedHours: number; closedHours: number; closedTo: string; followUpDays: number; followUpPerDay: number; followUpTo: [string, string]; secondRoundDays: number }
export interface AllocConfig { version: number; planVersion?: number; enabled: boolean; reps: Rep[]; rows: AllocRow[]; cursor: Record<string, number>; /** Who takes a person's share of new leads, from which India day. */ standIns?: Record<string, { to: string[]; from: string }>; oldLeads?: Partial<OldLeadRules> }
export type OldRule = "untouched" | "dead" | "lost" | "followup";
export interface OldMove { rule: OldRule; round: number; from: string | null; to: string; toRep: string; at: string; leadName?: string; leadId: string }
export interface OldLeadsPreview {
  enabled: boolean; readOnly: boolean; since: string;
  targets: Array<{ rep: string; name: string; zohoUserId: string | null }>;
  counts: Record<OldRule, { due: number; waiting: number; checking: number; blocked: number }>;
  followUpPerDay?: number;
  movedToday: number; movedTotal?: number; recent: OldMove[]; lastRunAt: string | null; lastError: string | null;
}
export const OLD_RULE_LABEL: Record<OldRule, string> = { untouched: "Untouched, not called in 24 hours", dead: "Dead lead", lost: "Lead lost", followup: "Follow-up, no contact for 90+ days" };
/** Check-ins from Zoho People for allocation. */
export interface AttendanceView {
  connected: boolean; /** The Zoho People client is set up, so an admin can connect. */ canConnect?: boolean; connection?: { at: string; by: string } | null; mode: "off" | "trial" | "on"; from: string | null; by: string | null;
  people: Array<{ key: string; name: string; state: "in" | "out" | "unknown"; at: string | null }>;
  waiting: Array<{ leadId: string; since: string; tier: Tier; leadName?: string }>;
  trial: Array<{ at: string; leadId: string; leadName?: string; actual: string | null; would: string | null; why?: string }>;
}
export interface AllocEvent { at: string; kind: string; rep?: string; rowId?: string; skipped?: Array<{ rep: string; why: string }>; by?: string; reason?: string; detail?: string }
export interface Assignment {
  /** Given out before timers were resumed for new leads only: no timer (no countdown, never moved). */
  noTimer?: boolean;
  leadId: string; leadName?: string; company?: string; tier: Tier; tierReason?: string; formOnly?: boolean; leadType: string; rowId: string | null; rep: string | null;
  createdAt?: string; assignedAt: string; slaDueAt: string; reassignAt: string; firstCallAt?: string; outcomePending?: boolean; outcome?: CallOutcome;
  callbackAt?: string; closed?: boolean; missedBy: string[]; overrides: number; zohoOwnerSynced?: string; log: AllocEvent[];
  calls: Array<{ id: string; at: string; rep?: string; durationSec?: number; recordingUrl?: string; outcome?: CallOutcome; source: string }>;
  repName?: string | null; row?: string | null;
}
export interface Board {
  reps: Array<{ key: string; name: string; status: RepStatus; open: Record<Tier, number>; limits: Record<Tier, number>; atLimit: Tier[]; today?: number; month?: number; dailyCap?: number; todayCap?: number; rows?: string[] }>;
  atRisk: Assignment[]; managerQueue: Assignment[]; open: Assignment[];
  overrides: Array<{ leadId: string; leadName?: string; overrides: AllocEvent[] }>;
  /** Call timers paused by a manager: no reminders or moves until resumed. */
  timersPaused?: { at: string; by: string } | null;
  /** Timers resumed for new leads only since then (leads held before keep no timer). */
  timersFrom?: string | null;
  /** Departments running their own call timers (new leads only) while the company-wide timers are paused. */
  deptTimers?: Record<string, { from: string; by: string }>;
  /** Zoho owner sync: on since `from` (new leads with a timer only), or null when off. */
  zohoOwnerSync?: { from: string; by: string } | null;
  /** Names of the departments left out of the owner sync. */
  zohoOwnerSyncSkips?: string[];
  /** Set when the board is narrowed to one department. */
  department?: { id: string; name: string };
}
/** What handing out the manager queue does (GET = preview, POST = done). Sales OS only: no Zoho owner changes. */
/** Queued leads given to their CRM owner (mirrors OwnerReset in the service). */
export interface QueueToOwners {
  applied: boolean; open: number; unchanged: number; moved: number;
  moves: Array<{ from: string; to: string; count: number }>;
  notARep: Array<{ owner: string; count: number }>;
  notInCopy: number;
}
export interface QueueHandOut {
  applied: boolean; callsChecked: boolean; waiting: number; alreadyCalled: number; handedOut: number; stillWaiting: number; capped: boolean; max: number;
  byRep: Array<{ rep: string; name: string; A: number; B: number; C: number; total: number }>;
}
export interface Mine { rep: string | null; status: RepStatus | null; timersPaused?: boolean; open: Assignment[]; outcomePending: Assignment[]; callbacks: Assignment[] }
export interface Report {
  days: number;
  byRepTier: Array<{ rep: string; tier: Tier; leads: number; called: number; withinSla: number; misses: number; overrides: number; avgMinToFirstCall: number | null; pctWithinSla: number | null }>;
  missesByWeek: Array<{ week: string; byRep: Record<string, number> }>;
  outcomes: Array<{ rep: string; tier: Tier } & Partial<Record<CallOutcome, number>>>;
}

const enc = encodeURIComponent;
export const alloc = {
  config: () => request<AllocConfig>("GET", "/sapi/allocation/config"),
  saveConfig: (c: AllocConfig) => request<AllocConfig>("PUT", "/sapi/allocation/config", c),
  setStatus: (key: string, status: RepStatus) => request<Rep>("POST", `/sapi/allocation/reps/${enc(key)}/status`, { status }),
  board: () => request<Board>("GET", `/sapi/allocation/board${deptParam("?")}`).then(notePaused),
  mine: () => request<Mine>("GET", "/sapi/allocation/mine").then(notePaused),
  lead: (id: string) => request<Assignment | null>("GET", `/sapi/allocation/lead/${enc(id)}`).then(notePaused),
  assign: (id: string, rep: string, reason: string) => request<Assignment>("POST", `/sapi/allocation/lead/${enc(id)}/assign`, { rep, reason }),
  call: (id: string) => request<{ status: string; dialUrl: string | null }>("POST", `/sapi/allocation/lead/${enc(id)}/call`),
  outcome: (id: string, outcome: CallOutcome, callbackAt?: string) => request<Assignment>("POST", `/sapi/allocation/lead/${enc(id)}/outcome`, { outcome, ...(callbackAt ? { callbackAt } : {}) }),
  zohoOwner: (id: string) => request<Assignment>("POST", `/sapi/allocation/lead/${enc(id)}/zoho-owner`),
  report: (days = 30) => request<Report>("GET", `/sapi/allocation/report?days=${days}${deptParam("&")}`),
  handOutPreview: () => request<QueueHandOut>("GET", "/sapi/allocation/queue/hand-out"),
  handOut: () => request<QueueHandOut>("POST", "/sapi/allocation/queue/hand-out"),
  toOwnersPreview: () => request<QueueToOwners>("GET", "/sapi/allocation/queue/to-crm-owners"),
  toOwners: () => request<QueueToOwners>("POST", "/sapi/allocation/queue/to-crm-owners"),
  attendance: () => request<AttendanceView>("GET", "/sapi/allocation/attendance"),
  setAttendance: (mode: AttendanceView["mode"]) => request<AttendanceView>("POST", "/sapi/allocation/attendance", { mode }),
  connectPeople: () => request<{ url: string }>("POST", "/sapi/allocation/attendance/connect", {}),
  disconnectPeople: () => request<{ revokedAtZoho: boolean }>("DELETE", "/sapi/allocation/attendance/connection"),
  giveWaitingNow: () => request<{ given: number; stillWaiting: number }>("POST", "/sapi/allocation/attendance/give-now", {}),
  setZohoOwnerSync: (on: boolean) => request<{ zohoOwnerSync: { from: string; by: string } | null }>("POST", "/sapi/allocation/zoho-owner-sync", { on }),
  setDeptTimers: (departmentId: string, on: boolean) => request<{ deptTimers: Record<string, { from: string; by: string }> }>("POST", "/sapi/allocation/timers/department", { departmentId, on }),
  setTimersPaused: (paused: boolean, newOnly = false) => request<{ paused: boolean; at: string | null; restarted: number; withoutTimer: number }>("POST", "/sapi/allocation/timers", { paused, ...(newOnly ? { newOnly: true } : {}) }),
  oldLeads: () => request<OldLeadsPreview>("GET", "/sapi/allocation/old-leads"),
  oldLeadsMine: () => request<OldMove[]>("GET", "/sapi/allocation/old-leads/mine"),
};

export const OUTCOME_LABEL: Record<CallOutcome, string> = { connected: "Connected", no_answer: "No answer", callback: "Call back", not_fit: "Not a fit", wrong_number: "Wrong number" };
export const STATUS_LABEL: Record<RepStatus, string> = { active: "Available", meeting: "In a meeting", leave: "On leave" };
export const SKIP_LABEL: Record<string, string> = { inactive: "not active", leave: "on leave", meeting: "in a meeting", at_limit: "too many open leads", unknown_rep: "not in the People list", at_daily_cap: "reached today's new-lead limit", away: "not checked in", crm_only: "gets only Zoho's leads", missed: "did not call in time" };

/** "4:12 left" / "overdue 3 min", from now to an ISO time. */
/** Set from the last board / own-list / lead read: while a manager has paused the call timers, countdowns say so instead of running out. */
let timersPausedNow = false;
const notePaused = <T,>(v: T): T => { const p = (v as { timersPaused?: unknown } | null)?.timersPaused; if (p !== undefined) timersPausedNow = !!p; return v; };
export function timeLeft(iso: string, now: number, noTimer = false): { text: string; late: boolean; urgent: boolean } {
  // The server marks every lead whose timer is not running (noTimer). A lead with a running timer (e.g. its department's timers are on) counts down.
  if (noTimer) return { text: "No timer", late: false, urgent: false };
  const ms = Date.parse(iso) - now;
  const m = Math.floor(Math.abs(ms) / 60_000), s = Math.floor((Math.abs(ms) % 60_000) / 1000);
  const t = m >= 90 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}:${String(s).padStart(2, "0")}`;
  return ms < 0 ? { text: `${t} overdue`, late: true, urgent: true } : { text: `${t} left`, late: false, urgent: ms < 5 * 60_000 };
}
