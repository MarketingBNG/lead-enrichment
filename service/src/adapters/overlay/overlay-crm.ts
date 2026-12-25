/**
 * OverlayCrm: a CrmPort decorator for ZOHO_READ_ONLY mode.
 * - Reads delegate to the inner CRM (Zoho, or FakeCrm in dev) and merge the local overlay:
 *   field patches (incl. enrichment, status, stage), local tasks as next actions, local notes,
 *   activities and conversations, and records created only in Sales OS (ids prefixed "local_").
 * - Writes go ONLY to the OverlayStore. Nothing mutating is ever called on the inner CRM.
 * - sendEmail always throws ReadOnlyError: outreach is manual ("copy and send from your mailbox").
 */
import type { PolicyConfig } from "../../config/schema.js";
import type {
  Activity, Contact, CrmUser, Lead, NextAction, Opportunity, OpportunityStage, RecordRef,
} from "../../schemas/canonical.js";
import { ACTIVE_LEAD_STATUSES, ACTIVE_STAGES } from "../../schemas/canonical.js";
import type { DealSnapshot } from "../../schemas/canonical.js";
import {
  ReadOnlyError,
  type Clock, type ConvertLeadResult, type CrmMatches, type CrmPort, type IdGen, type LeadCreate, type LeadMatchQuery,
  type LeadPatch, type ListLeadsOptions, type ListLeadsResult, type ListedLead, type OpportunityPatch, type OverlayRecord, type OverlayRecordType, type OverlayStore,
  type CallLogEntry, type CallSummary, type LeadClearOptions, type LeadClearResult, type LeadPushFill, type LeadPushOptions, type LeadPushOwn, type LeadPushResult, type SendEmailRequest, type SendEmailResult, type TaskCreate,
} from "../../ports/index.js";
import { ZohoValidationError } from "../zoho/http.js";
import { missingStageEvidence } from "../zoho/crm.js";

/** Prefix of every id created by the overlay (records that exist only in Sales OS). */
export const LOCAL_ID_PREFIX = "local_";
/** How long the snapshot of local lead patches is reused by the Leads list (see leadPatchSnapshot). */
const PATCH_CACHE_MS = 5_000;
export const isLocalId = (id: string): boolean => id.startsWith(LOCAL_ID_PREFIX);

const lc = (s: string | undefined | null) => (s ?? "").trim().toLowerCase();
const normDomain = (d: string | undefined) => lc(d).replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
const normLinkedin = (u: string | undefined) => lc(u).replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/+$/, "");
const CONVERTED_FROM = "_convertedFromLeadId";

interface ManagedSource { listManagedRecords(): Promise<{ leads: Lead[]; opportunities: Opportunity[] }> }
const hasManaged = (c: CrmPort): c is CrmPort & ManagedSource =>
  typeof (c as Partial<ManagedSource>).listManagedRecords === "function";

export interface OverlayCrmOptions {
  inner: CrmPort;
  store: OverlayStore;
  clock: Clock;
  ids: IdGen;
  policy: PolicyConfig;
}

/** Removes internal (underscore) keys before a record leaves the overlay. */
function publicView<T>(o: Record<string, unknown>): T {
  return Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith("_"))) as T;
}

export class OverlayCrm implements CrmPort {
  readonly readOnly = true;
  private readonly inner: CrmPort;
  private readonly store: OverlayStore;
  private readonly clock: Clock;
  private readonly ids: IdGen;
  private readonly policy: PolicyConfig;
  private patchCache: { at: number; p: Promise<Map<string, OverlayRecord>> } | null = null;

  constructor(o: OverlayCrmOptions) {
    this.inner = o.inner; this.store = o.store; this.clock = o.clock; this.ids = o.ids; this.policy = o.policy;
  }

  private nowIso(): string { return this.clock.now().toISOString(); }
  private newId(kind: string): string { return `${LOCAL_ID_PREFIX}${this.ids.next(kind)}`; }

