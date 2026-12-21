/** Client + types for the Lead tracker (service routes/lead-tracker.ts). Read-only. */
import { request } from "./api";
import { deptParam } from "./department";

export type StepState = "done" | "not_recorded" | "unknown" | "not_applicable";
export interface FlowStep { key: string; label: string; state: StepState; at: string | null; detail: string | null; source: string }
export interface TrackedCall { at: string; direction: "inbound" | "outbound" | "missed" | null; by: string | null; durationSec: number | null; result: string | null; notes: string | null; recordingUrl: string | null; source: string }
export interface TrackedMessage {
  at: string; channel: "email" | "whatsapp" | "linkedin"; by: string | null; subject: string | null; outcome: string | null;
  direction: "out" | "in"; source: "sales_os_marked" | "mailbox"; alsoMarkedSent?: boolean; timeSource?: "server" | "header";
}
export interface MailboxCoverage { mailbox: string; state: "not_started" | "scanning" | "complete" | "failed" | "not_connected"; scanned?: number; coveredFrom?: string; coveredTo?: string; verified?: boolean; churn?: number; completedAt?: string; updatedAt?: string; problem?: string }
export type EmailTiming = "reliable" | "approximate";
export interface TrackedMeeting { at: string; title: string | null; summary: string; actionItems: string[]; transcriptUrl: string | null; budgetSignal: string | null }
export interface LeadTrack {
  id: string; name: string; company: string | null; owner: { key: string | null; name: string | null }; createdAt: string | null;
  classification: { tier: "A" | "B" | "C" | null; reason: string | null; source: string | null };
  abilityToPay: { revenueUsd: number | null; revenueRange: string | null; revenueBasis: string | null; businessStage: string | null; budgetSignal: string | null; clientCategory: string | null; segment: string | null };
  calls: TrackedCall[] | null; firstCall: { at: string; by: string | null } | null; messages: TrackedMessage[] | null;
  emailAfterCall: { at: string; minutesAfterCall: number; timing: EmailTiming; source: TrackedMessage["source"] } | null;
  mailbox: { provider: string; lastSyncAt: string | null; complete: boolean; coveredFrom: string | null; coveredTo: string | null; coversLead: boolean; coverage: MailboxCoverage[] } | null; whatsapp: { count: number; last: string | null } | null;
  followUps: { count: number; openTaskDue: string | null } | null; meetings: TrackedMeeting[] | null;
  notes: Array<{ at: string; title: string; body: string }>;
  quote: { amount: number; stage: string | null } | null;
  status: { raw: string | null; group: string | null; converted: boolean; dealStage: string | null; outcome: string | null };
  flow: FlowStep[]; unknowns: string[];
}
export interface TrackerRow {
  id: string; name: string; company: string | null; ownerKey: string; ownerName: string; createdAt: string | null;
  tier: "A" | "B" | "C" | null; called: boolean; calls: number; firstCallAt: string | null; minutesToFirstCall: number | null;
  emails: number; emailsMarked: number; emailsMailbox: number; emailsFromLead: number; whatsapps: number;
  minutesCallToEmail: number | null; emailTiming: EmailTiming | "unknown" | null; followUpDue: string | null; emailCovered: boolean | null;
  quote: number | null; status: string | null; group: string | null; converted: boolean;
}
export interface TrackerRep {
  key: string; name: string; leads: number; called: number; notCalled: number;
  emailsMarked: number; leadsWithEmailAfterCall: number; whatsappsMarked: number; mailboxEmailsSent: number; leadsEmailTimingUnknown: number; emailCoveragePartial: boolean;
  quoted: number; quotedValue: number; byGroup: Record<string, number>;
}
export interface TrackerOverview {
  available: boolean; generatedAt: string; days: number; from: string; capped: boolean; reps: TrackerRep[]; leads: TrackerRow[]; gaps: string[];
  mailbox: { provider: string; lastSyncAt: string | null; ambiguous: number; unmatched: number; complete: boolean; verified: boolean; coveredFrom: string | null; coveredTo: string | null; coversView: boolean; coverage: MailboxCoverage[] } | null;
  department?: { id: string; name: string };
}

export const leadTrackerApi = {
  overview: (days: number) => request<TrackerOverview>("GET", `/sapi/lead-tracker?days=${days}${deptParam("&")}`),
  lead: (id: string) => request<LeadTrack>("GET", `/sapi/lead-tracker/${encodeURIComponent(id)}${deptParam("?")}`),
};
