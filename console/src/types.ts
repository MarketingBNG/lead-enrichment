/**
 * Types mirrored from service/src/schemas and service/src/ports.
 * Copied by hand on purpose: the console never imports across packages.
 */

export type Role = "salesperson" | "manager" | "ops_admin";
export interface Me {
  id: string; name: string; email: string; role: Role; zohoUserId: string | null; zohoCrmBase?: string | null;
  /** Which CRM is connected, its name for screens, and whether Sales OS may write to it. */
  crm?: { provider: string; name: string; readOnly: boolean };
}
/** Departments board (mirrors service/src/core/departments.ts). */
export type DeptPlace = "head" | "manager" | "member";
export interface Department { id: string; name: string; head: string | null; managers: string[]; members: string[] }
/** unreadable: the saved board could not be read (department managers are refused until it is saved again). */
export interface DepartmentsDoc { version: number; departments: Department[]; unreadable?: true }
export interface DepartmentsBoard extends DepartmentsDoc { people: Array<{ email: string; name: string | null; role: Role }> }
export interface AdminUser { email: string; name: string | null; role: Role; source: "env" | "db" | "default"; lastSeenAt: string | null; locked: boolean }
/** An API key for another app (the key itself is only returned once, on create). */
export interface ApiKey {
  id: string; name: string; prefix: string; role: Role; actsAsEmail: string | null;
  /** May act for any person, named on each call in the x-act-as header. */
  actsForAny: boolean; canSpend: boolean; ratePerMin: number;
  createdBy: string; createdAt: string; lastUsedAt: string | null; expiresAt: string | null; revokedAt: string | null;
}
export interface NewApiKeyInput { name: string; role: Role; actsAsEmail?: string; actsForAny?: boolean; canSpend: boolean; ratePerMin?: number; expiresAt?: string }
/** R03 preview: tiers if only a revenue figure a source states counted. */
export interface RevenueRulePreview {
  ruleOn: boolean;
  checked: number;
  byBasis: { estimated: number; unknown: number; notRecorded: number };
  tierChanges: Record<string, number>;
  outcomeChanges: Record<string, number>;
  examples: Array<{ leadId: string; company: string | null; revenueUsd: number; basis: string; from: string; to: string; outcome?: string }>;
}

/** Alert channel (Admin). The address holds the channel's key: only its host and last 4 characters come back. */
export interface AlertChannelView {
  url: { set: boolean; host: string | null; hint: string | null }; enabled: boolean;
  /** Where alerts go now: the channel saved here, the server variable, or nowhere (bell and server log only). */
  sending: { source: "admin" | "server"; host: string | null } | null;
  updatedAt: string | null; updatedBy: string | null;
  lastSend: { at: string; ok: boolean; status: number; test?: boolean; error?: string } | null;
}

/** Manager digest (Admin). The channel address holds the channel's key: only its host and last 4 characters come back. */
export interface DigestView {
  url: { set: boolean; host: string | null; hint: string | null }; enabled: boolean; hourIst: number; updatedAt: string | null; updatedBy: string | null;
  lastSend: { day: string; at: string; ok: boolean; status: number; tries: number; manual?: boolean; error?: string } | null;
}
export interface DigestPreview { text: string; day: string; weekly: boolean }

/** Instant updates to the dialer (Admin). The token itself is never sent back, only its last 4 characters. */
export interface DialerLinkView {
  url: string | null; enabled: boolean; token: { set: boolean; hint: string | null }; updatedAt: string | null; updatedBy: string | null;
  lastSend: { at: string; event: string; leadId?: string; status: number; ok: boolean; error?: string } | null;
}
/** One call made with an API key (keyId null: a wrong key). actedAs: the person the call was made for. */
export interface ApiLogRow {
  seq: number; keyId: string | null; keyName: string | null; keyPrefix: string | null; method: string; route: string | null; path: string;
  status: number; ms: number; ip: string | null; errorCode: string | null; actedAs: string | null; at: string;
}

