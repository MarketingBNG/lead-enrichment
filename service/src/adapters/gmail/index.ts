/**
 * OPTIONAL Gmail (Google Workspace) adapter for the read-only MailboxPort. Not a confirmed provider and not connected: it is used
 * only when MAILBOX_PROVIDER=gmail and the key and mailboxes are configured (container.ts). Headers only, never bodies; there is
 * no send, modify or delete call.
 *
 * Auth: a service account with domain-wide delegation (Google's only way for a server to read other users' Gmail without each
 * person signing in), one access token per mailbox (`sub` = the salesperson's address), scope gmail.metadata only ("View your
 * email message metadata such as labels and headers, but not the email body"; a restricted scope). JWT bearer flow per
 * https://developers.google.com/identity/protocols/oauth2/service-account : RS256, aud https://oauth2.googleapis.com/token,
 * grant_type urn:ietf:params:oauth:grant-type:jwt-bearer, exp at most 1 hour after iat.
 *
 * Sync, per mailbox (https://developers.google.com/workspace/gmail/api/guides/sync):
 * - Partial (normal): users.history.list from the saved historyId, messageAdded only, paged in increasing historyId; each added
 *   id read with users.messages.get?format=metadata (From, To, Cc, Message-ID). The new historyId (the response's, after the last
 *   page) is returned as a checkpoint and saved by commit() only after the sync filed the mail.
 * - Full (no saved historyId, or history.list answered 404 = start id expired; Google keeps history "typically at least one week"):
 *   users.getProfile first (its historyId becomes the checkpoint, so mail arriving during the full read is caught by the next
 *   partial sync; dedupe absorbs the overlap), then users.messages.list page by page. list cannot take `q` with gmail.metadata, so
 *   every listed id costs a get; only mail at or after `since` is kept. Google does not document list order, so the scan never
 *   stops early: it pages through the whole list (bounded per call, resumable across runs) and the mailbox's coverage stays
 *   "scanning" until the last page is filed. Until then the tracker shows email coverage as partial, never "none recorded".
 * - Bounded: at most MAX_GETS_PER_CALL header reads per call, paced (minGetIntervalMs) under Google's 6,000 units / user / minute
 *   (get = 20 units, list = 5, history.list = 2, getProfile = 1). Resumable: the cursor names the mailbox, mode, page and checkpoint.
 * - Time = internalDate ("the time the message was originally accepted by Google"). Spam and Trash are not read.
 * - Errors: 429 / 5xx / 403 rate limits -> TransientError (what the call already read is returned; else the sync stops and resumes
 *   next run). Any other error (401, mailbox not delegated) skips that mailbox for the pass, reported in `problems` with the mailbox
 *   and Google's status / error code (never the key, assertion or token); the other mailboxes are unaffected.
 *
 * Snapshot check: a full read pages by list position, and Google does not document whether page tokens survive deletions. So when
 * a full read finishes, history since its start is checked for deletions and Trash / Spam moves (anything that can shift positions,
 * possibly past an older message). Any churn, or a check that cannot run, marks the mailbox `verified: false`: its absence of email
 * is shown as unknown. This is a detection, not a fix: a busy mailbox may never get a verified full read (irreducible without q).
 *
 * Initial-sync boundary: a mailbox's full scan saves getProfile's historyId BEFORE listing, keeps it in the cursor across capped
 * runs, and commits it only when the scan is filed. Mail added during the scan has a later history id, so the first partial sync
 * reads it (a double read is deduped). Covered interval per mailbox (coverage.coveredFrom .. coveredTo): a first read keeps
 * 30 days back (a mailbox added later too); after an expired history id the full read restarts just before the old covered end,
 * so the interval stays unbroken. Not read, on purpose: mail before coveredFrom, Spam / Trash, and mail added to a mailbox with an internalDate before
 * `since` (imports). Known limit: list page tokens are not documented as stable; if mail is deleted mid-scan, an older message could
 * shift past a page boundary and be missed in that full scan (new mail is still caught by history).
 */
import { createSign } from "node:crypto";
import type { KvStore, MailboxCoverage, MailboxPort, MailMessage } from "../../ports/index.js";
import { TransientError } from "../../ports/index.js";

export const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.metadata";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const API = "https://gmail.googleapis.com/gmail/v1/users";
export const MAX_GETS_PER_CALL = 100;
/** 250 ms between header reads: at most 240 gets (4,800 units) per minute per mailbox, under the 6,000 limit. */
export const MIN_GET_INTERVAL_MS = 250;
const HEADERS = ["From", "To", "Cc", "Message-ID"];
export const historyKey = (mailbox: string) => `gmail:history:${mailbox}`;
export const coverageKey = (mailbox: string) => `gmail:coverage:${mailbox}`;

