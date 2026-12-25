/**
 * Activity log: one place that records every change a person or API key makes, every automatic action Sales OS takes,
 * every webhook call, and when people open Sales OS or sign out. Page views and other reads are not logged.
 * Never logs response bodies or query strings (a new API key comes back in a response; the Zoho webhook token travels in ?token=).
 */
import { randomUUID } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Deps } from "../deps.js";
import { ZOHO_WEBHOOK_EVENTS } from "../http/webhooks.js";
import type { ActivityEntry, ActorType, Clock, Logger, Stores } from "../ports/index.js";

export type { ActorType } from "../ports/index.js";

export interface ActivityInput {
  actorType: ActorType;
  actorId: string;
  actorName?: string | null;
  role?: string | null;
  /** Stable key, e.g. "lead.status", "allocation.assign", "session.start". */
  action: string;
  /** Plain words shown in the app, e.g. "Assigned new lead to Ravi". */
  label: string;
  recordType?: string | null;
  recordId?: string | null;
  recordName?: string | null;
  method?: string | null;
  route?: string | null;
  status?: number | null;
  ok?: boolean;
  ms?: number | null;
  /** Small (2 KB at most after redaction). */
  details?: Record<string, unknown> | null;
}

export interface ActivityDeps { stores: Stores; log: Logger; clock: Clock }

/** One record of a request that touches many (see POST /leads/bulk): its own row, label and result. */
export interface ActivityRecord {
  id: string;
  /** Replaces the label of the request for this record. */
  label?: string;
  /** Replaces the result of the request for this record. */
  ok?: boolean;
  recordName?: string;
  /** Short word for details.outcome, e.g. "queued". */
  outcome?: string;
}

/** What the request hook adds to a request that sets req.activity (see POST /leads/bulk and PUT /allocation/config). */
export interface RequestActivity {
  /** Used instead of the request body. */
  details?: Record<string, unknown> | null;
  /** Replaces the label of the route (a failed request then keeps it as it is). */
  label?: string;
  /** Replaces the record the route names (e.g. a review's lead). */
  recordType?: string;
  recordId?: string;
  recordName?: string;
  /** One row per record (at most 500). */
  recordIds?: string[];
  /** One row per record with its own label and result; used instead of recordIds. */
  records?: ActivityRecord[];
}

export const ACTIVITY_RETENTION_DAYS = 400;
export const ACTIVITY_DETAILS_MAX_BYTES = 2048;
/** A person is "back" (Opened Sales OS) after this long without a request. */
export const SESSION_IDLE_MS = 30 * 60_000;
export const SYSTEM_ACTOR_NAME = "Sales OS";
const MAX_RECORDS_PER_REQUEST = 500;
const DAY_MS = 86_400_000;

// ---------------------------------------------------------------- redaction
/** A NUL character makes Postgres refuse the insert: it never goes into a row. */
const noNul = (s: string) => s.replace(/\u0000/g, "");
const cut = (s: string, n: number) => { const t = noNul(s); return t.length > n ? t.slice(0, n) + "..." : t; };

const SECRET_WORDS = /secret|token|password|passwd|cookie|authorization|signature|credential/;
const SECRET_EXACT = new Set(["sig", "auth", "session"]);
const SECRET_KEY_END = /(api|access|private|signing|encryption)key$/;
/** Secret-looking key names: apiKey, x-api-key, secret_x, accessToken, ... but not design, assigned, author, keyword or monkey. */
export function isSecretKey(k: string): boolean {
  const lower = k.toLowerCase();
  if (SECRET_WORDS.test(lower) || SECRET_EXACT.has(lower) || SECRET_KEY_END.test(lower)) return true;
  const words = k.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const last = words[words.length - 1];
  return last === "key" || last === "apikey" || words.includes("auth") || words.includes("sig");
}

/** Drops secret-looking keys at any depth, cuts strings to 200 characters and arrays to 20 items. */
export function redact(v: unknown, depth = 0): unknown {
  if (typeof v === "string") return cut(v, 200);
  if (v === null || typeof v === "boolean") return v;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (depth >= 6) return undefined;
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => redact(x, depth + 1) ?? null);
  if (typeof v === "object") {
    const out: Record<string, unknown> = {};
    let n = 0;
    for (const [rawKey, x] of Object.entries(v as Record<string, unknown>)) {
      const k = noNul(rawKey); // before the secret check: "tok\u0000en" is "token"
      if (isSecretKey(k)) continue;
      const r = redact(x, depth + 1);
      if (r === undefined) continue;
      out[cut(k, 60)] = r;
      if (++n >= 40) break;
    }
    return out;
  }
  return undefined;
}

