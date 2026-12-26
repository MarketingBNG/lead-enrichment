/**
 * Ports: the ONLY interfaces core/ and handlers/ depend on (spec §3 integration principle).
 * Adapters (zoho, apollo, clay, fireflies, llm) and stores (memory, postgres) implement these.
 */
import type { z } from "zod";
import type { BookedCall } from "../core/booked-call.js";
import type {
  Account, Activity, Contact, CrmUser, EnrichedLeadInput, Lead, LeadStatus, NextAction,
  Opportunity, OpportunityStage, RecordRef, DiscoveryFacts, DealSnapshot,
} from "../schemas/canonical.js";
import type { EventEnvelope, EventStatus, EventType } from "../schemas/events.js";
import type { ReviewItem, ReviewKind, ReviewStatus } from "../schemas/review.js";

// ---------------------------------------------------------------- utilities
/** One call logged in the CRM on a record (the lead page's call list). direction: "missed" = a call from the lead nobody answered. */
export interface CallLogEntry {
  id: string; at: string; direction: "inbound" | "outbound" | "missed" | null; durationSec?: number;
  /** Who made or took the call (CRM user name). */ by?: string;
  /** The call's result (e.g. Interested). */ result?: string;
  /** The call's notes: the outcome, the rep's note and the dialer's written summary, as logged. */ notes?: string;
  recordingUrl?: string; subject?: string;
}
/**
 * Calls logged in the CRM on one record. `missed`: calls from the lead that nobody answered (not counted in count / first / last).
 * `changedAt`: the newest time any call on the record was logged or edited in the CRM (Zoho moves the lead's "last activity" then).
 * `booked`: calls booked for later, or whose time passed with nobody making them (core/booked-call.ts); never counted as calls made.
 */
export interface CallSummary { count: number; first: string | null; last: string | null; lastBy?: string; missed?: { count: number; last: string }; changedAt?: string; booked?: BookedCall[] }

export interface Clock { now(): Date }
export interface IdGen { next(prefix: string): string }
export interface Logger {
  info(obj: object | string, msg?: string): void;
  warn(obj: object | string, msg?: string): void;
  error(obj: object | string, msg?: string): void;
}

// ---------------------------------------------------------------- CRM (Zoho behind it)
export interface LeadMatchQuery { email?: string; linkedinUrl?: string; lastName?: string; domain?: string; company?: string }
export interface CrmMatches { leads: Lead[]; contacts: Contact[]; accounts: Account[] }

export type LeadCreate = Omit<Lead, "id" | "modifiedAt">;
export type LeadPatch = Partial<Omit<Lead, "id">>;
export type OpportunityPatch = Partial<Omit<Opportunity, "id" | "discovery">> & { discovery?: Partial<DiscoveryFacts> };

export interface TaskCreate {
  subject: string;
  type: string;
  dueAt: string;
  ownerId: string;
  linked: RecordRef;
  rationale?: string;
  source: "system" | "human";
}

export interface ConvertLeadResult { accountId: string; contactId: string; opportunityId: string }

export interface SendEmailRequest {
  /** idempotency: the approved review item id */
  approvalId: string;
  to: string;
  subject: string;
  body: string;
  fromUserId: string;
  linked: RecordRef;
}
export interface SendEmailResult { messageId: string }

/** Thrown by CrmPort when the outcome of a write/send is unknown (timeout / 5xx after request sent). */
export class OutcomeUnknownError extends Error {
  constructor(message: string) { super(message); this.name = "OutcomeUnknownError"; }
}
/** Thrown when a write/send is attempted against a read-only CRM (ZOHO_READ_ONLY). Nothing was sent. */
export class ReadOnlyError extends Error {
  constructor(message: string) { super(message); this.name = "ReadOnlyError"; }
}
/** Thrown for retryable transient failures (429, connection refused before send). */
export class TransientError extends Error {
  /** httpStatus 429 = rejected before processing (nothing was charged). */
  constructor(message: string, public retryAfterMs?: number, public httpStatus?: number) { super(message); this.name = "TransientError"; }
}

/** Read-only lead listing item. createdAt / rawStatus are Zoho Created_Time and the raw Lead_Status value. */
/** touchedAt: when the lead was last changed by anyone but Sales OS's own data push; set only when that push was the last change (modifiedAt is then the push). */
export type ListedLead = Lead & { createdAt?: string; rawStatus?: string; touchedAt?: string };
export interface ListLeadsOptions {
  search?: string;
  /** Raw Zoho Lead_Status value to match ("-" = leads with no status). */
  status?: string;
  /** Raw Zoho Lead_Status values to exclude. */
  excludeStatuses?: string[];
  /** Only these raw Zoho Lead_Status values (or no status). */
  includeStatuses?: string[];
  excludeConverted?: boolean;
  /** Only converted leads. Zoho COQL hides converted leads unless Converted__s is in the where clause, so the lead mirror asks for them separately. */
  onlyConverted?: boolean;
  /** Exact raw Zoho Lead_Source value ("-" = leads with no source). */
  leadSource?: string;
  ownerId?: string;
  /** Only leads owned by one of these owner ids (an empty list matches nothing). Department scope for managers. */
  ownerIds?: string[];
  /** Only these lead ids (at most 50). */
  ids?: string[];
  /** ISO datetime: only leads created strictly after this. */
  createdAfter?: string;
  /** ISO datetime: only leads created strictly before this. */
  createdBefore?: string;
  /** ISO datetime: only leads modified (Zoho Modified_Time) strictly after this (lead mirror sync). */
  modifiedAfter?: string;
  /** Default "created_desc" (newest first). "modified_asc" = oldest modification first (lead mirror sync). */
  order?: "created_desc" | "created_asc" | "modified_asc";
  cursor?: string | null;
  limit: number;
}
export interface ListLeadsResult { items: ListedLead[]; nextCursor: string | null }