  // ------------------------------------------------------------ merge helpers
  private mergeRecord<T>(base: Record<string, unknown>, rec: OverlayRecord | null): T {
    if (!rec) return publicView<T>(base);
    const out: Record<string, unknown> = { ...base, ...rec.patch };
    if (base.discovery || rec.patch.discovery) {
      out.discovery = { ...((base.discovery as object) ?? {}), ...((rec.patch.discovery as object) ?? {}) };
    }
    // A listed lead carries Zoho's raw status, which is shown before the patched one: a status picked in Sales OS replaces it.
    const picked = (rec.patch._localStatus as { to?: unknown } | undefined)?.to;
    if (typeof picked === "string" && picked && base.rawStatus !== undefined) out.rawStatus = picked;
    return publicView<T>(out);
  }

  private async materialize<T>(type: OverlayRecordType, id: string, fetchInner: () => Promise<T | null>): Promise<T | null> {
    const rec = await this.store.getRecord(type, id);
    if (isLocalId(id)) return rec?.local ? this.mergeRecord<T>({ ...rec.data, id }, rec) : null;
    const base = await fetchInner();
    if (!base) return null;
    return this.mergeRecord<T>(base as Record<string, unknown>, rec);
  }

  private async overlayLeads(list: Lead[]): Promise<Lead[]> {
    return Promise.all(list.map(async (l) => this.mergeRecord<Lead>(l as unknown as Record<string, unknown>, await this.store.getRecord("lead", l.id))));
  }
  private async overlayOpps(list: Opportunity[]): Promise<Opportunity[]> {
    return Promise.all(list.map(async (o) => this.mergeRecord<Opportunity>(o as unknown as Record<string, unknown>, await this.store.getRecord("opportunity", o.id))));
  }
  private async localOf<T>(type: OverlayRecordType): Promise<T[]> {
    return (await this.store.listRecords(type)).filter((r) => r.local).map((r) => this.mergeRecord<T>({ ...r.data, id: r.id }, r));
  }
  /** Zoho records patched locally (not local-only), re-read and merged. Used for "managed" lists. */
  private async patchedRemote<T>(type: OverlayRecordType, fetchInner: (id: string) => Promise<T | null>, skip: Set<string>): Promise<T[]> {
    const out: T[] = [];
    for (const r of await this.store.listRecords(type)) {
      if (r.local || skip.has(r.id) || r.patch.salesOsManaged !== true) continue;
      const base = await fetchInner(r.id);
      if (base) out.push(this.mergeRecord<T>(base as Record<string, unknown>, r));
    }
    return out;
  }

  // ------------------------------------------------------------ reads
  async findMatches(q: LeadMatchQuery): Promise<CrmMatches> {
    const remote = await this.inner.findMatches(q);
    const email = lc(q.email);
    const li = normLinkedin(q.linkedinUrl);
    const domain = normDomain(q.domain);
    const last = lc(q.lastName);
    const strong = (p: { email?: string; linkedinUrl?: string }) =>
      (email !== "" && lc(p.email) === email) || (li !== "" && normLinkedin(p.linkedinUrl) === li);
    const localLeads = (await this.localOf<Lead>("lead")).filter((l) =>
      strong(l) || (last !== "" && domain !== "" && lc(l.lastName) === last && normDomain(l.domain) === domain));
    const localContacts = (await this.localOf<Contact>("contact")).filter((c) => strong(c));
    const localAccounts = (await this.localOf<CrmMatches["accounts"][number]>("account")).filter((a) => domain !== "" && normDomain(a.domain) === domain);
    return {
      leads: [...(await this.overlayLeads(remote.leads)), ...localLeads],
      contacts: [...remote.contacts, ...localContacts],
      accounts: [...remote.accounts, ...localAccounts],
    };
  }

  getLead(id: string): Promise<Lead | null> {
    return this.materialize<Lead>("lead", id, () => this.inner.getLead(id));
  }

  getOpportunity(id: string): Promise<Opportunity | null> {
    return this.materialize<Opportunity>("opportunity", id, () => this.inner.getOpportunity(id));
  }

  async openOpportunitiesForAccount(accountId: string): Promise<Opportunity[]> {
    const remote = isLocalId(accountId) ? [] : await this.overlayOpps(await this.inner.openOpportunitiesForAccount(accountId));
    const local = (await this.localOf<Opportunity>("opportunity")).filter((o) => o.accountId === accountId);
    return [...remote, ...local].filter((o) => o.stage !== null && ACTIVE_STAGES.includes(o.stage));
  }