export type RecordType = "lead" | "contact" | "account" | "opportunity" | "task" | "event" | "conversation";
export interface RecordRef { type: RecordType; id: string }

export type Channel = "email" | "linkedin" | "whatsapp" | "call";
export type Confidence = "high" | "medium" | "low";

export type OpportunityStage =
  | "discovery" | "qualified_opportunity" | "demo_presentation" | "proposal" | "negotiation"
  | "won" | "lost" | "delivery_in_progress" | "delivery_completed" | "deal_complete";

export const STAGE_LABELS: Record<OpportunityStage, string> = {
  discovery: "Discovery",
  qualified_opportunity: "Qualified Opportunity",
  demo_presentation: "Demo / Presentation",
  proposal: "Proposal",
  negotiation: "Negotiation",
  won: "Won",
  lost: "Lost",
  delivery_in_progress: "Project In Progress",
  delivery_completed: "Project Completed",
  deal_complete: "Deal Complete",
};

export const REVIEW_KINDS = [
  "outreach_draft",
  "discovery_facts",
  "stage_suggestion",
  "lead_quality",
  "lead_conversion",
  "handover",
  "send_unknown",
  "stale_escalation",
] as const;
export type ReviewKind = (typeof REVIEW_KINDS)[number];

export const KIND_LABELS: Record<ReviewKind, string> = {
  outreach_draft: "Outreach drafts",
  discovery_facts: "Discovery facts",
  stage_suggestion: "Stage suggestions",
  lead_quality: "Check lead details",
  lead_conversion: "Lead to deal",
  handover: "Handovers",
  send_unknown: "Email send unconfirmed",
  stale_escalation: "No recent activity",
};

export type ReviewStatus = "pending" | "approved" | "rejected" | "superseded";

export interface EvidenceSpan { quote: string; speaker?: string; startSeconds?: number }

export type DiscoveryFieldKey =
  | "problemStatement" | "useCase" | "currentProcess" | "painImpact" | "stakeholders"
  | "budgetSignal" | "timeline" | "objections" | "competitorAlternative" | "nextStep" | "nextActionAt";

export interface ExtractedField {
  field: DiscoveryFieldKey;
  value: unknown;
  confidence: Confidence;
  evidence: EvidenceSpan[];
  requiresValidation: boolean;
}

export type RiskFlag = "unverified_claim" | "pricing_commitment" | "sensitive_personal_data" | "aggressive_tone" | "other";

export interface OutreachDraftPayload {
  channel: Channel;
  sequenceStep: number;
  subject?: string;
  body: string;
  talkingPoints: string[];
  toEmail?: string;
  /** Present when the draft service passes through the LLM risk flags (§11). */
  riskFlags?: RiskFlag[];
}
export interface DiscoveryFactsPayload {
  conversationId: string;
  fields: ExtractedField[];
  summary: string;
  actionItems: string[];
  proposedConversion: boolean;
}
export interface StageSuggestionPayload { from: OpportunityStage | null; to: OpportunityStage; evidence: string }
export interface LeadQualityPayload {
  reason: "ambiguous_match" | "invalid_record" | "adopt_legacy" | "existing_customer_contact";
  input: unknown;
  candidates: RecordRef[];
  detail?: string;
}
export interface ConversionPayload { leadId: string; dealName: string; meetingId?: string }
export interface HandoverPayload {
  opportunityId: string;
  checklist: { item: string; done: boolean }[];
  receivingOwnerId?: string;
}
export interface SendUnknownPayload { draftReviewId: string; attemptId: string; error: string }
export interface StalePayload { daysSinceActivity: number; level: "owner" | "manager" }

export interface ReviewItem {
  id: string;
  kind: ReviewKind;
  status: ReviewStatus;
  record: RecordRef;
  assigneeId?: string;
  title: string;
  payload: Record<string, unknown>;
  createdAt: string;
  decidedAt?: string;
  decidedBy?: string;
  decisionNote?: string;
  edits?: Record<string, unknown>;
  idempotencyKey: string;
}