export interface CrmPort {
  findMatches(q: LeadMatchQuery): Promise<CrmMatches>;
  getLead(id: string): Promise<Lead | null>;
  createLead(lead: LeadCreate): Promise<Lead>;
  updateLead(id: string, patch: LeadPatch): Promise<Lead>;
  /** Optional (Zoho, when writing is on): writes the raw Lead_Status value (any picklist value, not only the mapped ones). */
  setLeadRawStatus?(id: string, status: string): Promise<void>;
  /** Optional (OverlayCrm): forget the cached snapshot of local patches (after the overlay store was changed directly). */
  invalidateLeadPatches?(): void;
  getOpportunity(id: string): Promise<Opportunity | null>;
  updateOpportunity(id: string, patch: OpportunityPatch): Promise<Opportunity>;
  /** Moves stage via Zoho Blueprint transition when configured; rejects if mandatory evidence missing. */
  transitionStage(id: string, to: OpportunityStage, fields: OpportunityPatch): Promise<Opportunity>;
  openOpportunitiesForAccount(accountId: string): Promise<Opportunity[]>;
  convertLead(leadId: string, dealName: string): Promise<ConvertLeadResult>;
  findByEmails(emails: string[]): Promise<{ leads: Lead[]; contacts: Contact[] }>;
  createTask(t: TaskCreate): Promise<NextAction>;
  openTasks(linked: RecordRef): Promise<NextAction[]>;
  completeTask(id: string): Promise<void>;
  addNote(linked: RecordRef, title: string, body: string): Promise<void>;
  logActivity(a: Omit<Activity, "id">): Promise<Activity>;
  recentActivities(linked: RecordRef, limit: number): Promise<Activity[]>;
  sendEmail(req: SendEmailRequest): Promise<SendEmailResult>;
  /** Active Sales-OS-managed leads and opportunities, for reconciliation and stale checks. */
  listActiveLeads(): Promise<Lead[]>;
  listActiveOpportunities(): Promise<Opportunity[]>;
  listUsers(): Promise<CrmUser[]>;
  /** Id -> name for every Zoho user, including disabled and deleted ones (for naming owners of old leads). Optional. */
  userNamesAll?(): Promise<Map<string, string>>;
  /** Every CRM user with their email, disabled and deleted ones included (active: false). Optional. */
  usersAll?(): Promise<CrmUser[]>;
  /** Write only a lead's Owner to the CRM itself (allowed even when the CRM is otherwise read-only). Optional. */
  writeLeadOwner?(id: string, ownerId: string): Promise<void>;
  /**
   * Write Sales OS's own fields on a CRM lead, and fill the listed CRM fields that are EMPTY there right now. The adapter itself reads the
   * lead and drops every fill whose field holds anything, and the CRM refuses the write when the lead changed after that read: nothing
   * a person or another app entered is ever replaced. Allowed even when the CRM is otherwise read-only. Optional.
   */
  pushLeadData?(id: string, own: LeadPushOwn, fill: LeadPushFill, opts?: LeadPushOptions): Promise<LeadPushResult>;
  /**
   * Take back values Sales OS itself put in empty CRM fields: empties a field only when it still holds exactly the value given (what we
   * wrote). It can only empty the fillable fields, never write a value. dryRun reads and compares only. Optional.
   */
  clearLeadFill?(id: string, wrote: LeadPushFill, opts?: LeadClearOptions): Promise<LeadClearResult>;
  /** Read-only, paged lead listing (enrichment backfill, new-lead sync, console list). */
  listLeads(opts: ListLeadsOptions): Promise<ListLeadsResult>;
  /** Optional (OverlayCrm): the inner CRM's listing exactly as stored upstream, without local overlay patches (the lead mirror syncs from it). */
  listLeadsUnpatched?(opts: ListLeadsOptions): Promise<ListLeadsResult>;
  /** Optional (OverlayCrm): the local overlay patches over Zoho leads by lead id, read once (a request reuses it for every chunk). */
  leadPatchSnapshot?(): Promise<Map<string, OverlayRecord>>;
  /** Optional (OverlayCrm): applies local overlay patches to listed leads; pass a snapshot to avoid re-reading the overlay. */
  applyLeadPatches?(items: ListedLead[], snapshot?: Map<string, OverlayRecord>): Promise<ListedLead[]>;
  /** Read-only: ids of the records (What_Id) whose Tasks changed strictly after `afterIso`, oldest change first, one page. */
  tasksModifiedAfter?(afterIso: string, cursor: string | null, limit: number): Promise<{ items: { recordId: string; modifiedAt?: string }[]; nextCursor: string | null }>;
  /** Read-only: earliest due date (yyyy-MM-dd; "0000-00-00" = no date) of open Tasks per linked record; all open tasks when ids are omitted. */
  openTaskDueDates?(recordIds?: string[]): Promise<Record<string, string>>;
  /** Read-only: a lead's Lead_Status changes from the Zoho timeline (field history), newest first: when, from, to, who, and how (Zoho screen, mass update, workflow...). */
  statusHistory?(leadId: string): Promise<Array<{ at: string; from: string | null; to: string | null; by?: string; source?: string }>>;
  /** Read-only: ids of the records (What_Id) whose Calls changed strictly after `afterIso`, oldest change first, one page. */
  callsChangedAfter?(afterIso: string, cursor: string | null, limit: number): Promise<{ items: { recordId: string; modifiedAt?: string }[]; nextCursor: string | null }>;
  /**
   * Read-only: per linked record, the calls logged in the CRM that already happened (start time <= now); every call when ids are omitted (at most 50 ids).
   * count / first / last are calls that reached or tried to reach the lead; a call from the lead that nobody answered is only in `missed`.
   */
  callSummary?(recordIds?: string[]): Promise<Record<string, CallSummary>>;
  /** Read-only: the calls logged on one record that already happened, newest first (at most `limit`, up to 100). */
  callLog?(linked: RecordRef, limit: number): Promise<CallLogEntry[]>;
  /** Read-only: every value of the Zoho Lead Status and Lead Source picklists, in Zoho's order (without "-None-"). */
  leadPicklists?(): Promise<{ statuses: string[]; sources: string[] }>;
  /** Read-only: Deal snapshots by id (at most 50 ids per call). */
  dealsByIds?(ids: string[]): Promise<DealSnapshot[]>;
  /** Read-only: Deals modified strictly after `afterIso`, oldest change first, one page (offset cursor). */
  dealsModifiedAfter?(afterIso: string, cursor: string | null, limit: number): Promise<{ items: DealSnapshot[]; nextCursor: string | null }>;
  /** Read-only: start times of the Calls logged on each lead (one batched query; leads with none are absent). A missed call from the lead is not one. */
  callTimesForLeads?(leadIds: string[]): Promise<Record<string, string[]>>;
  upsertConversation(c: { opportunityId?: string; leadId?: string; providerRef: string; meetingTime: string; summary: string; confidence: string }): Promise<{ id: string }>;
  /** true when this CRM never writes upstream (OverlayCrm in ZOHO_READ_ONLY mode): email cannot be system-sent. */
  readonly readOnly?: boolean;
}

