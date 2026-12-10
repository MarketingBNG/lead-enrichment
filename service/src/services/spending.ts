/**
 * Spending: what Sales OS and the UIC dialer cost in one month, for the Admin page. Shows figures only; nothing here pauses or caps
 * anything (the research budget and its pause stay in research/spend-guard.ts).
 *  - Usage lines (each app reports only its own, so nothing is counted twice):
 *      Sales OS: AI dollars per vendor and task from the AI spend log (list prices, so an estimate), Apollo and Clay credits from the
 *      enrichment ledger, PDL matches from its monthly counter.
 *      UIC: read from the dialer's spend route with the Dialer link's token (the same token Sales OS sends dialer events with).
 *  - Fixed monthly bills (Zoho seats, server, Fireflies plan, ...): typed in by an admin here, in Sales OS only.
 * Every app answers in the same shape (AppSpend), so the totals add up.
 */
import { z } from "zod";
import type { Deps } from "../deps.js";
import { monthRange } from "../research/orchestrator.js";
import { monthUsage, usageUsd } from "../research/spend-guard.js";
import { fetchErrorText, loadDialerLink } from "./dialer-link.js";

export type SpendApp = "sales_os" | "uic";
export interface SpendLine {
  /** Who is paid: anthropic, gemini, apollo, clay, pdl, fireflies, ... */
  vendor: string;
  /** What it was for: an AI task name (lead_research, brief, translation, ...) or a use (enrichment, title_lookup, transcription). */
  feature: string;
  /** usage: metered use; plan: a plan quota (units used against it, dollars come from the fixed bills). */
  kind: "usage" | "plan";
  units: number | null;
  /** calls, credits, minutes, tokens, ... */
  unit: string | null;
  /** Dollars, or null when the use is covered by a plan (counted under fixed bills). */
  usd: number | null;
  /** true when the dollars come from list prices, not an invoice. */
  estimated: boolean;
}
export interface AppSpend { app: SpendApp; month: string; updatedAt: string; lines: SpendLine[] }

export interface FixedCost {
  id: string;
  vendor: string;
  label: string;
  usdPerMonth: number;
  /** Which app it is for ("both" when shared, such as the server or Zoho). */
  app: SpendApp | "both";
  /** First and last month it applies to (yyyy-mm); no last month = still paid. */
  from: string;
  to: string | null;
}

export const SPEND_FIXED_KEY = "spend:fixed";
/** UIC's spend route, on the same server as the Dialer link's events address. Months are UTC calendar months (yyyy-mm). */
export const UIC_SPEND_PATH = "/api/integrations/sales-os/spend";
export const UIC_SPEND_TIMEOUT_MS = 5_000;
export const MAX_FIXED_COSTS = 100;

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
export const isMonth = (m: unknown): m is string => typeof m === "string" && MONTH_RE.test(m);
export const monthOf = (d: Date): string => d.toISOString().slice(0, 7);
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Who is paid for an AI model. */
export const aiVendorOf = (model: string): string => (/gemini/i.test(model) ? "gemini" : "anthropic");

