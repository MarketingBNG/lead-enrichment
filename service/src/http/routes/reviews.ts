/** /api/reviews (spec §11). Salespeople see only their own items. */
import type { FastifyInstance } from "fastify";
import { ReviewKind, ReviewStatus, type ReviewItem } from "../../schemas/review.js";
import type { Deps } from "../../deps.js";
import { requireRole } from "../auth.js";
import { HttpError, type RouteCtx } from "../types.js";
import { assertReviewAccess, assertReviewScope, isSalesperson, loadRecord, ownerKey, user } from "./access.js";
import { scopeOf } from "../../services/dept-scope.js";

/**
 * policy.transcripts.viewerRoles (§13): transcript-derived content (call summary, action items,
 * verbatim evidence quotes) is removed from discovery_facts items for any other role.
 */
export function redactTranscript(deps: Pick<Deps, "config">, role: string, item: ReviewItem): ReviewItem {
  if (item.kind !== "discovery_facts") return item;
  if ((deps.config.policy.transcripts.viewerRoles as string[]).includes(role)) return item;
  const p = { ...item.payload } as Record<string, unknown>;
  delete p.summary;
  delete p.actionItems;
  if (Array.isArray(p.fields)) {
    p.fields = p.fields.map((f) => {
      if (!f || typeof f !== "object") return f;
      const ff = { ...(f as Record<string, unknown>) };
      if (Array.isArray(ff.evidence)) ff.evidence = ff.evidence.map((ev) => {
        if (!ev || typeof ev !== "object") return ev;
        const { quote: _q, ...rest } = ev as Record<string, unknown>;
        return { ...rest, quote: "[restricted]" };
      });
      return ff;
    });
  }
  return { ...item, payload: { ...p, transcriptRedacted: true } };
}

interface ListQuery { kind?: string; status?: string; mine?: string; limit?: string; offset?: string }