// ---------------------------------------------------------------- providers
export interface LeadSourceBatch { items: { raw: unknown; input: EnrichedLeadInput }[]; nextCursor: string | null }
export interface ApolloPersonHit {
  apolloId: string; firstName: string; lastName?: string; title?: string; linkedinUrl?: string;
  hasEmail?: boolean; hasDirectPhone?: boolean;
  /** Employer as Apollo has it (free search). */
  orgName?: string; orgDomain?: string;
}
/** Revealed contact (People Enrichment; CONSUMES an Apollo credit). */
export interface ApolloRevealed {
  apolloId?: string; name: string; title?: string; email?: string; emailStatus?: string; phone?: string; linkedinUrl?: string; seniority?: string;
}
export interface ApolloPort {
  pull(cursor: string | null): Promise<LeadSourceBatch>;
  /** People API Search: FREE (no credits), never reveals email/phone. Senior people at a company domain. */
  searchPeople?(q: { domain: string; seniorities: string[]; perPage?: number }): Promise<ApolloPersonHit[]>;
  /** People API Search by LinkedIn profile URL: FREE. The person and their current employer, or null. */
  searchPersonByLinkedin?(linkedinUrl: string): Promise<ApolloPersonHit | null>;
  /** People API Search by the person's name and company name (keywords): FREE. For leads with no company domain (Gmail). */
  searchPersonByName?(q: { name: string; company: string }): Promise<ApolloPersonHit[]>;
  /** People Enrichment by Apollo id / LinkedIn / name+domain: 1 credit when found. null = not found (no charge). */
  revealPerson?(q: { apolloId?: string; linkedinUrl?: string; firstName?: string; lastName?: string; domain?: string }): Promise<ApolloRevealed | null>;
}

/** A People Data Labs match: the person's current job and employer (no contact data). likelihood: PDL's match score, 1-10. */
export interface PdlPerson {
  likelihood: number; fullName?: string; firstName?: string; lastName?: string;
  title?: string; companyName?: string; companyDomain?: string; linkedinUrl?: string;
  /** Job history; start / end are "YYYY" or "YYYY-MM" when PDL knows them (no end = still there, or not known). */
  experience?: Array<{ company?: string; companyDomain?: string; title?: string; start?: string; end?: string }>;
}
/** Check-ins from an HR system, read only (services/attendance.ts). Throws when the person's day cannot be read (then: unknown). */
export interface AttendancePort { /** false = no account connected yet. Absent = always connected. */ connected?(): Promise<boolean>; day(email: string, istDate: string): Promise<{ in: boolean }> }
export interface PdlPort {
  /** Person Enrichment by name + company (website or name). 1 credit per match; null = no match (not charged). */
  findPerson(q: { name: string; company: string }): Promise<PdlPerson | null>;
}

export interface TranscriptSentence { speaker: string; text: string; startSeconds: number }
export interface MeetingIntel {
  providerRef: string;
  title: string;
  meetingTime: string;
  attendeeEmails: string[];
  /** Phone numbers of the attendees as the provider has them (any format); used to match a phone call to a lead. */
  attendeePhones?: string[];
  /** Call length in seconds, when the provider says. */
  durationSeconds?: number;
  organizerEmail?: string;
  summary: string;
  actionItems: string[];
  sentences: TranscriptSentence[];
  transcriptUrl?: string;
}
export interface MeetingIntelPort {
  getMeeting(providerRef: string): Promise<MeetingIntel | null>;
  listCompletedSince(sinceIso: string): Promise<string[]>;
}

/**
 * One email read from a connected mailbox (metadata only: no body is read or kept). Read-only port: there is no send method.
 * `at` is reliable only when `timeSource` is "server" (the provider's own sent / received time, e.g. Gmail internalDate,
 * Microsoft Graph sentDateTime / receivedDateTime); "header" = only the Date header written by the sender's machine.
 */
export interface MailMessage {
  /** Provider message id (unique per mailbox). */ id: string;
  /** RFC 5322 Message-ID: the same email seen in two mailboxes (or in Zoho) carries the same one. */ internetMessageId?: string;
  /** The connected mailbox this copy was read from (the salesperson's address). */ mailbox: string;
  from: string; to: string[]; cc: string[];
  at: string; timeSource: "server" | "header";
  subject?: string;
}
export interface MailboxPort {
  /** e.g. "gmail", "microsoft", "fake". */
  readonly provider: string;
  /** Messages in every connected mailbox sent or received at or after `sinceIso`, one page. */
  listMessages(sinceIso: string, cursor: string | null, limit: number): Promise<{ items: MailMessage[]; nextCursor: string | null; checkpoint?: string; /** Mailboxes skipped this pass and why (no secrets). */ problems?: string[] }>;
  /**
   * Optional (providers with incremental sync, e.g. Gmail history): saves a checkpoint a page returned. The sync calls it only
   * after that page's mail is filed, so a crash before filing re-reads the mail instead of skipping it.
   */
  commit?(checkpoint: string): Promise<void>;
  /** Optional: how far each mailbox has been read. Anything not "complete" means mail may be missing (shown as partial coverage). */
  coverage?(): Promise<MailboxCoverage[]>;
}
export interface MailboxCoverage {
  mailbox: string;
  /** not_started: never read; scanning: first (or post-expiry) full read under way; complete: read up to the last saved checkpoint; failed: last attempt failed. */
  state: "not_started" | "scanning" | "complete" | "failed" | "not_connected";
  /** Messages examined in the current / last full read. */ scanned?: number;
  /**
   * The interval whose mail this mailbox has fully read: from `coveredFrom` (the oldest time its full read kept; 30 days before it
   * was first read) to `coveredTo` (when it was last read up to). Mail outside it was never read: its absence means unknown.
   */
  coveredFrom?: string; coveredTo?: string;
  /**
   * false: the full read cannot be proven complete. Mail was deleted or moved to / from Trash or Spam while the list was being paged
   * (page positions may have shifted past an older message), or that could not be checked. Absence of email is then unknown.
   */
  verified?: boolean;
  /** Deletions / Trash / Spam moves seen during the last full read. */ churn?: number;
  completedAt?: string; updatedAt?: string;
  /** Why it failed (mailbox and Google's status only). */ problem?: string;
}