/** Sales OS's own lines for a month (yyyy-mm, UTC). */
export async function salesOsSpend(deps: Pick<Deps, "stores" | "clock">, month: string): Promise<AppSpend> {
  const mid = new Date(`${month}-15T00:00:00.000Z`);
  const [fromDay, toDay] = monthRange(mid);
  const [ai, credits, pdl] = await Promise.all([
    monthUsage(deps, mid),
    deps.stores.enrichment.creditsUsedInRange(fromDay, toDay),
    deps.stores.kv.get(`pdl:matches:${month}`).catch(() => null),
  ]);
  const byKey = new Map<string, SpendLine>();
  for (const u of ai.usage) {
    const vendor = aiVendorOf(u.model), feature = u.task || "other", key = `${vendor}\u0000${feature}`;
    const line = byKey.get(key) ?? { vendor, feature, kind: "usage" as const, units: 0, unit: "calls", usd: 0, estimated: true };
    line.units = (line.units ?? 0) + (u.requests || 0);
    line.usd = (line.usd ?? 0) + usageUsd(u);
    byKey.set(key, line);
  }
  const lines: SpendLine[] = [...byKey.values()].map((l) => ({ ...l, usd: round2(l.usd ?? 0) }));
  for (const vendor of ["apollo", "clay"] as const) {
    const used = credits.find((c) => c.provider === vendor)?.used ?? 0;
    if (used > 0) lines.push({ vendor, feature: "enrichment", kind: "plan", units: used, unit: "credits", usd: null, estimated: false });
  }
  const pdlUsed = Number(pdl) || 0;
  if (pdlUsed > 0) lines.push({ vendor: "pdl", feature: "title_lookup", kind: "plan", units: pdlUsed, unit: "credits", usd: null, estimated: false });
  lines.sort((a, b) => (b.usd ?? -1) - (a.usd ?? -1) || a.vendor.localeCompare(b.vendor) || a.feature.localeCompare(b.feature));
  return { app: "sales_os", month, updatedAt: deps.clock.now().toISOString(), lines };
}

const lineSchema = z.object({
  vendor: z.string().min(1).max(60),
  feature: z.string().min(1).max(80),
  kind: z.enum(["usage", "plan"]),
  units: z.number().finite().nullable(),
  unit: z.string().max(30).nullable(),
  usd: z.number().finite().min(0).nullable(),
  estimated: z.boolean().catch(true),
  // A plan's dollars are the monthly bill typed in Sales OS: never count them twice.
}).transform((l) => (l.kind === "plan" ? { ...l, usd: null } : l));
const appSpendSchema = z.object({
  month: z.string(),
  updatedAt: z.string().optional(),
  lines: z.array(lineSchema).max(500),
});

export type UicSpend =
  | { status: "ok"; spend: AppSpend }
  | { status: "off"; message: string }
  | { status: "error"; message: string };

/** UIC's lines for a month, read with the Dialer link's token. Never throws. */
export async function uicSpend(deps: Pick<Deps, "stores">, month: string, f: typeof fetch = fetch): Promise<UicSpend> {
  const link = await loadDialerLink(deps).catch(() => null);
  if (!link?.url || !link.token) return { status: "off", message: "The Dialer link has no address or token, so the dialer's spending can't be read." };
  if (!/^[!-~]+$/.test(link.token)) return { status: "error", message: "The Dialer link's token has characters that can't be sent; paste it again." };
  let url: URL;
  try { url = new URL(UIC_SPEND_PATH, new URL(link.url).origin); } catch { return { status: "error", message: "The Dialer link's address is not a web address." }; }
  url.searchParams.set("month", month);
  try {
    const res = await f(url, {
      headers: { authorization: `Bearer ${link.token}`, accept: "application/json", "user-agent": "sales-os" },
      signal: AbortSignal.timeout(UIC_SPEND_TIMEOUT_MS),
      // Never follow a redirect: the address was checked to be a public host, the redirect target was not.
      redirect: "manual",
    });
    if (res.status >= 300 && res.status < 400) return { status: "error", message: `The dialer answered ${res.status} (a redirect, which is not followed).` };
    if (!res.ok) return { status: "error", message: `The dialer answered ${res.status}${res.status === 404 ? " (its spending route is not live yet)" : ""}.` };
    let body: unknown;
    try { body = await res.json(); } catch { return { status: "error", message: "The dialer's answer was not JSON." }; }
    const parsed = appSpendSchema.safeParse(body);
    if (!parsed.success) return { status: "error", message: "The dialer's answer was not in the expected shape." };
    if (parsed.data.month !== month) return { status: "error", message: `The dialer answered for ${parsed.data.month}, not ${month}.` };
    return { status: "ok", spend: { app: "uic", month, updatedAt: parsed.data.updatedAt ?? new Date().toISOString(), lines: parsed.data.lines } };
  } catch (err) {
    return { status: "error", message: `The dialer could not be reached: ${fetchErrorText(err)}` };
  }
}