export function registerReviews(api: FastifyInstance, ctx: RouteCtx): void {
  const { deps } = ctx;

  api.get<{ Querystring: ListQuery }>("/reviews", async (req) => {
    const q = req.query;
    const kind = q.kind ? ReviewKind.safeParse(q.kind) : undefined;
    if (kind && !kind.success) throw new HttpError(400, "invalid kind");
    const status = ReviewStatus.safeParse(q.status ?? "pending");
    if (!status.success) throw new HttpError(400, "invalid status");
    const limit = Math.min(Math.max(Number(q.limit) || 100, 1), 500);
    const offset = Math.min(Math.max(Math.floor(Number(q.offset)) || 0, 0), 1_000_000);
    const mine = q.mine === "1" || q.mine === "true";
    const assigneeId = isSalesperson(req) || mine ? ownerKey(user(req)) : undefined;
    // Newest first, so fresh drafts and proposals are never hidden behind an old backlog; page with limit + offset.
    const scope = await scopeOf(deps, req);
    const assigneeIds = !assigneeId && !scope.all ? [...scope.ownerIds] : undefined; // department manager: their department's items
    const items = await deps.stores.reviews.list({ kind: kind?.data, status: status.data, assigneeId, ...(assigneeIds ? { assigneeIds } : {}), limit, offset, newestFirst: true });
    return items.map((i) => redactTranscript(deps, user(req).role, i));
  });

  /** Exact counts (no 500 cap) for the nav badge and tab counts. Same scope as the list: salespeople see only their own. */
  api.get<{ Querystring: ListQuery }>("/reviews/count", async (req) => {
    const q = req.query;
    const status = ReviewStatus.safeParse(q.status ?? "pending");
    if (!status.success) throw new HttpError(400, "invalid status");
    const mine = q.mine === "1" || q.mine === "true";
    const assigneeId = isSalesperson(req) || mine ? ownerKey(user(req)) : undefined;
    const scope = await scopeOf(deps, req);
    const assigneeIds = !assigneeId && !scope.all ? [...scope.ownerIds] : undefined;
    const byKind = await deps.stores.reviews.countByKind({ status: status.data, assigneeId, ...(assigneeIds ? { assigneeIds } : {}) });
    const total = (m: Record<string, number | undefined>) => Object.values(m).reduce<number>((a, n) => a + (n ?? 0), 0);
    // `mine` / `mineByKind`: only items assigned to the viewer (what the menu badge should show).
    const mineByKind = assigneeId ? byKind : await deps.stores.reviews.countByKind({ status: status.data, assigneeId: ownerKey(user(req)) });
    return { count: total(byKind), byKind, mine: total(mineByKind), mineByKind };
  });

  /** Managers / ops: reject every pending "Unlinked call" item that has no candidate record. A user action, never run automatically. */
  api.post("/reviews/dismiss-unlinked", { preHandler: requireRole("manager", "ops_admin") }, async (req) => {
    const u = user(req);
    const dismissed = await deps.stores.reviews.dismissUnlinkedCalls({ by: ownerKey(u), note: "Dismissed in bulk: unlinked call" });
    deps.log.info({ by: ownerKey(u), dismissed }, "dismissed unlinked call reviews");
    return { dismissed };
  });

  api.get<{ Params: { id: string } }>("/reviews/:id", async (req) => {
    const item = await deps.stores.reviews.get(req.params.id);
    if (!item) throw new HttpError(404, "not_found");
    assertReviewAccess(req, item);
    await assertReviewScope(deps, req, item);
    const [record, audit] = await Promise.all([
      loadRecord(deps, item.record).catch((e: unknown) => {
        deps.log.warn({ reviewId: item.id, err: e instanceof Error ? e.message : String(e) }, "review record load failed");
        return null;
      }),
      deps.stores.audit.forRecord(item.record, 50),
    ]);
    return { item: redactTranscript(deps, user(req).role, item), record: record ?? { ...item.record }, audit };
  });

  api.post<{ Params: { id: string }; Body: { edits?: unknown; note?: unknown } | undefined }>("/reviews/:id/approve", async (req) => {
    const item = await deps.stores.reviews.get(req.params.id);
    if (!item) throw new HttpError(404, "not_found");
    assertReviewAccess(req, item);
    await assertReviewScope(deps, req, item);
    const b = req.body ?? {};
    if (b.edits !== undefined && (typeof b.edits !== "object" || b.edits === null || Array.isArray(b.edits))) throw new HttpError(400, "edits must be an object");
    if (b.note !== undefined && typeof b.note !== "string") throw new HttpError(400, "note must be a string");
    const svc = await ctx.services();
    const u = user(req);
    // Activity log: the row belongs to the review's record (the lead), and keeps the review id.
    req.activity = { recordType: item.record.type, recordId: item.record.id, details: { reviewId: item.id, kind: item.kind, ...(typeof b.note === "string" ? { note: b.note } : {}), ...(b.edits ? { edits: b.edits } : {}) } };
    const out = await svc.applyReviewDecision(deps, item.id, {
      status: "approved", by: ownerKey(u), role: u.role,
      ...(typeof b.note === "string" ? { note: b.note } : {}),
      ...(b.edits ? { edits: b.edits as Record<string, unknown> } : {}),
    });
    return { item: redactTranscript(deps, u.role, out.item), result: out.result ?? null };
  });

  api.post<{ Params: { id: string }; Body: { note?: unknown } | undefined }>("/reviews/:id/reject", async (req) => {
    const item = await deps.stores.reviews.get(req.params.id);
    if (!item) throw new HttpError(404, "not_found");
    assertReviewAccess(req, item);
    await assertReviewScope(deps, req, item);
    const note = req.body?.note;
    if (note !== undefined && typeof note !== "string") throw new HttpError(400, "note must be a string");
    const svc = await ctx.services();
    const u = user(req);
    req.activity = { recordType: item.record.type, recordId: item.record.id, details: { reviewId: item.id, kind: item.kind, ...(note ? { note } : {}) } };
    const out = await svc.applyReviewDecision(deps, item.id, { status: "rejected", by: ownerKey(u), role: u.role, ...(note ? { note } : {}) });
    return { item: redactTranscript(deps, u.role, out.item) };
  });
}