export interface ResearchOverview {
  /** Counts by outcome: passed / held (incl. free Tier-0 holds) / failed / researching (still running). */
  passed: number; held: number; failed: number; researching: number;
  /** Of passed / held: judged from the form alone (research skipped, no AI run). */
  passedFormOnly: number; heldFormOnly: number;
  /** Hold reasons with counts (a lead held for two reasons counts in both). */
  reasons: Record<string, number>;
  /** Summed LLM usage per model (cost is computed by the caller from list prices). */
  usage: Array<LlmUsage & { model: string }>;
  /** Best passed leads, highest pre-score first. */
  topPassed: ResearchRecord[];
}
export interface LlmUsage { inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; outputTokens: number; webSearches: number; requests: number; model?: string; key?: string }
export interface WebSearchOptions { maxUses: number; toolType?: string; blockedDomains?: string[] }
export interface LlmPort {
  /** Returns schema-validated structured output; throws on validation failure after retries. */
  structured<T>(args: {
    task: string; system: string; prompt: string; schema: z.ZodType<T>; maxTokens?: number;
    /** Adds Anthropic's server-side web search tool (bounded by maxUses). */
    webSearch?: WebSearchOptions;
    /** If the answer is cut short (max_tokens) throw LlmTruncatedError straight away instead of the built-in retry, so the caller can ask for a shorter answer. */
    failOnTruncate?: boolean;
    /** Tried when an answer fails validation, before paying for another attempt: returns the answer in the right shape, or null. */
    repair?: (input: unknown) => T | null;
    /**
     * Top-level field groups. When the answer is incomplete (and repair could not fix it), the same conversation is asked
     * for it again in these parts, each with a strict tool (shape guaranteed, no new searches), before the paid retry.
     */
    fillIn?: string[][];
    /** Public image URLs shown to the model with the prompt (e.g. a company site that is only pictures). */
    images?: string[];
    /** Called once on success with the summed usage of every request made. */
    onUsage?: (u: LlmUsage) => void;
  }): Promise<T>;
  /** false => production without ANTHROPIC_API_KEY; callers fall back (research gate: Tier 0 only). */
  readonly available?: boolean;
}

export interface Notifier {
  notify(userId: string, message: string, link?: string): Promise<void>;
}

// ---------------------------------------------------------------- operational store (Postgres)
export interface StoredEvent extends EventEnvelope { status: EventStatus; attempts: number; lastError?: string; updatedAt: string }

export interface EventStore {
  /** Atomically claims an idempotency key. false => already seen (duplicate). */
  claim(key: string, eventId: string): Promise<boolean>;
  release(key: string): Promise<void>;
  record(e: EventEnvelope, status: EventStatus): Promise<void>;
  setStatus(eventId: string, status: EventStatus, error?: string): Promise<void>;
  incrementAttempts(eventId: string): Promise<number>;
  get(eventId: string): Promise<StoredEvent | null>;
  list(filter: { status?: EventStatus; type?: EventType; limit?: number }): Promise<StoredEvent[]>;
  /** Event counts per status without loading rows (optional so custom stores stay valid; callers fall back to list). */
  countByStatus?(): Promise<Partial<Record<EventStatus, number>>>;
  /** Deletes finished (done/duplicate) events and idempotency keys last touched before `before`. Returns rows removed. */
  pruneFinished?(before: Date): Promise<{ events: number; keys: number }>;
}

export interface DeadLetter { id: string; eventId: string; event: EventEnvelope; reason: string; createdAt: string; replayedAt?: string }
export interface DeadLetterStore {
  add(event: EventEnvelope, reason: string): Promise<DeadLetter>;
  /** Newest first. pending: true = only entries not yet replayed; false = only replayed ones. */
  list(limit?: number, opts?: { pending?: boolean }): Promise<DeadLetter[]>;
  get(id: string): Promise<DeadLetter | null>;
  /** Compare-and-set: marks the entry replayed only if it was not already. false => already replayed. */
  markReplayed(id: string): Promise<boolean>;
  /** Undo markReplayed (the replay failed before the event was re-processed). */
  clearReplayed(id: string): Promise<void>;
  /** pending: true counts only entries not yet replayed. */
  count(opts?: { pending?: boolean }): Promise<number>;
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
export interface AuditStore {
  append(e: Omit<AuditEntry, "id" | "at">): Promise<AuditEntry>;
  forRecord(r: RecordRef, limit?: number): Promise<AuditEntry[]>;
}

export interface ReviewStore {
  /** Idempotent on idempotencyKey: returns existing item if key already used. */
  create(item: Omit<ReviewItem, "id" | "createdAt" | "status">): Promise<ReviewItem>;
  get(id: string): Promise<ReviewItem | null>;
  /** Oldest first by default; `newestFirst` reverses it. `offset` skips rows in that order (paging). */
  /** assigneeIds: only items assigned to one of these (an empty list matches nothing); department scope for managers. */
  list(filter: { kind?: ReviewKind; status?: ReviewStatus; assigneeId?: string; assigneeIds?: string[]; limit?: number; offset?: number; newestFirst?: boolean }): Promise<ReviewItem[]>;
  /** Compare-and-set from pending; returns null if not pending (prevents double approval). */
  decide(id: string, d: { status: "approved" | "rejected"; by: string; note?: string; edits?: Record<string, unknown> }): Promise<ReviewItem | null>;
  supersede(id: string): Promise<void>;
  /** Exact number of items per kind for the filter (no row limit): the nav badge and the tab counts. */
  countByKind(filter: { status?: ReviewStatus; assigneeId?: string; assigneeIds?: string[] }): Promise<Partial<Record<ReviewKind, number>>>;
  /**
   * Bulk "dismiss all unlinked": rejects every PENDING "Unlinked call" item that has no candidate record, in one step.
   * Items with candidates (an existing contact the call might belong to) are left for a person to look at. Returns how many.
   */
  dismissUnlinkedCalls(d: { by: string; note?: string }): Promise<number>;
}

export type SendState = "attempting" | "sent" | "unknown" | "failed_before_send";
export interface SendAttempt { id: string; approvalId: string; state: SendState; messageId?: string; error?: string; createdAt: string; updatedAt: string }
export interface SendLedger {
  /** Returns existing attempt for approvalId if any (never create a second). */
  begin(approvalId: string): Promise<{ attempt: SendAttempt; isNew: boolean }>;
  /** Never moves an attempt out of 'sent' (a confirmed send is final). */
  finish(id: string, state: Exclude<SendState, "attempting">, data?: { messageId?: string; error?: string }): Promise<void>;
  byApproval(approvalId: string): Promise<SendAttempt | null>;
  /** Attempts in `state`, newest first, optionally only those last updated before `updatedBefore` (ISO). */
  listByState(state: SendState, updatedBefore?: string, limit?: number): Promise<SendAttempt[]>;
}

export interface ConversationRecord {
  id: string;
  providerRef: string;
  meetingTime: string;
  linked: RecordRef | null;
  transcriptUrl?: string;
  summary: string;
  extraction: unknown;
  createdAt: string;
}
export interface ConversationStore {
  upsert(c: Omit<ConversationRecord, "createdAt">): Promise<ConversationRecord>;
  byProviderRef(ref: string): Promise<ConversationRecord | null>;
  /** Conversations (Fireflies meetings) linked to one record, newest meeting first. Optional so custom stores stay valid. */
  forRecord?(ref: RecordRef, limit: number): Promise<ConversationRecord[]>;
}

export interface KvStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  /** A lease shared by every running copy of the service (a deploy runs two for a moment): true when `owner` holds `key` now. Optional (one copy only). */
  tryLease?(key: string, owner: string, ttlMs: number): Promise<boolean>;
  releaseLease?(key: string, owner: string): Promise<void>;
}

