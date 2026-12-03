/** Client + types for lead allocation, call timers and the dialer (service routes/allocation.ts). */
import { request } from "./api";

export type Tier = "A" | "B" | "C";
export type RepStatus = "active" | "leave" | "meeting";
export type CallOutcome = "connected" | "no_answer" | "callback" | "not_fit" | "wrong_number";
export interface Rep { key: string; name: string; email?: string; zohoUserId?: string; status: RepStatus; limits: Record<Tier, number>; /** Most new leads a day; 4.5 = at most 5. */ dailyCap?: number }
export interface AllocRow { id: string; label: string; tiers: Tier[]; types: string[]; reps: string[]; firstCallMin: number; reassignMin: number; roundRobin?: boolean; fewestThisMonth?: boolean; overflow?: string[] }
export interface AllocConfig { version: number; planVersion?: number; enabled: boolean; reps: Rep[]; rows: AllocRow[]; cursor: Record<string, number> }
export interface AllocEvent { at: string; kind: string; rep?: string; rowId?: string; skipped?: Array<{ rep: string; why: string }>; by?: string; reason?: string; detail?: string }
export interface Assignment {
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
}
export interface Mine { rep: string | null; status: RepStatus | null; open: Assignment[]; outcomePending: Assignment[]; callbacks: Assignment[] }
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
  board: () => request<Board>("GET", "/sapi/allocation/board"),
  mine: () => request<Mine>("GET", "/sapi/allocation/mine"),
  lead: (id: string) => request<Assignment | null>("GET", `/sapi/allocation/lead/${enc(id)}`),
  assign: (id: string, rep: string, reason: string) => request<Assignment>("POST", `/sapi/allocation/lead/${enc(id)}/assign`, { rep, reason }),
  call: (id: string) => request<{ status: string; dialUrl: string | null }>("POST", `/sapi/allocation/lead/${enc(id)}/call`),
  outcome: (id: string, outcome: CallOutcome, callbackAt?: string) => request<Assignment>("POST", `/sapi/allocation/lead/${enc(id)}/outcome`, { outcome, ...(callbackAt ? { callbackAt } : {}) }),
  zohoOwner: (id: string) => request<Assignment>("POST", `/sapi/allocation/lead/${enc(id)}/zoho-owner`),
  report: (days = 30) => request<Report>("GET", `/sapi/allocation/report?days=${days}`),
};

export const OUTCOME_LABEL: Record<CallOutcome, string> = { connected: "Connected", no_answer: "No answer", callback: "Call back", not_fit: "Not a fit", wrong_number: "Wrong number" };
export const STATUS_LABEL: Record<RepStatus, string> = { active: "Available", meeting: "In a meeting", leave: "On leave" };
export const SKIP_LABEL: Record<string, string> = { inactive: "inactive", leave: "on leave", meeting: "in a meeting", at_limit: "at limit", unknown_rep: "not set up", missed: "missed it" };

/** "4:12 left" / "overdue 3 min", from now to an ISO time. */
export function timeLeft(iso: string, now: number): { text: string; late: boolean; urgent: boolean } {
  const ms = Date.parse(iso) - now;
  const m = Math.floor(Math.abs(ms) / 60_000), s = Math.floor((Math.abs(ms) % 60_000) / 1000);
  const t = m >= 90 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}:${String(s).padStart(2, "0")}`;
  return ms < 0 ? { text: `${t} over`, late: true, urgent: true } : { text: `${t} left`, late: false, urgent: ms < 5 * 60_000 };
}