export interface AuditEntry {
  id: string;
  at: string;
  record: RecordRef;
  action: string;
  fields: Record<string, { before?: unknown; after?: unknown }>;
  source: string;
  workflowVersion: string;
  actorType: "human" | "system";
  actorId: string;
  reason: string;
}

export interface ReviewDetail { item: ReviewItem; record: Record<string, unknown> | null; audit: AuditEntry[] }

export interface BookedCall { at: string; state: "later" | "due" | "missed" }
export interface NextAction {
  id: string;
  type: string;
  subject: string;
  dueAt: string;
  ownerId: string;
  status: "open" | "done" | "cancelled";
  source: "system" | "human";
  rationale?: string;
  linked: RecordRef;
}
export type QueueItem = NextAction & { recordTitle: string; overdue: boolean };

export interface PreCallBrief {
  record: RecordRef;
  who: { name: string; role?: string; company: string; accountOwner?: string };
  whyNow: string[];
  hypothesis: string;
  history: { at: string; type: string; outcome?: string }[];
  openTasks: { subject: string; dueAt: string }[];
  opener: string;
  questions: string[];
  watchOuts: string[];
  goal: string;
  generatedAt: string;
  provenance: { hypothesis: "generated"; opener: "generated"; questions: "generated" | "playbook" };
}

export interface ManagerOverview {
  stale: Array<Record<string, unknown>>;
  overdue: Array<Record<string, unknown>>;
  stageAging: { stage: string; count: number; avgDays: number }[];
  nextActionCoverage: { leads: number; opportunities: number };
  nextActionMeasured?: { leads: { covered: number; of: number }; opportunities: { covered: number; of: number } };
  funnel: Record<string, number>;
  /** Real lead numbers from the lead mirror; null = not ready. */
  leads?: LeadSummary | null;
  /** Owner id -> name for the owners on this page (needs the service to be restarted on older builds). */
  ownerNames?: Record<string, string>;
}
export interface LeadSummary {
  total: number;
  converted: number;
  closed: number;
  open: number;
  untouched: number;
  unassigned: number;
  measured: { n: number; of: number };
  byOwner: { ownerId: string | null; open: number; untouched: number }[];
}

export interface EventEnvelope {
  event_id: string;
  event_type: string;
  occurred_at: string;
  source: string;
  object_type: RecordType;
  object_id: string;
  idempotency_key: string;
  payload_version: "1.0";
  data: Record<string, unknown>;
}
export interface DeadLetter { id: string; eventId: string; event: EventEnvelope; reason: string; createdAt: string; replayedAt?: string }
export interface LlmKeysStatus {
  activeResearch: string | null;
  activeOther: string | null;
  /** stop: why a key stopped (no credit, or a spending limit with the date it comes back); null when not known or not stopped. */
  keys: Array<{ label: string; exhaustedAt: string | null; nextProbeAt: string | null; stop?: { kind: "credit" | "limit"; until?: string } | null }>;
}
export interface OpsSummary {
  eventsByStatus: Record<string, number>;
  deadLetterCount: number;
  backlog: number;
  duplicateRate: number;
  errorRate: number;
  creditFailedResearch?: number;
  researchCutShort?: number;
  researchAnswers?: number;
  researchCutShortHigh?: boolean;
  leadMirrorConverted?: { ok: boolean; mirrorReady: boolean; converted: number; total: number; message: string | null };
}

