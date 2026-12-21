/**
 * Lead tracker (department head view): the full flow of each lead and what each salesperson did, read from what Sales OS already has.
 * Strictly read-only: nothing is written to Zoho, the dialer, Fireflies or WhatsApp, and nothing is sent.
 *
 * Where each fact comes from (only existing, supported integrations):
 * - Lead, owner, status, quote (converted Deal amount), open follow-up task: Zoho CRM via the lead mirror / CrmPort (read-only).
 * - Calls: the calls logged on the lead in Zoho (the dialer at calls.usaindiacfo.com logs its calls there, with notes and recording),
 *   plus the calls Sales OS allocation saw from the dialer / console (Assignment.calls).
 * - Email / WhatsApp / LinkedIn: activities logged in Zoho or recorded when a rep marked an approved draft as sent in Sales OS.
 *   Sales OS has no WhatsApp or mailbox integration: a message sent outside Sales OS and not logged in Zoho is invisible here, so
 *   "none recorded" never means "not sent".
 * - Meeting notes: Fireflies meetings Sales OS linked to the lead (conversation store; summary, action items, transcript link).
 * - Class / tier and ability to pay: allocation tier or the research gate; research revenue estimate; budget signal from Fireflies.
 * - Salesperson actions in Sales OS: the activity log.
 *
 * Every value is either a fact with its source or null with a reason in `unknowns`. Nothing is guessed.
 */
import type { Deps } from "../deps.js";
import type { Assignment } from "../core/allocation.js";
import { tierOfPriority } from "../core/gate.js";
import { statusGroup, type StatusGroup } from "../core/status-groups.js";
import type { Activity, Lead } from "../schemas/canonical.js";
import type { ActivityEntry, CallLogEntry, ListedLead } from "../ports/index.js";
import { loadAll, loadConfig } from "./allocation.js";
import { mirrorReady } from "./lead-mirror.js";
import { ownerNamer, repForOwner } from "./sales-report.js";

const DAY_MS = 86_400_000;
/** Two call records less than this apart are the same call seen twice (dialer + Zoho log). */
const SAME_CALL_MS = 120_000;
export const TRACKER_MAX_LEADS = 1000;
export const TRACKER_MAX_DAYS = 92;
const MESSAGE_CHANNELS = ["email", "whatsapp", "linkedin"] as const;
type MessageChannel = (typeof MESSAGE_CHANNELS)[number];

export type StepState = "done" | "not_recorded" | "unknown" | "not_applicable";
export interface FlowStep { key: string; label: string; state: StepState; at: string | null; detail: string | null; source: string }

export interface TrackedCall {
  at: string; direction: "inbound" | "outbound" | "missed" | null; by: string | null; durationSec: number | null;
  result: string | null; notes: string | null; recordingUrl: string | null; source: "zoho" | "dialer" | "console";
}
export interface TrackedMessage { at: string; channel: MessageChannel; by: string | null; subject: string | null; outcome: string | null; source: "zoho_or_sales_os" }
export interface TrackedMeeting { at: string; title: string | null; summary: string; actionItems: string[]; transcriptUrl: string | null; budgetSignal: string | null }
export interface TrackedAction { at: string; who: string; what: string; ok: boolean }

export interface LeadTrack {
  id: string; name: string; company: string | null;
  owner: { key: string | null; name: string | null };
  createdAt: string | null;
  classification: { tier: "A" | "B" | "C" | null; reason: string | null; source: string | null };
  abilityToPay: {
    /** Research: annual revenue in USD and whether a source stated it or it is the model's estimate. */
    revenueUsd: number | null; revenueRange: string | null; revenueBasis: string | null; businessStage: string | null;
    /** Fireflies discovery extraction: "unknown" | "mentioned" | "confirmed", latest meeting. */
    budgetSignal: string | null;
    /** Zoho client category / segment as entered by the team. */
    clientCategory: string | null; segment: string | null;
  };
  calls: TrackedCall[] | null;
  firstCall: { at: string; by: string | null } | null;
  messages: TrackedMessage[] | null;
  emailAfterCall: { at: string; minutesAfterCall: number } | null;
  whatsapp: { count: number; last: string | null } | null;
  followUps: { count: number; openTaskDue: string | null } | null;
  meetings: TrackedMeeting[] | null;
  notes: Array<{ at: string; title: string; body: string }>;
  actions: TrackedAction[] | null;
  quote: { amount: number; stage: string | null } | null;
  status: { raw: string | null; group: StatusGroup | null; converted: boolean; dealStage: string | null; outcome: string | null };
  flow: FlowStep[];
  /** Plain words for every fact Sales OS could not find or read. */
  unknowns: string[];
}