// ---------------------------------------------------------------- local overlay (ZOHO_READ_ONLY)
export type OverlayRecordType = "lead" | "opportunity" | "contact" | "account";
export interface OverlayRecord {
  type: OverlayRecordType;
  id: string;
  /** true: the record exists only in Sales OS (created while read-only); data is the full record. */
  local: boolean;
  /** Full record for local records; {} for patches over a Zoho record. */
  data: Record<string, unknown>;
  /** Field patch applied over the Zoho record (or over data for local records). */
  patch: Record<string, unknown>;
  updatedAt: string;
}
export interface OverlayTask extends NextAction { createdAt: string; completedAt?: string }
export interface OverlayNote { id: string; linked: RecordRef; title: string; body: string; createdAt: string }
export interface OverlayConversation {
  id: string; providerRef: string; opportunityId?: string; leadId?: string;
  meetingTime: string; summary: string; confidence: string; updatedAt: string;
}
export interface OverlayStore {
  getRecord(type: OverlayRecordType, id: string): Promise<OverlayRecord | null>;
  /** Creates (or replaces) a local-only record. */
  putLocal(type: OverlayRecordType, id: string, data: Record<string, unknown>): Promise<OverlayRecord>;
  /** Shallow-merges the patch into the stored patch (creates a non-local overlay row if none). */
  patch(type: OverlayRecordType, id: string, patch: Record<string, unknown>): Promise<OverlayRecord>;
  /** Removes keys from the stored patch (the Zoho value shows again). No-op when the row or a key is missing. */
  unpatch(type: OverlayRecordType, id: string, keys: string[]): Promise<void>;
  /** All overlay rows of a type, oldest first. */
  listRecords(type: OverlayRecordType): Promise<OverlayRecord[]>;
  addTask(t: NextAction): Promise<OverlayTask>;
  getTask(id: string): Promise<OverlayTask | null>;
  /** Marks a task done; for a Zoho task id not in the store, records a local "done" marker linked to the record. */
  completeTask(id: string, linked: RecordRef): Promise<void>;
  /** Locally created tasks for a record (any status), oldest first. */
  tasksFor(linked: RecordRef): Promise<OverlayTask[]>;
  /** The subset of ids (local or Zoho task ids) marked done locally. */
  completedTaskIds(ids: string[]): Promise<string[]>;
  addNote(n: Omit<OverlayNote, "createdAt">): Promise<OverlayNote>;
  /** Oldest first. */
  notesFor(linked: RecordRef): Promise<OverlayNote[]>;
  addActivity(a: Activity): Promise<Activity>;
  /** Newest first. */
  activitiesFor(linked: RecordRef, limit: number): Promise<Activity[]>;
  /** Idempotent on providerRef (keeps the first id). */
  upsertConversation(c: Omit<OverlayConversation, "updatedAt">): Promise<OverlayConversation>;
  conversationByProviderRef(ref: string): Promise<OverlayConversation | null>;
}

export interface Stores {
  events: EventStore;
  deadLetters: DeadLetterStore;
  audit: AuditStore;
  reviews: ReviewStore;
  sends: SendLedger;
  conversations: ConversationStore;
  kv: KvStore;
  /** Local CRM overlay used when Zoho is read-only (optional so custom Stores stay valid). */
  overlay?: OverlayStore;
  /** Console role assignments + users-seen list (optional so custom Stores stay valid). */
  roles?: import("../store/roles.js").RoleStore;
  /** API keys for other apps and the log of their calls (optional so custom Stores stay valid; absent = key auth off). */
  apiKeys?: import("../store/api-keys.js").ApiKeyStore;
  /** Enrichment results and daily credit counters (Sales OS only; never written to Zoho). */
  enrichment: EnrichmentStore;
  /** Lead research (Claude + web search) and gate verdicts (Sales OS only). */
  research: ResearchStore;
  /** Local copy of the Zoho leads, refreshed by the leadMirrorSync job (optional so custom Stores stay valid). */
  leadMirror?: LeadMirrorStore;
  /** Lead status changes the lead mirror saw in Zoho (optional so custom Stores stay valid). */
  statusLog?: StatusLogStore;
  /** Activity log: every change, automatic action and webhook call (optional so custom Stores stay valid). */
  activity?: ActivityStore;
  /** AI spend log: the tokens and web searches of every AI call (optional so custom Stores stay valid). */
  aiSpend?: AiSpendStore;
  /** In-app notifications (the bell); optional so custom Stores stay valid (absent = only the chat webhook / log). */
  notifications?: NotificationStore;
  /** What was sent to the CRM's Sales OS fields per lead, and what waits (services/crm-push.ts); optional so custom Stores stay valid. */
  crmPush?: CrmPushStore;
}

