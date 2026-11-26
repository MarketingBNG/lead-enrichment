/** Client + types for the Sales report (service routes/sales-report.ts). */
import { request } from "./api";

export type TierKey = "A" | "B" | "C" | "none";
export const SERVICES = ["incorporation", "tax_accounting", "virtual_office", "compliance", "bank_account", "canada", "cfo", "other"] as const;
export type ServiceKey = (typeof SERVICES)[number];
export const SERVICE_LABEL: Record<ServiceKey, string> = {
  incorporation: "Incorporation", tax_accounting: "Tax", virtual_office: "Virtual office", compliance: "Compliance",
  bank_account: "Bank account", canada: "Canada", cfo: "CFO", other: "Other",
};
export interface Cell { leads: number; converted: number; pct: number | null }
export interface RepRow {
  rep: string; name: string; leads: number; converted: number; pct: number | null;
  assigned: number; called: number; avgMinToFirstCall: number | null; pctWithinSla: number | null; misses: number;
  byTier: Record<TierKey, Cell>; byService: Record<ServiceKey, Cell>;
}
export interface SalesReport {
  month: string; generatedAt: string; source: "mirror" | "zoho" | "none"; capped: boolean; totalLeads: number;
  tiers: Array<{ tier: TierKey } & Cell>; tierFlag: string | null; reps: RepRow[]; minLeads: number;
  hints: { deals: string; calls: string | null; tiers: string | null };
}
export const salesReportApi = {
  get: (month: string, fresh = false) => request<SalesReport>("GET", `/sapi/sales-report?month=${encodeURIComponent(month)}${fresh ? "&fresh=1" : ""}`),
};
