/** Daily totals of our Zoho and AI calls (util/api-usage.ts), saved every minute, and a warning when a limit is hit or near. */
import type { Deps } from "../deps.js";
import { addCounts, takeCounts, type ApiCount, type ApiName } from "../util/api-usage.js";

type Day = Record<ApiName, ApiCount> & { from: string; minute?: Record<ApiName, number> };
const key = (day: string) => `apiusage:${day}`, TOLD = "apiusage:told";
const istDay = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);
/** Zoho only says how many credits are left once half of the day's are used. */
export const ZOHO_LOW = 30_000;

export async function apiUsageTick(deps: Pick<Deps, "stores" | "clock" | "log" | "notifier">): Promise<{ zoho: number; ai: number; throttled: number }> {
  const c = takeCounts(), at = deps.clock.now(), k = key(istDay(at)), raw = await deps.stores.kv.get(k);
  let cur: Partial<Day> = {};
  try { cur = raw ? (JSON.parse(raw) as Day) : {}; } catch { /* starts again */ }
  const busiest = { zoho: Math.max(cur.minute?.zoho ?? 0, c.zoho.calls), ai: Math.max(cur.minute?.ai ?? 0, c.ai.calls) };
  await deps.stores.kv.set(k, JSON.stringify({ from: cur.from ?? at.toISOString(), zoho: addCounts(cur.zoho, c.zoho), ai: addCounts(cur.ai, c.ai), minute: busiest }));
  const why = [c.zoho.throttled ? `Zoho refused ${c.zoho.throttled} of our calls in the last minute (too many requests).` : "", c.ai.throttled ? `The AI refused ${c.ai.throttled} calls in the last minute (too many requests).` : "",
    c.zoho.remaining !== undefined && c.zoho.remaining < ZOHO_LOW ? `Zoho has only ${c.zoho.remaining} API credits left today, for all apps together.` : ""].filter(Boolean).join(" ");
  if (why) {
    deps.log.warn({ zoho: c.zoho, ai: c.ai }, "api usage: at or near a limit");
    if (at.getTime() - Date.parse((await deps.stores.kv.get(TOLD)) ?? "1970-01-01") > 6 * 3_600_000) { await deps.stores.kv.set(TOLD, at.toISOString()); await deps.notifier.notify("ops", `${why} New leads may reach the CRM late.`).catch(() => undefined); }
  }
  return { zoho: c.zoho.calls, ai: c.ai.calls, throttled: c.zoho.throttled + c.ai.throttled };
}
export async function apiUsage(deps: Pick<Deps, "stores" | "clock">, daysBack = 0): Promise<Day | null> {
  const raw = await deps.stores.kv.get(key(istDay(new Date(deps.clock.now().getTime() - daysBack * 86_400_000))));
  try { return raw ? (JSON.parse(raw) as Day) : null; } catch { return null; }
}
