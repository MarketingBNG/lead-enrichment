/**
 * Sales report (developer brief phase 4): conversion by tier, rep ranking and a skill matrix for one IST month.
 * One pass over the month's leads (lead mirror when ready, else a paged Zoho read; both read-only), research gate for the tier,
 * the allocation log for assignment and first-call times. Cached 5 minutes per month.
 * "Deal" = Zoho lead.converted. The lead mirror also copies the Deal each converted lead became (lead.deal): its stage gives won / lost
 * and its amount the won value (amounts of 1 or less are Zoho placeholders and are not added).
 */
import type { Deps } from "../deps.js";
import { calledBeforeGiven, type Assignment, type Tier } from "../core/allocation.js";
import { isOffService, tierOfPriority } from "../core/gate.js";
import { parseLeadForm, type ServiceTag } from "../core/lead-form.js";
import { bookedState, neverReallyCalled, ownCalls } from "../core/booked-call.js";
import { contactActivityAt, needsAction } from "../core/needs-action.js";
import type { ListedLead, ListLeadsResult } from "../ports/index.js";
import { effective, loadAll, loadConfig } from "./allocation.js";
import { mirrorReady } from "./lead-mirror.js";
import { applySpend, loadSpend, type AllSourceRows, type SpendKind, type SpendTotal } from "./ad-spend.js";
import { rawStatusOf, statusGroup } from "../core/status-groups.js";

export const MIN_LEADS = 5;
const CAP = 20_000;
const PAGE = 200;
const TTL_MS = 5 * 60_000;
export const SERVICES = ["incorporation", "tax_accounting", "virtual_office", "compliance", "bank_account", "canada", "cfo", "other"] as const;
export type ServiceKey = (typeof SERVICES)[number];
export type TierKey = Tier | "none";
export const TIER_KEYS: TierKey[] = ["A", "B", "C", "none"];

/** won / wonPct: converted leads whose Deal is won, as a share of all leads (needs the copied Deals). */
export interface Cell { leads: number; converted: number; pct: number | null; won: number; wonPct: number | null }
export interface RepRow {
  rep: string; name: string; leads: number; converted: number; pct: number | null;
  assigned: number; called: number; avgMinToFirstCall: number | null; pctWithinSla: number | null; misses: number;
  /** Converted leads whose Deal is won / lost, and the won Deals' amount (placeholders of 1 or less left out). */
  won: number; wonPct: number | null; lost: number; wonValue: number;
  byTier: Record<TierKey, Cell>; byService: Record<ServiceKey, Cell>;
}
/** Why the month's leads were lost: Zoho lead loss / conversion-failure reasons, and lost Deals' Reason for Loss. */
export interface ReasonRow { reason: string; kind: "lead_lost" | "conversion_failed" | "deal_lost"; leads: number }
/** Leads, deals and won value per campaign (ad campaign, else UTM campaign, else Zoho campaign name) or per lead source. */
export interface SourceRow {
  key: string; leads: number; converted: number; pct: number | null; won: number; wonPct: number | null; wonValue: number;
  /** Ad spend typed for this row this month (G27), and what it buys: null without spend or without a count to divide by. returnX = won value / spend. */
  spend?: number | null; costPerLead?: number | null; costPerDeal?: number | null; costPerWon?: number | null; returnX?: number | null;
  /** The row that adds up the rest of a long table (it takes no spend of its own). */
  other?: true;
}
export const NO_DEAL = "Converted without a Deal";
export const NOT_COPIED = "Deal not copied yet";
export type DealOutcome = "won" | "lost" | "open";
export interface DealStageRow { stage: string; outcome: DealOutcome; deals: number; value: number }
export interface SalesReport {
  month: string; from: string; to: string; generatedAt: string;
  /** "mirror" | "zoho" | "none" (mirror not ready and no leads read). */
  source: "mirror" | "zoho" | "none";
  capped: boolean;
  /** False while the lead mirror holds no converted lead (Zoho hides them until the converted read has run): show "not available yet", not 0%. */
  conversionAvailable: boolean;
  totalLeads: number;
  tiers: Array<{ tier: TierKey } & Cell>;
  tierFlag: string | null;
  /** False while allocation is switched off: speed, on-time and missed columns stay empty until it is on. */
  allocationEnabled: boolean;
  reps: RepRow[];
  /** The month's converted leads by the Zoho stage of their Deal (NO_DEAL / NOT_COPIED rows for leads without a Deal snapshot). */
  dealStages: DealStageRow[];
  /** False when no Deal has an amount (Zoho does not let Sales OS read Deals.Amount): show won value as not available, not 0. */
  wonValueAvailable: boolean;
  reasons: ReasonRow[];
  /** Top campaigns by leads (the rest summed into "Other campaigns"). */
  campaigns: SourceRow[];
  sources: SourceRow[];
  /** UTM source / medium (the lead's utm_source and utm_medium). */
  utm?: SourceRow[];
  /** Ad spend totals per table, added by salesReport() (G27). */
  spend?: { totals: Record<SpendKind, SpendTotal>; more: Record<SpendKind, string[]>; updatedAt?: string; updatedBy?: string };
  minLeads: number;
  hints: { deals: string; calls: string | null; tiers: string | null };
}