/** Redacted details, small enough to keep: the biggest top-level values are dropped until it fits in 2 KB. */
export function safeDetails(v: unknown): Record<string, unknown> | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const d = redact(v) as Record<string, unknown>;
  if (!Object.keys(d).length) return null;
  const size = (o: unknown) => Buffer.byteLength(JSON.stringify(o), "utf8");
  if (size(d) <= ACTIVITY_DETAILS_MAX_BYTES) return d;
  const keys = Object.keys(d).sort((a, b) => size(d[b]) - size(d[a]));
  d._truncated = true;
  for (const k of keys) {
    if (size(d) <= ACTIVITY_DETAILS_MAX_BYTES) break;
    delete d[k];
  }
  return d;
}

// ---------------------------------------------------------------- writing
const lastPrune = new WeakMap<object, number>();

function toEntry(e: ActivityInput, id: string, at: string): ActivityEntry {
  const t = (v: string | null | undefined, n: number) => (v ? cut(v, n) : null);
  return {
    id, at, actorType: e.actorType, actorId: cut(e.actorId, 200), actorName: t(e.actorName, 200), role: t(e.role, 50),
    action: cut(e.action, 100), label: cut(e.label, 300),
    recordType: t(e.recordType, 50), recordId: t(e.recordId, 200), recordName: t(e.recordName, 200),
    method: t(e.method, 10), route: t(e.route, 200), status: e.status ?? null, ok: e.ok ?? true,
    ms: e.ms == null ? null : Math.max(0, Math.round(e.ms)), details: safeDetails(e.details),
  };
}

/** Best effort: never throws (logs a warning on failure). Accepts one entry or many. */
export async function logActivity(deps: ActivityDeps, e: ActivityInput | ActivityInput[]): Promise<void> {
  const store = deps.stores.activity;
  if (!store) return;
  try {
    const list = Array.isArray(e) ? e : [e];
    if (!list.length) return;
    const now = deps.clock.now();
    const at = now.toISOString();
    await store.append(list.map((x) => toEntry(x, randomUUID(), at)));
    // Once a day per process: delete rows past the retention time.
    if (now.getTime() - (lastPrune.get(store) ?? 0) >= DAY_MS) {
      lastPrune.set(store, now.getTime());
      const n = await store.prune(new Date(now.getTime() - ACTIVITY_RETENTION_DAYS * DAY_MS).toISOString());
      if (n) deps.log.info({ event: "activity_pruned", deleted: n }, "activity log: old rows deleted");
    }
  } catch (err) {
    deps.log.warn({ event: "activity_log_failed", err: err instanceof Error ? err.message : String(err) }, "could not write the activity log");
  }
}

// ---------------------------------------------------------------- what each route does
interface RouteLabel {
  action: string;
  label: string;
  recordType?: string;
  /** Route parameter holding the record id. */
  recordParam?: string;
  /** Route parameter holding the record type (instead of recordType). */
  typeParam?: string;
  /** Picks a more exact action / label from the request body and route parameters. */
  dyn?: (body: Record<string, unknown>, params: Record<string, string>) => { action?: string; label: string };
}

const s = (v: unknown, n = 40) => (typeof v === "string" ? cut(v.trim(), n) : "");

const CHANNEL_SENT: Record<string, string> = { email: "Marked an email as sent", linkedin: "Marked a LinkedIn message as sent", whatsapp: "Marked a WhatsApp message as sent", call: "Marked a call as made" };
const CHANNEL_REPLIED: Record<string, string> = { email: "Marked an email reply received", linkedin: "Marked a LinkedIn reply received", whatsapp: "Marked a WhatsApp reply received", call: "Marked a call as answered" };