export interface TrackerRow {
  id: string; name: string; company: string | null; ownerKey: string; ownerName: string; createdAt: string | null;
  tier: "A" | "B" | "C" | null; called: boolean; calls: number; firstCallAt: string | null; minutesToFirstCall: number | null;
  emails: number; whatsapps: number; minutesCallToEmail: number | null; followUpDue: string | null;
  quote: number | null; status: string | null; group: StatusGroup | null; converted: boolean;
}
export interface TrackerRep {
  key: string; name: string; leads: number; called: number; notCalled: number; avgMinutesToFirstCall: number | null;
  emailsMarked: number; leadsWithEmailAfterCall: number; whatsappsMarked: number; followUpsOpen: number;
  quoted: number; quotedValue: number; converted: number; byGroup: Partial<Record<StatusGroup, number>>;
}
export interface TrackerOverview {
  available: boolean; generatedAt: string; days: number; from: string; capped: boolean;
  reps: TrackerRep[]; leads: TrackerRow[];
  /** Integration gaps the department head should know about (shown on the page, never hidden). */
  gaps: string[];
}

// ---------------------------------------------------------------- helpers
const leadName = (l: Pick<Lead, "firstName" | "lastName">) => [l.firstName, l.lastName].filter(Boolean).join(" ") || l.lastName || "(no name)";
const minutesBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 60_000);
const isMessageChannel = (c: unknown): c is MessageChannel => typeof c === "string" && (MESSAGE_CHANNELS as readonly string[]).includes(c);

/** Zoho calls plus the allocation's own call records, without counting the same call twice; newest first. */
export function mergeCalls(zoho: CallLogEntry[] | null, alloc: Assignment["calls"] | undefined, repName: (k: string) => string): TrackedCall[] {
  const out: TrackedCall[] = (zoho ?? []).map((c) => ({
    at: c.at, direction: c.direction, by: c.by ?? null, durationSec: c.durationSec ?? null, result: c.result ?? null,
    notes: c.notes ?? null, recordingUrl: c.recordingUrl ?? null, source: "zoho" as const,
  }));
  for (const c of alloc ?? []) {
    if (out.some((z) => Math.abs(Date.parse(z.at) - Date.parse(c.at)) < SAME_CALL_MS)) continue;
    out.push({ at: c.at, direction: "outbound", by: c.rep ? repName(c.rep) : null, durationSec: c.durationSec ?? null, result: c.outcome ?? null,
      notes: null, recordingUrl: c.recordingUrl ?? null, source: c.source === "console" ? "console" : "dialer" });
  }
  return out.sort((a, b) => b.at.localeCompare(a.at));
}

/** The first call that tried to reach the lead (a missed call from the lead is not one). */
export function firstOutreachCall(calls: TrackedCall[]): TrackedCall | null {
  return calls.filter((c) => c.direction !== "missed" && c.direction !== "inbound").reduce<TrackedCall | null>((m, c) => (!m || c.at < m.at ? c : m), null);
}

function toMessages(acts: Activity[]): TrackedMessage[] {
  return acts.filter((a) => isMessageChannel(a.channel) && a.type !== "call" && a.type !== "task" && a.type !== "note")
    .map((a) => ({ at: a.timestamp, channel: a.channel as MessageChannel, by: a.ownerId ?? null, subject: a.subject ?? null, outcome: a.outcome ?? null, source: "zoho_or_sales_os" as const }))
    .sort((a, b) => b.at.localeCompare(a.at));
}

function budgetOf(extraction: unknown): string | null {
  const fields = (extraction as { fields?: Array<{ field?: string; name?: string; value?: unknown }> } | null)?.fields;
  const f = Array.isArray(fields) ? fields.find((x) => (x.field ?? x.name) === "budgetSignal") : undefined;
  return typeof f?.value === "string" ? f.value : null;
}