/** Zoho Deal stages that count as won (the client signed: delivery started or done). */
const WON_STAGES = new Set(["Commercials Accepted", "Project In Progress", "Project Completed", "Deal Complete"]);
const LOST_STAGES = new Set(["Deal Lost"]);
export const dealOutcome = (stage: string | undefined): DealOutcome => (stage && WON_STAGES.has(stage) ? "won" : stage && LOST_STAGES.has(stage) ? "lost" : "open");
/** Amounts of 1 or less are placeholders entered in Zoho, not real values. */
const realAmount = (a: number | undefined) => (typeof a === "number" && a > 1 ? a : 0);

function topSources(m: Map<string, SourceRow>, n: number, otherLabel: string): SourceRow[] {
  const all = [...m.values()].sort((x, y) => y.leads - x.leads);
  const top = all.slice(0, n);
  const rest = all.slice(n);
  if (rest.length) top.push(rest.reduce((o, r) => ({ ...o, leads: o.leads + r.leads, converted: o.converted + r.converted, won: o.won + r.won, wonValue: o.wonValue + r.wonValue }),
    { key: otherLabel, leads: 0, converted: 0, pct: null, won: 0, wonPct: null, wonValue: 0 } as SourceRow));
  return top.map((r) => ({ ...r, pct: pct(r.converted, r.leads), wonPct: pct(r.won, r.leads), wonValue: Math.round(r.wonValue) }));
}

/**
 * Display name for an owner key: the allocation rep's name, else the Zoho user's, else a disabled / deleted Zoho user's name marked
 * "(former)", else "Unknown owner ·<last 4 digits>" (never a bare Zoho id).
 */
/** The allocation rep for a Zoho owner: same Zoho user id, or (no id set) the same email as that Zoho user. */
export function repForOwner(reps: Array<{ key: string; zohoUserId?: string; email?: string }>, users: Array<{ id: string; email?: string }>, ownerId?: string | null) {
  if (!ownerId) return undefined;
  const byId = reps.find((r) => r.zohoUserId && r.zohoUserId === ownerId);
  if (byId) return byId;
  const email = users.find((u) => u.id === ownerId)?.email?.trim().toLowerCase();
  return email ? reps.find((r) => !r.zohoUserId && r.email && r.email.trim().toLowerCase() === email) : undefined;
}

export async function ownerNamer(deps: Deps, reps: { key: string; name: string }[], users: { id: string; name?: string }[]): Promise<(key: string) => string> {
  let former: Map<string, string> | null = null;
  const formerNames = async () => {
    if (former) return former;
    try { former = deps.crm.userNamesAll ? await deps.crm.userNamesAll() : new Map(); } catch { former = new Map(); }
    return former;
  };
  const all = await formerNames();
  return (key: string) => {
    if (key === "unassigned") return "No owner";
    const n = reps.find((r) => r.key === key)?.name ?? users.find((u) => u.id === key)?.name;
    if (n) return n;
    const f = all.get(key);
    if (f) return `${f} (former)`;
    return /^\d{6,}$/.test(key) ? `Unknown owner ·${key.slice(-4)}` : key;
  };
}

const pct = (c: number, n: number): number | null => (n > 0 ? Math.round((c / n) * 1000) / 10 : null);
const cell = (): Cell => ({ leads: 0, converted: 0, pct: null, won: 0, wonPct: null });
const bump = (c: Cell, conv: boolean) => { c.leads++; if (conv) c.converted++; };
const finish = (c: Cell) => { c.pct = pct(c.converted, c.leads); c.wonPct = pct(c.won, c.leads); };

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