// ---------------------------------------------------------------- lead data sent to the CRM
/** Sales OS's own fields on a CRM lead (nobody else fills them). null clears one. */
export interface LeadPushOwn {
  tier: "A" | "B" | "C" | null; result: "Pass" | "Hold" | null; reason: string | null; score: number | null; decisionMaker: string | null;
  summary: string | null; talkingPoints: string | null; research: string | null; history: string | null; duplicate: boolean;
  /** When the CRM may allocate it: it has a tier and is no duplicate (on hold or not). */
  readyAt: string | null; updatedAt: string; link: string | null;
}
/** The CRM's own fields that may be filled, only while they are empty there. Never replaced, never cleared. */
export interface LeadPushFill { title?: string; linkedinUrl?: string; secondaryEmail?: string; employeeCount?: number; annualRevenue?: number }
export interface LeadPushResult {
  /** gone = not in the CRM any more; converted = no longer a lead; busy = someone keeps changing it right now (try later). */
  status: "written" | "gone" | "converted" | "busy";
  modifiedAt?: string;
}
export interface LeadPushOptions {
  /** Let the CRM's own rules run on this change, only when it gives the lead its Ready At (empty in the CRM until now). Default: they never run. */
  workflows?: boolean;
  /** Guard check only: pretend the lead was read at this time, so the CRM must refuse the write when it changed since. */
  pretendReadAt?: string;
  /** Called with what the CRM has now and what is about to be filled, right before the write. When it throws nothing is written. */
  beforeWrite?(live: { lastActivityAt?: string; modifiedAt?: string; fill: LeadPushFill; /** What the fillable fields hold now (a field hidden from us is left out). */ now: Partial<Record<keyof LeadPushFill, unknown>> }): Promise<void>;
}
export interface LeadClearOptions extends Pick<LeadPushOptions, "pretendReadAt"> { dryRun?: boolean; beforeWrite?(live: { lastActivityAt?: string; modifiedAt?: string }): Promise<void> }
export interface LeadClearResult {
  /** cleared = the fields in `cleared` are empty now (dryRun: would be); nothing = none of them still holds our value. */
  status: "cleared" | "nothing" | "gone" | "converted" | "busy"; modifiedAt?: string; cleared: Array<keyof LeadPushFill>;
  /** What the CRM holds in the fields that were left alone. */
  kept: Partial<Record<keyof LeadPushFill, unknown>>;
}
export interface CrmPushRow {
  leadId: string;
  /** Waiting to be sent since. */
  dirtyAt?: string; nextTryAt?: string; fails: number; error?: string;
  hash?: string; pushedAt?: string;
  /** Set right before a write; the CRM's modified time of our last write; the lead's last activity before our writes. */
  startedAt?: string; crmModifiedAt?: string; savedActivityAt?: string;
  /** The lead's modified time before our writes. */
  savedModifiedAt?: string;
  readyAt?: string;
  /** Empty CRM fields we filled, with the value (each is filled once in a lead's life). */
  filled: LeadPushFill;
  /** Being filled by a write whose answer has not come back (it may or may not have landed). */
  filling?: LeadPushFill;
}
/** Tries after which a waiting lead counts as stuck (about 15 minutes). */
export const CRM_PUSH_STUCK = 4;
export interface CrmPushStore {
  mark(leadIds: string[], at: string): Promise<void>;
  /** Waiting rows that may be tried now: fewest failures first, then newest. */
  due(now: string, limit: number): Promise<CrmPushRow[]>;
  get(leadIds: string[]): Promise<CrmPushRow[]>;
  /** Rows of leads in whose empty CRM fields we put something, by lead id, after this one. */
  filled(afterLeadId: string, limit: number): Promise<CrmPushRow[]>;
  /** Saves everything but dirtyAt; sentUpTo: no longer waiting, unless it was marked again after that time. */
  save(row: CrmPushRow, sentUpTo?: string): Promise<void>;
  stats(): Promise<{ waiting: number; sent: number; failing: number; stuck: number; oldestWaiting: string | null; errors: Array<{ leadId: string; error: string }> }>;
}

// ---------------------------------------------------------------- in-app notifications
/**
 * One notification for one recipient. The recipient is what the sender named: a person's email (lower case), a Zoho user id,
 * or a group ("managers", "ops"). Who reads it is worked out when it is read (see services/notifications.ts).
 */
export interface NotificationEntry { id: string; recipient: string; message: string; link: string | null; at: string }
export interface NotificationStore {
  /** Stores it; the same id twice is stored once (the sender's retries and repeats on one day). */
  add(n: NotificationEntry): Promise<void>;
  /** Newest first, for any of these recipients. */
  list(recipients: string[], limit: number): Promise<NotificationEntry[]>;
  /** How many for these recipients are newer than `sinceIso` (null = all). */
  countSince(recipients: string[], sinceIso: string | null): Promise<number>;
  /** Removes notifications older than this; returns how many. */
  prune(beforeIso: string): Promise<number>;
}

// ---------------------------------------------------------------- AI spend log
/** One AI call (or one answer of a batch): what it used. Dollars are worked out when read, from list prices. */
export interface AiSpendEntry {
  at: string;
  /** The AI task: lead_research, lead_research_batch, lead_factcheck, brief, outreach_draft, discovery_extraction, ... */
  task: string;
  model: string;
  /** Answered through the Message Batches API (tokens at half price). */
  batch: boolean;
  /** Label of the API key used, when several are configured. */
  key?: string;
  /** Set for a batch answer ("batch:<batchId>:<leadId>"): the same answer is logged once even if its batch is read twice. */
  ref?: string;
  inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; outputTokens: number; webSearches: number; requests: number;
}
/** Usage summed per task, model and batch flag. */
export type AiSpendSum = Omit<AiSpendEntry, "at" | "key" | "ref">;
export interface AiSpendStore {
  append(e: AiSpendEntry): Promise<void>;
  /** Sums for entries with fromIso <= at < toIso. */
  summary(fromIso: string, toIso: string): Promise<AiSpendSum[]>;
  /** When the oldest kept entry was logged (null: nothing logged yet). Spend before it is read from the research runs. */
  firstAt(): Promise<string | null>;
  /** Deletes entries older than beforeIso; returns how many. */
  prune(beforeIso: string): Promise<number>;
}

// ---------------------------------------------------------------- activity log
export type ActorType = "user" | "api_key" | "system" | "webhook";
/** One logged activity (the JSON of /api/activity items). */
export interface ActivityEntry {
  id: string;
  at: string;
  actorType: ActorType;
  actorId: string;
  actorName: string | null;
  role: string | null;
  /** Stable key, e.g. "lead.status". */
  action: string;
  /** Plain words shown in the app. */
  label: string;
  recordType: string | null;
  recordId: string | null;
  recordName: string | null;
  method: string | null;
  route: string | null;
  status: number | null;
  ok: boolean;
  ms: number | null;
  details: Record<string, unknown> | null;
}
export interface ActivityQuery {
  /** ISO times, both inclusive. */
  from?: string;
  to?: string;
  actor?: string;
  type?: ActorType;
  /** Prefix match on the action key. */
  action?: string;
  /** Record id (a lead id). */
  lead?: string;
  /** Case-insensitive text in label, record name, actor name or actor id. */
  q?: string;
  /** Only rows with ok = false. */
  failed?: boolean;
  /** Cursor from a previous page (`next`). */
  before?: string;
  /** 1 to 200, default 50. */
  limit?: number;
}
export interface ActivityStore {
  append(entries: ActivityEntry[]): Promise<void>;
  /** Newest first; `next` is the cursor for the following page (null at the end). */
  list(q: ActivityQuery): Promise<{ items: ActivityEntry[]; next: string | null }>;
  /** Who appears in the log since `sinceIso`, most active first. */
  people(sinceIso: string): Promise<{ actorType: ActorType; actorId: string; actorName: string | null; count: number }[]>;
  /** Time of the actor's newest row (of this action, when given); null = none. */
  lastAt(actorId: string, action?: string): Promise<string | null>;
  /** Deletes rows older than `beforeIso`; returns how many. */
  prune(beforeIso: string): Promise<number>;
}

