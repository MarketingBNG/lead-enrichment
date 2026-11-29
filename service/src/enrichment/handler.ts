/**
 * enrichment.requested handler. Every provider call costs credits, so each request calls its provider at most
 * once: `markDispatched` (compare-and-set) is taken right before the call. A dispatcher retry, stuck-event
 * recovery, duplicate bus delivery or dead-letter replay that finds the marker already set never calls again:
 *   - Clay: keep waiting for the callback (or IN_FLIGHT_TTL_MS);
 *   - Apollo: the outcome is unknown => marked failed (credit kept); a new on-demand request is needed.
 * Errors from the provider call:
 *   - TransientError with HTTP 429 (rejected before processing, nothing charged) => marker cleared and rethrown
 *     so the dispatcher retries;
 *   - any other error (5xx, timeout, 4xx) => failed, credit kept (the provider may have charged). Never retried.
 * Credit release: provider not configured, lead gone, or not_found with charged=false.
 * Results are stored in Sales OS only. Nothing is written to Zoho.
 */
import type { Handler } from "../deps.js";
import { TransientError } from "../ports/index.js";
import { continueWaterfall, UNCHARGED_PREFIX } from "./orchestrator.js";

export function isRejectedBeforeProcessing(err: unknown): boolean {
  if (!(err instanceof TransientError) && (err as Error)?.name !== "TransientError") return false;
  const e = err as TransientError;
  if (e.httpStatus !== undefined) return e.httpStatus === 429;
  return /\b429\b/.test(e.message);
}

/**
 * Auth / payment refusals (401, 402, 403): the provider did no work, so nothing was charged. Uses the typed httpStatus when the
 * error carries one, otherwise only an explicit "HTTP 401" / "status 402" style mention (a bare number inside an id does not count).
 */
export function isUnchargedFailure(err: unknown): boolean {
  const status = (err as { httpStatus?: unknown } | null)?.httpStatus;
  if (typeof status === "number") return status === 401 || status === 402 || status === 403;
  const msg = String((err as Error)?.message ?? err);
  // Adapter messages look like "apollo match 401: {...}" / "clay table webhook 403: ..."; generic ones say "HTTP 401" / "status 402".
  return /^(?:apollo|clay)\b[^:\d]*\s(401|402|403)(?::|$)/i.test(msg) || /\b(?:http|status(?: code)?)[\s:=]*(401|402|403)\b/i.test(msg);
}

export const handle: Handler = async (deps, event) => {
  const id = String(event.data.enrichmentId ?? "");
  const rec = id ? await deps.stores.enrichment.get(id) : null;
  if (!rec) { deps.log.warn({ enrichmentId: id }, "enrichment.requested: unknown request; ignoring"); return; }
  if (rec.status !== "requested") return; // already final (duplicate delivery)

  const enricher = deps.enrichers?.[rec.provider];
  if (!enricher || !enricher.enabled()) {
    if (await deps.stores.enrichment.complete(rec.id, { status: "failed", error: `${UNCHARGED_PREFIX}provider ${rec.provider} not configured` })) {
      await deps.stores.enrichment.releaseCredit(rec.provider, rec.day, rec.reason);
    }
    return;
  }
  if (rec.dispatchedAt) return redelivered(rec);
  const lead = await deps.crm.getLead(rec.zohoLeadId);
  if (!lead) {
    if (await deps.stores.enrichment.complete(rec.id, { status: "failed", error: `${UNCHARGED_PREFIX}lead not found in Zoho` })) {
      await deps.stores.enrichment.releaseCredit(rec.provider, rec.day, rec.reason);
    }
    return;
  }
  if (!(await deps.stores.enrichment.markDispatched(rec.id))) {
    const cur = await deps.stores.enrichment.get(rec.id);
    if (cur && cur.status === "requested") return redelivered(cur);
    return;
  }

  let result;
  try {
    result = await enricher.enrich({ requestId: rec.id, lead });
  } catch (err) {
    if (isRejectedBeforeProcessing(err)) {
      await deps.stores.enrichment.clearDispatched(rec.id);
      throw err;
    }
    const uncharged = isUnchargedFailure(err);
    const msg = String((err as Error)?.message ?? err);
    const done = await deps.stores.enrichment.complete(rec.id, { status: "failed", error: (uncharged ? UNCHARGED_PREFIX + msg : msg).slice(0, 500) });
    // A refused key / exhausted provider credit (401/402/403) charged nothing: give the slot back so an outage does not burn the daily cap,
    // and the failed row is not counted as an attempt (recentlyAttempted), so the lead is retried once the key is fixed.
    if (done && uncharged) await deps.stores.enrichment.releaseCredit(rec.provider, rec.day, rec.reason);
    deps.log.warn({ enrichmentId: rec.id, provider: rec.provider, err: String(err), creditReleased: uncharged },
      uncharged ? "enrichment failed: provider refused the call (check the key / credits); credit released" : "enrichment failed (not retried: the provider may have charged)");
    return;
  }
  if (result.status === "pending") return; // Clay calls back on /webhooks/clay/enrichment
  if (result.status === "done") {
    const done = await deps.stores.enrichment.complete(rec.id, { status: "done", data: result.data });
    await deps.stores.kv.set(`brief:lead:${rec.zohoLeadId}`, ""); // invalidate the cached brief
    if (done) await continueWaterfall(deps, done);
    return;
  }
  const done = await deps.stores.enrichment.complete(rec.id, { status: "not_found" });
  if (done && !result.charged) await deps.stores.enrichment.releaseCredit(rec.provider, rec.day, rec.reason);
  if (done) await continueWaterfall(deps, done);

  async function redelivered(r: { id: string; provider: string }): Promise<void> {
    if (r.provider === "clay") {
      deps.log.info({ enrichmentId: r.id }, "enrichment.requested redelivered: Clay already called; waiting for its callback");
      return;
    }
    await deps.stores.enrichment.complete(r.id, { status: "failed", error: "redelivered after the provider was called; outcome unknown. Request again on demand." });
    deps.log.warn({ enrichmentId: r.id, provider: r.provider }, "enrichment.requested redelivered after dispatch; not calling the provider again");
  }
};
