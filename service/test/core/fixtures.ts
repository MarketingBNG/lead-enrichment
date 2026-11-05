import type { EnrichedLeadInput, Lead, Opportunity, CrmUser } from "../../src/schemas/canonical.js";
import type { SlaConfig, PolicyConfig, IcpConfig, RoutingConfig } from "../../src/config/schema.js";

export const sla: SlaConfig = {
  timezone: "Asia/Kolkata",
  businessDays: [1, 2, 3, 4, 5],
  firstTouchBusinessDays: 1,
  followUp: { intervalBusinessDays: 3, steps: 4, channels: ["email", "linkedin", "call", "email"] },
  discoveryFollowUpHours: 24,
  proposalFollowUpBusinessDays: 3,
  staleDays: { lead: 7, opportunity: 14, highValueOpportunity: 5 },
  highValueAmountUsd: 10000,
  escalation: { ownerAfterHours: 24, managerAfterHours: 72 },
  nextActionMissingGraceHours: 4,
};

export const stageEvidence: Record<string, string[]> = {
  discovery: ["discovery.problemStatement", "discovery.stakeholders"],
  qualified_opportunity: ["discovery.problemStatement", "discovery.useCase", "discovery.timeline", "discovery.budgetSignal", "nextActionAt"],
  demo_presentation: ["stageEvidence", "nextActionAt"],
  proposal: ["amount", "stageEvidence", "nextActionAt"],
  negotiation: ["amount", "stageEvidence", "nextActionAt"],
  won: ["amount", "stageEvidence"],
  lost: ["lossReason"],
};

export const policy = {
  extraction: { commerciallyImportantFields: ["budgetSignal", "timeline", "stakeholders", "nextActionAt", "competitorAlternative"], autoApplyMinConfidence: "high" as const },
  stageEvidence,
} satisfies Pick<PolicyConfig, "extraction" | "stageEvidence">;

export const icp: IcpConfig = {
  version: "t",
  requiredFields: ["person.lastName", "company.name"],
  hardGates: [
    { name: "contactable", field: "person.email", op: "exists", failReason: "No verified email" },
    { name: "has_domain", field: "company.domain", op: "exists", failReason: "No company domain" },
    { name: "not_job_seeker", field: "person.title", op: "matches", value: "^(?!.*(student|intern|job seeker|looking for)).*$", failReason: "Not a buyer" },
  ],
  signals: [
    { name: "cross_border", field: "company.countries", op: "contains_any", value: ["US", "India"], weight: 30 },
    { name: "size", field: "company.employeeCount", op: "gte", value: 10, weight: 20 },
    { name: "not_too_large", field: "company.employeeCount", op: "lte", value: 2000, weight: 10 },
    { name: "finance_leader", field: "person.title", op: "matches", value: "(cfo|finance|founder)", weight: 25 },
    { name: "industry", field: "company.industry", op: "in", value: ["Software", "SaaS"], weight: 15 },
    { name: "bonus", field: "signals.hiring", op: "eq", value: true, weight: 50 },
  ],
  qualifyThreshold: 40,
  priority: { P1: 70, P2: 50 },
};

export const routing: RoutingConfig = {
  strategy: "segment_round_robin",
  respectCapacity: true,
  rules: [
    { name: "us", when: [{ field: "country", op: "in", value: ["US"] }], poolUserIds: ["u1", "u2", "u3"] },
    { name: "india", when: [{ field: "country", op: "in", value: ["IN"] }], poolUserIds: [] },
  ],
  defaultPoolUserIds: ["d1", "d2"],
};

export function user(id: string, over: Partial<CrmUser> = {}): CrmUser {
  return { id, name: id, email: `${id}@x.com`, role: "salesperson", active: true, segments: [], capacity: 10, ...over };
}

export function input(over: { person?: Partial<EnrichedLeadInput["person"]>; company?: Partial<EnrichedLeadInput["company"]>; signals?: EnrichedLeadInput["signals"] } = {}): EnrichedLeadInput {
  return {
    source: "apollo",
    sourceRecordId: "ap-1",
    enrichedAt: "2026-11-05T10:00:00Z",
    person: { firstName: "Asha", lastName: "Rao", title: "CFO", email: "asha@acme.com", linkedinUrl: "https://www.linkedin.com/in/asharao", ...over.person },
    company: { name: "Acme", domain: "acme.com", industry: "Software", employeeCount: 50, country: "US", countries: ["US", "IN"], ...over.company },
    signals: over.signals ?? {},
  };
}

export function lead(over: Partial<Lead> = {}): Lead {
  return {
    id: "L1", source: "apollo", company: "Acme", lastName: "Rao", status: "assigned", salesOsManaged: true,
    converted: false, consent: { emailOptOut: false, whatsappConsent: false }, ...over,
  };
}

export function opp(over: Partial<Opportunity> = {}): Opportunity {
  return { id: "O1", name: "Acme deal", stage: "discovery", salesOsManaged: true, discovery: {}, ...over };
}