export interface ServiceAccountKey { client_email: string; private_key: string }
export interface GmailOptions {
  /**
   * How to get an access token for a mailbox: exactly one of
   * - key: a service account JSON key (domain-wide delegation; one JWT per mailbox). Kept in memory only, never logged.
   * - accessToken: a per-mailbox token source (per-user OAuth consent; services/mailbox-connect.ts), which may throw for a mailbox
   *   whose consent was revoked (that mailbox is then skipped, the others go on).
   */
  key?: ServiceAccountKey;
  accessToken?: (mailbox: string) => Promise<string>;
  /** The mailboxes to read: fixed, or read at the start of each pass (e.g. the ones whose owners connected). */
  mailboxes: string[] | (() => Promise<string[]>);
  /** Mailboxes expected to be read even when not connected (per-user consent): reported by coverage() as "not_connected". */
  expected?: () => Promise<string[]>;
  fetch: typeof fetch;
  /** Where the per-mailbox historyId checkpoints are kept (Sales OS kv). */
  kv: KvStore;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  minGetIntervalMs?: number;
  /** A mailbox read for the first time keeps this many days back (default 30), whatever the sync's own start time. */
  firstLookbackDays?: number;
}
/** After an expired history id, the new full read starts this much before the old covered end, so the interval stays unbroken. */
const RESCAN_OVERLAP_MS = 15 * 60_000;

/** Resumable position: mailbox index, mode, list / history page token, the checkpoint this mailbox will save, messages examined. */
interface Cursor {
  /** The pass's mailbox list, taken when it started (people connecting or disconnecting mid-pass do not shift positions). */
  list?: string[];
  i: number; mode?: "full" | "history"; page: string | null; next?: string; /** Messages examined in this full read so far. */ scanned?: number;
  /** Oldest time this mailbox's read keeps (its own window, not the sync's). */ from?: string;
  /** When this read started: what it is complete up to once committed. */ asOf?: string;
}
/** What commit() saves: each finished mailbox's new historyId. */
interface Checkpoint {
  mailbox: string; historyId: string; from: string; asOf: string; full: boolean; /** Set when a full read finished. */ scanned?: number;
  /** Full read only: churn seen while it paged (null = could not be checked). */ churn?: number | null;
}
/** History pages the churn check reads at most (2 units each); more churn than that is "could not verify". */
export const CHURN_CHECK_MAX_PAGES = 20;

/** Addresses in a header value ("Name <a@b.c>, d@e.f"): lower case, without display names. */
export function addresses(v: string | undefined): string[] {
  return [...(v ?? "").matchAll(/[^\s<>,;"'()]+@[^\s<>,;"'()]+\.[^\s<>,;"'()]+/g)].map((m) => m[0].toLowerCase());
}

const b64url = (s: string | Buffer) => Buffer.from(s).toString("base64url");

export function parseServiceAccountKey(json: string): ServiceAccountKey {
  let v: unknown;
  try { v = JSON.parse(json); } catch { throw new Error("GMAIL_SERVICE_ACCOUNT_JSON is not valid JSON"); }
  const k = v as Partial<ServiceAccountKey>;
  if (typeof k.client_email !== "string" || typeof k.private_key !== "string") throw new Error("GMAIL_SERVICE_ACCOUNT_JSON needs client_email and private_key");
  return { client_email: k.client_email, private_key: k.private_key };
}

class NotFound extends Error {}

