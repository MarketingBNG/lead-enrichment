/**
 * Canonical data model (spec §5). Business logic speaks ONLY these types.
 * Provider payloads are mapped into these by adapters; Zoho field API names
 * live in config/zoho-mapping.yaml, never here.
 */
import { z } from "zod";

export const IsoDateTime = z.string().datetime({ offset: true });

/** §6.1 canonical lead statuses */
export const LeadStatus = z.enum([
  "new_enriched",
  "qualified",
  "assigned",
  "contacted",
  "engaged",
  "nurture",
  "disqualified",
]);
export type LeadStatus = z.infer<typeof LeadStatus>;

/** §6.2 canonical opportunity stages + post-won delivery stages already used in Zoho */
export const OpportunityStage = z.enum([
  "discovery",
  "qualified_opportunity",
  "demo_presentation",
  "proposal",
  "negotiation",
  "won",
  "lost",
  "delivery_in_progress",
  "delivery_completed",
  "deal_complete",
]);
export type OpportunityStage = z.infer<typeof OpportunityStage>;

export const ACTIVE_STAGES: readonly OpportunityStage[] = [
  "discovery",
  "qualified_opportunity",
  "demo_presentation",
  "proposal",
  "negotiation",
];
export const ACTIVE_LEAD_STATUSES: readonly LeadStatus[] = [
  "new_enriched",
  "qualified",
  "assigned",
  "contacted",
  "engaged",
];

export const LeadSource = z.enum(["apollo", "clay", "manual", "legacy"]);
export type LeadSource = z.infer<typeof LeadSource>;

export const Priority = z.enum(["P1", "P2", "P3"]);
export type Priority = z.infer<typeof Priority>;

export const Channel = z.enum(["email", "linkedin", "whatsapp", "call"]);
export type Channel = z.infer<typeof Channel>;

/** Reference to a CRM record, provider-agnostic. */
export const RecordType = z.enum(["lead", "contact", "account", "opportunity", "task", "event", "conversation"]);
export type RecordType = z.infer<typeof RecordType>;
export const RecordRef = z.object({ type: RecordType, id: z.string().min(1) });
export type RecordRef = z.infer<typeof RecordRef>;

export const ConsentFlags = z.object({
  emailOptOut: z.boolean().default(false),
  whatsappConsent: z.boolean().default(false),
});

/** Normalized person+company coming out of an enrichment adapter, before CRM write. */
export const EnrichedLeadInput = z.object({
  source: LeadSource,
  sourceRecordId: z.string().min(1),
  enrichedAt: IsoDateTime,
  person: z.object({
    firstName: z.string().optional(),
    lastName: z.string().min(1),
    title: z.string().optional(),
    email: z.string().email().optional(),
    phone: z.string().optional(),
    linkedinUrl: z.string().url().optional(),
    seniority: z.string().optional(),
  }),
  company: z.object({
    name: z.string().min(1),
    domain: z.string().optional(),
    industry: z.string().optional(),
    employeeCount: z.number().int().nonnegative().optional(),
    country: z.string().optional(),
    countries: z.array(z.string()).default([]),
    annualRevenueUsd: z.number().nonnegative().optional(),
  }),
  signals: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).prefault({}),
});
export type EnrichedLeadInput = z.infer<typeof EnrichedLeadInput>;

export const Lead = z.object({
  id: z.string(),
  source: LeadSource,
  sourceRecordId: z.string().optional(),
  company: z.string(),
  domain: z.string().optional(),
  firstName: z.string().optional(),
  lastName: z.string(),
  title: z.string().optional(),
  email: z.string().optional(),
  phone: z.string().optional(),
  /** Zoho Mobile when Phone is also filled and differs (phone holds Phone then). Used to match the lead with their website. */
  mobile: z.string().optional(),
  linkedinUrl: z.string().optional(),
  industry: z.string().optional(),
  employeeCount: z.number().optional(),
  country: z.string().optional(),
  icpFit: z.number().min(0).max(100).optional(),
  priority: Priority.optional(),
  ownerId: z.string().optional(),
  /** null when the record carries a legacy (non-canonical) status */
  status: LeadStatus.nullable(),
  legacyStatus: z.string().optional(),
  salesOsManaged: z.boolean().default(false),
  enrichedAt: IsoDateTime.optional(),
  lastContactedAt: IsoDateTime.optional(),
  /** Zoho Last_Activity_Time (read only): last call / task / email logged in Zoho. */
  lastActivityAt: IsoDateTime.optional(),
  nextAction: z.string().optional(),
  nextActionAt: IsoDateTime.optional(),
  disqualificationReason: z.string().optional(),
  nurtureReason: z.string().optional(),
  converted: z.boolean().default(false),
  /** Zoho Converted_Deal (read only): id of the Deal this lead became. */
  dealId: z.string().optional(),
  /** Zoho Converted_Date_Time (read only). */
  convertedAt: IsoDateTime.optional(),
  /** Snapshot of the converted Deal, copied by the lead mirror (read only; refreshed when the Deal changes in Zoho). */
  deal: z.lazy(() => DealSnapshot).optional(),
  consent: ConsentFlags.prefault({}),
  modifiedAt: IsoDateTime.optional(),
  /** Zoho form answers, read only (never written back). */
  servicesRequired: z.string().optional(),
  description: z.string().optional(),
  leadSource: z.string().optional(),
  clientCategory: z.string().optional(),
  /** Zoho lead answers read for reports (read only): loss reasons, tags, segment, campaign / UTM / ad / form. */
  lostReason: z.string().optional(),
  conversionFailureReason: z.string().optional(),
  qualificationTags: z.string().optional(),
  leadSegment: z.string().optional(),
  utmSource: z.string().optional(),
  utmMedium: z.string().optional(),
  utmCampaign: z.string().optional(),
  adCampaign: z.string().optional(),
  adSet: z.string().optional(),
  formName: z.string().optional(),
  campaignName: z.string().optional(),
  /** Earliest due date (yyyy-MM-dd) of the open Zoho Tasks on this lead, copied by the lead mirror; null = none open. */
  followUpAt: z.string().nullable().optional(),
  /** Calls logged in Zoho on this lead that already happened (copied by the lead mirror): count, first and last start time, who made the last. */
  zohoCalls: z.object({
    count: z.number(), first: z.string().nullable(), last: z.string().nullable(), lastBy: z.string().optional(),
    /** Calls from the lead that nobody answered: not counted above (nobody spoke to the lead). */
    missed: z.object({ count: z.number(), last: z.string() }).optional(),
    /** Newest time any call on the lead was logged or edited in Zoho (Zoho moves the lead's Last_Activity_Time then). */
    changedAt: z.string().optional(),
    /** Calls booked for later, and the newest one nobody made (core/booked-call.ts). Plans, not calls: never counted above. */
    booked: z.array(z.object({ at: z.string(), madeAt: z.string().nullable() })).optional(),
  }).optional(),
});
export type Lead = z.infer<typeof Lead>;

