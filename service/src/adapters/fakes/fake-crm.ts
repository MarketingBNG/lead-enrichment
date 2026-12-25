/** In-memory CrmPort fake: faithful enough for handler, HTTP and acceptance tests, and dev mode. */
import type { PolicyConfig } from "../../config/schema.js";
import type {
  Account, Activity, Contact, CrmUser, Lead, NextAction, Opportunity, OpportunityStage, RecordRef,
} from "../../schemas/canonical.js";
import { ACTIVE_LEAD_STATUSES, ACTIVE_STAGES } from "../../schemas/canonical.js";
import type {
  Clock, ConvertLeadResult, CrmMatches, CrmPort, IdGen, LeadCreate, LeadMatchQuery, LeadPatch,
  LeadClearOptions, LeadClearResult, LeadPushFill, LeadPushOptions, LeadPushOwn, LeadPushResult, OpportunityPatch, SendEmailRequest, SendEmailResult, TaskCreate,
} from "../../ports/index.js";

/** Mirrors the error the Zoho adapter raises when a Blueprint transition lacks mandatory fields. */
export class ZohoValidationError extends Error {
  constructor(message: string, public readonly missingFields: string[]) {
    super(message);
    this.name = "ZohoValidationError";
  }
}

export interface FakeNote { id: string; linked: RecordRef; title: string; body: string; createdAt: string }
export interface FakeConversation {
  id: string; opportunityId?: string; leadId?: string; providerRef: string; meetingTime: string; summary: string; confidence: string;
}
export interface SentEmail extends SendEmailRequest { messageId: string; sentAt: string }
export interface CrmCall { method: keyof CrmPort; args: unknown[] }

const clone = <T>(v: T): T => structuredClone(v);
const lc = (s: string | undefined | null) => (s ?? "").trim().toLowerCase();
const normDomain = (d: string | undefined) => lc(d).replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
const normLinkedin = (u: string | undefined) => lc(u).replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/+$/, "");
const sameRef = (a: RecordRef, b: RecordRef) => a.type === b.type && a.id === b.id;

function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split(".")) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}
const isMissing = (v: unknown) =>
  v === undefined || v === null || (typeof v === "string" && v.trim() === "") || (Array.isArray(v) && v.length === 0);

export class FakeCrm implements CrmPort {
  readonly leads = new Map<string, Lead>();
  readonly contacts = new Map<string, Contact>();
  readonly accounts = new Map<string, Account>();
  readonly opportunities = new Map<string, Opportunity>();
  readonly tasks = new Map<string, NextAction>();
  readonly notes = new Map<string, FakeNote>();
  readonly activities = new Map<string, Activity>();
  readonly conversations = new Map<string, FakeConversation>();
  readonly users = new Map<string, CrmUser>();

  readonly sentEmails: SentEmail[] = [];
  readonly calls: CrmCall[] = [];
  /** Successful write operations (seed helpers do not count). */
  writeCount = 0;

  private readonly failures = new Map<keyof CrmPort, { error: Error; remaining: number }[]>();
  private readonly policy: PolicyConfig;
  private readonly clock: Clock;
  private readonly ids: IdGen;

  constructor(opts: { policy: PolicyConfig; clock: Clock; ids: IdGen }) {
    this.policy = opts.policy;
    this.clock = opts.clock;
    this.ids = opts.ids;
  }

  // ------------------------------------------------------------ test controls
  /** The next `times` calls to `method` throw `error` before any state change. */
  failNext(method: keyof CrmPort, error: Error, times = 1): void {
    const q = this.failures.get(method) ?? [];
    q.push({ error, remaining: times });
    this.failures.set(method, q);
  }

  callsTo(method: keyof CrmPort): CrmCall[] {
    return this.calls.filter((c) => c.method === method);
  }

  private enter(method: keyof CrmPort, args: unknown[]): void {
    this.calls.push({ method, args: clone(args) });
    const q = this.failures.get(method);
    if (q && q.length > 0) {
      const head = q[0]!;
      head.remaining -= 1;
      if (head.remaining <= 0) q.shift();
      throw head.error;
    }
  }
  private nowIso(): string { return this.clock.now().toISOString(); }