// ---------------------------------------------------------------- one lead
export async function leadTrack(deps: Deps, id: string): Promise<LeadTrack | null> {
  const unknowns: string[] = [];
  const lead = await deps.crm.getLead(id);
  if (!lead) return null;
  const cfg = await loadConfig(deps);
  const users = await deps.crm.listUsers().catch(() => []);
  const nameOf = await ownerNamer(deps, cfg.reps, users);
  const alloc = (await loadAll(deps).catch(() => ({} as Record<string, Assignment>)))[id];
  const ownerKey = alloc?.rep ?? repForOwner(cfg.reps, users, lead.ownerId)?.key ?? lead.ownerId ?? null;

  // Calls (Zoho log, where the dialer writes) + allocation call records.
  let zohoCalls: CallLogEntry[] | null = null;
  if (!deps.crm.callLog) unknowns.push("Calls: the CRM connection cannot list calls, so only calls the dialer reported to Sales OS are shown.");
  else {
    try { zohoCalls = await deps.crm.callLog({ type: "lead", id }, 100); }
    catch (err) { unknowns.push(`Calls: Zoho could not be read just now (${err instanceof Error ? err.message : String(err)}).`); }
  }
  const callsKnown = zohoCalls !== null || (alloc?.calls?.length ?? 0) > 0;
  const calls = callsKnown ? mergeCalls(zohoCalls, alloc?.calls, nameOf) : null;
  const first = calls ? firstOutreachCall(calls) : null;

  // Messages (email / WhatsApp / LinkedIn) logged in Zoho or marked sent in Sales OS.
  let messages: TrackedMessage[] | null = null;
  try { messages = toMessages(await deps.crm.recentActivities({ type: "lead", id }, 100)); }
  catch (err) { unknowns.push(`Messages: activities could not be read (${err instanceof Error ? err.message : String(err)}).`); }
  if (messages) messages = messages.map((m) => ({ ...m, by: m.by ? nameOf(repForOwner(cfg.reps, users, m.by)?.key ?? m.by) : null }));
  const emailAfter = first && messages
    ? messages.filter((m) => m.channel === "email" && m.at >= first.at).reduce<TrackedMessage | null>((x, m) => (!x || m.at < x.at ? m : x), null)
    : null;
  const wa = messages?.filter((m) => m.channel === "whatsapp") ?? null;

  // Fireflies meetings linked to this lead.
  let meetings: TrackedMeeting[] | null = null;
  if (!deps.stores.conversations.forRecord) unknowns.push("Meetings: this store cannot list Fireflies meetings by lead.");
  else {
    const convs = await deps.stores.conversations.forRecord({ type: "lead", id }, 20).catch(() => null);
    if (!convs) unknowns.push("Meetings: Fireflies meetings could not be read just now.");
    meetings = convs?.map((c) => {
      const ex = c.extraction as { actionItems?: unknown; title?: unknown } | null;
      return { at: c.meetingTime, title: typeof ex?.title === "string" ? ex.title : null, summary: c.summary,
        actionItems: Array.isArray(ex?.actionItems) ? ex!.actionItems.filter((x): x is string => typeof x === "string") : [],
        transcriptUrl: c.transcriptUrl ?? null, budgetSignal: budgetOf(c.extraction) };
    }) ?? null;
  }

  const notes = deps.stores.overlay ? (await deps.stores.overlay.notesFor({ type: "lead", id }).catch(() => []))
    .map((n) => ({ at: n.createdAt, title: n.title, body: n.body })).reverse() : [];

  // Salesperson actions in Sales OS (activity log): changes only, never page views.
  let actions: TrackedAction[] | null = null;
  if (deps.stores.activity) {
    const r = await deps.stores.activity.list({ lead: id, limit: 100 }).catch(() => null);
    actions = r ? r.items.filter((e) => e.actorType !== "webhook").map((e) => ({ at: e.at, who: e.actorName ?? e.actorId, what: e.label, ok: e.ok })) : null;
    if (!r) unknowns.push("Actions: the Sales OS activity log could not be read just now.");
  } else unknowns.push("Actions: the Sales OS activity log is not available on this server.");

  // Class / tier and ability to pay.
  const research = (await deps.stores.research.forLead(id, 5).catch(() => [])).find((r) => r.status === "done" || r.gate);
  const gateTier = tierOfPriority(research?.gate?.priority);
  const tier = alloc?.tier ?? gateTier ?? null;
  const details = (research?.data as { details?: Record<string, unknown> } | undefined)?.details;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v : null);
  const revenueUsd = typeof details?.annualRevenueUsd === "number" ? details.annualRevenueUsd : null;
  const budgetSignal = meetings?.map((m) => m.budgetSignal).find((b) => b !== null) ?? null;
  if (!tier) unknowns.push("Class / tier: not set by allocation and no research verdict yet.");
  if (revenueUsd === null && !str(details?.revenueRange) && !budgetSignal) unknowns.push("Ability to pay: no revenue figure from research and no budget signal from a Fireflies meeting.");

  // Quote: the amount of the Deal this lead became (amounts of 1 or less are Zoho placeholders).
  const quote = lead.deal?.amount && lead.deal.amount > 1 ? { amount: lead.deal.amount, stage: lead.deal.stage ?? null } : null;
  if (!quote) unknowns.push(lead.converted
    ? "Quote: the Deal has no amount Sales OS can read."
    : "Quote: no Deal yet. Quotes sent before conversion are not recorded in Zoho fields Sales OS reads.");

  const raw = (lead as ListedLead).rawStatus ?? lead.legacyStatus ?? lead.status ?? null;
  const followUpsCount = calls && messages && first ? calls.filter((c) => c.at > first.at && c.direction !== "missed").length + messages.filter((m) => m.at > first.at).length : null;
  const openTaskDue = lead.followUpAt ?? null;
  if (messages && !messages.length) unknowns.push("Email / WhatsApp: none recorded. Sales OS only sees messages logged in Zoho or marked sent in Sales OS; it has no WhatsApp or mailbox connection.");

  const step = (key: string, label: string, state: StepState, at: string | null, detail: string | null, source: string): FlowStep => ({ key, label, state, at, detail, source });
  const lastMeeting = meetings?.[0];
  const flow: FlowStep[] = [
    step("assigned", "Assigned", ownerKey ? "done" : "unknown", alloc?.assignedAt ?? (lead as ListedLead).createdAt ?? null, ownerKey ? nameOf(ownerKey) : null, alloc ? "Sales OS allocation" : "Zoho owner"),
    step("called", "Called", calls === null ? "unknown" : first ? "done" : "not_recorded", first?.at ?? null, first?.by ? `by ${first.by}` : null, "Zoho call log (dialer) / Sales OS"),
    step("email", "Email after call", !first ? "not_applicable" : messages === null ? "unknown" : emailAfter ? "done" : "not_recorded",
      emailAfter?.at ?? null, emailAfter && first ? `${minutesBetween(first.at, emailAfter.at)} min after the first call` : null, "Zoho activities / marked sent in Sales OS"),
    step("followup", "Follow-ups", followUpsCount === null ? (first ? "unknown" : "not_applicable") : followUpsCount > 0 ? "done" : "not_recorded",
      null, followUpsCount !== null ? `${followUpsCount} after the first call${wa?.length ? `, ${wa.length} WhatsApp` : ""}` : null, "Calls + messages"),
    step("meeting", "Meeting (Fireflies)", meetings === null ? "unknown" : lastMeeting ? "done" : "not_recorded", lastMeeting?.at ?? null, lastMeeting ? `${meetings!.length} meeting(s)` : null, "Fireflies"),
    step("quote", "Quoted", quote ? "done" : "unknown", null, quote ? `${quote.amount.toLocaleString("en-US")}` : null, "Zoho Deal amount"),
    step("status", "Current status", raw ? "done" : "unknown", lead.modifiedAt ?? null, [raw, lead.deal?.stage].filter(Boolean).join(" · ") || null, "Zoho"),
  ];

  return {
    id, name: leadName(lead), company: lead.company || null,
    owner: { key: ownerKey, name: ownerKey ? nameOf(ownerKey) : null },
    createdAt: (lead as ListedLead).createdAt ?? null,
    classification: { tier, reason: alloc?.tierReason ?? research?.gate?.tierReason ?? null, source: alloc?.tier ? "Sales OS allocation" : gateTier ? "Research gate" : null },
    abilityToPay: { revenueUsd, revenueRange: str(details?.revenueRange), revenueBasis: str(details?.revenueBasis), businessStage: str(details?.businessStage), budgetSignal,
      clientCategory: lead.clientCategory ?? null, segment: lead.leadSegment ?? null },
    calls, firstCall: first ? { at: first.at, by: first.by } : null, messages,
    emailAfterCall: emailAfter && first ? { at: emailAfter.at, minutesAfterCall: minutesBetween(first.at, emailAfter.at) } : null,
    whatsapp: wa ? { count: wa.length, last: wa[0]?.at ?? null } : null,
    followUps: followUpsCount === null && !openTaskDue ? null : { count: followUpsCount ?? 0, openTaskDue },
    meetings, notes, actions, quote,
    status: { raw, group: statusGroup(raw), converted: lead.converted, dealStage: lead.deal?.stage ?? null, outcome: alloc?.outcome ?? null },
    flow, unknowns,
  };
}

