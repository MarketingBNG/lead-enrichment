/**
 * Zoho leads (read-only) with Sales OS enrichment.
 *   GET  /api/leads?search=&status=&enriched=yes|no&gate=&tier=&service=&source=&followup=due&cursor=   salesperson: own leads only
 *        rows carry `form` (parsed Zoho form answers), `referralPartner` and `followUp` ({calls, lastCallAt, due})
 *   GET  /api/leads/:id                                         lead + merged profile (provenance) + history
 *   POST /api/leads/:id/research {force?, includeExcluded?}     research first (Claude + web search), then the gate; force: manager/ops only
 *   POST /api/leads/:id/enrich {force?, includeExcluded?, override?}
 *        queue on_demand (per-user daily cap). With the gate on: 409 research_required / gate_hold unless override
 *        ("Enrich anyway", any role, audited). force/includeExcluded: manager/ops only
 *   POST /api/leads/:id/contacts/reveal {apolloId?|linkedinUrl?|name?}  Apollo People Enrichment for one decision maker
 *        (1 Apollo credit, on-demand cap; 429 when capped). Stored in Sales OS, audited.
 *   POST /api/leads/:id/research/:rid/feedback {part, verdict: correct|wrong|null, note?}  accuracy tracking
 *   GET  /api/leads/by-phone?phone=                             leads with this phone (last 10 digits), for a dialer: id, owner, tier,
 *        research summary, allocation. Salesperson: own or allocated leads only. Needs the lead mirror.
 *   GET  /api/enrichment/usage                                  today's credits, caps, queue counts, research + gate
 */
import { latestAudit } from "../../research/audit.js";
import type { FastifyInstance } from "fastify";
import type { RouteCtx } from "../types.js";
import type { LeadCreate, LeadMirrorQuery, ListLeadsOptions, ListLeadsResult, ListedLead } from "../../ports/index.js";
import { mirrorList, mirrorReady } from "../../services/lead-mirror.js";
import { LeadStatusError, localStatusOf, setLeadStatus } from "../../services/lead-status.js";
import { searchWords } from "../../store/lead-mirror-shared.js";
import { HttpError } from "../types.js";
import type { CrmUser } from "../../schemas/canonical.js";
import { removedUsers, resolveRole } from "../auth.js";
import { closedInCrm, loadAll as loadAllocations, loadConfig as loadAllocConfig } from "../../services/allocation.js";
import { assignedLeadIds, auditSource, isSalesperson, loadOwnedRecord, ownerKey, user } from "./access.js";
import { leadInScope, scopeOf, type Scope } from "../../services/dept-scope.js";
import { activeEnrichers, enqueueEnrichment, isExcluded, utcDay } from "../../enrichment/orchestrator.js";
import { getEnrichedProfile, hasContact } from "../../enrichment/profile.js";
import { FEEDBACK_PARTS, type EnrichmentRecord, type FeedbackPart, type ResearchRecord } from "../../ports/index.js";
import type { CallLogEntry } from "../../ports/index.js";
import { revealContact, revealedContacts } from "../../research/contacts.js";
import { classifyTitle, companyDomainOf, decideGate, isOffService, isReferralPartner, tierOfPriority, triage } from "../../core/gate.js";
import type { AppConfig } from "../../config/schema.js";
import { freeFactsNote, loadFreeFacts, withFreeFacts, type FreeFacts } from "../../services/free-facts.js";
import { findRelatedLeads } from "../../services/related-leads.js";
import { getResearchPause } from "../../research/pause.js";
import { latestIso } from "../../core/stale.js";
import { mergeContactTimes } from "../../jobs/index.js";
import { actionStatuses, bookedOnlyStatuses, contactActivityAt, needsAction } from "../../core/needs-action.js";
import { bookedState, neverReallyCalled, ownCalls } from "../../core/booked-call.js";
import { followUpDue, parseLeadForm, type LeadForm } from "../../core/lead-form.js";
import { evaluateLead, monthRange, researchAvailable, researchUsedThisMonth } from "../../research/orchestrator.js";
import { statusGroup } from "../../core/status-groups.js";

const PAGE = 50;
/** Bulk research / enrich: most leads per request, and how many run at once. */
const BULK_MAX = 50;
const BULK_CONCURRENCY = 3;
/** Tab counts are a full scan: reuse a result for the same filters for this long. */
const COUNT_TTL_MS = 60_000;
const actionCaches = new WeakMap<object, Map<string, { at: number; items: Array<{ id: string; at: number; rank: number; same: number }> }>>();
const countCaches = new WeakMap<object, Map<string, { at: number; value: { counts: Record<string, number>; capped: boolean } }>>();
/** Ready leads older than this (days since added to Zoho) move to the Stale tab. */
export const STALE_DAYS = 30;
/**
 * "Follow-up due" on a lead row. Closed leads (Dead, Lost, converted...) never. A lead in Zoho status Follow-up: the same rule as Needs
 * action (its earliest open Zoho task is due today or earlier; with no open task, 7 days without contact). Any other open lead: one or
 * more calls made, none for 7 days and none booked (call history).
 */
function followUpIsDueFor(l: { rawStatus?: string; legacyStatus?: string }, closed: boolean, action: { kind: string; cold?: true } | null, calls: string[], booked: boolean, now: Date): boolean {
  if (closed || action?.cold) return false; // cold: in the Cold backlog, not due
  if (statusGroup(l.rawStatus ?? l.legacyStatus) === "followup") return action?.kind === "followup" || action?.kind === "booked_call";
  // Still Untouched in Zoho: the next step is a first call, or (when called) updating the status; never "follow-up due".
  if (statusGroup(l.rawStatus ?? l.legacyStatus) === "untouched") return false;
  if (action?.kind === "booked_call") return true;
  return !booked && followUpDue(calls, now);
}

/** Zoho record ids grow with creation time: sorting them newest-first gives "newest lead first" without reading Zoho. */
const newestFirst = (ids: string[]) => /^\d+$/.test(ids[0] ?? "") ? [...ids].sort((a, b) => (BigInt(b) > BigInt(a) ? 1 : BigInt(b) < BigInt(a) ? -1 : 0)) : ids;
/** With a Sales-OS-side filter on, read at most this many Zoho pages (200 leads each) per request. */
const MAX_SCAN = 10;
/** Tab counts read at most this many Zoho pages of 200 (10,000 leads); beyond that the counts are marked as capped. */
const COUNT_MAX_PAGES = 50;
/** Lead mirror: leads read per query while counting / scanning (a few thousand rows per Postgres query). */
const MIRROR_COUNT_CHUNK = 5000;
const MIRROR_SCAN_CHUNK = 1000;
/** With the follow-up filter every lead needs a Zoho Calls read, so counting and scanning stay capped (as with live Zoho reads). */
const FOLLOWUP_CHUNK = 1000;
/** Same as the live-Zoho path: ids per query when a gate / tier list is answered from Sales OS first (Zoho takes 50; the mirror many more). */
const MIRROR_IDS_CHUNK = 200;
/** What the tab rules read when the lead form is not needed (no service / source filter). */
const NO_FORM: LeadForm = { services: [], source: "unknown", spam: false, individual: false };
const lastDone = (h: EnrichmentRecord[]) => h.find(hasContact);
/** The row that decides the lead's state: the newest finished one. A re-research that is running or failed does not hide it. */
export const effectiveRow = (rows: ResearchRecord[] = []) => rows.find((x) => x.status !== "requested" && x.status !== "failed" && x.gate) ?? rows[0];
/** Never-researched lead: the same free form-only tier the gate would give (no AI, nothing stored), so every lead shows A/B/C. */
function formOnlyTier(lead0: ListedLead | undefined, cfg: AppConfig | undefined, facts?: FreeFacts) {
  if (!lead0 || !cfg) return null;
  try {
    // Apollo's / Clay's free facts fill a blank title or company, so a founder with an empty Zoho title is not tiered as "unknown".
    const lead = withFreeFacts(lead0, facts);
    const g = decideGate({ lead, tier0: triage(lead, cfg), cfg, now: new Date() });
    const note = freeFactsNote(facts);
    // Senior title AND a real company, both from the free search: better than an unknown lead even before research (provisional Tier B).
    if (g.priority === "P3" && facts?.title && (facts.org || facts.clay) && classifyTitle(facts.title, cfg.icp.decisionMaker) === "decision_maker") {
      return { priority: "P2", tierReason: `Provisional Tier B (not researched yet): senior title and a real company found by free search · ${note}` };
    }
    return g.priority ? { priority: g.priority, tierReason: `Form-only tier (not researched yet)${g.tierReason ? `: ${g.tierReason}` : ""}${note ? ` · ${note}` : ""}` } : null;
  } catch { return null; }
}
function researchSummary(rows: ResearchRecord[] = [], company?: string | null, lead?: ListedLead, cfg?: AppConfig, facts?: FreeFacts) {
  const r = effectiveRow(rows);
  const guess = r ? null : formOnlyTier(lead, cfg, facts);
  const latest = rows[0];
  const done = rows.find((x) => x.status === "done");
  const d = done?.data;
  return {
    /** A newer research is running / failed while this row still stands. */
    rerunning: !!latest && latest !== r && latest.status === "requested",
    lastRunFailed: !!latest && latest !== r && latest.status === "failed",
    triggers: [...new Set((d?.triggers ?? []).map((t) => t.type))],
    noFinanceHead: d?.financeTeam?.hasFinanceHead === "no",
    decisionMakers: (d?.decisionMakers ?? []).filter((c) => c.decisionMaker === "yes" || c.decisionMaker === "likely").length,
    status: r?.status ?? "none",
    gate: r?.gate?.outcome ?? null,
    preScore: r?.gate?.preScore ?? null,
    priority: r?.gate?.priority ?? guess?.priority ?? null,
    tierReason: r?.gate?.tierReason ?? guess?.tierReason ?? null,
    formOnly: r?.status === "skipped",
    individual: !!r?.gate?.matchedSignals?.includes("individual_track"),
    dm: r?.gate?.dm ?? null,
    reasons: r?.gate?.reasons ?? [],
    /** Incorporation-track pass where research doubts the company. */
    companyDoubt: !!r?.gate?.matchedSignals?.some((x) => x === "website_not_live" || x === "company_mismatch"),
    reviewed: r?.gate?.review?.decision ?? null,
    reviewedBy: r?.gate?.review?.by ?? null,
    heldFor: r?.gate?.review?.heldFor ?? [],
    researchedAt: r?.completedAt ?? null,
  };
}
/** Raw LLM payloads stay out of history rows. */
const slimResearch = ({ data: _d, ...r }: ResearchRecord) => r;

