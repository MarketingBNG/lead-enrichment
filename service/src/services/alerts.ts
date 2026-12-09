/**
 * Alert channel (G02). Every notification Sales OS sends (follow-up due, allocation, stale records, budget warnings, failed
 * events ...) goes to the bell in the console and, when a channel is set, to a chat channel through an incoming webhook (Zoho
 * Cliq or Slack style, JSON {text, userId, link}). Before this the channel could only be set as a server variable, and nothing
 * showed whether alerts were going anywhere.
 * - Settings (kv `alerts:settings`): the channel's webhook address (it holds the channel's key, so only its host and last 4
 *   characters are ever shown) and an on/off switch. The ALERT_WEBHOOK_URL server variable is the fallback when none is saved.
 * - The result of the last send is kept (kv `alerts:last`) and shown in Admin, with a "Send test alert" button.
 * - A message goes to the channel, not to one person: reaching each rep personally needs a Cliq bot.
 * - Never throws: an alert never fails the work that sent it.
 */
import type { Clock, KvStore, Logger, Notifier } from "../ports/index.js";
import { dialerUrlProblem, fetchErrorText } from "./dialer-link.js";

export const ALERTS_SETTINGS_KEY = "alerts:settings";
export const ALERTS_LAST_KEY = "alerts:last";
const TIMEOUT_MS = 10_000;
const CACHE_MS = 10_000;
/** The last-send record is rewritten at most this often when nothing changed (a busy minute is one write, not one per alert). */
const RECORD_EVERY_MS = 60_000;

export interface AlertSettings { url: string | null; enabled: boolean; updatedAt?: string; updatedBy?: string }
export interface AlertSend { at: string; ok: boolean; status: number; test?: boolean; error?: string }
type Kv = { stores: { kv: KvStore } };

const cache = new WeakMap<object, { at: number; value: AlertSettings }>();

