/**
 * Instant updates to the dialer (UIC Dialer). When Sales OS allocates a lead to a rep, moves it to another rep, closes it or changes its
 * callback, it POSTs {"event": "allocated" | "moved" | "closed" | "callback", "leadId"} to the dialer's events address with `Authorization: Bearer
 * <token>`; the dialer then reads that rep's /api/allocation/mine itself.
 * - Settings (kv `dialer:link`): address, token and an on/off switch, set by an admin. The token is never returned.
 * - Sends run as `dialer.notify` events on the bus: retried with backoff, dead-lettered when they keep failing.
 * - Events come from comparing the saved allocation state before and after each save (one place for every change),
 *   after the save and without waiting: a failed send never blocks or slows allocation.
 */
import type { Deps, Handler } from "../deps.js";
import type { Assignment } from "../core/allocation.js";
import { makeEvent } from "../util/envelope.js";

export const DIALER_LINK_KEY = "dialer:link";
export const DIALER_LINK_LAST_KEY = "dialer:link:last";
export const DIALER_NOTIFY_TIMEOUT_MS = 10_000;
/** "callback": an open lead kept by the same rep got a new callback time, or its callback was cleared (or it became / stopped being a callback). */
export type DialerEvent = "allocated" | "moved" | "closed" | "callback";

export interface DialerLink { url: string | null; token: string | null; enabled: boolean; updatedAt?: string; updatedBy?: string }
/** The last send (event or test), for the settings screen. */
export interface DialerSend { at: string; event: string; leadId?: string; status: number; ok: boolean; ms?: number; error?: string }

const EMPTY: DialerLink = { url: null, token: null, enabled: false };

export async function loadDialerLink(deps: Pick<Deps, "stores">): Promise<DialerLink> {
  const raw = await deps.stores.kv.get(DIALER_LINK_KEY);
  if (!raw) return { ...EMPTY };
  const v = JSON.parse(raw) as Partial<DialerLink>;
  return { url: typeof v.url === "string" ? v.url : null, token: typeof v.token === "string" ? v.token : null, enabled: v.enabled === true,
    ...(v.updatedAt ? { updatedAt: v.updatedAt } : {}), ...(v.updatedBy ? { updatedBy: v.updatedBy } : {}) };
}
export async function saveDialerLink(deps: Pick<Deps, "stores">, l: DialerLink): Promise<void> {
  await deps.stores.kv.set(DIALER_LINK_KEY, JSON.stringify(l));
}
export async function lastDialerSend(deps: Pick<Deps, "stores">): Promise<DialerSend | null> {
  const raw = await deps.stores.kv.get(DIALER_LINK_LAST_KEY).catch(() => null);
  try { return raw ? JSON.parse(raw) as DialerSend : null; } catch { return null; }
}
async function recordSend(deps: Pick<Deps, "stores" | "log">, s: DialerSend): Promise<void> {
  await deps.stores.kv.set(DIALER_LINK_LAST_KEY, JSON.stringify(s)).catch((err) =>
    deps.log.warn({ event: "dialer_link_last_failed", err: String(err) }, "could not record the last dialer send"));
}

/** What the settings screen sees: never the token, only whether one is saved and its last 4 characters. */
export function dialerLinkView(l: DialerLink, last: DialerSend | null) {
  return { url: l.url, enabled: l.enabled, token: { set: !!l.token, hint: l.token ? l.token.slice(-4) : null },
    updatedAt: l.updatedAt ?? null, updatedBy: l.updatedBy ?? null, lastSend: last };
}

/** Null when fine; otherwise why the address can't be used. https only (http just for localhost outside production). */
export function dialerUrlProblem(url: string, production: boolean): string | null {
  let u: URL;
  try { u = new URL(url); } catch { return "Not a web address"; }
  if (u.username || u.password) return "Leave the user name and password out of the address";
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const local = host === "localhost" || host === "localhost." || host.endsWith(".localhost") || host === "127.0.0.1" || host === "::1";
  // On the live server the address must be a public host: never this machine or a private network.
  if (production && (local || isPrivateIp(host))) return "Use the dialer's public address";
  if (u.protocol === "https:") return null;
  if (u.protocol === "http:" && local && !production) return null;
  return "The address must start with https://";
}

