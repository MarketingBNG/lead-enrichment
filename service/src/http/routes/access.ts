/** Shared access checks and record loading for /api routes. */
import type { FastifyRequest } from "fastify";
import type { Deps } from "../../deps.js";
import { Channel, type Lead, type Opportunity, type RecordRef } from "../../schemas/canonical.js";
import type { ReviewItem } from "../../schemas/review.js";
import { HttpError, type SessionUser } from "../types.js";
import { loadAll, loadConfig, repKeyFor } from "../../services/allocation.js";
import { leadInScope, scopeOf } from "../../services/dept-scope.js";

export function user(req: FastifyRequest): SessionUser {
  if (!req.user) throw new HttpError(401, "unauthorized");
  return req.user;
}

/** The id compared to record ownerId / review assigneeId: the Zoho owner id when known, else the session id (dev-login). */
export function ownerKey(u: SessionUser): string {
  return u.zohoUserId ?? u.id;
}

/** True when the request was made with an API key (another app), not by a person in the console. */
export function viaApiKey(req: FastifyRequest): boolean {
  return !!req.user?.id.startsWith("api:");
}
/** audit_log source for a change made by this request. */
export function auditSource(req: FastifyRequest): "api" | "console" {
  return viaApiKey(req) ? "api" : "console";
}

export function isSalesperson(req: FastifyRequest): boolean {
  return user(req).role === "salesperson";
}

/** A department manager may open a review item assigned to someone in the department, or about a lead/deal of the department. */
export async function assertReviewScope(deps: Deps, req: FastifyRequest, item: ReviewItem): Promise<void> {
  if (isSalesperson(req)) return;
  const scope = await scopeOf(deps, req);
  if (scope.all || (item.assigneeId && scope.ownerIds.has(item.assigneeId))) return;
  const ref = item.record;
  if (ref.type === "lead" || ref.type === "opportunity") {
    const rec = await loadRecord(deps, ref).catch(() => null);
    if (rec && leadInScope(scope, rec.ownerId, ref.type === "lead" ? (await loadAll(deps))[ref.id] : null)) return;
  }
  throw new HttpError(403, "forbidden", { message: `This item is not in your department (${scope.departmentName}).` });
}

/** Salespeople may only touch review items assigned to them. */
export function assertReviewAccess(req: FastifyRequest, item: ReviewItem): void {
  if (isSalesperson(req) && item.assigneeId !== ownerKey(user(req))) throw new HttpError(403, "forbidden");
}

export function parseRecordType(t: string): "lead" | "opportunity" {
  if (t === "lead" || t === "opportunity") return t;
  throw new HttpError(400, "type must be lead or opportunity");
}

export function parseChannel(v: unknown): Channel {
  const r = Channel.safeParse(v);
  if (!r.success) throw new HttpError(400, "channel must be one of email, linkedin, whatsapp, call");
  return r.data;
}

export async function loadRecord(deps: Deps, ref: RecordRef): Promise<Lead | Opportunity | null> {
  if (ref.type === "lead") return deps.crm.getLead(ref.id);
  if (ref.type === "opportunity") return deps.crm.getOpportunity(ref.id);
  return null;
}

/** Loads a lead/opportunity: 404 if missing, 403 if a salesperson does not own it. */
export async function loadOwnedRecord(deps: Deps, req: FastifyRequest, ref: RecordRef): Promise<Lead | Opportunity> {
  const rec = await loadRecord(deps, ref);
  if (!rec) throw new HttpError(404, "not_found");
  if (isSalesperson(req) && rec.ownerId !== ownerKey(user(req)) && !(ref.type === "lead" && await assignedTo(deps, req, ref.id))) throw new HttpError(403, "forbidden");
  if (!isSalesperson(req)) await assertInScope(deps, req, ref.type === "lead" ? ref.id : null, rec.ownerId);
  return rec;
}

/** A department manager may only reach leads of their department (CRM owner or open Sales OS allocation). Others pass. */
export async function assertInScope(deps: Deps, req: FastifyRequest, leadId: string | null, ownerId: string | null | undefined): Promise<void> {
  const scope = await scopeOf(deps, req);
  if (scope.all) return;
  const alloc = leadId ? (await loadAll(deps))[leadId] ?? null : null;
  if (!leadInScope(scope, ownerId, alloc)) throw new HttpError(403, "forbidden", { message: `This lead is not in your department (${scope.departmentName}).` });
}
const LEAD_ROUTE = /^\/api\/(leads|allocation\/lead)\/:id(\/|$)/;
const RECORD_ROUTE = /^\/api\/(records|briefs)\/:type\/:id(\/|$)/;
/**
 * preHandler on every /api route: a department manager reaching one lead or record by id (/leads/:id/..., /allocation/lead/:id/...,
 * /records/:type/:id, /briefs/:type/:id) must have it in their department. One check here covers every such route, new ones included.
 */
export function departmentScopeHook(deps: Deps) {
  return async (req: FastifyRequest): Promise<void> => {
    if (req.user?.role !== "manager") return;
    const url = req.routeOptions?.url ?? "";
    const p = (req.params ?? {}) as Record<string, string | undefined>;
    if (!p.id) return;
    if (LEAD_ROUTE.test(url)) return assertLeadInScope(deps, req, p.id);
    if (RECORD_ROUTE.test(url)) {
      if (p.type === "lead") return assertLeadInScope(deps, req, p.id);
      if (p.type === "opportunity" && !(await scopeOf(deps, req)).all) {
        const o = await deps.crm.getOpportunity(p.id);
        if (o) await assertInScope(deps, req, null, o.ownerId);
      }
    }
  };
}
/** Lead check by id: reads the lead's CRM owner first (404 if missing). */
export async function assertLeadInScope(deps: Deps, req: FastifyRequest, leadId: string): Promise<void> {
  const scope = await scopeOf(deps, req);
  if (scope.all) return;
  const lead = await deps.crm.getLead(leadId);
  if (!lead) throw new HttpError(404, "not_found");
  await assertInScope(deps, req, leadId, lead.ownerId);
}

/** Sales OS assignment: a rep may open a lead assigned to them even while Zoho still names another owner. */
export async function assignedTo(deps: Deps, req: FastifyRequest, leadId: string): Promise<boolean> {
  const [cfg, all] = await Promise.all([loadConfig(deps), loadAll(deps)]);
  const u = user(req);
  const key = repKeyFor(cfg, { ...(u.email ? { email: u.email } : {}), ...(u.zohoUserId ? { zohoUserId: u.zohoUserId } : {}) });
  return !!key && all[leadId]?.rep === key;
}
/** Lead ids assigned (open, in Sales OS) to the signed-in rep. */
export async function assignedLeadIds(deps: Deps, req: FastifyRequest): Promise<string[]> {
  const [cfg, all] = await Promise.all([loadConfig(deps), loadAll(deps)]);
  const u = user(req);
  const key = repKeyFor(cfg, { ...(u.email ? { email: u.email } : {}), ...(u.zohoUserId ? { zohoUserId: u.zohoUserId } : {}) });
  return key ? Object.values(all).filter((a) => a.rep === key && !a.closed).map((a) => a.leadId) : [];
}
