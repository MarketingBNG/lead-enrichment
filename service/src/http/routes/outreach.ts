/** Manual-channel outreach: mark an approved draft sent, or mark a record replied. */
import type { FastifyInstance } from "fastify";
import { HttpError, type RouteCtx } from "../types.js";
import { assertReviewAccess, assertReviewScope, loadOwnedRecord, ownerKey, parseChannel, parseRecordType, user } from "./access.js";

export function registerOutreach(api: FastifyInstance, ctx: RouteCtx): void {
  const { deps } = ctx;

  api.post<{ Params: { reviewId: string }; Body: { channel?: unknown } | undefined }>("/outreach/:reviewId/mark-sent", async (req) => {
    const channel = parseChannel(req.body?.channel);
    const item = await deps.stores.reviews.get(req.params.reviewId);
    if (!item) throw new HttpError(404, "not_found");
    assertReviewAccess(req, item);
    await assertReviewScope(deps, req, item);
    if (item.kind !== "outreach_draft") throw new HttpError(400, "not an outreach draft");
    req.activity = { recordType: item.record.type, recordId: item.record.id, details: { reviewId: item.id, channel } }; // activity log: shows on the lead
    const u = user(req);
    const result = await (await ctx.services()).markManualSent(deps, item.id, { channel, by: ownerKey(u), role: u.role });
    return { ok: true, result: result ?? null };
  });

  api.post<{ Params: { type: string; id: string }; Body: { channel?: unknown; note?: unknown } | undefined }>("/records/:type/:id/mark-replied", async (req) => {
    const type = parseRecordType(req.params.type);
    const channel = parseChannel(req.body?.channel);
    const note = req.body?.note;
    if (note !== undefined && typeof note !== "string") throw new HttpError(400, "note must be a string");
    const ref = { type, id: req.params.id };
    await loadOwnedRecord(deps, req, ref);
    req.activity = { details: { channel, ...(note ? { note } : {}) } };
    const u = user(req);
    const result = await (await ctx.services()).markReplied(deps, ref, { channel, by: ownerKey(u), role: u.role, ...(note ? { note } : {}) });
    return { ok: true, result: result ?? null };
  });
}
