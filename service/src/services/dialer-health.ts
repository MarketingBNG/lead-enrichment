/**
 * Is the dialer connection working? For Admin → Dialer link: what the dialer's API key did in the last 24 hours (read from the API
 * log), what Sales OS last sent the dialer, and a few plain warnings. Plain database reads: no Zoho, no AI.
 * The dialer's key is any live key that "can act for any person" (that is what a dialer serving every rep uses).
 */
import type { Deps } from "../deps.js";
import { workMinutesBetween } from "../core/allocation.js";
import { loadAll, loadConfig } from "./allocation.js";
import { lastDialerSend, loadDialerLink, type DialerSend } from "./dialer-link.js";

export const DIALER_HEALTH_HOURS = 24;
/** The dialer asks for each rep's leads about every 30 seconds; silence for this long in working time means something stopped. */
export const DIALER_SILENT_WORK_MINUTES = 60;
const ROUTE_ASK = "/api/allocation/mine";
const ROUTE_CALL_LOG = "/webhooks/dialer";
const ROUTE_OUTCOME = "/api/allocation/lead/:id/outcome";

export interface DialerHealth {
  /** off: no dialer key yet; check: something needs a look; ok: nothing to fix. */
  status: "off" | "check" | "ok";
  keys: string[];
  hours: number;
  link: { enabled: boolean; lastSend: DialerSend | null };
  /** The dialer asking for a rep's leads (GET /api/allocation/mine). */
  asked: { people: number; calls: number; lastAt: string | null };
  /** Call logs the dialer sent (POST /webhooks/dialer). */
  callLogs: { calls: number; lastAt: string | null };
  /** Outcomes the dialer sent as a separate call. */
  outcomes: { calls: number; lastAt: string | null };
  /**
   * total: every call refused or failed (status 400 and up). rateLimited: refused for going over the limit. people: asked for their leads and
   * refused (email not allowed in Sales OS, or removed). other: the rest, by status and route (e.g. 403 "lead is allocated to another rep").
   */
  refused: { total: number; rateLimited: number; people: Array<{ who: string; calls: number }>; other: Array<{ status: number; method: string; route: string; calls: number }> };
  /** Call logs for numbers that are not a lead allocated in Sales OS (personal calls, old contacts): turned away on purpose, not a fault. */
  notLeads: number;
  /** Open leads that have a dialer call but no outcome yet. */
  pendingOutcomes: number;
  warnings: string[];
}