  // ------------------------------------------------------------ seed helpers (not logged, not counted)
  addUser(u: Partial<CrmUser> & Pick<CrmUser, "id" | "name" | "email" | "role">): CrmUser {
    const user: CrmUser = { active: true, segments: [], capacity: 50, ...u };
    this.users.set(user.id, user);
    return clone(user);
  }
  addLead(l: Partial<Lead> & Pick<Lead, "lastName" | "company">): Lead {
    const lead = {
      source: "manual", status: null, salesOsManaged: false, converted: false,
      consent: { emailOptOut: false, whatsappConsent: false }, modifiedAt: this.nowIso(), ...l,
      id: l.id ?? this.ids.next("lead"),
    } as Lead;
    this.leads.set(lead.id, lead);
    return clone(lead);
  }
  addContact(c: Partial<Contact> & Pick<Contact, "lastName">): Contact {
    const contact = { consent: { emailOptOut: false, whatsappConsent: false }, ...c, id: c.id ?? this.ids.next("contact") } as Contact;
    this.contacts.set(contact.id, contact);
    return clone(contact);
  }
  addAccount(a: Partial<Account> & Pick<Account, "name">): Account {
    const account: Account = { ...a, id: a.id ?? this.ids.next("account") };
    this.accounts.set(account.id, account);
    return clone(account);
  }
  addOpportunity(o: Partial<Opportunity> & Pick<Opportunity, "name">): Opportunity {
    const opp = {
      stage: null, salesOsManaged: false, discovery: {}, modifiedAt: this.nowIso(), ...o, id: o.id ?? this.ids.next("opp"),
    } as Opportunity;
    this.opportunities.set(opp.id, opp);
    return clone(opp);
  }

  // ------------------------------------------------------------ CrmPort
  async findMatches(q: LeadMatchQuery): Promise<CrmMatches> {
    this.enter("findMatches", [q]);
    const email = lc(q.email);
    const li = normLinkedin(q.linkedinUrl);
    const domain = normDomain(q.domain);
    const last = lc(q.lastName);
    const strong = (p: { email?: string; linkedinUrl?: string }) =>
      (email !== "" && lc(p.email) === email) || (li !== "" && normLinkedin(p.linkedinUrl) === li);
    const leads = [...this.leads.values()].filter((l) =>
      strong(l) || (last !== "" && domain !== "" && lc(l.lastName) === last && normDomain(l.domain) === domain));
    const accounts = [...this.accounts.values()].filter((a) => domain !== "" && normDomain(a.domain) === domain);
    const accountIds = new Set(accounts.map((a) => a.id));
    const contacts = [...this.contacts.values()].filter((c) =>
      strong(c) || (last !== "" && c.accountId !== undefined && accountIds.has(c.accountId) && lc(c.lastName) === last));
    return clone({ leads, contacts, accounts });
  }

  async getLead(id: string): Promise<Lead | null> {
    this.enter("getLead", [id]);
    const l = this.leads.get(id);
    return l ? clone(l) : null;
  }

  async createLead(lead: LeadCreate): Promise<Lead> {
    this.enter("createLead", [lead]);
    const created = { ...clone(lead), id: this.ids.next("lead"), salesOsManaged: true, modifiedAt: this.nowIso() } as Lead;
    this.leads.set(created.id, created);
    this.writeCount++;
    return clone(created);
  }