/** Zoho call times already read, with the state of the lead's calls in the copy at that time. Leads without that state (not in the copy yet) are kept 5 minutes. */
const CALLS_KEPT_MS = 5 * 60_000;
const knownCalls = new WeakMap<object, Map<string, { state: string | null; at: number; times: string[] }>>();

export function registerLeads(api: FastifyInstance, ctx: RouteCtx): void {
  const { deps } = ctx;
  /** The job title (enrichment first, else Zoho) classified by the gate's own title rules, for the Why card when research left the role open. */
  const titleRole = (title: string | undefined | null) => (title?.trim() ? { title: title.trim(), dm: classifyTitle(title, deps.config.icp.decisionMaker) } : null);

  // Zoho user id -> name for the Owner column (Zoho users list, cached 10 minutes).
  let owners: { at: number; map: Map<string, string>; bd: Set<string> } | null = null;
  const loadOwners = async () => {
    if (!owners || Date.now() - owners.at > 600_000) {
      let users: CrmUser[];
      try { users = await deps.crm.listUsers(); } catch (err) {
        deps.log.warn({ event: "zoho_users_failed", err: err instanceof Error ? err.message : String(err) }, "Zoho users read failed; not caching");
        // Stale names beat none; with nothing cached, return an uncached empty result so the next request retries.
        return owners ?? { at: 0, map: new Map<string, string>(), bd: new Set<string>() };
      }
      const profiles = deps.config.enrichment.ownerFilterProfiles;
      // Business development team only; users without a profile (non-Zoho CRM) are kept.
      const bd = new Set(users.filter((u) => !profiles.length || !u.profile || profiles.includes(u.profile)).map((u) => u.id));
      owners = { at: Date.now(), map: new Map(users.map((u) => [u.id, u.name || u.email])), bd };
    }
    return owners;
  };
  const ownerNames = async () => (await loadOwners()).map;
  let allNames: { at: number; map: Map<string, string> } | null = null;
  const allUserNames = async (): Promise<Map<string, string>> => {
    if (!deps.crm.userNamesAll) return new Map();
    if (!allNames || Date.now() - allNames.at > 600_000) {
      try { allNames = { at: Date.now(), map: await deps.crm.userNamesAll() }; } catch { return allNames?.map ?? new Map(); }
    }
    return allNames.map;
  };
  // Owner filter = the app's own sales team: people in Users with the salesperson or manager role (not removed), matched
  // to their Zoho user by email. Without a role store (dev/tests) it falls back to the Zoho business development team.
  /**
   * Every Zoho Lead Status (the Zoho picklist, read once an hour, plus any status found on copied leads that is not in it) and every
   * Lead Source that leads actually have (from the copy, most leads first, with counts; picklist values no lead uses are left out),
   * so the Leads filters can offer all of them. Without the copy, the Zoho picklist sources.
   */
  let picklists: { at: number; data: { statuses: string[]; sources: string[] } } | null = null;
  let optionsCache: { at: number; data: unknown } | null = null;
  api.get("/leads/options", async () => {
    const now = Date.now();
    if (optionsCache && now - optionsCache.at < 60_000) return optionsCache.data;
    if (!picklists || now - picklists.at > 3_600_000) {
      const fromZoho = await deps.crm.leadPicklists?.().catch(() => null) ?? null;
      if (fromZoho || !picklists) picklists = { at: fromZoho ? now : now - 3_000_000, data: fromZoho ?? { statuses: [], sources: [] } };
    }
    const seen = (await deps.stores.leadMirror?.statusOwnerCounts().catch(() => []) ?? []).map((r) => r.status).filter((s): s is string => !!s);
    const statuses = [...picklists.data.statuses, ...[...new Set(seen)].filter((s) => !picklists!.data.statuses.includes(s)).sort()];
    const counted = await deps.stores.leadMirror?.sourceCounts().catch(() => null) ?? null;
    if (!counted?.length) return { statuses, sources: picklists.data.sources, sourceCounts: {} };
    const sourceCounts: Record<string, number> = {};
    for (const r of counted) sourceCounts[r.source ?? "-"] = (sourceCounts[r.source ?? "-"] ?? 0) + r.n;
    const sources = Object.keys(sourceCounts).filter((s) => s !== "-").sort((a, b) => sourceCounts[b]! - sourceCounts[a]! || a.localeCompare(b));
    const data = { statuses, sources, sourceCounts };
    optionsCache = { at: now, data };
    return data;
  });

  api.get("/leads/owners", async (req) => {
    const { map, bd } = await loadOwners();
    // Managers and admins see every lead, so they can filter by every Zoho owner who has leads (named from the Zoho users list).
    const mirror = deps.stores.leadMirror;
    // A department manager can filter only by owners in the department (every path below, the fallbacks included).
    const scope: Scope = isSalesperson(req) ? { all: true } : await scopeOf(deps, req);
    const inDept = (id: string) => scope.all || scope.ownerIds.has(id);
    if (!isSalesperson(req) && mirror) {
      const ids = new Set((await mirror.statusOwnerCounts().catch(() => [])).map((r) => r.ownerId).filter((v): v is string => !!v && inDept(v)));
      if (ids.size) {
        // Owners of older leads may be disabled or deleted in Zoho: name them from the all-users list (cached 10 minutes).
        const missing = [...ids].some((id) => !map.has(id));
        const all = missing ? await allUserNames() : new Map<string, string>();
        const name = (id: string) => map.get(id) || (all.get(id) ? `${all.get(id)} (former)` : `Unknown owner ·${id.slice(-4)}`);
        return [...ids].map((id) => ({ id, name: name(id) })).sort((a, b) => a.name.localeCompare(b.name));
      }
    }
    const roleStore = deps.stores.roles;
    if (!roleStore) return [...map.entries()].filter(([id]) => bd.has(id) && inDept(id)).map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
    const [seen, roles, removed, zoho] = await Promise.all([roleStore.listSeen(), roleStore.listRoles(), removedUsers(deps), deps.crm.listUsers().catch(() => [])]);
    const zohoByEmail = new Map(zoho.filter((u) => u.active !== false && u.email).map((u) => [u.email!.trim().toLowerCase(), u]));
    const out = new Map<string, string>();
    for (const email of new Set([...seen.map((s) => s.email), ...roles.map((r) => r.email)])) {
      if (removed.has(email)) continue;
      const { role } = await resolveRole(deps, email);
      if (role !== "salesperson" && role !== "manager") continue;
      const z = zohoByEmail.get(email);
      if (z && inDept(z.id)) out.set(z.id, z.name || seen.find((s) => s.email === email)?.name || email);
    }
    return [...out.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
  });

  /** "Enrich anyway" (also used by bulk enrich): audited, because it spends credits on a lead the gate did not pass. */
  const auditOverride = async (leadId: string, actorId: string, gate: { outcome: string; reasons: string[] } | undefined, source: "api" | "console") => {
    const held = gate?.reasons.length ? " (held: " + gate.reasons.join(", ") + ")" : "";
    await deps.stores.audit.append({
      record: { type: "lead", id: leadId }, action: "enrichment.override",
      fields: { gate: { before: gate?.outcome ?? "none" } }, source, workflowVersion: deps.env.WORKFLOW_VERSION,
      actorType: "human", actorId, reason: "Enrich anyway" + held,
    });
  };

  /**
   * Leads with this phone number (last 10 digits, any format: +91 98…, 098…), for the UIC Dialer and other apps that know only the number.
   * Open leads first, then newest. A salesperson sees only leads they own or that Sales OS allocated to them.
   */
  api.get<{ Querystring: { phone?: string } }>("/leads/by-phone", async (req) => {
    const digits = String(req.query.phone ?? "").replace(/\D/g, "");
    if (digits.length < 10) throw new HttpError(400, "invalid_phone", { message: "phone needs at least 10 digits" });
    const mirror = deps.stores.leadMirror;
    if (!mirror) throw new HttpError(501, "lead_mirror_off", { message: "Phone lookup needs the local copy of the Zoho leads (lead mirror)" });
    let found = await mirror.byPhoneDigits([digits]);
    if (isSalesperson(req)) {
      const mine = ownerKey(user(req));
      const assigned = new Set(await assignedLeadIds(deps, req));
      found = found.filter((l) => l.ownerId === mine || assigned.has(l.id));
    } else {
      const scope = await scopeOf(deps, req);
      if (!scope.all) { const allocs = await loadAllocations(deps); found = found.filter((l) => leadInScope(scope, l.ownerId, allocs[l.id])); }
    }
    const ids = found.map((l) => l.id);
    const [allocs, cfg, rhist, facts, names] = await Promise.all([
      loadAllocations(deps), loadAllocConfig(deps), deps.stores.research.forLeads(ids), loadFreeFacts(deps), ownerNames()]);
    const repName = (key: string | null) => (key ? cfg.reps.find((r) => r.key === key)?.name ?? key : null);
    const leads = found.map((l) => {
      const research = researchSummary(rhist[l.id], l.company, l, deps.config, facts[l.id]);
      const a = allocs[l.id];
      const made = a ? (neverReallyCalled(a, l) ? [] : a.calls) : [];
      return {
        id: l.id, name: [l.firstName, l.lastName].filter(Boolean).join(" ") || null, company: l.company || null,
        email: l.email ?? null, phone: l.phone ?? null, status: l.rawStatus ?? null, converted: !!l.converted, createdAt: l.createdAt ?? null,
        ownerId: l.ownerId ?? null, ownerName: l.ownerId ? names.get(l.ownerId) ?? null : null,
        tier: tierOfPriority(research.priority), research,
        allocation: a ? {
          rep: a.rep, repName: repName(a.rep), assignedAt: a.assignedAt, closed: !!a.closed, outcome: a.outcome ?? null,
          callbackAt: a.callbackAt ?? null, outcomePending: !!a.outcomePending, calls: made.length, lastCallAt: made[made.length - 1]?.at ?? null,
        } : null,
      };
    });
    // Open first (not converted, allocation not closed); byPhoneDigits already returns newest first, and sort is stable.
    const open = (x: (typeof leads)[number]) => (x.converted ? 2 : x.allocation?.closed ? 1 : 0);
    leads.sort((x, y) => open(x) - open(y));
    return { phone: digits.slice(-10), leads };
  });

  /** Research or enrich up to 50 chosen leads (managers and admins), whatever their Zoho status. Both spend credits. */
  api.post<{ Body: { ids?: unknown; action?: unknown; overrideCap?: unknown } | undefined }>("/leads/bulk", async (req) => {
    if (isSalesperson(req)) throw new HttpError(403, "forbidden", { message: "Bulk actions are for managers and admins only" });
    const action = req.body?.action;
    if (action !== "research" && action !== "enrich") throw new HttpError(400, "invalid", { message: "action must be research or enrich" });
    const raw = req.body?.ids;
    if (!Array.isArray(raw) || raw.length === 0 || raw.some((x) => typeof x !== "string" || !x.trim() || x.length > 100)) throw new HttpError(400, "invalid", { message: "Pick at least one lead" });
    const ids = [...new Set((raw as string[]).map((x) => x.trim()))];
    if (ids.length > BULK_MAX) throw new HttpError(400, "too_many", { message: `Pick at most ${BULK_MAX} leads at a time` });
    const bulkScope = await scopeOf(deps, req);
    if (!bulkScope.all) {
      const allocs = await loadAllocations(deps);
      const owners = await Promise.all(ids.map((id) => deps.crm.getLead(id).then((l) => l?.ownerId).catch(() => undefined)));
      if (ids.some((id, i) => !leadInScope(bulkScope, owners[i], allocs[id]))) throw new HttpError(403, "forbidden", { message: `Some of these leads are not in your department (${bulkScope.departmentName}).` });
    }
    const by = user(req).id;
    // Admins only: research past the daily on-demand limit (e.g. re-running leads that failed while the API had no credit).
    const overrideCap = req.body?.overrideCap === true;
    if (overrideCap && user(req).role !== "ops_admin") throw new HttpError(403, "forbidden", { message: "Only admins can go past the daily limit" });
    const actDetails = { action, count: ids.length, ...(overrideCap ? { overrideCap: true } : {}) };
    req.activity = { details: actDetails, recordIds: ids }; // activity log: one row per lead
    type Outcome = "queued" | "done" | "already_done" | "capped" | "paused" | "skipped" | "not_found" | "failed";
    const one = async (id: string): Promise<Outcome> => {
      const lead = await deps.crm.getLead(id);
      if (!lead) return "not_found";
      if (action === "research") {
        const r = await evaluateLead(deps, id, { reason: "on_demand", requestedBy: by, includeExcluded: true, lead: lead as never, ...(overrideCap ? { dailyCapOverride: 10_000 } : {}) });
        return r.status === "queued" ? "queued" : r.status === "held" || r.status === "passed" ? "done" : r.status === "skipped_recent" || r.status === "already_requested" ? "already_done"
          : r.status === "research_capped" ? (r.paused ? "paused" : "capped") : r.status === "not_found" ? "not_found" : "skipped";
      }
      const gate = deps.config.enrichment.gate.enabled ? effectiveRow(await deps.stores.research.forLead(id, 20))?.gate : undefined;
      // Leads of the manager's choosing: any Zoho status (e.g. Semi-Qualified). Recently enriched leads are still not paid for twice.
      const r = await enqueueEnrichment(deps, id, { reason: "on_demand", requestedBy: by, includeExcluded: true, lead: lead as never });
      // Audit an override only if it really queued, and only if the gate had not passed.
      if (r.status === "queued" && deps.config.enrichment.gate.enabled && gate?.outcome !== "pass") await auditOverride(id, by, gate, auditSource(req));
      return r.status === "queued" ? "queued" : r.status === "skipped_recent" || r.status === "already_requested" || r.status === "too_soon" ? "already_done"
        : r.status === "capped" || r.status === "user_capped" ? "capped" : r.status === "not_found" ? "not_found" : "skipped";
    };
    // A few at a time: each one may call the LLM or write the audit log.
    const results: Array<{ id: string; status: Outcome }> = new Array(ids.length);
    let nextIdx = 0;
    await Promise.all(Array.from({ length: Math.min(BULK_CONCURRENCY, ids.length) }, async () => {
      while (nextIdx < ids.length) {
        const i = nextIdx++;
        const id = ids[i]!;
        results[i] = { id, status: await one(id).catch((err) => { deps.log.warn({ err: err instanceof Error ? err.message : String(err), leadId: id, action }, "bulk lead action failed"); return "failed" as const; }) };
      }
    }));
    const counts: Record<Outcome, number> = { queued: 0, done: 0, already_done: 0, capped: 0, paused: 0, skipped: 0, not_found: 0, failed: 0 };
    for (const r of results) counts[r.status]++;
    // Activity log: each lead's row says what happened to that lead.
    const R = action === "research";
    const words: Record<Outcome, { label: string; ok: boolean }> = {
      queued: { label: R ? "Queued research on a lead" : "Queued enrichment of a lead", ok: true },
      done: { label: R ? "Researched a lead" : "Enriched a lead", ok: true },
      already_done: { label: R ? "Research already done recently" : "Enrichment already done recently", ok: true },
      capped: { label: R ? "Research not started: daily limit reached" : "Enrichment not started: daily limit reached", ok: false },
      paused: { label: "Research not started: paused by a manager", ok: false },
      not_found: { label: R ? "Research not started: lead not found" : "Enrichment not started: lead not found", ok: false },
      skipped: { label: R ? "Research skipped" : "Enrichment skipped", ok: false },
      failed: { label: R ? "Research failed" : "Enrichment failed", ok: false },
    };
    req.activity = { details: actDetails, records: results.map((r) => ({ id: r.id, ...words[r.status], outcome: r.status })) };
    return { action, total: ids.length, counts, results };
  });

  api.get<{ Querystring: { search?: string; status?: string; enriched?: string; gate?: string; tier?: string; cursor?: string; from?: string; to?: string; owner?: string; service?: string; source?: string; zsource?: string; followup?: string; called?: string; open?: string; counts?: string; sort?: string } }>("/leads", async (req) => {
    const q = req.query;
    const day = /^\d{4}-\d{2}-\d{2}$/;
    // Dates are Zoho's Created_Time, as calendar days in India time (IST).
    // An impossible date (month 13, day 32) is ignored instead of crashing with a 500.
    const dayIst = (s: string | undefined, shiftMs: number) => {
      const t = s && day.test(s) ? Date.parse(`${s}T00:00:00+05:30`) : NaN;
      return Number.isFinite(t) ? new Date(t + shiftMs).toISOString() : undefined;
    };
    const from = dayIst(q.from, -1000);
    const to = dayIst(q.to, 86_400_000);
    // Lead mirror (local copy of the Zoho leads) when its first full load is done and it is fresh; else Zoho live, as before.
    const useMirror = await mirrorReady(deps);
    const scope = isSalesperson(req) ? ({ all: true } as const) : await scopeOf(deps, req);
    const base = {
      ...(q.search ? { search: String(q.search).slice(0, 100) } : {}),
      ...(q.status ? { status: String(q.status) } : {}),
      ...(q.zsource ? { leadSource: String(q.zsource).slice(0, 200) } : {}),
      ...(isSalesperson(req) ? { ownerId: ownerKey(user(req)) }
        // Department manager: only owners in the department; an ?owner= outside it matches nothing.
        : !scope.all ? { ownerIds: q.owner ? (scope.ownerIds.has(String(q.owner)) ? [String(q.owner)] : []) : [...scope.ownerIds] }
        : q.owner ? { ownerId: String(q.owner) } : {}),
      ...(from ? { createdAfter: from } : {}),
      ...(to ? { createdBefore: to } : {}),
      // The mirror also holds converted leads (for the sales report); the Leads page hides them, like live Zoho does.
      ...(useMirror ? { excludeConverted: true } : {}),
      // open=1 (Manager tiles, owner workload): also hide Dead / Lost / Junk leads, the same "open" rule as those numbers.
      ...(useMirror && q.open === "1" ? { excludeStatuses: deps.config.enrichment.excludedStatuses } : {}),
      order: (q.sort === "oldest" ? "created_asc" : "created_desc") as "created_desc" | "created_asc",
    };
    // The local overlay patches are read once per request and applied to every chunk read from the copy.
    const patches = useMirror ? await deps.crm.leadPatchSnapshot?.() : undefined;
    const listOwned = (o: LeadMirrorQuery): Promise<ListLeadsResult> => (useMirror ? mirrorList(deps, o, patches) : deps.crm.listLeads(o as ListLeadsOptions));
    // A rep also sees leads Sales OS assigned to them while Zoho still names another owner (the same leads My calls shows).
    // A department manager also sees leads Sales OS allocated to people in the department while Zoho names someone outside it.
    const scopedAlloc = !scope.all && !q.owner;
    const assignedExtra: ListedLead[] = isSalesperson(req) || scopedAlloc ? await (async () => {
      const ids = scopedAlloc && !scope.all
        ? Object.values(await loadAllocations(deps)).filter((a) => !a.closed && !!a.rep && scope.repKeys.has(a.rep)).map((a) => a.leadId)
        : await assignedLeadIds(deps, req).catch(() => [] as string[]);
      if (!ids.length) return [] as ListedLead[];
      const mine = ownerKey(user(req));
      const ownedHere = (ownerId: string | undefined) => (scope.all ? ownerId === mine : !!ownerId && scope.ownerIds.has(ownerId));
      let found: Array<ListedLead | null> = [];
      if (useMirror) {
        // One read of the local copy (patches applied) instead of one live Zoho read per assigned lead.
        const seen = new Map<string, ListedLead>();
        for (let i = 0; i < ids.length; i += 200) {
          const r = await mirrorList(deps, { ids: ids.slice(i, i + 200), limit: 200, excludeConverted: true } as LeadMirrorQuery, patches).catch(() => null);
          for (const l of r?.items ?? []) seen.set(l.id, l);
        }
        // A lead missing from the copy (new, or not synced yet) is read live, a few at a time.
        const missing = ids.filter((id) => !seen.has(id)).slice(0, 10);
        const live = await Promise.all(missing.map((id) => deps.crm.getLead(id).catch(() => null)));
        found = [...seen.values(), ...live.map((l) => l as unknown as ListedLead | null)];
      } else {
        // No local copy: live reads, 10 at a time; a department's list reads at most 200 of its allocated leads this way.
        const want = scopedAlloc ? ids.slice(0, 200) : ids;
        for (let i = 0; i < want.length; i += 10) {
          found.push(...((await Promise.all(want.slice(i, i + 10).map((id) => deps.crm.getLead(id).catch(() => null)))) as unknown as Array<ListedLead | null>));
        }
      }
      return found.filter((l): l is ListedLead => !!l && !ownedHere(l.ownerId));
    })() : [];
    const listLeads = async (o: LeadMirrorQuery): Promise<ListLeadsResult> => {
      if (!assignedExtra.length) return listOwned(o);
      const sw = searchWords(o.search);
      const add = assignedExtra.filter((l) => {
        const st = l.rawStatus ?? l.legacyStatus ?? null;
        const created = l.createdAt ? Date.parse(l.createdAt) : NaN;
        return (!o.ids || o.ids.includes(l.id))
          && (!o.status || (o.status === "-" ? st === null : st === o.status))
          && (!o.leadSource || (o.leadSource === "-" ? !l.leadSource : l.leadSource === o.leadSource))
          && (!o.excludeStatuses?.length || st === null || !o.excludeStatuses.includes(st))
          && (!o.excludeConverted || !l.converted)
          && (!o.createdAfter || created > Date.parse(o.createdAfter))
          && (!o.createdBefore || created < Date.parse(o.createdBefore))
          && sw.every((w) => JSON.stringify([l.firstName, l.lastName, l.company, l.email, l.phone]).toLowerCase().includes(w));
      });
      if (!add.length) return listOwned(o);
      if (o.ids) { const r = await listOwned(o); const have = new Set(r.items.map((l) => l.id)); return { ...r, items: [...add.filter((l) => !have.has(l.id)), ...r.items] }; }
      // The assigned leads go in front of the owner's: one list [assigned..., owned...] paged by the same numeric cursor.
      const n = add.length;
      const v = parseInt(o.cursor ?? "0", 10) || 0;
      if (v >= n) {
        const r = await listOwned({ ...o, cursor: String(v - n) });
        return { ...r, nextCursor: r.nextCursor === null ? null : String((parseInt(r.nextCursor, 10) || 0) + n) };
      }
      const take = add.slice(v, v + o.limit);
      const room = o.limit - take.length;
      if (room <= 0) return { items: take, nextCursor: String(v + take.length) };
      const r = await listOwned({ ...o, cursor: "0", limit: room });
      const have = new Set(take.map((l) => l.id));
      return { items: [...take, ...r.items.filter((l) => !have.has(l.id))], nextCursor: r.nextCursor === null ? null : String((parseInt(r.nextCursor, 10) || 0) + n) };
    };
    // A tier filter also needs the form text: the form-only tier of never-researched leads reads the description.
    const needForm = !!(q.service || q.source || q.tier);
    const names = await ownerNames();
    // Owners who left Zoho (disabled or deleted users) keep a name: "<name> (former)", as in the reports.
    const former = await allUserNames().catch(() => new Map<string, string>());
    const ownerLabel = (id: string) => names.get(id) ?? (former.get(id) ? `${former.get(id)} (former)` : null);
    const [allocCfg, allocAll] = await Promise.all([loadAllocConfig(deps), loadAllocations(deps)]);
    /**
     * Last contact: newest of Zoho Last_Activity_Time (unless it only marks a call being logged or edited), Last_Contacted_At, dialer call
     * logs and (when read) Zoho Calls that already happened.
     */
    const lastContact = (l: ListedLead, zohoCalls: string[] = []) =>
      mergeContactTimes(undefined, deps.clock.now().getTime(), [contactActivityAt(l.lastActivityAt, l.zohoCalls?.changedAt), l.lastContactedAt, l.zohoCalls?.last, ...ownCalls(allocAll[l.id]?.calls, !!l.zohoCalls && !l.converted).map((c) => c.at), ...zohoCalls].filter((x): x is string => !!x));
    /** Last real call on the lead since it was added: Zoho Calls (copy of Zoho, or read for this page) and Sales OS dialer / console calls. */
    const lastCall = (l: ListedLead, zohoCalls: string[] = []): string | null => {
      const since = l.createdAt ? Date.parse(l.createdAt) : -Infinity;
      const nowMs = deps.clock.now().getTime();
      const times = [l.zohoCalls?.last, ...ownCalls(allocAll[l.id]?.calls, !!l.zohoCalls).map((c) => c.at), ...zohoCalls]
        .filter((x): x is string => !!x).filter((x) => { const t = Date.parse(x); return Number.isFinite(t) && t >= since && t <= nowMs; });
      return latestIso(...times) ?? null;
    };
    const assignment = (l: ListedLead) => {
      const a = allocAll[l.id];
      return a ? { rep: allocCfg.reps.find((r) => r.key === a.rep)?.name ?? null, outcome: a.outcome ?? null, closed: !!a.closed, called: !!a.firstCallAt && !neverReallyCalled(a, l), callbackAt: a.callbackAt ?? null } : null;
    };
    const tierP = ({ A: "P1", B: "P2", C: "P3" } as Record<string, string>)[String(q.tier ?? "").toUpperCase()];
    // Research/enrichment live in Sales OS, not Zoho: these filters are applied here, so with any of them on we keep
    // reading Zoho pages until a page's worth matches (or MAX_SCAN pages), and return where we stopped as the cursor.
    const filtering = !!(q.enriched || q.gate || tierP || q.service || q.source || q.followup || q.called);
    /** Filters that need each lead's Zoho calls: Follow-up due, and Called-still-Untouched (when the copy of Zoho has no call data). */
    const callFilter = !!(q.followup || q.called);
    /** Same rule for the list and for the tab counts (counts call it once per tab). */
    /** Needs action is a call list: leads research marked junk / a duplicate of another lead / with no contact, and leads with no phone, are left out. */
    const ACTION_DROP_REASONS = ["junk_lead", "duplicate_lead", "no_contact"];
    /** The number a rep dials (last 10 digits of Phone, else Mobile); "" = no phone. One person, one entry: rows with the same key are listed once. */
    const phoneKey = (i: { phone?: string; mobile?: string }): string => {
      for (const p of [i.phone, i.mobile]) { const d = (p ?? "").replace(/\D/g, ""); if (d.length >= 10) return d.slice(-10); }
      return "";
    };
    /** Needs action order: calls booked for today first, then ready to call, then not researched (or researching), then held. */
    const actionRank = (i: Row): number => (i.action?.booked?.state === "due" ? -1 : i.research.gate === "pass" ? 0 : i.research.gate === "hold" ? 2 : 1);
    const keepFor = (i: Row, gate: string | undefined): boolean => {
      // "formonly" = Ready leads whose research was skipped (judged from the form alone): the same rules as Ready, only these leads.
      if (gate === "formonly") { if (!i.research.formOnly) return false; gate = "pass"; }
      if (q.enriched === "yes" && i.enrichment.lastEnrichedAt === null) return false;
      if (q.enriched === "no" && i.enrichment.lastEnrichedAt !== null) return false;
      if ((gate === "pass" || gate === "hold" || gate === "stale") && i.research.gate !== (gate === "stale" ? "pass" : gate)) return false;
      // Held leads from trademark / hiring campaigns have their own tab ("Not our service"), not Held / Needs review.
      if (gate === "offservice" && !(i.research.gate === "hold" && i.offService)) return false;
      if ((gate === "hold" || gate === "review" || gate === "todo") && i.offService) return false;
      if (gate === "pass" && (i.stale || i.outOfScope || i.assignment?.closed)) return false;
      if (gate === "stale" && !i.stale) return false;
      // Needs action and Cold backlog: the same call list, split by "nothing on the lead for 90 days" (ACTION_RULES.coldAfterDays).
      if ((gate === "action" || gate === "cold") && (!i.action || !phoneKey(i) || (i.research.gate === "hold" && i.research.reasons.some((r) => ACTION_DROP_REASONS.includes(r))))) return false;
      if (gate === "action" && i.action!.cold) return false;
      if (gate === "cold" && !i.action!.cold) return false;
      if (gate === "pending" && i.research.status !== "requested") return false;
      if (gate === "review" && !(i.research.gate === "hold" && i.research.reasons.includes("needs_review") && !i.research.reviewed)) return false;
      if (gate === "none" && i.research.status !== "none") return false;
      if (gate === "todo" && !(i.research.gate === "hold" && !i.research.reviewed)) return false;
      if (tierP && i.research.priority !== tierP) return false;
      if (q.service && !(i.form.services as string[]).includes(q.service)) return false;
      if (q.source && i.form.source !== q.source) return false;
      if (q.followup === "due" && !i.followUp.due) return false;
      if (q.called === "1" && i.action?.kind !== "update_status") return false;
      return true;
    };
    const keep = (i: Row): boolean => keepFor(i, q.gate);
    type Row = Awaited<ReturnType<typeof decorate>>[number];
    // Zoho Calls per lead (one batched read per 50 leads). Any failure just means "no call data" for the page.
    // The copy knows how many calls a lead has and when they last changed: Zoho is asked only about leads whose calls changed since the last time
    // (this page refreshes itself all day; asking every time used most of the company's Zoho API credits on 24 Dec 2026).
    async function callTimes(leads: ListedLead[]): Promise<Record<string, string[]>> {
      if (!deps.crm.callTimesForLeads) return {};
      const out: Record<string, string[]> = {};
      const nowMs = deps.clock.now().getTime(), ids: string[] = [], state = new Map(leads.map((l) => [l.id, l.zohoCalls ? JSON.stringify(l.zohoCalls) : null]));
      if (!knownCalls.has(deps.stores)) knownCalls.set(deps.stores, new Map());
      const known = knownCalls.get(deps.stores)!;
      for (const l of leads) {
        const k = known.get(l.id);
        if (l.zohoCalls && l.zohoCalls.count === 0 && !l.zohoCalls.changedAt) out[l.id] = []; // no call of any kind (one booked for later has a changedAt)
        // A call that was still to come when it was read (booked) and whose time has passed since is not a call made.
        else if (k && k.state === state.get(l.id) && (k.state !== null || nowMs - k.at < CALLS_KEPT_MS)) out[l.id] = k.times.filter((t) => Date.parse(t) <= k.at || Date.parse(t) > nowMs);
        else ids.push(l.id);
      }
      if (!ids.length) return out;
      try {
        const chunks: string[][] = [];
        for (let i = 0; i < ids.length; i += 50) chunks.push(ids.slice(i, i + 50));
        for (const r of await Promise.all(chunks.map((c) => deps.crm.callTimesForLeads!(c)))) Object.assign(out, r);
        if (known.size > 20_000) known.clear();
        for (const id of ids) known.set(id, { state: state.get(id) ?? null, at: nowMs, times: out[id] ?? [] });
      } catch (err) {
        // With the follow-up filter on, an empty list would read as "nothing due": fail loudly instead.
        if (callFilter) throw new HttpError(502, "calls_unavailable", { message: "Zoho call history is unavailable right now; try again shortly." });
        deps.log.warn({ err: err instanceof Error ? err.message : String(err) }, "lead call times unavailable");
      }
      return out;
    }
    /** slim (counting / scanning many leads): research and enrichment rows without their payloads; the form is parsed only when a filter needs it. */
    async function decorate(leads: ListedLead[], withCalls = callFilter, slim = false) {
      const ids = leads.map((l) => l.id);
      const freeFacts = await loadFreeFacts(deps);
      const [hist, rhist, calls] = await Promise.all([
        deps.stores.enrichment.forLeads(ids, slim ? { slim: true } : undefined), deps.stores.research.forLeads(ids, slim ? { slim: true } : undefined),
        withCalls ? callTimes(leads) : Promise.resolve({} as Record<string, string[]>)]);
      const now = deps.clock.now();
      return leads.map((l) => {
        // Only calls that already happened (Zoho also stores future scheduled calls); a booked call means nothing is overdue.
        const allCalls = calls[l.id] ?? [];
        const ct = allCalls.filter((t) => Date.parse(t) <= now.getTime()).sort((x, y) => Date.parse(x) - Date.parse(y));
        const calledAt = lastCall(l, ct);
        const closed = closedInCrm(deps, l);
        /** The open booked call on the lead (CRM), if any: later, due today, or missed. Nothing to call on a closed lead. */
        const bookedCall = l.converted || closed ? null : bookedState(l.zohoCalls?.booked, calledAt, now);
        const booked = bookedCall?.state === "later" || allCalls.some((t) => Date.parse(t) > now.getTime());
        const h = hist[l.id] ?? [];
        const done = lastDone(h);
        const lastAt = lastContact(l, ct) ?? undefined;
        const offService = isOffService(l as { leadSource?: string }, deps.config);
        const action = l.converted || offService || allocAll[l.id]?.closed ? null : needsAction({ status: l.rawStatus ?? l.legacyStatus ?? null, createdAt: l.createdAt, modifiedAt: l.modifiedAt, touchedAt: l.touchedAt, lastActivityAt: lastAt, followUpAt: l.followUpAt, calledAt, bookedCalls: l.zohoCalls?.booked }, now);
        return {
          ...l,
          lastActivityAt: lastAt,
          /** Needs the rep's action now (a call booked in Zoho due today or missed, Untouched, Not Reachable 2+ days, Follow-up: its next open Zoho task is due, or 7+ days without contact when it has none known); never for converted or off-service leads (the enrichment status list does not apply: Follow-up leads count). */
          action,
          bookedCall,
          assignment: assignment(l),
          /** Closed in Zoho: converted, or Dead / Lost / Junk / Looking for job (enrichment.excludedStatuses). Nothing left to call. */
          closedInZoho: closed,
          /** Outside the research statuses (e.g. moved on to Contacted or Follow-up): leaves the Ready tab, but is not closed. */
          outOfScope: isExcluded(deps, l),
          ageDays: l.createdAt ? Math.floor((now.getTime() - Date.parse(l.createdAt)) / 86_400_000) : null,
          stale: !!l.createdAt && now.getTime() - Date.parse(l.createdAt) > STALE_DAYS * 86_400_000,
          ownerName: l.ownerId ? ownerLabel(l.ownerId) : null,
          research: researchSummary(rhist[l.id], (l as { company?: string }).company, l, deps.config, freeFacts[l.id]),
          titleRole: titleRole(l.title?.trim() ? l.title : freeFacts[l.id]?.title),
          /** Apollo / Clay free-search facts for this lead (title, employer, Clay company), when known. */
          freeFacts: freeFacts[l.id] ?? null,
          form: slim && !needForm ? NO_FORM : parseLeadForm(l),
          referralPartner: slim ? false : isReferralPartner(l),
          offService,
          followUp: { calls: ct.length, lastCallAt: ct[ct.length - 1] ?? null, due: followUpIsDueFor(l, closed, action, ct, booked, now) },
          enrichment: {
            status: h[0]?.status ?? "none",
            lastEnrichedAt: done ? (done.completedAt ?? done.requestedAt) : null,
            providers: [...new Set(h.filter((x) => x.status === "done").map((x) => x.provider))],
          },
        };
      });
    }
    /** Rows were decorated without call history (no follow-up filter): add it now for just the rows being returned. */
    async function withFollowUp(rows: Row[]): Promise<Row[]> {
      if (callFilter || !rows.length) return rows;
      const calls = await callTimes(rows as unknown as ListedLead[]);
      const now = deps.clock.now();
      return rows.map((r) => {
        const all = calls[r.id] ?? [];
        const ct = all.filter((t) => Date.parse(t) <= now.getTime()).sort((x, y) => Date.parse(x) - Date.parse(y));
        const booked = r.bookedCall?.state === "later" || all.some((t) => Date.parse(t) > now.getTime());
        return { ...r, lastActivityAt: latestIso(r.lastActivityAt, ct[ct.length - 1]) ?? undefined, followUp: { calls: ct.length, lastCallAt: ct[ct.length - 1] ?? null, due: followUpIsDueFor(r, r.closedInZoho, r.action, ct, booked, now) } };
      });
    }
    // Tab counts for the current filters (date, tier, service, source, owner, search...): every matching Zoho lead is
    // read (4 pages of 200 at a time, up to COUNT_MAX_PAGES) and counted per tab with the same rule as the list.
    // A closed status (Dead, Lost, Junk...) is never "Follow-up due": answer at once instead of scanning thousands of leads.
    if (q.followup === "due" && q.status && deps.config.enrichment.excludedStatuses.includes(q.status)) {
      if (q.counts === "1") return { counts: Object.fromEntries(["action", "cold", "pass", "formonly", "stale", "hold", "offservice", "review", "pending", "none", "all"].map((k) => [k, 0])), capped: false };
      return { items: [], nextCursor: null };
    }
    if (q.counts === "1") {
      // Same filters within 60 s (polling, tab switches, other people) reuse the last count instead of rescanning every lead.
      const ck = JSON.stringify([base, q.enriched, q.tier, q.service, q.source, q.followup, q.called, useMirror]);
      const countCache = countCaches.get(deps) ?? countCaches.set(deps, new Map()).get(deps)!;
      const hit = countCache.get(ck);
      if (hit && Date.now() - hit.at < COUNT_TTL_MS) return hit.value;
      const value = await countTabs();
      countCache.set(ck, { at: Date.now(), value });
      if (countCache.size > 500) countCache.delete(countCache.keys().next().value!);
      return value;
    }
    /** Counts for the pills. "Needs action" and "Stale" are not about when a lead was added, so (while another tab is open) they ignore
     *  the date range: clicking either tab clears the range, and the number must be the one the list will show. */
    async function countTabs() {
      const r = await countScan(base, ["action", "cold", "pass", "formonly", "stale", "hold", "offservice", "review", "pending", "none", ""]);
      if (base.createdAfter || base.createdBefore) {
        const { createdAfter: _a, createdBefore: _b, ...open } = base;
        const wide = (["action", "cold", "stale"] as const).filter((t) => t !== q.gate);
        if (wide.length) {
          // The cold count leaves out numbers live in Needs action, so that tab is scanned with it.
          const w = await countScan(open, wide.includes("cold") && !wide.includes("action") ? [...wide, "action"] : wide);
          for (const t of wide) r.counts[t] = w.counts[t]!;
        }
      }
      return r;
    }
    async function countScan(sb: typeof base, tabs: readonly string[]) {
      const counts: Record<string, number> = Object.fromEntries(tabs.map((t) => [t || "all", 0]));
      // Needs action and Cold backlog count people, not leads: one per phone number (as the lists show them).
      const actionKeys = new Set<string>(), coldKeys = new Set<string>();
      const tally = (row: Row) => {
        for (const t of tabs) {
          if (!keepFor(row, t || undefined)) continue;
          if (t === "action") actionKeys.add(phoneKey(row)); else if (t === "cold") coldKeys.add(phoneKey(row)); else counts[t || "all"]!++;
        }
      };
      const done = () => {
        if (tabs.includes("action")) counts.action = actionKeys.size;
        // A number with a live Needs action lead is not cold (that person is being worked).
        if (tabs.includes("cold")) counts.cold = tabs.includes("action") ? [...coldKeys].filter((k) => !actionKeys.has(k)).length : coldKeys.size;
        return counts;
      };
      if (useMirror) {
        // Every matching lead is counted (no 10,000 cap), straight from Postgres: chunks of leads read 3 at a time, tab rules
        // run on slim rows (no research / enrichment payloads, no lead description unless a form filter needs it).
        const chunk = callFilter ? FOLLOWUP_CHUNK : MIRROR_COUNT_CHUNK;
        const par = callFilter ? 1 : 3;
        const cap = callFilter ? COUNT_MAX_PAGES * 200 : Infinity;
        const omit = needForm ? [] : ["description"];
        let offset = 0, scanned = 0, more = true;
        while (more && scanned < cap) {
          const got = await Promise.all(Array.from({ length: par }, (_, i) => listLeads({ ...sb, cursor: String(offset + i * chunk), limit: chunk, omit })));
          for (const r of got) {
            scanned += r.items.length;
            for (const row of await decorate(r.items, callFilter, true)) tally(row);
            if (!r.nextCursor) { more = false; break; }
          }
          offset += par * chunk;
        }
        return { counts: done(), capped: more };
      }
      let offset = 0, more = true, pages = 0;
      while (more && pages < COUNT_MAX_PAGES) {
        const offsets = Array.from({ length: Math.min(4, COUNT_MAX_PAGES - pages) }, (_, i) => offset + i * 200);
        const got = await Promise.all(offsets.map((o) => listLeads({ ...sb, cursor: String(o), limit: 200 })));
        for (const r of got) {
          pages++;
          for (const row of await decorate(r.items)) tally(row);
          if (!r.nextCursor) { more = false; break; }
        }
        offset += offsets.length * 200;
      }
      return { counts: done(), capped: more };
    }
    // "Needs action" tab: every Untouched / Not Reachable / Follow-up lead that is due, and any open lead whose booked call is due or missed. The statuses are
    // read one at a time (so only those leads are scanned), sorted by when the wait started, and paged with cursor "act:<n>".
    if (q.gate === "action" || q.gate === "cold") {
      const tab = q.gate;
      const ck = JSON.stringify([tab, base, q.enriched, q.tier, q.service, q.source, q.followup, q.called, useMirror]);
      const cache = actionCaches.get(deps) ?? actionCaches.set(deps, new Map()).get(deps)!;
      let list = cache.get(ck);
      // The 60 s cache serves the first page too: rebuilding (a scan of every Untouched / CNR / Follow-up lead) on each first-page load is slow.
      // Calls logged in the meantime still take a lead off the page (Zoho Calls are read for the page rows below).
      if (!list || Date.now() - list.at >= COUNT_TTL_MS) {
        const found: Array<{ id: string; at: number; rank: number; key: string; created: number }> = [];
        /** Cold backlog: numbers that also have a live Needs action lead. That person is being worked: not listed as cold. */
        const live = new Set<string>();
        const omit = needForm ? [] : ["description"];
        for (const status of [...actionStatuses(), ...(useMirror ? bookedOnlyStatuses() : [])].filter((s) => !q.status || s === q.status)) {
          const sb = { ...base, status };
          let offset = 0, more = true, pages = 0;
          while (more && (useMirror || pages < COUNT_MAX_PAGES)) {
            const size = useMirror ? MIRROR_COUNT_CHUNK : 200;
            const got = await Promise.all(Array.from({ length: useMirror ? 3 : 4 }, (_, i) => listLeads({ ...sb, cursor: String(offset + i * size), limit: size, ...(useMirror ? { omit } : {}) })));
            for (const r of got) {
              pages++;
              for (const row of await decorate(r.items, false, true)) if (tab === "cold" && row.action && keepFor(row, "action")) live.add(phoneKey(row)); else if (row.action && keepFor(row, tab)) {
                found.push({ id: row.id, at: row.action.sinceAt ? Date.parse(row.action.sinceAt) : Infinity, rank: actionRank(row), key: phoneKey(row), created: row.createdAt ? Date.parse(row.createdAt) : 0 });
              }
              if (!r.nextCursor) { more = false; break; }
            }
            offset += got.length * size;
          }
        }
        // One person, one entry: leads that share a phone number are listed once, as the best of them
        // (ready > not researched > held, then the newest), with how many other leads have that number.
        const best = new Map<string, (typeof found)[number]>(), per = new Map<string, number>();
        for (const f of found) {
          if (live.has(f.key)) continue;
          const cur = best.get(f.key);
          if (!cur || f.rank < cur.rank || (f.rank === cur.rank && f.created > cur.created)) best.set(f.key, f);
          per.set(f.key, (per.get(f.key) ?? 0) + 1);
        }
        list = { at: Date.now(), items: [...best.values()].map((f) => ({ id: f.id, at: f.at, rank: f.rank, same: per.get(f.key)! - 1 })) };
        cache.set(ck, list);
        if (cache.size > 200) cache.delete(cache.keys().next().value!);
      }
      const pos = q.cursor?.startsWith("act:") ? parseInt(q.cursor.slice(4), 10) || 0 : 0;
      // Calls booked for today first (earliest first), then ready to call, then not researched, then held; within each, newest wait first by default ("longwait": longest first).
      const byAt = (x: number, y: number) => (x === y ? 0 : x < y ? -1 : 1);
      const ordered = [...list.items].sort((a, b) => a.rank - b.rank || (q.sort === "longwait" || a.rank === -1 ? byAt(a.at, b.at) : byAt(b.at, a.at)));
      const pageItems = ordered.slice(pos, pos + PAGE);
      const ids = pageItems.map((x) => x.id);
      const same = new Map(pageItems.map((x) => [x.id, x.same]));
      const nextCursor = pos + PAGE < ordered.length ? `act:${pos + PAGE}` : null;
      if (!ids.length) return { items: [], nextCursor: null };
      const full = (await listLeads({ ...base, ids, limit: ids.length })).items;
      const order = new Map(ids.map((id, i) => [id, i]));
      full.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
      // Zoho Calls are read for just this page: a call logged since the scan takes the lead off the list.
      return { items: (await decorate(full, true)).filter((r) => r.action && !!r.action.cold === (tab === "cold")).map((r) => ({ ...r, sameNumber: same.get(r.id) ?? 0 })), nextCursor };
    }
    // Fast path: gate/tier filters are answered from Sales OS first (matching lead ids, best score first), then only those
    // leads are read from Zoho, 50 ids per query. Cursor "db:<n>" = position in that id list.
    // Tier / score / timer order needs Sales OS data, so those sorts list researched leads from Sales OS (any gate when no tab).
    // With a Zoho status or source filter most matching leads were never researched: those sorts would hide them, so newest first.
    const dbSort = (q.sort === "tier" || q.sort === "score" || q.sort === "timer") && !q.status && !q.zsource;
    const dbGate = q.gate === "stale" || q.gate === "formonly" ? "pass" : q.gate === "offservice" ? "hold" : q.gate === "pass" || q.gate === "hold" || q.gate === "review" || q.gate === "pending" || q.gate === "todo" ? q.gate : undefined;
    if ((dbGate || dbSort) && q.gate !== "none" && (!q.cursor || q.cursor.startsWith("db:"))) {
      const f: { gate?: "hold" | "pass" | "pending" | "review" | "todo"; priority?: string } = { ...(dbGate ? { gate: dbGate as "pass" } : {}), ...(tierP ? { priority: tierP } : {}) };
      const byScore = await deps.stores.research.leadIdsByGate(f);
      let all: string[];
      if (q.sort === "score") all = byScore;
      else if (q.sort === "tier") {
        const set = new Set(byScore);
        const parts = await Promise.all((tierP ? [tierP] : ["P1", "P2", "P3"]).map((p) => deps.stores.research.leadIdsByGate({ ...f, priority: p })));
        const seen = new Set<string>();
        all = [...parts.flatMap((ids) => newestFirst(ids.filter((id) => set.has(id)))), ...newestFirst(byScore)].filter((id) => !seen.has(id) && !!seen.add(id));
      } else if (q.sort === "timer") {
        const open = Object.values(allocAll).filter((a) => !a.closed && !a.firstCallAt && a.rep).sort((a, b) => a.reassignAt.localeCompare(b.reassignAt)).map((a) => a.leadId);
        const set = new Set(byScore);
        const first = open.filter((id) => set.has(id));
        const firstSet = new Set(first);
        all = [...first, ...newestFirst(byScore).filter((id) => !firstSet.has(id))];
      } else all = q.sort === "oldest" ? newestFirst(byScore).reverse() : newestFirst(byScore);
      let pos = q.cursor ? parseInt(q.cursor.slice(3), 10) || 0 : 0;
      const found: Row[] = [];
      // Up to 4 Zoho reads at once; results are used in order and the cursor stops after the chunk that filled the page.
      while (pos < all.length && found.length < PAGE) {
        const chunks: string[][] = [];
        const idsPer = useMirror ? MIRROR_IDS_CHUNK : 50;
        for (let p = pos; p < all.length && chunks.length < 4; p += idsPer) chunks.push(all.slice(p, p + idsPer));
        const reads = await Promise.all(chunks.map(async (ids) => {
          const r = await listLeads({ ...base, ids, limit: 200 });
          const order = new Map(ids.map((id, i) => [id, i]));
          r.items.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
          return (await decorate(r.items)).filter(keep);
        }));
        for (let i = 0; i < reads.length && found.length < PAGE; i++) { found.push(...reads[i]!); pos += chunks[i]!.length; }
      }
      return { items: await withFollowUp(found), nextCursor: pos < all.length ? `db:${pos}` : null };
    }
    let cursor: string | null = q.cursor ?? null;
    const items: Row[] = [];
    if (!filtering) {
      const r = await listLeads({ ...base, cursor, limit: PAGE });
      return { items: await withFollowUp(await decorate(r.items)), nextCursor: r.nextCursor };
    }
    if (useMirror) {
      // Filters applied here, scanning the local copy (no Zoho page cap): chunks of leads are tested on slim rows until a page's
      // worth matches, the cursor is the exact position after the last lead returned, then only those leads are decorated in full.
      let pos = parseInt(cursor ?? "0", 10) || 0;
      const kept: string[] = [];
      let chunk = callFilter ? FOLLOWUP_CHUNK : MIRROR_SCAN_CHUNK, scanned = 0, more = true;
      const omit = needForm ? [] : ["description"];
      // 3 chunks are read at once (1 with the follow-up filter) and used in order: the cursor only moves past leads actually tested.
      const par = callFilter ? 1 : 3;
      while (more && kept.length < PAGE && (!callFilter || scanned < MAX_SCAN * 200)) {
        const got = await Promise.all(Array.from({ length: par }, (_, k) => listLeads({ ...base, cursor: String(pos + k * chunk), limit: chunk, omit })));
        const decorated = await Promise.all(got.map((r) => decorate(r.items, callFilter, true)));
        for (let g = 0; g < got.length && kept.length < PAGE; g++) {
          const rows = decorated[g]!;
          let i = 0;
          for (; i < rows.length && kept.length < PAGE; i++) if (keep(rows[i]!)) kept.push(rows[i]!.id);
          pos += i; scanned += i;
          more = i < rows.length || !!got[g]!.nextCursor;
          if (!more) break;
        }
        if (!callFilter) chunk = Math.min(chunk * 2, MIRROR_COUNT_CHUNK);
      }
      const full = kept.length ? (await listLeads({ ids: kept, limit: kept.length })).items : [];
      const order = new Map(kept.map((id, i) => [id, i]));
      full.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
      return { items: await withFollowUp(await decorate(full)), nextCursor: more ? String(pos) : null };
    }
    // Filters applied here: read up to 4 Zoho pages of 200 at once (offset cursor), up to MAX_SCAN pages in all.
    const start = parseInt(cursor ?? "0", 10) || 0;
    for (let scan = 0; scan < MAX_SCAN && items.length < PAGE; scan += 4) {
      const offsets = Array.from({ length: Math.min(4, MAX_SCAN - scan) }, (_, i) => start + (scan + i) * 200);
      const pages = await Promise.all(offsets.map((o) => listLeads({ ...base, cursor: String(o), limit: 200 })));
      let more = true;
      for (const r of pages) {
        items.push(...(await decorate(r.items)).filter(keep));
        cursor = r.nextCursor;
        if (!cursor) { more = false; break; }
        if (items.length >= PAGE) break;
      }
      if (!more) break;
    }
    return { items: await withFollowUp(items), nextCursor: cursor };
  });

  /**
   * A lead's status history: the Zoho timeline (who changed Lead_Status, when, and how; read live, kept 10 minutes) and the changes
   * Sales OS saw while syncing. The Zoho part is null with a reason when Zoho could not be read.
   */
  const historyCache = new Map<string, { at: number; data: Array<{ at: string; from: string | null; to: string | null; by?: string; source?: string }> }>();
  api.get<{ Params: { id: string } }>("/leads/:id/status-history", async (req) => {
    await loadOwnedRecord(deps, req, { type: "lead", id: req.params.id });
    const id = req.params.id;
    const local = (await deps.stores.statusLog?.forLead(id, 100).catch(() => [])) ?? [];
    let zoho: Array<{ at: string; from: string | null; to: string | null; by?: string; source?: string }> | null = null;
    let zohoError: string | null = null;
    const hit = historyCache.get(id);
    if (hit && Date.now() - hit.at < 600_000) zoho = hit.data;
    else if (deps.crm.statusHistory) {
      try {
        zoho = await deps.crm.statusHistory(id);
        historyCache.set(id, { at: Date.now(), data: zoho });
        if (historyCache.size > 2000) historyCache.delete(historyCache.keys().next().value!);
      } catch (err) { zohoError = err instanceof Error ? err.message : String(err); }
    }
    // Changes made in Sales OS (audit log): who picked the status. Shown with the Zoho timeline until Zoho has them.
    const picked = (await deps.stores.audit.forRecord({ type: "lead", id }, 200).catch(() => [])).filter((a) => a.action === "lead.status" && a.fields.leadStatus)
      .map((a) => ({ at: a.at, from: (a.fields.leadStatus!.before as string | null) ?? null, to: (a.fields.leadStatus!.after as string | null) ?? null, by: (a.fields.leadStatus as { by?: string }).by ?? a.actorId, source: "sales_os" }));
    return { zoho, zohoError, local: local.map((c) => ({ at: c.changedAt, from: c.from, to: c.to, detectedAt: c.detectedAt })), salesOs: picked };
  });

  /**
   * The calls logged on a lead in the CRM, newest first (up to 100): in / out / missed, who, how long, result, the dialer's written summary
   * and its recording link. Read live, kept 2 minutes. `calls` is null with `error` when the CRM could not be read.
   */
  const callLogCache = new Map<string, { at: number; data: CallLogEntry[] }>();
  api.get<{ Params: { id: string } }>("/leads/:id/calls", async (req) => {
    await loadOwnedRecord(deps, req, { type: "lead", id: req.params.id });
    const id = req.params.id;
    if (!deps.crm.callLog) return { calls: [], error: null };
    const hit = callLogCache.get(id);
    if (hit && Date.now() - hit.at < 120_000) return { calls: hit.data, error: null };
    try {
      const calls = await deps.crm.callLog({ type: "lead", id }, 100);
      const now = Date.now();
      callLogCache.delete(id); // re-insert at the end: the Map's order is oldest first
      callLogCache.set(id, { at: now, data: calls });
      // Drop expired entries (oldest first), and keep at most 300 leads' calls in memory.
      for (const [k, v] of callLogCache) { if (callLogCache.size > 300 || now - v.at >= 120_000) callLogCache.delete(k); else break; }
      return { calls, error: null };
    } catch (err) {
      return { calls: null, error: err instanceof Error ? err.message : String(err) };
    }
  });

  /**
   * Sets the lead's status (a value of the Zoho Lead Status list). The lead's owner, or a manager / admin.
   * Zoho read-only: saved in Sales OS and shown everywhere; written to Zoho when writing is switched on (unless Zoho's own status
   * changed meanwhile). Zoho writable: written to Zoho at once.
   */
  api.post<{ Params: { id: string }; Body: { status?: string } | undefined }>("/leads/:id/status", async (req) => {
    await loadOwnedRecord(deps, req, { type: "lead", id: req.params.id });
    const u = user(req);
    try {
      const r = await setLeadStatus(deps, req.params.id, String(req.body?.status ?? ""), { id: u.id, ...(u.name ? { name: u.name } : {}), source: auditSource(req) });
      optionsCache = null;
      return r;
    } catch (err) {
      if (err instanceof LeadStatusError) throw new HttpError(err.code === "not_found" ? 404 : err.code === "invalid_status" ? 400 : 409, err.code, { message: err.message });
      throw err;
    }
  });

  api.get<{ Params: { id: string } }>("/leads/:id", async (req) => {
    const lead = await loadOwnedRecord(deps, req, { type: "lead", id: req.params.id });
    const [profile, history, research, contacts, manualLinkedin] = await Promise.all([
      getEnrichedProfile(deps, req.params.id),
      deps.stores.enrichment.forLead(req.params.id, 50),
      deps.stores.research.forLead(req.params.id, 20),
      revealedContacts(deps, req.params.id),
      deps.stores.kv.get(linkedinKey(req.params.id)),
    ]);
    const copy = (await deps.stores.leadMirror?.query({ ids: [req.params.id], limit: 1 }).catch(() => null))?.items[0];
    // Last contact for the lead card: Zoho times, dialer call logs and Zoho Calls already held. Never fails the page.
    // Zoho's last activity, unless it only marks a call on the lead being logged or edited (real calls are counted from their start times).
    const activity = contactActivityAt((lead as { lastActivityAt?: string }).lastActivityAt, ((lead as { zohoCalls?: { changedAt?: string } }).zohoCalls ?? copy?.zohoCalls)?.changedAt);
    let lastCallAt: string | undefined = copy?.zohoCalls?.last ?? undefined;
    const lastActivityAt = await (async () => {
      try {
        const now = deps.clock.now().getTime();
        const past = (ts: string[]) => ts.filter((t) => Date.parse(t) <= now);
        const dialer = ownCalls((await loadAllocations(deps))[req.params.id]?.calls, !!copy?.zohoCalls && !copy.converted).map((c) => c.at);
        lastCallAt = latestIso(lastCallAt, ...past(dialer)) ?? undefined; // kept when the read below fails
        const zc = (await deps.crm.callTimesForLeads?.([req.params.id]))?.[req.params.id] ?? [];
        lastCallAt = latestIso(lastCallAt, ...past(zc)) ?? undefined;
        return mergeContactTimes(undefined, now, [activity, (lead as { lastContactedAt?: string }).lastContactedAt, ...dialer, ...zc].filter((x): x is string => !!x)) ?? undefined;
      } catch { return activity; }
    })();
    // The copy of Zoho (read above) holds what a single live read does not: the next follow-up (open Tasks) and the converted Deal.
    const COPY_KEYS = ["createdAt", "zohoCalls", "rawStatus", "followUpAt", "deal", "dealId", "convertedAt", "lostReason", "conversionFailureReason", "qualificationTags", "leadSegment",
      "utmSource", "utmMedium", "utmCampaign", "adCampaign", "adSet", "formName", "campaignName"] as const;
    const extra: Record<string, unknown> = {};
    for (const k of COPY_KEYS) if (copy && copy[k] !== undefined && (lead as Record<string, unknown>)[k] === undefined) extra[k] = copy[k];
    // The open call booked in Zoho: later, due today, or missed.
    if (copy && !copy.converted && !closedInCrm(deps, copy)) extra.bookedCall = bookedState(copy.zohoCalls?.booked, lastCallAt, deps.clock.now());
    // A status picked in Sales OS that Zoho does not have yet (Zoho read-only): the page says so.
    const waiting = localStatusOf(await deps.stores.overlay?.getRecord("lead", req.params.id).catch(() => null));
    // Seen before: the same person or company among all leads, converted and closed ones included (banner on the lead page).
    const l0 = lead as { email?: string; phone?: string };
    // A salesperson only sees their own leads elsewhere in the app: for anyone else's lead the banner says what matched, what
    // became of it, who handled it and when, and nothing more.
    let canSee: ((l: ListedLead) => boolean) | undefined;
    if (isSalesperson(req)) {
      const mine = ownerKey(user(req));
      const assigned = new Set(await assignedLeadIds(deps, req).catch(() => [] as string[]));
      canSee = (l) => l.ownerId === mine || assigned.has(l.id);
    } else {
      const scope = await scopeOf(deps, req);
      if (!scope.all) { const allocs = await loadAllocations(deps); canSee = (l) => leadInScope(scope, l.ownerId, allocs[l.id]); }
    }
    const related = await findRelatedLeads(deps, { id: req.params.id, email: l0.email, phone: l0.phone },
      { ownerNames: new Map([...(await allUserNames()), ...(await ownerNames())]), ...(canSee ? { canSee } : {}) });
    // raw provider payloads stay server-side
    return {
      related,
      lead: { ...lead, ...extra, ...(waiting ? { rawStatus: waiting.to, statusWaiting: { zohoStatus: waiting.baseline, at: waiting.at, by: waiting.byName ?? waiting.by } } : {}), form: parseLeadForm(lead as never), lastActivityAt, research: researchSummary(research, (lead as { company?: string }).company, lead as ListedLead, deps.config, (await loadFreeFacts(deps))[req.params.id]), freeFacts: (await loadFreeFacts(deps))[req.params.id] ?? null, titleRole: titleRole((typeof profile.fields.title?.value === "string" && profile.fields.title.value.trim()) || (lead as { title?: string }).title || (await loadFreeFacts(deps))[req.params.id]?.title), ownerName: (lead as { ownerId?: string }).ownerId ? ((await ownerNames()).get((lead as { ownerId: string }).ownerId) ?? null) : null }, profile, history: history.map((r) => { const { data: _d, ...h } = r; return { ...h, hasContact: hasContact(r) }; }), revealedContacts: contacts,
      manualLinkedin: manualLinkedin ? (JSON.parse(manualLinkedin) as { url: string; by: string; at: string }) : null,
      research: {
        latest: research[0] ?? null,
        /** Latest row with research data (the latest row may be a newer skipped or failed one). */
        lastDone: research.find((x) => x.status === "done") ?? null,
        history: research.map(slimResearch),
      },
    };
  });

  /** A rep pastes the contact's LinkedIn profile. Stored in Sales OS only (Zoho stays read-only). Empty url clears it. */
  api.post<{ Params: { id: string }; Body: { url?: string } | undefined }>("/leads/:id/linkedin", async (req) => {
    await loadOwnedRecord(deps, req, { type: "lead", id: req.params.id });
    const raw = (req.body?.url ?? "").trim();
    if (!raw) { await deps.stores.kv.set(linkedinKey(req.params.id), ""); return { manualLinkedin: null }; }
    const url = normalizeLinkedin(raw);
    if (!url) throw new HttpError(400, "invalid_linkedin", { message: "Paste a LinkedIn profile link, like https://www.linkedin.com/in/name" });
    const v = { url, by: user(req).id, at: deps.clock.now().toISOString() };
    await deps.stores.kv.set(linkedinKey(req.params.id), JSON.stringify(v));
    return { manualLinkedin: v };
  });

  api.post<{ Params: { id: string }; Body: { force?: boolean; includeExcluded?: boolean } | undefined }>("/leads/:id/research", async (req, reply) => {
    const force = req.body?.force === true;
    const includeExcluded = force && req.body?.includeExcluded === true;
    if ((force || req.body?.includeExcluded === true) && isSalesperson(req)) throw new HttpError(403, "forbidden", { message: "Only managers and admins can run this again now or for a skipped status." });
    const lead = await loadOwnedRecord(deps, req, { type: "lead", id: req.params.id });
    const res = await evaluateLead(deps, req.params.id, { reason: "on_demand", requestedBy: user(req).id, force, includeExcluded, lead: lead as never });
    const code = res.status === "queued" ? 202 : res.status === "research_capped" ? 429 : 200;
    return reply.code(code).send(res);
  });

  api.post<{ Params: { id: string; rid: string }; Body: { part?: unknown; verdict?: unknown; note?: unknown } | undefined }>("/leads/:id/research/:rid/feedback", async (req) => {
    await loadOwnedRecord(deps, req, { type: "lead", id: req.params.id });
    const b = req.body ?? {};
    const part = String(b.part ?? "") as FeedbackPart;
    if (!FEEDBACK_PARTS.includes(part)) throw new HttpError(400, "invalid part", { parts: FEEDBACK_PARTS });
    if (b.verdict !== null && b.verdict !== "correct" && b.verdict !== "wrong") throw new HttpError(400, "verdict must be correct, wrong or null");
    const rec = await deps.stores.research.get(req.params.rid);
    if (!rec || rec.zohoLeadId !== req.params.id) throw new HttpError(404, "research not found");
    const note = typeof b.note === "string" && b.note.trim() ? b.note.trim().slice(0, 500) : undefined;
    const entry = b.verdict === null ? null : { verdict: b.verdict as "correct" | "wrong", by: user(req).id, byName: user(req).name, at: deps.clock.now().toISOString(), ...(note ? { note } : {}) };
    const updated = await deps.stores.research.setFeedback(rec.id, part, entry);
    return { feedback: updated?.feedback ?? {} };
  });

  api.post<{ Params: { id: string }; Body: { apolloId?: string; linkedinUrl?: string; name?: string } | undefined }>("/leads/:id/contacts/reveal", async (req, reply) => {
    if (isSalesperson(req)) throw new HttpError(403, "forbidden", { message: "Revealing contacts (1 Apollo credit each) is for managers and admins only" });
    const lead = await loadOwnedRecord(deps, req, { type: "lead", id: req.params.id }) as never as Parameters<typeof companyDomainOf>[0];
    const b = req.body ?? {};
    const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 300) : undefined);
    const domain = companyDomainOf(lead, deps.config.enrichment.gate.freeMailDomains);
    const q = { apolloId: str(b.apolloId), linkedinUrl: str(b.linkedinUrl), name: str(b.name), domain };
    const res = await revealContact(deps, req.params.id, Object.fromEntries(Object.entries(q).filter(([, v]) => v)) as never, user(req).id);
    const code = res.status === "capped" ? 429 : res.status === "invalid" ? 400 : res.status === "unavailable" ? 503 : 200;
    return reply.code(code).send(res);
  });

  api.post<{ Params: { id: string }; Body: { force?: boolean; includeExcluded?: boolean; override?: boolean } | undefined }>("/leads/:id/enrich", async (req, reply) => {
    const force = req.body?.force === true;
    const includeExcluded = force && req.body?.includeExcluded === true;
    const override = req.body?.override === true;
    // Salespeople enrich their own leads (loadOwnedRecord), inside the daily limits (per person and overall). Going past the
    // research verdict, the refresh window or the skipped statuses stays with managers and admins.
    if ((force || override || req.body?.includeExcluded === true) && isSalesperson(req)) throw new HttpError(403, "forbidden", { message: "Force and enrich anyway are for managers and admins only" });
    const lead = await loadOwnedRecord(deps, req, { type: "lead", id: req.params.id });
    let gate: { outcome: string; reasons: string[] } | undefined;
    if (deps.config.enrichment.gate.enabled) {
      gate = effectiveRow(await deps.stores.research.forLead(req.params.id, 20))?.gate;
      if (!override && !gate) return reply.code(409).send({ status: "research_required", providers: [] });
      if (!override && gate?.outcome === "hold") return reply.code(409).send({ status: "gate_hold", gate, providers: [] });
    }
    const res = await enqueueEnrichment(deps, req.params.id, {
      reason: "on_demand", requestedBy: user(req).id, force, includeExcluded, lead: lead as never,
    });
    if (override && deps.config.enrichment.gate.enabled && res.status === "queued") await auditOverride(req.params.id, user(req).id, gate, auditSource(req));
    const code = res.status === "queued" ? 202 : res.status === "capped" || res.status === "user_capped" || res.status === "too_soon" ? 429 : 200;
    return reply.code(code).send(res);
  });

  // Held queue: a person approves (lead passes, ready to call; no paid lookup until Enrich) or rejects (stays held, leaves the queue).
  api.post<{ Params: { id: string }; Body: { decision?: string; note?: string } | undefined }>("/leads/:id/review", async (req, reply) => {
    if (isSalesperson(req)) throw new HttpError(403, "forbidden", { message: "Approving or rejecting held leads is for managers and admins only" });
    const decision = req.body?.decision;
    if (decision !== "approve" && decision !== "reject") throw new HttpError(400, "invalid", { message: "decision must be approve or reject" });
    await loadOwnedRecord(deps, req, { type: "lead", id: req.params.id });
    const rec = effectiveRow(await deps.stores.research.forLead(req.params.id, 20));
    if (!rec?.gate || rec.gate.outcome !== "hold") return reply.code(409).send({ status: "not_held" });
    const note = typeof req.body?.note === "string" && req.body.note.trim() ? req.body.note.trim().slice(0, 300) : undefined;
    const review = { decision, by: user(req).name ?? user(req).id, at: deps.clock.now().toISOString(), ...(note ? { note } : {}), heldFor: rec.gate.reasons } as const;
    const gate = decision === "approve"
      ? { ...rec.gate, outcome: "pass" as const, reasons: [], tierReason: `Approved by ${review.by}`, matchedSignals: [...new Set([...rec.gate.matchedSignals, "approved_in_review"])], review }
      : { ...rec.gate, review };
    await deps.stores.research.setGate(rec.id, gate);
    await deps.stores.audit.append({
      record: { type: "lead", id: req.params.id }, action: `gate.review.${decision}`,
      fields: { gate: { before: "hold", after: gate.outcome } }, source: auditSource(req), workflowVersion: deps.env.WORKFLOW_VERSION,
      actorType: "human", actorId: user(req).id, reason: (decision === "approve" ? "Approved held lead" : "Rejected held lead") + " (held: " + rec.gate.reasons.join(", ") + ")" + (note ? ": " + note : ""),
    });
    await deps.stores.kv.set(`brief:lead:${req.params.id}`, "");
    return reply.send({ status: decision === "approve" ? "approved" : "rejected", gate });
  });

  api.get("/enrichment/usage", async (req) => {
    // The audit's wrong[] names leads and their contradicted facts: only for people who see every lead.
    const seesAll = !isSalesperson(req) && (await scopeOf(deps, req)).all;
    const audit = await latestAudit(deps);
    const e = deps.config.enrichment;
    const day = utcDay(deps.clock.now());
    return {
      day,
      providers: activeEnrichers(deps).map((x) => x.provider),
      caps: { new: e.newLeadDailyCap, backfill: e.backfillDailyCap, on_demand: e.onDemandDailyCap, on_demand_per_user: e.onDemandPerUserDailyCap },
      used: await deps.stores.enrichment.creditsUsed(day),
      queue: await deps.stores.enrichment.countByStatus(),
      refreshDays: e.refreshDays,
      strategy: e.providerStrategy,
      research: {
        enabled: e.research.enabled, available: researchAvailable(deps),
        /** A manager paused paid research (see /research/pause): research buttons say so instead of "limit reached". */
        paused: (await getResearchPause(deps)).paused,
        model: deps.env.RESEARCH_LLM_MODEL ?? deps.env.LLM_MODEL,
        caps: { new: e.research.newLeadDailyCap, backfill: e.research.backfillDailyCap, on_demand: e.research.onDemandDailyCap, monthly: e.research.monthlyCap },
        usedThisMonth: await researchUsedThisMonth(deps),
        month: monthRange(deps.clock.now())[0].slice(0, 7),
        maxWebSearches: e.research.maxWebSearches, refreshDays: e.research.refreshDays,
        /** Human feedback per part: correct / wrong counts (accuracy = correct / (correct + wrong)). */
        accuracy: await deps.stores.research.feedbackStats(),
        /** Weekly AI fact-check audit of a random sample of researched leads. */
        audit: audit && !seesAll ? { ...audit, wrong: [] } : audit,
      },
      gate: {
        enabled: e.gate.enabled, minPreScore: e.gate.minPreScore, maxEmployees: e.gate.maxEmployees,
        holdPublicCompanies: e.gate.holdPublicCompanies, requireUsPresence: e.gate.requireUsPresence,
        treatUnknownDmAs: e.gate.treatUnknownDmAs, researchByStatus: await deps.stores.research.countByStatus() },
    };
  });
}

const linkedinKey = (leadId: string) => `lead:linkedin:${leadId}`;
/** https://<any>.linkedin.com/in/<slug> -> https://www.linkedin.com/in/<slug>; anything else -> null. */
export function normalizeLinkedin(raw: string): string | null {
  let u: URL;
  try { u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`); } catch { return null; }
  if (!/(^|\.)linkedin\.com$/i.test(u.hostname)) return null;
  const m = u.pathname.match(/^\/in\/([^/?#]{2,100})/i);
  return m ? `https://www.linkedin.com/in/${m[1]}` : null;
}