/* ---------- Leads and enrichment (Zoho is read-only; enrichment lives in Sales OS) ---------- */
export type EnrichmentProvider = "apollo" | "clay";
export type EnrichmentStatus = "none" | "requested" | "done" | "not_found" | "failed";
export interface LeadRow {
  /** Job title (enrichment first, else Zoho) classified by the gate title rules. */
  titleRole?: { title: string; dm: DmClass } | null;
  /** Free Apollo / Clay search facts (no credits): the person's title and employer, Clay's company record. */
  freeFacts?: { title?: string; org?: string; seniorPeople?: number; clay?: { name: string; size?: string | null; country?: string | null; industry?: string | null; linkedin?: string | null }; at: string } | null;
  id: string;
  company: string;
  firstName?: string;
  lastName: string;
  title?: string;
  email?: string;
  phone?: string;
  linkedinUrl?: string;
  domain?: string;
  industry?: string;
  country?: string;
  employeeCount?: number;
  ownerId?: string;
  ownerName?: string | null;
  /** Days since the lead was added to Zoho; stale = Ready and older than 30 days. */
  ageDays?: number | null;
  stale?: boolean;
  closedInZoho?: boolean;
  /** Outside the research statuses (moved on to Contacted, Follow-up...): not in Ready, but still open. */
  outOfScope?: boolean;
  /** Earliest due date (yyyy-MM-dd) of the lead's open Zoho Tasks; "0000-00-00" = a task with no date; null = no open task. */
  followUpAt?: string | null;
  /** The Zoho Deal a converted lead became (stage = Zoho Stage label). */
  deal?: { id: string; name?: string; stage?: string; amount?: number; closeTarget?: string; lossReason?: string } | null;
  lostReason?: string; conversionFailureReason?: string; qualificationTags?: string; leadSegment?: string;
  utmSource?: string; utmMedium?: string; utmCampaign?: string; adCampaign?: string; adSet?: string; formName?: string; campaignName?: string;
  /** Sales OS assignment: who has it, last call outcome. */
  assignment?: { rep: string | null; outcome: "connected" | "no_answer" | "callback" | "not_fit" | "wrong_number" | null; closed: boolean; called: boolean; callbackAt?: string | null } | null;
  status: string | null;
  rawStatus?: string;
  legacyStatus?: string;
  /** The status was picked in Sales OS and Zoho does not have it yet (Zoho is read-only). zohoStatus = what Zoho still shows. */
  statusWaiting?: { zohoStatus: string | null; at: string; by: string };
  createdAt?: string;
  enrichment?: { status: EnrichmentStatus; lastEnrichedAt: string | null; providers: EnrichmentProvider[] };
  research?: ResearchSummary;
  servicesRequired?: string; description?: string; leadSource?: string; clientCategory?: string;
  form?: LeadForm;
  referralPartner?: boolean;
  /** From a trademark / hiring campaign (a service we do not sell). */
  offService?: boolean;
  /** Needs the rep's action now (Untouched; Not Reachable 2+ days or Follow-up 7+ days without contact). */
  /** update_status = still "Untouched Lead" in Zoho although the lead was called. */
  /** cold: Not Reachable / Follow-up with nothing on it for 90 days (Cold backlog, not Needs action or Today). */
  action?: { kind: "untouched" | "cnr" | "followup" | "update_status" | "booked_call"; days: number | null; urgent: boolean; sinceAt: string | null; cold?: true; booked?: BookedCall } | null;
  /** The open call booked in Zoho for this lead: later, due today, or missed (its time passed and nobody called). */
  bookedCall?: BookedCall | null;
  /** Needs action tab only: how many other leads share this lead's phone number (one person is listed once). */
  sameNumber?: number;
  /** Calls logged in Zoho on this lead (copy of Zoho): count, first and last call, who made the last. */
  /** missed: calls from the lead that nobody answered (not counted in count / first / last). */
  zohoCalls?: { count: number; first: string | null; last: string | null; lastBy?: string; missed?: { count: number; last: string } };
  followUp?: { calls: number; lastCallAt: string | null; due: boolean };
  /** Last contact: newest of Zoho activity time, calls (Zoho + dialer) and last contacted. Absent when nothing is logged. */
  lastActivityAt?: string;
  [k: string]: unknown;
}

