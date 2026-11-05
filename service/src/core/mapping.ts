import { LeadStatus, OpportunityStage } from "../schemas/canonical.js";
import type { ZohoMapping } from "../config/schema.js";

function reverse(values: Record<string, string>, zohoValue: string): string | undefined {
  return Object.entries(values).find(([, v]) => v === zohoValue)?.[0];
}

/** Zoho picklist value -> canonical lead status; canonical values first, then the legacy map. null if unmapped. */
export function canonicalLeadStatus(zohoValue: string | null | undefined, zoho: Pick<ZohoMapping, "leadStatusValues" | "legacyLeadStatusMap">): LeadStatus | null {
  if (!zohoValue) return null;
  const c = reverse(zoho.leadStatusValues, zohoValue) ?? zoho.legacyLeadStatusMap[zohoValue] ?? undefined;
  const parsed = LeadStatus.safeParse(c);
  return parsed.success ? parsed.data : null;
}

export function zohoLeadStatus(canonical: LeadStatus, zoho: Pick<ZohoMapping, "leadStatusValues">): string {
  const v = zoho.leadStatusValues[canonical];
  if (!v) throw new Error(`No Zoho lead status configured for "${canonical}"`);
  return v;
}

export function canonicalStage(zohoValue: string | null | undefined, zoho: Pick<ZohoMapping, "stageValues" | "legacyStageMap">): OpportunityStage | null {
  if (!zohoValue) return null;
  const c = reverse(zoho.stageValues, zohoValue) ?? zoho.legacyStageMap[zohoValue] ?? undefined;
  const parsed = OpportunityStage.safeParse(c);
  return parsed.success ? parsed.data : null;
}

export function zohoStage(canonical: OpportunityStage, zoho: Pick<ZohoMapping, "stageValues">): string {
  const v = zoho.stageValues[canonical];
  if (!v) throw new Error(`No Zoho stage configured for "${canonical}"`);
  return v;
}
