/**
 * Ad spend per campaign, lead source or UTM source / medium (G27). A manager types what was spent in a month; the Sales report then
 * shows cost per lead, per converted lead (deal) and per won deal, and the return when Deal amounts are readable.
 * Own database only: no Zoho write, no ad-platform connection, no AI. Amounts are in the same currency as the Deal amounts (no
 * conversion is done). Spend is kept per month (IST, like the report) in kv `adspend:<yyyy-MM>`, and laid over the report when it is
 * read, so a change shows at once and never waits for the report's cache.
 */
import type { Deps } from "../deps.js";
import type { SalesReport, SourceRow } from "./sales-report.js";

export const SPEND_KINDS = ["campaign", "source", "utm"] as const;
export type SpendKind = (typeof SPEND_KINDS)[number];
export const spendKey = (month: string) => `adspend:${month}`;
/** Set once any spend has been typed: the digest only asks for last month's spend from then on. */
export const SPEND_USED_KEY = "adspend:used";
const MAX_AMOUNT = 1_000_000_000;
/** Long enough for any key the report builds (two 255-character UTM fields, or a long ad name). */
const KEY_MAX = 600;
/** Hidden rows named to the console so spend can still be typed on them (the rest of a long list is typed by name). */
const MORE_MAX = 100;
export const OTHER_LABEL: Record<SpendKind, string> = { campaign: "Other campaigns", source: "Other sources", utm: "Other UTM source / medium" };
const TOP = 15;

export interface SpendMonth { campaign: Record<string, number>; source: Record<string, number>; utm: Record<string, number>; updatedAt?: string; updatedBy?: string }
const empty = (): SpendMonth => ({ campaign: {}, source: {}, utm: {} });
/** The amount stored under exactly this key (not an inherited property such as "constructor"). */
const own = (m: Record<string, number>, k: string): number | undefined => (Object.hasOwn(m, k) ? m[k] : undefined);

export async function loadSpend(deps: Pick<Deps, "stores">, month: string): Promise<SpendMonth> {
  const raw = await deps.stores.kv.get(spendKey(month));
  if (!raw) return empty();
  try {
    const v = JSON.parse(raw) as Partial<SpendMonth>;
    const clean = (m: unknown): Record<string, number> => {
      const out: Record<string, number> = {};
      for (const [k, a] of Object.entries((m && typeof m === "object" ? m : {}) as Record<string, unknown>)) if (k && typeof a === "number" && Number.isFinite(a) && a >= 0) out[k] = a;
      return out;
    };
    return { campaign: clean(v.campaign), source: clean(v.source), utm: clean(v.utm), ...(v.updatedAt ? { updatedAt: v.updatedAt } : {}), ...(v.updatedBy ? { updatedBy: v.updatedBy } : {}) };
  } catch { return empty(); }
}

/** Why a spend entry cannot be saved, or null. */
export function spendProblem(kind: unknown, key: unknown, amount: unknown): string | null {
  if (!SPEND_KINDS.includes(kind as SpendKind)) return "kind must be campaign, source or utm";
  if (typeof key !== "string" || !key.trim() || key.trim().length > KEY_MAX) return `Name the ${kind} (1 to ${KEY_MAX} characters)`;
  if (Object.values(OTHER_LABEL).includes(key.trim())) return "That row is a total of many; enter spend on the individual rows";
  if (key.trim() === "__proto__") return "That name cannot be used";
  if (amount !== null && (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0 || amount > MAX_AMOUNT)) return `Spend must be a number from 0 to ${MAX_AMOUNT.toLocaleString("en-US")}, or null to clear it`;
  return null;
}

// Read-change-write of one month: one change at a time in this process, so two people typing at once do not undo each other.
const chain = new Map<string, Promise<unknown>>();
export function setSpend(deps: Pick<Deps, "stores" | "clock">, month: string, kind: SpendKind, key: string, amount: number | null, by: string): Promise<{ before: number | null; after: number | null; spend: SpendMonth }> {
  const run = async () => {
    const cur = await loadSpend(deps, month);
    const k = key.trim();
    const before = own(cur[kind], k) ?? null;
    const after = amount === null ? null : Math.round(amount * 100) / 100;
    if (after === null) delete cur[kind][k]; else cur[kind][k] = after;
    cur.updatedAt = deps.clock.now().toISOString(); cur.updatedBy = by;
    await deps.stores.kv.set(spendKey(month), JSON.stringify(cur));
    if (after !== null) await deps.stores.kv.set(SPEND_USED_KEY, "1");
    return { before, after, spend: cur };
  };
  const prev = chain.get(month) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(run);
  chain.set(month, next);
  void next.finally(() => { if (chain.get(month) === next) chain.delete(month); }).catch(() => undefined);
  return next;
}

const pct = (c: number, n: number): number | null => (n > 0 ? Math.round((c / n) * 1000) / 10 : null);
const r2 = (n: number) => Math.round(n * 100) / 100;

