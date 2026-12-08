/**
 * R03 preview: what changes if only a revenue figure a source states counts (an AI estimate adds no points and is not a
 * Tier A reason). Decides every researched lead with an unstated revenue figure twice, from the stored research, with the
 * rule off and on. Free: no AI call, no web search, nothing saved.
 */
import type { Deps } from "../deps.js";
import { decideGate, triage, waiveOffService } from "../core/gate.js";
import type { ListedLead } from "../ports/index.js";

const TIER: Record<string, string> = { P1: "A", P2: "B", P3: "C" };

export interface RevenuePreview {
  ruleOn: boolean;
  /** Researched leads (latest research, not decided by a person) with a revenue figure no source states. */
  checked: number;
  byBasis: { estimated: number; unknown: number; notRecorded: number };
  /** e.g. {"A→B": 4}: tier with the rule off → tier with it on. */
  tierChanges: Record<string, number>;
  /** e.g. {"pass→hold": 1}. */
  outcomeChanges: Record<string, number>;
  examples: Array<{ leadId: string; company: string | null; revenueUsd: number; basis: string; from: string; to: string; outcome?: string }>;
}

export async function previewRevenueRule(deps: Deps): Promise<RevenuePreview> {
  const since = new Date(deps.clock.now().getTime() - 365 * 86_400_000).toISOString();
  const latest = new Map<string, Awaited<ReturnType<typeof deps.stores.research.sampleDone>>[number]>();
  for (const r of await deps.stores.research.sampleDone(since, 20_000)) {
    const cur = latest.get(r.zohoLeadId);
    if (!cur || r.requestedAt > cur.requestedAt) latest.set(r.zohoLeadId, r);
  }
  const g = deps.config.enrichment.gate;
  const cfg = (on: boolean) => ({ ...deps.config, enrichment: { ...deps.config.enrichment, gate: { ...g, revenueStatedOnly: on } } });
  const [off, on] = [cfg(false), cfg(true)];
  const out: RevenuePreview = { ruleOn: g.revenueStatedOnly, checked: 0, byBasis: { estimated: 0, unknown: 0, notRecorded: 0 }, tierChanges: {}, outcomeChanges: {}, examples: [] };
  const recs = [...latest.values()].filter((rec) => {
    const d = rec.data?.details;
    return !!rec.gate && !!rec.data && !rec.gate.review && typeof d?.annualRevenueUsd === "number" && d.revenueBasis !== "stated";
  });
  const leads = await leadsByIds(deps, recs.map((r) => r.zohoLeadId));
  for (const rec of recs) {
    const d = rec.data!.details!;
    const lead = leads.get(rec.zohoLeadId);
    if (!lead || !rec.gate || !rec.data || typeof d.annualRevenueUsd !== "number") continue;
    // Newer research on this lead (requested/failed/skipped) wins over this record, as in the re-check.
    const hist = await deps.stores.research.forLead(rec.zohoLeadId, 1);
    if (hist[0] && hist[0].id !== rec.id) continue;
    out.checked++;
    const basis = d.revenueBasis ?? null;
    if (basis === "estimated") out.byBasis.estimated++; else if (basis === "unknown") out.byBasis.unknown++; else out.byBasis.notRecorded++;
    const t0 = triage(lead, deps.config);
    const tier0 = rec.gate.outcome === "pass" ? waiveOffService(t0) : t0;
    const now = deps.clock.now();
    const a = decideGate({ lead, tier0, research: rec.data, cfg: off, now });
    const b = decideGate({ lead, tier0, research: rec.data, cfg: on, now });
    const tierOf = (p: string | undefined) => (p ? TIER[p] ?? p : "none");
    const from = tierOf(a.priority), to = tierOf(b.priority);
    const tierMoved = from !== to, outcomeMoved = a.outcome !== b.outcome;
    if (tierMoved) out.tierChanges[`${from}→${to}`] = (out.tierChanges[`${from}→${to}`] ?? 0) + 1;
    if (outcomeMoved) out.outcomeChanges[`${a.outcome}→${b.outcome}`] = (out.outcomeChanges[`${a.outcome}→${b.outcome}`] ?? 0) + 1;
    if ((tierMoved || outcomeMoved) && out.examples.length < 50) out.examples.push({ leadId: rec.zohoLeadId, company: lead.company ?? null,
      revenueUsd: d.annualRevenueUsd, basis: basis ?? "not recorded", from, to, ...(outcomeMoved ? { outcome: `${a.outcome}→${b.outcome}` } : {}) });
  }
  return out;
}

/** Leads from the local copy of Zoho in batches; only ids the copy lacks are read from Zoho (50 at a time), never one call per lead. */
export async function leadsByIds(deps: Deps, ids: string[]): Promise<Map<string, ListedLead>> {
  const out = new Map<string, ListedLead>();
  if (deps.stores.leadMirror) {
    for (let i = 0; i < ids.length; i += 1000) {
      const r = await deps.stores.leadMirror.query({ ids: ids.slice(i, i + 1000), limit: 1000 });
      for (const l of r.items) out.set(l.id, l as ListedLead);
    }
  }
  const rest = ids.filter((id) => !out.has(id));
  for (let i = 0; i < rest.length; i += 50) {
    const r = await deps.crm.listLeads({ ids: rest.slice(i, i + 50), limit: 200 }).catch(() => null);
    for (const l of r?.items ?? []) out.set(l.id, l);
  }
  return out;
}
