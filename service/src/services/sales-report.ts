/**
 * Sales report (developer brief phase 4): conversion by tier, rep ranking and a skill matrix for one IST month.
 * One pass over the month's leads (lead mirror when ready, else a paged Zoho read; both read-only), research gate for the tier,
 * the allocation log for assignment and first-call times. Cached 5 minutes per month.
 * "Deal" = Zoho lead.converted: there is no deal id or won-stage on the lead, so won-deal counts are not available.
 */
import type { Deps } from "../deps.js";
import type { Assignment, Tier } from "../core/allocation.js";
import { tierOfPriority } from "../core/gate.js";
import { parseLeadForm, type ServiceTag } from "../core/lead-form.js";
import type { ListedLead, ListLeadsResult } from "../ports/index.js";
import { effective, loadAll, loadConfig } from "./allocation.js";
import { mirrorReady } from "./lead-mirror.js";

export const MIN_LEADS = 5;
const CAP = 20_000;
const PAGE = 200;
const TTL_MS = 5 * 60_000;
export const SERVICES = ["incorporation", "tax_accounting", "virtual_office", "compliance", "bank_account", "canada", "cfo", "other"] as const;
export type ServiceKey = (typeof SERVICES)[number];
export type TierKey = Tier | "none";
export const TIER_KEYS: TierKey[] = ["A", "B", "C", "none"];

export interface Cell { leads: number; converted: number; pct: number | null }
export interface RepRow {
  rep: string; name: string; leads: number; converted: number; pct: number | null;
  assigned: number; called: number; avgMinToFirstCall: number | null; pctWithinSla: number | null; misses: number;
  byTier: Record<TierKey, Cell>; byService: Record<ServiceKey, Cell>;
}
export interface SalesReport {
  month: string; from: string; to: string; generatedAt: string;
  /** "mirror" | "zoho" | "none" (mirror not ready and no leads read). */
  source: "mirror" | "zoho" | "none";
  capped: boolean;
  totalLeads: number;
  tiers: Array<{ tier: TierKey } & Cell>;
  tierFlag: string | null;
  reps: RepRow[];
  minLeads: number;
  hints: { deals: string; calls: string | null; tiers: string | null };
}

const pct = (c: number, n: number): number | null => (n > 0 ? Math.round((c / n) * 1000) / 10 : null);
const cell = (): Cell => ({ leads: 0, converted: 0, pct: null });
const bump = (c: Cell, conv: boolean) => { c.leads++; if (conv) c.converted++; };
const finish = (c: Cell) => { c.pct = pct(c.converted, c.leads); };