/** The report plus the full, unrounded campaign / source / UTM tables that salesReport() lays the month's ad spend over (never sent on). */
export async function buildSalesReport(deps: Deps, month: string): Promise<SalesReport & { _all: AllSourceRows }> {
  const b = monthBounds(month)!;
  const [{ leads, source, capped }, cfg, assignments, users] = await Promise.all([
    monthLeads(deps, b.from, b.to), loadConfig(deps), loadAll(deps), deps.crm.listUsers().catch(() => []),
  ]);
  // Zoho hides converted leads from a read unless asked for: with none in the mirror (or none in a live read) 0% would be wrong.
  const conversionAvailable = source === "mirror" ? (await deps.stores.leadMirror!.countConverted()) > 0 : leads.some((l) => l.converted === true);
  const tierOf = await tiersFor(deps, leads.map((l) => l.id));
  const ids = new Set(leads.map((l) => l.id));
  const keyOfOwner = (owner?: string) => repForOwner(cfg.reps, users, owner)?.key ?? owner ?? "unassigned";
  const nameOf = await ownerNamer(deps, cfg.reps, users);

  const tiers = new Map<TierKey, Cell>(TIER_KEYS.map((t) => [t, cell()]));
  const reps = new Map<string, RepRow & { _min: number; _sla: number }>();
  const rowOf = (key: string) => {
    let r: (RepRow & { _min: number; _sla: number }) | undefined = reps.get(key);
    if (!r) {
      r = { rep: key, name: nameOf(key), leads: 0, converted: 0, pct: null, won: 0, wonPct: null, lost: 0, wonValue: 0, assigned: 0, called: 0, avgMinToFirstCall: null, pctWithinSla: null, misses: 0,
        byTier: Object.fromEntries(TIER_KEYS.map((t) => [t, cell()])) as Record<TierKey, Cell>,
        byService: Object.fromEntries(SERVICES.map((s) => [s, cell()])) as Record<ServiceKey, Cell>, _min: 0, _sla: 0 };
      reps.set(key, r);
    }
    return r;
  };

  const stages = new Map<string, DealStageRow>();
  const reasons = new Map<string, ReasonRow>();
  const addReason = (reason: string | undefined, kind: ReasonRow["kind"]) => {
    const r = reason?.trim();
    if (!r || r === "-None-") return;
    const k = `${kind}|${r}`;
    const row = reasons.get(k) ?? { reason: r, kind, leads: 0 };
    row.leads++; reasons.set(k, row);
  };
  const campaigns = new Map<string, SourceRow>();
  const sources = new Map<string, SourceRow>();
  const utms = new Map<string, SourceRow>();
  const srcRow = (m: Map<string, SourceRow>, key: string) => {
    let r = m.get(key);
    if (!r) m.set(key, r = { key, leads: 0, converted: 0, pct: null, won: 0, wonPct: null, wonValue: 0 });
    return r;
  };
  for (const l of leads) {
    const a = assignments[l.id]?.test ? undefined : assignments[l.id]; // a test lead counts as its Zoho owner's, never the tester's
    const tier: TierKey = tierOf.get(l.id) ?? a?.tier ?? "none";
    const key = a?.rep ?? keyOfOwner(l.ownerId);
    const conv = l.converted === true;
    const r = rowOf(key);
    bump(tiers.get(tier)!, conv); bump(r, conv); bump(r.byTier[tier], conv);
    addReason(l.lostReason, "lead_lost");
    addReason(l.conversionFailureReason, "conversion_failed");
    const campaign = [l.adCampaign, l.utmCampaign, l.campaignName].map((v) => v?.trim()).find((v) => v && v !== "-None-") ?? "No campaign";
    const leadWon = conv && !!l.deal && dealOutcome(l.deal.stage) === "won";
    const [utmSource, utmMedium] = [l.utmSource, l.utmMedium].map((v) => (v?.trim() && v.trim() !== "-None-" ? v.trim() : undefined));
    const utm = utmSource || utmMedium ? `${utmSource ?? "(none)"} / ${utmMedium ?? "(none)"}` : "No UTM";
    for (const sr of [srcRow(campaigns, campaign), srcRow(sources, l.leadSource?.trim() || "No source"), srcRow(utms, utm)]) {
      sr.leads++; if (conv) sr.converted++;
      if (leadWon) { sr.won++; sr.wonValue += realAmount(l.deal?.amount); }
    }
    if (conv && l.deal && dealOutcome(l.deal.stage) === "lost") addReason(l.deal.lossReason, "deal_lost");
    if (conv) {
      // No Deal snapshot: the lead was converted without a Deal in Zoho (no Converted_Deal), or the Deal read has not run yet.
      const stage = l.deal?.stage ?? (l.deal ? "No stage" : l.dealId ? NOT_COPIED : NO_DEAL);
      const outcome = l.deal ? dealOutcome(l.deal.stage) : "open";
      const value = outcome === "won" ? realAmount(l.deal?.amount) : 0;
      const s = stages.get(stage) ?? { stage, outcome, deals: 0, value: 0 };
      s.deals++; s.value += value; stages.set(stage, s);
      if (outcome === "won") { r.won++; r.wonValue += value; tiers.get(tier)!.won++; r.byTier[tier].won++; } else if (outcome === "lost") r.lost++;
    }
    const tags = parseLeadForm(l).services;
    const real = SERVICES.filter((s): s is Exclude<ServiceKey, "other"> => s !== "other");
    const svc = new Set<ServiceKey>(tags.includes("all") ? real : tags.filter((t): t is Exclude<ServiceTag, "all"> => t !== "all"));
    if (!svc.size) svc.add("other");
    for (const s of svc) bump(r.byService[s], conv);
  }

  // Allocation log: only for leads created in the month.
  const byId = new Map(leads.map((l) => [l.id, l]));
  for (const a of Object.values(assignments) as Assignment[]) {
    if (!ids.has(a.leadId) || a.test) continue; // test leads are not in the speed figures
    for (const e of a.log) if (e.kind === "miss" && e.rep) rowOf(e.rep).misses++;
    if (!a.rep || calledBeforeGiven(a)) continue;
    const r = rowOf(a.rep);
    r.assigned++;
    if (a.firstCallAt && !neverReallyCalled(a, byId.get(a.leadId))) {
      r.called++;
      r._min += Math.max(0, (Date.parse(a.firstCallAt) - Date.parse(a.assignedAt)) / 60_000);
      if (a.firstCallAt <= a.slaDueAt) r._sla++;
    }
  }

  const rows: RepRow[] = [...reps.values()].map(({ _min, _sla, ...r }) => {
    finish(r);
    for (const c of Object.values(r.byTier)) finish(c);
    for (const c of Object.values(r.byService)) finish(c);
    r.wonValue = Math.round(r.wonValue);
    r.avgMinToFirstCall = r.called ? Math.round(_min / r.called) : null;
    // Missed leads were reassigned away, so they are no longer in "assigned": count them in the denominator.
    const slaBase = r.assigned + r.misses;
    r.pctWithinSla = slaBase ? Math.round((_sla / slaBase) * 100) : null;
    return r;
  });
  // Ranked by conversion, then speed (faster first); no data last.
  // People with fewer than MIN_LEADS leads come last: 1 of 1 converted is not a better result than 10 of 130.
  rows.sort((x, y) => Number(x.leads < MIN_LEADS) - Number(y.leads < MIN_LEADS) || (y.pct ?? -1) - (x.pct ?? -1) || (x.avgMinToFirstCall ?? Infinity) - (y.avgMinToFirstCall ?? Infinity) || y.leads - x.leads);

  const tierList = TIER_KEYS.map((t) => { const c = tiers.get(t)!; finish(c); return { tier: t, ...c }; });
  const A = tierList[0]!, B = tierList[1]!;
  const tierFlag = conversionAvailable && A.leads >= MIN_LEADS && B.leads >= MIN_LEADS && (A.pct ?? 0) <= (B.pct ?? 0)
    ? "Tier A converts no better than Tier B: tier rules need review." : null;
  const anyCall = rows.some((r) => r.called > 0);
  const wonValueAvailable = leads.some((l) => l.converted === true && typeof l.deal?.amount === "number");
  return {
    month, from: b.from, to: b.to, generatedAt: deps.clock.now().toISOString(), source, capped, conversionAvailable, totalLeads: leads.length,
    tiers: tierList, tierFlag, allocationEnabled: cfg.enabled, reps: rows, minLeads: MIN_LEADS, wonValueAvailable,
    reasons: [...reasons.values()].sort((x, y) => y.leads - x.leads).slice(0, 30),
    campaigns: topSources(campaigns, 15, "Other campaigns"),
    sources: topSources(sources, 15, "Other sources"),
    _all: { campaign: [...campaigns.values()], source: [...sources.values()], utm: [...utms.values()] },
    dealStages: [...stages.values()].map((s) => ({ ...s, value: Math.round(s.value) })).sort((x, y) => y.deals - x.deals),
    hints: {
      deals: !conversionAvailable ? "Conversion data not available yet: converted leads have not been copied from Zoho." : `Deals = Zoho leads marked converted. Won = the Deal reached Project In Progress, Project Completed, Deal Complete or Commercials Accepted; Won % = won deals out of all leads. ${wonValueAvailable ? "Won value adds the Deal amounts; amounts of 1 or less are placeholders and are left out." : "Won value is not available: Zoho does not let Sales OS read the Deal Amount field (a Zoho admin can give the API user's profile read access to Deals > Amount)."}`,
      calls: anyCall || !cfg.enabled ? null : "No calls logged yet for these leads (allocation or dialer). Speed and SLA show once reps call from Sales OS.",
      tiers: tierList[3]!.leads === leads.length && leads.length ? "No lead in this month has a research tier yet." : null,
    },
  };
}

