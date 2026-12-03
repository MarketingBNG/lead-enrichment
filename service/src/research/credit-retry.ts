/**
 * Re-runs research that failed for lack of AI credit in the last 3 days, once a key works again
 * (a top-up, a new key, the monthly reset). Each lead is re-run once. It uses the "backfill" reason with a high daily
 * cap so the on-demand cap cannot block it; the monthly research cap and a per-run limit still apply.
 */
import { AiBudget } from "../services/ai-budget.js";
import { KeyState, llmKeyDefs } from "../adapters/llm/keys.js";
import type { Deps } from "../deps.js";
import { evaluateLead, isCreditFailure, researchAvailable } from "./orchestrator.js";

export const CREDIT_RETRY_WINDOW_MS = 3 * 86_400_000;
export const CREDIT_RETRY_PER_RUN = 100;
const MARK = (id: string) => `research:creditretry:${id}`;

/**
 * Lead ids whose latest research failed for lack of credit in the last 3 days and that have not been re-run yet.
 * Timeouts are not included (they are already retried automatically within the hour). A lead already re-run once is
 * not counted: it will not run again by itself.
 */
export async function creditFailedLeadIds(deps: Pick<Deps, "stores" | "clock">): Promise<string[]> {
  const since = new Date(deps.clock.now().getTime() - CREDIT_RETRY_WINDOW_MS).toISOString();
  const cutoff = deps.clock.now().getTime() - CREDIT_RETRY_WINDOW_MS;
  const failed = (await deps.stores.research.failedSince(since)).filter(isCreditFailure);
  const ids = [...new Set(failed.map((r) => r.zohoLeadId))];
  const out: string[] = [];
  for (const id of ids) {
    const latest = (await deps.stores.research.forLead(id, 1))[0];
    if (!latest || !isCreditFailure(latest)) continue;
    const mark = await deps.stores.kv.get(MARK(id));
    if (mark && Date.parse(mark) > cutoff) continue; // already re-run once
    out.push(id);
  }
  return out;
}

/** True when at least one AI key can serve a call now (not marked out of credit, or due for its daily re-probe). */
export async function aiKeyUsable(deps: Pick<Deps, "env" | "stores" | "clock" | "config">): Promise<boolean> {
  const defs = llmKeyDefs(deps.env);
  if (!defs.length) return true; // no key list (single adapter / tests): let the call decide
  const state = new KeyState(() => deps.stores.kv, deps.clock, defs.map((d) => d.label));
  const budget = aiBudgetOf(deps);
  for (const d of defs) if ((await state.decide(d.label)) === "ok" && !(await budget.blocked(d.label))) return true;
  return false;
}

export async function retryCreditFailures(deps: Deps): Promise<{ waiting: number; queued: number; skipped: number }> {
  if (!deps.config.enrichment.gate.enabled || !researchAvailable(deps)) return { waiting: 0, queued: 0, skipped: 0 };
  const ids = await creditFailedLeadIds(deps);
  if (!ids.length || !(await aiKeyUsable(deps))) return { waiting: ids.length, queued: 0, skipped: 0 };
  const cutoff = deps.clock.now().getTime() - CREDIT_RETRY_WINDOW_MS;
  let queued = 0, skipped = 0;
  for (const id of ids) {
    if (queued >= CREDIT_RETRY_PER_RUN) break;
    const mark = await deps.stores.kv.get(MARK(id));
    if (mark && Date.parse(mark) > cutoff) { skipped++; continue; } // each lead once
    const res = await evaluateLead(deps, id, { reason: "backfill", retryCreditFailure: true, dailyCapOverride: 100_000 });
    if ((res.status === "research_capped" || res.status === "ai_budget_reached")) break; // monthly cap: try again later
    if (res.status === "queued") { queued++; await deps.stores.kv.set(MARK(id), deps.clock.now().toISOString()); }
    else if (res.status !== "already_requested") await deps.stores.kv.set(MARK(id), deps.clock.now().toISOString()); // excluded / not found / held: nothing to re-run
    else skipped++;
  }
  if (queued) deps.log.info({ queued, waiting: ids.length }, "research failed for lack of credit re-queued");
  return { waiting: ids.length, queued, skipped };
}

/** The per-key monthly spend limit for this deployment. */
export function aiBudgetOf(deps: Pick<Deps, "stores" | "clock" | "config">): AiBudget {
  return new AiBudget(() => deps.stores.kv, deps.clock, deps.config.enrichment.research.keyMonthlyLimitUsd);
}
/** True when every AI key has reached its monthly spend limit. */
export async function aiBudgetReached(deps: Pick<Deps, "stores" | "clock" | "config"> & { env?: Deps["env"] }): Promise<boolean> {
  if (!deps.env) return false;
  return aiBudgetOf(deps).allBlocked(llmKeyDefs(deps.env).map((d) => d.label));
}
