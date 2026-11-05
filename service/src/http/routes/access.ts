/** Shared access checks and record loading for /api routes. */
import type { FastifyRequest } from "fastify";
import type { Deps } from "../../deps.js";
import { Channel, type Lead, type Opportunity, type RecordRef } from "../../schemas/canonical.js";
import type { ReviewItem } from "../../schemas/review.js";
import { HttpError, type SessionUser } from "../types.js";

export function user(req: FastifyRequest): SessionUser {
  if (!req.user) throw new HttpError(401, "unauthorized");
  return req.user;
}

/** The id compared to record ownerId / review assigneeId: the Zoho owner id when known, else the session id (dev-login). */
export function ownerKey(u: SessionUser): string {
  return u.zohoUserId ?? u.id;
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
  if (isSalesperson(req) && rec.ownerId !== ownerKey(user(req))) throw new HttpError(403, "forbidden");
  return rec;
}