export function createGmailMailbox(o: GmailOptions): MailboxPort {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const gap = o.minGetIntervalMs ?? MIN_GET_INTERVAL_MS;
  if (!o.key === !o.accessToken) throw new Error("Gmail: give exactly one of key (delegation) or accessToken (per-user consent)");
  const clean = (l: string[]) => [...new Set(l.map((m) => m.trim().toLowerCase()).filter(Boolean))].sort();
  const mailboxList = async () => clean(typeof o.mailboxes === "function" ? await o.mailboxes() : o.mailboxes);
  const tokens = new Map<string, { token: string; exp: number }>();
  let lastGet = 0;
  const lookbackMs = (o.firstLookbackDays ?? 30) * 86_400_000;
  const readCoverage = async (m: string): Promise<MailboxCoverage | null> => { const raw = await o.kv.get(coverageKey(m)); return raw ? JSON.parse(raw) as MailboxCoverage : null; };
  /**
   * Deletions and Trash / Spam moves since `startHistoryId` (the full read's start): anything that can shift list positions.
   * null when it cannot be told (history expired, or more than CHURN_CHECK_MAX_PAGES pages of changes).
   */
  async function churnSince(sub: string, startHistoryId: string): Promise<number | null> {
    let n = 0;
    let page: string | null = null;
    for (let i = 0; i < CHURN_CHECK_MAX_PAGES; i++) {
      const q = new URLSearchParams({ startHistoryId, maxResults: "500" });
      for (const t of ["messageDeleted", "labelAdded", "labelRemoved"]) q.append("historyTypes", t);
      if (page) q.set("pageToken", page);
      type LabelChange = { labelIds?: string[] };
      let r: { history?: Array<{ messagesDeleted?: unknown[]; labelsAdded?: LabelChange[]; labelsRemoved?: LabelChange[] }>; nextPageToken?: string };
      try { r = await get(sub, "history", q); }
      catch (err) { if (err instanceof NotFound) return null; throw err; }
      const moves = (l?: LabelChange[]) => (l ?? []).filter((x) => x.labelIds?.some((id) => id === "TRASH" || id === "SPAM")).length;
      for (const h of r.history ?? []) n += (h.messagesDeleted?.length ?? 0) + moves(h.labelsAdded) + moves(h.labelsRemoved);
      if (!r.nextPageToken) return n;
      page = r.nextPageToken;
    }
    return null;
  }

  /**
   * Where a full read starts. First read: 30 days back (also for a mailbox added later). After an expired history id: just before
   * the old covered end, so no hole opens; the sync's own start is used only if it is earlier.
   */
  async function fullFrom(sub: string, sinceIso: string): Promise<string> {
    const prev = await readCoverage(sub);
    const floor = prev?.coveredTo ? Date.parse(prev.coveredTo) - RESCAN_OVERLAP_MS : now() - lookbackMs;
    return new Date(Math.min(Date.parse(sinceIso), floor)).toISOString();
  }

  async function setCoverage(mailbox: string, patch: Partial<MailboxCoverage>): Promise<void> {
    const raw = await o.kv.get(coverageKey(mailbox));
    const was = raw ? JSON.parse(raw) as MailboxCoverage : { mailbox, state: "not_started" as const };
    const next: MailboxCoverage = { ...was, ...patch, mailbox, updatedAt: new Date(now()).toISOString() };
    if (patch.state && patch.state !== "failed") delete next.problem;
    if (patch.problem) next.problem = patch.problem;
    await o.kv.set(coverageKey(mailbox), JSON.stringify(next));
  }

  async function token(sub: string): Promise<string> {
    if (o.accessToken) return o.accessToken(sub);
    const key = o.key!;
    const hit = tokens.get(sub);
    if (hit && hit.exp - 60_000 > now()) return hit.token;
    const iat = Math.floor(now() / 1000);
    const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = b64url(JSON.stringify({ iss: key.client_email, scope: GMAIL_SCOPE, aud: TOKEN_URL, iat, exp: iat + 3600, sub }));
    const sig = createSign("RSA-SHA256").update(`${head}.${claims}`).sign(key.private_key).toString("base64url");
    const res = await o.fetch(TOKEN_URL, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${head}.${claims}.${sig}` }).toString(),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({})) as { error?: string };
      const msg = `Gmail: no access token for ${sub} (${res.status}${err.error ? ` ${err.error}` : ""})`;
      if (res.status >= 500 || res.status === 429) throw new TransientError(msg, undefined, res.status);
      throw new Error(msg);
    }
    const body = await res.json() as { access_token?: string; expires_in?: number };
    if (!body.access_token) throw new Error(`Gmail: token response for ${sub} had no access_token`);
    tokens.set(sub, { token: body.access_token, exp: now() + (body.expires_in ?? 3600) * 1000 });
    return body.access_token;
  }

  /** GET; 404 -> NotFound. */
  async function get<T>(sub: string, path: string, query?: URLSearchParams): Promise<T> {
    const res = await o.fetch(`${API}/${encodeURIComponent(sub)}/${path}${query ? `?${query}` : ""}`, { headers: { authorization: `Bearer ${await token(sub)}` } });
    if (res.status === 404) throw new NotFound(path);
    if (!res.ok) {
      const what = path.split("/")[0];
      const msg = `Gmail ${what} for ${sub} failed (${res.status})`;
      if (res.status === 429 || res.status >= 500 || res.status === 403 && /rate|quota/i.test(await res.clone().text().catch(() => ""))) {
        const ra = Number(res.headers.get("retry-after"));
        throw new TransientError(msg, Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined, res.status);
      }
      throw new Error(msg);
    }
    return await res.json() as T;
  }

  /** One message's headers, paced; null when it is gone (404) or unusable. */
  async function headers(sub: string, id: string): Promise<{ id: string; at: number; h: (n: string) => string | undefined } | null> {
    const wait = lastGet + gap - now();
    if (wait > 0) await sleep(wait);
    lastGet = now();
    const q = new URLSearchParams({ format: "metadata" });
    for (const h of HEADERS) q.append("metadataHeaders", h);
    let m: { id: string; internalDate?: string; payload?: { headers?: Array<{ name: string; value: string }> } };
    try { m = await get(sub, `messages/${encodeURIComponent(id)}`, q); }
    catch (err) { if (err instanceof NotFound) return null; throw err; }
    const at = Number(m.internalDate);
    if (!Number.isFinite(at)) return null;
    return { id: m.id, at, h: (n) => m.payload?.headers?.find((x) => x.name.toLowerCase() === n.toLowerCase())?.value };
  }

  function toMessage(sub: string, x: NonNullable<Awaited<ReturnType<typeof headers>>>): MailMessage | null {
    const from = addresses(x.h("From"))[0];
    if (!from) return null;
    const mid = x.h("Message-ID")?.trim();
    return { id: x.id, mailbox: sub, from, to: addresses(x.h("To")), cc: addresses(x.h("Cc")), at: new Date(x.at).toISOString(), timeSource: "server",
      ...(mid ? { internetMessageId: mid } : {}) };
  }

  return {
    provider: "gmail",
    async listMessages(sinceIso, cursorIn, limit) {
      let c: Cursor = cursorIn ? JSON.parse(cursorIn) as Cursor : { i: 0, page: null };
      const items: MailMessage[] = [];
      const done: Checkpoint[] = [];
      const size = String(Math.min(Math.max(limit, 1), 500));
      let gets = 0;
      const problems: string[] = [];
      c.list ??= await mailboxList();
      const mailboxes = c.list;
      while (c.i < mailboxes.length && gets < MAX_GETS_PER_CALL) {
        const sub = mailboxes[c.i]!;
        try {
        if (!c.mode) {
          // A mailbox's pass starts here: partial sync from its saved historyId, else a full sync from the current one.
          const saved = await o.kv.get(historyKey(sub));
          if (saved) c = { ...c, mode: "history", page: null, next: saved, from: (await readCoverage(sub))?.coveredFrom ?? sinceIso, asOf: new Date(now()).toISOString() };
          else {
            const asOf = new Date(now()).toISOString();
            c = { ...c, mode: "full", page: null, scanned: 0, next: (await get<{ historyId: string }>(sub, "profile")).historyId, from: await fullFrom(sub, sinceIso), asOf };
            await setCoverage(sub, { state: "scanning", scanned: 0 });
          }
        }
        let finished: boolean;
        if (c.mode === "history") {
          const q = new URLSearchParams({ startHistoryId: (await o.kv.get(historyKey(sub))) ?? c.next!, historyTypes: "messageAdded", maxResults: size });
          if (c.page) q.set("pageToken", c.page);
          let r: { history?: Array<{ messagesAdded?: Array<{ message: { id: string } }> }>; nextPageToken?: string; historyId?: string };
          try { r = await get(sub, "history", q); }
          catch (err) {
            if (!(err instanceof NotFound)) throw err;
            // startHistoryId expired: Google says to do a full sync. The stale checkpoint is replaced when the full sync is committed.
            c = { ...c, mode: "full", page: null, scanned: 0, next: (await get<{ historyId: string }>(sub, "profile")).historyId, from: await fullFrom(sub, sinceIso), asOf: new Date(now()).toISOString() };
            await setCoverage(sub, { state: "scanning", scanned: 0, problem: "history expired: full read again" });
            continue;
          }
          const ids = [...new Set((r.history ?? []).flatMap((h) => (h.messagesAdded ?? []).map((a) => a.message.id)))];
          for (const id of ids) {
            gets++;
            const x = await headers(sub, id);
            if (!x || x.at < Date.parse(c.from ?? sinceIso)) continue;
            const m = toMessage(sub, x);
            if (m) items.push(m);
          }
          finished = !r.nextPageToken;
          // Google: with no nextPageToken, store the returned historyId for the next request.
          c = finished ? { ...c, next: r.historyId ?? c.next } : { ...c, page: r.nextPageToken! };
        } else {
          const q = new URLSearchParams({ maxResults: size, includeSpamTrash: "false" });
          if (c.page) q.set("pageToken", c.page);
          const list = await get<{ messages?: Array<{ id: string }>; nextPageToken?: string }>(sub, "messages", q);
          finished = !list.nextPageToken;
          c.scanned = (c.scanned ?? 0) + (list.messages?.length ?? 0);
          for (const { id } of list.messages ?? []) {
            gets++;
            const x = await headers(sub, id);
            if (!x) continue;
            if (x.at < Date.parse(c.from ?? sinceIso)) continue; // older than this mailbox's window: not kept, but the scan goes on (order is not guaranteed)
            const m = toMessage(sub, x);
            if (m) items.push(m);
          }
          if (!finished) { c = { ...c, page: list.nextPageToken! }; await setCoverage(sub, { state: "scanning", scanned: c.scanned }); }
        }
        // A page is finished as a whole, so nothing is skipped between calls. A finished mailbox hands back its checkpoint.
        if (finished) {
          // A full read pages by position; Google does not say page tokens survive deletions. Check what changed since it began.
          const churn = c.mode === "full" ? await churnSince(sub, c.next!) : undefined;
          done.push({ mailbox: sub, historyId: c.next!, from: c.from ?? sinceIso, asOf: c.asOf ?? new Date(now()).toISOString(), full: c.mode === "full",
            ...(c.mode === "full" ? { scanned: c.scanned ?? 0, churn } : {}) });
          c = { list: c.list, i: c.i + 1, page: null };
        }
        } catch (err) {
          if (err instanceof TransientError) {
            // Rate limit / Google down: keep what this call already read (its cursor is at the unfinished page, re-read next time;
            // dedupe absorbs the overlap). With nothing read yet, the sync stops and resumes next run.
            if (!items.length && !done.length) throw err;
            break;
          }
          // This mailbox only (e.g. not delegated, token refused): skipped for this pass, its checkpoint untouched; the others go on.
          const problem = err instanceof Error ? err.message : String(err);
          problems.push(problem);
          // A failed full read stays failed (never "complete"); a mailbox already complete keeps its data but shows the failure.
          await setCoverage(sub, { state: "failed", problem });
          c = { list: c.list, i: c.i + 1, page: null };
        }
      }
      return { items, nextCursor: c.i < mailboxes.length ? JSON.stringify(c) : null, ...(done.length ? { checkpoint: JSON.stringify(done) } : {}),
        ...(problems.length ? { problems } : {}) };
    },
    async commit(checkpoint) {
      // Only here (after the sync filed the mail) does a mailbox become "complete".
      for (const cp of JSON.parse(checkpoint) as Checkpoint[]) if (cp.historyId) {
        await o.kv.set(historyKey(cp.mailbox), cp.historyId);
        // Covered interval: a full read covers [from, asOf]; it extends the old interval only when it starts at or before the old end
        // (no hole). A history read extends the end to asOf.
        const prev = await readCoverage(cp.mailbox);
        const joins = !!prev?.coveredFrom && !!prev.coveredTo && cp.from <= prev.coveredTo;
        const coveredFrom = cp.full ? (joins ? (prev!.coveredFrom! < cp.from ? prev!.coveredFrom! : cp.from) : cp.from) : (prev?.coveredFrom ?? cp.from);
        // Verified: a full read with no churn (and, when it joins an older interval, that one verified too). History reads go by id,
        // not position, so they keep whatever the interval already was.
        const verified = cp.full ? cp.churn === 0 && (!joins || prev!.verified !== false) : prev?.verified ?? true;
        await setCoverage(cp.mailbox, { state: "complete", completedAt: new Date(now()).toISOString(), coveredFrom, coveredTo: cp.asOf, verified,
          ...(cp.scanned !== undefined ? { scanned: cp.scanned } : {}), ...(cp.full ? { churn: cp.churn ?? undefined } : {}) });
      }
    },
    async coverage() {
      const reading = await mailboxList();
      const all = clean([...reading, ...(o.expected ? await o.expected().catch(() => []) : [])]);
      return Promise.all(all.map(async (m) => {
        const raw = await o.kv.get(coverageKey(m));
        const c = raw ? JSON.parse(raw) as MailboxCoverage : { mailbox: m, state: "not_started" as const };
        // Expected but not being read (never connected, disconnected, grant revoked): never "complete".
        return reading.includes(m) ? c : { ...c, state: "not_connected" as const };
      }));
    },
  };
}
