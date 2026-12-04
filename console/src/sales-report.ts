/** Client + types for the Sales report (service routes/sales-report.ts). */
import { request } from "./api";

export type TierKey = "A" | "B" | "C" | "none";
export const SERVICES = ["incorporation", "tax_accounting", "virtual_office", "compliance", "bank_account", "canada", "cfo", "other"] as const;
export type ServiceKey = (typeof SERVICES)[number];
export const SERVICE_LABEL: Record<ServiceKey, string> = {
  incorporation: "Incorporation", tax_accounting: "Tax", virtual_office: "Virtual office", compliance: "Compliance",
  bank_account: "Bank account", canada: "Canada", cfo: "CFO", other: "Other",
};
export interface Cell { leads: number; converted: number; pct: number | null; won?: number; wonPct?: number | null }
export interface RepRow {
  rep: string; name: string; leads: number; converted: number; pct: number | null;
  assigned: number; called: number; avgMinToFirstCall: number | null; pctWithinSla: number | null; misses: number;
  /** Optional: older servers do not send deal outcomes. */
  won?: number; wonPct?: number | null; lost?: number; wonValue?: number;
  byTier: Record<TierKey, Cell>; byService: Record<ServiceKey, Cell>;
}
export interface ReasonRow { reason: string; kind: "lead_lost" | "conversion_failed" | "deal_lost"; leads: number }
export interface SourceRow { key: string; leads: number; converted: number; pct: number | null; won: number; wonPct: number | null; wonValue: number }
export interface DealStageRow { stage: string; outcome: "won" | "lost" | "open"; deals: number; value: number }
export interface SalesReport {
  month: string; generatedAt: string; source: "mirror" | "zoho" | "none"; capped: boolean; conversionAvailable?: boolean; totalLeads: number;
  tiers: Array<{ tier: TierKey } & Cell>; tierFlag: string | null; allocationEnabled?: boolean; reps: RepRow[]; dealStages?: DealStageRow[]; wonValueAvailable?: boolean; reasons?: ReasonRow[]; campaigns?: SourceRow[]; sources?: SourceRow[]; minLeads: number;
  hints: { deals: string; calls: string | null; tiers: string | null };
}
export interface OwnerWorkloadRow { owner: string; name: string; zohoId?: string | null; open: number; untouched: number; untouchedOver7d: number; calledUntouched?: number; followUpsDue: number }
export interface OwnerWorkload {
  available: boolean; generatedAt: string; allocationEnabled: boolean; capped: boolean; rows: OwnerWorkloadRow[];
  totals: { open: number; untouched: number; untouchedOver7d: number; calledUntouched?: number; followUpsDue: number };
}
export interface StatusChanges {
  available: boolean; from: string; to: string; days: number; total: number; trackedSince: string | null;
  byOwner: Array<{ owner: string; name: string; changes: number; toStatus: Record<string, number> }>;
  byStatus: Array<{ status: string; n: number }>;
  recent: Array<{ leadId: string; leadName: string | null; from: string | null; to: string | null; at: string; owner: string; ownerName: string }>;
}
export const salesReportApi = {
  statusChanges: (days: number) => request<StatusChanges>("GET", `/sapi/status-changes?days=${days}`),
  workload: (fresh = false) => request<OwnerWorkload>("GET", `/sapi/owner-workload${fresh ? "?fresh=1" : ""}`),
  get: (month: string, fresh = false) => request<SalesReport>("GET", `/sapi/sales-report?month=${encodeURIComponent(month)}${fresh ? "&fresh=1" : ""}`),
};