  /** Owner writes (Zoho owner sync), recorded for tests. */
  ownerWrites: Array<{ id: string; ownerId: string }> = [];
  async writeLeadOwner(id: string, ownerId: string): Promise<void> {
    this.enter("writeLeadOwner", [id, ownerId]);
    const cur = this.leads.get(id);
    if (!cur) throw new Error(`lead ${id} not found`);
    this.leads.set(id, { ...cur, ownerId, modifiedAt: this.nowIso() } as Lead);
    this.ownerWrites.push({ id, ownerId });
  }
  /** Sales OS data written (pushLeadData), for tests. `pushed` = each lead's Sales OS fields now; extraFields = CRM fields a Lead does not carry. */
  pushes: Array<{ id: string; own: LeadPushOwn; fill: LeadPushFill; workflows: boolean }> = [];
  pushed = new Map<string, LeadPushOwn>();
  extraFields = new Map<string, { secondaryEmail?: string; annualRevenue?: number }>();
  async pushLeadData(id: string, own: LeadPushOwn, fill: LeadPushFill, opts: LeadPushOptions = {}): Promise<LeadPushResult> {
    this.enter("pushLeadData", [id, own, fill]);
    const cur = this.leads.get(id) as (Lead & Record<string, unknown>) | undefined;
    if (!cur) return { status: "gone" };
    if (cur.converted) return { status: "converted" };
    const extra = this.extraFields.get(id) ?? {};
    const live: Record<string, unknown> = { title: cur.title, linkedinUrl: cur.linkedinUrl, employeeCount: cur.employeeCount, ...extra };
    const put = Object.fromEntries(Object.entries(fill).filter(([k, v]) => v !== undefined && (live[k] === undefined || live[k] === null || live[k] === ""))) as LeadPushFill;
    await opts.beforeWrite?.({ ...(cur.lastActivityAt ? { lastActivityAt: cur.lastActivityAt } : {}), ...(cur.modifiedAt ? { modifiedAt: cur.modifiedAt } : {}), fill: put, now: live as never });
    if (opts.pretendReadAt && cur.modifiedAt && opts.pretendReadAt < cur.modifiedAt) return { status: "busy" };
    const { secondaryEmail, annualRevenue, ...onLead } = put;
    this.extraFields.set(id, { ...extra, ...(secondaryEmail ? { secondaryEmail } : {}), ...(annualRevenue ? { annualRevenue } : {}) });
    const at = this.nowIso();
    this.leads.set(id, { ...cur, ...onLead, modifiedAt: at, lastActivityAt: at } as Lead); // the CRM moves both times on any edit
    this.pushes.push({ id, own, fill: put, workflows: !!opts.workflows && !!own.readyAt && !this.pushed.get(id)?.readyAt }); this.pushed.set(id, own);
    return { status: "written", modifiedAt: at };
  }
  clears: Array<{ id: string; cleared: Array<keyof LeadPushFill> }> = [];
  async clearLeadFill(id: string, wrote: LeadPushFill, opts: LeadClearOptions = {}): Promise<LeadClearResult> {
    this.enter("clearLeadFill", [id, wrote]);
    const cur = this.leads.get(id) as (Lead & Record<string, unknown>) | undefined;
    if (!cur) return { status: "gone", cleared: [], kept: {} };
    if (cur.converted) return { status: "converted", cleared: [], kept: {} };
    const extra = { ...(this.extraFields.get(id) ?? {}) } as Record<string, unknown>, live: Record<string, unknown> = { title: cur.title, linkedinUrl: cur.linkedinUrl, employeeCount: cur.employeeCount, ...extra };
    const cleared: Array<keyof LeadPushFill> = [], kept: LeadClearResult["kept"] = {};
    for (const [k, v] of Object.entries(wrote) as [keyof LeadPushFill, unknown][]) if (v !== undefined && live[k] === v) cleared.push(k); else kept[k] = live[k] ?? null;
    if (!cleared.length) return { status: "nothing", cleared, kept };
    if (opts.dryRun) return { status: "cleared", cleared, kept };
    await opts.beforeWrite?.({ ...(cur.lastActivityAt ? { lastActivityAt: cur.lastActivityAt } : {}), ...(cur.modifiedAt ? { modifiedAt: cur.modifiedAt } : {}) });
    const at = this.nowIso(), next = { ...cur, modifiedAt: at, lastActivityAt: at } as Record<string, unknown>;
    for (const k of cleared) { delete next[k]; delete extra[k]; }
    this.leads.set(id, next as unknown as Lead); this.extraFields.set(id, extra); this.clears.push({ id, cleared });
    return { status: "cleared", modifiedAt: at, cleared, kept };
  }
  async updateLead(id: string, patch: LeadPatch): Promise<Lead> {
    this.enter("updateLead", [id, patch]);
    const cur = this.leads.get(id);
    if (!cur) throw new Error(`lead ${id} not found`);
    const next = { ...cur, ...clone(patch), id, modifiedAt: this.nowIso() } as Lead;
    this.leads.set(id, next);
    this.writeCount++;
    return clone(next);
  }