function isPrivateIp(host: string): boolean {
  // An IPv4 address written in IPv6 form (::ffff:10.0.0.1, which a URL parser turns into ::ffff:a00:1): judge the IPv4 address.
  const mapped = /^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/.exec(host);
  if (mapped) {
    if (mapped[1]) return isPrivateIp(mapped[1]);
    const [hi, lo] = [parseInt(mapped[2]!, 16), parseInt(mapped[3]!, 16)];
    return isPrivateIp(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  return host.includes(":") && (host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80") || host === "::");
}

/** One POST to the dialer. status 0 = no answer (network error or timeout). Never throws. */
export async function postDialerEvent(link: Pick<DialerLink, "url" | "token">, body: Record<string, unknown>): Promise<{ status: number; ok: boolean; text: string; ms: number }> {
  if (!link.url || !link.token) return { status: 0, ok: false, text: "The address or token is missing", ms: 0 };
  const t0 = Date.now();
  try {
    const res = await fetch(link.url, {
      method: "POST",
      headers: { authorization: `Bearer ${link.token}`, "content-type": "application/json", accept: "application/json", "user-agent": "sales-os" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(DIALER_NOTIFY_TIMEOUT_MS),
      // Never follow a redirect: the admin-set address is the only place the token goes.
      redirect: "manual",
    });
    if (res.status >= 300 && res.status < 400) return { status: res.status, ok: false, text: "The dialer address redirects elsewhere; use the final address", ms: Date.now() - t0 };
    const text = (await res.text().catch(() => "")).slice(0, 300);
    return { status: res.status, ok: res.ok, text, ms: Date.now() - t0 };
  } catch (err) {
    return { status: 0, ok: false, text: fetchErrorText(err), ms: Date.now() - t0 };
  }
}

/** The real reason a fetch threw: Node only says "fetch failed" and puts the network error (ECONNRESET, a TLS or header error) in `cause`. */
export function fetchErrorText(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const c = (err as { cause?: unknown }).cause as { code?: unknown; message?: unknown; name?: unknown } | undefined;
  const cause = c && typeof c === "object"
    ? [typeof c.code === "string" ? c.code : null, typeof c.message === "string" ? c.message : null].filter(Boolean).join(" ")
    : c !== undefined ? String(c) : "";
  return `${err.name}: ${err.message}${cause ? ` (${cause})` : ""}`.slice(0, 300);
}

function logFailedSend(deps: Pick<Deps, "log">, event: string, r: { status: number; text: string; ms: number }, leadId?: string): void {
  deps.log.warn({ event: "dialer_send_failed", dialerEvent: event, leadId, status: r.status, ms: r.ms, error: r.text }, "the dialer did not take a send");
}

const isOpen = (a: Assignment | undefined): a is Assignment => !!a && !a.closed && !!a.rep;

/** The callback a lead shows in the rep's list (GET /allocation/mine lists outcome "callback" with a time), or null. */
const callbackOf = (a: Assignment): string | null => (a.outcome === "callback" && a.callbackAt ? a.callbackAt : null);

/** The dialer events one save makes: a lead given to a rep, given to another rep, taken out of the queue, or its callback changed. */
export function dialerEventsFor(prev: Record<string, Assignment>, next: Record<string, Assignment>): Array<{ event: DialerEvent; leadId: string }> {
  const out: Array<{ event: DialerEvent; leadId: string }> = [];
  for (const [leadId, n] of Object.entries(next)) {
    const p = prev[leadId];
    if (isOpen(n) && !isOpen(p)) out.push({ event: "allocated", leadId });
    else if (isOpen(n) && isOpen(p) && n.rep !== p.rep) out.push({ event: "moved", leadId });
    else if (!isOpen(n) && isOpen(p)) out.push({ event: "closed", leadId });
    else if (isOpen(n) && isOpen(p) && callbackOf(n) !== callbackOf(p)) out.push({ event: "callback", leadId });
  }
  for (const [leadId, p] of Object.entries(prev)) if (!(leadId in next) && isOpen(p)) out.push({ event: "closed", leadId });
  return out;
}

/** Queues one dialer.notify per change. Never throws: called after the allocation save, without waiting. */
export async function notifyDialer(deps: Deps, prevRaw: string | null, next: Record<string, Assignment>): Promise<void> {
  try {
    const events = dialerEventsFor(prevRaw ? JSON.parse(prevRaw) as Record<string, Assignment> : {}, next);
    for (const e of events) {
      await deps.bus.publish(makeEvent(deps, {
        type: "dialer.notify", source: "system", object: { type: "lead", id: e.leadId },
        key: `dialer:${e.event}:${e.leadId}:${deps.ids.next("dn")}`, data: { event: e.event, leadId: e.leadId },
      }));
    }
  } catch (err) {
    deps.log.warn({ event: "dialer_notify_queue_failed", err: err instanceof Error ? err.message : String(err) }, "could not queue dialer updates");
  }
}

/**
 * dialer.notify: one POST. No answer, 408, 429 or 5xx throw so the bus retries (then dead-letters); another 4xx (wrong token
 * or address) is logged and not retried. Switched off, or no address / token: nothing is sent.
 */
export const handleDialerNotify: Handler = async (deps, env) => {
  const link = await loadDialerLink(deps);
  if (!link.enabled || !link.url || !link.token) return;
  const event = String(env.data.event ?? ""), leadId = String(env.data.leadId ?? "");
  const r = await postDialerEvent(link, { event, leadId });
  await recordSend(deps, { at: deps.clock.now().toISOString(), event, leadId, status: r.status, ok: r.ok, ms: r.ms, ...(r.ok ? {} : { error: r.text || `HTTP ${r.status}` }) });
  if (r.ok) return;
  logFailedSend(deps, event, r, leadId);
  if (r.status === 0 || r.status === 408 || r.status === 429 || r.status >= 500) throw new Error(`dialer did not take the update (${r.status || "no answer"}): ${r.text}`);
  deps.log.warn({ event: "dialer_notify_refused", status: r.status, leadId }, "the dialer refused the update (check the address and token)");
};

/** "Send test event": posts {"event":"test"} now and returns the dialer's answer. */
export async function sendDialerTest(deps: Deps, link: DialerLink): Promise<{ status: number; ok: boolean; body: string; ms: number }> {
  const r = await postDialerEvent(link, { event: "test" });
  await recordSend(deps, { at: deps.clock.now().toISOString(), event: "test", status: r.status, ok: r.ok, ms: r.ms, ...(r.ok ? {} : { error: r.text || `HTTP ${r.status}` }) });
  if (!r.ok) logFailedSend(deps, "test", r);
  return { status: r.status, ok: r.ok, body: r.text, ms: r.ms };
}