export async function loadAlertSettings(deps: Kv, opts: { fresh?: boolean } = {}): Promise<AlertSettings> {
  const kv = deps.stores.kv;
  const hit = cache.get(kv);
  if (!opts.fresh && hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const raw = await kv.get(ALERTS_SETTINGS_KEY);
  let value: AlertSettings = { url: null, enabled: false };
  if (raw) {
    try {
      const v = JSON.parse(raw) as Partial<AlertSettings>;
      value = { url: typeof v.url === "string" ? v.url : null, enabled: v.enabled === true, ...(v.updatedAt ? { updatedAt: v.updatedAt } : {}), ...(v.updatedBy ? { updatedBy: v.updatedBy } : {}) };
    } catch { /* unreadable: treated as not set */ }
  }
  cache.set(kv, { at: Date.now(), value });
  return value;
}
export async function saveAlertSettings(deps: Kv, s: AlertSettings): Promise<void> {
  await deps.stores.kv.set(ALERTS_SETTINGS_KEY, JSON.stringify(s));
  cache.delete(deps.stores.kv);
}
export async function lastAlertSend(deps: Kv): Promise<AlertSend | null> {
  const raw = await deps.stores.kv.get(ALERTS_LAST_KEY).catch(() => null);
  try { return raw ? JSON.parse(raw) as AlertSend : null; } catch { return null; }
}

/** Where alerts go now: the channel saved in Admin (when switched on), else the server variable, else nowhere (bell and log only). */
export function alertTarget(s: AlertSettings, envUrl?: string): { url: string; source: "admin" | "server" } | null {
  if (s.enabled && s.url) return { url: s.url, source: "admin" };
  if (envUrl) return { url: envUrl, source: "server" };
  return null;
}

const hostOf = (url: string | null | undefined): string | null => { try { return url ? new URL(url).host : null; } catch { return null; } };

/** What the Admin card sees: never the address, only its host and last 4 characters. */
export function alertView(s: AlertSettings, envUrl: string | undefined, last: AlertSend | null) {
  const t = alertTarget(s, envUrl);
  return {
    url: { set: !!s.url, host: hostOf(s.url), hint: s.url ? s.url.slice(-4) : null }, enabled: s.enabled,
    /** Where alerts go right now: "admin" (the channel saved here), "server" (the ALERT_WEBHOOK_URL variable) or null (bell and server log only). */
    sending: t ? { source: t.source, host: hostOf(t.url) } : null,
    updatedAt: s.updatedAt ?? null, updatedBy: s.updatedBy ?? null, lastSend: last,
  };
}

export const alertUrlProblem = dialerUrlProblem;

/** One POST of {text, userId, link}. Never throws; redirects are not followed (the address holds the channel's key). */
export async function postAlert(url: string, body: { text: string; userId: string; link?: string }, f: typeof fetch = fetch,
  opts: { followRedirects?: boolean } = {}): Promise<{ ok: boolean; status: number; error?: string }> {
  // The address holds the channel's key: whatever comes back is stored and shown, so the address is taken out of it first.
  const clean = (t: string) => t.split(url).join("[address]");
  try {
    const res = await f(url, { method: "POST", headers: { "content-type": "application/json", "user-agent": "sales-os" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS), redirect: opts.followRedirects ? "follow" : "manual" });
    if (res.status >= 300 && res.status < 400) return { ok: false, status: res.status, error: "The address redirects elsewhere; use the final address" };
    if (!res.ok) return { ok: false, status: res.status, error: clean((await res.text().catch(() => "")).slice(0, 300)) || `HTTP ${res.status}` };
    return { ok: true, status: res.status };
  } catch (err) {
    return { ok: false, status: 0, error: clean(fetchErrorText(err)) };
  }
}

const written = new WeakMap<object, AlertSend>();
async function record(deps: Kv & { clock: Clock }, r: { ok: boolean; status: number; error?: string }, test: boolean): Promise<void> {
  const kv = deps.stores.kv;
  const at = deps.clock.now().toISOString();
  const prev = written.get(kv);
  if (!test && prev && prev.ok === r.ok && prev.status === r.status && Date.parse(at) - Date.parse(prev.at) < RECORD_EVERY_MS) return;
  const rec: AlertSend = { at, ok: r.ok, status: r.status, ...(test ? { test: true } : {}), ...(r.error ? { error: r.error } : {}) };
  written.set(kv, rec);
  await kv.set(ALERTS_LAST_KEY, JSON.stringify(rec)).catch(() => undefined);
}

/**
 * The notifier behind the bell: posts to the channel in Admin (or the server variable) when there is one; else `fallback` (the log).
 * `deps` is read when an alert is sent (the stores are built after the notifier).
 */
export function channelNotifier(deps: () => Kv & { clock: Clock; log: Logger }, envUrl: string | undefined, fallback: Notifier, f: typeof fetch = fetch): Notifier {
  return {
    async notify(userId, message, link) {
      try {
        const d = deps();
        // A settings read that fails (the database blinks) must not lose the alert: carry on as if none were saved.
        const settings = await loadAlertSettings(d).catch((err) => {
          d.log.warn({ event: "alert_settings_unreadable", err: String(err) }, "alert channel settings could not be read");
          return { url: null, enabled: false } as AlertSettings;
        });
        const target = alertTarget(settings, envUrl);
        if (!target) { await fallback.notify(userId, message, link); return; }
        const text = link ? `${message}\n${link}` : message;
        // The server variable keeps its old behaviour (redirects followed); an address saved in Admin never follows one.
        const r = await postAlert(target.url, { text, userId, ...(link ? { link } : {}) }, f, { followRedirects: target.source === "server" });
        if (!r.ok) d.log.warn({ event: "alert_send_failed", status: r.status, error: r.error, userId }, "an alert did not reach the channel");
        await record(d, r, false);
      } catch (err) {
        try { deps().log.warn({ err: String(err), userId }, "alert not sent"); } catch { /* ignore */ }
      }
    },
  };
}

/** "Send test alert": one message to wherever alerts go now. */
export async function sendAlertTest(deps: Kv & { clock: Clock; log: Logger }, envUrl?: string): Promise<{ ok: boolean; status: number; error?: string; sentTo: "admin" | "server" | null }> {
  const target = alertTarget(await loadAlertSettings(deps, { fresh: true }), envUrl);
  if (!target) return { ok: false, status: 0, error: "No channel is set: alerts only show in the bell and the server log", sentTo: null };
  const r = await postAlert(target.url, { text: "Sales OS test alert: if you can read this, alerts reach this channel.", userId: "managers" }, fetch, { followRedirects: target.source === "server" });
  await record(deps, r, true);
  if (!r.ok) deps.log.warn({ event: "alert_test_failed", status: r.status, error: r.error }, "the test alert did not reach the channel");
  return { ...r, sentTo: target.source };
}
