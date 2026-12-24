/** Fastify 5 server for the Sales OS API (docs/api-contract.md). */
import { registerAllocation, registerDialerWebhook } from "./routes/allocation.js";
import { registerSalesReport } from "./routes/sales-report.js";
import { registerLeadTracker } from "./routes/lead-tracker.js";
import { registerMailbox } from "./routes/mailbox.js";
import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import type { Deps } from "../deps.js";
import type { Dispatcher } from "../bus/dispatcher.js";
import { registerAuth, registerMe } from "./auth.js";
import { captureErrorCode, logApiCall, requireAuthOrApiKey } from "./api-key-auth.js";
import { departmentScopeHook } from "./routes/access.js";
import { registerApiKeys } from "./routes/api-keys.js";
import { registerDialerLink } from "./routes/dialer-link.js";
import { registerSpending } from "./routes/spending.js";
import { registerDigest } from "./routes/digest.js";
import { registerAlerts } from "./routes/alerts.js";
import { registerHealthAndMetrics } from "./metrics.js";
import { registerActivity } from "./routes/activity.js";
import { registerNotifications } from "./routes/notifications.js";
import { activityHook, webhookActivityHook } from "../services/activity.js";
import { registerAdmin } from "./routes/admin.js";
import { registerCrmPush } from "./routes/crm-push.js";
import { registerBriefs } from "./routes/briefs.js";
import { registerLeads } from "./routes/leads.js";
import { registerManager } from "./routes/manager.js";
import { registerOverview } from "./routes/overview.js";
import { registerResearch } from "./routes/research.js";
import { registerOps } from "./routes/ops.js";
import { registerOutreach } from "./routes/outreach.js";
import { registerQueue } from "./routes/queue.js";
import { registerToday } from "./routes/today.js";
import { registerRecords } from "./routes/records.js";
import { registerReviews } from "./routes/reviews.js";
import type { HttpServices, RouteCtx } from "./types.js";
import { registerWebhooks } from "./webhooks.js";

export const BODY_LIMIT_BYTES = 1_048_576;

/** Every route registered under /api as "METHOD /api/pattern" (filled as servers are built; a test checks each write has an activity label). */
export const API_ROUTES = new Set<string>();

export interface BuildServerOptions {
  dispatcher: Dispatcher;
  /** Review/brief services; defaults to review/actions.ts + services/brief.ts (loaded lazily). */
  services?: HttpServices;
}

/** Maps domain errors (matched by name, so copies of a class in other modules work too) to HTTP. */
function errorStatus(err: Error & Record<string, unknown>): { status: number; body: Record<string, unknown> } | null {
  switch (err.name) {
    case "HttpError": return { status: Number(err.statusCode) || 400, body: { error: err.message, ...((err.body as object) ?? {}) } };
    case "ConflictError": return { status: 409, body: { error: "conflict", message: err.message } };
    case "ForbiddenError": return { status: 403, body: { error: "forbidden", message: err.message } };
    case "NotFoundError": return { status: 404, body: { error: "not_found", message: err.message } };
    case "EvidenceMissingError":
    case "ZohoValidationError": {
      const missing = (err.missing ?? err.missingFields ?? []) as unknown;
      if (err.name === "ZohoValidationError" && (!Array.isArray(missing) || missing.length === 0)) return null;
      return { status: 422, body: { error: "evidence_missing", message: err.message, missing, ...(err.reopenedReviewId ? { reopenedReviewId: err.reopenedReviewId } : {}) } };
    }
    case "ReviewValidationError": return { status: 422, body: { error: "invalid_decision", message: err.message, ...(err.details !== undefined ? { details: err.details } : {}) } };
    default: return null;
  }
}

export function buildServer(deps: Deps, opts: BuildServerOptions): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: BODY_LIMIT_BYTES, trustProxy: true });
  const startedAt = deps.clock.now();

  let svc: Promise<HttpServices> | undefined;
  const ctx: RouteCtx = {
    deps,
    dispatcher: opts.dispatcher,
    services: () => (svc ??= opts.services ? Promise.resolve(opts.services) : import("./services.js").then((m) => m.defaultServices)),
  };

  app.decorateRequest("user", null);
  app.decorateRequest("apiKey", null);
  app.decorateRequest("activity", null);
  app.register(cookie);

  app.setErrorHandler((err: FastifyError, req, reply) => {
    const mapped = errorStatus(err as unknown as Error & Record<string, unknown>);
    if (mapped) return reply.code(mapped.status).send(mapped.body);
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500;
    if (status >= 500) {
      deps.log.error({ method: req.method, route: req.routeOptions.url, err: `${err.name}: ${err.message}` }, "request failed");
      return reply.code(500).send({ error: "internal_error" });
    }
    return reply.code(status).send({ error: err.code ?? "bad_request", message: err.message });
  });

  // Request log without query strings (the Zoho webhook token travels in ?token=) and without bodies.
  app.addHook("onResponse", async (req, reply) => {
    deps.log.info({ method: req.method, path: req.url.split("?")[0], status: reply.statusCode, ms: Math.round(reply.elapsedTime), ...(req.apiKey ? { apiKey: req.apiKey.id ?? req.apiKey.prefix ?? "invalid" } : {}) }, "http");
    await logApiCall(deps, req, reply); // calls made with an API key: one row in the API log (best effort)
  });
  app.addHook("onSend", async (req, reply, payload) => { captureErrorCode(req, reply, payload); return payload; });

  registerHealthAndMetrics(app, deps, startedAt);
  registerAuth(app, deps);
  app.register(async (hooks) => {
    hooks.addHook("onResponse", webhookActivityHook(deps)); // one activity row per webhook call (no body, no query string)
    registerWebhooks(hooks, deps);
    registerDialerWebhook(hooks, deps);
  }, { prefix: "/webhooks" });
  app.register(async (api) => {
    // The console's signed headers, or an API key from another app (see api-key-auth.ts).
    api.addHook("preHandler", requireAuthOrApiKey(deps));
    // Departments: a manager placed in a department reaches only its leads and records (see services/dept-scope.ts).
    api.addHook("preHandler", departmentScopeHook(deps));
    // Activity log: every write by a person or API key, and "Opened Sales OS" (see services/activity.ts).
    api.addHook("onResponse", activityHook(deps));
    api.addHook("onRoute", (r) => { for (const m of Array.isArray(r.method) ? r.method : [r.method]) API_ROUTES.add(`${m} ${r.url}`); });
    registerMe(api, deps);
    registerReviews(api, ctx);
    registerOutreach(api, ctx);
    registerBriefs(api, ctx);
    registerLeads(api, ctx);
    registerQueue(api, ctx);
    registerToday(api, ctx);
    registerRecords(api, ctx);
    registerManager(api, ctx);
    registerOverview(api, ctx);
    registerResearch(api, ctx);
    registerOps(api, ctx);
    registerAdmin(api, ctx);
    registerCrmPush(api, ctx);
    registerApiKeys(api, ctx);
    registerDialerLink(api, ctx);
    registerSpending(api, ctx);
    registerDigest(api, ctx);
    registerAlerts(api, ctx);
    registerAllocation(api, ctx);
    registerSalesReport(api, ctx);
    registerLeadTracker(api, ctx);
    registerMailbox(api, ctx, deps.mailboxConnect ?? null);
    registerActivity(api, ctx);
    registerNotifications(api, ctx);
  }, { prefix: "/api" });

  // The console UI is served by Next.js (console/); the service only answers API, auth, webhooks and probes.
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: "not_found" }));

  return app;
}
