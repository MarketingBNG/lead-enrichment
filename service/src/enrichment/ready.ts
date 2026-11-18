/**
 * Ready-to-call leads (latest research passed) that no provider has found an email for yet: get the personal and
 * work email from Apollo (then Clay). Uses the backfill enrichment cap; 1 Apollo credit per matched person.
 */
import type { Deps } from "../deps.js";
import { enqueueEnrichment } from "./orchestrator.js";

export async function readyWithoutEmail(deps: Deps): Promise<string[]> {
  const since = new Date(deps.clock.now().getTime() - 365 * 86_400_000).toISOString();
  const latest = new Map<string, { at: string; pass: boolean }>();
  for (const r of await deps.stores.research.sampleDone(since, 20_000)) {
    const cur = latest.get(r.zohoLeadId);
    if (!cur || r.requestedAt > cur.at) latest.set(r.zohoLeadId, { at: r.requestedAt, pass: r.gate?.outcome === "pass" });
  }
  const ids = [...latest].filter(([, v]) => v.pass).map(([id]) => id);
  const hist = await deps.stores.enrichment.forLeads(ids);
  return ids.filter((id) => !(hist[id] ?? []).some((r) => r.status === "done" && (r.data?.personalEmail || r.data?.email)));
}

export async function enrichReady(deps: Deps, requestedBy: string, limit: number): Promise<{ waiting: number; queued: number; skipped: number; capped: boolean }> {
  const ids = await readyWithoutEmail(deps);
  const out = { waiting: ids.length, queued: 0, skipped: 0, capped: false };
  for (const id of ids.slice(0, limit)) {
    const r = await enqueueEnrichment(deps, id, { reason: "backfill", requestedBy, force: true });
    if (r.status === "capped") { out.capped = true; break; }
    if (r.status === "queued") out.queued++; else out.skipped++;
  }
  return out;
}
