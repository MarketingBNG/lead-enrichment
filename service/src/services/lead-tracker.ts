/**
 * Lead tracker (department head view): the full flow of each lead and what each salesperson did, read from what Sales OS already has.
 * Strictly read-only: nothing is written to Zoho, the dialer, Fireflies or WhatsApp, and nothing is sent.
 *
 * Where each fact comes from (only existing, supported integrations):
 * - Lead, owner, status, quote (converted Deal amount), open follow-up task: Zoho CRM via the lead mirror / CrmPort (read-only).
 * - Calls: the calls logged on the lead in Zoho (the dialer at calls.usaindiacfo.com logs its calls there, with notes and recording),
 *   plus the calls Sales OS allocation saw from the dialer / console (Assignment.calls).
 * - Email / WhatsApp / LinkedIn: messages a rep marked as sent in Sales OS (local activities; Zoho's activity read covers calls
 *   and tasks only, not Zoho emails), plus email from connected mailboxes (services/mail-log.ts) when one is connected. A mailbox
 *   email and a "marked sent" entry for the same send are shown once. Sales OS has no WhatsApp integration: "none recorded" never
 *   means "not sent".
 * - Meeting notes: Fireflies meetings Sales OS linked to the lead (conversation store; summary, action items, transcript link).
 * - Class / tier and ability to pay: allocation tier or the research gate; research revenue estimate; budget signal from Fireflies.
 * - Salesperson actions in Sales OS: not repeated here; the console reuses the lead page's Activity card (GET /activity?lead=).
 *
 * Every value is either a fact with its source or null with a reason in `unknowns`. Nothing is guessed.
 */
import type { Deps } from "../deps.js";
import type { Assignment } from "../core/allocation.js";
import { ownCalls } from "../core/booked-call.js";
import { tierOfPriority } from "../core/gate.js";
import { statusGroup, type StatusGroup } from "../core/status-groups.js";
import type { Activity, Lead } from "../schemas/canonical.js";
import type { ActivityEntry, CallLogEntry, ListedLead } from "../ports/index.js";
import { loadAll, loadConfig } from "./allocation.js";
import { mirrorReady } from "./lead-mirror.js";
import { ownerNamer, repForOwner } from "./sales-report.js";
import { coveredSince, mailCoverage, mailForLead, mailSince, mailStats, reliableAfterCall, type MailEntry } from "./mail-log.js";
import type { MailboxCoverage } from "../ports/index.js";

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
export interface TrackedMessage {
  at: string; channel: MessageChannel; by: string | null; subject: string | null; outcome: string | null;
  /** out = from the salesperson; in = from the lead (mailbox only). */
  direction: "out" | "in";
  /** sales_os_marked = a rep marked it sent (time = when marked); mailbox = read from a connected mailbox. */
  source: "sales_os_marked" | "mailbox";
  /** A mailbox email the rep also marked sent in Sales OS (one send, shown once). */
  alsoMarkedSent?: boolean;
  /** Mailbox only: "server" = the provider's own time; "header" = the sender's Date header (not used for timing). */
  timeSource?: "server" | "header";
}
/** reliable: mailbox time, clearly after the call; approximate: only a "marked sent" time (when the rep clicked). */
export type EmailTiming = "reliable" | "approximate";
export interface TrackedMeeting { at: string; title: string | null; summary: string; actionItems: string[]; transcriptUrl: string | null; budgetSignal: string | null }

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
  emailAfterCall: { at: string; minutesAfterCall: number; timing: EmailTiming; source: TrackedMessage["source"] } | null;
  /** Whether a mailbox is connected (null: none; then email is only what reps marked sent). */
  mailbox: {
    provider: string; lastSyncAt: string | null;
    /** false while any mailbox is not fully read. */ complete: boolean;
    /** Every mailbox read from coveredFrom to coveredTo (null when not complete, or no known limit). */ coveredFrom: string | null; coveredTo: string | null;
    /** Whether a missing email after this lead's first call (else its creation) really means none. */ coversLead: boolean;
    coverage: MailboxCoverage[];
  } | null;
  whatsapp: { count: number; last: string | null } | null;
  followUps: { count: number; openTaskDue: string | null } | null;
  meetings: TrackedMeeting[] | null;
  notes: Array<{ at: string; title: string; body: string }>;
  quote: { amount: number; stage: string | null } | null;
  status: { raw: string | null; group: StatusGroup | null; converted: boolean; dealStage: string | null; outcome: string | null };
  flow: FlowStep[];
  /** Plain words for every fact Sales OS could not find or read. */
  unknowns: string[];
}

