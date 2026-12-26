/**
 * CrmPort implemented against the Zoho CRM REST API v8.
 * Field API names come from ZohoMapping (config) — see mapper.ts — except the Tasks/Calls/Events/Notes
 * standard fields in standard-fields.ts (pending a mapping extension).
 *
 * NOTE: this adapter performs the CRM write; audit logging (§13) is done by the calling core service,
 * which has the actor/reason context. Every write here is a single call whose outcome is surfaced
 * (ZohoValidationError / TransientError / OutcomeUnknownError) so the caller can audit it.
 */
import type { EnvConfig, PolicyConfig, SlaConfig, ZohoMapping } from "../../config/schema.js";
import { keepBooked, type BookedCall } from "../../core/booked-call.js";
import { endOfLocalDay, localDateIn } from "../../core/businessTime.js";
import type {
  CallLogEntry, CallSummary, Clock, ConvertLeadResult, CrmMatches, CrmPort, LeadCreate, LeadMatchQuery, LeadPatch, Logger,
  OpportunityPatch, SendEmailRequest, SendEmailResult, TaskCreate, ListLeadsOptions, ListLeadsResult, ListedLead, LeadClearOptions, LeadClearResult, LeadPushFill, LeadPushOptions, LeadPushOwn, LeadPushResult,
} from "../../ports/index.js";
import { OutcomeUnknownError, ReadOnlyError } from "../../ports/index.js";
import {
  ACTIVE_LEAD_STATUSES, ACTIVE_STAGES,
  type Activity, type Contact, type CrmUser, type DealSnapshot, type Lead, type NextAction, type Opportunity,
  type OpportunityStage, type RecordRef, type RecordType,
} from "../../schemas/canonical.js";
import { createTokenProvider, type TokenProvider } from "./auth.js";
import { createZohoHttp, ZohoValidationError, type ZohoHttp, type ZohoRequest } from "./http.js";
import {
  fromZohoAccount, fromZohoContact, fromZohoLead, fromZohoOpportunity, toZoho, toZohoLead,
  toZohoOpportunity, toZohoDateTime, zohoFieldList, type ZohoRecord,
} from "./mapper.js";
import { ZOHO_STANDARD_FIELDS as F } from "./standard-fields.js";

export interface ZohoCrmOptions {
  env: EnvConfig;
  mapping: ZohoMapping;
  policy: PolicyConfig;
  /** Business timezone for date-only fields (task Due_Date, Closing_Date). Default UTC. */
  sla?: Pick<SlaConfig, "timezone">;
  clock: Clock;
  log: Logger;
  fetch?: typeof fetch;
  /** test seams */
  http?: ZohoHttp;
  tokens?: TokenProvider;
  ratePerSecond?: number;
  coqlPageSize?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Overrides env.ZOHO_READ_ONLY. true: every mutating method throws ReadOnlyError and only GET + POST /coql reach Zoho. */
  readOnly?: boolean;
}

/** Sales OS's own fields on Zoho Leads (created 24 Dec 2026). The only fields it may change once they hold something. */
export const SALES_OS_FIELDS: Record<keyof LeadPushOwn, `Sales_OS_${string}`> = {
  tier: "Sales_OS_Tier", result: "Sales_OS_Result", reason: "Sales_OS_Reason", score: "Sales_OS_Score", decisionMaker: "Sales_OS_Decision_Maker",
  summary: "Sales_OS_Summary", talkingPoints: "Sales_OS_Talking_Points", research: "Sales_OS_Research", history: "Sales_OS_History",
  duplicate: "Sales_OS_Duplicate", readyAt: "Sales_OS_Ready_At", updatedAt: "Sales_OS_Updated_At", link: "Sales_OS_Link",
};
/** Zoho's own fields Sales OS may fill, only while they are empty. */
export const FILL_FIELDS: Record<keyof LeadPushFill, string> = {
  title: "Designation", linkedinUrl: "LinkedIn_Profile_Url", secondaryEmail: "Secondary_Email", employeeCount: "No_of_Employees", annualRevenue: "Annual_Revenue",
};

/** CrmPort methods that write to Zoho. In read-only mode each throws ReadOnlyError before any HTTP request. */
export const ZOHO_MUTATING_METHODS = [
  "createLead", "updateLead", "setLeadRawStatus", "updateOpportunity", "transitionStage", "convertLead", "createTask",
  "completeTask", "addNote", "logActivity", "sendEmail", "upsertConversation",
] as const satisfies readonly (keyof CrmPort)[];

/** The only requests allowed in read-only mode: GET, and POST to exactly /coql (COQL is a read). */
export function isReadOnlyAllowed(req: { method: string; path: string }): boolean {
  if (req.method === "GET") return true;
  const path = req.path.split("?")[0]!.replace(/\/+$/, "");
  return req.method === "POST" && path === "/coql";
}

interface DataResponse { data?: ZohoRecord[]; info?: { more_records?: boolean; count?: number } }
interface WriteResponse { data?: { code?: string; status?: string; message?: string; action?: string; details?: Record<string, unknown> }[] }

/** COQL needs brackets once more than two conditions are joined: ((a and b) and c) and d. */
export function coqlAnd(conds: string[], op: "and" | "or" = "and"): string {
  return conds.reduce((acc, c, i) => (i === 0 ? c : i === 1 ? `${acc} ${op} ${c}` : `(${acc}) ${op} ${c}`), "");
}