/** Every non-GET route under /api, keyed "METHOD /api/route-pattern" (a test fails when a route has no entry). */
export const ROUTE_LABELS: Record<string, RouteLabel> = {
  "PUT /api/admin/users/:email": { action: "user.role", label: "Changed a person's role", recordType: "user", recordParam: "email",
    dyn: (b, p) => ({ label: `Set role of ${s(p.email, 80)} to ${s(b.role) || "?"}` }) },
  "DELETE /api/admin/users/:email": { action: "user.remove", label: "Removed a person from Sales OS", recordType: "user", recordParam: "email" },
  "POST /api/admin/departments": { action: "department.add", label: "Added a department" },
  "PATCH /api/admin/departments/:id": { action: "department.rename", label: "Renamed a department" },
  "DELETE /api/admin/departments/:id": { action: "department.delete", label: "Deleted a department" },
  "POST /api/admin/departments/place": { action: "department.place", label: "Moved a person on the departments board" },
  "POST /api/admin/api-keys": { action: "apikey.create", label: "Created an API key" },
  "POST /api/admin/api-keys/:id/revoke": { action: "apikey.revoke", label: "Revoked an API key", recordType: "api_key", recordParam: "id" },
  "DELETE /api/admin/api-keys/:id": { action: "apikey.delete", label: "Deleted an API key", recordType: "api_key", recordParam: "id" },
  "PUT /api/admin/dialer-link": { action: "dialerlink.update", label: "Changed the dialer link" },
  "POST /api/admin/dialer-link/test": { action: "dialerlink.test", label: "Sent a test event to the dialer" },
  "PUT /api/dialer-link": { action: "dialerlink.update", label: "Set the Dialer link (from the dialer)" },
  "PUT /api/admin/digest": { action: "digest.update", label: "Changed the manager digest settings" },
  "POST /api/admin/digest/send": { action: "digest.send", label: "Sent the manager digest now" },
  "PUT /api/ad-spend": { action: "adspend.set", label: "Set ad spend" },
  "PUT /api/admin/alerts": { action: "alerts.update", label: "Changed the alert channel" },
  "POST /api/admin/alerts/test": { action: "alerts.test", label: "Sent a test alert" },

  "PUT /api/allocation/config": { action: "allocation.config", label: "Changed the allocation rules" },
  "POST /api/allocation/reps/:key/status": { action: "allocation.rep_status", label: "Changed a person's availability", recordType: "rep", recordParam: "key",
    dyn: (b, p) => ({ label: `Set ${s(p.key, 60)} to ${s(b.status) || "?"}` }) },
  "POST /api/allocation/lead/:id/assign": { action: "allocation.override", label: "Reassigned a lead by hand", recordType: "lead", recordParam: "id",
    dyn: (b) => ({ label: `Reassigned a lead to ${s(b.rep) || "?"}` }) },
  "POST /api/allocation/lead/:id/handover": { action: "allocation.handover", label: "Passed a lead to another rep", recordType: "lead", recordParam: "id",
    dyn: (b) => ({ label: `Passed a lead to ${s(b.rep) || "?"}` }) },
  "POST /api/allocation/lead/:id/call": { action: "allocation.call", label: "Started a call on a lead", recordType: "lead", recordParam: "id" },
  "POST /api/allocation/lead/:id/outcome": { action: "allocation.outcome", label: "Set a call outcome", recordType: "lead", recordParam: "id",
    dyn: (b) => ({ label: `Set a call outcome: ${s(b.outcome) || "?"}` }) },
  "POST /api/allocation/lead/:id/callback": { action: "allocation.callback", label: "Moved a callback", recordType: "lead", recordParam: "id",
    dyn: (b) => ({ label: b.callbackAt === null ? "Cleared a callback" : "Moved a callback" }) },
  "POST /api/allocation/lead/:id/zoho-owner": { action: "allocation.zoho_owner", label: "Set a lead's owner", recordType: "lead", recordParam: "id" },
  "POST /api/allocation/run": { action: "allocation.run", label: "Ran lead allocation now" },
  "POST /api/allocation/zoho-owner-sync": { action: "allocation.zoho_owner_sync", label: "Changed Zoho owner sync", dyn: (b) => ({ label: b.on === true ? "Started Zoho owner sync" : "Paused Zoho owner sync" }) },
  "POST /api/allocation/timers/department": { action: "allocation.timers", label: "Changed one department's call timers", dyn: (b) => ({ label: b.on === true ? "Started a department's call timers (new leads only)" : "Paused a department's call timers" }) },
  "POST /api/allocation/timers": { action: "allocation.timers", label: "Paused or resumed the call timers", dyn: (b) => ({ label: b.paused === true ? "Paused all call timers" : "Resumed all call timers" }) },
  "POST /api/allocation/reset-to-crm-owners": { action: "allocation.owner_reset", label: "Reset leads to their CRM owners" },
  "POST /api/allocation/repair-zoho-callers": { action: "allocation.zoho_callers_repaired", label: "Reset Zoho calls to the person who made them" },
  "POST /api/allocation/queue/to-crm-owners": { action: "allocation.queue_to_owners", label: "Gave the manager queue to its CRM owners" },
  "POST /api/allocation/test-lead": { action: "allocation.test_lead", label: "Gave a test lead to a tester" },
  "POST /api/allocation/zoho-owner-sync/skip": { action: "allocation.owner_sync_skip", label: "Changed the departments left out of the Zoho owner sync" },
  "POST /api/allocation/attendance": { action: "allocation.attendance", label: "Changed attendance for allocation" },
  "POST /api/allocation/attendance/connect": { action: "allocation.people_connect_start", label: "Started connecting Zoho People" },
  "POST /api/allocation/attendance/oauth/callback": { action: "allocation.people_connect", label: "Connected Zoho People (read attendance only)" },
  "DELETE /api/allocation/attendance/connection": { action: "allocation.people_disconnect", label: "Disconnected Zoho People" },
  "POST /api/allocation/attendance/give-now": { action: "allocation.attendance_give", label: "Gave out waiting leads" },
  "POST /api/allocation/move-held": { action: "allocation.move_held", label: "Moved held leads to other people" },
  "POST /api/allocation/queue/hand-out": { action: "allocation.hand_out", label: "Gave out the manager queue" },
  "POST /api/allocation/old-leads/run": { action: "oldleads.run", label: "Ran the old-lead moves now" },

  "POST /api/leads/bulk": { action: "leads.bulk", label: "Ran a bulk action on leads", recordType: "lead",
    dyn: (b) => ({ label: b.action === "enrich" ? "Enriched chosen leads" : b.action === "research" ? "Researched chosen leads" : "Ran a bulk action on leads" }) },
  "POST /api/leads/:id/status": { action: "lead.status", label: "Changed lead status", recordType: "lead", recordParam: "id",
    dyn: (b) => ({ label: b.status ? `Changed lead status to ${s(b.status)}` : "Changed lead status" }) },
  "POST /api/leads/:id/linkedin": { action: "lead.linkedin", label: "Saved a LinkedIn link", recordType: "lead", recordParam: "id",
    dyn: (b) => ({ label: b.url === undefined || b.url === null || (typeof b.url === "string" && !b.url.trim()) ? "Removed the LinkedIn link" : "Saved a LinkedIn link" }) },
  "POST /api/leads/:id/research": { action: "research.request", label: "Started research on a lead", recordType: "lead", recordParam: "id" },
  "POST /api/leads/:id/research/:rid/feedback": { action: "research.feedback", label: "Gave feedback on research", recordType: "lead", recordParam: "id",
    dyn: (b) => ({ label: `Gave feedback on research: ${s(b.verdict) || "?"}` }) },
  "POST /api/leads/:id/contacts/reveal": { action: "lead.contact_reveal", label: "Revealed a contact", recordType: "lead", recordParam: "id" },
  "POST /api/leads/:id/enrich": { action: "lead.enrich", label: "Started enrichment on a lead", recordType: "lead", recordParam: "id" },
  "POST /api/leads/:id/review": { action: "lead.review", label: "Reviewed a held lead", recordType: "lead", recordParam: "id",
    dyn: (b) => (b.decision === "approve" ? { action: "lead.review.approve", label: "Approved a held lead" } : b.decision === "reject" ? { action: "lead.review.reject", label: "Rejected a held lead" } : { label: "Reviewed a held lead" }) },
  "POST /api/leads/:id/snooze": { action: "lead.snooze", label: "Snoozed a lead until tomorrow", recordType: "lead", recordParam: "id" },
  "DELETE /api/leads/:id/snooze": { action: "lead.unsnooze", label: "Removed a lead's snooze", recordType: "lead", recordParam: "id" },

  "POST /api/ops/dead-letters/:id/replay": { action: "ops.replay", label: "Replayed a failed event", recordType: "dead_letter", recordParam: "id" },
  "POST /api/ops/llm-keys/retry": { action: "ops.llm_keys_retry", label: "Asked to try the AI keys again (credit added)" },

  "POST /api/mailbox/connect": { action: "mailbox.connect_start", label: "Started connecting their mailbox" },
  "POST /api/mailbox/oauth/callback": { action: "mailbox.connect", label: "Connected their mailbox (read email headers only)" },
  "DELETE /api/mailbox/connection": { action: "mailbox.disconnect", label: "Disconnected their mailbox" },
  "DELETE /api/mailbox/connections/:mailbox": { action: "mailbox.disconnect_other", label: "Disconnected a salesperson's mailbox", recordType: "mailbox", recordParam: "mailbox" },
  "POST /api/outreach/:reviewId/mark-sent": { action: "outreach.mark_sent", label: "Marked a message as sent", recordType: "review", recordParam: "reviewId",
    dyn: (b) => ({ label: CHANNEL_SENT[s(b.channel)] ?? "Marked a message as sent" }) },
  "POST /api/records/:type/:id/mark-replied": { action: "record.mark_replied", label: "Marked a reply received", typeParam: "type", recordParam: "id",
    dyn: (b) => ({ label: CHANNEL_REPLIED[s(b.channel)] ?? "Marked a reply received" }) },
  "POST /api/reviews/dismiss-unlinked": { action: "review.dismiss_unlinked", label: "Dismissed all unlinked-call reviews" },
  "POST /api/reviews/:id/approve": { action: "review.approve", label: "Approved a review item", recordType: "review", recordParam: "id" },
  "POST /api/reviews/:id/reject": { action: "review.reject", label: "Rejected a review item", recordType: "review", recordParam: "id" },

  "POST /api/enrichment/enrich-ready": { action: "enrichment.enrich_ready", label: "Enriched the ready leads" },
  "POST /api/research/recheck": { action: "research.recheck", label: "Re-checked held leads with today's rules",
    dyn: (b) => (b.dryRun === true ? { label: "Previewed a re-check of held leads" } : { label: "Re-checked held leads with today's rules" }) },
  "POST /api/research/gate-preview": { action: "research.gate_preview", label: "Previewed gate rule changes (nothing changed)" },
  "POST /api/research/rerun": { action: "research.rerun", label: "Ran research again on a set of leads",
    dyn: (b) => (b.dryRun === true ? { label: "Counted leads for new research" } : b.batch === true ? { label: "Sent a set of leads to batch research" } : { label: "Ran research again on a set of leads" }) },
  "POST /api/research/import": { action: "research.import", label: "Imported facts found outside the app",
    dyn: (b) => ({ label: `Imported facts found outside the app (${s(b.kind) || "research"})` }) },
  "POST /api/research/batch": { action: "research.batch_collect", label: "Collected the batch research results" },
  "POST /api/crm-push/preview": { action: "crm_push.preview", label: "Previewed the lead data sent to the CRM (nothing sent)" },
  "POST /api/crm-push/mode": { action: "crm_push.mode", label: "Changed how lead data is sent to the CRM" },
  "POST /api/crm-push/run": { action: "crm_push.run", label: "Sent waiting lead data to the CRM" },
  "POST /api/crm-push/strict-fill": { action: "crm_push.strict_fill", label: "Changed the rules for filling empty CRM fields" },
  "POST /api/crm-push/take-back": { action: "crm_push.take_back", label: "Took back a value Sales OS had put in the CRM" },
  "POST /api/crm-push/guard": { action: "crm_push.guard", label: "Ran the check that nothing is replaced in the CRM (test lead)" },
  "POST /api/research/pause": { action: "research.pause", label: "Paused or resumed AI research",
    dyn: (b) => (b.paused === false ? { action: "research.resume", label: "Resumed AI research" } : { label: `Paused AI research${s(b.reason, 120) ? `: ${s(b.reason, 120)}` : ""}` }) },

  "POST /api/activity/sign-out": { action: "session.end", label: "Signed out" },
  "POST /api/notifications/seen": { action: "notifications.seen", label: "Marked notifications as read" },
};

