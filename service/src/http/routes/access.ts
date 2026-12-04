/** Shared access checks and record loading for /api routes. */
import type { FastifyRequest } from "fastify";
import type { Deps } from "../../deps.js";
import { Channel, type Lead, type Opportunity, type RecordRef } from "../../schemas/canonical.js";
import type { ReviewItem } from "../../schemas/review.js";
import { HttpError, type SessionUser } from "../types.js";
import { loadAll, loadConfig, repKeyFor } from "../../services/allocation.js";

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
  return rec;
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