// ---- research-first gate (mirrors service/src/core/gate.ts and service/src/schemas/research.ts)
export type DmClass = "decision_maker" | "influencer" | "not_decision_maker" | "unknown";
export type GateOutcome = "pass" | "hold";
export type ResearchStatus = "none" | "requested" | "done" | "failed" | "skipped";
export interface GateResult {
  outcome: GateOutcome; reasons: string[]; dm: DmClass; dmSource: "title" | "research" | "both";
  dmBasis?: "title" | "research" | "both" | "apollo_title" | "pdl_title" | "clay_title" | "own_domain_email" | "owner_on_site" | "contact_on_site" | "individual" | "referral_partner" | "other_decision_maker" | "influencer" | "not_decision_maker" | "unverified";
  preScore: number | null; priority?: "P1" | "P2" | "P3"; tierReason?: string; review?: { decision: "approve" | "reject"; by: string; at: string; note?: string; heldFor?: string[] }; matchedSignals: string[]; failedGates: string[];
  basis: "tier0" | "research"; evaluatedAt: string; gateVersion: string;
}
export interface ResearchSummary {
  status: ResearchStatus; gate: GateOutcome | null; preScore: number | null; priority: "P1" | "P2" | "P3" | null;
  /** Which tier rule was met, e.g. "Tier B: no strong reason (good fit only)". */
  tierReason?: string | null;
  /** Passed/held from the form alone (no paid research ran); individual = no company. */
  formOnly?: boolean;
  rerunning?: boolean;
  lastRunFailed?: boolean;
  reviewedBy?: string | null;
  heldFor?: string[];
  companyDoubt?: boolean;
  individual?: boolean;
  /** The lead has no company name at all. */
  noCompany?: boolean;
  dm: DmClass | null; reasons: string[]; researchedAt: string | null; reviewed?: "approve" | "reject" | null;
  triggers?: TriggerType[]; noFinanceHead?: boolean; decisionMakers?: number;
}
export type TriggerType = "funding" | "finance_hiring" | "us_expansion" | "india_expansion" | "leadership_change" | "compliance_issue" | "compliance_gap" | "us_hiring" | "acquisition" | "other";
/** Mirrors service core/lead-form.ts LeadForm. */
export interface LeadForm {
  services: string[]; reason?: string; timeline?: string; source: string; referrer?: string; spam: boolean; individual: boolean;
}
export type Presence = "yes" | "likely" | "no" | "unknown";
export interface Overview {
  month: string;
  researched: number; passed: number; held: number; failed: number; researching: number; enrichedLeads: number;
  /** Of passed / held: judged from the form alone (research skipped, no AI run). */
  passedFormOnly?: number; heldFormOnly?: number;
  reasons: Array<{ reason: string; count: number }>;
  spend: {
    aiUsd: number; budgetUsd: number; researchCalls: number; researchCap: number; apolloCredits: number; clayCredits: number;
    /** Spend guard: month-end AI dollars at the rate so far (null in the month's first two days), share of each limit used, warning level. */
    projectedUsd?: number | null; pctBudget?: number | null; pctCalls?: number | null; level?: 0 | 70 | 90;
    pause?: ResearchPause;
    /** AI dollars per feature this month, largest first. */
    byFeature?: Array<{ feature: SpendFeature; usd: number }>;
    /** Set when the spend log started this month: earlier days count research only. */
    logSince?: string | null;
  };
  accuracy: { pct: number; at: string; sampled: number; wrong: number; checked: number } | null;
  model: string;
  outdatedPassed?: number;
  readyWithoutEmail?: number;
  roleUnknownOutdated?: number;
  gaps?: { checked: number; passed: number; gaps: Array<{ key: string; label: string; missing: number; ofPassed: number; examples: string[] }> };
  ready: Array<{
    leadId: string; name: string | null; title: string | null; company: string | null; tier: "A" | "B" | "C" | null; preScore: number | null;
    trigger: { type: TriggerType; detail: string } | null; noFinanceHead: boolean; decisionMaker: { name: string; title: string | null } | null; researchedAt: string;
  }>;
}
/** Pause switch for paid AI research (mirrors service/src/research/pause.ts). */
export interface ResearchPause { paused: boolean; by?: string; byName?: string; at?: string; reason?: string }
export type VerifiedFact = "company" | "usPresence" | "indiaPresence" | "pocRole";
export interface ResearchDetails {
  companyLinkedinUrl?: string | null; foundedYear?: string | null; registryId?: string | null; hqAddress?: string | null;
  usOffice?: string | null; indiaOffice?: string | null; publicPhone?: string | null; publicEmail?: string | null;
  revenueRange?: string | null; annualRevenueUsd?: number | null; revenueBasis?: "stated" | "estimated" | "unknown" | null; funding?: string | null; openFinanceRoles?: string[] | null;
  recentNews?: Array<{ headline: string; date: string | null; url: string | null }> | null; pocBackground?: string | null;
  legalForm?: "private_limited" | "public_limited" | "llp" | "partnership" | "proprietorship" | "trust_or_society" | "us_corp" | "us_llc" | "other" | "unknown" | null;
  revenueGeography?: "india_only" | "us" | "india_and_us" | "other_international" | "unknown" | null;
}
export interface ResearchData {
  details?: ResearchDetails | null;
  company: {
    found: boolean; summary: string; industry: string | null; employeeRange: string; hqCountry: string | null;
    usPresence: Presence; indiaPresence: Presence; crossBorderEvidence: string[]; website: string | null; signals: string[]; publiclyListed?: boolean;
  };
  poc: { decisionMaker: "yes" | "likely" | "unlikely" | "unknown"; confirmedTitle: string | null; reasoning: string; linkedinFound: boolean; linkedinUrl?: string | null };
  sources: { url: string; note: string }[];
  confidence: Confidence;
  decisionMakers?: DecisionMakerContact[];
  triggers?: { type: TriggerType; detail: string; date: string | null; sourceUrl: string | null }[];
  financeTeam?: { hasFinanceHead: "yes" | "no" | "unknown"; financeHeadName: string | null; note: string };
  outreach?: { openingLine: string; talkingPoints: string[]; discoveryQuestions?: string[] };
  verification?: {
    registry: { found: "yes" | "no" | "unknown"; legalName: string | null; jurisdiction: string | null; status: string | null; url: string | null };
    companySources: string[]; usPresenceSources: string[]; indiaPresenceSources: string[]; pocRoleSources: string[];
  };
  check?: { verified: VerifiedFact[]; downgraded: VerifiedFact[]; registry: boolean; aiConfidence: Confidence };
  /** Second AI pass that re-checked the facts that drive spend and outreach (mirrors service/src/research/factcheck.ts). Absent when no check ran. */
  factCheck?: FactCheck;
  /** Free checks the service ran (mirrors service/src/schemas/research.ts). Absent: not run; null: run, nothing found. */
  siteCheck?: { status: string; checkedAt?: string };
  apolloFactsOk?: boolean;
  apolloCompany?: { name: string; people: number } | null;
  apolloPoc?: { title: string | null } | null;
  pdlPoc?: { title: string; via?: "history" | "job_check"; sourceUrl?: string | null } | null;
  pdlOther?: { title: string | null; company: string | null; leadCompanyTitle: string | null; leftLeadCompanyAt: string | null } | null;
  jobCheck?: { atLeadCompany: "yes" | "no" | "unknown"; title: string | null; employer: string | null; sourceUrl: string | null; note: string } | null;
  pdlCheckedAt?: string;
  clayCompany?: { name: string } | null;
  clayPoc?: { title: string } | null;
  clayCheckedAt?: string;
  contactOnSite?: { phone: boolean; email: boolean; at: string };
}
export interface FactCheckClaim {
  /** "company" (the summary's details) | "identity" (real, operating, own website; since 6 Dec 2026) | "registry" | "poc" | "linkedin" | "finance" | "t0".."t4" (a buying trigger). */
  id: string; kind: "company" | "registry" | "pocRole" | "financeHead" | "trigger"; text: string;
  verdict: "confirmed" | "contradicted" | "unverified"; note: string; sourceUrl: string | null;
}
export interface FactCheck {
  checkedAt: string; claims: FactCheckClaim[]; confirmed: number; contradicted: number; unverified: number;
  /** What changed in the research because of the check. */
  corrections: string[]; failed: boolean;
}
export type DmVerdict = "yes" | "likely" | "unlikely" | "unknown";
export interface DecisionMakerContact {
  name: string; title: string | null; decisionMaker: DmVerdict; source: "web" | "apollo" | "both";
  linkedinUrl?: string | null; evidence?: string; sourceUrl?: string | null; apolloId?: string; hasEmail?: boolean; hasDirectPhone?: boolean;
}
export interface RevealedContact {
  apolloId?: string; name: string; title?: string; email?: string; emailStatus?: string; phone?: string; linkedinUrl?: string;
  revealedAt: string; revealedBy: string;
}
export interface RevealResult { status: "done" | "already_revealed" | "not_found" | "capped" | "unavailable" | "invalid"; contact?: RevealedContact }
export interface LlmUsage { inputTokens: number; outputTokens: number; webSearches: number; requests: number; model?: string }
export interface ResearchRecord {
  id: string; zohoLeadId: string; status: Exclude<ResearchStatus, "none">; reason: "new" | "backfill" | "on_demand";
  requestedBy?: string; model?: string; promptVersion?: string; data?: ResearchData; gate?: GateResult; usage?: LlmUsage;
  error?: string; requestedAt: string; completedAt?: string; feedback?: ResearchFeedback;
}
export type FeedbackPart = "company" | "poc" | "decisionMakers" | "financeHead" | "triggers" | "outreach";
export interface FeedbackEntry { verdict: "correct" | "wrong"; by: string; at: string; note?: string; byName?: string }
/** Research parts people marked wrong (Overview, managers). */
export interface WrongFeedbackList {
  days: number;
  items: Array<{ leadId: string; researchId: string; part: FeedbackPart; note: string | null; at: string; by: string; company: string | null; name: string | null }>;
}
export type ResearchFeedback = Partial<Record<FeedbackPart, FeedbackEntry>>;
export type EvaluateStatus = "queued" | "held" | "passed" | "research_capped" | "skipped_recent" | "already_requested" | "excluded" | "not_found";
export interface EvaluateResult { status: EvaluateStatus; researchId?: string; gate?: GateResult; enrichment?: EnqueueResult;
  /** With research_capped: a manager paused research (not a daily or monthly limit). */
  paused?: boolean }