  async setLeadRawStatus(id: string, status: string): Promise<void> {
    this.enter("setLeadRawStatus", [id, status]);
    const cur = this.leads.get(id);
    if (!cur) throw new Error(`lead ${id} not found`);
    const next = { ...cur, legacyStatus: status, modifiedAt: this.nowIso() } as Lead & { rawStatus?: string };
    delete next.rawStatus;
    this.leads.set(id, next);
    this.writeCount++;
  }

  async getOpportunity(id: string): Promise<Opportunity | null> {
    this.enter("getOpportunity", [id]);
    const o = this.opportunities.get(id);
    return o ? clone(o) : null;
  }

  private applyOppPatch(cur: Opportunity, patch: OpportunityPatch): Opportunity {
    const { discovery, ...rest } = clone(patch);
    return { ...cur, ...rest, id: cur.id, discovery: { ...cur.discovery, ...(discovery ?? {}) }, modifiedAt: this.nowIso() } as Opportunity;
  }

  async updateOpportunity(id: string, patch: OpportunityPatch): Promise<Opportunity> {
    this.enter("updateOpportunity", [id, patch]);
    const cur = this.opportunities.get(id);
    if (!cur) throw new Error(`opportunity ${id} not found`);
    const next = this.applyOppPatch(cur, patch);
    this.opportunities.set(id, next);
    this.writeCount++;
    return clone(next);
  }

  /** Emulates a Zoho Blueprint transition: the stage's policy.stageEvidence fields must be present after applying `fields`. */
  async transitionStage(id: string, to: OpportunityStage, fields: OpportunityPatch): Promise<Opportunity> {
    this.enter("transitionStage", [id, to, fields]);
    const cur = this.opportunities.get(id);
    if (!cur) throw new Error(`opportunity ${id} not found`);
    const candidate = this.applyOppPatch(cur, fields);
    const required = this.policy.stageEvidence[to] ?? [];
    const missingFields = required.filter((p) => isMissing(getPath(candidate, p)));
    if (missingFields.length > 0) {
      throw new ZohoValidationError(`Blueprint transition to ${to} rejected: missing ${missingFields.join(", ")}`, missingFields);
    }
    const next: Opportunity = { ...candidate, stage: to, stageEnteredAt: cur.stage === to ? cur.stageEnteredAt : this.nowIso() };
    this.opportunities.set(id, next);
    this.writeCount++;
    return clone(next);
  }

  async openOpportunitiesForAccount(accountId: string): Promise<Opportunity[]> {
    this.enter("openOpportunitiesForAccount", [accountId]);
    return clone([...this.opportunities.values()].filter((o) =>
      o.accountId === accountId && o.stage !== null && ACTIVE_STAGES.includes(o.stage)));
  }

  async convertLead(leadId: string, dealName: string): Promise<ConvertLeadResult> {
    this.enter("convertLead", [leadId, dealName]);
    const lead = this.leads.get(leadId);
    if (!lead) throw new Error(`lead ${leadId} not found`);
    if (lead.converted) throw new Error(`lead ${leadId} already converted`);
    const domain = normDomain(lead.domain);
    let account = domain ? [...this.accounts.values()].find((a) => normDomain(a.domain) === domain) : undefined;
    if (!account) {
      account = { id: this.ids.next("account"), name: lead.company, domain: lead.domain, industry: lead.industry, employeeCount: lead.employeeCount, ownerId: lead.ownerId };
      this.accounts.set(account.id, account);
    }
    const contact: Contact = {
      id: this.ids.next("contact"), accountId: account.id, firstName: lead.firstName, lastName: lead.lastName, title: lead.title,
      email: lead.email, phone: lead.phone, linkedinUrl: lead.linkedinUrl, ownerId: lead.ownerId, consent: clone(lead.consent),
    };
    this.contacts.set(contact.id, contact);
    const now = this.nowIso();
    const opp: Opportunity = {
      id: this.ids.next("opp"), name: dealName, accountId: account.id, contactId: contact.id, stage: "discovery",
      ownerId: lead.ownerId, salesOsManaged: true, nextAction: lead.nextAction, nextActionAt: lead.nextActionAt,
      discovery: {}, stageEnteredAt: now, modifiedAt: now,
    };
    this.opportunities.set(opp.id, opp);
    this.leads.set(leadId, { ...lead, converted: true, modifiedAt: now });
    this.writeCount++;
    return { accountId: account.id, contactId: contact.id, opportunityId: opp.id };
  }