const FALLBACK_ACTION = "http.other";

/** First word of a label (past tense) -> what to say when the action failed: "Changed ..." -> "Could not change ...". */
export const FAILED_VERBS: Record<string, string> = {
  changed: "change", connected: "connect", disconnected: "disconnect", set: "set", reassigned: "reassign", revealed: "reveal", started: "start", snoozed: "snooze", approved: "approve", rejected: "reject",
  marked: "mark", created: "create", revoked: "revoke", removed: "remove", added: "add", saved: "save", ran: "run", took: "take", released: "release",
  sent: "send", moved: "move", dismissed: "dismiss", imported: "import", researched: "research", updated: "update", deleted: "delete", asked: "ask",
  replayed: "replay", "re-checked": "re-check", queued: "queue", enriched: "enrich", gave: "give", reviewed: "review", previewed: "preview",
  counted: "count", collected: "collect", signed: "sign", synced: "sync", paused: "pause", resumed: "resume", passed: "pass", reset: "reset", renamed: "rename",
};

/** "Changed lead status to Qualified" -> "Could not change lead status to Qualified"; a label that starts otherwise -> "Failed: <label>". */
export function failedLabel(label: string): string {
  const m = /^(\S+)(\s[\s\S]*)?$/.exec(label.trim());
  const verb = m ? FAILED_VERBS[m[1]!.toLowerCase()] : undefined;
  return verb ? `Could not ${verb}${m![2] ?? ""}` : `Failed: ${label}`;
}