  async findByEmails(emails: string[]): Promise<{ leads: Lead[]; contacts: Contact[] }> {
    const remote = await this.inner.findByEmails(emails);
    const set = new Set(emails.map(lc).filter(Boolean));
    return {
      leads: [...(await this.overlayLeads(remote.leads)), ...(await this.localOf<Lead>("lead")).filter((l) => set.has(lc(l.email)))],
      contacts: [...remote.contacts, ...(await this.localOf<Contact>("contact")).filter((c) => set.has(lc(c.email)))],
    };
  }

  async openTasks(linked: RecordRef): Promise<NextAction[]> {
    const remote = isLocalId(linked.id) ? [] : await this.inner.openTasks(linked);
    const done = new Set(await this.store.completedTaskIds(remote.map((t) => t.id)));
    const local = (await this.store.tasksFor(linked)).filter((t) => t.status === "open")
      .map(({ createdAt: _c, completedAt: _d, ...t }) => t as NextAction);
    return [...remote.filter((t) => !done.has(t.id)), ...local];
  }

  async recentActivities(linked: RecordRef, limit: number): Promise<Activity[]> {
    const remote = isLocalId(linked.id) ? [] : await this.inner.recentActivities(linked, limit);
    const local = await this.store.activitiesFor(linked, limit);
    return [...remote, ...local].sort((x, y) => Date.parse(y.timestamp) - Date.parse(x.timestamp)).slice(0, limit);
  }

  async tasksModifiedAfter(afterIso: string, cursor: string | null, limit: number): Promise<{ items: { recordId: string; modifiedAt?: string }[]; nextCursor: string | null }> {
    return this.inner.tasksModifiedAfter ? this.inner.tasksModifiedAfter(afterIso, cursor, limit) : { items: [], nextCursor: null };
  }

  async statusHistory(leadId: string): Promise<Array<{ at: string; from: string | null; to: string | null; by?: string; source?: string }>> {
    return this.inner.statusHistory && !isLocalId(leadId) ? this.inner.statusHistory(leadId) : [];
  }

  async callsChangedAfter(afterIso: string, cursor: string | null, limit: number): Promise<{ items: { recordId: string; modifiedAt?: string }[]; nextCursor: string | null }> {
    return this.inner.callsChangedAfter ? this.inner.callsChangedAfter(afterIso, cursor, limit) : { items: [], nextCursor: null };
  }

  async callLog(linked: RecordRef, limit: number): Promise<CallLogEntry[]> {
    return this.inner.callLog && !isLocalId(linked.id) ? this.inner.callLog(linked, limit) : [];
  }

  async callSummary(recordIds?: string[]): Promise<Record<string, CallSummary>> {
    return this.inner.callSummary ? this.inner.callSummary(recordIds) : {};
  }

  async openTaskDueDates(recordIds?: string[]): Promise<Record<string, string>> {
    return this.inner.openTaskDueDates ? this.inner.openTaskDueDates(recordIds) : {};
  }

  async leadPicklists(): Promise<{ statuses: string[]; sources: string[] }> {
    return this.inner.leadPicklists ? this.inner.leadPicklists() : { statuses: [], sources: [] };
  }

  async dealsByIds(ids: string[]): Promise<DealSnapshot[]> {
    return this.inner.dealsByIds ? this.inner.dealsByIds(ids) : [];
  }

  async dealsModifiedAfter(afterIso: string, cursor: string | null, limit: number): Promise<{ items: DealSnapshot[]; nextCursor: string | null }> {
    return this.inner.dealsModifiedAfter ? this.inner.dealsModifiedAfter(afterIso, cursor, limit) : { items: [], nextCursor: null };
  }

  async callTimesForLeads(leadIds: string[]): Promise<Record<string, string[]>> {
    return this.inner.callTimesForLeads ? this.inner.callTimesForLeads(leadIds.filter((id) => !isLocalId(id))) : {};
  }

  async listActiveLeads(): Promise<Lead[]> {
    const remote = await this.overlayLeads(await this.inner.listActiveLeads());
    const seen = new Set(remote.map((l) => l.id));
    const patched = await this.patchedRemote<Lead>("lead", (id) => this.inner.getLead(id), seen);
    const local = await this.localOf<Lead>("lead");
    return [...remote, ...patched, ...local].filter((l) =>
      l.salesOsManaged && !l.converted && l.status !== null && ACTIVE_LEAD_STATUSES.includes(l.status));
  }