export interface LeadPage { items: LeadRow[]; nextCursor: string | null }
export interface EnrichedField { value: unknown; source: EnrichmentProvider; at: string }
export interface EnrichmentHistoryItem {
  id: string; provider: EnrichmentProvider; status: Exclude<EnrichmentStatus, "none">;
  reason: "new" | "backfill" | "on_demand"; requestedBy?: string; requestedAt: string; completedAt?: string; error?: string;
  /** A finished run that gave an email or phone. A "done" run without one found nothing to call. */
  hasContact?: boolean;
}
export interface LeadDetail {
  lead: LeadRow;
  profile: { zohoLeadId: string; fields: Record<string, EnrichedField>; lastEnrichedAt: string | null };
  history: EnrichmentHistoryItem[];
  research?: { latest: ResearchRecord | null; lastDone: ResearchRecord | null; history: ResearchRecord[] };
  revealedContacts?: RevealedContact[];
  manualLinkedin?: { url: string; by: string; at: string } | null;
  /** Seen before: the same person or company among all leads, converted and closed ones included (best match first, at most 5). */
  related?: RelatedLead[];
}
/** Mirrors service/src/services/related-leads.ts. */
export interface RelatedLead {
  leadId: string;
  /** null when the viewer does not own that lead (restricted). */
  name: string | null; company: string | null;
  by: "email" | "phone" | "company";
  /** client = became a deal that was won; deal = a deal still open; lost_deal = a deal that was lost; open / closed = still a lead. */
  kind: "client" | "deal" | "lost_deal" | "open" | "closed";
  status: string | null; ownerName: string | null; createdAt: string | null; convertedAt: string | null;
  deal: { name: string | null; stage: string | null; outcome: "won" | "lost" | "open"; lossReason: string | null } | null;
  /** The viewer does not own this lead: only what matched, what became of it, who handled it and when. */
  restricted?: boolean;
}
export type EnqueueStatus = "queued" | "capped" | "user_capped" | "too_soon" | "skipped_recent" | "already_requested" | "excluded" | "no_providers" | "not_found"
  | "research_required" | "gate_hold";
