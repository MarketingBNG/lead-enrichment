/**
 * Default bindings to the review and brief services. Loaded lazily by server.ts so that
 * tests can inject their own HttpServices.
 */
import * as actions from "../review/actions.js";
import { buildPreCallBrief } from "../services/brief.js";
import type { HttpServices } from "./types.js";

export const defaultServices: HttpServices = {
  applyReviewDecision: (deps, reviewId, d) => actions.applyReviewDecision(deps, reviewId, d),
  markManualSent: (deps, reviewId, a) => actions.markManualSent(deps, reviewId, a.channel, a.by, a.role),
  markReplied: (deps, ref, a) => actions.markReplied(deps, ref, a.channel, a.by, a.note),
  buildPreCallBrief: (deps, ref, o) => buildPreCallBrief(deps, ref, o),
};
