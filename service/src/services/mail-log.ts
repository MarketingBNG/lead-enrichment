/**
 * Email visibility from connected mailboxes (read-only). The mailboxSync job reads message metadata (never bodies) from
 * deps.mailbox, matches each email to one lead and one salesperson, and keeps it in Sales OS's kv store:
 * - per lead (`mail:lead:<id>`, the lead tracker's detail) and per IST month (`mail:month:<yyyy-mm>`, the overview counts).
 * Matching reuses what exists: the lead by exact email (crm.findByEmails, the same lookup Fireflies linking uses), the
 * salesperson by the mailbox address (allocation reps and CRM users, as repForOwner matches owners).
 * - The other party matches no lead: not kept (counted only). Matches two or more leads: not attributed (counted as ambiguous).
 * - The same email in two mailboxes (salesperson + colleague in Cc) is kept once: dedupe on the RFC Message-ID (stored hashed).
 * - Stored per email: lead, time, time source, direction, mailbox, salesperson, hashed dedupe key. No subject, addresses or body.
 * - Bounded and resumable: at most MAX_PAGES pages per run; progress is saved after every page (MAIL_PASS_KEY).
 * Nothing is written to the CRM or the mailbox; nothing is sent.
 */
import { createHash } from "node:crypto";
import type { Deps } from "../deps.js";
import type { MailboxCoverage, MailMessage } from "../ports/index.js";
import { loadConfig } from "./allocation.js";

export const MAIL_SINCE_KEY = "mailbox:since";
export const MAIL_STATS_KEY = "mailbox:stats";
const leadKey = (id: string) => `mail:lead:${id}`;
const monthKey = (m: string) => `mail:month:${m}`;
/** A new connection reads this far back on its first run. */
export const MAIL_FIRST_LOOKBACK_DAYS = 30;
/** Each run re-reads a little before its last start (late-arriving mail); dedupe makes that harmless. */
const OVERLAP_MS = 15 * 60_000;
const PAGE = 100;
/** Pages per run: with Gmail at most ~100 header reads each, so a run stays within ~2,000 reads; the rest resumes next run. */
const MAX_PAGES = 20;
const PER_LEAD_MAX = 300;
const PER_MONTH_MAX = 50_000;

export interface MailEntry {
  /** Dedupe key: Message-ID when known, else provider:mailbox:id. */
  key: string; leadId: string; at: string; timeSource: "server" | "header";
  /** out = the salesperson wrote to the lead; in = the lead wrote. */
  dir: "out" | "in";
  mailbox: string;
  /** Allocation rep key or CRM user id of the mailbox owner; null when the mailbox matches nobody. */
  rep: string | null;
  /** Entries saved before data minimisation may still carry a subject; new ones never do. */
  subject?: string;
}
export interface MailStats { provider: string; lastRunAt: string; read: number; kept: number; duplicates: number; ambiguous: number; unmatched: number; internal: number;
  /** Mailboxes skipped in this run and why (e.g. not delegated). */ problems?: string[] }

const norm = (e: string) => e.trim().toLowerCase().replace(/^.*<([^>]+)>.*$/, "$1");
const istMonth = (iso: string) => new Date(Date.parse(iso) + 5.5 * 3_600_000).toISOString().slice(0, 7);
async function readJson<T>(deps: Pick<Deps, "stores">, key: string, fallback: T): Promise<T> {
  const raw = await deps.stores.kv.get(key).catch(() => null);
  try { return raw ? JSON.parse(raw) as T : fallback; } catch { return fallback; }
}

/** Hashed, so the stored key reveals nothing: the Message-ID when known (same email in any mailbox), else provider + mailbox + id. */
export const dedupeKey = (provider: string, m: MailMessage) => createHash("sha256")
  .update(m.internetMessageId ? `mid:${m.internetMessageId.trim().toLowerCase()}` : `${provider}:${norm(m.mailbox)}:${m.id}`).digest("base64url").slice(0, 32);

/** Our own people's addresses (internal mail is never a lead email) and mailbox -> rep. */
async function people(deps: Deps): Promise<{ internal: Set<string>; repOf: (mailbox: string) => string | null }> {
  const cfg = await loadConfig(deps);
  const users = await deps.crm.listUsers().catch(() => []);
  const byEmail = new Map<string, string>();
  for (const u of users) if (u.email) byEmail.set(norm(u.email), u.id);
  // Allocation reps win: the tracker groups by rep key, as the rest of the reports do.
  for (const r of cfg.reps) if (r.email) byEmail.set(norm(r.email), r.key);
  return { internal: new Set(byEmail.keys()), repOf: (m) => byEmail.get(norm(m)) ?? null };
}

/**
 * An unfinished pass (kv `mailbox:pass`): its start time, the `since` it reads from and the provider cursor after the last page
 * saved. Each page is filed and this is saved right after it, so a run cut off by MAX_PAGES, a rate limit or a restart resumes
 * at the next page instead of starting over (a large first read takes several runs and still finishes).
 */