  async listActiveOpportunities(): Promise<Opportunity[]> {
    const remote = await this.overlayOpps(await this.inner.listActiveOpportunities());
    const seen = new Set(remote.map((o) => o.id));
    const patched = await this.patchedRemote<Opportunity>("opportunity", (id) => this.inner.getOpportunity(id), seen);
    const local = await this.localOf<Opportunity>("opportunity");
    return [...remote, ...patched, ...local].filter((o) => o.salesOsManaged && o.stage !== null && ACTIVE_STAGES.includes(o.stage));
  }

  /** Optional capability (manager funnel): every managed record, open or closed, overlay applied. */
  async listManagedRecords(): Promise<{ leads: Lead[]; opportunities: Opportunity[] }> {
    const base = hasManaged(this.inner) ? await this.inner.listManagedRecords() : { leads: [], opportunities: [] };
    const leads = await this.overlayLeads(base.leads);
    const opps = await this.overlayOpps(base.opportunities);
    const patchedLeads = await this.patchedRemote<Lead>("lead", (id) => this.inner.getLead(id), new Set(leads.map((l) => l.id)));
    const patchedOpps = await this.patchedRemote<Opportunity>("opportunity", (id) => this.inner.getOpportunity(id), new Set(opps.map((o) => o.id)));
    return {
      leads: [...leads, ...patchedLeads, ...(await this.localOf<Lead>("lead"))].filter((l) => l.salesOsManaged),
      opportunities: [...opps, ...patchedOpps, ...(await this.localOf<Opportunity>("opportunity"))].filter((o) => o.salesOsManaged),
    };
  }

  listUsers(): Promise<CrmUser[]> { return this.inner.listUsers(); }
  /**
   * Zoho owner sync: the Owner goes to the real CRM (the only write that does). No local patch: the copy of Zoho picks the new owner
   * up on its next sync, and a later owner change made in Zoho is never hidden behind a stale patch.
   */
  async writeLeadOwner(id: string, ownerId: string): Promise<void> {
    if (!this.inner.writeLeadOwner) throw new Error("This CRM cannot take an owner change");
    await this.inner.writeLeadOwner(id, ownerId);
  }
  /** Sales OS's own fields (and empty ones it may fill) go to the real CRM; no local patch. */
  async pushLeadData(id: string, own: LeadPushOwn, fill: LeadPushFill, opts?: LeadPushOptions): Promise<LeadPushResult> {
    if (!this.inner.pushLeadData) throw new Error("This CRM cannot take Sales OS data");
    return this.inner.pushLeadData(id, own, fill, opts);
  }
  /** Our own fills taken back on the real CRM; no local patch. */
  async clearLeadFill(id: string, wrote: LeadPushFill, opts?: LeadClearOptions): Promise<LeadClearResult> {
    if (!this.inner.clearLeadFill) throw new Error("This CRM cannot take Sales OS data");
    return this.inner.clearLeadFill(id, wrote, opts);
  }
  usersAll(): Promise<CrmUser[]> { return this.inner.usersAll ? this.inner.usersAll() : Promise.resolve([]); }
  userNamesAll(): Promise<Map<string, string>> { return this.inner.userNamesAll ? this.inner.userNamesAll() : Promise.resolve(new Map()); }

  /** Pages straight from the inner CRM (Zoho-native filters), with local patches applied to each item. */
  async listLeads(opts: ListLeadsOptions): Promise<ListLeadsResult> {
    const r = await this.inner.listLeads(opts);
    let items = await Promise.all(r.items.map(async (l) =>
      this.mergeRecord<ListedLead>(l as unknown as Record<string, unknown>, await this.store.getRecord("lead", l.id))));
    // Department scope: a lead reassigned locally is filtered on its patched owner (no first-page additions for a set of owners).
    if (opts.ownerIds) { const set = new Set(opts.ownerIds); items = items.filter((l) => !!l.ownerId && set.has(l.ownerId)); }
    if (opts.ownerId) {
      // A reassignment saved locally is not in Zoho's owner filter: drop leads moved away, add leads moved here (first page, no other filters).
      items = items.filter((l) => l.ownerId === opts.ownerId);
      if (!opts.cursor && !opts.search && !opts.status && !opts.leadSource && !opts.createdAfter && !opts.createdBefore && !opts.ids?.length && !opts.excludeStatuses?.length) {
        const have = new Set(items.map((l) => l.id));
        for (const rec of await this.store.listRecords("lead")) {
          if (rec.local || have.has(rec.id) || rec.patch.ownerId !== opts.ownerId) continue;
          const base = await this.inner.getLead(rec.id).catch(() => null);
          if (base) items.unshift(this.mergeRecord<ListedLead>(base as unknown as Record<string, unknown>, rec));
        }
      }
    }
    return { ...r, items };
  }