/** IST calendar month "YYYY-MM" -> UTC bounds (from inclusive, to exclusive). */
export function monthBounds(month: string): { from: string; to: string } | null {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]);
  const next = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, "0")}`;
  return { from: new Date(Date.parse(`${month}-01T00:00:00+05:30`)).toISOString(), to: new Date(Date.parse(`${next}-01T00:00:00+05:30`)).toISOString() };
}
export function currentMonthIst(now: Date): string {
  return new Date(now.getTime() + 5.5 * 3_600_000).toISOString().slice(0, 7);
}

async function monthLeads(deps: Deps, from: string, to: string): Promise<{ leads: ListedLead[]; source: SalesReport["source"]; capped: boolean }> {
  const useMirror = await mirrorReady(deps);
  const out: ListedLead[] = [];
  let cursor: string | null = "0";
  const q = { createdAfter: new Date(Date.parse(from) - 1000).toISOString(), createdBefore: to, order: "created_asc" as const, limit: PAGE };
  while (cursor !== null && out.length < CAP) {
    const r: ListLeadsResult = useMirror
      ? await deps.stores.leadMirror!.query({ ...q, cursor })
      : await deps.crm.listLeads({ ...q, cursor });
    out.push(...r.items);
    cursor = r.nextCursor;
  }
  return { leads: out, source: useMirror ? "mirror" : out.length ? "zoho" : "none", capped: cursor !== null };
}

async function tiersFor(deps: Deps, ids: string[]): Promise<Map<string, Tier>> {
  const out = new Map<string, Tier>();
  for (let i = 0; i < ids.length; i += 200) {
    const rows = await deps.stores.research.forLeads(ids.slice(i, i + 200), { slim: true });
    for (const [id, list] of Object.entries(rows)) {
      const g = effective(list)?.gate;
      const t = g && g.outcome === "pass" ? tierOfPriority(g.priority ?? null) : null;
      if (t) out.set(id, t);
    }
  }
  return out;
}

export async function buildSalesReport(deps: Deps, month: string): Promise<SalesReport> {
  const b = monthBounds(month)!;
  const [{ leads, source, capped }, cfg, assignments, users] = await Promise.all([
    monthLeads(deps, b.from, b.to), loadConfig(deps), loadAll(deps), deps.crm.listUsers().catch(() => []),
  ]);
  const tierOf = await tiersFor(deps, leads.map((l) => l.id));
  const ids = new Set(leads.map((l) => l.id));
  const keyOfOwner = (owner?: string) => cfg.reps.find((r) => r.zohoUserId && r.zohoUserId === owner)?.key ?? owner ?? "unassigned";
  const nameOf = (key: string) => cfg.reps.find((r) => r.key === key)?.name ?? users.find((u) => u.id === key)?.name ?? (key === "unassigned" ? "No owner" : key);

  const tiers = new Map<TierKey, Cell>(TIER_KEYS.map((t) => [t, cell()]));
  const reps = new Map<string, RepRow & { _min: number; _sla: number }>();
  const rowOf = (key: string) => {
    let r: (RepRow & { _min: number; _sla: number }) | undefined = reps.get(key);
    if (!r) {
      r = { rep: key, name: nameOf(key), leads: 0, converted: 0, pct: null, assigned: 0, called: 0, avgMinToFirstCall: null, pctWithinSla: null, misses: 0,
        byTier: Object.fromEntries(TIER_KEYS.map((t) => [t, cell()])) as Record<TierKey, Cell>,
        byService: Object.fromEntries(SERVICES.map((s) => [s, cell()])) as Record<ServiceKey, Cell>, _min: 0, _sla: 0 };
      reps.set(key, r);
    }
    return r;
  };

  for (const l of leads) {
    const a = assignments[l.id];
    const tier: TierKey = tierOf.get(l.id) ?? a?.tier ?? "none";
    const key = a?.rep ?? keyOfOwner(l.ownerId);
    const conv = l.converted === true;
    const r = rowOf(key);
    bump(tiers.get(tier)!, conv); bump(r, conv); bump(r.byTier[tier], conv);
    const tags = parseLeadForm(l).services;
    const real = SERVICES.filter((s): s is Exclude<ServiceKey, "other"> => s !== "other");
    const svc = new Set<ServiceKey>(tags.includes("all") ? real : tags.filter((t): t is Exclude<ServiceTag, "all"> => t !== "all"));
    if (!svc.size) svc.add("other");
    for (const s of svc) bump(r.byService[s], conv);
  }

  // Allocation log: only for leads created in the month.
  for (const a of Object.values(assignments) as Assignment[]) {
    if (!ids.has(a.leadId)) continue;
    for (const e of a.log) if (e.kind === "miss" && e.rep) rowOf(e.rep).misses++;
    if (!a.rep) continue;
    const r = rowOf(a.rep);
    r.assigned++;
    if (a.firstCallAt) {
      r.called++;
      r._min += Math.max(0, (Date.parse(a.firstCallAt) - Date.parse(a.assignedAt)) / 60_000);
      if (a.firstCallAt <= a.slaDueAt) r._sla++;
    }
  }

  const rows: RepRow[] = [...reps.values()].map(({ _min, _sla, ...r }) => {
    finish(r);
    for (const c of Object.values(r.byTier)) finish(c);
    for (const c of Object.values(r.byService)) finish(c);
    r.avgMinToFirstCall = r.called ? Math.round(_min / r.called) : null;
    // Missed leads were reassigned away, so they are no longer in "assigned": count them in the denominator.
    const slaBase = r.assigned + r.misses;
    r.pctWithinSla = slaBase ? Math.round((_sla / slaBase) * 100) : null;
    return r;
  });
  // Ranked by conversion, then speed (faster first); no data last.
  rows.sort((x, y) => (y.pct ?? -1) - (x.pct ?? -1) || (x.avgMinToFirstCall ?? Infinity) - (y.avgMinToFirstCall ?? Infinity) || y.leads - x.leads);

  const tierList = TIER_KEYS.map((t) => { const c = tiers.get(t)!; finish(c); return { tier: t, ...c }; });
  const A = tierList[0]!, B = tierList[1]!;
  const tierFlag = A.leads >= MIN_LEADS && B.leads >= MIN_LEADS && (A.pct ?? 0) <= (B.pct ?? 0)
    ? "Tier A converts no better than Tier B: tier rules need review." : null;
  const anyCall = rows.some((r) => r.called > 0);
  return {
    month, from: b.from, to: b.to, generatedAt: deps.clock.now().toISOString(), source, capped, totalLeads: leads.length,
    tiers: tierList, tierFlag, reps: rows, minLeads: MIN_LEADS,
    hints: {
      deals: "Deals = Zoho leads marked converted. Won deals and amounts are not on the lead, so they are not shown.",
      calls: anyCall ? null : "No calls logged yet for these leads (allocation or dialer). Speed and SLA show once reps call from Sales OS.",
      tiers: tierList[3]!.leads === leads.length && leads.length ? "No lead in this month has a research tier yet." : null,
    },
  };
}

const cache = new WeakMap<object, Map<string, { at: number; data: SalesReport }>>();
export async function salesReport(deps: Deps, month: string, fresh = false): Promise<SalesReport> {
  let m = cache.get(deps.stores);
  if (!m) cache.set(deps.stores, m = new Map());
  const now = deps.clock.now().getTime();
  const hit = m.get(month);
  if (hit && !fresh && now - hit.at < TTL_MS) return hit.data;
  const data = await buildSalesReport(deps, month);
  m.set(month, { at: now, data });
  return data;
}