/** Only the writes (not reads) are logged. */
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** The key of a route in ROUTE_LABELS. */
export const routeKey = (method: string, url: string) => `${method} ${url}`;

// ---------------------------------------------------------------- who
interface Who { actorType: ActorType; actorId: string; actorName: string | null; role: string | null }

function whoOf(req: FastifyRequest): Who | null {
  if (req.apiKey) {
    // A wrong key (no id) never signed in: that is in the API log, not here.
    if (!req.apiKey.id || !req.user) return null;
    const name = req.user.name?.replace(/^API:\s*/, "") || req.apiKey.prefix || null;
    return { actorType: "api_key", actorId: req.apiKey.id, actorName: name, role: req.user.role };
  }
  const u = req.user;
  if (!u) return null;
  return { actorType: "user", actorId: u.email ?? u.id, actorName: u.name ?? null, role: u.role };
}

const bodyOf = (req: FastifyRequest): Record<string, unknown> => (req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {});

/** onResponse hook for the /api scope: one row per write by a person or API key, plus "Opened Sales OS" when someone comes back. */
export function activityHook(deps: ActivityDeps) {
  /** When each person's last request was (this process). */
  const seen = new Map<string, number>();

  async function sessionStart(who: Who, now: number): Promise<void> {
    const prev = seen.get(who.actorId);
    seen.set(who.actorId, now); // every request refreshes it, so a tab left open does not log again until 30 idle minutes
    if (seen.size > 5000) for (const k of seen.keys()) { seen.delete(k); if (seen.size <= 4000) break; }
    if (prev !== undefined && now - prev < SESSION_IDLE_MS) return;
    if (prev === undefined) {
      // First time this process sees them: they may have opened Sales OS just before a restart.
      const [start, end] = await Promise.all([deps.stores.activity?.lastAt(who.actorId, "session.start"), deps.stores.activity?.lastAt(who.actorId, "session.end")]);
      if (start && now - Date.parse(start) < SESSION_IDLE_MS && !(end && end > start)) return; // opened recently and not signed out since
    }
    await logActivity(deps, { ...who, action: "session.start", label: "Opened Sales OS" });
  }

  return async function activityOnResponse(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    if (!deps.stores.activity) return;
    const who = whoOf(req);
    if (!who) return;
    const now = deps.clock.now().getTime();
    const url = req.routeOptions.url ?? null;
    const isWrite = !READ_METHODS.has(req.method);
    // Fire and forget: the response has gone; nothing here may delay it or throw.
    const work: Promise<void>[] = [];
    if (who.actorType === "user") work.push(sessionStart(who, now).catch((err) => deps.log.warn({ err: err instanceof Error ? err.message : String(err) }, "activity: session start not logged")));
    if (isWrite && url) work.push(logWrite(deps, req, reply, who, url).catch((err) => deps.log.warn({ err: err instanceof Error ? err.message : String(err) }, "activity: write not logged")));
    if (url === "/api/activity/sign-out") void Promise.all(work).then(() => seen.set(who.actorId, 0)); // signed out: the next request opens a new session
  };
}

