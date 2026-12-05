/** Store research produced outside the live pipeline (subscription run or Batch API) through the normal handler path. */
import type { Deps } from "../deps.js";
import type { GateResult } from "../core/gate.js";
import { utcDay } from "../enrichment/orchestrator.js";
import { makeEvent } from "../util/envelope.js";
import { handle } from "./handler.js";

/** keySuffix: a second import of the same lead in the same moment (a filled-in answer after the failed one) gets its own record. */
export async function importResearch(deps: Deps, zohoLeadId: string, output: unknown, model: string, requestedBy?: string, keySuffix?: string):
  Promise<{ researchId: string; status?: string; gate: GateResult | null; error: string | null }> {
  const now = deps.clock.now();
  const { record } = await deps.stores.research.create({
    zohoLeadId, requestKey: `import:${zohoLeadId}:${now.toISOString()}${keySuffix ? `:${keySuffix}` : ""}`, reason: "backfill", day: utcDay(now),
    ...(requestedBy ? { requestedBy } : {}), status: "requested",
  });
  await handle(deps, makeEvent(deps, { type: "research.requested", source: "scheduler", object: { type: "lead", id: zohoLeadId }, key: `import:${record.id}`,
    data: { researchId: record.id, importedOutput: output, importedModel: model.slice(0, 60), noEnrich: true } }));
  const done = await deps.stores.research.get(record.id);
  return { researchId: record.id, status: done?.status, gate: done?.gate ?? null, error: done?.error ?? null };
}