const cache = new WeakMap<object, Map<string, { at: number; data: SalesReport & { _all: AllSourceRows } }>>();
/** The month's report (cached 5 minutes) with the month's ad spend laid over it fresh, so a typed amount shows at once. */
export async function salesReport(deps: Deps, month: string, fresh = false): Promise<SalesReport> {
  let m = cache.get(deps.stores);
  if (!m) cache.set(deps.stores, m = new Map());
  const now = deps.clock.now().getTime();
  let hit = m.get(month);
  if (!hit || fresh || now - hit.at >= TTL_MS) {
    hit = { at: now, data: await buildSalesReport(deps, month) };
    m.set(month, hit);
  }
  const { _all, ...report } = hit.data;
  return applySpend(report, _all, await loadSpend(deps, month));
}

// ---------------------------------------------------------------- owner workload (lead mirror)
export interface OwnerWorkloadRow {
  owner: string; name: string;
  /** Zoho user id of the owner (the Leads page filters on it); null for "No owner". */
  zohoId?: string | null;
  /** Not converted and not in a closed status (Dead, Lost, ...). */
  open: number;
  /** Open leads still in Zoho status "Untouched Lead". */
  untouched: number;
  /** Untouched and created more than 7 days ago. */
  untouchedOver7d: number;
  /** Still "Untouched Lead" in Zoho although the lead was called (Zoho Calls or Sales OS): the status needs updating. Part of untouched. */
  calledUntouched: number;
  /** Open leads in status "Follow-up" that are due (same rule as Needs action: earliest open Zoho Task due; no task = 7 days without contact). */
  followUpsDue: number;
}
export interface OwnerWorkload {
  /** False while the lead mirror is not ready: there is nothing to count yet. */
  available: boolean;
  generatedAt: string;
  allocationEnabled: boolean;
  capped: boolean;
  rows: OwnerWorkloadRow[];
  totals: { open: number; untouched: number; untouchedOver7d: number; calledUntouched: number; followUpsDue: number };
}