export const MAIL_PASS_KEY = "mailbox:pass";
interface MailPass { since: string; startedAt: string; cursor: string }

/** Reads new mail from the connected mailboxes and files it under leads, at most MAX_PAGES pages per run. No mailbox connected: does nothing. */
export async function mailboxSync(deps: Deps): Promise<{ skipped: true } | MailStats> {
  const mb = deps.mailbox;
  if (!mb) return { skipped: true };
  const started = deps.clock.now();
  const pass = await readJson<MailPass | null>(deps, MAIL_PASS_KEY, null);
  const passStart = pass?.startedAt ?? started.toISOString();
  const since = pass?.since ?? ((await deps.stores.kv.get(MAIL_SINCE_KEY)) || new Date(started.getTime() - MAIL_FIRST_LOOKBACK_DAYS * 86_400_000).toISOString());
  const { internal, repOf } = await people(deps);
  const stats: MailStats = { provider: mb.provider, lastRunAt: started.toISOString(), read: 0, kept: 0, duplicates: 0, ambiguous: 0, unmatched: 0, internal: 0 };
  let cursor: string | null = pass?.cursor ?? null;
  let finished = false;
  try {
    for (let page = 0; page < MAX_PAGES; page++) {
      const r = await mb.listMessages(since, cursor, PAGE);
      stats.read += r.items.length;
      if (r.problems?.length) stats.problems = [...(stats.problems ?? []), ...r.problems].slice(0, 20);
      await filePage(deps, mb.provider, r.items, internal, repOf, stats);
      if (r.checkpoint && mb.commit) await mb.commit(r.checkpoint); // only after the page is filed
      cursor = r.nextCursor;
      if (!cursor) { finished = true; break; }
      await deps.stores.kv.set(MAIL_PASS_KEY, JSON.stringify({ since, startedAt: passStart, cursor } satisfies MailPass));
    }
  } finally {
    await deps.stores.kv.set(MAIL_STATS_KEY, JSON.stringify({ ...stats, ...(finished ? {} : { resuming: true }) }));
  }
  if (finished) {
    // The whole pass is read: next pass starts a little before this one began (late-arriving mail; dedupe absorbs the overlap).
    await deps.stores.kv.set(MAIL_SINCE_KEY, new Date(Date.parse(passStart) - OVERLAP_MS).toISOString());
    await deps.stores.kv.set(MAIL_PASS_KEY, "");
  }
  return stats;
}

/** Matches one page of mail to leads and saves it (per lead and per month), deduped. */
async function filePage(deps: Deps, provider: string, items: MailMessage[], internal: Set<string>, repOf: (m: string) => string | null, stats: MailStats): Promise<void> {
  const byLead = new Map<string, MailEntry[]>();
  const byMonth = new Map<string, MailEntry[]>();
  // Who is on the other side of each email; looked up in one batch per page.
  const sides = items.map((m) => {
    const mailbox = norm(m.mailbox);
    const out = norm(m.from) === mailbox;
    const others = (out ? [...m.to, ...m.cc] : [m.from]).map(norm).filter((a) => a && !internal.has(a) && a !== mailbox);
    return { m, out, others: [...new Set(others)] };
  });
  const addrs = [...new Set(sides.flatMap((s) => s.others))];
  const leadsByEmail = new Map<string, Set<string>>();
  if (addrs.length) {
    const found = await deps.crm.findByEmails(addrs);
    for (const l of found.leads) if (l.email) {
      const k = norm(l.email);
      (leadsByEmail.get(k) ?? leadsByEmail.set(k, new Set()).get(k)!).add(l.id);
    }
  }
  for (const { m, out, others } of sides) {
    if (!others.length) { stats.internal++; continue; }
    const ids = new Set(others.flatMap((a) => [...(leadsByEmail.get(a) ?? [])]));
    if (!ids.size) { stats.unmatched++; continue; }
    if (ids.size > 1) { stats.ambiguous++; continue; } // two leads share the address, or the email went to several leads: not guessed
    const leadId = [...ids][0]!;
    // Kept: only what the tracker needs. No subject, no addresses, no body; the Message-ID only as a hash (dedupe key).
    const e: MailEntry = { key: dedupeKey(provider, m), leadId, at: new Date(m.at).toISOString(), timeSource: m.timeSource, dir: out ? "out" : "in",
      mailbox: norm(m.mailbox), rep: repOf(m.mailbox) };
    (byLead.get(leadId) ?? byLead.set(leadId, []).get(leadId)!).push(e);
    const mk = istMonth(e.at);
    (byMonth.get(mk) ?? byMonth.set(mk, []).get(mk)!).push(e);
  }
  const merge = (have: MailEntry[], add: MailEntry[], cap: number) => {
    const seen = new Set(have.map((x) => x.key));
    let dup = 0;
    for (const e of add) {
      if (seen.has(e.key)) { dup++; continue; }
      // The salesperson's copy wins over a colleague's (Cc) copy: same Message-ID, so only the first is kept.
      seen.add(e.key); have.push(e);
    }
    have.sort((a, b) => b.at.localeCompare(a.at));
    return { list: have.slice(0, cap), dup };
  };
  for (const [id, add] of byLead) {
    const r = merge(await readJson<MailEntry[]>(deps, leadKey(id), []), add, PER_LEAD_MAX);
    stats.duplicates += r.dup; stats.kept += add.length - r.dup;
    await deps.stores.kv.set(leadKey(id), JSON.stringify(r.list));
  }
  for (const [m, add] of byMonth) {
    const r = merge(await readJson<MailEntry[]>(deps, monthKey(m), []), add, PER_MONTH_MAX);
    await deps.stores.kv.set(monthKey(m), JSON.stringify(r.list));
  }
}