const STATUS_WORDS: Record<string, string> = { active: "active", leave: "on leave", meeting: "in a meeting" };

/** The error a failed request answered with (message or code, short). Kept per request until the response hook runs. */
const errorOf = new WeakMap<object, string>();

/** onSend: keeps what a failed request answered ("message", else "error" code) for its activity row; a successful answer is never kept. */
export function captureActivityError(req: FastifyRequest, reply: FastifyReply, payload: unknown): void {
  if (reply.statusCode < 400 || typeof payload !== "string") return;
  try {
    const j = JSON.parse(payload) as { error?: unknown; message?: unknown };
    const text = typeof j.message === "string" && j.message.trim() ? j.message : typeof j.error === "string" ? j.error : "";
    if (text) errorOf.set(req, cut(text.trim(), 120));
  } catch { /* not JSON */ }
}

/** Display names of the people in the allocation rules, by key (best effort: empty when they cannot be read). */
async function repNames(deps: ActivityDeps): Promise<Map<string, string>> {
  try {
    const { loadConfig } = await import("./allocation.js");
    return new Map((await loadConfig(deps as unknown as Deps)).reps.map((r) => [r.key, r.name]));
  } catch { return new Map(); }
}

/** Names of leads from the lead mirror (best effort: one lookup per 50 distinct ids, never throws). */
export async function leadNamesOf(deps: ActivityDeps, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const mirror = deps.stores.leadMirror;
  if (!mirror || !ids.length) return out;
  try {
    for (let i = 0; i < ids.length; i += 50) {
      const part = ids.slice(i, i + 50);
      const r = await mirror.query({ ids: part, limit: part.length });
      for (const l of r.items) {
        const n = [l.firstName, l.lastName].filter(Boolean).join(" ").trim() || l.company;
        if (n) out.set(l.id, n);
      }
    }
  } catch (err) {
    deps.log.warn({ err: err instanceof Error ? err.message : String(err) }, "activity: lead names not filled");
  }
  return out;
}

async function logWrite(deps: ActivityDeps, req: FastifyRequest, reply: FastifyReply, who: Who, url: string): Promise<void> {
  const key = routeKey(req.method, url);
  const def = ROUTE_LABELS[key];
  const body = bodyOf(req);
  const params = (req.params && typeof req.params === "object" ? req.params : {}) as Record<string, string>;
  const dyn = def?.dyn ? safely(() => def.dyn!(body, params)) : undefined;
  const set = req.activity;
  const failed = reply.statusCode >= 400;
  const action = dyn?.action ?? def?.action ?? FALLBACK_ACTION;
  let label = set?.label ?? dyn?.label ?? def?.label ?? `${req.method} ${url}`;
  let recordName: string | null = set?.recordName ?? null;
  // People are named by their display name, not their key.
  if (!set?.label && (action === "allocation.override" || action === "allocation.rep_status")) {
    const names = await repNames(deps);
    if (action === "allocation.override") {
      const k = s(body.rep, 60);
      if (k) label = `Reassigned a lead to ${names.get(k) ?? k}`;
    } else {
      const k = s(params.key, 60), st = s(body.status);
      recordName = names.get(k) ?? null;
      label = `Set ${names.get(k) ?? k} to ${STATUS_WORDS[st] ?? (st || "?")}`;
    }
  }
  if (failed && !set?.label) label = failedLabel(label);
  let details: Record<string, unknown> | null = set?.details !== undefined ? set.details : (Object.keys(body).length ? body : null);
  const error = failed ? errorOf.get(req) : undefined;
  if (error) details = { ...(details ?? {}), error };
  const base: ActivityInput = {
    ...who, action, label,
    recordType: set?.recordType ?? (def?.typeParam ? (params[def.typeParam] ?? null) : (def?.recordType ?? null)),
    recordId: set?.recordId ?? (def?.recordParam ? (params[def.recordParam] ?? null) : null),
    recordName,
    method: req.method, route: url, status: reply.statusCode, ok: !failed, ms: Math.round(reply.elapsedTime), details,
  };
  let rows: ActivityInput[];
  if (set?.records?.length) {
    const seen = new Set<string>();
    rows = [];
    for (const r of set.records) {
      if (seen.has(r.id) || seen.size >= MAX_RECORDS_PER_REQUEST) continue;
      seen.add(r.id);
      rows.push({ ...base, recordType: base.recordType ?? "lead", recordId: r.id, recordName: r.recordName ?? null, label: r.label ?? base.label,
        ok: failed ? false : (r.ok ?? true), ...(r.outcome ? { details: { ...(details ?? {}), outcome: r.outcome } } : {}) });
    }
  } else if (set?.recordIds?.length) {
    rows = [...new Set(set.recordIds)].slice(0, MAX_RECORDS_PER_REQUEST).map((id) => ({ ...base, recordType: base.recordType ?? "lead", recordId: id }));
  } else rows = [base];
  // Lead rows without a name get it from the lead mirror (one lookup per distinct lead).
  const need = [...new Set(rows.filter((r) => r.recordType === "lead" && r.recordId && !r.recordName).map((r) => r.recordId!))];
  if (need.length) {
    const names = await leadNamesOf(deps, need);
    for (const r of rows) if (r.recordType === "lead" && r.recordId && !r.recordName) r.recordName = names.get(r.recordId) ?? null;
  }
  await logActivity(deps, rows);
}