// ---------------------------------------------------------------- fixed monthly bills

const fixedSchema = z.object({
  id: z.string().min(1).max(40),
  vendor: z.string().trim().min(1).max(60),
  label: z.string().trim().max(120).default(""),
  usdPerMonth: z.number().finite().min(0).max(1_000_000),
  app: z.enum(["sales_os", "uic", "both"]),
  from: z.string().regex(MONTH_RE),
  to: z.string().regex(MONTH_RE).nullable().default(null),
}).refine((c) => !c.to || c.to >= c.from, { message: "The last month is before the first month", path: ["to"] });
export const fixedListSchema = z.array(fixedSchema).max(MAX_FIXED_COSTS);

export async function loadFixedCosts(deps: Pick<Deps, "stores">): Promise<FixedCost[]> {
  const raw = await deps.stores.kv.get(SPEND_FIXED_KEY);
  if (!raw) return [];
  try {
    const list: unknown = JSON.parse(raw);
    // One bad bill drops only itself, so the next Save does not wipe the rest.
    return Array.isArray(list) ? list.flatMap((c) => { const p = fixedSchema.safeParse(c); return p.success ? [p.data] : []; }) : [];
  } catch { return []; }
}
export async function saveFixedCosts(deps: Pick<Deps, "stores">, list: FixedCost[]): Promise<void> {
  await deps.stores.kv.set(SPEND_FIXED_KEY, JSON.stringify(list));
}
export const appliesIn = (c: Pick<FixedCost, "from" | "to">, month: string): boolean => c.from <= month && (!c.to || month <= c.to);

// ---------------------------------------------------------------- the month, both apps

export interface SpendingView {
  month: string;
  /** The month is not over yet. */
  current: boolean;
  salesOs: AppSpend;
  uic: UicSpend;
  /** Set when the AI spend log started inside this month: AI use before it counts lead research only. */
  aiLogSince: string | null;
  /** Every saved bill (for editing) and the ones that apply in this month. */
  fixed: FixedCost[];
  fixedThisMonth: FixedCost[];
  totals: {
    /** Metered dollars per app (null for UIC when it could not be read). */
    usage: { sales_os: number; uic: number | null };
    fixed: number;
    /** Usage + fixed; leaves UIC's usage out when it could not be read (see complete). */
    total: number;
    complete: boolean;
  };
}

export const sumUsd = (lines: SpendLine[]): number => round2(lines.reduce((s, l) => s + (l.usd ?? 0), 0));

export async function spendingView(deps: Pick<Deps, "stores" | "clock">, month: string, f: typeof fetch = fetch): Promise<SpendingView> {
  const [salesOs, uic, fixed, ai] = await Promise.all([
    salesOsSpend(deps, month), uicSpend(deps, month, f), loadFixedCosts(deps), monthUsage(deps, new Date(`${month}-15T00:00:00.000Z`)),
  ]);
  const fixedThisMonth = fixed.filter((c) => appliesIn(c, month));
  const own = sumUsd(salesOs.lines), dialer = uic.status === "ok" ? sumUsd(uic.spend.lines) : null;
  const fixedUsd = round2(fixedThisMonth.reduce((s, c) => s + c.usdPerMonth, 0));
  return {
    month, current: month === monthOf(deps.clock.now()), salesOs, uic, fixed, fixedThisMonth,
    aiLogSince: ai.logSince && ai.logSince.slice(0, 7) === month ? ai.logSince : null,
    totals: { usage: { sales_os: own, uic: dialer }, fixed: fixedUsd, total: round2(own + (dialer ?? 0) + fixedUsd), complete: dialer !== null },
  };
}
