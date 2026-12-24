/**
 * Counts this process's calls to Zoho CRM and the AI, and every "too many requests" answer, so a limit is seen before it hurts.
 * Kept in memory and added to a daily total once a minute (services/api-usage.ts). Never throws; no lead data is recorded.
 * Zoho credits per call: https://www.zoho.com/crm/developer/docs/api/v8/api-limits.html (COQL by its LIMIT, everything else 1).
 */
export interface ApiCount { calls: number; credits: number; throttled: number; busiestSecond: number; atOnce: number; /** What the provider says is left, lowest seen. */ remaining?: number; byKind: Record<string, number> }
export type ApiName = "zoho" | "ai";
const empty = (): ApiCount => ({ calls: 0, credits: 0, throttled: 0, busiestSecond: 0, atOnce: 0, byKind: {} });
let now: Record<ApiName, ApiCount> = { zoho: empty(), ai: empty() };
const second: Record<ApiName, { s: number; n: number }> = { zoho: { s: 0, n: 0 }, ai: { s: 0, n: 0 } };
const running: Record<ApiName, number> = { zoho: 0, ai: 0 };
const left: Partial<Record<ApiName, { n: number; at: number }>> = {};
/** What the provider last said is left (within the last 10 minutes); undefined = not said, so plenty (Zoho says it only once half of the day's credits are used). */
export const lastLeft = (api: ApiName): number | undefined => { const x = left[api]; return x && Date.now() - x.at < 10 * 60_000 ? x.n : undefined; };
const refusedAt: Partial<Record<ApiName, number>> = {};
/** The provider refused a call (too many requests) in the last 30 minutes. */
export const refusedLately = (api: ApiName): boolean => Date.now() - (refusedAt[api] ?? -Infinity) < 30 * 60_000;
export const forgetLeft = (): void => { delete left.zoho; delete left.ai; delete refusedAt.zoho; delete refusedAt.ai; };

export function zohoCredits(path: string, body?: unknown): number {
  if (!path.startsWith("/coql")) return 1;
  const q = String((body as { select_query?: unknown } | undefined)?.select_query ?? "");
  const n = Number(/\blimit\s+(?:\d+\s*,\s*)?(\d+)\s*$/i.exec(q)?.[1] ?? 200);
  return n <= 200 ? 1 : n <= 1000 ? 2 : 3;
}
/** "PUT /Leads/863..." -> "PUT /Leads/:id" */
export const kindOf = (method: string, path: string): string => `${method} ${path.split("?")[0]!.replace(/\/\d{6,}/g, "/:id")}`;

/** Wraps one call. `answer` gives its status and what the provider says is left. */
export async function counted<T>(api: ApiName, kind: string, credits: number, call: () => Promise<T>, answer: (r: T) => { status: number; remaining?: number }): Promise<T> {
  const c = now[api], s = Math.floor(Date.now() / 1000), sec = second[api];
  c.calls++; c.credits += credits; c.byKind[kind] = (c.byKind[kind] ?? 0) + 1;
  if (sec.s === s) sec.n++; else { sec.s = s; sec.n = 1; }
  c.busiestSecond = Math.max(c.busiestSecond, sec.n);
  c.atOnce = Math.max(c.atOnce, ++running[api]);
  try {
    const r = await call();
    const a = answer(r), cur = now[api];
    if (a.status === 429) { cur.throttled++; refusedAt[api] = Date.now(); }
    if (a.remaining !== undefined && Number.isFinite(a.remaining)) left[api] = { n: a.remaining, at: Date.now() };
    if (a.remaining !== undefined && Number.isFinite(a.remaining)) cur.remaining = Math.min(cur.remaining ?? Infinity, a.remaining);
    return r;
  } finally { running[api]--; }
}
/** The counts since the last call, and starts again from zero. */
export function takeCounts(): Record<ApiName, ApiCount> { const r = now; now = { zoho: empty(), ai: empty() }; return r; }
export function addCounts(a: ApiCount | undefined, b: ApiCount): ApiCount {
  const x = a ?? empty(), byKind = { ...x.byKind };
  for (const [k, n] of Object.entries(b.byKind)) byKind[k] = (byKind[k] ?? 0) + n;
  const rest = b.remaining ?? x.remaining;
  return { calls: x.calls + b.calls, credits: x.credits + b.credits, throttled: x.throttled + b.throttled, busiestSecond: Math.max(x.busiestSecond, b.busiestSecond), atOnce: Math.max(x.atOnce, b.atOnce), byKind, ...(rest !== undefined ? { remaining: rest } : {}) };
}