function safely<T>(f: () => T): T | undefined {
  try { return f(); } catch { return undefined; }
}

// ---------------------------------------------------------------- webhooks
const WEBHOOKS: Record<string, { actorId: string; label: string }> = {
  "/webhooks/zoho/:event": { actorId: "zoho", label: "Zoho webhook" },
  "/webhooks/clay": { actorId: "clay", label: "Clay prospects webhook" },
  "/webhooks/clay/enrichment": { actorId: "clay", label: "Clay enrichment webhook" },
  "/webhooks/fireflies": { actorId: "fireflies", label: "Fireflies webhook" },
  "/webhooks/dialer": { actorId: "dialer", label: "Dialer call webhook" },
};

const REJECTED = new Set([401, 403, 404]);

/** onResponse hook for the /webhooks scope: one row per call. No body and no query string (the Zoho token travels in ?token=). */
export function webhookActivityHook(deps: ActivityDeps) {
  return async function webhookOnResponse(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    if (!deps.stores.activity || READ_METHODS.has(req.method)) return;
    const url = req.routeOptions.url;
    if (!url) return; // not one of our webhooks (scanners, typos)
    if (REJECTED.has(reply.statusCode)) return; // a call that was turned away (wrong token, unknown event) is noise, and anyone can send it
    const w = WEBHOOKS[url];
    const event = (req.params as { event?: unknown } | undefined)?.event;
    // Only the events we know: the name comes from the caller's URL.
    const eventName = typeof event === "string" && (ZOHO_WEBHOOK_EVENTS as readonly string[]).includes(event) ? event : undefined;
    void logActivity(deps, {
      actorType: "webhook", actorId: w?.actorId ?? (url.split("/")[2] ?? "unknown"), actorName: w?.actorId ?? null,
      action: `webhook.${w?.actorId ?? "other"}${url.endsWith("/enrichment") ? ".enrichment" : ""}`,
      label: (w?.label ?? `Webhook ${url}`) + (eventName ? ` (${eventName})` : ""),
      method: req.method, route: url, status: reply.statusCode, ok: reply.statusCode < 400, ms: Math.round(reply.elapsedTime),
      ...(eventName ? { details: { event: eventName } } : {}),
    });
  };
}

// ---------------------------------------------------------------- allocation rules: what a save changed
interface CfgRep { key: string; name?: string; email?: string; zohoUserId?: string; status?: string; limits?: Record<string, number>; dailyCap?: number; crmLeadsOnly?: boolean }
interface CfgRow { id: string; label?: string; tiers?: string[]; types?: string[]; reps?: string[]; firstCallMin?: number; reassignMin?: number; roundRobin?: boolean; fewestThisMonth?: boolean; noReassign?: boolean; keepCrmOwner?: boolean; overflow?: string[] }
interface Cfg { enabled?: boolean; reps?: CfgRep[]; rows?: CfgRow[]; workHours?: unknown; standIns?: Record<string, { to?: string[]; from?: string }>; oldLeads?: Record<string, unknown> }

