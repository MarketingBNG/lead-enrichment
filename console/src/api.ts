/** Typed client for docs/api-contract.md. Calls go through the Next.js proxy at /sapi (see app/sapi/[...path]/route.ts). */
import { deptParam } from "./department";
import type {
  ActivityItem, ActivityPerson, AdminUser, DepartmentsBoard, DepartmentsDoc, DeptPlace, AlertChannelView, ApiKey, ApiLogRow, DialerLinkView, DigestPreview, DigestView, RevenueRulePreview, NewApiKeyInput, Role,
  Channel, DeadLetter, ManagerOverview, LlmKeysStatus, Me, OpsSummary, PreCallBrief, QueueItem,
  ReviewDetail, ReviewItem, ReviewKind, NotificationList,
  BulkResult, EnqueueResult, EvaluateResult, EnrichmentUsage, LeadDetail, LeadPage, RevealResult, FeedbackPart, ResearchFeedback, Overview, ResearchPause, WrongFeedbackList } from "./types";

/** One call logged in the CRM on a lead (GET /api/leads/:id/calls). */
export interface LeadCall {
  id: string; at: string; direction: "inbound" | "outbound" | "missed" | null; durationSec?: number;
  by?: string; result?: string; notes?: string; recordingUrl?: string; subject?: string;
}

export class ApiError extends Error {
  constructor(public status: number, message: string, public body: unknown) {
    super(message);
  }
  get isConflict() { return this.status === 409; }
  get isUnauthorized() { return this.status === 401; }
}

function messageFrom(body: unknown, fallback: string): string {
  if (body && typeof body === "object") {
    const b = body as Record<string, unknown>;
    for (const k of ["message", "error", "detail"]) {
      if (typeof b[k] === "string" && b[k]) return b[k] as string;
    }
  }
  if (typeof body === "string" && body) return body;
  return fallback;
}

/** While the app is being updated (a deploy restarts the servers for up to a minute), requests fail with a network error or 502/503/504.
 *  Those are retried quietly for about 75 s. Reads retry on any of them; changes retry only when the request never reached the service. */
const RETRY_WAITS_MS = [1000, 2000, 3000, 5000, 5000, 8000, 8000, 10000, 10000, 10000, 13000];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const UPDATING_MESSAGE = "The app is updating. Please try again in a minute.";