export interface TrackerRow {
  id: string; name: string; company: string | null; ownerKey: string; ownerName: string; createdAt: string | null;
  tier: "A" | "B" | "C" | null; called: boolean; calls: number; firstCallAt: string | null; minutesToFirstCall: number | null;
  /** Emails to the lead: marked sent + mailbox, the same send counted once. */
  emails: number; emailsMarked: number; emailsMailbox: number; emailsFromLead: number;
  whatsapps: number; minutesCallToEmail: number | null;
  /** null: no email after the first call; "unknown": an email exists but its timing vs the call is uncertain. */
  emailTiming: EmailTiming | "unknown" | null;
  followUpDue: string | null;
  /** Mailbox connected: whether every mailbox was read from this lead's first call (else creation) on. false = a missing email is unknown. null = no mailbox. */
  emailCovered: boolean | null;
  quote: number | null; status: string | null; group: StatusGroup | null; converted: boolean;
}
export interface TrackerRep {
  /** Average time to first call, follow-ups due and conversion per rep are already in the Sales, Speed to lead and Allocation reports. */
  key: string; name: string; leads: number; called: number; notCalled: number;
  emailsMarked: number; leadsWithEmailAfterCall: number; whatsappsMarked: number;
  /** Emails this person sent from their connected mailbox to leads in view (by sender, not lead owner). */
  mailboxEmailsSent: number;
  /** Leads with an email after the call whose timing is uncertain (not in leadsWithEmailAfterCall). */
  leadsEmailTimingUnknown: number;
  /** Some of this person's leads fall outside the mailbox coverage: their email counts are a lower bound. */
  emailCoveragePartial: boolean;
  quoted: number; quotedValue: number; byGroup: Partial<Record<StatusGroup, number>>;
}
export interface TrackerOverview {
  available: boolean; generatedAt: string; days: number; from: string; capped: boolean;
  reps: TrackerRep[]; leads: TrackerRow[];
  /** Integration gaps the department head should know about (shown on the page, never hidden). */
  gaps: string[];
  mailbox: { provider: string; lastSyncAt: string | null; ambiguous: number; unmatched: number; complete: boolean; verified: boolean;
    coveredFrom: string | null; coveredTo: string | null; /** Every mailbox read for the whole period of this view. */ coversView: boolean; coverage: MailboxCoverage[] } | null;
}

// ---------------------------------------------------------------- helpers
const leadName = (l: Pick<Lead, "firstName" | "lastName">) => [l.firstName, l.lastName].filter(Boolean).join(" ") || l.lastName || "(no name)";
const when = (iso: string) => new Date(iso).toISOString().replace("T", " ").slice(0, 16) + " UTC";
const minutesBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 60_000);
const isMessageChannel = (c: unknown): c is MessageChannel => typeof c === "string" && (MESSAGE_CHANNELS as readonly string[]).includes(c);