export const Contact = z.object({
  id: z.string(),
  accountId: z.string().optional(),
  firstName: z.string().optional(),
  lastName: z.string(),
  title: z.string().optional(),
  email: z.string().optional(),
  phone: z.string().optional(),
  linkedinUrl: z.string().optional(),
  ownerId: z.string().optional(),
  consent: ConsentFlags.prefault({}),
});
export type Contact = z.infer<typeof Contact>;

export const Account = z.object({
  id: z.string(),
  name: z.string(),
  domain: z.string().optional(),
  segment: z.string().optional(),
  industry: z.string().optional(),
  employeeCount: z.number().optional(),
  ownerId: z.string().optional(),
});
export type Account = z.infer<typeof Account>;

/** §9.1 discovery facts stored on an opportunity */
export const DiscoveryFacts = z.object({
  problemStatement: z.string().optional(),
  useCase: z.string().optional(),
  currentProcess: z.string().optional(),
  painImpact: z.string().optional(),
  stakeholders: z.array(z.string()).optional(),
  budgetSignal: z.enum(["unknown", "mentioned", "confirmed"]).optional(),
  timeline: z.enum(["now", "lt_30d", "d30_90", "later"]).optional(),
  objections: z.array(z.string()).optional(),
  competitorAlternative: z.string().optional(),
  nextStep: z.string().optional(),
  nextActionAt: IsoDateTime.optional(),
});
export type DiscoveryFacts = z.infer<typeof DiscoveryFacts>;

/** The Zoho Deal a converted lead became, as the lead mirror keeps it. `stage` is the raw Zoho Stage label. */
export const DealSnapshot = z.object({
  id: z.string(),
  name: z.string().optional(),
  stage: z.string().optional(),
  amount: z.number().optional(),
  closeTarget: z.string().optional(),
  ownerId: z.string().optional(),
  lossReason: z.string().optional(),
  stageEnteredAt: z.string().optional(),
  modifiedAt: z.string().optional(),
});
export type DealSnapshot = z.infer<typeof DealSnapshot>;

export const Opportunity = z.object({
  id: z.string(),
  name: z.string(),
  accountId: z.string().optional(),
  contactId: z.string().optional(),
  stage: OpportunityStage.nullable(),
  legacyStage: z.string().optional(),
  amount: z.number().optional(),
  closeTarget: z.string().optional(),
  ownerId: z.string().optional(),
  salesOsManaged: z.boolean().default(false),
  nextAction: z.string().optional(),
  nextActionAt: IsoDateTime.optional(),
  stageEvidence: z.string().optional(),
  lossReason: z.string().optional(),
  handoverStatus: z.enum(["pending", "in_progress", "confirmed"]).optional(),
  handoverOwnerId: z.string().optional(),
  discovery: DiscoveryFacts.prefault({}),
  discoveryConfidence: z.enum(["high", "medium", "low"]).optional(),
  stageEnteredAt: IsoDateTime.optional(),
  modifiedAt: IsoDateTime.optional(),
  lastActivityAt: IsoDateTime.optional(),
});
export type Opportunity = z.infer<typeof Opportunity>;

export const ActivityType = z.enum(["call", "email", "message", "task", "meeting", "note"]);
export const Activity = z.object({
  id: z.string(),
  type: ActivityType,
  channel: Channel.optional(),
  timestamp: IsoDateTime,
  ownerId: z.string().optional(),
  outcome: z.string().optional(),
  linked: RecordRef,
  subject: z.string().optional(),
});
export type Activity = z.infer<typeof Activity>;

/** Next Action = Zoho Task mirrored onto the parent record (§10). */
export const NextAction = z.object({
  id: z.string(),
  type: z.string(),
  subject: z.string(),
  dueAt: IsoDateTime,
  ownerId: z.string(),
  status: z.enum(["open", "done", "cancelled"]),
  source: z.enum(["system", "human"]),
  rationale: z.string().optional(),
  linked: RecordRef,
});
export type NextAction = z.infer<typeof NextAction>;

export const Confidence = z.enum(["high", "medium", "low"]);
export type Confidence = z.infer<typeof Confidence>;

export const CrmUser = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.enum(["salesperson", "manager", "ops_admin"]),
  active: z.boolean().default(true),
  segments: z.array(z.string()).default([]),
  capacity: z.number().int().positive().default(50),
  /** Zoho profile name (e.g. "Sales Team"); absent outside Zoho. */
  profile: z.string().optional(),
});
export type CrmUser = z.infer<typeof CrmUser>;