export async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const read = method === "GET" || method === "HEAD";
  let res: Response | undefined;
  for (let attempt = 0; ; attempt++) {
    const last = attempt >= RETRY_WAITS_MS.length;
    try {
      res = await fetch(path, {
        method,
        credentials: "include",
        headers: body !== undefined ? { "content-type": "application/json", accept: "application/json" } : { accept: "application/json" },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      // Network error: the console server itself is restarting (the request never reached the service).
      // A change may already have reached the server before the connection dropped: never send it twice.
      if (last || !read) throw new ApiError(0, read ? UPDATING_MESSAGE : "Connection lost. Check whether the change was saved before trying again.", undefined);
      await sleep(RETRY_WAITS_MS[attempt]!);
      continue;
    }
    // Only "server not there" answers count: our proxy's 502 service_unavailable, or a 502/503/504 page from the hosting
    // proxy (not JSON). The service's own JSON errors (e.g. "Zoho unavailable") are shown as they are.
    const gw = res.status === 502 || res.status === 503 || res.status === 504;
    const peek = gw ? await res.clone().text().catch(() => "") : "";
    const restarting = gw && (/service_unavailable/.test(peek) || !peek.trim().startsWith("{"));
    if (restarting && (read || res.status === 502) && !last) { await sleep(RETRY_WAITS_MS[attempt]!); continue; }
    if (restarting) throw new ApiError(res.status, UPDATING_MESSAGE, undefined);
    break;
  }
  const text = await res.text();
  let parsed: unknown = undefined;
  if (text) {
    try { parsed = JSON.parse(text); } catch { parsed = text; }
  }
  // Session expired in an open tab: back to sign-in instead of a raw "unauthorized" on every click.
  if (res.status === 401 && typeof window !== "undefined" && !/\/me$/.test(path) && window.location.pathname !== "/login") window.location.assign("/login");
  if (!res.ok) throw new ApiError(res.status, messageFrom(parsed, `${res.status} ${res.statusText}`), parsed);
  return parsed as T;
}

const enc = encodeURIComponent;

export interface ActivityQuery { from?: string; to?: string; actor?: string; type?: string; action?: string; lead?: string; q?: string; failed?: "1"; before?: string; limit?: number }

interface RerunResult { set: string; eligible: number; willRun: number; limit: number; queued: number; skipped: number; capped: boolean; paused?: boolean }
const rerun = (body: { set: "held" | "passed" | "role_unknown"; limit?: number; dryRun?: boolean }) => request<RerunResult>("POST", "/sapi/research/rerun", body);
export const api = {
  me: () => request<Me>("GET", "/sapi/me"),
  devLogin: (userId: string) => request<unknown>("POST", "/sapi/auth/dev-login", { userId }),
  authConfig: () => request<{ devLogin: boolean }>("GET", "/sapi/auth/config"),
  logout: () => request<unknown>("POST", "/sapi/auth/logout"),
  adminUsers: () => request<AdminUser[]>("GET", "/sapi/admin/users"),
  setUserRole: (email: string, role: Role) => request<unknown>("PUT", `/sapi/admin/users/${enc(email)}`, { role }),
  removeUser: (email: string) => request<unknown>("DELETE", `/sapi/admin/users/${enc(email)}`),
  departments: () => request<DepartmentsBoard>("GET", "/sapi/admin/departments"),
  addDepartment: (name: string) => request<DepartmentsDoc>("POST", "/sapi/admin/departments", { name }),
  renameDepartment: (id: string, name: string) => request<DepartmentsDoc>("PATCH", `/sapi/admin/departments/${enc(id)}`, { name }),
  deleteDepartment: (id: string) => request<DepartmentsDoc>("DELETE", `/sapi/admin/departments/${enc(id)}`),
  /** mode: "move" (leave other departments), "add" (keep them too), "remove" (leave to.departmentId only; to = null: every department). */
  placePerson: (emails: string | string[], to: { departmentId: string; as: DeptPlace } | null, mode: "move" | "add" | "remove" = "move") =>
    request<DepartmentsDoc>("POST", "/sapi/admin/departments/place", { emails: Array.isArray(emails) ? emails : [emails], mode, ...(to ? { departmentId: to.departmentId, as: to.as } : { departmentId: null }) }),
  apiKeys: () => request<ApiKey[]>("GET", "/sapi/admin/api-keys"),
  /** The returned `key` is shown once and cannot be fetched again. */
  createApiKey: (b: NewApiKeyInput) => request<ApiKey & { key: string }>("POST", "/sapi/admin/api-keys", b),
  dialerLink: () => request<DialerLinkView>("GET", "/sapi/admin/dialer-link"),
  alertChannel: () => request<AlertChannelView>("GET", "/sapi/admin/alerts"),
  saveAlertChannel: (b: { url?: string | null; enabled?: boolean }) => request<AlertChannelView>("PUT", "/sapi/admin/alerts", b),
  testAlertChannel: () => request<{ ok: boolean; status: number; error?: string; sentTo: "admin" | "server" | null }>("POST", "/sapi/admin/alerts/test"),
  digest: () => request<DigestView>("GET", "/sapi/admin/digest"),
  saveDigest: (b: { url?: string | null; enabled?: boolean }) => request<DigestView>("PUT", "/sapi/admin/digest", b),
  digestPreview: () => request<DigestPreview>("GET", "/sapi/admin/digest/preview"),
  sendDigest: () => request<{ ok: boolean; status: number; error?: string; text: string }>("POST", "/sapi/admin/digest/send"),
  revenueRulePreview: () => request<RevenueRulePreview>("GET", "/sapi/research/revenue-rule-preview"),
  saveDialerLink: (b: { url?: string | null; token?: string | null; enabled?: boolean }) => request<DialerLinkView>("PUT", "/sapi/admin/dialer-link", b),
  testDialerLink: () => request<{ status: number; ok: boolean; body: string }>("POST", "/sapi/admin/dialer-link/test"),
  revokeApiKey: (id: string) => request<ApiKey>("POST", `/sapi/admin/api-keys/${enc(id)}/revoke`),
  apiLog: (q: { keyId?: string; actedAs?: string; status?: "ok" | "error"; cursor?: number; limit?: number } = {}) => {
    const p = new URLSearchParams();
    if (q.keyId) p.set("keyId", q.keyId);
    if (q.actedAs) p.set("actedAs", q.actedAs);
    if (q.status) p.set("status", q.status);
    if (q.cursor) p.set("cursor", String(q.cursor));
    if (q.limit) p.set("limit", String(q.limit));
    return request<{ rows: ApiLogRow[]; nextCursor: number | null }>("GET", `/sapi/admin/api-log${p.toString() ? `?${p}` : ""}`);
  },

  /** Exact pending counts (no 500 cap): total and per kind. */
  reviewCounts: (q: { mine?: boolean } = {}) =>
    request<{ count: number; byKind: Partial<Record<ReviewKind, number>>; mine: number; mineByKind: Partial<Record<ReviewKind, number>> }>("GET", `/sapi/reviews/count?status=pending${q.mine ? "&mine=1" : ""}`),
  /** Manager / ops: reject every pending "Unlinked call" with no candidate record. */
  dismissUnlinkedCalls: () => request<{ dismissed: number }>("POST", "/sapi/reviews/dismiss-unlinked"),
  listReviews: (q: { kind?: ReviewKind; status?: string; mine?: boolean; limit?: number; offset?: number } = {}) => {
    const p = new URLSearchParams();
    if (q.kind) p.set("kind", q.kind);
    p.set("status", q.status ?? "pending");
    if (q.mine) p.set("mine", "1");
    if (q.limit) p.set("limit", String(q.limit));
    if (q.offset) p.set("offset", String(q.offset));
    return request<ReviewItem[]>("GET", `/sapi/reviews?${p}`);
  },
  getReview: (id: string) => request<ReviewDetail>("GET", `/sapi/reviews/${enc(id)}`),
  approve: (id: string, body: { edits?: Record<string, unknown>; note?: string }) =>
    request<{ item: ReviewItem; result: unknown }>("POST", `/sapi/reviews/${enc(id)}/approve`, body),
  reject: (id: string, note: string) => request<{ item: ReviewItem }>("POST", `/sapi/reviews/${enc(id)}/reject`, { note }),
  markSent: (reviewId: string, channel: Channel) =>
    request<unknown>("POST", `/sapi/outreach/${enc(reviewId)}/mark-sent`, { channel }),
  markReplied: (type: string, id: string, channel: Channel, note?: string) =>
    request<unknown>("POST", `/sapi/records/${enc(type)}/${enc(id)}/mark-replied`, { channel, note }),

  brief: (type: string, id: string, refresh = false) =>
    request<PreCallBrief>("GET", `/sapi/briefs/${enc(type)}/${enc(id)}${refresh ? "?refresh=1" : ""}`),
  queue: () => request<{ items: QueueItem[] }>("GET", "/sapi/queue"),
  record: (type: string, id: string) => request<Record<string, unknown>>("GET", `/sapi/records/${enc(type)}/${enc(id)}`),

  managerOverview: () => request<ManagerOverview>("GET", `/sapi/manager/overview${deptParam("?")}`),
  deadLetters: () => request<DeadLetter[]>("GET", "/sapi/ops/dead-letters"),
  replay: (id: string) => request<unknown>("POST", `/sapi/ops/dead-letters/${enc(id)}/replay`),
  llmKeys: () => request<LlmKeysStatus>("GET", "/sapi/ops/llm-keys"),
  retryLlmKeys: () => request<{ cleared: string[] }>("POST", "/sapi/ops/llm-keys/retry"),
  opsSummary: () => request<OpsSummary>("GET", "/sapi/ops/summary"),

  /** Today list: leads the rep snoozed until tomorrow (Sales OS only; needs the service restarted on older builds). */
  todaySnoozes: () => request<{ snoozed: Record<string, string> }>("GET", "/sapi/today/snoozes"),
  snoozeLead: (id: string) => request<{ leadId: string; until: string }>("POST", `/sapi/leads/${enc(id)}/snooze`, {}),
  unsnoozeLead: (id: string) => request<{ leadId: string; until: null }>("DELETE", `/sapi/leads/${enc(id)}/snooze`),
  /** Every Zoho Lead Status and Lead Source (for the Leads filters). */
  /** A lead's status history: Zoho timeline (who, when, how) and the changes Sales OS saw. */
  statusHistory: (id: string) => request<{ zoho: Array<{ at: string; from: string | null; to: string | null; by?: string; source?: string }> | null; zohoError: string | null; local: Array<{ at: string; from: string | null; to: string | null; detectedAt: string }>; salesOs?: Array<{ at: string; from: string | null; to: string | null; by: string; source: string }> }>("GET", `/sapi/leads/${enc(id)}/status-history`),
  leadCalls: (id: string) => request<{ calls: LeadCall[] | null; error: string | null }>("GET", `/sapi/leads/${enc(id)}/calls`),
  /** Sets the lead's status (a Zoho Lead Status value). While Zoho is read-only it is saved in Sales OS and sent to Zoho later. */
  setLeadStatus: (id: string, status: string) => request<{ from: string | null; to: string; changed: boolean; waitingForZoho: boolean }>("POST", `/sapi/leads/${enc(id)}/status`, { status }),
  leadOptions: () => request<{ statuses: string[]; sources: string[]; sourceCounts?: Record<string, number> }>("GET", "/sapi/leads/options"),
  leadOwners: () => request<Array<{ id: string; name: string }>>("GET", "/sapi/leads/owners"),
  listLeads: (q: { search?: string; status?: string; enriched?: "yes" | "no"; gate?: "action" | "cold" | "pass" | "formonly" | "stale" | "hold" | "offservice" | "review" | "pending" | "none" | "todo"; tier?: "A" | "B" | "C"; cursor?: string; from?: string; to?: string; owner?: string; service?: string; source?: string; zsource?: string; followup?: "due"; called?: "1"; open?: "1"; sort?: "newest" | "oldest" | "tier" | "score" | "timer" | "longwait" } = {}) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v) p.set(k, v);
    const s = p.toString();
    return request<LeadPage>("GET", `/sapi/leads${s ? `?${s}` : ""}`);
  },
  /** Per-tab counts for the same filters as listLeads (gate and cursor ignored). capped = more than 10,000 leads matched. */
  leadCounts: (q: { search?: string; status?: string; open?: "1"; enriched?: "yes" | "no"; tier?: "A" | "B" | "C"; from?: string; to?: string; owner?: string; service?: string; source?: string; zsource?: string; followup?: "due"; called?: "1" } = {}) => {
    const p = new URLSearchParams({ counts: "1" });
    for (const [k, v] of Object.entries(q)) if (v) p.set(k, v);
    return request<{ counts: Record<"action" | "cold" | "pass" | "formonly" | "stale" | "hold" | "offservice" | "review" | "pending" | "none" | "all", number>; capped: boolean }>("GET", `/sapi/leads?${p.toString()}`);
  },
  /** Research or enrich up to 50 chosen leads (managers / admins). */
  bulkLeads: (ids: string[], action: "research" | "enrich") => request<BulkResult>("POST", "/sapi/leads/bulk", { ids, action }),
  reviewHeld: (id: string, decision: "approve" | "reject", note?: string) =>
    request<{ status: string }>("POST", `/sapi/leads/${enc(id)}/review`, { decision, ...(note ? { note } : {}) }),
  getLead: (id: string) => request<LeadDetail>("GET", `/sapi/leads/${enc(id)}`),
  /** 429 (capped) and 409 (research_required / gate_hold) are returned as results, not thrown. */
  enrichLead: async (id: string, opts: { force?: boolean; override?: boolean } = {}): Promise<EnqueueResult> => {
    const body: Record<string, boolean> = {};
    if (opts.force) body.force = true;
    if (opts.override) body.override = true;
    try { return await request<EnqueueResult>("POST", `/sapi/leads/${enc(id)}/enrich`, body); }
    catch (e) {
      if (e instanceof ApiError && (e.status === 429 || e.status === 409) && e.body && typeof e.body === "object") return e.body as EnqueueResult;
      throw e;
    }
  },
  /** Research first (Claude + web search), then the gate. 429 (research_capped) is returned as a result. */
  researchLead: async (id: string, force = false, includeExcluded = false): Promise<EvaluateResult> => {
    const body = force ? (includeExcluded ? { force: true, includeExcluded: true } : { force: true }) : {};
    try { return await request<EvaluateResult>("POST", `/sapi/leads/${enc(id)}/research`, body); }
    catch (e) {
      if (e instanceof ApiError && e.status === 429 && e.body && typeof e.body === "object") return e.body as EvaluateResult;
      throw e;
    }
  },
  /** Apollo People Enrichment for one decision maker (1 Apollo credit). 429/400/503 bodies are returned as results. */
  revealContact: async (id: string, who: { apolloId?: string; linkedinUrl?: string; name?: string }): Promise<RevealResult> => {
    try { return await request<RevealResult>("POST", `/sapi/leads/${enc(id)}/contacts/reveal`, who); }
    catch (e) {
      if (e instanceof ApiError && [400, 429, 503].includes(e.status) && e.body && typeof e.body === "object") return e.body as RevealResult;
      throw e;
    }
  },
  /** Mark one part of a research result correct / wrong (null clears). */
  saveLinkedin: (id: string, url: string) => request<{ manualLinkedin: { url: string } | null }>("POST", `/sapi/leads/${enc(id)}/linkedin`, { url }),
  wrongFeedback: (days = 30) => request<WrongFeedbackList>("GET", `/sapi/research/feedback/wrong?days=${days}`),
  researchFeedback: (id: string, rid: string, part: FeedbackPart, verdict: "correct" | "wrong" | null, note?: string) =>
    request<{ feedback: ResearchFeedback }>("POST", `/sapi/leads/${enc(id)}/research/${enc(rid)}/feedback`, { part, verdict, ...(note ? { note } : {}) }),
  enrichmentUsage: () => request<EnrichmentUsage>("GET", "/sapi/enrichment/usage"),
  overview: () => request<Overview>("GET", "/sapi/overview"),
  /** Pause or resume paid AI research (managers and ops). Logged; no deploy needed. */
  setResearchPause: (paused: boolean, reason?: string) => request<ResearchPause>("POST", "/sapi/research/pause", { paused, ...(reason ? { reason } : {}) }),
  enrichReady: () => request<{ waiting: number; queued: number; skipped: number; capped: boolean }>("POST", "/sapi/enrichment/enrich-ready", {}),
  // Re-research a set of leads (POST /research/rerun). The screens keep the result shapes they always had.
  rerunHeldPreview: () => rerun({ set: "held", limit: 500, dryRun: true }).then((r) => ({ eligible: r.eligible, willRun: r.willRun, limit: r.limit })),
  rerunHeld: () => rerun({ set: "held", limit: 500 }).then((r) => ({ eligible: r.willRun, queued: r.queued, skipped: r.skipped, capped: r.capped, paused: !!r.paused })),
  refreshRoleUnknown: () => rerun({ set: "role_unknown" }).then((r) => ({ outdated: r.eligible, queued: r.queued, skipped: r.skipped, capped: r.capped, paused: !!r.paused })),
  refreshPassed: (limit = 100) => rerun({ set: "passed", limit }).then((r) => ({ outdated: r.eligible, queued: r.queued, skipped: r.skipped, capped: r.capped, paused: !!r.paused })),
  /** In-app notifications (the bell): any signed-in person, their own. */
  notifications: {
    list: (limit = 30) => request<NotificationList>("GET", `/sapi/notifications?limit=${limit}`),
    unread: () => request<{ unread: number }>("GET", "/sapi/notifications/unread"),
    seen: (upTo?: string) => request<{ unread: number; seenAt: string }>("POST", "/sapi/notifications/seen", upTo ? { upTo } : {}),
  },
  /** Activity log (managers / ops admins). signOut is for any signed-in user: it only writes the "Signed out" entry. */
  activity: {
    list: (q: ActivityQuery = {}) => {
      const p = new URLSearchParams();
      for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== "") p.set(k, String(v));
      const s = p.toString();
      return request<{ items: ActivityItem[]; next: string | null }>("GET", `/sapi/activity${s ? `?${s}` : ""}`);
    },
    people: (days = 90) => request<{ people: ActivityPerson[] }>("GET", `/sapi/activity/people?days=${days}`),
    forLead: (id: string, limit = 100) => request<{ items: ActivityItem[] }>("GET", `/sapi/leads/${enc(id)}/activity?limit=${limit}`),
    /** Fire and forget with a short timeout: signing out must never wait for it. */
    signOut: async (): Promise<void> => {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 800);
      try { await fetch("/sapi/activity/sign-out", { method: "POST", credentials: "include", headers: { accept: "application/json" }, signal: ctl.signal, keepalive: true }); }
      catch { /* best effort */ }
      finally { clearTimeout(t); }
    },
  },
};