const DAY_MS = 86_400_000;
const wcache = new WeakMap<object, { at: number; data: OwnerWorkload }>();
/**
 * Follow-up lead is due: the same rule as Needs action (core/needs-action.ts). Its earliest open Zoho Task is due today or earlier
 * (India day); with no open task (or none known), no contact for 7 days. A call booked in the CRM decides first: due on its day.
 */
export function followUpIsDue(l: { followUpAt?: string | null; createdAt?: string | null; modifiedAt?: string | null; touchedAt?: string | null; lastActivityAt?: string | null; calledAt?: string | null; zohoCalls?: { booked?: Array<{ at: string; madeAt: string | null }> } }, nowMs: number): boolean {
  // A cold one (nothing on it for 90 days) is in the Cold backlog, not due.
  const a = needsAction({ status: rawStatusOf("followup"), createdAt: l.createdAt, modifiedAt: l.modifiedAt, touchedAt: l.touchedAt, lastActivityAt: l.lastActivityAt, followUpAt: l.followUpAt, calledAt: l.calledAt, bookedCalls: l.zohoCalls?.booked }, new Date(nowMs));
  return (a?.kind === "followup" || a?.kind === "booked_call") && !a.cold;
}
const latest = (a?: string | null, b?: string | null): string | undefined => (a && b ? (a > b ? a : b) : (a ?? b ?? undefined));