const show = (v: unknown): string => (v === undefined || v === null || v === "" ? "none" : Array.isArray(v) ? (v.length ? v.join(", ") : "none") : typeof v === "object" ? cut(JSON.stringify(v), 80) : String(v));
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** The changes between the stored allocation rules and the ones being saved, in plain words (at most 30). */
export function allocationConfigChanges(before: unknown, after: unknown): string[] {
  const out: string[] = [];
  try {
    const a = (before ?? {}) as Cfg, b = (after ?? {}) as Cfg;
    if ((a.enabled !== false) !== (b.enabled !== false)) out.push(b.enabled !== false ? "Allocation switched on" : "Allocation switched off");
    const aReps = new Map((a.reps ?? []).map((r) => [r.key, r])), bReps = new Map((b.reps ?? []).map((r) => [r.key, r]));
    for (const [k, r] of bReps) {
      const o = aReps.get(k), n = r.name || k;
      if (!o) { out.push(`Added person ${n}`); continue; }
      if (o.name !== r.name) out.push(`${n}: name ${show(o.name)} -> ${show(r.name)}`);
      if (o.email !== r.email) out.push(`${n}: email ${show(o.email)} -> ${show(r.email)}`);
      if (o.status !== r.status) out.push(`${n}: status ${show(o.status)} -> ${show(r.status)}`);
      if (!!o.crmLeadsOnly !== !!r.crmLeadsOnly) out.push(`${n}: ${r.crmLeadsOnly ? "gets only the new leads Zoho gives them" : "gets new leads from the rows again"}`);
      if ((o.dailyCap ?? 0) !== (r.dailyCap ?? 0)) out.push(`${n}: daily cap ${show(o.dailyCap ?? 0)} -> ${show(r.dailyCap ?? 0)}`);
      for (const t of new Set([...Object.keys(o.limits ?? {}), ...Object.keys(r.limits ?? {})])) {
        if ((o.limits?.[t] ?? 0) !== (r.limits?.[t] ?? 0)) out.push(`${n}: limit ${t} ${show(o.limits?.[t] ?? 0)} -> ${show(r.limits?.[t] ?? 0)}`);
      }
    }
    for (const [k, r] of aReps) if (!bReps.has(k)) out.push(`Removed person ${r.name || k}`);
    const aRows = new Map((a.rows ?? []).map((r) => [r.id, r])), bRows = new Map((b.rows ?? []).map((r) => [r.id, r]));
    for (const [id, r] of bRows) {
      const o = aRows.get(id), n = r.label || id;
      if (!o) { out.push(`Added row ${n}`); continue; }
      if (o.label !== r.label) out.push(`Row ${show(o.label)}: renamed to ${show(r.label)}`);
      if (!same(o.reps, r.reps)) out.push(`${n}: people ${show(o.reps)} -> ${show(r.reps)}`);
      if (!same(o.overflow, r.overflow)) out.push(`${n}: overflow ${show(o.overflow)} -> ${show(r.overflow)}`);
      if (!same(o.tiers, r.tiers)) out.push(`${n}: tiers ${show(o.tiers)} -> ${show(r.tiers)}`);
      if (!same(o.types, r.types)) out.push(`${n}: lead types ${show(o.types)} -> ${show(r.types)}`);
      if (o.firstCallMin !== r.firstCallMin) out.push(`${n}: first call ${show(o.firstCallMin)} -> ${show(r.firstCallMin)} min`);
      if (o.reassignMin !== r.reassignMin) out.push(`${n}: move on ${show(o.reassignMin)} -> ${show(r.reassignMin)} min`);
      if (!!o.roundRobin !== !!r.roundRobin) out.push(`${n}: equal turns ${r.roundRobin ? "on" : "off"}`);
      if (!!o.fewestThisMonth !== !!r.fewestThisMonth) out.push(`${n}: fewest this month ${r.fewestThisMonth ? "on" : "off"}`);
      if (!!o.noReassign !== !!r.noReassign) out.push(`${n}: ${r.noReassign ? "leads never move to the next person" : "leads move to the next person again"}`);
      if (!!o.keepCrmOwner !== !!r.keepCrmOwner) out.push(`${n}: ${r.keepCrmOwner ? "new leads stay with their Zoho owner" : "new leads no longer stay with their Zoho owner"}`);
    }
    for (const [id, r] of aRows) if (!bRows.has(id)) out.push(`Removed row ${r.label || id}`);
    for (const k of new Set([...Object.keys(a.standIns ?? {}), ...Object.keys(b.standIns ?? {})])) {
      const o = a.standIns?.[k], n = b.standIns?.[k], nm = (x: string) => bReps.get(x)?.name ?? x;
      if (!same(o, n)) out.push(n ? `${nm(k)}: new leads go to ${(n.to ?? []).map(nm).join(", ")} from ${show(n.from)}` : `${nm(k)}: no stand-in any more`);
    }
    if (!same(a.workHours, b.workHours)) out.push(`Work hours ${show(a.workHours)} -> ${show(b.workHours)}`);
    const ao = a.oldLeads ?? {}, bo = b.oldLeads ?? {};
    for (const k of new Set([...Object.keys(ao), ...Object.keys(bo)])) {
      if (!same(ao[k], bo[k])) out.push(`Old leads: ${k} ${show(ao[k])} -> ${show(bo[k])}`);
    }
  } catch { /* a malformed body is refused by the route; the log just has no diff */ }
  return out.slice(0, 30).map((x) => cut(x, 160));
}