/** COQL string literal escaping. */
export function coqlStr(v: string): string {
  return `'${v.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

/** Normalises "https://www.Acme.com/path" -> "acme.com". */
export function normalizeDomain(d: string): string {
  return d.trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/^www\./, "").split(/[/?#]/)[0] ?? "";
}

function isEmpty(v: unknown): boolean {
  return v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);
}

function getPath(obj: Record<string, unknown>, path: string): unknown {
  return path.split(".").reduce<unknown>((o, k) => (o == null ? undefined : (o as Record<string, unknown>)[k]), obj);
}

/** Returns canonical evidence fields required for `to` that are empty on current+patch. */
export function missingStageEvidence(policy: PolicyConfig, to: OpportunityStage, current: Opportunity, patch: OpportunityPatch): string[] {
  const required = policy.stageEvidence[to] ?? [];
  const merged: Record<string, unknown> = { ...current, ...patch, discovery: { ...current.discovery, ...(patch.discovery ?? {}) } };
  return required.filter((f) => isEmpty(getPath(merged, f)));
}

/** Zoho profile/role -> console role. */
export function mapUserRole(u: { profile?: { name?: string }; role?: { name?: string } }): CrmUser["role"] {
  if (u.profile?.name === "Administrator") return "ops_admin";
  if ((u.role?.name ?? "").includes("Manager")) return "manager";
  return "salesperson";
}

export function createZohoCrm(opts: ZohoCrmOptions): CrmPort {
  const { mapping: m, policy, clock, log, env } = opts;
  const tz = opts.sla?.timezone ?? "UTC";
  const tokens = opts.tokens ?? createTokenProvider({
    accountsUrl: env.ZOHO_ACCOUNTS_URL,
    clientId: env.ZOHO_CLIENT_ID ?? "",
    clientSecret: env.ZOHO_CLIENT_SECRET ?? "",
    refreshToken: env.ZOHO_REFRESH_TOKEN ?? "",
    fetch: opts.fetch ?? fetch,
    clock,
  });
  const readOnly = opts.readOnly ?? env.ZOHO_READ_ONLY ?? true;
  const rawHttp = opts.http ?? createZohoHttp({
    apiDomain: env.ZOHO_API_DOMAIN, tokens, clock,
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(opts.ratePerSecond ? { ratePerSecond: opts.ratePerSecond } : {}),
    ...(opts.sleep ? { sleep: opts.sleep } : {}),
  });
  // Defence in depth: even if a write path slipped past the method guard, no mutating request leaves.
  const http: ZohoHttp = readOnly
    ? {
      ...rawHttp,
      request<T>(r: ZohoRequest): Promise<T | null> {
        if (!isReadOnlyAllowed(r)) return Promise.reject(new ReadOnlyError(`Zoho is read-only: ${r.method} ${r.path} blocked`));
        return rawHttp.request<T>(r);
      },
    }
    : rawHttp;
  const pageSize = opts.coqlPageSize ?? 2000;
  const M = m.modules;
  const SMALL = Math.min(200, pageSize);
  const moduleFor = (t: RecordType): string => {
    const mod = ({ lead: M.lead, contact: M.contact, account: M.account, opportunity: M.opportunity, task: M.task, event: M.event, conversation: M.conversation } as const)[t];
    return mod;
  };
  const leadFields = zohoFieldList(m, "lead");
  const contactFields = zohoFieldList(m, "contact");
  const accountFields = zohoFieldList(m, "account");
  const oppFields = zohoFieldList(m, "opportunity");

  // Read-only mode: the org may never have had zoho-setup applied, so planned custom fields ("# NEW" in the
  // mapping) may not exist and selecting them makes Zoho reject the read. Once, before the first read, fetch
  // each module's field metadata (a GET) and drop absent fields from the select lists.
  const absentFields = new Set<string>(); // `${module}.${apiName}`
  const present = (module: string, field: string | undefined): boolean => !!field && !absentFields.has(`${module}.${field}`);
  let fieldsChecked: Promise<void> | null = null;
  function ensureFields(): Promise<void> {
    fieldsChecked ??= (async () => {
      const lists: [string, string[]][] = [[M.lead, leadFields], [M.contact, contactFields], [M.account, accountFields], [M.opportunity, oppFields]];
      let failed = false;
      for (const [module, list] of lists) {
        try {
          // https://www.zoho.com/crm/developer/docs/api/v8/field-meta.html  GET /settings/fields?module=  VERIFY: response shape
          const res = await http.request<{ fields?: { api_name?: string }[] }>({ method: "GET", path: "/settings/fields", query: { module } });
          const names = new Set((res?.fields ?? []).map((f) => f.api_name).filter((n): n is string => !!n));
          if (!names.size) continue;
          for (let i = list.length - 1; i >= 0; i--) {
            const f = list[i]!;
            if (f !== "id" && !names.has(f)) { absentFields.add(`${module}.${f}`); list.splice(i, 1); }
          }
        } catch (err) {
          log.warn({ module, err: err instanceof Error ? err.message : String(err) }, "zoho field metadata unavailable; reading the mapped fields unfiltered");
          failed = true;
        }
      }
      // A blip here must not stick for the whole process: check again after a minute.
      if (failed) setTimeout(() => { fieldsChecked = null; }, 60_000).unref?.();
      if (absentFields.size) log.warn({ absent: [...absentFields] }, "zoho: mapped fields missing in this org are not read (read-only mode)");
    })();
    return fieldsChecked;
  }
  let usersCache: CrmUser[] | null = null;

  /** A call that is only booked (Zoho: Scheduled, or Overdue when nobody made it), or was called off. Neither is a call made. */
  const isBooked = (r: ZohoRecord): boolean => (F.call.bookedStatuses as readonly string[]).includes(String(r[F.call.outgoingStatus] ?? ""));
  const isCancelled = (r: ZohoRecord): boolean => r[F.call.outgoingStatus] === F.call.cancelledStatus;
  const lookupId = (v: unknown): string | undefined => {
    const id = v && typeof v === "object" ? (v as { id?: unknown }).id : v;
    return id === undefined || id === null || id === "" ? undefined : String(id);
  };
  /** Deal fields copied onto a converted lead (only those present in the org). */
  // Not stageEnteredAt: Stage_Modified_Time is in the field metadata but COQL rejects it ("column given seems to be invalid").
  const DEAL_KEYS = ["name", "stage", "amount", "closeTarget", "ownerId", "lossReason", "modifiedAt"] as const;
  const dealSelect = () => [...new Set(["id", ...DEAL_KEYS.map((k) => of[k]).filter((v): v is string => !!v && present(M.opportunity, v))])].join(", ");
  function toDealSnapshot(r: ZohoRecord): DealSnapshot {
    const o = fromZohoOpportunity(m, r);
    const rawStage = of.stage ? r[of.stage] : undefined;
    const d: DealSnapshot = { id: String(r.id) };
    if (o.name) d.name = o.name;
    if (typeof rawStage === "string" && rawStage) d.stage = rawStage;
    if (typeof o.amount === "number") d.amount = o.amount;
    if (o.closeTarget) d.closeTarget = String(o.closeTarget);
    if (o.ownerId) d.ownerId = o.ownerId;
    if (o.lossReason) d.lossReason = o.lossReason;
    if (o.stageEnteredAt) d.stageEnteredAt = new Date(o.stageEnteredAt).toISOString();
    if (o.modifiedAt) d.modifiedAt = new Date(o.modifiedAt).toISOString();
    return d;
  }

  /** Throws ZohoValidationError when the per-record status is "error"; returns details. */
  function firstResult(res: WriteResponse | null, what: string): { details: Record<string, unknown>; action?: string } {
    const r = res?.data?.[0];
    if (!r) throw new OutcomeUnknownError(`Zoho ${what}: empty response`);
    if (r.status === "error") throw new ZohoValidationError(`Zoho ${what}: ${r.message ?? r.code}`, 400, r.code, r.details);
    return { details: r.details ?? {}, ...(r.action ? { action: r.action } : {}) };
  }

  async function getRecord(module: string, id: string, fields: string[]): Promise<ZohoRecord | null> {
    // https://www.zoho.com/crm/developer/docs/api/v8/get-records.html  GET /{module}/{id}
    try {
      const res = await http.request<DataResponse>({ method: "GET", path: `/${module}/${encodeURIComponent(id)}`, query: { fields: fields.join(",") } });
      return res?.data?.[0] ?? null;
    } catch (e) {
      if (e instanceof ZohoValidationError && (e.status === 404 || e.code === "INVALID_DATA" || e.code === "INVALID_URL_PATTERN")) return null;
      throw e;
    }
  }

  async function updateRecord(module: string, id: string, rec: ZohoRecord): Promise<void> {
    // https://www.zoho.com/crm/developer/docs/api/v8/update-specific-record.html  PUT /{module}/{id}
    const res = await http.request<WriteResponse>({ method: "PUT", path: `/${module}/${encodeURIComponent(id)}`, body: { data: [rec] } });
    firstResult(res, `update ${module}/${id}`);
  }

  async function search(module: string, query: Record<string, string>, fields: string[]): Promise<ZohoRecord[]> {
    // https://www.zoho.com/crm/developer/docs/api/v8/search-records.html  GET /{module}/search?email=|criteria=
    // 204 No Content when nothing matches.
    const res = await http.request<DataResponse>({ method: "GET", path: `/${module}/search`, query: { ...query, fields: fields.join(","), per_page: 200 } });
    return res?.data ?? [];
  }

  /**
   * One POST /coql. If Zoho rejects a selected column ("column given seems to be invalid", e.g. a field the integration user's
   * profile cannot see although it is in the field metadata), that column is marked absent for the module, dropped from the
   * select list and the query retried, so one hidden field never breaks a whole read. A rejected column used in WHERE or
   * ORDER BY cannot be dropped and the error is rethrown. `wrap` adds the per-call tail (limit/offset) to the base query.
   */
  async function coqlRequest<T extends object>(wrap: (q: string) => string, baseQuery: string): Promise<T & { query: string }> {
    let q = baseQuery;
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await http.request<T>({ method: "POST", path: "/coql", idempotent: true, body: { select_query: wrap(q) } });
        return Object.assign((res ?? {}) as T, { query: q });
      } catch (err) {
        const col = err instanceof ZohoValidationError ? (err.details as { column_name?: unknown } | undefined)?.column_name : undefined;
        const m2 = /^select\s+(.+?)\s+from\s+(\w+)(\s[\s\S]*)?$/i.exec(q);
        if (attempt >= 5 || typeof col !== "string" || !m2) throw err;
        const cols = m2[1]!.split(",").map((s) => s.trim());
        const rest = m2[3] ?? "";
        if (!cols.includes(col) || col === "id" || new RegExp(`\\b${col}\\b`).test(rest)) throw err;
        const module = m2[2]!;
        absentFields.add(`${module}.${col}`);
        const list = ({ [M.lead]: leadFields, [M.contact]: contactFields, [M.account]: accountFields, [M.opportunity]: oppFields } as Record<string, string[]>)[module];
        const i = list ? list.indexOf(col) : -1;
        if (list && i >= 0) list.splice(i, 1);
        log.warn({ module, column: col }, "zoho: COQL rejected a column; it is no longer read");
        q = `select ${cols.filter((c) => c !== col).join(", ")} from ${module}${rest}`;
      }
    }
  }

  /** COQL with offset pagination. https://www.zoho.com/crm/developer/docs/api/v8/COQL-Overview.html  POST /coql */
  /** size: rows per page. Zoho charges by the limit asked for, not by what it finds (up to 200 = 1 credit, 2000 = 3): SMALL for a read about a few leads. */
  async function coqlAll(baseQuery: string, max = 100_000, size = pageSize): Promise<ZohoRecord[]> {
    const out: ZohoRecord[] = [];
    for (let offset = 0; offset < max; offset += size) {
      const res = await coqlRequest<DataResponse>((q) => `${q} limit ${offset}, ${size}`, baseQuery);
      baseQuery = res.query;
      const rows = res?.data ?? [];
      out.push(...rows);
      if (!res?.info?.more_records || rows.length === 0) break;
    }
    // VERIFY: beyond 100k rows COQL needs `id > last_id` keyset pagination; active sets are far smaller.
    return out;
  }

  const lf = m.leadFields;
  const of = m.opportunityFields;
  const cf = m.contactFields;
  const af = m.accountFields;
  const req = (map: Record<string, string>, key: string): string => {
    const v = map[key];
    if (!v) throw new Error(`zoho-mapping: missing field mapping for "${key}"`);
    return v;
  };

  async function getOpportunity(id: string): Promise<Opportunity | null> {
    const rec = await getRecord(M.opportunity, id, oppFields);
    return rec ? fromZohoOpportunity(m, rec) : null;
  }
  async function getLead(id: string): Promise<Lead | null> {
    const rec = await getRecord(M.lead, id, leadFields);
    return rec ? fromZohoLead(m, rec) : null;
  }

  /**
   * The user lists change a few times a month but were read up to 100 times a minute (24 Dec 2026: they used up most of the day's API credits).
   * Kept for a few minutes; callers asking at the same moment share one read; a failed read is not kept.
   */
  function kept<T>(ttlMs: number, read: () => Promise<T>): () => Promise<T> {
    let at = -Infinity, value: Promise<T> | null = null;
    return () => {
      const t = clock.now().getTime();
      if (value && t >= at && t - at < ttlMs) return value;
      at = t;
      const v = read();
      value = v;
      v.catch(() => { if (value === v) value = null; });
      return v;
    };
  }
  const listUsers = kept(5 * 60_000, readUsers);
  const usersAllRaw = kept(30 * 60_000, readUsersAll);
  async function readUsers(): Promise<CrmUser[]> {
    // https://www.zoho.com/crm/developer/docs/api/v8/get-users.html  GET /users?type=ActiveUsers
    const out: CrmUser[] = [];
    for (let page = 1; page < 100; page++) {
      const res = await http.request<{ users?: { id: string; full_name?: string; email?: string; status?: string; role?: { name?: string }; profile?: { name?: string } }[]; info?: { more_records?: boolean } }>(
        { method: "GET", path: "/users", query: { type: "ActiveUsers", page, per_page: 200 } },
      );
      for (const u of res?.users ?? []) {
        out.push({ id: String(u.id), name: u.full_name ?? "", email: u.email ?? "", role: mapUserRole(u), active: (u.status ?? "active") === "active", segments: [], capacity: 50, ...(u.profile?.name ? { profile: u.profile.name } : {}) });
      }
      if (!res?.info?.more_records) break;
    }
    usersCache = out;
    return out;
  }

  /** GET /users?type=AllUsers: names for every user, including disabled and deleted ones. Read only. */
  async function readUsersAll(): Promise<Array<{ id: string; full_name?: string; email?: string; status?: string }>> {
    const out: Array<{ id: string; full_name?: string; email?: string; status?: string }> = [];
    for (let page = 1; page < 100; page++) {
      const res = await http.request<{ users?: { id: string; full_name?: string; email?: string; status?: string }[]; info?: { more_records?: boolean } }>(
        { method: "GET", path: "/users", query: { type: "AllUsers", page, per_page: 200 } },
      );
      out.push(...(res?.users ?? []));
      if (!res?.info?.more_records) break;
    }
    return out;
  }
  async function userNamesAll(): Promise<Map<string, string>> {
    return new Map((await usersAllRaw()).map((u) => [String(u.id), u.full_name || u.email || ""]));
  }
  /** GET /users?type=AllUsers: every user with their email, including disabled and deleted ones (active: false). Read only. */
  async function usersAll(): Promise<CrmUser[]> {
    return (await usersAllRaw()).map((u) => ({ id: String(u.id), name: u.full_name || u.email || "", ...(u.email ? { email: u.email } : {}), active: u.status === "active" })) as CrmUser[];
  }

  function seModule(linked: RecordRef): Record<string, unknown> {
    // Contacts link via Who_Id; Leads/Deals/Accounts via What_Id + $se_module.
    if (linked.type === "contact") return { [F.task.whoId]: { id: linked.id } };
    return { [F.task.whatId]: { id: linked.id }, [F.task.seModule]: moduleFor(linked.type) };
  }

  function parentModule(linked: RecordRef): string { return moduleFor(linked.type); }

  const crm: CrmPort & { listManagedRecords(): Promise<{ leads: Lead[]; opportunities: Opportunity[] }> } = {
    async findMatches(q: LeadMatchQuery): Promise<CrmMatches> {
      const leads = new Map<string, Lead>();
      const contacts = new Map<string, Contact>();
      const accounts = new Map<string, ReturnType<typeof fromZohoAccount>>();
      if (q.email) {
        for (const r of await search(M.lead, { email: q.email }, leadFields)) leads.set(String(r.id), fromZohoLead(m, r));
        for (const r of await search(M.contact, { email: q.email }, contactFields)) contacts.set(String(r.id), fromZohoContact(m, r));
      }
      if (q.linkedinUrl) {
        const crit = (f: string) => `(${f}:equals:${q.linkedinUrl!.replace(/[(),]/g, (c) => `\\${c}`)})`;
        if (present(M.lead, lf.linkedinUrl)) for (const r of await search(M.lead, { criteria: crit(lf.linkedinUrl!) }, leadFields)) leads.set(String(r.id), fromZohoLead(m, r));
        if (present(M.contact, cf.linkedinUrl)) for (const r of await search(M.contact, { criteria: crit(cf.linkedinUrl!) }, contactFields)) contacts.set(String(r.id), fromZohoContact(m, r));
      }
      if (q.domain && af.domain) {
        const d = normalizeDomain(q.domain);
        // Website is stored inconsistently (with/without scheme/www): "contains" catches variants. VERIFY operator support on URL fields.
        for (const r of await search(M.account, { criteria: `(${af.domain}:contains:${d})` }, accountFields)) {
          const a = fromZohoAccount(m, r);
          if (!a.domain || normalizeDomain(a.domain) === d) accounts.set(a.id, a);
        }
      }
      if (q.lastName && q.domain && lf.domain) {
        // weak match: same last name at the same company domain
        const d = normalizeDomain(q.domain);
        const rows = await coqlAll(
          `select ${leadFields.join(", ")} from ${M.lead} where ${req(lf, "lastName")} = ${coqlStr(q.lastName)} and ${lf.domain} like ${coqlStr(`%${d}%`)}`,
          2000,
        );
        for (const r of rows) leads.set(String(r.id), fromZohoLead(m, r));
      }
      return { leads: [...leads.values()], contacts: [...contacts.values()], accounts: [...accounts.values()] };
    },

    getLead,

    async createLead(lead: LeadCreate): Promise<Lead> {
      const rec = toZohoLead(m, { ...lead, salesOsManaged: true });
      rec[req(lf, "salesOsManaged")] = true;
      let id: string;
      if (lead.sourceRecordId && lf.sourceRecordId) {
        // Idempotent (§14): upsert keyed ONLY on Source_Record_Id so a legacy Lead with the same e-mail
        // is never overwritten (collision policy: overwriteHumanValues=false). Email dedupe is done by findMatches.
        // https://www.zoho.com/crm/developer/docs/api/v8/upsert-records.html  POST /{module}/upsert
        const res = await http.request<WriteResponse>({
          method: "POST", path: `/${M.lead}/upsert`, idempotent: true,
          body: { data: [rec], duplicate_check_fields: [lf.sourceRecordId], trigger: ["workflow"] },
        });
        id = String(firstResult(res, "upsert Leads").details.id);
      } else {
        // https://www.zoho.com/crm/developer/docs/api/v8/insert-records.html  POST /{module}
        const res = await http.request<WriteResponse>({ method: "POST", path: `/${M.lead}`, body: { data: [rec], trigger: ["workflow"] } });
        id = String(firstResult(res, "create Leads").details.id);
      }
      const created = await getLead(id);
      if (!created) throw new OutcomeUnknownError(`Lead ${id} created but could not be read back`);
      return created;
    },

    async updateLead(id: string, patch: LeadPatch): Promise<Lead> {
      await updateRecord(M.lead, id, toZohoLead(m, patch));
      const l = await getLead(id);
      if (!l) throw new ZohoValidationError(`Lead ${id} not found after update`, 404);
      return l;
    },

    /** Lead_Status as Zoho shows it (any picklist value): a status picked in Sales OS, written when Zoho is writable. */
    async setLeadRawStatus(id: string, status: string): Promise<void> {
      await updateRecord(M.lead, id, { [req(lf, "status")]: status });
    },

    getOpportunity,

    async updateOpportunity(id: string, patch: OpportunityPatch): Promise<Opportunity> {
      // Stage changes must go through transitionStage (never silently force a stage).
      const { stage, ...rest } = patch;
      if (stage !== undefined) throw new ZohoValidationError("updateOpportunity cannot change stage; use transitionStage", 400, "STAGE_VIA_TRANSITION");
      await updateRecord(M.opportunity, id, toZohoOpportunity(m, rest));
      const o = await getOpportunity(id);
      if (!o) throw new ZohoValidationError(`Deal ${id} not found after update`, 404);
      return o;
    },

    async transitionStage(id: string, to: OpportunityStage, fields: OpportunityPatch): Promise<Opportunity> {
      const current = await getOpportunity(id);
      if (!current) throw new ZohoValidationError(`Deal ${id} not found`, 404, "NOT_FOUND");
      const missing = missingStageEvidence(policy, to, current, fields);
      if (missing.length) {
        throw new ZohoValidationError(`Missing required evidence for stage "${to}": ${missing.join(", ")}`, 422, "MISSING_STAGE_EVIDENCE", { missing }, missing);
      }
      const { stage: _ignored, ...rest } = fields;
      const data = toZohoOpportunity(m, rest);
      const transitionId = m.blueprint.enabled ? m.blueprint.transitionIds[to] : undefined;
      if (transitionId) {
        // https://www.zoho.com/crm/developer/docs/api/v8/update-blueprint.html
        // PUT /{module}/{id}/actions/blueprint  {blueprint:[{transition_id, data}]}  VERIFY: data shape for mandatory transition fields
        const res = await http.request<{ code?: string; status?: string; message?: string; details?: unknown }>({
          method: "PUT", path: `/${M.opportunity}/${encodeURIComponent(id)}/actions/blueprint`,
          body: { blueprint: [{ transition_id: transitionId, data }] },
        });
        if (res?.status === "error") throw new ZohoValidationError(`Blueprint transition to ${to} rejected: ${res.message}`, 400, res.code, res.details);
      } else {
        // Field update path. If a Blueprint governs the Deal, Zoho rejects this with a 4xx -> ZohoValidationError.
        data[req(of, "stage")] = m.stageValues[to];
        await updateRecord(M.opportunity, id, data);
      }
      log.info({ dealId: id, to, via: transitionId ? "blueprint" : "field" }, "zoho stage transition");
      const o = await getOpportunity(id);
      if (!o) throw new ZohoValidationError(`Deal ${id} not found after transition`, 404);
      return o;
    },

    async openOpportunitiesForAccount(accountId: string): Promise<Opportunity[]> {
      const stages = ACTIVE_STAGES.map((s) => m.stageValues[s]).filter((v): v is string => !!v).map(coqlStr).join(", ");
      const rows = await coqlAll(`select ${oppFields.join(", ")} from ${M.opportunity} where ${req(of, "accountId")} = ${coqlStr(accountId)} and ${req(of, "stage")} in (${stages})`);
      return rows.map((r) => fromZohoOpportunity(m, r));
    },

    async convertLead(leadId: string, dealName: string): Promise<ConvertLeadResult> {
      // https://www.zoho.com/crm/developer/docs/api/v8/convert-lead.html  POST /Leads/{id}/actions/convert
      // Non-idempotent: timeout/5xx -> OutcomeUnknownError (caller reconciles by reading the Lead's Converted flag).
      const closeDate = localDateIn(new Date(clock.now().getTime() + policy.conversion.defaultCloseDays * 86_400_000), tz);
      const deal: ZohoRecord = {
        [req(of, "name")]: dealName, [req(of, "stage")]: m.stageValues[policy.conversion.initialStage], [req(of, "salesOsManaged")]: true,
        [req(of, "closeTarget")]: closeDate, // mandatory on Deals (Closing_Date)
      };
      const res = await http.request<WriteResponse>({
        method: "POST", path: `/${M.lead}/${encodeURIComponent(leadId)}/actions/convert`,
        body: { data: [{ overwrite: false, notify_lead_owner: false, notify_new_entity_owner: false, [M.opportunity]: deal }] },
      });
      const d = firstResult(res, `convert Lead ${leadId}`).details;
      const idOf = (v: unknown): string => (v && typeof v === "object" ? String((v as { id?: string }).id) : String(v));
      return { accountId: idOf(d[M.account]), contactId: idOf(d[M.contact]), opportunityId: idOf(d[M.opportunity]) };
    },

    async findByEmails(emails: string[]): Promise<{ leads: Lead[]; contacts: Contact[] }> {
      const list = [...new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean))];
      if (!list.length) return { leads: [], contacts: [] };
      // COQL "in" takes at most 50 values: query in chunks.
      const leads: ZohoRecord[] = [], contacts: ZohoRecord[] = [];
      for (let i = 0; i < list.length; i += 50) {
        const inList = list.slice(i, i + 50).map(coqlStr).join(", ");
        leads.push(...await coqlAll(`select ${leadFields.join(", ")} from ${M.lead} where ${req(lf, "email")} in (${inList})`));
        contacts.push(...await coqlAll(`select ${contactFields.join(", ")} from ${M.contact} where ${req(cf, "email")} in (${inList})`));
      }
      return { leads: leads.map((r) => fromZohoLead(m, r)), contacts: contacts.map((r) => fromZohoContact(m, r)) };
    },

    async createTask(t: TaskCreate): Promise<NextAction> {
      // POST /Tasks  https://www.zoho.com/crm/developer/docs/api/v8/insert-records.html
      const rec: ZohoRecord = {
        [F.task.subject]: t.subject,
        // Zoho Due_Date is date-only: store the business-timezone calendar date of the due instant.
        [F.task.dueDate]: localDateIn(new Date(t.dueAt), tz),
        [F.task.owner]: { id: t.ownerId },
        [F.task.status]: F.task.openStatus,
        [F.task.description]: [`[${t.type}] (${t.source})`, t.rationale].filter(Boolean).join("\n"),
        ...seModule(t.linked),
      };
      const res = await http.request<WriteResponse>({ method: "POST", path: `/${M.task}`, body: { data: [rec], trigger: ["workflow"] } });
      const id = String(firstResult(res, "create Task").details.id);
      // Return the due time exactly as openTasks will read it back (end of the business day).
      const dueAt = endOfLocalDay(localDateIn(new Date(t.dueAt), tz), tz).toISOString();
      return { id, type: t.type, subject: t.subject, dueAt, ownerId: t.ownerId, status: "open", source: t.source, ...(t.rationale ? { rationale: t.rationale } : {}), linked: t.linked };
    },

    async openTasks(linked: RecordRef): Promise<NextAction[]> {
      // Related list: GET /{module}/{id}/Tasks?fields=...  https://www.zoho.com/crm/developer/docs/api/v8/get-related-records.html
      const fields = [F.task.subject, F.task.dueDate, F.task.owner, F.task.status, F.task.description].join(",");
      const res = await http.request<DataResponse>({ method: "GET", path: `/${parentModule(linked)}/${encodeURIComponent(linked.id)}/${M.task}`, query: { fields, per_page: 200 } });
      return (res?.data ?? [])
        .filter((r) => r[F.task.status] !== F.task.doneStatus)
        .map((r) => {
          const desc = String(r[F.task.description] ?? "");
          const m1 = /^\[([^\]]+)\] \((system|human)\)/.exec(desc);
          const due = String(r[F.task.dueDate] ?? "");
          return {
            id: String(r.id),
            type: m1?.[1] ?? "task",
            subject: String(r[F.task.subject] ?? ""),
            // Date-only: due by the END of that business day, not UTC midnight.
            dueAt: due.length === 10 ? endOfLocalDay(due, tz).toISOString() : due,
            ownerId: String((r[F.task.owner] as { id?: string } | undefined)?.id ?? ""),
            status: "open" as const,
            source: (m1?.[2] as "system" | "human" | undefined) ?? "human",
            linked,
          };
        });
    },

    async completeTask(id: string): Promise<void> {
      await updateRecord(M.task, id, { [F.task.status]: F.task.doneStatus });
    },

    async addNote(linked: RecordRef, title: string, body: string): Promise<void> {
      // POST /Notes  https://www.zoho.com/crm/developer/docs/api/v8/create-notes.html
      // VERIFY: v8 Parent_Id shape {module:{api_name}, id}
      const res = await http.request<WriteResponse>({
        method: "POST", path: `/${M.note}`,
        body: { data: [{ [F.note.title]: title, [F.note.content]: body, [F.note.parent]: { module: { api_name: parentModule(linked) }, id: linked.id } }] },
      });
      firstResult(res, "create Note");
    },

    async logActivity(a: Omit<Activity, "id">): Promise<Activity> {
      const ts = toZohoDateTime(a.timestamp);
      const owner = a.ownerId ? { [F.call.owner]: { id: a.ownerId } } : {};
      let module: string;
      let rec: ZohoRecord;
      if (a.type === "call") {
        module = M.call;
        rec = { [F.call.subject]: a.subject ?? "Call", [F.call.callType]: "Outbound", [F.call.startTime]: ts, [F.call.duration]: "00:00", [F.call.description]: a.outcome ?? "", ...owner, ...seModule(a.linked) };
      } else if (a.type === "meeting") {
        module = M.event;
        rec = { [F.event.title]: a.subject ?? "Meeting", [F.event.start]: ts, [F.event.end]: ts, [F.event.description]: a.outcome ?? "", ...owner, ...seModule(a.linked) };
      } else {
        // email / message / task / note logged as a completed Task (manual channels: "mark sent").
        module = M.task;
        rec = {
          [F.task.subject]: a.subject ?? `${a.channel ?? a.type} logged`, [F.task.dueDate]: a.timestamp.slice(0, 10),
          [F.task.status]: F.task.doneStatus, [F.task.description]: [`[${a.type}${a.channel ? `:${a.channel}` : ""}]`, a.outcome].filter(Boolean).join("\n"),
          ...owner, ...seModule(a.linked),
        };
      }
      const res = await http.request<WriteResponse>({ method: "POST", path: `/${module}`, body: { data: [rec] } });
      return { ...a, id: String(firstResult(res, `log ${module}`).details.id) };
    },

    async recentActivities(linked: RecordRef, limit: number): Promise<Activity[]> {
      // Related lists Calls + Tasks. VERIFY: v8 also offers an Activities related list per module.
      const parent = `/${parentModule(linked)}/${encodeURIComponent(linked.id)}`;
      const calls = await http.request<DataResponse>({ method: "GET", path: `${parent}/${M.call}`, query: { fields: [F.call.subject, F.call.startTime, F.call.owner, F.call.description, F.call.callType, F.call.outgoingStatus].join(","), per_page: 50 } });
      const tasks = await http.request<DataResponse>({ method: "GET", path: `${parent}/${M.task}`, query: { fields: [F.task.subject, F.task.dueDate, F.task.owner, F.task.status, F.task.closedTime, F.task.description].join(","), per_page: 50 } });
      const ownerOf = (r: ZohoRecord) => (r[F.call.owner] as { id?: string } | undefined)?.id;
      const acts: Activity[] = [];
      for (const r of calls?.data ?? []) {
        if (isBooked(r) || isCancelled(r)) continue; // no conversation took place
        const o = ownerOf(r);
        // A missed call from the lead says so: it is not a conversation (brief and outreach read these).
        const missed = r[F.call.callType] === F.call.missedType;
        acts.push({ id: String(r.id), type: "call", channel: "call", timestamp: String(r[F.call.startTime]), linked, ...(r[F.call.subject] ? { subject: String(r[F.call.subject]) } : {}), ...(o ? { ownerId: o } : {}), ...(missed ? { outcome: "missed" } : {}) });
      }
      for (const r of tasks?.data ?? []) {
        if (r[F.task.status] !== F.task.doneStatus) continue;
        const o = ownerOf(r);
        const closed = r[F.task.closedTime] ? String(r[F.task.closedTime]) : `${String(r[F.task.dueDate])}T00:00:00+00:00`;
        acts.push({ id: String(r.id), type: "task", timestamp: closed, linked, ...(r[F.task.subject] ? { subject: String(r[F.task.subject]) } : {}), ...(o ? { ownerId: o } : {}) });
      }
      return acts.sort((x, y) => Date.parse(y.timestamp) - Date.parse(x.timestamp)).slice(0, limit);
    },

    async tasksModifiedAfter(afterIso: string, cursor: string | null, limit: number) {
      const offset = Math.max(parseInt(cursor ?? "0", 10) || 0, 0);
      const size = Math.min(Math.max(limit, 1), 200);
      const res = await http.request<DataResponse>({
        method: "POST", path: "/coql", idempotent: true,
        body: { select_query: `select ${F.task.whatId}, Modified_Time from ${M.task} where Modified_Time > ${coqlStr(toZohoDateTime(afterIso))} and ${F.task.whatId} is not null order by Modified_Time asc limit ${offset}, ${size}` },
      });
      const rows = res?.data ?? [];
      const items = rows.map((r) => ({ recordId: lookupId(r[F.task.whatId]), modifiedAt: r.Modified_Time ? new Date(String(r.Modified_Time)).toISOString() : undefined }))
        .filter((x): x is { recordId: string; modifiedAt: string | undefined } => !!x.recordId);
      return { items, nextCursor: res?.info?.more_records ? String(offset + rows.length) : null };
    },

    async statusHistory(leadId: string) {
      // GET /Leads/{id}/__timeline (read): every audited change; keep the ones that changed Lead_Status. At most 3 pages of 200.
      // https://www.zoho.com/crm/developer/docs/api/v8/timeline-of-a-record.html
      type Entry = { audited_time?: string; source?: string; done_by?: { name?: string }; field_history?: Array<{ api_name?: string; _value?: { old?: unknown; new?: unknown } }> | null };
      const statusF = req(lf, "status");
      const out: Array<{ at: string; from: string | null; to: string | null; by?: string; source?: string }> = [];
      let token: string | undefined;
      for (let page = 0; page < 3; page++) {
        const res = await http.request<{ __timeline?: Entry[]; info?: { next_page_token?: string | null; more_records?: boolean } }>({
          method: "GET", path: `/${M.lead}/${encodeURIComponent(leadId)}/__timeline`,
          query: token ? { page_token: token } : { per_page: 200, sort_by: "audited_time", sort_order: "desc" },
        });
        for (const e of res?.__timeline ?? []) {
          const f = (e.field_history ?? []).find((x) => x.api_name === statusF);
          if (!f || !e.audited_time) continue;
          const val = (v: unknown) => (typeof v === "string" && v ? v : null);
          out.push({ at: new Date(e.audited_time).toISOString(), from: val(f._value?.old), to: val(f._value?.new), ...(e.done_by?.name ? { by: e.done_by.name } : {}), ...(e.source ? { source: e.source } : {}) });
        }
        token = res?.info?.next_page_token ?? undefined;
        if (!res?.info?.more_records || !token) break;
      }
      return out;
    },

    async callsChangedAfter(afterIso: string, cursor: string | null, limit: number) {
      const offset = Math.max(parseInt(cursor ?? "0", 10) || 0, 0);
      const size = Math.min(Math.max(limit, 1), 200);
      const res = await http.request<DataResponse>({
        method: "POST", path: "/coql", idempotent: true,
        body: { select_query: `select ${F.call.whatId}, Modified_Time from ${M.call} where Modified_Time > ${coqlStr(toZohoDateTime(afterIso))} and ${F.call.whatId} is not null order by Modified_Time asc limit ${offset}, ${size}` },
      });
      const rows = res?.data ?? [];
      const items = rows.map((r) => ({ recordId: lookupId(r[F.call.whatId]), modifiedAt: r.Modified_Time ? new Date(String(r.Modified_Time)).toISOString() : undefined }))
        .filter((x): x is { recordId: string; modifiedAt: string | undefined } => !!x.recordId);
      return { items, nextCursor: res?.info?.more_records ? String(offset + rows.length) : null };
    },

    async callSummary(recordIds?: string[]) {
      // Calls that already happened (Zoho also holds scheduled future calls), per linked record. With ids: those (at most 50); else every call.
      const ids = recordIds ? [...new Set(recordIds.filter((x) => /^\d+$/.test(x)))].slice(0, 50) : undefined;
      if (ids && !ids.length) return {};
      const where = ids ? `${F.call.whatId} in (${ids.map(coqlStr).join(", ")})` : `${F.call.whatId} is not null`;
      const max = ids ? 5000 : 300_000;
      const rows = await coqlAll(`select ${F.call.whatId}, ${F.call.startTime}, ${F.call.owner}, ${F.call.callType}, ${F.call.outgoingStatus}, Created_Time, Modified_Time from ${M.call} where ${where} order by id asc`, max, ids ? SMALL : pageSize);
      if (rows.length >= max) log.warn({ max }, "zoho: more calls than one read takes; some call counts may be low");
      const now = clock.now().getTime();
      const out: Record<string, CallSummary> = {};
      const booked: Record<string, BookedCall[]> = {};
      for (const r of rows) {
        const id = lookupId(r[F.call.whatId]);
        if (!id) continue;
        // Logging or editing any call (even a scheduled one) moves the lead's Last_Activity_Time in Zoho: keep when that last happened.
        const m = typeof r.Modified_Time === "string" ? Date.parse(r.Modified_Time) : NaN;
        if (Number.isFinite(m)) {
          const changedAt = new Date(m).toISOString();
          const s0 = (out[id] ??= { count: 0, first: null, last: null });
          if (!s0.changedAt || changedAt > s0.changedAt) s0.changedAt = changedAt;
        }
        const t = typeof r[F.call.startTime] === "string" ? Date.parse(String(r[F.call.startTime])) : NaN;
        if (!Number.isFinite(t) || isCancelled(r)) continue;
        const iso = new Date(t).toISOString();
        // Booked, not made: a call whose time passed with nobody marking it done never happened as far as anyone knows.
        if (isBooked(r) || (t > now && !r[F.call.outgoingStatus])) {
          const c = typeof r.Created_Time === "string" ? Date.parse(r.Created_Time) : NaN;
          (booked[id] ??= []).push({ at: iso, madeAt: Number.isFinite(c) ? new Date(c).toISOString() : null });
          continue;
        }
        if (t > now) continue;
        const s = (out[id] ??= { count: 0, first: null, last: null });
        // A call from the lead that nobody answered: nobody spoke to the lead, so it is not a call made (timers keep running).
        if (r[F.call.callType] === F.call.missedType) {
          if (!s.missed) s.missed = { count: 1, last: iso };
          else { s.missed.count++; if (iso > s.missed.last) s.missed.last = iso; }
          continue;
        }
        s.count++;
        if (!s.first || iso < s.first) s.first = iso;
        if (!s.last || iso > s.last) { s.last = iso; const by = lookupId(r[F.call.owner]); if (by) s.lastBy = by; }
      }
      for (const [id, list] of Object.entries(booked)) {
        const keep = keepBooked(list, out[id]?.last ?? null, now);
        if (keep.length) (out[id] ??= { count: 0, first: null, last: null }).booked = keep;
      }
      return out;
    },

    async callLog(linked: RecordRef, limit: number): Promise<CallLogEntry[]> {
      // The calls on one record that already happened, newest first: one COQL read (fields checked live on 9 Dec 2026).
      if (!/^\d+$/.test(linked.id)) return [];
      const n = Math.min(Math.max(Math.floor(limit) || 1, 1), 100);
      const cols = [F.call.subject, F.call.callType, F.call.startTime, F.call.durationSec, F.call.owner, F.call.result, F.call.description, F.call.recording, F.call.outgoingStatus];
      const res = await coqlRequest<DataResponse>((q) => `${q} limit 0, ${n}`,
        `select ${cols.join(", ")} from ${M.call} where ${F.call.whatId} = ${coqlStr(linked.id)} and ${F.call.startTime} <= ${coqlStr(toZohoDateTime(clock.now().toISOString()))} order by ${F.call.startTime} desc`);
      const users = await (usersCache ? Promise.resolve(usersCache) : listUsers()).catch(() => [] as CrmUser[]);
      const text = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
      const out: CallLogEntry[] = [];
      for (const r of res?.data ?? []) {
        if (isBooked(r) || isCancelled(r)) continue; // booked and never made, or called off: not a call
        const t = typeof r[F.call.startTime] === "string" ? Date.parse(String(r[F.call.startTime])) : NaN;
        if (!Number.isFinite(t)) continue;
        const type = r[F.call.callType];
        const owner = r[F.call.owner] as { id?: string; name?: string } | undefined;
        const by = (owner?.id ? users.find((u) => u.id === owner.id)?.name : undefined) ?? text(owner?.name, 100);
        const sec = Number(r[F.call.durationSec]);
        const result = text(r[F.call.result], 100), notes = text(r[F.call.description], 4000), recordingUrl = text(r[F.call.recording], 1000), subject = text(r[F.call.subject], 300);
        out.push({
          id: String(r.id), at: new Date(t).toISOString(),
          direction: type === F.call.missedType ? "missed" : type === "Inbound" ? "inbound" : type === "Outbound" ? "outbound" : null,
          ...(Number.isFinite(sec) && r[F.call.durationSec] !== null ? { durationSec: sec } : {}),
          ...(by ? { by } : {}), ...(result ? { result } : {}), ...(notes ? { notes } : {}),
          ...(recordingUrl && /^https?:\/\//i.test(recordingUrl) ? { recordingUrl } : {}), ...(subject ? { subject } : {}),
        });
      }
      return out;
    },

    async openTaskDueDates(recordIds?: string[]): Promise<Record<string, string>> {
      // Earliest Due_Date of the not-completed Tasks per linked record. With ids: those records (at most 50); without: every open task.
      const ids = recordIds ? [...new Set(recordIds.filter((x) => /^\d+$/.test(x)))].slice(0, 50) : undefined;
      if (ids && !ids.length) return {};
      const where = [`${F.task.status} != ${coqlStr(F.task.doneStatus)}`, ids ? `${F.task.whatId} in (${ids.map(coqlStr).join(", ")})` : `${F.task.whatId} is not null`];
      const max = ids ? 2000 : 100_000;
      const rows = await coqlAll(`select ${F.task.whatId}, ${F.task.dueDate} from ${M.task} where ${where.join(" and ")} order by id asc`, max, ids ? SMALL : pageSize);
      if (rows.length >= max) log.warn({ max }, "zoho: more open tasks than one read takes; some follow-up dates may be missing");
      const out: Record<string, string> = {};
      for (const r of rows) {
        const id = lookupId(r[F.task.whatId]);
        const due = typeof r[F.task.dueDate] === "string" ? String(r[F.task.dueDate]).slice(0, 10) : "";
        if (!id) continue;
        // A task with no due date still counts as an open follow-up: due now.
        const d = due || "0000-00-00";
        if (!out[id] || d < out[id]!) out[id] = d;
      }
      return out;
    },

    async leadPicklists() {
      // GET /settings/fields?module=Leads (read). Picklist values in Zoho's own order. Records (and COQL filters) carry the
      // display_value: in this org many actual_values are old defaults ("Advertisement" shows as "Call", "Not Connected" as "Not Reachable").
      const res = await http.request<{ fields?: { api_name?: string; pick_list_values?: { display_value?: string; actual_value?: string }[] }[] }>({ method: "GET", path: "/settings/fields", query: { module: M.lead } });
      const values = (api: string | undefined) => {
        const f = (res?.fields ?? []).find((x) => x.api_name === api);
        return [...new Set((f?.pick_list_values ?? []).map((p) => String(p.display_value ?? p.actual_value ?? "").trim()).filter((v) => v && v !== "-None-"))];
      };
      return { statuses: values(lf.status), sources: values(lf.leadSource) };
    },

    async dealsByIds(ids: string[]): Promise<DealSnapshot[]> {
      const want = [...new Set(ids.filter((x) => /^\d+$/.test(x)))].slice(0, 50);
      if (!want.length) return [];
      const rows = await coqlAll(`select ${dealSelect()} from ${M.opportunity} where id in (${want.map(coqlStr).join(", ")})`, 50, SMALL);
      return rows.map(toDealSnapshot);
    },

    async dealsModifiedAfter(afterIso: string, cursor: string | null, limit: number) {
      const modifiedF = of.modifiedAt ?? "Modified_Time";
      const offset = Math.max(parseInt(cursor ?? "0", 10) || 0, 0);
      const size = Math.min(Math.max(limit, 1), 200);
      const res = await coqlRequest<DataResponse>((q) => `${q} limit ${offset}, ${size}`, `select ${dealSelect()} from ${M.opportunity} where ${modifiedF} > ${coqlStr(toZohoDateTime(afterIso))} order by ${modifiedF} asc`);
      const rows = res?.data ?? [];
      return { items: rows.map(toDealSnapshot), nextCursor: res?.info?.more_records ? String(offset + rows.length) : null };
    },

    async callTimesForLeads(leadIds: string[]): Promise<Record<string, string[]>> {
      // One COQL read on Calls for up to 50 leads. VERIFY: COQL filter on the What_Id lookup with $se_module = Leads.
      const out: Record<string, string[]> = {};
      const ids = leadIds.filter((x) => /^\d+$/.test(x)).slice(0, 50);
      if (!ids.length) return out;
      const rows = await coqlAll(`select ${F.call.whatId}, ${F.call.startTime}, ${F.call.callType}, ${F.call.outgoingStatus} from ${M.call} where ${F.call.whatId} in (${ids.map(coqlStr).join(", ")}) order by id asc`, 1000, SMALL);
      for (const r of rows) {
        if (r[F.call.callType] === F.call.missedType || isCancelled(r)) continue; // a call from the lead nobody answered is not contact made
        if (isBooked(r) && !(Date.parse(String(r[F.call.startTime])) > clock.now().getTime())) continue; // booked and never made; one still to come stays (nothing is overdue)
        const w = r[F.call.whatId] as { id?: string } | string | undefined;
        const id = typeof w === "object" ? w?.id : w;
        const t = r[F.call.startTime];
        if (id && t) (out[String(id)] ??= []).push(String(t));
      }
      return out;
    },

    async sendEmail(r: SendEmailRequest): Promise<SendEmailResult> {
      // https://www.zoho.com/crm/developer/docs/api/v8/send-mail.html  POST /{module}/{id}/actions/send_mail
      // Never retried here: a timeout / 5xx after sending -> OutcomeUnknownError (SendLedger marks "unknown").
      const users = usersCache ?? (await listUsers());
      const from = users.find((u) => u.id === r.fromUserId);
      if (!from?.email) throw new ZohoValidationError(`No Zoho user/email for fromUserId ${r.fromUserId}`, 400, "UNKNOWN_SENDER");
      const res = await http.request<WriteResponse>({
        method: "POST", path: `/${moduleFor(r.linked.type)}/${encodeURIComponent(r.linked.id)}/actions/send_mail`,
        body: { data: [{ from: { user_name: from.name, email: from.email }, to: [{ email: r.to }], subject: r.subject, content: r.body, mail_format: "text" }] },
      });
      const d = firstResult(res, "send_mail").details;
      if (!d.message_id) throw new OutcomeUnknownError("send_mail succeeded without message_id");
      return { messageId: String(d.message_id) };
    },

    async listActiveLeads(): Promise<Lead[]> {
      const statuses = ACTIVE_LEAD_STATUSES.map((s) => m.leadStatusValues[s]).filter((v): v is string => !!v).map(coqlStr).join(", ");
      const rows = await coqlAll(`select ${leadFields.join(", ")} from ${M.lead} where ${req(lf, "salesOsManaged")} = true and ${req(lf, "status")} in (${statuses}) order by id asc`);
      return rows.map((r) => fromZohoLead(m, r));
    },

    async listActiveOpportunities(): Promise<Opportunity[]> {
      const stages = ACTIVE_STAGES.map((s) => m.stageValues[s]).filter((v): v is string => !!v).map(coqlStr).join(", ");
      const rows = await coqlAll(`select ${oppFields.join(", ")} from ${M.opportunity} where ${req(of, "salesOsManaged")} = true and ${req(of, "stage")} in (${stages}) order by id asc`);
      return rows.map((r) => fromZohoOpportunity(m, r));
    },

    /** Every managed lead and deal, open or closed (manager funnel). Not on CrmPort yet. // VERIFY COQL limits on large orgs */
    async listManagedRecords(): Promise<{ leads: Lead[]; opportunities: Opportunity[] }> {
      const [leadRows, oppRows] = await Promise.all([
        coqlAll(`select ${leadFields.join(", ")} from ${M.lead} where ${req(lf, "salesOsManaged")} = true order by id asc`),
        coqlAll(`select ${oppFields.join(", ")} from ${M.opportunity} where ${req(of, "salesOsManaged")} = true order by id asc`),
      ]);
      return { leads: leadRows.map((r) => fromZohoLead(m, r)), opportunities: oppRows.map((r) => fromZohoOpportunity(m, r)) };
    },

    listUsers,
    userNamesAll,
    usersAll,

    /**
     * Read-only paged lead listing via COQL (POST /coql is a read). Selects only the READ_KEYS fields that exist in
     * the org (fields ensureFields found absent are dropped, so a missing field never breaks the query). Offset cursor.
     * // VERIFY: COQL datetime literal format for Created_Time, `not in` handling of null Lead_Status, and the
     *    2000-offset limit (beyond it, switch to Created_Time keyset paging).
     */
    async listLeads(o: ListLeadsOptions): Promise<ListLeadsResult> {
      const READ_KEYS = ["company", "firstName", "lastName", "title", "email", "phone", "mobile", "linkedinUrl", "industry",
        "employeeCount", "country", "ownerId", "status", "emailOptOut", "converted", "dealId", "convertedAt", "modifiedAt", "lastActivityAt", "domain",
        "servicesRequired", "description", "leadSource", "clientCategory", "lostReason", "conversionFailureReason", "qualificationTags", "leadSegment", "utmSource", "utmMedium", "utmCampaign", "adCampaign", "adSet", "formName", "campaignName"];
      const fields = [...new Set(["id", "Created_Time", ...READ_KEYS.map((k) => lf[k]).filter((v): v is string => !!v && present(M.lead, v))])];
      const statusF = req(lf, "status");
      const where: string[] = [];
      if (o.status) where.push(o.status === "-" ? `${statusF} is null` : `${statusF} = ${coqlStr(o.status)}`);
      if (o.excludeStatuses?.length) where.push(`(${statusF} not in (${o.excludeStatuses.map(coqlStr).join(", ")}) or ${statusF} is null)`);
      if (o.includeStatuses?.length) where.push(`(${statusF} in (${o.includeStatuses.map(coqlStr).join(", ")}) or ${statusF} is null)`);
      if (o.excludeConverted && lf.converted) where.push(`${lf.converted} = false`);
      // Zoho hides converted leads from COQL unless the converted field is in the where clause.
      if (o.onlyConverted) {
        if (!lf.converted) return { items: [], nextCursor: null };
        where.push(`${lf.converted} = true`);
      }
      if (o.leadSource && lf.leadSource) where.push(o.leadSource === "-" ? `${lf.leadSource} is null` : `${lf.leadSource} = ${coqlStr(o.leadSource)}`);
      if (o.ownerId && lf.ownerId) where.push(`${lf.ownerId} = ${coqlStr(o.ownerId)}`);
      if (o.ownerIds) {
        if (!o.ownerIds.length || !lf.ownerId) return { items: [], nextCursor: null };
        where.push(`${lf.ownerId} in (${o.ownerIds.slice(0, 50).map(coqlStr).join(", ")})`);
      }
      if (o.ids) where.push(o.ids.length ? `id in (${o.ids.slice(0, 50).map(coqlStr).join(", ")})` : "id is null");
      if (o.createdAfter) where.push(`Created_Time > ${coqlStr(toZohoDateTime(o.createdAfter))}`);
      if (o.createdBefore) where.push(`Created_Time < ${coqlStr(toZohoDateTime(o.createdBefore))}`);
      const modifiedF = lf.modifiedAt ?? "Modified_Time";
      if (o.modifiedAfter) where.push(`${modifiedF} > ${coqlStr(toZohoDateTime(o.modifiedAfter))}`);
      // COQL has no documented LIKE escape: strip the % and _ wildcards so the term matches literally.
      const s = o.search?.replace(/[%_]/g, " ").trim();
      // Each word must match one of the fields ("Monil Porwal" = first name + last name).
      for (const w of (s ?? "").split(/\s+/).filter(Boolean).slice(0, 4)) {
        const like = coqlStr(`%${w}%`);
        where.push(`(${coqlAnd([lf.lastName, lf.firstName, lf.company, lf.email].filter(Boolean).map((f) => `${f} like ${like}`), "or")})`);
      }
      if (!where.length) where.push("id is not null");
      const limit = Math.min(Math.max(o.limit, 1), 200);
      const offset = Math.max(parseInt(o.cursor ?? "0", 10) || 0, 0);
      const orderBy = o.order === "modified_asc" ? `${modifiedF} asc` : `Created_Time ${o.order === "created_asc" ? "asc" : "desc"}`;
      const res = await coqlRequest<DataResponse>((q) => `${q} limit ${offset}, ${limit}`, `select ${fields.join(", ")} from ${M.lead} where ${coqlAnd(where)} order by ${orderBy}`);
      const rows = res?.data ?? [];
      const items: ListedLead[] = rows.map((r) => {
        const l = fromZohoLead(m, r) as ListedLead;
        const created = r.Created_Time;
        if (typeof created === "string") l.createdAt = new Date(created).toISOString();
        const raw = r[statusF];
        if (typeof raw === "string" && raw) l.rawStatus = raw;
        return l;
      });
      return { items, nextCursor: res?.info?.more_records ? String(offset + rows.length) : null };
    },

    async upsertConversation(c): Promise<{ id: string }> {
      // Custom module from mapping.modules.conversation; idempotent upsert on providerRef.
      const cvf = m.conversationFields;
      const rec = toZoho(m, "conversation", { name: `Call ${c.meetingTime.slice(0, 16)}`, ...c });
      const res = await http.request<WriteResponse>({
        method: "POST", path: `/${M.conversation}/upsert`, idempotent: true,
        body: { data: [rec], duplicate_check_fields: [req(cvf, "providerRef")] },
      });
      return { id: String(firstResult(res, "upsert Conversation").details.id) };
    },
  };
  /**
   * The one write allowed even when Zoho is otherwise read-only: a Lead's Owner, and nothing else (Sales OS's Zoho owner sync, switched
   * on in Allocation). trigger: [] = no Zoho workflow, approval or blueprint fires on this update.
   * https://www.zoho.com/crm/developer/docs/api/v8/update-specific-record.html
   */
  crm.writeLeadOwner = async (id: string, ownerId: string): Promise<void> => {
    if (!/^\d+$/.test(id) || !/^\d+$/.test(ownerId)) throw new ZohoValidationError("writeLeadOwner: lead and owner must be Zoho ids", 400);
    const res = await rawHttp.request<WriteResponse>({ method: "PUT", path: `/${M.lead}/${encodeURIComponent(id)}`, body: { data: [{ [req(lf, "ownerId")]: { id: ownerId } }], trigger: [] } });
    firstResult(res, `update ${M.lead}/${id} Owner`);
  };
  /**
   * The second write allowed when Zoho is otherwise read-only: Sales OS's own Sales_OS_* fields, plus empty Zoho fields it may fill.
   * HARD RULE (the user, 24 Dec 2026): nothing that exists in Zoho is ever replaced. Three locks, all here:
   *  1. only the names in SALES_OS_FIELDS and FILL_FIELDS can be in the body;
   *  2. a FILL field is sent only when this read shows it present and empty (a field missing from the answer is hidden from us, so left alone);
   *  3. If-Unmodified-Since: Zoho refuses the write (ALREADY_MODIFIED) when anyone changed the lead after this read.
   * https://www.zoho.com/crm/developer/docs/api/v8/update-records.html
   */
  crm.pushLeadData = async (id: string, own: LeadPushOwn, fill: LeadPushFill, o: LeadPushOptions = {}): Promise<LeadPushResult> => {
    if (!/^\d+$/.test(id)) throw new ZohoValidationError("pushLeadData: not a Zoho id", 400);
    const ownBody: ZohoRecord = {};
    for (const [k, v] of Object.entries(own)) {
      const field = Object.hasOwn(SALES_OS_FIELDS, k) ? SALES_OS_FIELDS[k as keyof LeadPushOwn] : undefined;
      if (!field?.startsWith("Sales_OS_")) throw new ZohoValidationError(`pushLeadData: ${k} is not a Sales OS field`, 400);
      if (v !== undefined) ownBody[field] = (k === "readyAt" || k === "updatedAt") && typeof v === "string" ? toZohoDateTime(v) : v;
    }
    for (const k of Object.keys(fill)) if (!Object.hasOwn(FILL_FIELDS, k)) throw new ZohoValidationError(`pushLeadData: ${k} may not be filled`, 400);
    for (let attempt = 0; attempt < 2; attempt++) {
      const live = await getRecord(M.lead, id, ["id", "Email", "Modified_Time", "Last_Activity_Time", "Converted__s", SALES_OS_FIELDS.readyAt, ...Object.values(FILL_FIELDS)]);
      if (!live) return { status: "gone" };
      if (live.Converted__s === true) return { status: "converted" };
      const modified = typeof live.Modified_Time === "string" ? live.Modified_Time : undefined;
      const toFill: LeadPushFill = {};
      const fillBody: ZohoRecord = {};
      for (const [k, v] of Object.entries(fill) as [keyof LeadPushFill, string | number | undefined][]) {
        const f = FILL_FIELDS[k];
        if (v === undefined || v === "" || !modified) continue;
        if (!(f in live) || !(live[f] === null || live[f] === "")) continue;
        if (k === "secondaryEmail" && String(live.Email ?? "").trim().toLowerCase() === String(v).trim().toLowerCase()) continue;
        fillBody[f] = v; (toFill as Record<string, unknown>)[k] = v;
      }
      // Zoho's times are whole seconds: a change made in the same second as this read could slip past the header, so wait it out (ten seconds, as our clock and Zoho's may differ).
      if (Object.keys(fillBody).length && Math.abs(clock.now().getTime() - Date.parse(modified!)) < 10_000) return { status: "busy" };
      const iso = (v: unknown) => (typeof v === "string" && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : undefined);
      const lastActivityAt = iso(live.Last_Activity_Time), modifiedAt = iso(modified);
      await o.beforeWrite?.({ ...(lastActivityAt ? { lastActivityAt } : {}), ...(modifiedAt ? { modifiedAt } : {}), fill: toFill, now: Object.fromEntries(Object.entries(FILL_FIELDS).filter(([, f]) => f in live).map(([k, f]) => [k, live[f]])) });
      const since = o.pretendReadAt ? toZohoDateTime(o.pretendReadAt) : modified;
      try {
        const res = await rawHttp.request<WriteResponse>({
          method: "PUT", path: `/${M.lead}/${encodeURIComponent(id)}`, ...(since ? { headers: { "If-Unmodified-Since": since } } : {}),
          body: { data: [{ ...ownBody, ...fillBody }], trigger: o.workflows && own.readyAt && live[SALES_OS_FIELDS.readyAt] === null ? ["workflow"] : [] },
        });
        const written = iso(firstResult(res, `update ${M.lead}/${id} Sales OS data`).details.Modified_Time);
        return { status: "written", ...(written ? { modifiedAt: written } : {}) };
      } catch (e) {
        if (!(e instanceof ZohoValidationError) || (e.code !== "ALREADY_MODIFIED" && e.status !== 412)) throw e;
        if (o.pretendReadAt) break;
      }
    }
    return { status: "busy" };
  };
  /**
   * Takes back what pushLeadData filled (the user, 25 Dec 2026: "only fix the data we filled in zoho"). The one exception to "never
   * cleared", and it can do nothing else:
   *  1. the body holds only FILL_FIELDS names, and every value in it is null;
   *  2. a field is emptied only when this read shows exactly the value we wrote: anything a person or another app put there stays;
   *  3. If-Unmodified-Since, as above; without a modified time nothing is written. No Zoho rule runs.
   */
  crm.clearLeadFill = async (id: string, wrote: LeadPushFill, o: LeadClearOptions = {}): Promise<LeadClearResult> => {
    if (!/^\d+$/.test(id)) throw new ZohoValidationError("clearLeadFill: not a Zoho id", 400);
    for (const k of Object.keys(wrote)) if (!Object.hasOwn(FILL_FIELDS, k)) throw new ZohoValidationError(`clearLeadFill: ${k} may not be cleared`, 400);
    let kept: LeadClearResult["kept"] = {};
    for (let attempt = 0; attempt < 2; attempt++) {
      const live = await getRecord(M.lead, id, ["id", "Modified_Time", "Last_Activity_Time", "Converted__s", ...Object.values(FILL_FIELDS)]);
      if (!live) return { status: "gone", cleared: [], kept: {} };
      if (live.Converted__s === true) return { status: "converted", cleared: [], kept: {} };
      const modified = typeof live.Modified_Time === "string" && Number.isFinite(Date.parse(live.Modified_Time)) ? live.Modified_Time : undefined;
      const cleared: Array<keyof LeadPushFill> = [];
      kept = {};
      for (const [k, v] of Object.entries(wrote) as [keyof LeadPushFill, string | number | undefined][]) {
        const now = live[FILL_FIELDS[k]];
        if (v !== undefined && v !== "" && now === v) cleared.push(k); else kept[k] = now;
      }
      if (!cleared.length) return { status: "nothing", cleared, kept };
      if (!modified) return { status: "busy", cleared: [], kept };
      if (o.dryRun) return { status: "cleared", cleared, kept };
      if (Math.abs(clock.now().getTime() - Date.parse(modified)) < 10_000) return { status: "busy", cleared: [], kept };
      const iso = (v: unknown) => (typeof v === "string" && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : undefined);
      const lastActivityAt = iso(live.Last_Activity_Time);
      await o.beforeWrite?.({ ...(lastActivityAt ? { lastActivityAt } : {}), modifiedAt: iso(modified)! });
      try {
        const res = await rawHttp.request<WriteResponse>({
          method: "PUT", path: `/${M.lead}/${encodeURIComponent(id)}`, headers: { "If-Unmodified-Since": o.pretendReadAt ? toZohoDateTime(o.pretendReadAt) : modified },
          body: { data: [Object.fromEntries(cleared.map((k) => [FILL_FIELDS[k], null]))], trigger: [] },
        });
        const written = iso(firstResult(res, `update ${M.lead}/${id} own fills`).details.Modified_Time);
        return { status: "cleared", ...(written ? { modifiedAt: written } : {}), cleared, kept };
      } catch (e) {
        if (!(e instanceof ZohoValidationError) || (e.code !== "ALREADY_MODIFIED" && e.status !== 412)) throw e;
        if (o.pretendReadAt) break;
      }
    }
    return { status: "busy", cleared: [], kept };
  };
  if (readOnly) {
    // Sales OS never writes Zoho in this mode, so no Zoho record carries Sales_OS_Managed=true (and the field may
    // not exist). "Managed" records live in the local overlay (OverlayCrm), so these lists are empty here.
    crm.listActiveLeads = async () => [];
    crm.listActiveOpportunities = async () => [];
    crm.listManagedRecords = async () => ({ leads: [], opportunities: [] });
    // Every read first drops mapped fields that do not exist in this org (see ensureFields).
    for (const name of ["findMatches", "getLead", "getOpportunity", "openOpportunitiesForAccount", "findByEmails", "openTasks", "recentActivities", "listLeads", "callTimesForLeads", "dealsByIds", "dealsModifiedAfter", "tasksModifiedAfter", "openTaskDueDates", "callsChangedAfter", "callSummary", "callLog"] as const) {
      const orig = crm[name] as (...a: unknown[]) => Promise<unknown>;
      (crm as unknown as Record<string, unknown>)[name] = async (...a: unknown[]) => { await ensureFields(); return orig.apply(crm, a); };
    }
    for (const name of ZOHO_MUTATING_METHODS) {
      (crm as unknown as Record<string, unknown>)[name] = async () => {
        throw new ReadOnlyError(`Zoho is read-only (ZOHO_READ_ONLY=true): ${name} is not allowed`);
      };
    }
  }
  return crm;
}
