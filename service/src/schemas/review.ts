/** Human-in-the-loop review items (spec §11) shown in the review console. */
import { z } from "zod";
import { Channel, Confidence, DiscoveryFacts, IsoDateTime, OpportunityStage, RecordRef } from "./canonical.js";

export const ReviewKind = z.enum([
  "lead_quality",        // ambiguous match / invalid record / adopt legacy
  "outreach_draft",      // customer-facing draft; never sent without approval
  "discovery_facts",     // extracted facts from Fireflies
  "stage_suggestion",    // opportunity.stage_candidate
  "lead_conversion",     // convert lead -> account/contact/deal at Discovery
  "handover",            // won -> delivery
  "send_unknown",        // send outcome unknown; human must confirm
  "stale_escalation",    // record.stale for manager
]);
export type ReviewKind = z.infer<typeof ReviewKind>;

export const ReviewStatus = z.enum(["pending", "approved", "rejected", "superseded"]);
export type ReviewStatus = z.infer<typeof ReviewStatus>;

/** Every generated value is labelled with provenance (§9 step 9). */
export const Provenance = z.enum(["provider", "generated", "human"]);

export const EvidenceSpan = z.object({
  quote: z.string(),
  speaker: z.string().optional(),
  startSeconds: z.number().nonnegative().optional(),
});
export type EvidenceSpan = z.infer<typeof EvidenceSpan>;

export const ExtractedField = z.object({
  field: DiscoveryFacts.keyof(),
  value: z.unknown(),
  confidence: Confidence,
  evidence: z.array(EvidenceSpan).default([]),
  /** commercially important or low confidence -> must be validated by a human */
  requiresValidation: z.boolean(),
});
export type ExtractedField = z.infer<typeof ExtractedField>;

export const OutreachDraftPayload = z.object({
  channel: Channel,
  sequenceStep: z.number().int().nonnegative(),
  subject: z.string().optional(),
  body: z.string(),
  talkingPoints: z.array(z.string()).default([]),
  toEmail: z.string().optional(),
  riskFlags: z.array(z.enum(["unverified_claim", "pricing_commitment", "sensitive_personal_data", "aggressive_tone", "other"])).default([]),
});
export const DiscoveryFactsPayload = z.object({
  conversationId: z.string(),
  fields: z.array(ExtractedField),
  summary: z.string(),
  actionItems: z.array(z.string()).default([]),
  proposedConversion: z.boolean().default(false),
});
export const StageSuggestionPayload = z.object({
  from: OpportunityStage.nullable(),
  to: OpportunityStage,
  evidence: z.string(),
});
export const LeadQualityPayload = z.object({
  reason: z.enum(["ambiguous_match", "invalid_record", "adopt_legacy", "existing_customer_contact"]),
  input: z.unknown(),
  candidates: z.array(RecordRef).default([]),
  detail: z.string().optional(),
});
export const ConversionPayload = z.object({ leadId: z.string(), dealName: z.string(), meetingId: z.string().optional() });
export const HandoverPayload = z.object({
  opportunityId: z.string(),
  checklist: z.array(z.object({ item: z.string(), done: z.boolean() })),
  receivingOwnerId: z.string().optional(),
});
export const SendUnknownPayload = z.object({ draftReviewId: z.string(), attemptId: z.string(), error: z.string() });
export const StalePayload = z.object({ daysSinceActivity: z.number(), level: z.enum(["owner", "manager"]) });

export const ReviewItem = z.object({
  id: z.string(),
  kind: ReviewKind,
  status: ReviewStatus,
  record: RecordRef,
  assigneeId: z.string().optional(),
  title: z.string(),
  payload: z.record(z.string(), z.unknown()),
  createdAt: IsoDateTime,
  decidedAt: IsoDateTime.optional(),
  decidedBy: z.string().optional(),
  decisionNote: z.string().optional(),
  /** human edits applied on approval */
  edits: z.record(z.string(), z.unknown()).optional(),
  idempotencyKey: z.string(),
});
export type ReviewItem = z.infer<typeof ReviewItem>;