export interface EnqueueResult { status: EnqueueStatus; providers: { provider: EnrichmentProvider; status: string; enrichmentId?: string }[]; gate?: GateResult }
export interface EnrichmentUsage {
  day: string;
  providers: EnrichmentProvider[];
  caps: { new: number; backfill: number; on_demand: number; on_demand_per_user?: number };
  used: { provider: EnrichmentProvider | "research"; bucket: string; used: number }[];
  queue: Record<string, number>;
  refreshDays: number;
  strategy?: "waterfall" | "all";
  research?: {
    enabled: boolean; available: boolean; model: string;
    /** A manager paused paid research. */
    paused?: boolean;
    caps: { new: number; backfill: number; on_demand: number; monthly: number };
    usedThisMonth: number; month: string; maxWebSearches: number; refreshDays: number;
    accuracy?: Record<FeedbackPart, { correct: number; wrong: number }>;
    audit?: { at: string; sampled: number; claims: number; confirmed: number; contradicted: number; unverified: number; pct: number | null;
      wrong: Array<{ zohoLeadId: string; claim: string; note: string }> } | null;
  };
  gate?: {
    enabled: boolean; minPreScore: number; maxEmployees?: number; holdPublicCompanies?: boolean; requireUsPresence?: boolean;
    treatUnknownDmAs?: "hold" | "pass"; researchByStatus: Record<string, number>;
  };
}