  /** The inner CRM's listing as stored upstream (no local patches): what the lead mirror stores. */
  listLeadsUnpatched(opts: ListLeadsOptions): Promise<ListLeadsResult> { return this.inner.listLeads(opts); }

  /**
   * Same merge as listLeads, for leads read from the lead mirror: ONE overlay read for the whole batch (not one per lead).
   * Local-only leads are not added (listLeads never lists them either).
   */
  leadPatchSnapshot(): Promise<Map<string, OverlayRecord>> {
    // Every list / count request asks for it: share one read for a few seconds (dropped on every local lead write here).
    if (this.patchCache && Date.now() - this.patchCache.at < PATCH_CACHE_MS) return this.patchCache.p;
    const p = this.store.listRecords("lead").then((rs) => new Map(rs.filter((r) => !r.local).map((r) => [r.id, r] as const)));
    const entry = { at: Date.now(), p };
    this.patchCache = entry;
    p.catch(() => { if (this.patchCache === entry) this.patchCache = null; });
    return p;
  }

  invalidateLeadPatches(): void { this.patchCache = null; }

  async applyLeadPatches(items: ListedLead[], snapshot?: Map<string, OverlayRecord>): Promise<ListedLead[]> {
    const patched = snapshot ?? await this.leadPatchSnapshot();
    if (!patched.size) return items;
    return items.map((l) => {
      const rec = patched.get(l.id);
      return rec ? this.mergeRecord<ListedLead>(l as unknown as Record<string, unknown>, rec) : l;
    });
  }

  // ------------------------------------------------------------ writes (overlay only)
  async createLead(lead: LeadCreate): Promise<Lead> {
    const id = this.newId("lead");
    const data = { ...lead, id, salesOsManaged: true, modifiedAt: this.nowIso() };
    this.patchCache = null;
    const rec = await this.store.putLocal("lead", id, data);
    return this.mergeRecord<Lead>({ ...rec.data, id }, rec);
  }

  async updateLead(id: string, patch: LeadPatch): Promise<Lead> {
    const cur = await this.getLead(id);
    if (!cur) throw new Error(`lead ${id} not found`);
    const { id: _ignored, ...rest } = patch as LeadPatch & { id?: string };
    this.patchCache = null;
    await this.store.patch("lead", id, { ...rest, modifiedAt: this.nowIso() });
    this.patchCache = null;
    return (await this.getLead(id))!;
  }

  private async patchOpp(id: string, cur: Opportunity, patch: OpportunityPatch & { stage?: OpportunityStage | null; stageEnteredAt?: string }): Promise<Opportunity> {
    const { discovery, ...rest } = patch;
    const p: Record<string, unknown> = { ...rest, modifiedAt: this.nowIso() };
    delete p.id;
    if (discovery) p.discovery = { ...cur.discovery, ...discovery };
    await this.store.patch("opportunity", id, p);
    return (await this.getOpportunity(id))!;
  }

  async updateOpportunity(id: string, patch: OpportunityPatch): Promise<Opportunity> {
    const cur = await this.getOpportunity(id);
    if (!cur) throw new Error(`opportunity ${id} not found`);
    return this.patchOpp(id, cur, patch);
  }

  async transitionStage(id: string, to: OpportunityStage, fields: OpportunityPatch): Promise<Opportunity> {
    const cur = await this.getOpportunity(id);
    if (!cur) throw new ZohoValidationError(`opportunity ${id} not found`, 404, "NOT_FOUND");
    const { stage: _ignored, ...rest } = fields;
    const missing = missingStageEvidence(this.policy, to, cur, rest);
    if (missing.length) {
      throw new ZohoValidationError(`Missing required evidence for stage "${to}": ${missing.join(", ")}`, 422, "MISSING_STAGE_EVIDENCE", { missing }, missing);
    }
    return this.patchOpp(id, cur, { ...rest, stage: to, ...(cur.stage === to ? {} : { stageEnteredAt: this.nowIso() }) });
  }

