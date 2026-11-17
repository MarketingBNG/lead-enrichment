/**
 * Re-applies the current gate rules to leads already researched and held, using the stored research
 * (no AI call, no web search). Runs once per GATE_RULES_VERSION from the daily backfill, or on demand.
 * A lead that now passes gets its gate updated and is queued for enrichment like any pass (Apollo caps apply).
 */
import type { Deps } from "../deps.js";
import { decideGate, GATE_RULES_VERSION, triage } from "../core/gate.js";
import { enqueueEnrichment } from "../enrichment/orchestrator.js";

export const regateKey = (v: string): string => `research:regate:${v}`;

export async function regateHeld(deps: Deps, opts: { force?: boolean } = {}): Promise<{ checked: number; nowPass: string[] }> {
  const key = regateKey(GATE_RULES_VERSION);
  if (!opts.force && (await deps.stores.kv.get(key))) return { checked: 0, nowPass: [] };
  const since = new Date(deps.clock.now().getTime() - 365 * 86_400_000).toISOString();
  const latest = new Map<string, Awaited<ReturnType<typeof deps.stores.research.sampleDone>>[number]>();
  for (const r of await deps.stores.research.sampleDone(since, 20_000)) {
    const cur = latest.get(r.zohoLeadId);
    if (!cur || r.requestedAt > cur.requestedAt) latest.set(r.zohoLeadId, r);
  }
  const out = { checked: 0, nowPass: [] as string[] };
  for (const rec of latest.values()) {
    if (rec.gate?.outcome !== "hold" || !rec.data) continue;
    // Newer research on this lead (requested/failed/skipped) wins over this record.
    const hist = await deps.stores.research.forLead(rec.zohoLeadId, 1);
    if (hist[0] && hist[0].id !== rec.id) continue;
    const lead = await deps.crm.getLead(rec.zohoLeadId).catch(() => null);
    if (!lead) continue;
    out.checked++;
    const gate = decideGate({ lead, tier0: triage(lead, deps.config), research: rec.data, cfg: deps.config, now: deps.clock.now() });
    if (gate.outcome !== "pass") continue;
    await deps.stores.research.setGate(rec.id, gate);
    out.nowPass.push(rec.zohoLeadId);
    const res = await enqueueEnrichment(deps, rec.zohoLeadId, { reason: "backfill", lead });
    deps.log.info({ researchId: rec.id, zohoLeadId: rec.zohoLeadId, enrichment: res.status }, "held lead passes under current gate rules");
  }
  await deps.stores.kv.set(key, new Date().toISOString());
  return out;
}