export async function mailForLead(deps: Pick<Deps, "stores">, leadId: string): Promise<MailEntry[]> {
  return readJson<MailEntry[]>(deps, leadKey(leadId), []);
}
/** Entries from `fromIso` on (IST months covering the window). */
export async function mailSince(deps: Pick<Deps, "stores">, fromIso: string, nowIso: string): Promise<MailEntry[]> {
  const out: MailEntry[] = [];
  let m = istMonth(fromIso);
  const last = istMonth(nowIso);
  for (let i = 0; i < 6 && m <= last; i++) {
    out.push(...(await readJson<MailEntry[]>(deps, monthKey(m), [])).filter((e) => e.at >= fromIso));
    const [y, mo] = m.split("-").map(Number) as [number, number];
    m = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, "0")}`;
  }
  return out;
}
export async function mailStats(deps: Pick<Deps, "stores">): Promise<MailStats | null> {
  return readJson<MailStats | null>(deps, MAIL_STATS_KEY, null);
}

/**
 * Timing of an email after a call, only when it can be trusted: the email's time is the provider's own (not the Date header),
 * and it is clearly after the call ended (start + duration; with no duration, at least 10 minutes after the start, since an email
 * written during the call cannot be told apart). Otherwise null: shown as unknown.
 */
export const DURING_CALL_MARGIN_MS = 10 * 60_000;
export function reliableAfterCall(email: { at: string; timeSource: "server" | "header" }, call: { at: string; durationSec: number | null }): boolean {
  if (email.timeSource !== "server") return false;
  const start = Date.parse(call.at), at = Date.parse(email.at);
  const end = call.durationSec != null ? start + call.durationSec * 1000 : start + DURING_CALL_MARGIN_MS;
  return at >= end;
}

/**
 * How completely the connected mailboxes have been read, and over which interval.
 * - complete: every mailbox finished its read (a provider without coverage reporting, e.g. the fake, counts as complete, unbounded).
 * - coveredFrom: the earliest time from which EVERY mailbox has been read (the latest of their starts); null = no known limit.
 * - coveredTo: the time up to which every mailbox has been read (the earliest of their ends); null = no known limit.
 * Absence of email before coveredFrom (or while not complete) is unknown, never "none".
 */
export interface MailCoverage {
  complete: boolean;
  /** Every finished full read was checked free of churn (deletions / Trash / Spam moves while paging). false = absence is unknown. */
  verified: boolean;
  coveredFrom: string | null; coveredTo: string | null; mailboxes: MailboxCoverage[];
}
export async function mailCoverage(deps: Pick<Deps, "mailbox">): Promise<MailCoverage | null> {
  if (!deps.mailbox) return null;
  if (!deps.mailbox.coverage) return { complete: true, verified: true, coveredFrom: null, coveredTo: null, mailboxes: [] };
  const mailboxes = await deps.mailbox.coverage().catch(() => null);
  if (!mailboxes) return { complete: false, verified: false, coveredFrom: null, coveredTo: null, mailboxes: [] };
  const complete = mailboxes.length > 0 && mailboxes.every((m) => m.state === "complete" && m.coveredFrom && m.coveredTo);
  const froms = mailboxes.map((m) => m.coveredFrom).filter((x): x is string => !!x).sort();
  const tos = mailboxes.map((m) => m.coveredTo).filter((x): x is string => !!x).sort();
  const verified = complete && mailboxes.every((m) => m.verified !== false);
  return { complete, verified, coveredFrom: complete ? froms[froms.length - 1]! : null, coveredTo: complete ? tos[0]! : null, mailboxes };
}

/**
 * True when a missing email from `iso` on really means none (up to coveredTo): every mailbox finished AND verified, read from at or
 * before `iso`, and read past `iso`. Anything else (still reading, failed, churn, before the start, after the last read) is unknown.
 */
export function coveredSince(cov: MailCoverage | null, iso: string): boolean {
  if (!cov || !cov.complete || !cov.verified) return false;
  if (cov.coveredFrom !== null && iso < cov.coveredFrom) return false;
  return cov.coveredTo === null || iso <= cov.coveredTo;
}