// ---------------------------------------------------------------- lead status changes (seen in Zoho by the lead mirror)
export interface StatusChange {
  leadId: string;
  /** Raw Zoho Lead_Status before and after (null = no status). */
  from: string | null;
  to: string | null;
  /** The lead's Zoho Modified_Time on the read that showed the new status (when the change was made, to the sync's accuracy). */
  changedAt: string;
  /** When Sales OS saw it. */
  detectedAt: string;
  /** Zoho owner at that time. */
  ownerId: string | null;
  leadName?: string;
}
export interface StatusLogStore {
  /** Idempotent: the same change (lead, time, from, to) is stored once. */
  append(changes: StatusChange[]): Promise<void>;
  /** Newest first. */
  forLead(leadId: string, limit?: number): Promise<StatusChange[]>;
  /** Changes with changedAt in [fromIso, toIso), newest first. */
  between(fromIso: string, toIso: string, limit?: number): Promise<StatusChange[]>;
  /** When the oldest logged change happened (null = none yet): tracking starts there. */
  firstAt(): Promise<string | null>;
}

// ---------------------------------------------------------------- lead mirror (copy of Zoho leads; Zoho stays read-only)
/** Same options as CrmPort.listLeads, plus `omit`; `limit` is not capped at 200 here and `cursor` is an offset. */
export interface LeadMirrorQuery extends ListLeadsOptions {
  /** Top-level lead keys left out of each returned lead (lighter rows when counting). */
  omit?: string[];
  /** Only leads whose Deal id (Zoho Converted_Deal) is one of these. */
  dealIds?: string[];
}
export interface LeadMirrorStore {
  /**
   * Idempotent upsert by lead id. A row is only replaced by data with the same or a newer modifiedAt (an older read never
   * overwrites a newer one); `syncedAt` is recorded either way, so a lead that Zoho still returns is never "stale".
   */
  upsertMany(leads: ListedLead[], syncedAt: string): Promise<number>;
  /** Sets only the status of the given leads (column and the stored rawStatus; null = no status). Nothing else of a row changes. Returns rows changed. */
  setStatus(ids: string[], status: string | null): Promise<number>;
  /** Same filters, order and result shape as CrmPort.listLeads (search matches last/first name, company, email, case-insensitively). */
  query(o: LeadMirrorQuery): Promise<ListLeadsResult>;
  count(): Promise<number>;
  /** Leads whose phone ends with the same last 10 digits as any of `digits` (digits only, at least 10 long). Newest first, at most 20. */
  byPhoneDigits(digits: string[]): Promise<ListedLead[]>;
  /** Lead counts per (raw status, owner, converted), for the manager overview. */
  statusOwnerCounts(): Promise<{ status: string | null; ownerId: string | null; converted: boolean; n: number }[]>;
  /** Not-converted leads per raw Zoho Lead_Source (null = no source), for the Leads filter list. */
  sourceCounts(): Promise<{ source: string | null; n: number }[]>;
  /** Rows marked converted (0 = the converted pass has not brought any in). */
  countConverted(): Promise<number>;
  /** Rows not touched by any sync since `beforeIso`: candidates for "deleted in Zoho" (the caller confirms each one in Zoho). */
  countStale(beforeIso: string): Promise<number>;
  staleIds(beforeIso: string, limit: number): Promise<string[]>;
  /** Removes the given rows, but only those still untouched since `beforeIso` (a sync that refreshed one in the meantime keeps it). */
  deleteStaleIds(ids: string[], beforeIso: string): Promise<number>;
}

// ---------------------------------------------------------------- enrichment (Sales OS store; never written to Zoho)
export type EnrichmentProvider = "apollo" | "clay";
export type EnrichmentStatus = "requested" | "done" | "not_found" | "failed";
export type EnrichmentReason = "new" | "backfill" | "on_demand";
/** Credit counters are shared: research credits use provider "research" in the same table. */
export type CreditProvider = EnrichmentProvider | "research";
export interface EnrichmentData {
  /** Work email found by the provider (locked/placeholder values dropped). */
  email?: string;
  /** Personal email (Gmail etc.) found by the provider: first priority for outreach. */
  personalEmail?: string;
  title?: string;
  seniority?: string;
  linkedinUrl?: string;
  phone?: string;
  employeeCount?: number;
  industry?: string;
  companyDomain?: string;
  companyCountry?: string;
  companyRevenue?: number;
  technologies?: string[];
  raw?: unknown;
}
export interface EnrichmentRecord {
  id: string;
  zohoLeadId: string;
  provider: EnrichmentProvider;
  status: EnrichmentStatus;
  /** provider:zohoLeadId:yyyy-mm-dd (UNIQUE): one request per provider, lead and UTC day. */
  requestKey: string;
  reason: EnrichmentReason;
  /** UTC day whose credit this request reserved. */
  day: string;
  requestedBy?: string;
  data?: EnrichmentData;
  requestedAt: string;
  completedAt?: string;
  error?: string;
  /** Set (once) right before the provider is called; a set marker means the provider may already have charged. */
  dispatchedAt?: string;
}
export interface EnrichmentStore {
  /** Idempotent on requestKey: created=false returns the existing row. */
  createRequest(r: { zohoLeadId: string; provider: EnrichmentProvider; requestKey: string; reason: EnrichmentReason; day: string; requestedBy?: string }): Promise<{ record: EnrichmentRecord; created: boolean }>;
  get(id: string): Promise<EnrichmentRecord | null>;
  byRequestKey(key: string): Promise<EnrichmentRecord | null>;
  /** Compare-and-set from "requested"; null if the row is missing or already final. */
  complete(id: string, r: { status: Exclude<EnrichmentStatus, "requested">; data?: EnrichmentData; error?: string }): Promise<EnrichmentRecord | null>;
  /** Newest first. */
  forLead(zohoLeadId: string, limit?: number): Promise<EnrichmentRecord[]>;
  /** Newest-first history per lead (list views). slim: the provider's raw payload is left out of `data` (counting many leads). */
  forLeads(zohoLeadIds: string[], opts?: { slim?: boolean }): Promise<Record<string, EnrichmentRecord[]>>;
  /** Atomic check-and-increment: true (and incremented) if used < cap, false when capped. */
  reserveCredit(provider: CreditProvider, day: string, bucket: EnrichmentReason, cap: number): Promise<boolean>;
  /** Returns one reserved credit (never below 0). */
  releaseCredit(provider: CreditProvider, day: string, bucket: EnrichmentReason): Promise<void>;
  creditsUsed(day: string): Promise<{ provider: CreditProvider; bucket: EnrichmentReason; used: number }[]>;
  /** Sum of credits per provider for days in [fromDay, toDayExclusive). */
  creditsUsedInRange(fromDay: string, toDayExclusive: string): Promise<{ provider: CreditProvider; used: number }[]>;
  countByStatus(): Promise<Record<EnrichmentStatus, number>>;
  /** Successful enrichments (status done) completed in [fromIso, toIso), counted once per lead. */
  leadsEnrichedInRange(fromIso: string, toIso: string): Promise<number>;
  /** Compare-and-set: sets dispatchedAt if the row is "requested" and not yet dispatched. false otherwise. */
  markDispatched(id: string): Promise<boolean>;
  /** Clears dispatchedAt (the provider rejected the call before processing it, e.g. 429). */
  clearDispatched(id: string): Promise<void>;
  /** Requests created by one user for a UTC day and reason, per provider. */
  countRequestedBy(requestedBy: string, day: string, reason: EnrichmentReason): Promise<Partial<Record<EnrichmentProvider, number>>>;
}