export async function ownerWorkload(deps: Deps, fresh = false): Promise<OwnerWorkload> {
  const hit = wcache.get(deps.stores);
  const nowMs = deps.clock.now().getTime();
  if (hit && !fresh && nowMs - hit.at < TTL_MS) return { ...hit.data, allocationEnabled: (await loadConfig(deps)).enabled };
  const cfg = await loadConfig(deps);
  const empty = { open: 0, untouched: 0, untouchedOver7d: 0, calledUntouched: 0, followUpsDue: 0 };
  let data: OwnerWorkload;
  if (!(await mirrorReady(deps))) {
    data = { available: false, generatedAt: new Date(nowMs).toISOString(), allocationEnabled: cfg.enabled, capped: false, rows: [], totals: empty };
  } else {
    const users = await deps.crm.listUsers().catch(() => []);
    const nameOf = await ownerNamer(deps, cfg.reps, users);
    // Calls made from Sales OS (dialer / console) count as contact for the 7-day rule, as on the Leads page.
    const allocs = await loadAll(deps).catch(() => ({} as Awaited<ReturnType<typeof loadAll>>));
    const lastCall = (id: string, crmCallsKnown: boolean) => ownCalls(allocs[id]?.calls, crmCallsKnown).reduce<string | undefined>((m, c) => (!m || c.at > m ? c.at : m), undefined);
    const byOwner = new Map<string, OwnerWorkloadRow>();
    // Same rule as the "Untouched 7+ days" link (leads route: to=<IST day 7 days ago> -> createdBefore = end of that IST day), so count and list match.
    const day7 = new Date(nowMs - 7 * DAY_MS + 5.5 * 3_600_000).toISOString().slice(0, 10);
    const olderCutoff = Date.parse(`${day7}T00:00:00+05:30`) + DAY_MS;
    // Owner / status changes saved only in Sales OS (Zoho read-only) count like the Leads list shows them.
    const patches = await deps.crm.leadPatchSnapshot?.();
    const excluded = new Set(deps.config.enrichment.excludedStatuses);
    let cursor: string | null = "0";
    let seen = 0;
    while (cursor !== null && seen < 50_000) {
      const r: ListLeadsResult = await deps.stores.leadMirror!.query({
        excludeConverted: true, excludeStatuses: deps.config.enrichment.excludedStatuses, order: "created_asc", limit: 2000, cursor,
        omit: ["description", "servicesRequired", "clientCategory", "consent"],
      });
      seen += r.items.length;
      cursor = r.nextCursor;
      const items = deps.crm.applyLeadPatches && patches?.size ? await deps.crm.applyLeadPatches(r.items, patches) : r.items;
      for (const l of items) {
        // A status changed locally to Dead / Lost / Junk leaves the open count, as in the Leads list.
        const st0 = l.rawStatus ?? l.legacyStatus ?? null;
        if (patches?.has(l.id) && st0 !== null && excluded.has(st0)) continue;
        const listedAction = !isOffService(l as { leadSource?: string }, deps.config) && !allocs[l.id]?.closed;
        const owner = repForOwner(cfg.reps, users, l.ownerId)?.key ?? l.ownerId ?? "unassigned";
        let row = byOwner.get(owner);
        if (!row) {
          const name = nameOf(owner);
          byOwner.set(owner, row = { owner, name, zohoId: l.ownerId ?? null, open: 0, untouched: 0, untouchedOver7d: 0, calledUntouched: 0, followUpsDue: 0 });
        }
        row.open++;
        const status = l.rawStatus ?? l.legacyStatus ?? "";
        const group = statusGroup(status);
        if (group === "untouched") {
          row.untouched++;
          const since = l.createdAt ? Date.parse(l.createdAt) : -Infinity;
          const calledAt = latest(l.zohoCalls?.last, lastCall(l.id, !!l.zohoCalls));
          // With a call booked ahead or due, the booked call is the next step (as in the list this number opens).
          if (calledAt && Date.parse(calledAt) >= since && !bookedState(l.zohoCalls?.booked, calledAt, new Date(nowMs))) row.calledUntouched++;
          if (l.createdAt && Date.parse(l.createdAt) < olderCutoff) row.untouchedOver7d++;
        } else if (group === "followup" && listedAction && followUpIsDue({ ...l, lastActivityAt: latest(latest(latest(contactActivityAt(l.lastActivityAt, l.zohoCalls?.changedAt), l.lastContactedAt), lastCall(l.id, !!l.zohoCalls)), l.zohoCalls?.last), calledAt: latest(l.zohoCalls?.last, lastCall(l.id, !!l.zohoCalls)) }, nowMs)) row.followUpsDue++;
      }
    }
    const rows = [...byOwner.values()].sort((a, b) => b.untouchedOver7d - a.untouchedOver7d || b.untouched - a.untouched || b.open - a.open);
    const totals = rows.reduce((t, r) => ({ open: t.open + r.open, untouched: t.untouched + r.untouched, untouchedOver7d: t.untouchedOver7d + r.untouchedOver7d, calledUntouched: t.calledUntouched + r.calledUntouched, followUpsDue: t.followUpsDue + r.followUpsDue }), empty);
    data = { available: true, generatedAt: new Date(nowMs).toISOString(), allocationEnabled: cfg.enabled, capped: cursor !== null, rows, totals };
  }
  if (data.available) wcache.set(deps.stores, { at: nowMs, data });
  return data;
}

