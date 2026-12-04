/** Shared HTTP-layer types. */
import type { Deps } from "../deps.js";
import type { Dispatcher } from "../bus/dispatcher.js";
import type { Channel, RecordRef } from "../schemas/canonical.js";
import type { ReviewItem } from "../schemas/review.js";
import type { Role } from "./session.js";

/**
 * Google (proxy) users: id = lowercase email, zohoUserId = matching CRM owner id when found (best effort).
 * Dev-login users: id = the fake CRM user id, no email/name/zohoUserId.
 */
export interface SessionUser { id: string; role: Role; email?: string; name?: string; zohoUserId?: string }

declare module "fastify" {
  interface FastifyRequest {
    user: SessionUser | null;
    rawBody?: string;
    /** Set by a route to say more for the activity log (see services/activity.ts); null = log the route's usual line with the request body. */
    activity: import("../services/activity.js").RequestActivity | null;
  }
}

/** Services the routes call; implemented by review/actions.ts and services/brief.ts. */
export interface HttpServices {
  applyReviewDecision(deps: Deps, reviewId: string, d: {
    status: "approved" | "rejected"; by: string; role: Role; note?: string; edits?: Record<string, unknown>;
  }): Promise<{ item: ReviewItem; result?: unknown }>;
  markManualSent(deps: Deps, reviewId: string, a: { channel: Channel; by: string; role: Role }): Promise<unknown>;
  markReplied(deps: Deps, ref: RecordRef, a: { channel: Channel; note?: string; by: string; role: Role }): Promise<unknown>;
  buildPreCallBrief(deps: Deps, ref: RecordRef, o: { refresh: boolean }): Promise<unknown>;
}

export interface RouteCtx {
  deps: Deps;
  dispatcher: Dispatcher;
  services: () => Promise<HttpServices>;
}

export class HttpError extends Error {
  constructor(public statusCode: number, message: string, public body?: Record<string, unknown>) {
    super(message);
    this.name = "HttpError";
  }
}