  async findByEmails(emails: string[]): Promise<{ leads: Lead[]; contacts: Contact[] }> {
    this.enter("findByEmails", [emails]);
    const set = new Set(emails.map(lc).filter(Boolean));
    return clone({
      leads: [...this.leads.values()].filter((l) => set.has(lc(l.email))),
      contacts: [...this.contacts.values()].filter((c) => set.has(lc(c.email))),
    });
  }

  async createTask(t: TaskCreate): Promise<NextAction> {
    this.enter("createTask", [t]);
    const task: NextAction = {
      id: this.ids.next("task"), type: t.type, subject: t.subject, dueAt: t.dueAt, ownerId: t.ownerId,
      status: "open", source: t.source, rationale: t.rationale, linked: clone(t.linked),
    };
    this.tasks.set(task.id, task);
    this.writeCount++;
    return clone(task);
  }

  async openTasks(linked: RecordRef): Promise<NextAction[]> {
    this.enter("openTasks", [linked]);
    return clone([...this.tasks.values()].filter((t) => t.status === "open" && sameRef(t.linked, linked)));
  }

  async completeTask(id: string): Promise<void> {
    this.enter("completeTask", [id]);
    const t = this.tasks.get(id);
    if (!t) throw new Error(`task ${id} not found`);
    this.tasks.set(id, { ...t, status: "done" });
    this.writeCount++;
  }

  async addNote(linked: RecordRef, title: string, body: string): Promise<void> {
    this.enter("addNote", [linked, title, body]);
    const id = this.ids.next("note");
    this.notes.set(id, { id, linked: clone(linked), title, body, createdAt: this.nowIso() });
    this.writeCount++;
  }

  async logActivity(a: Omit<Activity, "id">): Promise<Activity> {
    this.enter("logActivity", [a]);
    const act: Activity = { ...clone(a), id: this.ids.next("activity") };
    this.activities.set(act.id, act);
    if (a.linked.type === "opportunity") {
      const o = this.opportunities.get(a.linked.id);
      if (o) this.opportunities.set(o.id, { ...o, lastActivityAt: a.timestamp });
    }
    this.writeCount++;
    return clone(act);
  }

  async callTimesForLeads(leadIds: string[]): Promise<Record<string, string[]>> {
    this.enter("callTimesForLeads", [leadIds]);
    const out: Record<string, string[]> = {};
    for (const a of this.activities.values()) {
      if (a.type === "call" && a.linked.type === "lead" && leadIds.includes(a.linked.id)) (out[a.linked.id] ??= []).push(a.timestamp);
    }
    return out;
  }

  async recentActivities(linked: RecordRef, limit: number): Promise<Activity[]> {
    this.enter("recentActivities", [linked, limit]);
    return clone([...this.activities.values()]
      .filter((a) => sameRef(a.linked, linked))
      .sort((x, y) => y.timestamp.localeCompare(x.timestamp))
      .slice(0, limit));
  }

  /** Does NOT dedupe: idempotency is the caller's job (send ledger), and tests must see duplicates. */
  async sendEmail(req: SendEmailRequest): Promise<SendEmailResult> {
    this.enter("sendEmail", [req]);
    const messageId = this.ids.next("msg");
    this.sentEmails.push({ ...clone(req), messageId, sentAt: this.nowIso() });
    this.writeCount++;
    return { messageId };
  }

  async listActiveLeads(): Promise<Lead[]> {
    this.enter("listActiveLeads", []);
    return clone([...this.leads.values()].filter((l) =>
      l.salesOsManaged && !l.converted && l.status !== null && ACTIVE_LEAD_STATUSES.includes(l.status)));
  }

  async listActiveOpportunities(): Promise<Opportunity[]> {
    this.enter("listActiveOpportunities", []);
    return clone([...this.opportunities.values()].filter((o) =>
      o.salesOsManaged && o.stage !== null && ACTIVE_STAGES.includes(o.stage)));
  }