/** One provider lookup. "pending" = push-based provider calls back later (Clay). */
export type EnricherResult =
  | { status: "done"; data: EnrichmentData }
  | { status: "not_found"; charged: boolean }
  | { status: "pending" };
export interface Enricher {
  provider: EnrichmentProvider;
  /** false => not configured; the orchestrator neither reserves a credit nor calls it. */
  enabled(): boolean;
  enrich(req: { requestId: string; lead: Lead }): Promise<EnricherResult>;
}
export type Enrichers = Partial<Record<EnrichmentProvider, Enricher>>;

// ---------------------------------------------------------------- lead research (Sales OS store; never written to Zoho)
export type ResearchStatus = "requested" | "done" | "failed" | "skipped";
export interface ResearchRecord {
  id: string;
  zohoLeadId: string;
  /** skipped = gate decided without an LLM call (Tier 0 hold, or research unavailable). */
  status: ResearchStatus;
  /** research:zohoLeadId:yyyy-mm-dd (UNIQUE). */
  requestKey: string;
  reason: EnrichmentReason;
  day: string;
  requestedBy?: string;
  model?: string;
  promptVersion?: string;
  data?: import("../schemas/research.js").ResearchData;
  gate?: import("../core/gate.js").GateResult;
  usage?: LlmUsage;
  error?: string;
  requestedAt: string;
  dispatchedAt?: string;
  completedAt?: string;
  /** Human 👍/👎 per part of the research (accuracy tracking). */
  feedback?: ResearchFeedback;
}
export type FeedbackPart = "company" | "poc" | "decisionMakers" | "financeHead" | "triggers" | "outreach";
export const FEEDBACK_PARTS: FeedbackPart[] = ["company", "poc", "decisionMakers", "financeHead", "triggers", "outreach"];
export interface FeedbackEntry { verdict: "correct" | "wrong"; by: string; at: string; note?: string; /** Name shown with the verdict (entries from before 9 Dec 2026 have none). */ byName?: string }
/** One research part a person marked wrong (the manager list). */
export interface WrongFeedback { researchId: string; zohoLeadId: string; part: FeedbackPart; entry: FeedbackEntry }
export type ResearchFeedback = Partial<Record<FeedbackPart, FeedbackEntry>>;
export interface ResearchStore {
  /** Idempotent on requestKey: created=false returns the existing row. */
  create(r: { zohoLeadId: string; requestKey: string; reason: EnrichmentReason; day: string; requestedBy?: string; status: "requested" | "skipped"; gate?: import("../core/gate.js").GateResult }): Promise<{ record: ResearchRecord; created: boolean }>;
  get(id: string): Promise<ResearchRecord | null>;
  byRequestKey(key: string): Promise<ResearchRecord | null>;
  /** Compare-and-set from "requested". */
  complete(id: string, r: { status: "done" | "failed"; data?: import("../schemas/research.js").ResearchData; gate?: import("../core/gate.js").GateResult; usage?: LlmUsage; model?: string; promptVersion?: string; error?: string }): Promise<ResearchRecord | null>;
  /** Newest first. */
  forLead(zohoLeadId: string, limit?: number): Promise<ResearchRecord[]>;
  /** slim: `data`, `usage` and `feedback` are left out (counting many leads; the tab rules only read status and gate). */
  forLeads(zohoLeadIds: string[], opts?: { slim?: boolean }): Promise<Record<string, ResearchRecord[]>>;
  markDispatched(id: string): Promise<boolean>;
  clearDispatched(id: string): Promise<void>;
  countByStatus(): Promise<Record<ResearchStatus, number>>;
  /** Research still "requested" that was requested before this time (stuck: e.g. the service restarted mid-call). */
  stuckRequested(beforeIso: string): Promise<ResearchRecord[]>;
  /** Failed research completed at or after this time, newest first (credit-failure re-run and the Ops count). */
  failedSince(sinceIso: string, limit?: number): Promise<ResearchRecord[]>;
  /** Lead ids whose latest research matches (gate outcome / review / researching, optional priority), best score first. */
  leadIdsByGate(f: { gate?: "pass" | "hold" | "review" | "pending" | "todo"; priority?: string }): Promise<string[]>;
  /** Replaces a completed record's gate (re-check of held leads under new rules). */
  setGate(id: string, gate: import("../core/gate.js").GateResult): Promise<void>;
  /** Replace the stored research data of a finished row (free facts added later; no AI call). */
  setData(id: string, data: import("../schemas/research.js").ResearchData): Promise<void>;
  /** Random completed ("done") research since the given time, with data (weekly fact-check audit). */
  sampleDone(sinceIso: string, limit: number): Promise<ResearchRecord[]>;
  /** Dashboard aggregates for research requested in [fromIso, toIso). */
  overview(fromIso: string, toIso: string, topLimit: number): Promise<ResearchOverview>;
  /** Sets (or with null clears) one part's feedback; returns the updated record, null if missing. */
  setFeedback(id: string, part: FeedbackPart, entry: FeedbackEntry | null): Promise<ResearchRecord | null>;
  /** Correct / wrong counts per part across all research (latest verdict per row and part). */
  feedbackStats(): Promise<Record<FeedbackPart, { correct: number; wrong: number }>>;
  /** Parts marked wrong since the given time, newest first. */
  wrongFeedback(sinceIso: string, limit: number): Promise<WrongFeedback[]>;
}

// ---------------------------------------------------------------- bus
export interface EventBus {
  /** Publish an envelope; dispatcher dedupes on idempotency_key. */
  publish(e: EventEnvelope): Promise<void>;
}

export type { LeadStatus, OpportunityStage };