/** One row with its spend and what the spend buys. Costs are left empty (null) without spend, or without the count to divide by. */
function finish(r: SourceRow, spend: number | null, conv: boolean, value: boolean): SourceRow {
  const has = spend !== null && spend > 0;
  return {
    ...r, pct: pct(r.converted, r.leads), wonPct: pct(r.won, r.leads), wonValue: Math.round(r.wonValue), spend,
    costPerLead: has && r.leads > 0 ? r2(spend / r.leads) : null,
    costPerDeal: has && conv && r.converted > 0 ? r2(spend / r.converted) : null,
    costPerWon: has && r.won > 0 ? r2(spend / r.won) : null,
    returnX: has && value ? r2(r.wonValue / spend) : null,
  };
}

/**
 * The rows of one table: the top TOP rows by leads plus every row with spend typed, the rest as one "Other" row (flagged `other`, so a real
 * row that merely starts with "Other" is not mistaken for it). `more` names the rows folded into "Other" so spend can be typed on them.
 * The total counts only rows with spend above 0: a 0 means "no paid spend" (an organic row) and must not dilute the cost per lead.
 */
export function spendRows(all: SourceRow[], spend: Record<string, number>, kind: SpendKind, conv: boolean, value: boolean): { rows: SourceRow[]; total: SpendTotal; more: string[] } {
  const byKey = new Map(all.map((r) => [r.key, r] as const));
  for (const k of Object.keys(spend)) if (!byKey.has(k)) byKey.set(k, { key: k, leads: 0, converted: 0, pct: null, won: 0, wonPct: null, wonValue: 0 });
  const sorted = [...byKey.values()].sort((x, y) => y.leads - x.leads || (own(spend, y.key) ?? -1) - (own(spend, x.key) ?? -1) || x.key.localeCompare(y.key));
  const shown = sorted.filter((r, i) => i < TOP || own(spend, r.key) !== undefined);
  const rest = sorted.filter((r) => !shown.includes(r));
  const rows = shown.map((r) => finish(r, own(spend, r.key) ?? null, conv, value));
  if (rest.length) rows.push({ ...finish(rest.reduce((o, r) => ({ ...o, leads: o.leads + r.leads, converted: o.converted + r.converted, won: o.won + r.won, wonValue: o.wonValue + r.wonValue }),
    { key: OTHER_LABEL[kind], leads: 0, converted: 0, pct: null, won: 0, wonPct: null, wonValue: 0 } as SourceRow), null, conv, value), other: true });
  const withSpend = shown.filter((r) => (own(spend, r.key) ?? 0) > 0);
  const sum = withSpend.reduce((o, r) => ({ spend: o.spend + own(spend, r.key)!, leads: o.leads + r.leads, converted: o.converted + r.converted, won: o.won + r.won, wonValue: o.wonValue + r.wonValue }),
    { spend: 0, leads: 0, converted: 0, won: 0, wonValue: 0 });
  const t = finish({ key: "Total", leads: sum.leads, converted: sum.converted, pct: null, won: sum.won, wonPct: null, wonValue: sum.wonValue }, withSpend.length ? sum.spend : null, conv, value);
  return {
    rows,
    total: { rows: withSpend.length, spend: r2(sum.spend), leads: sum.leads, converted: sum.converted, won: sum.won, costPerLead: t.costPerLead ?? null, costPerDeal: t.costPerDeal ?? null, costPerWon: t.costPerWon ?? null, returnX: t.returnX ?? null },
    more: rest.slice(0, MORE_MAX).map((r) => r.key),
  };
}

/** What the rows that have spend add up to: spend, the leads / deals / won they brought, and the costs. */
export interface SpendTotal { rows: number; spend: number; leads: number; converted: number; won: number; costPerLead: number | null; costPerDeal: number | null; costPerWon: number | null; returnX: number | null }

/** The unrounded full tables kept by the report builder (not sent to the browser). */
export interface AllSourceRows { campaign: SourceRow[]; source: SourceRow[]; utm: SourceRow[] }

/** Lays the month's spend over the report: replaces the three tables and adds the totals. Pure. */
export function applySpend(report: SalesReport, all: AllSourceRows, spend: SpendMonth): SalesReport {
  const conv = report.conversionAvailable;
  const value = report.wonValueAvailable;
  const c = spendRows(all.campaign, spend.campaign, "campaign", conv, value);
  const s = spendRows(all.source, spend.source, "source", conv, value);
  const u = spendRows(all.utm, spend.utm, "utm", conv, value);
  return { ...report, campaigns: c.rows, sources: s.rows, utm: u.rows,
    spend: { totals: { campaign: c.total, source: s.total, utm: u.total }, more: { campaign: c.more, source: s.more, utm: u.more }, ...(spend.updatedAt ? { updatedAt: spend.updatedAt } : {}), ...(spend.updatedBy ? { updatedBy: spend.updatedBy } : {}) } };
}