  /** Optional capability used by the manager funnel: every managed record, open or closed. */
  async listManagedRecords(): Promise<{ leads: Lead[]; opportunities: Opportunity[] }> {
    return clone({
      leads: [...this.leads.values()].filter((l) => l.salesOsManaged),
      opportunities: [...this.opportunities.values()].filter((o) => o.salesOsManaged),
    });
  }

  /** Like Zoho COQL: converted leads are hidden from listLeads unless onlyConverted is asked for. */
  hideConverted = false;

  /** Read-only paged listing. createdAt = modifiedAt (fake); rawStatus = legacyStatus or the canonical Zoho value. */
  async listLeads(opts: import("../../ports/index.js").ListLeadsOptions): Promise<import("../../ports/index.js").ListLeadsResult> {
    this.enter("listLeads", [opts]);
    const rawStatus = (l: Lead) => (l as { rawStatus?: string }).rawStatus ?? l.legacyStatus ?? (l.status ?? undefined);
    const created = (l: Lead) => (l as { createdAt?: string }).createdAt ?? l.modifiedAt ?? "";
    const s = opts.search?.trim().toLowerCase();
    let rows = [...this.leads.values()].filter((l) =>
      (!s || [l.firstName, l.lastName, l.company, l.email].some((v) => v?.toLowerCase().includes(s)))
      && (!opts.status || (opts.status === "-" ? rawStatus(l) === undefined : rawStatus(l) === opts.status))
      && (!opts.excludeStatuses?.length || rawStatus(l) === undefined || !opts.excludeStatuses.includes(rawStatus(l)!))
      && (!opts.includeStatuses?.length || rawStatus(l) === undefined || opts.includeStatuses.includes(rawStatus(l)!))
      && (!opts.excludeConverted || !l.converted)
      && (!opts.onlyConverted || l.converted)
      && (!this.hideConverted || opts.onlyConverted || !l.converted)
      && (!opts.leadSource || (opts.leadSource === "-" ? !l.leadSource : l.leadSource === opts.leadSource))
      && (!opts.ownerId || l.ownerId === opts.ownerId)
      && (!opts.ownerIds || (!!l.ownerId && opts.ownerIds.includes(l.ownerId)))
      && (!opts.ids || opts.ids.includes(l.id))
      && (!opts.createdAfter || Date.parse(created(l)) > Date.parse(opts.createdAfter))
      && (!opts.createdBefore || Date.parse(created(l)) < Date.parse(opts.createdBefore))
      && (!opts.modifiedAfter || Date.parse(l.modifiedAt ?? "") > Date.parse(opts.modifiedAfter)));
    if (opts.order === "modified_asc") rows = rows.sort((a, b) => (a.modifiedAt ?? "").localeCompare(b.modifiedAt ?? "") || a.id.localeCompare(b.id));
    else {
      const asc = opts.order === "created_asc";
      rows = rows.sort((a, b) => (asc ? 1 : -1) * (created(a).localeCompare(created(b)) || a.id.localeCompare(b.id)));
    }
    const offset = Math.max(parseInt(opts.cursor ?? "0", 10) || 0, 0);
    const page = rows.slice(offset, offset + opts.limit).map((l) => {
      const r = rawStatus(l);
      return { ...clone(l), createdAt: created(l), ...(r ? { rawStatus: r } : {}) };
    });
    return { items: page, nextCursor: offset + opts.limit < rows.length ? String(offset + opts.limit) : null };
  }

  async listUsers(): Promise<CrmUser[]> {
    this.enter("listUsers", []);
    return clone([...this.users.values()]);
  }

  /** Idempotent on providerRef (mirrors a Zoho upsert on a unique field). */
  async upsertConversation(c: { opportunityId?: string; leadId?: string; providerRef: string; meetingTime: string; summary: string; confidence: string }): Promise<{ id: string }> {
    this.enter("upsertConversation", [c]);
    const existing = [...this.conversations.values()].find((x) => x.providerRef === c.providerRef);
    const id = existing?.id ?? this.ids.next("conv");
    this.conversations.set(id, { ...clone(c), id });
    this.writeCount++;
    return { id };
  }
}