export async function dialerHealth(deps: Deps): Promise<DialerHealth> {
  const now = deps.clock.now();
  const store = deps.stores.apiKeys;
  const keys = (await store?.list() ?? []).filter((k) => k.actsForAny && !k.revokedAt && !(k.expiresAt && Date.parse(k.expiresAt) <= now.getTime()));
  const link = await loadDialerLink(deps);
  const lastSend = await lastDialerSend(deps);
  const out: DialerHealth = {
    status: "off", keys: keys.map((k) => k.name), hours: DIALER_HEALTH_HOURS, link: { enabled: link.enabled && !!link.url && !!link.token, lastSend },
    asked: { people: 0, calls: 0, lastAt: null }, callLogs: { calls: 0, lastAt: null }, outcomes: { calls: 0, lastAt: null },
    refused: { total: 0, rateLimited: 0, people: [], other: [] }, notLeads: 0, pendingOutcomes: 0, warnings: [],
  };
  if (!store || !keys.length) { out.warnings.push("No dialer key yet. In Admin → API keys, create one with \"Can act for any person\" and give it to the dialer."); return out; }

  const since = new Date(now.getTime() - DIALER_HEALTH_HOURS * 3_600_000).toISOString();
  const groups = await store.logGroups({ keyIds: keys.map((k) => k.id), since });
  const newer = (a: string | null, b: string) => (a === null || b > a ? b : a);
  const askers = new Set<string>();
  const refusedBy = new Map<string, number>();
  const otherBy = new Map<string, { status: number; method: string; route: string; calls: number }>();
  for (const g of groups) {
    if (g.status === 404 && g.method === "POST" && g.route === ROUTE_CALL_LOG) out.notLeads += g.calls;
    else if (g.status >= 400) {
      out.refused.total += g.calls;
      if (g.status === 429) out.refused.rateLimited += g.calls;
      // A person the dialer asked for and Sales OS refused: the email is not allowed (or removed). Any other refusal has another cause.
      else if (g.status === 403 && g.method === "GET" && g.route === ROUTE_ASK) refusedBy.set(g.actedAs ?? "unknown", (refusedBy.get(g.actedAs ?? "unknown") ?? 0) + g.calls);
      else {
        const k = `${g.status} ${g.method} ${g.route}`;
        const o = otherBy.get(k);
        if (o) o.calls += g.calls; else otherBy.set(k, { status: g.status, method: g.method, route: g.route ?? "(no route)", calls: g.calls });
      }
    }
    else if (g.method === "GET" && g.route === ROUTE_ASK) { out.asked.calls += g.calls; out.asked.lastAt = newer(out.asked.lastAt, g.lastAt); if (g.actedAs) askers.add(g.actedAs); }
    else if (g.method === "POST" && g.route === ROUTE_CALL_LOG) { out.callLogs.calls += g.calls; out.callLogs.lastAt = newer(out.callLogs.lastAt, g.lastAt); }
    else if (g.method === "POST" && g.route === ROUTE_OUTCOME) { out.outcomes.calls += g.calls; out.outcomes.lastAt = newer(out.outcomes.lastAt, g.lastAt); }
  }
  out.asked.people = askers.size;
  out.refused.people = [...refusedBy].map(([who, calls]) => ({ who, calls })).sort((a, b) => b.calls - a.calls).slice(0, 5);
  out.refused.other = [...otherBy.values()].sort((a, b) => b.calls - a.calls).slice(0, 5);

  const cfg = await loadConfig(deps).catch(() => null);
  const all = await loadAll(deps).catch(() => ({}));
  out.pendingOutcomes = Object.values(all).filter((a) => a.outcomePending && !a.closed && a.calls.some((c) => c.source === "dialer")).length;

  const w = out.warnings;
  if (!out.link.enabled) w.push("Instant updates are off, so a rep sees a new lead only when the dialer next asks.");
  else if (lastSend && !lastSend.ok) w.push(`The last update sent to the dialer failed (${lastSend.status || "no answer"}).`);
  // Silence only counts in working time: a Saturday-evening ask seen on Sunday or Monday morning is not a problem.
  const from = out.asked.lastAt ? Date.parse(out.asked.lastAt) : now.getTime() - DIALER_HEALTH_HOURS * 3_600_000;
  const quiet = cfg?.workHours ? workMinutesBetween(from, now.getTime(), cfg.workHours) : (now.getTime() - from) / 60_000;
  if (quiet > DIALER_SILENT_WORK_MINUTES) {
    w.push(out.asked.lastAt ? `The dialer has not asked for leads for ${Math.round(quiet)} working minutes.` : `The dialer has not asked for leads in the last ${DIALER_HEALTH_HOURS} hours.`);
  }
  // A few calls over the limit are normal (the dialer waits and asks again); warn only when it is more than 1 in 100 lead requests.
  if (out.refused.rateLimited > Math.max(10, out.asked.calls / 100)) w.push(`${out.refused.rateLimited} calls from the dialer were refused for going over the calls-a-minute limit.`);
  for (const p of out.refused.people) {
    w.push(p.who === "unknown" ? `${p.calls} calls with no person named were refused.`
      : `${p.who} was refused ${p.calls} times: that email is not allowed in Sales OS, or the person was removed. Add them, or have the dialer skip them.`);
  }
  out.status = w.length ? "check" : "ok";
  return out;
}