export type SpendFeature = "research" | "batch" | "factcheck" | "brief" | "draft" | "callNotes" | "other";
export type BulkOutcome = "queued" | "done" | "already_done" | "capped" | "paused" | "skipped" | "not_found" | "failed";
/** POST /leads/bulk: how many leads ended in each state. */
export interface BulkResult { action: "research" | "enrich"; total: number; counts: Record<BulkOutcome, number>; results: Array<{ id: string; status: BulkOutcome }> }

export type ActivityActorType = "user" | "api_key" | "system" | "webhook";
/** One row of the Activity log (GET /api/activity). */
export interface ActivityItem {
  id: string; at: string;
  actorType: ActivityActorType; actorId: string; actorName: string | null; role: string | null;
  action: string; label: string;
  recordType: string | null; recordId: string | null; recordName: string | null;
  method: string | null; route: string | null; status: number | null; ok: boolean; ms: number | null;
  details: Record<string, unknown> | null;
}
/** Who appears in the Activity log (GET /api/activity/people). */
export interface ActivityPerson { actorType: ActivityActorType; actorId: string; actorName: string | null; count: number }

/** In-app notification (the bell). `link` is an address in Sales OS when there is one. */
export interface NotificationItem { id: string; message: string; link: string | null; at: string; unread: boolean }
export interface NotificationList { items: NotificationItem[]; unread: number; seenAt: string | null }