// ---------------------------------------------------------------- overview (all leads, per salesperson)
/** Messages marked sent in Sales OS in the window, per lead (activity log `outreach.mark_sent`; details.channel). Newest first. */
async function markedSends(deps: Deps, fromIso: string): Promise<Map<string, Array<{ at: string; channel: MessageChannel }>>> {
  const out = new Map<string, Array<{ at: string; channel: MessageChannel }>>();
  if (!deps.stores.activity) return out;
  let before: string | undefined;
  for (let page = 0; page < 25; page++) {
    const r: { items: ActivityEntry[]; next: string | null } = await deps.stores.activity.list({ action: "outreach.mark_sent", from: fromIso, limit: 200, ...(before ? { before } : {}) });
    for (const e of r.items) {
      const ch = e.details?.channel;
      if (!e.ok || e.recordType !== "lead" || !e.recordId || !isMessageChannel(ch)) continue;
      (out.get(e.recordId) ?? out.set(e.recordId, []).get(e.recordId)!).push({ at: e.at, channel: ch });
    }
    if (!r.next) break;
    before = r.next;
  }
  return out;
}

export async function trackerOverview(deps: Deps, daysIn: number, inScope: (ownerId: string | null | undefined, alloc?: Assignment) => boolean): Promise<TrackerOverview> {
  const days = Math.min(TRACKER_MAX_DAYS, Math.max(1, Math.floor(Number.isFinite(daysIn) ? daysIn : 30)));
  const now = deps.clock.now();
  const from = new Date(now.getTime() - days * DAY_MS).toISOString();
  const gaps = [
    "WhatsApp: Sales OS has no WhatsApp connection. A WhatsApp message counts only when it was logged in Zoho or marked sent in Sales OS.",
    "Email: only emails logged in Zoho or marked sent in Sales OS are seen. Emails sent from a mailbox and not logged are not visible.",
    "Quotes: only the amount on the Zoho Deal a lead became is read. Quotes given before conversion are not recorded anywhere Sales OS reads.",
    "The table counts Sales OS 'marked sent' messages only; open a lead for its Zoho activities too.",
  ];
  const base = { generatedAt: now.toISOString(), days, from, gaps };
  if (!deps.stores.leadMirror || !(await mirrorReady(deps))) return { available: false, capped: false, reps: [], leads: [], ...base };

  const cfg = await loadConfig(deps);
  const users = await deps.crm.listUsers().catch(() => []);
  const nameOf = await ownerNamer(deps, cfg.reps, users);
  const allocs = await loadAll(deps).catch(() => ({} as Record<string, Assignment>));
  const patches = await deps.crm.leadPatchSnapshot?.();

  const leads: ListedLead[] = [];
  let cursor: string | null = "0";
  while (cursor !== null && leads.length < TRACKER_MAX_LEADS) {
    const r: { items: ListedLead[]; nextCursor: string | null } = await deps.stores.leadMirror.query({ createdAfter: from, order: "created_desc", limit: 500, cursor, omit: ["description", "consent"] });
    const items = deps.crm.applyLeadPatches && patches?.size ? await deps.crm.applyLeadPatches(r.items, patches) : r.items;
    leads.push(...items.filter((l) => inScope(l.ownerId, allocs[l.id])));
    cursor = r.nextCursor;
  }
  const capped = cursor !== null;
  const kept = leads.slice(0, TRACKER_MAX_LEADS);

  const research = await deps.stores.research.forLeads(kept.filter((l) => !allocs[l.id]?.tier).map((l) => l.id), { slim: true }).catch(() => ({} as Record<string, never[]>));
  const sends = await markedSends(deps, from).catch(() => new Map<string, Array<{ at: string; channel: MessageChannel }>>());

  const rows: TrackerRow[] = kept.map((l) => {
    const a = allocs[l.id];
    const ownerKey = a?.rep ?? repForOwner(cfg.reps, users, l.ownerId)?.key ?? l.ownerId ?? "unassigned";
    const allocFirst = (a?.calls ?? []).reduce<string | null>((m, c) => (!m || c.at < m ? c.at : m), a?.firstCallAt ?? null);
    const zFirst = l.zohoCalls?.first ?? null;
    const firstCallAt = [allocFirst, zFirst].filter((x): x is string => !!x).sort()[0] ?? null;
    const callCount = Math.max(l.zohoCalls?.count ?? 0, a?.calls?.length ?? 0);
    const s = sends.get(l.id) ?? [];
    const firstEmailAfter = firstCallAt ? s.filter((x) => x.channel === "email" && x.at >= firstCallAt).map((x) => x.at).sort()[0] : undefined;
    const tier = a?.tier ?? tierOfPriority((research as Record<string, Array<{ gate?: { priority?: string } }>>)[l.id]?.[0]?.gate?.priority) ?? null;
    const raw = l.rawStatus ?? l.legacyStatus ?? null;
    const amount = l.deal?.amount && l.deal.amount > 1 ? l.deal.amount : null;
    const created = l.createdAt ?? null;
    return {
      id: l.id, name: leadName(l), company: l.company || null, ownerKey, ownerName: ownerKey === "unassigned" ? "Unassigned" : nameOf(ownerKey), createdAt: created,
      tier, called: !!firstCallAt || callCount > 0, calls: callCount, firstCallAt,
      minutesToFirstCall: firstCallAt && (a?.assignedAt ?? created) ? Math.max(0, minutesBetween((a?.assignedAt ?? created)!, firstCallAt)) : null,
      emails: s.filter((x) => x.channel === "email").length, whatsapps: s.filter((x) => x.channel === "whatsapp").length,
      minutesCallToEmail: firstCallAt && firstEmailAfter ? minutesBetween(firstCallAt, firstEmailAfter) : null,
      followUpDue: l.followUpAt ?? null, quote: amount, status: raw, group: statusGroup(raw), converted: l.converted,
    };
  });

  const byRep = new Map<string, TrackerRep & { _mins: number[] }>();
  for (const r of rows) {
    let x = byRep.get(r.ownerKey);
    if (!x) byRep.set(r.ownerKey, x = { key: r.ownerKey, name: r.ownerName, leads: 0, called: 0, notCalled: 0, avgMinutesToFirstCall: null, emailsMarked: 0,
      leadsWithEmailAfterCall: 0, whatsappsMarked: 0, followUpsOpen: 0, quoted: 0, quotedValue: 0, converted: 0, byGroup: {}, _mins: [] });
    x.leads++;
    if (r.called) x.called++; else x.notCalled++;
    if (r.minutesToFirstCall !== null) x._mins.push(r.minutesToFirstCall);
    x.emailsMarked += r.emails; x.whatsappsMarked += r.whatsapps;
    if (r.minutesCallToEmail !== null) x.leadsWithEmailAfterCall++;
    if (r.followUpDue) x.followUpsOpen++;
    if (r.quote !== null) { x.quoted++; x.quotedValue += r.quote; }
    if (r.converted) x.converted++;
    const g = r.group ?? "other";
    x.byGroup[g] = (x.byGroup[g] ?? 0) + 1;
  }
  const reps = [...byRep.values()].map(({ _mins, ...x }) => ({ ...x, avgMinutesToFirstCall: _mins.length ? Math.round(_mins.reduce((a, b) => a + b, 0) / _mins.length) : null }))
    .sort((a, b) => b.leads - a.leads);
  return { available: true, capped, reps, leads: rows, ...base };
}