/** Zoho calls plus the allocation's own call records, without counting the same call twice; newest first. */
export function mergeCalls(zoho: CallLogEntry[] | null, alloc: Assignment["calls"] | undefined, repName: (k: string) => string, crmListWhole = zoho !== null): TrackedCall[] {
  const out: TrackedCall[] = (zoho ?? []).map((c) => ({
    at: c.at, direction: c.direction, by: c.by ?? null, durationSec: c.durationSec ?? null, result: c.result ?? null,
    notes: c.notes ?? null, recordingUrl: c.recordingUrl ?? null, source: "zoho" as const,
  }));
  for (const c of ownCalls(alloc, crmListWhole)) {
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
    .map((a) => ({ at: a.timestamp, channel: a.channel as MessageChannel, by: a.ownerId ?? null, subject: a.subject ?? null, outcome: a.outcome ?? null,
      direction: "out" as const, source: "sales_os_marked" as const }))
    .sort((a, b) => b.at.localeCompare(a.at));
}

/** A rep marks an email sent after sending it from their mailbox: a marked entry this close after (or just before) a mailbox email to the lead is the same send. */
export const MARKED_MATCH_AFTER_MS = 60 * 60_000;
export const MARKED_MATCH_BEFORE_MS = 5 * 60_000;
const sameSend = (mailAt: string, markedAt: string) => {
  const d = Date.parse(markedAt) - Date.parse(mailAt);
  return d <= MARKED_MATCH_AFTER_MS && d >= -MARKED_MATCH_BEFORE_MS;
};
/** Marked-sent messages + mailbox emails, each send once (a marked email matched to a mailbox email is dropped; the mailbox copy says so). Newest first. */
export function mergeEmails<T extends { at: string; channel: MessageChannel }>(marked: T[], mail: MailEntry[]): { marked: T[]; mail: Array<MailEntry & { alsoMarkedSent: boolean }> } {
  const used = new Set<number>();
  const out = mail.slice().sort((a, b) => a.at.localeCompare(b.at)).map((e) => {
    if (e.dir !== "out") return { ...e, alsoMarkedSent: false };
    const i = marked.findIndex((m, j) => !used.has(j) && m.channel === "email" && sameSend(e.at, m.at));
    if (i >= 0) used.add(i);
    return { ...e, alsoMarkedSent: i >= 0 };
  });
  return { marked: marked.filter((_, j) => !used.has(j)), mail: out.reverse() };
}

/** First email to the lead after the first call, and whether its timing can be trusted. */
export function emailAfterCallOf(msgs: TrackedMessage[], call: { at: string; durationSec: number | null }):
  { msg: TrackedMessage; timing: EmailTiming | "unknown" } | null {
  const first = msgs.filter((m) => m.channel === "email" && m.direction === "out" && m.at >= call.at).sort((a, b) => a.at.localeCompare(b.at))[0];
  if (!first) return null;
  if (first.source === "sales_os_marked") return { msg: first, timing: "approximate" };
  return { msg: first, timing: reliableAfterCall({ at: first.at, timeSource: first.timeSource ?? "header" }, call) ? "reliable" : "unknown" };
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
  const calls = callsKnown ? mergeCalls(zohoCalls, alloc?.calls, nameOf, zohoCalls !== null && !lead.converted) : null;
  const first = calls ? firstOutreachCall(calls) : null;

  // Messages (email / WhatsApp / LinkedIn) logged in Zoho or marked sent in Sales OS.
  let messages: TrackedMessage[] | null = null;
  try { messages = toMessages(await deps.crm.recentActivities({ type: "lead", id }, 100)); }
  catch (err) { unknowns.push(`Messages: activities could not be read (${err instanceof Error ? err.message : String(err)}).`); }
  if (messages) messages = messages.map((m) => ({ ...m, by: m.by ? nameOf(repForOwner(cfg.reps, users, m.by)?.key ?? m.by) : null }));
  // Connected mailboxes: merged in, a send the rep also marked counted once.
  let mailbox: LeadTrack["mailbox"] = null;
  if (deps.mailbox) {
    const st = await mailStats(deps);
    const cov = await mailCoverage(deps);
    // The time from which a missing email matters: the first call (email after call), else when the lead came in.
    const fromAt = first?.at ?? (lead as ListedLead).createdAt ?? deps.clock.now().toISOString();
    mailbox = { provider: deps.mailbox.provider, lastSyncAt: st?.lastRunAt ?? null, complete: cov?.complete ?? false,
      coveredFrom: cov?.coveredFrom ?? null, coveredTo: cov?.coveredTo ?? null, coversLead: coveredSince(cov, fromAt), coverage: cov?.mailboxes ?? [] };
    const unverified = mailbox.coverage.filter((c) => c.state === "complete" && c.verified === false).map((c) => c.mailbox);
    if (unverified.length) unknowns.push(`Email: the full read of ${unverified.join(", ")} cannot be proven complete (mail was deleted or moved to Trash / Spam while it was being read, or that could not be checked), so an older email may have been missed.`);
    else if (mailbox.complete && mailbox.coveredTo && fromAt > mailbox.coveredTo)
      unknowns.push(`Email: mailboxes were last read up to ${when(mailbox.coveredTo)}, before this lead's ${first ? "first call" : "start"}; newer email is not known yet.`);
    else if (mailbox.complete && !mailbox.coversLead && mailbox.coveredFrom)
      unknowns.push(`Email: mailboxes are read only from ${when(mailbox.coveredFrom)}; this lead's ${first ? "first call" : "start"} (${when(fromAt)}) is earlier, so earlier emails were never read and their absence is unknown.`);
    if (!mailbox.complete) {
      const open = mailbox.coverage.filter((c) => c.state !== "complete").map((c) => `${c.mailbox} (${c.state.replace("_", " ")})`);
      unknowns.push(`Email: mailbox coverage is partial${open.length ? `: ${open.join(", ")}` : ""}. Emails not read yet may exist, so "none" is shown as unknown.`);
    }
    const mail = await mailForLead(deps, id).catch(() => null);
    if (!mail) unknowns.push("Email: mailbox email could not be read just now.");
    else if (messages) {
      const m = mergeEmails(messages, mail);
      messages = [...m.marked, ...m.mail.map((e): TrackedMessage => ({ at: e.at, channel: "email", by: e.rep ? nameOf(e.rep) : e.mailbox, subject: e.subject ?? null, outcome: null,
        direction: e.dir, source: "mailbox", alsoMarkedSent: e.alsoMarkedSent, timeSource: e.timeSource }))].sort((a, b) => b.at.localeCompare(a.at));
    }
    if (!st) unknowns.push("Email: the mailbox has not been read yet; emails sent before the first read are not shown.");
  } else unknowns.push("Email: no mailbox is connected, so only emails marked sent in Sales OS are seen.");
  const firstDur = first ? first.durationSec : null;
  const ea = first && messages ? emailAfterCallOf(messages, { at: first.at, durationSec: firstDur }) : null;
  const emailAfter = ea && ea.timing !== "unknown" ? ea : null;
  if (ea?.timing === "unknown") unknowns.push(`Email after call: an email went out ${when(ea.msg.at)}, but whether it was after the call cannot be told reliably (email time from the sender's clock, or within the call).`);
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
  const followUpsCount = calls && messages && first ? calls.filter((c) => c.at > first.at && c.direction !== "missed").length + messages.filter((m) => m.direction === "out" && m.at > first.at).length : null;
  const openTaskDue = lead.followUpAt ?? null;
  if (messages && !messages.length) unknowns.push("Email / WhatsApp: none recorded. Sales OS sees messages marked sent in Sales OS and connected-mailbox email only; it has no WhatsApp connection.");

  const step = (key: string, label: string, state: StepState, at: string | null, detail: string | null, source: string): FlowStep => ({ key, label, state, at, detail, source });
  const lastMeeting = meetings?.[0];
  const flow: FlowStep[] = [
    step("assigned", "Assigned", ownerKey ? "done" : "unknown", alloc?.assignedAt ?? (lead as ListedLead).createdAt ?? null, ownerKey ? nameOf(ownerKey) : null, alloc ? "Sales OS allocation" : "Zoho owner"),
    step("called", "Called", calls === null ? "unknown" : first ? "done" : "not_recorded", first?.at ?? null, first?.by ? `by ${first.by}` : null, "Zoho call log (dialer) / Sales OS"),
    step("email", "Email after call", !first ? "not_applicable" : messages === null || ea?.timing === "unknown" || (!emailAfter && mailbox && !mailbox.coversLead) ? "unknown" : emailAfter ? "done" : "not_recorded",
      (emailAfter ?? ea)?.msg.at ?? null,
      emailAfter && first ? `${minutesBetween(first.at, emailAfter.msg.at)} min after the first call${emailAfter.timing === "approximate" ? " (approx.: time marked sent)" : ""}` : ea ? "timing vs the call uncertain" : mailbox && !mailbox.complete ? "mail still being read" : mailbox && !mailbox.coversLead ? "outside the verified mailbox coverage"
        : mailbox?.coveredTo ? `none as of ${when(mailbox.coveredTo)}` : null,
      deps.mailbox ? "Connected mailbox / marked sent in Sales OS" : "Marked sent in Sales OS (no mailbox connected)"),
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
    emailAfterCall: emailAfter && first ? { at: emailAfter.msg.at, minutesAfterCall: minutesBetween(first.at, emailAfter.msg.at), timing: emailAfter.timing as EmailTiming, source: emailAfter.msg.source } : null,
    mailbox,
    whatsapp: wa ? { count: wa.length, last: wa[0]?.at ?? null } : null,
    followUps: followUpsCount === null && !openTaskDue ? null : { count: followUpsCount ?? 0, openTaskDue },
    meetings, notes, quote,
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
    deps.mailbox
      ? "Email: connected-mailbox email is matched to a lead only by an exact, unique email address; ambiguous or unmatched emails are left out (counted below). Email-after-call time is shown only when the mailbox's own time is clearly after the call."
      : "Email: no mailbox is connected. Only emails marked sent in Sales OS are seen (timed by when they were marked); emails sent from a mailbox are not visible. Zoho's own email records are not read.",
    "Quotes: only the amount on the Zoho Deal a lead became is read. Quotes given before conversion are not recorded anywhere Sales OS reads.",
  ];
  const st = deps.mailbox ? await mailStats(deps) : null;
  const cov = await mailCoverage(deps);
  const mailbox = deps.mailbox ? { provider: deps.mailbox.provider, lastSyncAt: st?.lastRunAt ?? null, ambiguous: st?.ambiguous ?? 0, unmatched: st?.unmatched ?? 0,
    complete: cov?.complete ?? false, verified: cov?.verified ?? false, coveredFrom: cov?.coveredFrom ?? null, coveredTo: cov?.coveredTo ?? null, coversView: coveredSince(cov, from),
    coverage: cov?.mailboxes ?? [] } : null;
  const staleMin = mailbox?.coveredTo ? Math.round((now.getTime() - Date.parse(mailbox.coveredTo)) / 60_000) : null;
  if (mailbox?.coveredTo && staleMin !== null && staleMin > 60) gaps.unshift(`Email was last read up to ${when(mailbox.coveredTo)} (${staleMin} min ago): newer email is not shown yet.`);
  if (mailbox && mailbox.complete && !mailbox.verified) gaps.unshift("Email coverage is unverified: mail was deleted or moved to Trash / Spam while a mailbox was being read (or that could not be checked), so older email may have been missed. A missing email shows as unknown.");
  if (mailbox && !mailbox.complete) gaps.unshift("Email coverage is partial: some mailboxes are still being read (or failed). Email counts are a lower bound and a missing email shows as unknown.");
  else if (mailbox && !mailbox.coversView && mailbox.coveredFrom)
    gaps.unshift(`Email is read only from ${when(mailbox.coveredFrom)}, but this view starts ${when(from)}. For leads called before that, email counts are a lower bound and a missing email shows as unknown.`);
  const base = { generatedAt: now.toISOString(), days, from, gaps, mailbox };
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
  const mailByLead = new Map<string, MailEntry[]>();
  if (deps.mailbox) for (const e of await mailSince(deps, from, now.toISOString()).catch(() => [])) (mailByLead.get(e.leadId) ?? mailByLead.set(e.leadId, []).get(e.leadId)!).push(e);
  const sentBy = new Map<string, number>();

  const rows: TrackerRow[] = kept.map((l) => {
    const a = allocs[l.id];
    const ownerKey = a?.rep ?? repForOwner(cfg.reps, users, l.ownerId)?.key ?? l.ownerId ?? "unassigned";
    const own = ownCalls(a?.calls, !!l.zohoCalls && !l.converted); // a converted lead's calls move to its contact or deal in the CRM
    // firstCallAt counts unless it only came from the CRM's list, which is read above.
    const allocFirst = own.reduce<string | null>((m, c) => (!m || c.at < m ? c.at : m), own.length === (a?.calls ?? []).length ? a?.firstCallAt ?? null : null);
    const zFirst = l.zohoCalls?.first ?? null;
    const firstCallAt = [allocFirst, zFirst].filter((x): x is string => !!x).sort()[0] ?? null;
    const callCount = Math.max(l.zohoCalls?.count ?? 0, own.length);
    const merged = mergeEmails(sends.get(l.id) ?? [], mailByLead.get(l.id) ?? []);
    const s = merged.marked;
    const mailOut = merged.mail.filter((e) => e.dir === "out");
    for (const e of mailOut) if (e.rep) sentBy.set(e.rep, (sentBy.get(e.rep) ?? 0) + 1);
    // The overview has no call length: an email within 10 minutes of the call start counts as uncertain (see reliableAfterCall).
    const msgs: TrackedMessage[] = [
      ...s.map((x) => ({ at: x.at, channel: x.channel, by: null, subject: null, outcome: null, direction: "out" as const, source: "sales_os_marked" as const })),
      ...mailOut.map((e) => ({ at: e.at, channel: "email" as const, by: null, subject: null, outcome: null, direction: "out" as const, source: "mailbox" as const, timeSource: e.timeSource })),
    ];
    const ea = firstCallAt ? emailAfterCallOf(msgs, { at: firstCallAt, durationSec: null }) : null;
    const tier = a?.tier ?? tierOfPriority((research as Record<string, Array<{ gate?: { priority?: string } }>>)[l.id]?.[0]?.gate?.priority) ?? null;
    const raw = l.rawStatus ?? l.legacyStatus ?? null;
    const amount = l.deal?.amount && l.deal.amount > 1 ? l.deal.amount : null;
    const created = l.createdAt ?? null;
    return {
      id: l.id, name: leadName(l), company: l.company || null, ownerKey, ownerName: ownerKey === "unassigned" ? "Unassigned" : nameOf(ownerKey), createdAt: created,
      tier, called: !!firstCallAt || callCount > 0, calls: callCount, firstCallAt,
      minutesToFirstCall: firstCallAt && (a?.assignedAt ?? created) ? Math.max(0, minutesBetween((a?.assignedAt ?? created)!, firstCallAt)) : null,
      emails: s.filter((x) => x.channel === "email").length + mailOut.length,
      emailsMarked: s.filter((x) => x.channel === "email").length + mailOut.filter((e) => e.alsoMarkedSent).length,
      emailsMailbox: mailOut.length, emailsFromLead: merged.mail.length - mailOut.length,
      whatsapps: s.filter((x) => x.channel === "whatsapp").length,
      minutesCallToEmail: firstCallAt && ea && ea.timing !== "unknown" ? minutesBetween(firstCallAt, ea.msg.at) : null,
      emailTiming: ea ? ea.timing : null,
      emailCovered: deps.mailbox ? coveredSince(cov, firstCallAt ?? created ?? from) : null,
      followUpDue: l.followUpAt ?? null, quote: amount, status: raw, group: statusGroup(raw), converted: l.converted,
    };
  });

  const byRep = new Map<string, TrackerRep>();
  for (const r of rows) {
    let x = byRep.get(r.ownerKey);
    if (!x) byRep.set(r.ownerKey, x = { key: r.ownerKey, name: r.ownerName, leads: 0, called: 0, notCalled: 0, emailsMarked: 0,
      leadsWithEmailAfterCall: 0, whatsappsMarked: 0, mailboxEmailsSent: 0, leadsEmailTimingUnknown: 0, emailCoveragePartial: false, quoted: 0, quotedValue: 0, byGroup: {} });
    x.leads++;
    if (r.called) x.called++; else x.notCalled++;
    x.emailsMarked += r.emailsMarked; x.whatsappsMarked += r.whatsapps;
    if (r.emailTiming === "unknown") x.leadsEmailTimingUnknown++;
    if (r.emailCovered === false) x.emailCoveragePartial = true;
    if (r.minutesCallToEmail !== null) x.leadsWithEmailAfterCall++;
    if (r.quote !== null) { x.quoted++; x.quotedValue += r.quote; }
    const g = r.group ?? "other";
    x.byGroup[g] = (x.byGroup[g] ?? 0) + 1;
  }
  for (const [k, n] of sentBy) { const x = byRep.get(k); if (x) x.mailboxEmailsSent += n; }
  const reps = [...byRep.values()].sort((a, b) => b.leads - a.leads);
  return { available: true, capped, reps, leads: rows, ...base };
}