  /** Local conversion: a local account (reused by domain), contact and opportunity. Idempotent per lead. */
  async convertLead(leadId: string, dealName: string): Promise<ConvertLeadResult> {
    const lead = await this.getLead(leadId);
    if (!lead) throw new Error(`lead ${leadId} not found`);
    const prior = (await this.store.listRecords("opportunity")).find((r) => r.local && r.data[CONVERTED_FROM] === leadId);
    if (prior) return { accountId: String(prior.data.accountId), contactId: String(prior.data.contactId), opportunityId: prior.id };
    if (lead.converted) throw new Error(`lead ${leadId} already converted`);
    const now = this.nowIso();
    const domain = normDomain(lead.domain);
    let accountId = domain
      ? (await this.store.listRecords("account")).find((r) => r.local && normDomain(r.data.domain as string | undefined) === domain)?.id
      : undefined;
    if (!accountId) {
      accountId = this.newId("account");
      await this.store.putLocal("account", accountId, {
        id: accountId, name: lead.company, domain: lead.domain, industry: lead.industry, employeeCount: lead.employeeCount, ownerId: lead.ownerId,
      });
    }
    const contactId = this.newId("contact");
    await this.store.putLocal("contact", contactId, {
      id: contactId, accountId, firstName: lead.firstName, lastName: lead.lastName, title: lead.title,
      email: lead.email, phone: lead.phone, linkedinUrl: lead.linkedinUrl, ownerId: lead.ownerId, consent: lead.consent,
    });
    const opportunityId = this.newId("opp");
    await this.store.putLocal("opportunity", opportunityId, {
      id: opportunityId, name: dealName, accountId, contactId, stage: this.policy.conversion.initialStage,
      ownerId: lead.ownerId, salesOsManaged: true, nextAction: lead.nextAction, nextActionAt: lead.nextActionAt,
      discovery: {}, stageEnteredAt: now, modifiedAt: now, [CONVERTED_FROM]: leadId,
    });
    this.patchCache = null;
    await this.store.patch("lead", leadId, { converted: true, modifiedAt: now });
    this.patchCache = null;
    return { accountId, contactId, opportunityId };
  }

  async createTask(t: TaskCreate): Promise<NextAction> {
    const task: NextAction = {
      id: this.newId("task"), type: t.type, subject: t.subject, dueAt: t.dueAt, ownerId: t.ownerId,
      status: "open", source: t.source, linked: t.linked, ...(t.rationale ? { rationale: t.rationale } : {}),
    };
    const { createdAt: _c, completedAt: _d, ...stored } = await this.store.addTask(task);
    return stored as NextAction;
  }

  async completeTask(id: string): Promise<void> {
    const t = await this.store.getTask(id);
    await this.store.completeTask(id, t?.linked ?? { type: "task", id });
  }

  async addNote(linked: RecordRef, title: string, body: string): Promise<void> {
    await this.store.addNote({ id: this.newId("note"), linked, title, body });
  }

  async logActivity(a: Omit<Activity, "id">): Promise<Activity> {
    const act = await this.store.addActivity({ ...a, id: this.newId("activity") });
    if (a.linked.type === "opportunity" && (await this.getOpportunity(a.linked.id))) {
      await this.store.patch("opportunity", a.linked.id, { lastActivityAt: a.timestamp });
    }
    return act;
  }

  async sendEmail(_req: SendEmailRequest): Promise<SendEmailResult> {
    throw new ReadOnlyError("Zoho is read-only (ZOHO_READ_ONLY=true): email cannot be sent through Zoho; copy the draft and send it from your mailbox");
  }

  async upsertConversation(c: { opportunityId?: string; leadId?: string; providerRef: string; meetingTime: string; summary: string; confidence: string }): Promise<{ id: string }> {
    const rec = await this.store.upsertConversation({ ...c, id: this.newId("conv") });
    return { id: rec.id };
  }
}