// ---------------------------------------------------------------- status changes (seen in Zoho by the lead mirror)
export interface StatusChangeRow { leadId: string; leadName: string | null; from: string | null; to: string | null; at: string; owner: string; ownerName: string }
export interface StatusChanges {
  /** False when this server keeps no status log. */
  available: boolean;
  from: string; to: string; days: number; total: number;
  /** Since when changes are tracked (the oldest change logged), so "0 changes" before that is not read as "no work done". */
  trackedSince: string | null;
  byOwner: Array<{ owner: string; name: string; changes: number; toStatus: Record<string, number> }>;
  byStatus: Array<{ status: string; n: number }>;
  /** Newest first, at most 200. */
  recent: StatusChangeRow[];
}

/** Lead status changes in the last `days` days (India time), per owner and per new status, with the latest ones. */
export async function statusChanges(deps: Deps, days: number, keepRecent: (ownerKey: string) => boolean = () => true): Promise<StatusChanges> {
  const nowMs = deps.clock.now().getTime();
  const d = Math.min(Math.max(Math.trunc(days) || 7, 1), 92);
  const from = new Date(nowMs - d * DAY_MS).toISOString(), to = new Date(nowMs + 60_000).toISOString();
  const log = deps.stores.statusLog;
  if (!log) return { available: false, from, to, days: d, total: 0, trackedSince: null, byOwner: [], byStatus: [], recent: [] };
  const [rows, oldest, cfg, users] = await Promise.all([
    log.between(from, to, 20_000), log.firstAt().catch(() => null),
    loadConfig(deps), deps.crm.listUsers().catch(() => []),
  ]);
  const nameOf = await ownerNamer(deps, cfg.reps, users);
  const keyOf = (ownerId: string | null) => repForOwner(cfg.reps, users, ownerId)?.key ?? ownerId ?? "unassigned";
  const byOwner = new Map<string, StatusChanges["byOwner"][number]>();
  const byStatus = new Map<string, number>();
  for (const c of rows) {
    const k = keyOf(c.ownerId);
    const o = byOwner.get(k) ?? { owner: k, name: nameOf(k), changes: 0, toStatus: {} };
    o.changes++; const st = c.to ?? "No status"; o.toStatus[st] = (o.toStatus[st] ?? 0) + 1; byOwner.set(k, o);
    byStatus.set(st, (byStatus.get(st) ?? 0) + 1);
  }
  return {
    available: true, from, to, days: d, total: rows.length, trackedSince: oldest,
    byOwner: [...byOwner.values()].sort((a, b) => b.changes - a.changes),
    byStatus: [...byStatus].map(([status, n]) => ({ status, n })).sort((a, b) => b.n - a.n),
    // keepRecent (a department's owners) is applied before the 200 cap, so a small department still gets its latest changes.
    recent: rows.filter((c) => keepRecent(keyOf(c.ownerId))).slice(0, 200).map((c) => { const k = keyOf(c.ownerId); return { leadId: c.leadId, leadName: c.leadName ?? null, from: c.from, to: c.to, at: c.changedAt, owner: k, ownerName: nameOf(k) }; }),
  };
}
